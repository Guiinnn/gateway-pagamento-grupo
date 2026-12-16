import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { initDatabase } from '../src/database/db.js';
import { createApp } from '../src/app.js';
import { createProducerReceiver } from '../src/producerReceiver.js';

const customer = { name: 'Fulano Teste', email: 'f@teste.com', document: '12345678901' };
let seq = 0;
const nextKey = (p = 'k') => `${p}-${Date.now()}-${seq++}`;

async function withServer(fn, overrides = {}) {
  const db = initDatabase(':memory:');
  const producer = createProducerReceiver({ db, config: { webhookSecret: 'whsec_ficticio_amplopay_local_dev' } }).listen(0);
  const producerUrl = `http://127.0.0.1:${producer.address().port}`;
  const app = createApp({
    db, balanceReleaseDelayMs: 999_999, webhookRetryDelaysMs: [0, 0], webhookTimeoutMs: 300,
    defaultWebhookUrl: `${producerUrl}/hook`, ...overrides
  });
  const server = app.listen(0);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  async function request(method, path, body, headers = {}, base = baseUrl) {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body))
    });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch { json = text; }
    return { status: response.status, body: json };
  }
  const newCharge = async (amount = 19700, method = 'pix') =>
    (await request('POST', '/charges', { amount_cents: amount, currency: 'BRL', method, customer }, { 'Idempotency-Key': nextKey('c') })).body.charge;
  try {
    await fn({ db, request, newCharge, producerUrl });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => producer.close(resolve));
    db.close();
  }
}

test('bug 1: chave de saque reutilizada em cobrança (e vice-versa) dá 409, nunca 500', async () => {
  await withServer(async ({ db, request }) => {
    db.prepare("INSERT INTO ledger_entries (type,amount_cents,status,account,created_at) VALUES ('CREDIT_SALE',50000,'AVAILABLE','producer',?)").run(new Date().toISOString());
    const w = await request('POST', '/withdrawals', { amount_cents: 1000, provider_action: 'ok' }, { 'Idempotency-Key': 'shared-1' });
    assert.equal(w.status, 201);
    const c = await request('POST', '/charges', { amount_cents: 700, currency: 'BRL', method: 'pix', customer }, { 'Idempotency-Key': 'shared-1' });
    assert.equal(c.status, 409);
    assert.equal(c.body.error.code, 'IDEMPOTENCY_KEY_CONFLICT');

    const c2 = await request('POST', '/charges', { amount_cents: 700, currency: 'BRL', method: 'pix', customer }, { 'Idempotency-Key': 'shared-2' });
    assert.equal(c2.status, 201);
    const w2 = await request('POST', '/withdrawals', { amount_cents: 1000, provider_action: 'ok' }, { 'Idempotency-Key': 'shared-2' });
    assert.equal(w2.status, 409);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM withdrawals WHERE idempotency_key='shared-2'").get().n, 0);
    // replay legítimo continua funcionando
    const again = await request('POST', '/charges', { amount_cents: 700, currency: 'BRL', method: 'pix', customer }, { 'Idempotency-Key': 'shared-2' });
    assert.equal(again.status, 200);
  });
});

test('bug 2: evento do provedor com valor divergente não paga a cobrança e aparece como AMOUNT_MISMATCH', async () => {
  await withServer(async ({ db, request, newCharge }) => {
    const charge = await newCharge(19700);
    const r = await request('POST', '/provider/events', { id: 'pev_amt', event_type: 'payment.approved', charge_id: charge.id, provider_ref: 'prov_amt', amount_cents: 1 });
    assert.equal(r.status, 200);
    assert.equal(r.body.applied, false);
    assert.equal(r.body.error, 'AMOUNT_MISMATCH');
    assert.equal((await request('GET', `/charges/${charge.id}`)).body.charge.status, 'PENDING');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM ledger_entries WHERE charge_id = ?').get(charge.id).n, 0);
    assert.equal((await request('GET', '/webhooks/deliveries')).body.webhooks.length, 0);
    const rec = (await request('GET', '/reconciliation')).body.rows.find((row) => row.id === charge.id);
    assert.ok(rec.issues.some((issue) => issue.type === 'AMOUNT_MISMATCH'));
    // valor correto continua pagando
    const ok = await request('POST', '/provider/events', { id: 'pev_amt_ok', event_type: 'payment.approved', charge_id: charge.id, amount_cents: 19700 });
    assert.equal(ok.body.applied, true);
  });
});

