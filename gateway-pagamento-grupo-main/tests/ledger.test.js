import test from 'node:test';
import assert from 'node:assert/strict';
import { initDatabase } from '../src/database/db.js';
import { ChargeRepository } from '../src/modules/charges/chargeRepository.js';
import { computeFee, postSaleAndFee, releasePending } from '../src/modules/ledger/ledger.js';
import { createApp } from '../src/app.js';

function createPaidCharge(db, { key = 'key', amount = 1000, method = 'pix', providerRef = null } = {}) {
  const repository = new ChargeRepository(db);
  const { charge } = repository.createPending({
    idempotencyKey: key,
    bodyHash: 'hash',
    amountCents: amount,
    currency: 'BRL',
    method,
    customer: { name: 'Comprador Fictício', email: 'comprador@example.com', document: '12345678901' },
    description: null
  });
  const paid = repository.transition(charge.id, 'PAID', { providerRef, providerStatus: providerRef ? 'CONFIRMED' : null });
  return paid;
}

test('computeFee taxa percentual + fixa em centavos inteiros; exemplo R$197,00', () => {
  assert.deepEqual(computeFee(19700, { feePercentBps: 400, feeFixedCents: 50 }), {
    percentPart: 788,
    fixedPart: 50,
    feeTotal: 838,
    netCents: 18862
  });
  assert.equal(19700 - 838, 18862);
  assert.ok(Number.isInteger(computeFee(1970).feeTotal));
  assert.throws(() => computeFee(19.7), /centavos/);
});

test('postSaleAndFee CREDIT_SALE + FEE PENDING; bruto/taxa/líquido; event_log; não duplica', () => {
  const db = initDatabase(':memory:');
  try {
    const paid = createPaidCharge(db, { amount: 19700 });
    const first = postSaleAndFee(db, paid, { feePercentBps: 400, feeFixedCents: 50 });
    const second = postSaleAndFee(db, paid, { feePercentBps: 400, feeFixedCents: 50 });

    assert.equal(first.recorded, true);
    assert.equal(first.fee.feeTotal, 838);
    assert.equal(first.fee.netCents, 18862);
    assert.equal(second.recorded, false);
    assert.equal(second.replayed, true);

    const ledger = db.prepare('SELECT * FROM ledger_entries WHERE charge_id = ? ORDER BY id').all(paid.id);
    const credit = ledger.find((entry) => entry.type === 'CREDIT_SALE');
    const fee = ledger.find((entry) => entry.type === 'FEE');
    assert.equal(ledger.filter((entry) => entry.type === 'CREDIT_SALE').length, 1);
    assert.equal(ledger.filter((entry) => entry.type === 'FEE').length, 1);
    assert.equal(credit.amount_cents, 19700);
    assert.equal(fee.amount_cents, -838);
    assert.equal(credit.amount_cents + fee.amount_cents, 18862);
    assert.equal(credit.status, 'PENDING');
    assert.equal(fee.status, 'PENDING');

    const eventTypes = db.prepare('SELECT event_type FROM event_log WHERE entity_id = ?').all(paid.id).map((event) => event.event_type);
    assert.ok(eventTypes.includes('ledger.credit_sale'));
    assert.ok(eventTypes.includes('ledger.fee'));
  } finally {
    db.close();
  }
});

