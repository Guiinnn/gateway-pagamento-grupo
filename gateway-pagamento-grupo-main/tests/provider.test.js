import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { initDatabase } from '../src/database/db.js';
import { ChargeRepository } from '../src/modules/charges/chargeRepository.js';
import { FakeProvider } from '../src/modules/provider/fakeProvider.js';
import { CHARGE_STATES } from '../src/modules/charges/chargeStateMachine.js';

function validCharge(method = 'pix', overrides = {}) {
  return {
    amount_cents: 1970,
    currency: 'BRL',
    method,
    customer: { name: 'Comprador Fictício', email: 'comprador@example.com', document: '12345678901' },
    ...overrides
  };
}

async function withServer(fn, overrides = {}) {
  const db = initDatabase(':memory:');
  const app = createApp({
    db,
    providerTimeoutMs: 20,
    webhookRetryDelaysMs: [0, 0],
    webhookTimeoutMs: 50,
    ...overrides
  });
  const server = app.listen(0);
  try {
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

    async function createCharge(method = 'pix', overrides = {}, key = `key-${method}-${Math.random()}`) {
      const result = await request('POST', '/charges', validCharge(method, overrides), { 'Idempotency-Key': key });
      assert.equal(result.status, 201);
      return result.body.charge;
    }

    async function simulate(chargeId, action, extra = {}) {
      return request('POST', '/provider/simulate', { chargeId, action, ...extra });
    }

    await fn({ request, db, createCharge, simulate, app });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  }
}

test('Pix: pay_pix confirma; pay_pix_silent deixa PENDING; reconcile consulta provedor (Caso A)', async () => {
  await withServer(async ({ createCharge, simulate, request, db }) => {
    const paidPix = await createCharge('pix');
    const paidResult = await simulate(paidPix.id, 'pay_pix');
    assert.equal(paidResult.status, 200);
    assert.equal(paidResult.body.charge.status, CHARGE_STATES.PAID);
    assert.equal(paidResult.body.charge.provider_status, 'CONFIRMED');
    assert.ok(paidResult.body.charge.provider_ref);

    const silentPix = await createCharge('pix');
    const silentResult = await simulate(silentPix.id, 'pay_pix_silent');
    assert.equal(silentResult.status, 200);
    assert.equal(silentResult.body.outcome, 'PROVIDER_CONFIRMED_GATEWAY_NOT_NOTIFIED');
    assert.equal(silentResult.body.charge.status, CHARGE_STATES.PENDING);
    assert.equal(silentResult.body.charge.provider_status, 'CONFIRMED');

    const providerRef = silentResult.body.charge.provider_ref;
    const providerTx = db.prepare('SELECT * FROM provider_transactions WHERE provider_ref = ?').get(providerRef);
    assert.equal(providerTx.status, 'CONFIRMED');

    const reconciled = await request('POST', `/charges/${silentPix.id}/reconcile`, {});
    assert.equal(reconciled.status, 200);
    assert.equal(reconciled.body.resolved, true);
    assert.equal(reconciled.body.charge.status, CHARGE_STATES.PAID);
    assert.equal(reconciled.body.provider.status, 'CONFIRMED');
  });
});

test('Cartão: approve_card responde pago; decline_card recusado', async () => {
  await withServer(async ({ createCharge, simulate }) => {
    const approved = await createCharge('card');
    const approvedResult = await simulate(approved.id, 'approve_card');
    assert.equal(approvedResult.body.charge.status, CHARGE_STATES.PAID);
    assert.equal(approvedResult.body.charge.provider_status, 'CONFIRMED');

    const declined = await createCharge('card');
    const declinedResult = await simulate(declined.id, 'decline_card');
    assert.equal(declinedResult.body.charge.status, CHARGE_STATES.DECLINED);
    assert.equal(declinedResult.body.charge.provider_status, 'DECLINED');
  });
});

test('delay responde atrasado e confirma; timeout e error500 viram UNKNOWN, nunca FAILED/DECLINED', async () => {
  await withServer(async ({ createCharge, simulate }) => {
    const delayed = await createCharge('pix');
    const delayedResult = await simulate(delayed.id, 'delay');
    assert.equal(delayedResult.body.outcome, 'CONFIRMED_LATE');
    assert.equal(delayedResult.body.charge.status, CHARGE_STATES.PAID);

    const timedOut = await createCharge('card');
    const timeoutResult = await simulate(timedOut.id, 'timeout');
    assert.equal(timeoutResult.body.outcome, 'TIMEOUT');
    assert.equal(timeoutResult.body.charge.status, CHARGE_STATES.UNKNOWN);
    assert.equal(timeoutResult.body.charge.provider_status, 'TIMEOUT');
    assert.notEqual(timeoutResult.body.charge.status, CHARGE_STATES.FAILED);
    assert.notEqual(timeoutResult.body.charge.status, CHARGE_STATES.DECLINED);

    const error500 = await createCharge('pix');
    const errorResult = await simulate(error500.id, 'error500');
    assert.equal(errorResult.body.outcome, 'ERROR_500');
    assert.equal(errorResult.body.charge.status, CHARGE_STATES.UNKNOWN);
    assert.equal(errorResult.body.charge.provider_status, 'ERROR_500');
    assert.notEqual(errorResult.body.charge.status, CHARGE_STATES.FAILED);
    assert.notEqual(errorResult.body.charge.status, CHARGE_STATES.DECLINED);
  });
});