test('bug 3: type e status contraditórios são rejeitados; consistentes continuam valendo', async () => {
  await withServer(async ({ db, request, newCharge }) => {
    const a = await newCharge(19700, 'card');
    let r = await request('POST', '/provider/events', { id: 'pev_c1', event_type: 'payment.declined', status: 'CONFIRMED', charge_id: a.id });
    assert.equal(r.body.applied, false);
    assert.equal(r.body.error, 'EVENT_TYPE_STATUS_CONFLICT');
    const b = await newCharge(19700, 'card');
    r = await request('POST', '/provider/events', { id: 'pev_c2', event_type: 'payment.approved', status: 'DECLINED', charge_id: b.id });
    assert.equal(r.body.applied, false);
    for (const id of [a.id, b.id]) {
      assert.equal((await request('GET', `/charges/${id}`)).body.charge.status, 'PENDING');
      assert.equal(db.prepare('SELECT COUNT(*) n FROM ledger_entries WHERE charge_id = ?').get(id).n, 0);
    }
    r = await request('POST', '/provider/events', { id: 'pev_c3', event_type: 'payment.approved', status: 'CONFIRMED', charge_id: a.id });
    assert.equal(r.body.applied, true);
    r = await request('POST', '/provider/events', { id: 'pev_c4', status: 'DECLINED', charge_id: b.id });
    assert.equal(r.body.applied, true, 'só status também continua funcionando');
    assert.equal((await request('GET', `/charges/${b.id}`)).body.charge.status, 'DECLINED');
  });
});

test('bug 4: saque UNKNOWN pode ser resolvido pela API do provedor (Caso B) sem mexer no banco', async () => {
  await withServer(async ({ db, request }) => {
    db.prepare("INSERT INTO ledger_entries (type,amount_cents,status,account,created_at) VALUES ('CREDIT_SALE',100000,'AVAILABLE','producer',?)").run(new Date().toISOString());
    const w = await request('POST', '/withdrawals', { amount_cents: 48000, provider_action: 'timeout' }, { 'Idempotency-Key': 'caso-b' });
    const id = w.body.withdrawal.id;
    assert.equal(w.body.withdrawal.status, 'UNKNOWN');
    let rec = await request('POST', `/withdrawals/${id}/reconcile`);
    assert.equal(rec.body.withdrawal.status, 'UNKNOWN');

    assert.equal((await request('POST', '/provider/withdrawals/caso-b', { status: 'talvez' })).status, 422);
    assert.equal((await request('POST', '/provider/withdrawals/nao-existe', { status: 'CONCLUÍDO' })).status, 404);

    const set = await request('POST', '/provider/withdrawals/caso-b', { status: 'CONCLUÍDO' });
    assert.equal(set.status, 200);
    assert.equal(set.body.provider_lookup.status, 'CONCLUÍDO');
    rec = await request('POST', `/withdrawals/${id}/reconcile`);
    assert.equal(rec.body.withdrawal.status, 'COMPLETED');
    assert.equal(db.prepare("SELECT COUNT(*) n FROM ledger_entries WHERE withdrawal_id=? AND type='WITHDRAWAL_RELEASED'").get(id).n, 0);

    // recusa conclusiva (pelo id do saque) devolve a reserva
    const w2 = await request('POST', '/withdrawals', { amount_cents: 5000, provider_action: 'erro500' }, { 'Idempotency-Key': 'caso-b2' });
    await request('PUT', `/provider/withdrawals/${w2.body.withdrawal.id}`, { status: 'RECUSADO' });
    rec = await request('POST', `/withdrawals/${w2.body.withdrawal.id}/reconcile`);
    assert.equal(rec.body.withdrawal.status, 'REFUSED');
    assert.equal(db.prepare("SELECT COUNT(*) n FROM ledger_entries WHERE withdrawal_id=? AND type='WITHDRAWAL_RELEASED'").get(w2.body.withdrawal.id).n, 1);
  });
});

