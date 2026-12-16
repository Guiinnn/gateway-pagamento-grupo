import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { initDatabase } from '../src/database/db.js';
import { postSaleAndFee, releasePending, reverseSaleAndFee } from '../src/modules/ledger/ledger.js';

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

  async function request(method, path, body, headers = {}) {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: response.status, body: await response.json() };
  }

  try { await fn({ db, app, request }); } finally { await new Promise((resolve) => server.close(resolve)); db.close(); }
}

function chargeBody(amountCents = 19700) {
  return { amount_cents: amountCents, currency: 'BRL', method: 'pix', customer: { name: 'Comprador Fictício', email: 'comprador@example.com', document: '12345678901' } };
}

async function createPaidCharge(request, db, key, amountCents = 19700) {
  const created = await request('POST', '/charges', chargeBody(amountCents), { 'Idempotency-Key': key });
  assert.equal(created.status, 201);
  const chargeId = created.body.charge.id;
  const paid = await request('POST', '/provider/simulate', { chargeId, action: 'pay_pix' });
  assert.equal(paid.body.charge.status, 'PAID');
  return chargeId;
}

function adjustments(db, chargeId) {
  return db.prepare("SELECT * FROM ledger_entries WHERE charge_id=? AND type='ADJUSTMENT' ORDER BY id").all(chargeId);
}

function originals(db, chargeId) {
  return db.prepare("SELECT * FROM ledger_entries WHERE charge_id=? AND type IN ('CREDIT_SALE','FEE') ORDER BY id").all(chargeId);
}

async function balance(request) { return (await request('GET', '/balance')).body; }

test('Estorno total em venda paga; reversão append-only; saldo; idempotência; conflito; só PAID', async () => {
  await withServer(async ({ db, request }) => {
    const created = await request('POST', '/charges', chargeBody(), { 'Idempotency-Key': 'refund-pending' });
    const pendingId = created.body.charge.id;
    const pendingAttempt = await request('POST', `/charges/${pendingId}/refund`, {}, { 'Idempotency-Key': 'refund-pending-1' });
    assert.equal(pendingAttempt.status, 422);
    assert.equal(pendingAttempt.body.error.code, 'CHARGE_NOT_PAID');
    const partialAttempt = await request('POST', `/charges/${pendingId}/refund`, { amount_cents: 1 }, { 'Idempotency-Key': 'refund-partial-1' });
    assert.equal(partialAttempt.status, 422);
    assert.equal(partialAttempt.body.error.code, 'PARTIAL_REFUND_NOT_SUPPORTED');

    const chargeId = await createPaidCharge(request, db, 'refund-paid');
    const beforeOriginals = originals(db, chargeId);
    const credit = beforeOriginals.find((entry) => entry.type === 'CREDIT_SALE');
    const fee = beforeOriginals.find((entry) => entry.type === 'FEE');
    assert.equal(credit.amount_cents, 19700);
    assert.equal(fee.amount_cents, -838);
    const before = await balance(request);
    const key = 'refund-idem';
    const reason = 'Pedido cancelado';

    const refunded = await request('POST', `/charges/${chargeId}/refund`, { reason }, { 'Idempotency-Key': key });
    assert.equal(refunded.status, 201);
    assert.equal(refunded.body.replayed, false);
    assert.equal(refunded.body.refund.charge_id, chargeId);
    assert.equal(refunded.body.refund.amount_cents, 19700);

    const after = await balance(request);
    assert.equal(after.total_cents, before.total_cents - (19700 - 838));
    assert.equal(after.available_cents + after.pending_release_cents, after.total_cents);

    const originalAfter = originals(db, chargeId);
    assert.deepEqual(originalAfter, beforeOriginals); // nada foi editado/apagado
    const reversal = adjustments(db, chargeId);
    assert.equal(reversal.length, 2);
    const reversalCredit = reversal.find((entry) => Number(entry.amount_cents) === -19700);
    const reversalFee = reversal.find((entry) => Number(entry.amount_cents) === 838);
    assert.ok(reversalCredit && reversalFee);
    assert.equal(reversalCredit.amount_cents, -credit.amount_cents);
    assert.equal(reversalFee.amount_cents, -fee.amount_cents);
    assert.equal(Number(credit.amount_cents) + Number(fee.amount_cents) + Number(reversalCredit.amount_cents) + Number(reversalFee.amount_cents), 0);

    const charge = db.prepare('SELECT * FROM charges WHERE id=?').get(chargeId);
    assert.equal(charge.status, 'PAID'); // PAID original permanece; não há transição para REFUNDED
    assert.ok(db.prepare("SELECT id FROM event_log WHERE entity_id=? AND event_type='charge.refund'").get(chargeId));
    const support = await request('GET', `/support/${chargeId}`);
    assert.equal(support.body.refunds.length, 1);
    assert.ok(support.body.events.some((event) => event.event_type === 'charge.refund'));
    assert.ok(support.body.ledger.some((entry) => entry.type === 'ADJUSTMENT'));

    const replay = await request('POST', `/charges/${chargeId}/refund`, { reason }, { 'Idempotency-Key': key });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.replayed, true);
    assert.equal(adjustments(db, chargeId).length, 2);
    assert.equal((await balance(request)).total_cents, after.total_cents);

    const conflict = await request('POST', `/charges/${chargeId}/refund`, { reason: 'outro' }, { 'Idempotency-Key': key });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error.code, 'IDEMPOTENCY_KEY_CONFLICT');
    const second = await request('POST', `/charges/${chargeId}/refund`, {}, { 'Idempotency-Key': 'refund-other-key' });
    assert.equal(second.status, 409);
    assert.equal(second.body.error.code, 'CHARGE_ALREADY_REFUNDED');
  });
});