test('combinação inválida ação x método e ação inválida retornam 422; cobrança continua PENDING', async () => {
  await withServer(async ({ createCharge, simulate, request, db }) => {
    const pix = await createCharge('pix');
    const pixMismatch = await simulate(pix.id, 'approve_card');
    assert.equal(pixMismatch.status, 422);
    assert.equal(pixMismatch.body.error.code, 'ACTION_METHOD_MISMATCH');

    const pixStatus = await request('GET', `/charges/${pix.id}`);
    assert.equal(pixStatus.body.charge.status, CHARGE_STATES.PENDING);
    const pixProviderCount = db.prepare('SELECT COUNT(*) AS total FROM provider_transactions WHERE charge_id = ?').get(pix.id).total;
    assert.equal(pixProviderCount, 0);

    const card = await createCharge('card');
    const cardMismatch = await simulate(card.id, 'pay_pix');
    assert.equal(cardMismatch.status, 422);
    assert.equal(cardMismatch.body.error.code, 'ACTION_METHOD_MISMATCH');
    const cardStatus = await request('GET', `/charges/${card.id}`);
    assert.equal(cardStatus.body.charge.status, CHARGE_STATES.PENDING);

    const invalid = await createCharge('pix');
    const invalidResult = await request('POST', '/provider/simulate', { chargeId: invalid.id, action: 'pagar_pix' });
    assert.equal(invalidResult.status, 422);
    assert.equal(invalidResult.body.error.code, 'VALIDATION_ERROR');
    const invalidStatus = await request('GET', `/charges/${invalid.id}`);
    assert.equal(invalidStatus.body.charge.status, CHARGE_STATES.PENDING);
  });
});

test('POST /provider/events com event_id único; aviso duplicado não duplica; eventos conclusivos; provider refs', async () => {
  await withServer(async ({ createCharge, request, db }) => {
    const charge = await createCharge('pix');
    const event = {
      id: 'pev_3001',
      type: 'payment.approved',
      event_type: 'payment.approved',
      chargeId: charge.id,
      charge_id: charge.id,
      provider_ref: 'prov_3001',
      amount_cents: charge.amount_cents,
      status: 'CONFIRMED'
    };

    const first = await request('POST', '/provider/events', event);
    assert.equal(first.status, 200);
    assert.equal(first.body.applied, true);
    assert.equal(first.body.duplicate, false);

    const repeated = await request('POST', '/provider/events', event);
    assert.equal(repeated.status, 200);
    assert.equal(repeated.body.duplicate, true);
    assert.equal(repeated.body.applied, false);

    const providerEvents = db.prepare('SELECT COUNT(*) AS total FROM provider_events WHERE provider_event_id = ?').get(event.id).total;
    assert.equal(providerEvents, 1);
    const providerEventLog = db.prepare(`
      SELECT COUNT(*) AS total FROM event_log WHERE event_type = 'provider.event' AND entity_id = ?
    `).get(charge.id).total;
    assert.equal(providerEventLog, 1);

    const chargeRow = db.prepare('SELECT * FROM charges WHERE id = ?').get(charge.id);
    assert.equal(chargeRow.status, CHARGE_STATES.PAID);
    assert.equal(chargeRow.provider_ref, event.provider_ref);

    const providerTx = await request('GET', `/provider/transactions/${event.provider_ref}`);
    assert.equal(providerTx.status, 200);
    assert.equal(providerTx.body.transaction.status, 'CONFIRMED');
  });
});