test('bug 5: mesmo event_id em paralelo no modo lento responde 200 (duplicate), nunca 500', async () => {
  await withServer(async ({ db, request, producerUrl }) => {
    await request('POST', '/admin/mode', { mode: 'lento', slow_delay_ms: 250 }, {}, producerUrl);
    const body = JSON.stringify({ event_id: 'evt_race', event_type: 'payment.approved', charge_id: 'chg_x', amount_cents: 100 });
    const sig = crypto.createHmac('sha256', 'whsec_ficticio_amplopay_local_dev').update(body).digest('hex');
    const send = () => fetch(`${producerUrl}/hook`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': sig, 'x-event-id': 'evt_race' }, body }).then(async (r) => ({ status: r.status, json: await r.json() }));
    const results = await Promise.all([send(), send(), send()]);
    assert.ok(results.every((r) => r.status === 200), JSON.stringify(results));
    assert.equal(results.filter((r) => r.json.duplicate === false).length, 1);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM producer_received_events WHERE event_id='evt_race'").get().n, 1);
  });
});

test('bug 6: /support/attention não expõe assinatura completa nem CPF completo', async () => {
  await withServer(async ({ request, newCharge, producerUrl }) => {
    await request('POST', '/admin/mode', { mode: '500' }, {}, producerUrl);
    const charge = await newCharge(19700);
    await request('POST', '/provider/simulate', { chargeId: charge.id, action: 'pay_pix' });
    const item = (await request('GET', '/support/attention')).body.items.find((i) => i.type === 'WEBHOOK_EXHAUSTED');
    assert.ok(item);
    assert.ok(item.webhook.signature.length < 20);
    assert.ok(!JSON.stringify(item).includes('12345678901'));
    assert.equal(item.webhook.payload.data.customer.document, '123.***.***-01');
  });
});

test('bug 7: valor em que a taxa consome tudo é rejeitado (AMOUNT_TOO_LOW); o menor valor válido passa', async () => {
  await withServer(async ({ request, db }) => {
    for (const amount of [1, 10, 50]) {
      const r = await request('POST', '/charges', { amount_cents: amount, currency: 'BRL', method: 'pix', customer }, { 'Idempotency-Key': nextKey('low') });
      assert.equal(r.status, 422, `amount ${amount}`);
      assert.equal(r.body.error.code, 'AMOUNT_TOO_LOW');
    }
    assert.equal(db.prepare('SELECT COUNT(*) n FROM charges').get().n, 0);
    // 52 centavos: 4% = 2, + 50 = 52 => líquido 0 (rejeita); 53: 2+50 = 52 => líquido 1
    const edge = await request('POST', '/charges', { amount_cents: 52, currency: 'BRL', method: 'pix', customer }, { 'Idempotency-Key': nextKey('low') });
    assert.equal(edge.status, 422);
    const ok = await request('POST', '/charges', { amount_cents: 53, currency: 'BRL', method: 'pix', customer }, { 'Idempotency-Key': nextKey('low') });
    assert.equal(ok.status, 201);
  });
  await withServer(async ({ request }) => {
    const r = await request('POST', '/charges', { amount_cents: 100, currency: 'BRL', method: 'pix', customer }, { 'Idempotency-Key': nextKey('cfg') });
    assert.equal(r.status, 422, 'respeita taxa configurada (5% + R$1,00)');
  }, { feePercentBps: 500, feeFixedCents: 100 });
});

test('bug 8: reaisParaCentavos (checkout e vendedor) trata pt-BR corretamente e rejeita lixo', () => {
  const cases = {
    '19,70': 1970, '197': 19700, '1.234,56': 123456, '1.500': 150000, '10.000': 1000000,
    '19.70': 1970, '19.7': 1970, 'R$ 19,70': 1970, '0,5': 50,
    '1e3': null, '0x10': null, '-5': null, '1,005': null, '1.23.456,00': null, '': null, '99999999999999999': null
  };
  for (const file of ['public/checkout.js', 'public/producer.js']) {
    const src = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    const fnSource = src.match(/function reaisParaCentavos[\s\S]*?\n  }\n/)[0];
    const convert = new Function(`${fnSource}; return reaisParaCentavos;`)();
    for (const [input, expected] of Object.entries(cases)) {
      assert.equal(convert(input), expected, `${file}: "${input}"`);
    }
  }
});