test('Reversão preserva bucket PENDING ou AVAILABLE; saldo por cobrança volta a zero', () => {
  const db = initDatabase(':memory:');
  const now = new Date().toISOString();

  function insertPaidCharge(id) {
    db.prepare(`INSERT INTO charges (id,idempotency_key,body_hash,amount_cents,currency,method,status,customer_name,customer_email,customer_document,created_at,updated_at)
      VALUES (?,?,?,?,'BRL','pix','PAID','Fictício','comprador@example.com','12345678901',?,?)`).run(id, 'key-' + id, 'hash-' + id, 19700, now, now);
    postSaleAndFee(db, { id, amount_cents: 19700 });
  }

  function contributions(id) {
    const row = db.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN status='PENDING' THEN amount_cents ELSE 0 END),0) AS pending,
        COALESCE(SUM(CASE WHEN status IN ('AVAILABLE','POSTED','RELEASED') THEN amount_cents ELSE 0 END),0) AS available
      FROM ledger_entries WHERE charge_id=?
    `).get(id);
    return { pending: Number(row.pending), available: Number(row.available) };
  }

  try {
    insertPaidCharge('chg_pending_rev');
    assert.equal(contributions('chg_pending_rev').pending, 18862);
    reverseSaleAndFee(db, { id: 'chg_pending_rev', amount_cents: 19700 }, { referenceId: 'test-pending' });
    assert.deepEqual(contributions('chg_pending_rev'), { pending: 0, available: 0 });

    insertPaidCharge('chg_release_rev');
    releasePending(db, Date.now(), 0, { account: 'producer' });
    // `chg_pending_rev` já revertido; `chg_release_rev` agora AVAILABLE.
    assert.equal(contributions('chg_release_rev').available, 18862);
    reverseSaleAndFee(db, { id: 'chg_release_rev', amount_cents: 19700 }, { referenceId: 'test-available' });
    assert.deepEqual(contributions('chg_release_rev'), { pending: 0, available: 0 });
  } finally { db.close(); }
});

test('Estorno PENDING seguido de liberação não libera originais já revertidos', async () => {
  await withServer(async ({ db, request }) => {
    const chargeId = await createPaidCharge(request, db, 'refund-pending-then-release');
    const originalIds = originals(db, chargeId).map((entry) => entry.id);
    const refunded = await request('POST', `/charges/${chargeId}/refund`, {}, { 'Idempotency-Key': 'refund-pending-then-release-key' });
    assert.equal(refunded.status, 201);
    const afterRefund = await balance(request); // `GET /balance` também chama `releasePending`; liberação posterior explícita testada abaixo.

    const released = releasePending(db, Date.now(), 0);
    assert.ok(released.every((entry) => !originalIds.includes(entry.original_id)));
    const afterRelease = await balance(request);
    assert.equal(afterRelease.total_cents, afterRefund.total_cents);
    const contributions = db.prepare(`
      SELECT COALESCE(SUM(CASE WHEN status='PENDING' THEN amount_cents ELSE 0 END),0) AS pending,
             COALESCE(SUM(CASE WHEN status IN ('AVAILABLE','POSTED','RELEASED') THEN amount_cents ELSE 0 END),0) AS available
      FROM ledger_entries WHERE charge_id=?
    `).get(chargeId);
    assert.equal(Number(contributions.pending), 0);
    assert.equal(Number(contributions.available), 0);
  });
});

test('Chargeback OPEN→WON não muda saldo; OPEN→LOST reverte venda+taxa; idempotência; não pagar/duplicar', async () => {
  await withServer(async ({ db, request }) => {
    const chargeId = await createPaidCharge(request, db, 'chargeback-paid');
    const before = await balance(request);
    const key = 'chargeback-create';
    const created = await request('POST', `/charges/${chargeId}/chargeback`, { reason: 'Disputa fictícia' }, { 'Idempotency-Key': key });
    assert.equal(created.status, 201);
    assert.equal(created.body.chargeback.status, 'OPEN');
    assert.deepEqual(await balance(request), before); // OPEN não mexe saldo
    assert.equal(adjustments(db, chargeId).length, 0);

    const replay = await request('POST', `/charges/${chargeId}/chargeback`, { reason: 'Disputa fictícia' }, { 'Idempotency-Key': key });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.replayed, true);
    const conflict = await request('POST', `/charges/${chargeId}/chargeback`, { reason: 'outro' }, { 'Idempotency-Key': key });
    assert.equal(conflict.status, 409);

    const resolveKey = 'chargeback-resolve-won';
    const won = await request('POST', `/chargebacks/${created.body.chargeback.id}/resolve`, { result: 'WON' }, { 'Idempotency-Key': resolveKey });
    assert.equal(won.body.chargeback.status, 'WON');
    assert.deepEqual(await balance(request), before);
    assert.equal(adjustments(db, chargeId).length, 0);
    const replayWon = await request('POST', `/chargebacks/${created.body.chargeback.id}/resolve`, { result: 'WON' }, { 'Idempotency-Key': resolveKey });
    assert.equal(replayWon.body.replayed, true);
    const conflictWon = await request('POST', `/chargebacks/${created.body.chargeback.id}/resolve`, { result: 'LOST' }, { 'Idempotency-Key': resolveKey });
    assert.equal(conflictWon.status, 409);

    // Segunda cobrança para LOST.
    const lostChargeId = await createPaidCharge(request, db, 'chargeback-lost-paid');
    const lostBefore = await balance(request);
    const lostCreated = await request('POST', `/charges/${lostChargeId}/chargeback`, {}, { 'Idempotency-Key': 'chargeback-lost-create' });
    const lostKey = 'chargeback-lost-resolve';
    const lost = await request('POST', `/chargebacks/${lostCreated.body.chargeback.id}/resolve`, { result: 'LOST' }, { 'Idempotency-Key': lostKey });
    assert.equal(lost.body.chargeback.status, 'LOST');
    const lostAfter = await balance(request);
    assert.equal(lostAfter.total_cents, lostBefore.total_cents - 18862);
    assert.equal(adjustments(db, lostChargeId).length, 2);
    assert.ok(originals(db, lostChargeId).length === 2); // originais preservados

    const replayLost = await request('POST', `/chargebacks/${lostCreated.body.chargeback.id}/resolve`, { result: 'LOST' }, { 'Idempotency-Key': lostKey });
    assert.equal(replayLost.body.replayed, true);
    assert.equal(adjustments(db, lostChargeId).length, 2);
    const repeated = await request('POST', `/chargebacks/${lostCreated.body.chargeback.id}/resolve`, { result: 'LOST' }, { 'Idempotency-Key': 'chargeback-lost-repeat' });
    assert.equal(repeated.status, 409);
    const refundAfterLost = await request('POST', `/charges/${lostChargeId}/refund`, {}, { 'Idempotency-Key': 'refund-after-lost' });
    assert.equal(refundAfterLost.status, 409);

    const support = await request('GET', `/support/${lostChargeId}`);
    assert.equal(support.body.chargebacks[0].status, 'LOST');
    assert.equal(support.body.refunded, true);
  });
});

test('Conciliação detecta provedor REFUNDED/CHARGEBACKED sem reversão; reversão existente remove divergência correspondente', async () => {
  await withServer(async ({ db, request }) => {
    const refundedChargeId = await createPaidCharge(request, db, 'provider-refunded');
    db.prepare("UPDATE provider_transactions SET status='REFUNDED' WHERE charge_id=?").run(refundedChargeId);
    let reconciliation = await request('GET', '/reconciliation');
    assert.ok(reconciliation.body.divergences.some((item) => item.charge_id === refundedChargeId && item.issues.some((issue) => issue.type === 'PROVIDER_REFUNDED_GATEWAY_NOT_REFUNDED')));
    await request('POST', `/charges/${refundedChargeId}/refund`, {}, { 'Idempotency-Key': 'provider-refunded-reversal' });
    reconciliation = await request('GET', '/reconciliation');
    assert.ok(!reconciliation.body.divergences.some((item) => item.charge_id === refundedChargeId && item.issues.some((issue) => issue.type === 'PROVIDER_REFUNDED_GATEWAY_NOT_REFUNDED')));

    const chargebackChargeId = await createPaidCharge(request, db, 'provider-chargebacked');
    db.prepare("UPDATE provider_transactions SET status='CHARGEBACKED' WHERE charge_id=?").run(chargebackChargeId);
    reconciliation = await request('GET', '/reconciliation');
    assert.ok(reconciliation.body.divergences.some((item) => item.charge_id === chargebackChargeId && item.issues.some((issue) => issue.type === 'PROVIDER_CHARGEBACK_GATEWAY_NOT_ADJUSTED')));
  });
});

test('Estorno após liberação exige saldo disponível; não paga 2x nem cria reversão se insuficiente', async () => {
  await withServer(async ({ db, request }) => {
    const chargeId = await createPaidCharge(request, db, 'refund-after-withdrawal');
    releasePending(db, Date.now(), 0);
    const amountCents = 18862; // 4% + R$0,50 sobre R$197; saldo líquido disponível
    const withdrawn = await request('POST', '/withdrawals', { amount_cents: amountCents, provider_action: 'ok' }, { 'Idempotency-Key': 'withdraw-before-refund' });
    assert.equal(withdrawn.body.withdrawal.status, 'COMPLETED');

    const originalsBefore = originals(db, chargeId);
    const adjustmentsBefore = adjustments(db, chargeId); // reserva/devoluça saque não são ADJUSTMENT; deve estar vazio
    const balanceBefore = await balance(request);
    const refund = await request('POST', `/charges/${chargeId}/refund`, {}, { 'Idempotency-Key': 'refund-after-withdrawal-key' });
    assert.equal(refund.status, 422);
    assert.equal(refund.body.error.code, 'INSUFFICIENT_FUNDS');
    assert.equal(refund.body.error.details.available_cents, balanceBefore.available_cents);
    assert.equal(refund.body.error.details.amount_cents, amountCents);
    assert.deepEqual(originals(db, chargeId), originalsBefore);
    assert.deepEqual(adjustments(db, chargeId), adjustmentsBefore);
    assert.equal(db.prepare('SELECT COUNT(*) AS total FROM refunds').get().total, 0);
  });
});