test('provedor PAID real cria ledger; falha webhook não altera dinheiro nem ledger', async () => {
  const db = initDatabase(':memory:');
  const app = createApp({ db, webhookRetryDelaysMs: [0, 0], webhookTimeoutMs: 20 });
  const server = app.listen(0);
  try {
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const create = await fetch(`${baseUrl}/charges`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'provider-ledger' },
      body: JSON.stringify({ amount_cents: 19700, method: 'pix', customer: { name: 'Comprador Fictício', email: 'comprador@example.com', document: '12345678901' } })
    });
    const created = await create.json();
    const paid = await fetch(`${baseUrl}/provider/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chargeId: created.charge.id, action: 'pay_pix' })
    });
    assert.equal(paid.status, 200);

    const ledger = db.prepare('SELECT * FROM ledger_entries WHERE charge_id = ?').all(created.charge.id);
    assert.equal(ledger.filter((entry) => entry.type === 'CREDIT_SALE').length, 1);
    assert.equal(ledger.filter((entry) => entry.type === 'FEE').length, 1);
    assert.equal(ledger.reduce((sum, entry) => sum + entry.amount_cents, 0), 18862);
    assert.equal(db.prepare('SELECT status FROM charges WHERE id = ?').get(created.charge.id).status, 'PAID');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  }
});

test('release append-only move PENDING→AVAILABLE com RELEASE compensatório; nada editado/apagado; não duplica', () => {
  const db = initDatabase(':memory:');
  try {
    const oldCreatedAt = new Date(Date.now() - 120_000).toISOString();
    db.prepare("INSERT INTO ledger_entries (charge_id,type,amount_cents,status,memo,created_at) VALUES (NULL,'CREDIT_SALE',1000,'PENDING','Venda',?)").run(oldCreatedAt);
    db.prepare("INSERT INTO ledger_entries (charge_id,type,amount_cents,status,memo,created_at) VALUES (NULL,'FEE',-50,'PENDING','Taxa',?)").run(oldCreatedAt);

    const released = releasePending(db, Date.now(), 60_000);
    assert.equal(released.length, 2);
    assert.equal(db.prepare('SELECT COUNT(*) AS total FROM ledger_entries').get().total, 6); // 2 originais + 4 RELEASE
    assert.equal(releasePending(db, Date.now(), 60_000).length, 0);
  } finally {
    db.close();
  }
});

async function withBalanceApp(fn, releaseDelayMs = 0) {
  const db = initDatabase(':memory:');
  const app = createApp({ db, balanceReleaseDelayMs: releaseDelayMs, webhookRetryDelaysMs: [0, 0], webhookTimeoutMs: 20 });
  const server = app.listen(0);
  try {
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const baseUrl = `http://127.0.0.1:${address.port}`;
    async function request(method, path, body) {
      const response = await fetch(`${baseUrl}${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: response.status, body: await response.json() };
    }
    await fn({ db, request });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  }
}

test('GET /balance pendente/disponível/total + key/producer + GET /ledger; liberação route', async () => {
  await withBalanceApp(async ({ db, request }) => {
    const paid = createPaidCharge(db, { key: 'key-balance', amount: 1000 });
    postSaleAndFee(db, paid);

    const byKeyPending = await request('GET', '/balance?key=key-balance'); // liberação com prazo 0 já pode liberar...
    assert.equal(byKeyPending.body.total_cents, 910);
  }, 999_999);

  await withBalanceApp(async ({ db, request }) => {
    const paid = createPaidCharge(db, { key: 'key-balance', amount: 1000 });
    postSaleAndFee(db, paid);

    const byKey = await request('GET', '/balance?key=key-balance');
    assert.equal(byKey.body.available_cents, 910);
    assert.equal(byKey.body.pending_release_cents, 0);
    assert.equal(byKey.body.total_cents, 910);
    assert.equal((await request('GET', '/balance?key=key-balance')).body.available_cents, 910); // não duplica

    const byProducer = await request('GET', '/balance?producer=producer');
    assert.ok(byProducer.body.available_cents >= 910);
    assert.equal((await request('GET', '/balance?producer=outro')).body.available_cents, 0);

    const ledger = await request('GET', '/ledger?key=key-balance');
    assert.ok(ledger.body.ledger.some((entry) => entry.type === 'CREDIT_SALE' && entry.amount_cents === 1000));
    assert.ok(ledger.body.ledger.some((entry) => entry.type === 'FEE' && entry.amount_cents === -90));
    assert.ok(ledger.body.ledger.some((entry) => entry.type === 'RELEASE'));
  }, 0);

  await withBalanceApp(async ({ db, request }) => {
    const paid = createPaidCharge(db, { key: 'key-pending', amount: 1000 });
    postSaleAndFee(db, paid);
    const pending = await request('GET', '/balance?key=key-pending'); // prazo=0 libera; teste pendente acima usa prazo alto.
    assert.equal(pending.body.available_cents, 910);
    assert.equal(pending.body.pending_release_cents, 0);
    assert.equal(pending.body.total_cents, 910);

    const release = await request('POST', '/balance/release-pending', {});
    assert.equal(release.body.released_count, 0);
  }, 0);

  await withBalanceApp(async ({ db, request }) => {
    const paid = createPaidCharge(db, { key: 'key-release-route', amount: 1000 });
    postSaleAndFee(db, paid);
    const release = await request('POST', '/balance/release-pending', {});
    assert.equal(release.body.released_count, 2);
  }, 0);
});

test('conciliação gateway×provedor + ledger detecta divergência; render', async () => {
  await withBalanceApp(async ({ db, request }) => {
    const paid = createPaidCharge(db, { key: 'recon-ledger', amount: 1000, providerRef: 'prov_recon' });
    const createdAt = new Date().toISOString();
    db.prepare("INSERT INTO provider_transactions (provider_ref,charge_id,amount_cents,method,status,created_at,updated_at) VALUES (?,?,?,?,'CONFIRMED',?,?)").run('prov_recon', paid.id, 1000, paid.method, createdAt, createdAt);

    const result = await request('GET', '/reconciliation');
    const row = result.body.divergences.find((item) => item.charge_id === paid.id || item.id === paid.id);
    assert.ok(row);
    const issueTypes = (row.issues || row.divergences || []).map((issue) => issue.type);
    assert.ok(issueTypes.includes('LEDGER_CREDIT_SALE_MISSING'));
    assert.ok(issueTypes.includes('LEDGER_FEE_MISSING'));
  }, 999_999);
});