test('eventos provider declinado, falha e expiração; evento sem cobrança não quebra; evento incompleto 422', async () => {
  await withServer(async ({ createCharge, request }) => {
    async function eventFor(type, status, target) {
      const id = `pev_${target.toLowerCase()}`;
      const created = await createCharge('card', {}, `key-${id}`);
      const result = await request('POST', '/provider/events', { id, type, status, charge_id: created.id });
      assert.equal(result.body.applied, true);
      const fetched = await request('GET', `/charges/${created.id}`);
      assert.equal(fetched.body.charge.status, target);
    }

    await eventFor('payment.declined', 'DECLINED', CHARGE_STATES.DECLINED);
    await eventFor('payment.failed', 'FAILED', CHARGE_STATES.FAILED);
    await eventFor('payment.expired', 'EXPIRED', CHARGE_STATES.EXPIRED);

    const orphan = await request('POST', '/provider/events', { id: 'pev_orphan', type: 'payment.approved', status: 'CONFIRMED', charge_id: 'chg_inexistente' });
    assert.equal(orphan.status, 200);
    assert.equal(orphan.body.applied, false);

    const incomplete = await request('POST', '/provider/events', { type: 'payment.approved' });
    assert.equal(incomplete.status, 422);
  });
});

test('reconcile: PENDING/UNKNOWN só saem com resultado conclusivo; UNKNOWN nunca volta PENDING; ERROR_500 não vira DECLINED', async () => {
  await withServer(async ({ createCharge, request, db }) => {
    async function chargeWithProviderStatus(status, key) {
      const created = await createCharge('card', {}, key);
      const providerRef = `prov_${key}`;
      const now = new Date().toISOString();
      db.prepare(`
        INSERT INTO provider_transactions (
          provider_ref, charge_id, idempotency_key, amount_cents, method, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(providerRef, created.id, key, created.amount_cents, created.method, status, now, now);
      db.prepare("UPDATE charges SET status = 'UNKNOWN', provider_ref = ?, provider_status = ? WHERE id = ?")
        .run(providerRef, status, created.id);
      return created.id;
    }

    const confirmedId = await chargeWithProviderStatus('CONFIRMED', 'recon-paid');
    const confirmed = await request('POST', `/charges/${confirmedId}/reconcile`, {});
    assert.equal(confirmed.body.charge.status, CHARGE_STATES.PAID);

    const declinedId = await chargeWithProviderStatus('DECLINED', 'recon-declined');
    const declined = await request('POST', `/charges/${declinedId}/reconcile`, {});
    assert.equal(declined.body.charge.status, CHARGE_STATES.DECLINED);

    const failedId = await chargeWithProviderStatus('FAILED', 'recon-failed');
    const failed = await request('POST', `/charges/${failedId}/reconcile`, {});
    assert.equal(failed.body.charge.status, CHARGE_STATES.FAILED);

    const expiredId = await chargeWithProviderStatus('EXPIRED', 'recon-expired');
    const expired = await request('POST', `/charges/${expiredId}/reconcile`, {});
    assert.equal(expired.body.charge.status, CHARGE_STATES.EXPIRED);

    const error500Id = await chargeWithProviderStatus('ERROR_500', 'recon-error500');
    const error500 = await request('POST', `/charges/${error500Id}/reconcile`, {});
    assert.equal(error500.body.resolved, false);
    assert.equal(error500.body.charge.status, CHARGE_STATES.UNKNOWN);
    assert.notEqual(error500.body.charge.status, CHARGE_STATES.DECLINED);

    const pendingProviderId = await chargeWithProviderStatus('PENDING', 'recon-pending');
    db.prepare("UPDATE charges SET status = 'UNKNOWN' WHERE id = ?").run(pendingProviderId);
    const pendingProvider = await request('POST', `/charges/${pendingProviderId}/reconcile`, {});
    assert.equal(pendingProvider.body.resolved, false);
    assert.equal(pendingProvider.body.charge.status, CHARGE_STATES.UNKNOWN);
  });
});

test('modo ativo persistido em provider_config; usar modo ativo quando action não é informada', async () => {
  await withServer(async ({ request, db, createCharge, app }) => {
    const initial = await request('GET', '/provider/mode');
    assert.equal(initial.body.active_mode, 'pay_pix');

    const set = await request('POST', '/provider/mode', { active_mode: 'approve_card' });
    assert.equal(set.status, 200);
    assert.equal(set.body.active_mode, 'approve_card');

    const persisted = db.prepare("SELECT value FROM provider_config WHERE key = 'active_mode'").get().value;
    assert.equal(persisted, 'approve_card');

    const repository = app.locals.repository;
    const anotherProvider = new FakeProvider({ db, repository });
    assert.equal(anotherProvider.getActiveMode(), 'approve_card');

    const card = await createCharge('card');
    const simulated = await request('POST', '/provider/simulate', { chargeId: card.id });
    assert.equal(simulated.body.outcome, 'CONFIRMED');
    assert.equal(simulated.body.charge.status, CHARGE_STATES.PAID);

    const invalid = await request('POST', '/provider/mode', { mode: 'acao_invalida' });
    assert.equal(invalid.status, 422);
  });
});
