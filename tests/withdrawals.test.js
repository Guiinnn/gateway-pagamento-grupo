import test from 'node:test';
import assert from 'node:assert/strict';
import { initDatabase } from '../src/database/db.js';
import { createApp } from '../src/app.js';

async function withServer(fn) {
  const db = initDatabase(':memory:');
  const app = createApp({ db, balanceReleaseDelayMs: 999_999, webhookRetryDelaysMs: [0, 0], webhookTimeoutMs: 50 });
  const server = app.listen(0);
  try {
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const baseUrl = `http://127.0.0.1:${address.port}`;
    async function request(method, path, body, headers = {}) {
      const response = await fetch(`${baseUrl}${path}`, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: response.status, body: await response.json() };
    }
    await fn({ db, request, app });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  }
}

function seedAvailable(db, amountCents, account = 'producer') {
  db.prepare(`
    INSERT INTO ledger_entries (charge_id,type,amount_cents,status,account,memo,created_at)
    VALUES (NULL,'CREDIT_SALE',?,'AVAILABLE',?,'Saldo para teste saque',?)
  `).run(amountCents, account, new Date().toISOString());
}

function ledgerFor(db, withdrawalId) {
  return db.prepare('SELECT * FROM ledger_entries WHERE withdrawal_id = ? ORDER BY id').all(withdrawalId);
}

function availableCents(db) {
  return Number(db.prepare("SELECT COALESCE(SUM(amount_cents),0) AS total FROM ledger_entries WHERE status IN ('AVAILABLE','POSTED','RELEASED') AND account = 'producer'").get().total || 0);
}

