import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createApp } from '../src/app.js';
import { initDatabase } from '../src/database/db.js';
import { createProducerReceiver } from '../src/producerReceiver.js';

// ---------------------------------------------------------------------------
// Auditoria da ESPECIFICACAO.md: cada teste aponta a afirmação verificada.
// ---------------------------------------------------------------------------

async function withServer(fn, overrides = {}) {
  const db = initDatabase(':memory:');
  const app = createApp({
    db,
    providerTimeoutMs: 50,
    webhookRetryDelaysMs: [0, 0],
    webhookTimeoutMs: 50,
    balanceReleaseDelayMs: 999_999,
    ...overrides
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  async function request(method, requestPath, body, headers = {}) {
    const response = await fetch(`${baseUrl}${requestPath}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: response.status, body: await response.json(), headers: response.headers };
  }

  try {
    await fn({ db, request, baseUrl });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  }
}

let keySeq = 0;
async function createCharge(request, overrides = {}) {
  keySeq += 1;
  const body = {
    amount_cents: 1000,
    currency: 'BRL',
    method: 'pix',
    customer: { name: 'Ana Fictícia', email: 'ana@example.com', document: '12345678901' },
    ...overrides
  };
  const result = await request('POST', '/charges', body, { 'Idempotency-Key': `spec-charge-${keySeq}` });
  assert.equal(result.status, 201, JSON.stringify(result.body));
  return result.body.charge;
}

function markPaid(db, chargeId) {
  db.prepare("UPDATE charges SET status = 'PAID' WHERE id = ?").run(chargeId);
}

function insertLedger(db, chargeId, type, amountCents, status = 'PENDING') {
  db.prepare(`
    INSERT INTO ledger_entries (charge_id,type,amount_cents,status,account,memo,created_at)
    VALUES (?,?,?,?, 'producer', 'spec-audit', ?)
  `).run(chargeId, type, amountCents, status, new Date().toISOString());
}

function insertProviderTx(db, { providerRef, chargeId, amountCents = 1000, method = 'pix', status }) {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO provider_transactions (provider_ref,charge_id,amount_cents,method,status,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?)
  `).run(providerRef, chargeId, amountCents, method, status, now, now);
}

function insertWithdrawal(db, { id, status, providerStatus = null }) {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO withdrawals (id,idempotency_key,body_hash,amount_cents,currency,status,provider_status,created_at,updated_at)
    VALUES (?,?,?,?, 'BRL', ?,?,?,?)
  `).run(id, `idem-${id}`, `hash-${id}`, 1000, status, providerStatus, now, now);
}

function issueTypesFor(reconciliationBody, id) {
  const row = reconciliationBody.divergences.find((item) => item.charge_id === id || item.withdrawal_id === id || item.id === id);
  if (!row) return [];
  return (row.issues || row.divergences || []).map((issue) => issue.type);
}

// 1.1 Valor mínimo: a taxa não pode consumir todo o valor.
test('spec 1.1: 52 centavos é AMOUNT_TOO_LOW; 53 é o menor valor aceito com a taxa padrão', async () => {
  await withServer(async ({ request }) => {
    const tooLow = await request('POST', '/charges', {
      amount_cents: 52, currency: 'BRL', method: 'pix',
      customer: { name: 'Ana', email: 'ana@example.com', document: '12345678901' }
    }, { 'Idempotency-Key': 'min-52' });
    assert.equal(tooLow.status, 422);
    assert.equal(tooLow.body.error.code, 'AMOUNT_TOO_LOW');
    assert.equal(tooLow.body.error.details.min_amount_cents, 53);

    const minimum = await request('POST', '/charges', {
      amount_cents: 53, currency: 'BRL', method: 'pix',
      customer: { name: 'Ana', email: 'ana@example.com', document: '12345678901' }
    }, { 'Idempotency-Key': 'min-53' });
    assert.equal(minimum.status, 201);
    assert.equal(minimum.body.charge.amount_cents, 53);
  });
});

// 4.3 Todas as divergências documentadas, inclusive as que exigem estado de banco.
test('spec 4.3: divergências de ledger, provider ausente/divergente e saque são detectadas', async () => {
  await withServer(async ({ db, request }) => {
    // PAID sem CREDIT_SALE/FEE.
    const missingLedger = await createCharge(request);
    markPaid(db, missingLedger.id);

    // CREDIT_SALE com valor errado.
    const wrongCredit = await createCharge(request);
    markPaid(db, wrongCredit.id);
    insertLedger(db, wrongCredit.id, 'CREDIT_SALE', 900);

    // FEE com valor errado (taxa esperada: 4% de 1000 + 50 = 90).
    const wrongFee = await createCharge(request);
    markPaid(db, wrongFee.id);
    insertLedger(db, wrongFee.id, 'CREDIT_SALE', 1000);
    insertLedger(db, wrongFee.id, 'FEE', -50);

    // Lançamentos duplicados.
    const duplicated = await createCharge(request);
    markPaid(db, duplicated.id);
    insertLedger(db, duplicated.id, 'CREDIT_SALE', 1000);
    insertLedger(db, duplicated.id, 'CREDIT_SALE', 1000);
    insertLedger(db, duplicated.id, 'FEE', -90);
    insertLedger(db, duplicated.id, 'FEE', -90);

    // provider_ref sem transação no provedor.
    const missingProvider = await createCharge(request);
    db.prepare("UPDATE charges SET provider_ref = 'prov_missing' WHERE id = ?").run(missingProvider.id);

    // Provedor FAILED/DECLINED com gateway PENDING.
    const providerFailed = await createCharge(request);
    db.prepare("UPDATE charges SET provider_ref = 'prov_failed' WHERE id = ?").run(providerFailed.id);
    insertProviderTx(db, { providerRef: 'prov_failed', chargeId: providerFailed.id, status: 'FAILED' });

    // Valor divergente entre provedor e gateway.
    const amountMismatch = await createCharge(request);
    db.prepare("UPDATE charges SET provider_ref = 'prov_amount' WHERE id = ?").run(amountMismatch.id);
    insertProviderTx(db, { providerRef: 'prov_amount', chargeId: amountMismatch.id, amountCents: 999, status: 'CONFIRMED' });

    // Saques: UNKNOWN, PROCESSING preso e REFUSED sem liberação.
    insertWithdrawal(db, { id: 'wdr_unknown_spec', status: 'UNKNOWN', providerStatus: 'TIMEOUT' });
    insertWithdrawal(db, { id: 'wdr_stuck_spec', status: 'PROCESSING', providerStatus: 'PROCESSING' });
    insertWithdrawal(db, { id: 'wdr_refused_spec', status: 'REFUSED', providerStatus: 'REFUSED' });

    const result = await request('GET', '/reconciliation');
    assert.equal(result.status, 200);

    assert.deepEqual(issueTypesFor(result.body, missingLedger.id).sort(), ['LEDGER_CREDIT_SALE_MISSING', 'LEDGER_FEE_MISSING']);
    assert.ok(issueTypesFor(result.body, wrongCredit.id).includes('LEDGER_CREDIT_AMOUNT_MISMATCH'));
    assert.ok(issueTypesFor(result.body, wrongFee.id).includes('LEDGER_FEE_AMOUNT_MISMATCH'));
    assert.ok(issueTypesFor(result.body, duplicated.id).includes('LEDGER_DUPLICATE_CREDIT_SALE'));
    assert.ok(issueTypesFor(result.body, duplicated.id).includes('LEDGER_DUPLICATE_FEE'));
    assert.ok(issueTypesFor(result.body, missingProvider.id).includes('MISSING_PROVIDER_TX'));
    assert.ok(issueTypesFor(result.body, providerFailed.id).includes('PROVIDER_FAILED_GATEWAY_PENDING'));
    assert.ok(issueTypesFor(result.body, amountMismatch.id).includes('AMOUNT_MISMATCH'));
    assert.ok(issueTypesFor(result.body, 'wdr_unknown_spec').includes('WITHDRAWAL_UNKNOWN_RESERVE_HELD'));
    assert.ok(issueTypesFor(result.body, 'wdr_stuck_spec').includes('WITHDRAWAL_STUCK_PROCESSING'));
    assert.ok(issueTypesFor(result.body, 'wdr_refused_spec').includes('REFUSED_WITHOUT_RELEASE'));

    // Tipos proibidos não são inventados.
    const serialized = JSON.stringify(result.body);
    for (const forbidden of ['GATEWAY_WITHOUT_PROVIDER', 'PROVIDER_WITHOUT_GATEWAY', 'PROVIDER_PAID_GATEWAY_NOT_NOTIFIED']) {
      assert.ok(!serialized.includes(forbidden), forbidden);
    }

    // As mesmas divergências aparecem no detalhe do item e nos aliases de conciliação.
    const detail = await request('GET', `/support/${missingLedger.id}`);
    assert.ok(detail.body.divergences.some((item) => item.type === 'LEDGER_CREDIT_SALE_MISSING'));
    for (const [method, path] of [['GET', '/support/reconciliation'], ['GET', '/support/reconcile'], ['POST', '/reconciliation']]) {
      const alias = await request(method, path);
      assert.equal(alias.status, 200, path);
      assert.ok(Array.isArray(alias.body.rows), path);
      assert.ok(alias.body.divergences.some((item) => item.charge_id === missingLedger.id), path);
    }

    // GET /support/balance é alias de GET /balance.
    const balance = await request('GET', '/balance');
    const supportBalance = await request('GET', '/support/balance');
    assert.equal(supportBalance.status, 200);
    assert.equal(supportBalance.body.total_cents, balance.body.total_cents);
  });
});

// 4.3b Status de provedor que indicam estorno/chargeback sem reversão no gateway.
test('spec 4.3: REFUNDED e todos os aliases de chargeback do provedor geram divergência', async () => {
  await withServer(async ({ db, request }) => {
    const cases = [
      ['REFUNDED', 'PROVIDER_REFUNDED_GATEWAY_NOT_REFUNDED'],
      ['CHARGEBACK', 'PROVIDER_CHARGEBACK_GATEWAY_NOT_ADJUSTED'],
      ['CHARGEBACKED', 'PROVIDER_CHARGEBACK_GATEWAY_NOT_ADJUSTED'],
      ['CHARGEBACK_LOST', 'PROVIDER_CHARGEBACK_GATEWAY_NOT_ADJUSTED'],
      ['LOST', 'PROVIDER_CHARGEBACK_GATEWAY_NOT_ADJUSTED']
    ];

    const ids = [];
    for (const [providerStatus] of cases) {
      const charge = await createCharge(request);
      markPaid(db, charge.id);
      const providerRef = `prov_${providerStatus.toLowerCase()}_${charge.id}`;
      db.prepare('UPDATE charges SET provider_ref = ? WHERE id = ?').run(providerRef, charge.id);
      insertProviderTx(db, { providerRef, chargeId: charge.id, status: providerStatus });
      ids.push(charge.id);
    }

    const result = await request('GET', '/reconciliation');
    assert.equal(result.status, 200);
    cases.forEach(([, expected], index) => {
      assert.ok(issueTypesFor(result.body, ids[index]).includes(expected), `${cases[index][0]} => ${expected}`);
    });
  });
});

// 5.3 Todos os aliases reais de provider_action.
test('spec 5.3/mapa: todos os aliases de provider_action produzem os mesmos desfechos', async () => {
  await withServer(async ({ db, request }) => {
    insertLedger(db, null, 'CREDIT_SALE', 5_000_000, 'AVAILABLE');

    const groups = {
      COMPLETED: ['ok', 'concluido', 'concluído', 'completed', 'paid', 'usar_modo_ativo', 'using_active', 'default', 'active', 'demora', 'delay', 'slow', 'lento', 'demora_ok'],
      REFUSED: ['recusa', 'recusado', 'refused', 'rejected', 'decline', 'declined'],
      UNKNOWN: ['timeout', 'tempo_esgotado', 'erro500', 'erro_500', 'error500', 'error_500', 'erro_500_http', 'erro_500_no_provedor', 'erro_500_do_provedor', 'erro500_provedor', 'erro_500_provedor', 'erro_500_http_500', 'erro_500_500', '500', 'erro_500_500_ok', 'erro_500_ok']
    };

    const expectedByAlias = new Map();
    for (const [status, aliases] of Object.entries(groups)) {
      for (const alias of aliases) expectedByAlias.set(alias, status);
    }

    const responses = await Promise.all(Array.from(expectedByAlias.keys()).map(async (alias, index) => {
      const result = await request('POST', '/withdrawals', { amount_cents: 1000, provider_action: alias }, { 'Idempotency-Key': `alias-${index}-${alias}` });
      return { alias, result };
    }));

    for (const { alias, result } of responses) {
      assert.equal(result.status, 201, `${alias}: ${JSON.stringify(result.body)}`);
      const expected = expectedByAlias.get(alias);
      assert.equal(result.body.withdrawal.status, expected, alias);
      if (expected === 'UNKNOWN') {
        assert.ok(['TIMEOUT', 'ERROR_500'].includes(result.body.withdrawal.provider_status), alias);
      }
    }
  });
});

// Mapeamento: pay_pix_silent em active_mode é aceito no backend, mas não serve para saque.
test('mapa: active_mode pay_pix_silent confirma Pix sem avisar e recusa saque com 422', async () => {
  await withServer(async ({ db, request }) => {
    const mode = await request('POST', '/provider/mode', { active_mode: 'pay_pix_silent' });
    assert.equal(mode.status, 200);
    assert.equal(mode.body.active_mode, 'pay_pix_silent');

    const charge = await createCharge(request);
    const simulated = await request('POST', '/provider/simulate', { chargeId: charge.id });
    assert.equal(simulated.status, 200);
    assert.equal(simulated.body.outcome, 'PROVIDER_CONFIRMED_GATEWAY_NOT_NOTIFIED');
    assert.equal(simulated.body.charge.provider_status, 'CONFIRMED');
    assert.equal(simulated.body.charge.status, 'PENDING');

    insertLedger(db, null, 'CREDIT_SALE', 100000, 'AVAILABLE');
    const withdrawal = await request('POST', '/withdrawals', { amount_cents: 1000, provider_action: 'usar_modo_ativo' }, { 'Idempotency-Key': 'silent-withdrawal' });
    assert.equal(withdrawal.status, 422);
    assert.equal(withdrawal.body.error.code, 'ACTION_METHOD_MISMATCH');
  });
});

// 3.3 GET /receiver-logs é alias real de GET /logs, e on/off controlam o receptor.
test('spec 3.3: receptor expõe /logs e /receiver-logs, aceita on/off e mantém modo ok/500/301/lento', async () => {
  const db = initDatabase(':memory:');
  const receiver = createProducerReceiver({ db, config: { webhookSecret: 'segredo-spec' } });
  const server = receiver.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    for (const path of ['/logs', '/receiver-logs']) {
      const response = await fetch(base + path);
      assert.equal(response.status, 200);
      assert.ok(Array.isArray((await response.json()).logs));
    }

    for (const [mode, expected] of [['on', 'ok'], ['off', 'ok'], ['500', '500'], ['error500', '500'], ['301', '301'], ['slow', 'lento']]) {
      const response = await fetch(base + '/admin/mode', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode })
      });
      assert.equal(response.status, 200, mode);
      const snapshot = await response.json();
      assert.equal(snapshot.mode, expected, mode);
    }

    const offResponse = await fetch(base + '/admin/mode', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ online: false })
    });
    assert.equal((await offResponse.json()).online, false);

    // Receptor desligado responde 503 (com assinatura válida) e não processa o evento.
    const offlineBody = JSON.stringify({ event_id: 'offline-event', event_type: 'payment.approved', charge_id: 'chg_offline' });
    const offlineSignature = createHmac('sha256', 'segredo-spec').update(offlineBody).digest('hex');
    const offlineHook = await fetch(base + '/hook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Signature': offlineSignature },
      body: offlineBody
    });
    assert.equal(offlineHook.status, 503);
    const onResponse = await fetch(base + '/admin/mode', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ online: true })
    });
    assert.equal((await onResponse.json()).online, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  }
});

// Etapa 12: leitura de estornos/chargebacks, evento log e ausência de webhook novo.
test('spec Etapa 12: GET /refunds, /chargebacks, /chargebacks/:id e eventos sem webhook novo', async () => {
  await withServer(async ({ db, request }) => {
    const refundCharge = await createCharge(request);
    const paidRefund = await request('POST', '/provider/simulate', { chargeId: refundCharge.id, action: 'pay_pix' });
    assert.equal(paidRefund.body.charge.status, 'PAID');

    const chargebackCharge = await createCharge(request);
    const paidChargeback = await request('POST', '/provider/simulate', { chargeId: chargebackCharge.id, action: 'pay_pix' });
    assert.equal(paidChargeback.body.charge.status, 'PAID');

    const webhookCountBefore = Number(db.prepare('SELECT COUNT(*) AS total FROM webhook_deliveries').get().total);

    const refund = await request('POST', `/charges/${refundCharge.id}/refund`, {}, { 'Idempotency-Key': 'spec-refund-read' });
    assert.equal(refund.status, 201);
    assert.equal(refund.body.charge, undefined);

    const refunds = await request('GET', '/refunds');
    assert.equal(refunds.status, 200);
    assert.ok(refunds.body.refunds.some((row) => row.charge_id === refundCharge.id));
    assert.equal((await request('GET', '/chargebacks')).body.chargebacks.length, 0);

    const opened = await request('POST', `/charges/${chargebackCharge.id}/chargeback`, {}, { 'Idempotency-Key': 'spec-chargeback-read' });
    assert.equal(opened.status, 201);
    const chargebackId = opened.body.chargeback.id;

    const all = await request('GET', '/chargebacks');
    assert.ok(all.body.chargebacks.some((row) => row.id === chargebackId && row.status === 'OPEN'));
    assert.ok((await request('GET', '/chargebacks?status=OPEN')).body.chargebacks.some((row) => row.id === chargebackId));
    assert.equal((await request('GET', '/chargebacks?status=WON')).body.chargebacks.length, 0);

    const one = await request('GET', `/chargebacks/${chargebackId}`);
    assert.equal(one.status, 200);
    assert.equal(one.body.chargeback.id, chargebackId);

    const missing = await request('GET', '/chargebacks/cb_inexistente');
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error.code, 'CHARGEBACK_NOT_FOUND');

    const won = await request('POST', `/chargebacks/${chargebackId}/resolve`, { result: 'WON' }, { 'Idempotency-Key': 'spec-chargeback-won' });
    assert.equal(won.status, 200);
    assert.ok((await request('GET', '/chargebacks?status=WON')).body.chargebacks.some((row) => row.id === chargebackId));

    const eventTypes = db.prepare("SELECT DISTINCT event_type FROM event_log WHERE entity_id IN (?,?)").all(refundCharge.id, chargebackCharge.id).map((row) => row.event_type);
    for (const expected of ['charge.refund', 'ledger.adjustment', 'chargeback.opened', 'chargeback.won']) {
      assert.ok(eventTypes.includes(expected), expected);
    }
    assert.ok(!eventTypes.includes('payment.refunded'));
    assert.ok(!eventTypes.includes('payment.chargeback'));

    const webhookCountAfter = Number(db.prepare('SELECT COUNT(*) AS total FROM webhook_deliveries').get().total);
    assert.equal(webhookCountAfter, webhookCountBefore);

    const support = await request('GET', `/support/${chargebackCharge.id}`);
    assert.equal(support.body.charge.status, 'PAID');
    assert.equal(support.body.chargebacks[0].status, 'WON');
  });
});
