import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createApp } from '../src/app.js';
import { createProducerReceiver } from '../src/producerReceiver.js';
import { initDatabase } from '../src/database/db.js';
import { setProducerConfig } from '../src/modules/webhooks/producerConfig.js';

const secret = 'whsec_ficticio_amplopay_local_dev';

async function listen(server) {
  if (!server.listening) await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return `http://127.0.0.1:${address.port}`;
}

async function close(server) {
  if (!server?.listening) return;
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
}

async function withServer(fn) {
  const db = initDatabase(':memory:');
  const app = createApp({
    db,
    providerTimeoutMs: 50,
    webhookRetryDelaysMs: [0, 0],
    webhookTimeoutMs: 50,
    balanceReleaseDelayMs: 999_999
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  async function request(method, path, body, headers = {}) {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: response.status, body: await response.json() };
  }

  try { await fn({ db, app, request }); } finally { await close(server); db.close(); }
}

function validCharge(amountCents, method = 'pix') {
  return {
    amount_cents: amountCents,
    currency: 'BRL',
    method,
    customer: { name: 'Comprador Fictício', email: 'comprador@example.com', document: '12345678901' },
    description: 'Cenário fictício'
  };
}

function seedAvailable(db, amountCents, account = 'producer') {
  db.prepare(`
    INSERT INTO ledger_entries (charge_id,type,amount_cents,status,account,memo,created_at)
    VALUES (NULL,'CREDIT_SALE',?,'AVAILABLE',?,'Saldo fictício para teste',?)
  `).run(amountCents, account, new Date().toISOString());
}

function ledgerFor(db, { chargeId = null, withdrawalId = null } = {}) {
  if (chargeId) return db.prepare('SELECT * FROM ledger_entries WHERE charge_id = ? ORDER BY id').all(chargeId);
  return db.prepare('SELECT * FROM ledger_entries WHERE withdrawal_id = ? ORDER BY id').all(withdrawalId);
}

function availableCents(db) {
  return Number(db.prepare(`
    SELECT COALESCE(SUM(amount_cents),0) AS total FROM ledger_entries
    WHERE account='producer' AND status IN ('AVAILABLE','POSTED','RELEASED')
  `).get().total || 0);
}

test('Caso A: Pix pago e não creditado; provider CONFIRMED + gateway PENDING; divergência; reconcile; sem duplicar', async () => {
  await withServer(async ({ db, request }) => {
    const created = await request('POST', '/charges', validCharge(19700), { 'Idempotency-Key': 'caso-a-pix-19700' });
    assert.equal(created.status, 201);
    const chargeId = created.body.charge.id;
    assert.equal(created.body.charge.status, 'PENDING');
    assert.equal(created.body.charge.amount_cents, 19700);

    const simulated = await request('POST', '/provider/simulate', { chargeId, action: 'pay_pix_silent' });
    assert.equal(simulated.status, 200);
    assert.equal(simulated.body.outcome, 'PROVIDER_CONFIRMED_GATEWAY_NOT_NOTIFIED');
    assert.equal(simulated.body.charge.status, 'PENDING');
    assert.equal(simulated.body.charge.provider_status, 'CONFIRMED');

    const providerRef = simulated.body.charge.provider_ref;
    assert.ok(providerRef);
    const providerTransaction = db.prepare('SELECT * FROM provider_transactions WHERE provider_ref = ?').get(providerRef);
    assert.equal(providerTransaction.status, 'CONFIRMED');
    assert.equal(providerTransaction.amount_cents, 19700);

    const supportBefore = await request('GET', `/support/${chargeId}`);
    assert.ok(supportBefore.body.divergences.some((item) => item.type === 'PROVIDER_PAID_GATEWAY_NOT_PAID'));
    const reconciliation = await request('GET', '/reconciliation');
    assert.ok(reconciliation.body.divergences.some((item) =>
      item.charge_id === chargeId && item.issues.some((issue) => issue.type === 'PROVIDER_PAID_GATEWAY_NOT_PAID')
    ));
    assert.equal(ledgerFor(db, { chargeId }).length, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS total FROM provider_events WHERE charge_id = ? AND event_type = ?').get(chargeId, 'payment.approved').total, 0);

    const reconciled = await request('POST', `/charges/${chargeId}/reconcile`, {});
    assert.equal(reconciled.status, 200);
    assert.equal(reconciled.body.resolved, true);
    assert.equal(reconciled.body.charge.status, 'PAID');
    assert.equal(reconciled.body.provider.status, 'CONFIRMED');

    let ledger = ledgerFor(db, { chargeId });
    const credit = ledger.find((entry) => entry.type === 'CREDIT_SALE');
    const fee = ledger.find((entry) => entry.type === 'FEE');
    assert.equal(credit.amount_cents, 19700);
    assert.equal(fee.amount_cents, -838); // 4% + R$0,50; líquido 18862
    assert.equal(credit.amount_cents + fee.amount_cents, 18862);
    assert.ok(db.prepare('SELECT id FROM webhook_deliveries WHERE charge_id = ? AND event_type = ?').get(chargeId, 'payment.approved'));

    const repeated = await request('POST', `/charges/${chargeId}/reconcile`, {});
    assert.equal(repeated.body.charge.status, 'PAID');
    ledger = ledgerFor(db, { chargeId });
    assert.equal(ledger.filter((entry) => entry.type === 'CREDIT_SALE').length, 1);
    assert.equal(ledger.filter((entry) => entry.type === 'FEE').length, 1);

    const supportAfter = await request('GET', `/support/${chargeId}`);
    assert.ok(!supportAfter.body.divergences.some((item) => item.type === 'PROVIDER_PAID_GATEWAY_NOT_PAID'));
    assert.ok(!supportAfter.body.divergences.some((item) => item.type === 'LEDGER_CREDIT_SALE_MISSING'));
    assert.ok(!supportAfter.body.divergences.some((item) => item.type === 'LEDGER_FEE_MISSING'));
  });
});

test('Caso B: saque R$480 timeout; PROCESSING→UNKNOWN→COMPLETED; reserva; query por chave; não pagar 2x', async () => {
  await withServer(async ({ db, request }) => {
    const amountCents = 48000;
    const key = 'caso-b-saque-48000';
    seedAvailable(db, amountCents);
    const availableBefore = availableCents(db);

    const created = await request('POST', '/withdrawals', { amount_cents: amountCents, provider_action: 'timeout' }, { 'Idempotency-Key': key });
    assert.equal(created.status, 201);
    const withdrawal = created.body.withdrawal;
    const withdrawalId = withdrawal.id;
    assert.ok(withdrawalId.startsWith('wdr_'));
    assert.equal(withdrawal.amount_cents, amountCents);
    assert.equal(withdrawal.currency, 'BRL');
    assert.equal(withdrawal.status, 'UNKNOWN');
    assert.equal(withdrawal.provider_status, 'TIMEOUT');
    assert.ok(!['FAILED', 'REFUSED'].includes(withdrawal.status));

    const eventsBefore = db.prepare("SELECT * FROM event_log WHERE entity_type='withdrawal' AND entity_id=? ORDER BY id").all(withdrawalId);
    assert.ok(eventsBefore.some((event) => event.from_status === 'PROCESSING' && event.to_status === 'UNKNOWN'));
    assert.ok(eventsBefore.some((event) => event.event_type === 'withdrawal.created' && event.to_status === 'PROCESSING'));

    let withdrawalLedger = ledgerFor(db, { withdrawalId });
    const reserve = withdrawalLedger.find((entry) => entry.type === 'WITHDRAWAL_RESERVE');
    assert.equal(reserve.amount_cents, -amountCents);
    assert.equal(reserve.status, 'POSTED');
    assert.equal(withdrawalLedger.filter((entry) => entry.type === 'WITHDRAWAL_RESERVE').length, 1);
    assert.equal(withdrawalLedger.filter((entry) => entry.type === 'WITHDRAWAL_RELEASED').length, 0);
    assert.equal(availableCents(db), availableBefore - amountCents);

    const inconclusive = await request('POST', `/withdrawals/${withdrawalId}/reconcile`, {});
    assert.equal(inconclusive.body.reconciled, false);
    assert.equal(inconclusive.body.withdrawal.status, 'UNKNOWN');
    assert.equal(availableCents(db), availableBefore - amountCents);

    db.prepare(`
      INSERT INTO provider_config (key,value) VALUES (?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value
    `).run(`withdrawal_provider_${key}`, 'CONCLUÍDO'); // consulta simulada pela Idempotency-Key

    const reconciled = await request('POST', `/withdrawals/${withdrawalId}/reconcile`, {});
    assert.equal(reconciled.body.reconciled, true);
    assert.equal(reconciled.body.withdrawal.status, 'COMPLETED');
    assert.equal(reconciled.body.provider_status_seen, 'CONCLUÍDO');
    assert.equal(reconciled.body.provider.status, 'CONCLUÍDO');
    assert.equal(reconciled.body.provider.key, key);

    withdrawalLedger = ledgerFor(db, { withdrawalId });
    assert.equal(withdrawalLedger.filter((entry) => entry.type === 'WITHDRAWAL_RESERVE').length, 1);
    assert.equal(withdrawalLedger.filter((entry) => entry.type === 'WITHDRAWAL_RELEASED').length, 0);
    assert.equal(withdrawalLedger.filter((entry) => entry.type === 'WITHDRAWAL_COMPLETED').length, 0);
    assert.equal(availableCents(db), availableBefore - amountCents);

    const repeated = await request('POST', `/withdrawals/${withdrawalId}/reconcile`, {});
    assert.equal(repeated.body.reconciled, false);
    assert.equal(repeated.body.withdrawal.status, 'COMPLETED');
    assert.equal(ledgerFor(db, { withdrawalId }).filter((entry) => entry.type === 'WITHDRAWAL_RESERVE').length, 1);
    assert.equal(ledgerFor(db, { withdrawalId }).filter((entry) => entry.type === 'WITHDRAWAL_RELEASED').length, 0);
    assert.equal(availableCents(db), availableBefore - amountCents);

    // Não reproduzir Caso B original incorreto FALHOU + WITHDRAWAL_RELEASED + CONCLUÍDO.
    assert.ok(!withdrawalLedger.some((entry) => entry.memo?.includes('FALHOU')));
  });
});

test('Caso C: EV-3001 payment.approved; receptor 301; 3 tentativas; Location; Reenviar; dinheiro inalterado', async () => {
  const db = initDatabase(':memory:');
  const receiverApp = createProducerReceiver({ db, config: { webhookSecret: secret } });
  const receiverServer = receiverApp.listen(0, '127.0.0.1');
  let redirectHits = 0;
  const redirectServer = createServer((_req, res) => { redirectHits++; res.end('não seguir'); });
  let appServer;
  let app;
  let appBaseUrl;

  try {
    const receiverBaseUrl = await listen(receiverServer);
    const redirectBaseUrl = await listen(redirectServer);
    setProducerConfig(db, { url: `${receiverBaseUrl}/hook`, secret });

    const receiverMode = await fetch(`${receiverBaseUrl}/admin/mode`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: '301', redirect_target: `${redirectBaseUrl}/final`, reset_seen: true })
    });
    assert.equal(receiverMode.status, 200);
    assert.equal((await receiverMode.json()).mode, '301');

    app = createApp({ db, webhookRetryDelaysMs: [0, 0], webhookTimeoutMs: 500, providerTimeoutMs: 50 });
    appServer = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => appServer.once('listening', resolve));
    const address = appServer.address();
    assert.ok(address && typeof address === 'object');
    appBaseUrl = `http://127.0.0.1:${address.port}`;

    const chargeResponse = await fetch(`${appBaseUrl}/charges`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'caso-c-ev-3001' },
      body: JSON.stringify(validCharge(19700))
    });
    assert.equal(chargeResponse.status, 201);
    const charge = (await chargeResponse.json()).charge;

    app.locals.repository.transition(charge.id, 'PAID', { providerStatus: 'CONFIRMED', eventType: 'test.paid', summary: 'Simulação teste Caso C.' });
    const ledgerSnapshotBeforeWebhook = db.prepare('SELECT * FROM ledger_entries ORDER BY id').all();

    await app.locals.webhookService.dispatch(app.locals.repository.findById(charge.id), 'payment.approved', { eventId: 'EV-3001' });

    const deliveriesResponse = await fetch(`${appBaseUrl}/webhooks/deliveries?event_type=payment.approved`);
    const deliveries = (await deliveriesResponse.json()).webhooks;
    const delivery = deliveries.find((item) => item.event_id === 'EV-3001');
    assert.ok(delivery);
    assert.equal(delivery.charge_id, charge.id);
    assert.equal(delivery.event_type, 'payment.approved');
    assert.equal(delivery.status, 'FAILED');
    assert.equal(delivery.attempt_count, 3);
    assert.equal(delivery.max_attempts, 3);
    assert.equal(delivery.last_http_status, 301);
    assert.equal(delivery.attempts.length, 3);
    assert.ok(delivery.payload_json || delivery.payload);
    assert.ok(delivery.signature);

    delivery.attempts.forEach((attempt, index) => {
      assert.equal(attempt.attempt_number, index + 1);
      assert.equal(attempt.trigger_type, 'AUTO');
      assert.equal(attempt.http_status, 301);
      assert.equal(attempt.outcome, 'REDIRECT_BLOCKED');
    });
    assert.equal(delivery.attempts[0].redirect_location, `${redirectBaseUrl}/final`);
    assert.ok(delivery.attempts.every((attempt) => attempt.redirect_location === `${redirectBaseUrl}/final`));
    assert.ok(delivery.attempts.every((attempt) => attempt.response_body !== undefined));
    assert.ok(delivery.attempts.every((attempt) => attempt.duration_ms >= 0));
    assert.equal(redirectHits, 0, 'não pode seguir Location');
    assert.ok(db.prepare('SELECT id FROM event_log WHERE entity_id=? AND event_type=?').get(charge.id, 'webhook.failed'));

    const supportResponse = await fetch(`${appBaseUrl}/support/${charge.id}`);
    const support = await supportResponse.json();
    const supportedDelivery = support.webhooks.find((item) => item.event_id === 'EV-3001');
    assert.ok(supportedDelivery);
    assert.ok(supportedDelivery.signature.endsWith('…'));
    assert.equal(supportedDelivery['X-Signature'], supportedDelivery.signature);
    assert.ok(!supportedDelivery.signature.includes(delivery.signature.slice(15)));
    assert.equal(support.webhook_attempts.filter((attempt) => attempt.http_status === 301).length >= 3, true);
    assert.ok(support.webhooks.some((item) => item.event_id === 'EV-3001'));

    const receiverLogsResponse = await fetch(`${receiverBaseUrl}/logs`);
    const receiverLogs = (await receiverLogsResponse.json()).logs.filter((log) => log.event_id === 'EV-3001');
    assert.equal(receiverLogs.length, 3);
    assert.ok(receiverLogs.every((log) => log.signature_valid === 1));
    assert.ok(receiverLogs.every((log) => log.response_status === 301));
    assert.ok(receiverLogs.every((log) => log.x_signature.endsWith('…')));

    const attentionResponse = await fetch(`${appBaseUrl}/support/attention`);
    const attention = await attentionResponse.json();
    assert.ok(attention.items.some((item) => item.type === 'WEBHOOK_EXHAUSTED' && item.entity_id === delivery.id));

    assert.deepEqual(db.prepare('SELECT * FROM ledger_entries ORDER BY id').all(), ledgerSnapshotBeforeWebhook);

    // Receptor ok + reenvio manual.
    const okResponse = await fetch(`${receiverBaseUrl}/admin/mode`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: 'ok' }) });
    assert.equal(okResponse.status, 200);
    const resendResponse = await fetch(`${appBaseUrl}/webhooks/deliveries/${delivery.id}/resend`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(resendResponse.status, 200);
    const resent = (await resendResponse.json()).webhook;
    assert.equal(resent.status, 'DELIVERED');
    assert.equal(resent.attempt_count, 3, 'envio manual contado à parte');
    assert.equal(resent.manual_attempt_count, 1);
    assert.equal(resent.attempts.filter((attempt) => attempt.trigger_type === 'AUTO').length, 3);
    const manualAttempts = resent.attempts.filter((attempt) => attempt.trigger_type === 'MANUAL');
    assert.equal(manualAttempts.length, 1);
    assert.equal(manualAttempts[0].outcome, 'SUCCESS');
    assert.equal(manualAttempts[0].http_status, 200);
    assert.equal(redirectHits, 0);
    assert.deepEqual(db.prepare('SELECT * FROM ledger_entries ORDER BY id').all(), ledgerSnapshotBeforeWebhook);
  } finally {
    await close(appServer);
    await close(receiverServer);
    await close(redirectServer);
    db.close();
  }
});