test('bug 9: reenvio manual não faz attempt_count passar de max_attempts', async () => {
  await withServer(async ({ request, newCharge, producerUrl }) => {
    await request('POST', '/admin/mode', { mode: '500' }, {}, producerUrl);
    const charge = await newCharge(19700);
    await request('POST', '/provider/simulate', { chargeId: charge.id, action: 'pay_pix' });
    let delivery = (await request('GET', '/webhooks/deliveries')).body.webhooks[0];
    assert.equal(delivery.status, 'FAILED');
    assert.equal(delivery.attempt_count, 3);
    // reenvio manual falhando
    delivery = (await request('POST', `/webhooks/deliveries/${delivery.id}/resend`)).body.webhook;
    assert.equal(delivery.attempt_count, 3);
    assert.equal(delivery.manual_attempt_count, 1);
    await request('POST', '/admin/mode', { mode: 'ok' }, {}, producerUrl);
    delivery = (await request('POST', `/webhooks/deliveries/${delivery.id}/resend`)).body.webhook;
    assert.equal(delivery.status, 'DELIVERED');
    assert.ok(delivery.attempt_count <= delivery.max_attempts);
    assert.equal(delivery.manual_attempt_count, 2);
    assert.deepEqual(delivery.attempts.map((a) => a.attempt_number), [1, 2, 3, 4, 5]);
    assert.deepEqual(delivery.attempts.map((a) => a.trigger_type), ['AUTO', 'AUTO', 'AUTO', 'MANUAL', 'MANUAL']);
  });
});

// ---------------- pontos menores ----------------

test('menor: JSON malformado => 400 INVALID_JSON; saque ignora alias ambíguo "amount"', async () => {
  await withServer(async ({ request }) => {
    const r = await request('POST', '/charges', '{bad json', { 'Idempotency-Key': nextKey() });
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'INVALID_JSON');
    const w = await request('POST', '/withdrawals', { amount: 100 }, { 'Idempotency-Key': nextKey('w') });
    assert.equal(w.status, 422);
  });
});

test('menor: GET /producer não expõe o segredo; PUT aceita só secret ou só url; URLs perigosas são recusadas', async () => {
  await withServer(async ({ request, db }) => {
    const got = (await request('GET', '/producer')).body.producer;
    assert.equal(got.secret, undefined);
    assert.equal(got.has_secret, true);
    assert.ok(got.secret_masked.includes('…'));
    assert.ok(!JSON.stringify(got).includes('whsec_ficticio_amplopay_local_dev'));

    const onlySecret = await request('PUT', '/producer', { secret: 'novo-segredo-123' });
    assert.equal(onlySecret.status, 200);
    assert.equal(onlySecret.body.producer.secret, undefined);
    assert.equal(db.prepare("SELECT value FROM producer_config WHERE key='secret'").get().value, 'novo-segredo-123');

    assert.equal((await request('PUT', '/producer', {})).status, 422);
    for (const url of ['ftp://x/y', 'file:///etc/passwd', 'http://169.254.169.254/latest', 'http://user:pw@localhost:4000/hook', 'http://metadata.google.internal/x']) {
      assert.equal((await request('PUT', '/producer', { url })).status, 422, url);
    }
    assert.equal((await request('POST', '/producer', { url: 'http://localhost:4000/hook' })).status, 200);
    assert.equal((await request('POST', '/producer', { url: 'https://meu-produtor.exemplo.com/hook' })).status, 200);
  });
});

test('menor: ledger_entries é append-only no banco (UPDATE e DELETE abortam)', async () => {
  await withServer(async ({ db, request, newCharge }) => {
    const charge = await newCharge(19700);
    await request('POST', '/provider/simulate', { chargeId: charge.id, action: 'pay_pix' });
    assert.throws(() => db.prepare('UPDATE ledger_entries SET amount_cents = 0').run(), /append-only/);
    assert.throws(() => db.prepare('DELETE FROM ledger_entries').run(), /append-only/);
    // o fluxo normal (liberação, estorno) segue funcionando só com INSERTs
    const refund = await request('POST', `/charges/${charge.id}/refund`, {}, { 'Idempotency-Key': nextKey('rf') });
    assert.equal(refund.status, 201);
  });
});