test('POST /withdrawals exige saldo; amount_cents inteiro positivo; Idempotency', async () => {
  await withServer(async ({ db, request }) => {
    const key = 'saque-sem-saldo';
    const insufficient = await request('POST', '/withdrawals', { amount_cents: 1000, provider_action: 'ok' }, { 'Idempotency-Key': key });
    assert.equal(insufficient.status, 422);
    assert.equal(insufficient.body.error.code, 'INSUFFICIENT_FUNDS');
    assert.equal(db.prepare('SELECT COUNT(*) AS total FROM withdrawals').get().total, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS total FROM ledger_entries WHERE type='WITHDRAWAL_RESERVE'").get().total, 0);

    const invalid = [
      { amount_cents: 19.7, provider_action: 'ok' },
      { amount_cents: 0, provider_action: 'ok' },
      { amount_cents: -1, provider_action: 'ok' },
      { amount_cents: 1000, currency: 'USD', provider_action: 'ok' },
      { amount_cents: 1000, provider_action: 'valor_inventado' }
    ];
    for (const body of invalid) {
      const result = await request('POST', '/withdrawals', body);
      assert.equal(result.status, 422);
    }

    seedAvailable(db, 1000);
    const created = await request('POST', '/withdrawals', { amount_cents: 1000, provider_action: 'ok' }, { 'Idempotency-Key': 'saque-valido' });
    assert.equal(created.status, 201);
    assert.equal(created.body.withdrawal.amount_cents, 1000);
    assert.equal(created.body.withdrawal.currency, 'BRL');
  });
});

test('ok `COMPLETED`; reserva WITHDRAWAL_RESERVE; sem liberação; saldo reduz; eventos', async () => {
  await withServer(async ({ db, request }) => {
    seedAvailable(db, 5000);
    const availableBefore = availableCents(db);
    const response = await request('POST', '/withdrawals', { amount_cents: 1000, provider_action: 'ok' }, { 'Idempotency-Key': 'saque-ok' });
    assert.equal(response.status, 201);
    const withdrawal = response.body.withdrawal;
    assert.ok(withdrawal.id.startsWith('wdr_'));
    assert.equal(withdrawal.status, 'COMPLETED');
    assert.equal(withdrawal.provider_status, 'COMPLETED');

    const ledger = ledgerFor(db, withdrawal.id);
    const reserve = ledger.find((entry) => entry.type === 'WITHDRAWAL_RESERVE');
    assert.ok(reserve);
    assert.equal(reserve.amount_cents, -1000);
    assert.equal(reserve.status, 'POSTED');
    assert.equal(ledger.filter((entry) => entry.type === 'WITHDRAWAL_RELEASED').length, 0);
    assert.equal(availableCents(db), availableBefore - 1000);

    const events = db.prepare("SELECT event_type FROM event_log WHERE entity_type='withdrawal' AND entity_id=?").all(withdrawal.id).map((event) => event.event_type);
    assert.ok(events.includes('withdrawal.created'));
    assert.ok(events.includes('withdrawal.reserve'));
    assert.ok(events.includes('withdrawal.completed'));

    const listed = await request('GET', '/withdrawals');
    assert.equal(listed.status, 200);
    assert.ok(listed.body.withdrawals.some((item) => item.id === withdrawal.id));
    const fetched = await request('GET', `/withdrawals/${withdrawal.id}`);
    assert.equal(fetched.status, 200);
    assert.ok(fetched.body.ledger.some((entry) => entry.type === 'WITHDRAWAL_RESERVE'));
    assert.ok(Array.isArray(fetched.body.events));
    const support = await request('GET', `/support/${withdrawal.id}`);
    assert.equal(support.body.type, 'withdrawal');
  });
});

test('recusa `REFUSED`; reserva + WITHDRAWAL_RELEASED; saldo devolvido; não há estorno de saque errado', async () => {
  await withServer(async ({ db, request }) => {
    seedAvailable(db, 5000);
    const availableBefore = availableCents(db);
    const response = await request('POST', '/withdrawals', { amount_cents: 1000, provider_action: 'recusa' }, { 'Idempotency-Key': 'saque-recusa' });
    assert.equal(response.body.withdrawal.status, 'REFUSED');
    assert.equal(response.body.provider_response, 'recusa');

    const ledger = ledgerFor(db, response.body.withdrawal.id);
    const reserve = ledger.find((entry) => entry.type === 'WITHDRAWAL_RESERVE');
    const release = ledger.find((entry) => entry.type === 'WITHDRAWAL_RELEASED');
    assert.equal(reserve.amount_cents, -1000);
    assert.equal(release.amount_cents, 1000);
    assert.equal(availableCents(db), availableBefore);
    assert.equal(ledger.filter((entry) => entry.type === 'WITHDRAWAL_COMPLETED').length, 0);
  });
});

test('timeout `UNKNOWN`; reserva mantida; não devolve; não marca FAILED; query provider por chave ainda incerto', async () => {
  await withServer(async ({ db, request }) => {
    seedAvailable(db, 5000);
    const availableBefore = availableCents(db);
    const key = 'saque-timeout';
    const response = await request('POST', '/withdrawals', { amount_cents: 1000, provider_action: 'timeout' }, { 'Idempotency-Key': key });
    const withdrawal = response.body.withdrawal;
    assert.equal(withdrawal.status, 'UNKNOWN');
    assert.equal(withdrawal.provider_status, 'TIMEOUT');
    assert.equal(withdrawal.status, 'UNKNOWN');
    assert.ok(!['FAILED', 'REFUSED'].includes(withdrawal.status));
    assert.equal(availableCents(db), availableBefore - 1000);
    assert.equal(ledgerFor(db, withdrawal.id).filter((entry) => entry.type === 'WITHDRAWAL_RELEASED').length, 0);

    const reconcile = await request('POST', `/withdrawals/${withdrawal.id}/reconcile`, {});
    assert.equal(reconcile.body.reconciled, false);
    assert.equal(reconcile.body.withdrawal.status, 'UNKNOWN');
    // Sem liberação extra em UNKNOWN incerto.
    assert.equal(availableCents(db), availableBefore - 1000);
  });
});

test('erro500 `UNKNOWN`; não devolve; query provider pode confirmar depois pela Idempotency-Key', async () => {
  await withServer(async ({ db, request }) => {
    seedAvailable(db, 5000);
    const key = 'saque-erro500';
    const response = await request('POST', '/withdrawals', { amount_cents: 1000, provider_action: 'erro500' }, { 'Idempotency-Key': key });
    const withdrawal = response.body.withdrawal;
    assert.equal(withdrawal.status, 'UNKNOWN');
    assert.equal(withdrawal.provider_status, 'ERROR_500');
    assert.equal(ledgerFor(db, withdrawal.id).filter((entry) => entry.type === 'WITHDRAWAL_RELEASED').length, 0);

    db.prepare('INSERT INTO provider_config (key,value) VALUES (?,?)').run(`withdrawal_provider_${key}`, 'COMPLETED');
    const reconcile = await request('POST', `/withdrawals/${withdrawal.id}/reconcile`, {});
    assert.equal(reconcile.body.reconciled, true);
    assert.equal(reconcile.body.withdrawal.status, 'COMPLETED');
    // Sem liberação extra em UNKNOWN incerto.
  });
});

test('demora→ok `COMPLETED`; usar modo ativo; mapeamento ok/recusa/timeout/erro500/demora + Pix/aprovar/recusar/atrasar', async () => {
  await withServer(async ({ db, request, app }) => {
    seedAvailable(db, 50_000);
    const delayed = await request('POST', '/withdrawals', { amount_cents: 1000, provider_action: 'demora' }, { 'Idempotency-Key': 'saque-demora' });
    assert.equal(delayed.body.withdrawal.status, 'COMPLETED');
    assert.equal(delayed.body.provider_response, 'demora→ok');

    async function activeMode(mode, key) {
      await request('POST', '/provider/mode', { mode });
      return request('POST', '/withdrawals', { amount_cents: 1000 }, { 'Idempotency-Key': key });
    }

    assert.equal((await activeMode('pay_pix', 'saque-ativo-paypix')).body.withdrawal.status, 'COMPLETED');
    assert.equal((await activeMode('approve_card', 'saque-ativo-approve')).body.withdrawal.status, 'COMPLETED');
    assert.equal((await activeMode('decline_card', 'saque-ativo-decline')).body.withdrawal.status, 'REFUSED');
    assert.equal((await activeMode('delay', 'saque-ativo-delay')).body.withdrawal.status, 'COMPLETED');
    assert.equal((await activeMode('timeout', 'saque-ativo-timeout')).body.withdrawal.status, 'UNKNOWN');
    assert.equal((await activeMode('error500', 'saque-ativo-error500')).body.withdrawal.status, 'UNKNOWN');
  });
});

test('idempotência saque: mesma chave + mesmo corpo replay `200`; chave+corpo diferente `409`; provider_action não repete; sem chave nova', async () => {
  await withServer(async ({ db, request }) => {
    seedAvailable(db, 50_000);
    const key = 'saque-idem';
    const first = await request('POST', '/withdrawals', { amount_cents: 1000, provider_action: 'ok' }, { 'Idempotency-Key': key });
    assert.equal(first.status, 201);
    assert.equal(first.body.replayed, false);
    const id = first.body.withdrawal.id;

    const replay = await request('POST', '/withdrawals', { amount_cents: 1000, provider_action: 'ok' }, { 'Idempotency-Key': key });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.replayed, true);
    assert.equal(replay.body.withdrawal.id, id);

    const providerActionChanged = await request('POST', '/withdrawals', { amount_cents: 1000, provider_action: 'recusa' }, { 'Idempotency-Key': key });
    assert.equal(providerActionChanged.status, 200);
    assert.equal(providerActionChanged.body.replayed, true);
    assert.equal(ledgerFor(db, id).filter((entry) => entry.type === 'WITHDRAWAL_RELEASED').length, 0);

    const conflict = await request('POST', '/withdrawals', { amount_cents: 1001, provider_action: 'ok' }, { 'Idempotency-Key': key });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error.code, 'IDEMPOTENCY_KEY_CONFLICT');

    const noKeyOne = await request('POST', '/withdrawals', { amount_cents: 1000, provider_action: 'ok' });
    const noKeyTwo = await request('POST', '/withdrawals', { amount_cents: 1000, provider_action: 'ok' });
    assert.notEqual(noKeyOne.body.withdrawal.id, noKeyTwo.body.withdrawal.id);
  });
});