test('Caso D: arquivo só escrita com 5 seções, fatos, hipóteses, confirmações, resposta e escalonamento', async () => {
  const source = await readFile(new URL('../casos/caso-d.md', import.meta.url), 'utf8');
  assert.ok(source.includes('# Caso D'));
  for (const heading of ['## O que sei (fatos)', '## O que suponho (hipóteses)', '## O que preciso confirmar', '## Resposta ao produtor', '## Ticket de escalonamento ao time técnico']) {
    assert.ok(source.includes(heading), heading);
  }
  assert.ok(source.includes('a preencher pelo autor') === false); // campo pertence a LEIAME.md

  // Conteúdo mínimo exigido: fatos separados de hipóteses, sem inventar ID/status,
  // sem prometer prazo, sem chamar UNKNOWN de falha e sem pagar/cobrar 2x.
  assert.ok(source.includes('**Não inventar.**'));
  assert.ok(source.includes('São hipóteses, não fatos.'));
  assert.ok(source.includes('não chamar `UNKNOWN` de `FALHOU`'));
  assert.ok(source.includes('não cobrar/pagar 2x'));
  assert.ok(source.includes('sem liberar `UNKNOWN`'));
  assert.ok(source.includes('sem pagar 2x'));
  assert.ok(source.includes('não prometer prazo não confirmado'));
  assert.ok(source.includes('Idempotency-Key'));
  assert.ok(source.includes('próximo retorno concreto'));
  assert.ok(!/\b(chg_[0-9a-f]{6,})\b/.test(source), 'Caso D não pode inventar um ID real');
});