test('menor: simulate em cobrança já final não altera o provedor nem cria divergência', async () => {
  await withServer(async ({ request, newCharge }) => {
    const charge = await newCharge(8000, 'card');
    await request('POST', '/provider/simulate', { chargeId: charge.id, action: 'approve_card' });
    const r = await request('POST', '/provider/simulate', { chargeId: charge.id, action: 'decline_card' });
    assert.equal(r.status, 200);
    assert.equal(r.body.outcome, 'IGNORED_FINAL_STATE');
    assert.equal(r.body.charge.status, 'PAID');
    const tx = (await request('GET', `/provider/transactions/${r.body.provider_ref}`)).body.transaction;
    assert.equal(tx.status, 'CONFIRMED');
    const rec = (await request('GET', '/reconciliation')).body.rows.find((row) => row.id === charge.id);
    assert.equal(rec.issues.length, 0);
  });
});

test('menor: conciliação usa a taxa configurada no app (sem falso LEDGER_FEE_AMOUNT_MISMATCH)', async () => {
  await withServer(async ({ request, newCharge }) => {
    const charge = await newCharge(10000);
    await request('POST', '/provider/simulate', { chargeId: charge.id, action: 'pay_pix' });
    const rec = (await request('GET', '/reconciliation')).body.rows.find((row) => row.id === charge.id);
    assert.deepEqual(rec.issues.map((i) => i.type), []);
  }, { feePercentBps: 500, feeFixedCents: 100 });
});

test('menor: chargeback perdido sem saldo sinaliza negative_balance e bloqueia saque', async () => {
  await withServer(async ({ request, newCharge, db }) => {
    const charge = await newCharge(50000);
    await request('POST', '/provider/simulate', { chargeId: charge.id, action: 'pay_pix' });
    await request('POST', '/balance/release-pending');
    db.prepare("INSERT INTO ledger_entries (type,amount_cents,status,account,created_at) VALUES ('WITHDRAWAL_RESERVE',-47000,'POSTED','producer',?)").run(new Date().toISOString());
    const cb = await request('POST', `/charges/${charge.id}/chargeback`, {}, { 'Idempotency-Key': nextKey('cb') });
    await request('POST', `/chargebacks/${cb.body.chargeback.id}/resolve`, { result: 'LOST' }, { 'Idempotency-Key': nextKey('res') });
    const bal = (await request('GET', '/balance')).body;
    assert.equal(bal.negative_balance, true);
    assert.ok(bal.total_cents < 0);
    const w = await request('POST', '/withdrawals', { amount_cents: 100, provider_action: 'ok' }, { 'Idempotency-Key': nextKey('w') });
    assert.equal(w.status, 422);
    assert.equal(w.body.error.code, 'INSUFFICIENT_FUNDS');
  }, { balanceReleaseDelayMs: 1 });
});

test('menor: WEBHOOK_ASYNC não segura a resposta durante os retries e a entrega termina em segundo plano', async () => {
  await withServer(async ({ request, newCharge, producerUrl }) => {
    await request('POST', '/admin/mode', { mode: '500' }, {}, producerUrl);
    const charge = await newCharge(19700);
    const t0 = Date.now();
    const r = await request('POST', '/provider/simulate', { chargeId: charge.id, action: 'pay_pix' });
    assert.ok(Date.now() - t0 < 400, `respondeu em ${Date.now() - t0}ms`);
    assert.equal(r.body.charge.status, 'PAID');
    let delivery;
    for (let i = 0; i < 40; i++) {
      delivery = (await request('GET', '/webhooks/deliveries')).body.webhooks[0];
      if (delivery.status === 'FAILED') break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(delivery.status, 'FAILED');
    assert.equal(delivery.attempt_count, 3);
  }, { webhookAsync: true, webhookRetryDelaysMs: [300, 300] });
});