test('Caso B correto R$480 PROCESSING→UNKNOWN→CONCLUÍDO; timeout não estorna; query por key CONCLUÍDO; não paga 2x', async () => {
  await withServer(async ({ db, request }) => {
    const amountCents = 48000;
    const key = 'caso-b-withdrawal';
    seedAvailable(db, amountCents);
    const availableBefore = availableCents(db);

    const created = await request('POST', '/withdrawals', { amount_cents: amountCents, provider_action: 'timeout' }, { 'Idempotency-Key': key });
    const withdrawal = created.body.withdrawal;
    assert.equal(withdrawal.amount_cents, amountCents);
    assert.equal(withdrawal.status, 'UNKNOWN'); // antes de consulta seria PROCESSING→UNKNOWN
    assert.equal(availableCents(db), availableBefore - amountCents);
    assert.equal(ledgerFor(db, withdrawal.id).filter((entry) => entry.type === 'WITHDRAWAL_RELEASED').length, 0);

    const unknownReconcile = await request('POST', `/withdrawals/${withdrawal.id}/reconcile`, {});
    assert.equal(unknownReconcile.body.reconciled, false);
    assert.equal(unknownReconcile.body.withdrawal.status, 'UNKNOWN');

    db.prepare(`
      INSERT INTO provider_config (key,value) VALUES (?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value
    `).run(`withdrawal_provider_${key}`, 'CONCLUÍDO');

    const reconciled = await request('POST', `/withdrawals/${withdrawal.id}/reconcile`, {});
    assert.equal(reconciled.body.reconciled, true);
    assert.equal(reconciled.body.withdrawal.status, 'COMPLETED');
    // Conciliado sem liberar saldo; reserva permanece.
    // Conciliado sem liberar saldo; reserva permanece.
    // Conciliado sem liberar saldo; reserva permanece.
    assert.equal(ledgerFor(db, withdrawal.id).filter((entry) => entry.type === 'WITHDRAWAL_RELEASED').length, 0); // não devolver em timeout
    assert.equal(ledgerFor(db, withdrawal.id).filter((entry) => entry.type === 'WITHDRAWAL_RESERVE').length, 1);
    assert.equal(ledgerFor(db, withdrawal.id).find((entry) => entry.type === 'WITHDRAWAL_RESERVE').amount_cents, -amountCents);
    assert.equal(availableCents(db), availableBefore - amountCents);

    // Repetir consulta não paga nem libera 2x.
    const repeated = await request('POST', `/withdrawals/${withdrawal.id}/reconcile`, {});
    assert.equal(repeated.body.reconciled, false);
    assert.equal(repeated.body.withdrawal.status, 'COMPLETED');
    assert.equal(ledgerFor(db, withdrawal.id).filter((entry) => entry.type === 'WITHDRAWAL_RESERVE').length, 1);
    assert.equal(ledgerFor(db, withdrawal.id).filter((entry) => entry.type === 'WITHDRAWAL_RELEASED').length, 0);
    assert.equal(availableCents(db), availableBefore - amountCents);
  });
});

test('Caso B recusa após UNKNOWN libera reserva só por resultado conclusivo recusa; não devolve em timeout', async () => {
  await withServer(async ({ db, request }) => {
    seedAvailable(db, 48000);
    const key = 'caso-b-recusa';
    const created = await request('POST', '/withdrawals', { amount_cents: 48000, provider_action: 'timeout' }, { 'Idempotency-Key': key });
    const id = created.body.withdrawal.id;
    db.prepare('INSERT INTO provider_config (key,value) VALUES (?,?)').run(`withdrawal_provider_${key}`, 'RECUSADO');
    const result = await request('POST', `/withdrawals/${id}/reconcile`, {});
    assert.equal(result.body.withdrawal.status, 'REFUSED');
    assert.equal(ledgerFor(db, id).filter((entry) => entry.type === 'WITHDRAWAL_RELEASED').length, 1);
  });
});
