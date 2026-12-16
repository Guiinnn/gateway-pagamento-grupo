import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { initDatabase } from '../src/database/db.js';

function validCharge(overrides = {}) {
  return {
    amount_cents: 1970,
    currency: 'BRL',
    method: 'pix',
    customer: {
      name: 'Comprador Fictício',
      email: 'comprador@example.com',
      document: '12345678901'
    },
    description: 'Compra simulada',
    ...overrides
  };
}

async function withServer(fn) {
  const db = initDatabase(':memory:');
  const app = createApp({ db });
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
      const json = await response.json();
      return { status: response.status, body: json };
    }

    await fn({ request, db });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  }
}

test('POST /charges cria cobrança PENDING, Pix sintético e event_log; GET consulta e lista', async () => {
  await withServer(async ({ request, db }) => {
    const created = await request('POST', '/charges', validCharge(), { 'Idempotency-Key': 'cobranca-1' });
    assert.equal(created.status, 201);
    assert.equal(created.body.replayed, false);

    const charge = created.body.charge;
    assert.ok(charge.id.startsWith('chg_'));
    assert.equal(charge.amount_cents, 1970);
    assert.equal(charge.currency, 'BRL');
    assert.equal(charge.method, 'pix');
    assert.equal(charge.status, 'PENDING');
    assert.equal(charge.idempotency_key, 'cobranca-1');
    assert.match(charge.pix_code, /FICTICIO/);
    assert.equal(charge.customer.name, 'Comprador Fictício');

    const fetched = await request('GET', `/charges/${charge.id}`);
    assert.equal(fetched.status, 200);
    assert.equal(fetched.body.charge.id, charge.id);

    const listed = await request('GET', '/charges');
    assert.equal(listed.status, 200);
    assert.equal(listed.body.charges.length, 1);
    assert.equal(listed.body.charges[0].id, charge.id);

    const missing = await request('GET', '/charges/chg_inexistente');
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error.code, 'CHARGE_NOT_FOUND');

    const events = db.prepare('SELECT event_type FROM event_log WHERE entity_type = ? AND entity_id = ?')
      .all('charge', charge.id);
    assert.ok(events.some((event) => event.event_type === 'charge.created'));
  });
});

test('validação zod rejeita valor, método, comprador e e-mail inválidos', async () => {
  await withServer(async ({ request }) => {
    const invalidCases = [
      validCharge({ amount_cents: 19.7 }),
      validCharge({ amount_cents: 0 }),
      validCharge({ amount_cents: -100 }),
      validCharge({ method: 'boleto' }),
      validCharge({ customer: { name: '', email: 'comprador@example.com', document: '123' } }),
      validCharge({ customer: { name: 'Comprador', email: 'email-inválido', document: '123' } }),
      validCharge({ customer: { name: 'Comprador', email: 'comprador@example.com', document: '' } })
    ];

    for (const body of invalidCases) {
      const result = await request('POST', '/charges', body);
      assert.equal(result.status, 422);
      assert.equal(result.body.error.code, 'VALIDATION_ERROR');
      assert.ok(Array.isArray(result.body.error.details));
    }
  });
});

test('Idempotency-Key: mesma chave + mesmo corpo replay 200; corpo diferente 409; sem chave nova', async () => {
  await withServer(async ({ request, db }) => {
    const body = validCharge();
    const key = 'chave-repetida';
    const first = await request('POST', '/charges', body, { 'Idempotency-Key': key });
    assert.equal(first.status, 201);
    assert.equal(first.body.replayed, false);

    const replay = await request('POST', '/charges', body, { 'Idempotency-Key': key });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.replayed, true);
    assert.equal(replay.body.charge.id, first.body.charge.id);

    const conflict = await request('POST', '/charges', validCharge({ amount_cents: 2000 }), { 'Idempotency-Key': key });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error.code, 'IDEMPOTENCY_KEY_CONFLICT');

    const noKeyOne = await request('POST', '/charges', body);
    const noKeyTwo = await request('POST', '/charges', body);
    assert.equal(noKeyOne.status, 201);
    assert.equal(noKeyTwo.status, 201);
    assert.notEqual(noKeyOne.body.charge.id, noKeyTwo.body.charge.id);
    assert.notEqual(noKeyOne.body.charge.id, first.body.charge.id);

    const count = db.prepare('SELECT COUNT(*) AS total FROM charges').get().total;
    assert.equal(count, 3);
  });
});

test('replay preserva chave e corpo canônico; chave só com espaços conta como sem chave', async () => {
  await withServer(async ({ request }) => {
    const body = validCharge();
    const key = 'chave-canonica';
    await request('POST', '/charges', body, { 'Idempotency-Key': key });
    const replay = await request('POST', '/charges', body, { 'Idempotency-Key': ` ${key} ` });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.replayed, true);

    const freshOne = await request('POST', '/charges', body, { 'Idempotency-Key': '   ' });
    const freshTwo = await request('POST', '/charges', body, { 'Idempotency-Key': '' });
    assert.notEqual(freshOne.body.charge.id, freshTwo.body.charge.id);
  });
});
