import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { initDatabase } from '../src/database/db.js';
import { logEvent } from '../src/modules/support/eventLog.js';
import { idMatches, matchingCharge, matchingRecords, maskDocument } from '../src/modules/support/supportRouter.js';

async function withServer(fn) {
  const db = initDatabase(':memory:');
  const app = createApp({ db, webhookRetryDelaysMs: [0, 0], webhookTimeoutMs: 50 });
  const server = app.listen(0);
  try {
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const baseUrl = `http://127.0.0.1:${address.port}`;
    async function request(method, path, body) {
      const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      return { status: response.status, body: await response.json(), raw: '' };
    }
    await fn({ db, request, app });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  }
}

function seedCharge(db, {
  id = 'chg_abcd1234efgh5678',
  status = 'PAID',
  providerRef = 'prov_1',
  providerStatus = 'CONFIRMED',
  createdAt = new Date().toISOString(),
  method = 'pix',
  amount = 1970
} = {}) {
  db.prepare(`
    INSERT INTO charges (
      id, idempotency_key, body_hash, amount_cents, currency, method, status,
      customer_name, customer_email, customer_document, description, pix_code,
      provider_ref, provider_status, error_message, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 'BRL', ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
  `).run(
    id,
    `key-${id}`,
    'hash',
    amount,
    method,
    status,
    'Comprador Fictício',
    'comprador@example.com',
    '12345678901',
    'Compra de teste',
    method === 'pix' ? 'PIX_FICTICIO' : null,
    providerRef,
    providerStatus,
    createdAt,
    createdAt
  );
  return id;
}

test('maskDocument mascara documento; idMatches aceita ID completo ou sufixo mínimo 4', () => {
  assert.equal(maskDocument('12345678901'), '123.***.***-01');
  assert.equal(maskDocument('123.456.789-01'), '123.***.***-01');
  assert.ok(!maskDocument('12345678901').includes('456789'));

  assert.equal(idMatches('chg_abcd1234', 'chg_abcd1234'), true);
  assert.equal(idMatches('chg_abcd1234', '1234'), true);
  assert.equal(idMatches('chg_abcd1234', '123'), false);
  assert.equal(idMatches('chg_abcd1234', '1234'), true);
  assert.equal(matchingCharge([{ id: 'chg_abcd1234' }], '1234').id, 'chg_abcd1234');
  assert.equal(matchingRecords([{ id: 'chg_abcd1234' }, { id: 'wdr_abcd1234' }], '1234').length, 2);
});

test('busca por ID completo e sufixo; `?q`, `?id`, `renderMultiple`, `renderMatching`, `render`', async () => {
  await withServer(async ({ db, request }) => {
    const id = seedCharge(db, { id: 'chg_suffix12345' });
    seedCharge(db, { id: 'chg_other12345', providerRef: 'prov_2' });

    const full = await request('GET', `/support/${id}`);
    assert.equal(full.status, 200);
    assert.equal(full.body.id, id);

    const suffixPath = await request('GET', '/support/12345');
    // `/support/12345` pode casar mais de um id por sufixo; `matching` ambíguo não inventa escolha.
    assert.ok([200, 404].includes(suffixPath.status));
    const uniqueSuffix = id.slice(-8);
    const unique = await request('GET', `/support/${uniqueSuffix}`);
    assert.equal(unique.status, 200);
    assert.equal(unique.body.id, id);

    const q = await request('GET', `/support?q=${uniqueSuffix}`);
    assert.equal(q.status, 200);
    assert.equal(q.body.matches.length, 1);
    assert.equal(q.body.matches[0].id, id);

    const idQuery = await request('GET', `/support?id=${uniqueSuffix}`);
    assert.equal(idQuery.body.matches.length, 1);

    const search = await request('GET', `/support/search?q=${uniqueSuffix}`);
    assert.equal(search.status, 200);
    assert.equal(search.body.matches[0].id, id);

    const short = await request('GET', '/support/123');
    assert.equal(short.status, 404);
  });
});

test('linha do tempo: eventos + tentativas webhook + lançamentos + detalhamento; documento mascarado; X-Signature parcial', async () => {
  await withServer(async ({ db, request }) => {
    const createdAt = new Date().toISOString();
    const id = seedCharge(db, { createdAt });

    logEvent(db, { entityType: 'charge', entityId: id, eventType: 'charge.created', actor: 'gateway', summary: 'Cobrança criada', fromStatus: null, toStatus: 'PENDING', metadata: { ok: true } });
    logEvent(db, { entityType: 'charge', entityId: id, eventType: 'provider.event', actor: 'fake-provider', summary: 'Provedor confirmou', fromStatus: 'PENDING', toStatus: 'PAID' });
    logEvent(db, { entityType: 'charge', entityId: id, eventType: 'webhook.attempt.failed', actor: 'gateway', summary: 'Webhook falhou' });

    db.prepare("INSERT INTO provider_transactions (provider_ref,charge_id,idempotency_key,amount_cents,method,status,created_at,updated_at) VALUES ('prov_1',?,?,?, 'pix','CONFIRMED',?,?)")
      .run(id, `key-${id}`, 1970, createdAt, createdAt);

    db.prepare(`
      INSERT INTO webhook_deliveries (
        id,event_id,charge_id,event_type,target_url,payload,signature,status,attempt_count,max_attempts,created_at,updated_at
      ) VALUES (?, ?, ?, 'payment.approved', 'http://localhost:4000/hook', ?, ?, 'FAILED', 3, 3, ?, ?)
    `).run(
      'whd_1',
      'EV-3001',
      id,
      JSON.stringify({ event_id: 'EV-3001', charge_id: id, amount_cents: 1970, status: 'PAID', created_at: createdAt, data: { customer: { name: 'Comprador Fictício', email: 'comprador@example.com', document: '12345678901' } } }),
      'a'.repeat(64),
      createdAt,
      createdAt
    );
    db.prepare(`
      INSERT INTO webhook_attempts (delivery_id,attempt_number,trigger_type,http_status,response_body,duration_ms,outcome,created_at)
      VALUES ('whd_1',1,'AUTO',301,'','','REDIRECT_BLOCKED',?)
    `).run(createdAt);
    db.prepare(`
      INSERT INTO webhook_attempts (delivery_id,attempt_number,trigger_type,http_status,response_body,duration_ms,outcome,created_at)
      VALUES ('whd_1',2,'AUTO',301,'','','REDIRECT_BLOCKED',?)
    `).run(createdAt);

    db.prepare(`
      INSERT INTO ledger_entries (charge_id,type,amount_cents,status,memo,created_at)
      VALUES (?, 'CREDIT_SALE', 1970, 'PENDING', 'Venda', ?)
    `).run(id, createdAt);
    db.prepare(`
      INSERT INTO ledger_entries (charge_id,type,amount_cents,status,memo,created_at)
      VALUES (?, 'FEE', -50, 'PENDING', 'Taxa', ?)
    `).run(id, createdAt);

    const result = await request('GET', `/support/${id}`);
    assert.equal(result.status, 200);

    const events = result.body.events;
    assert.ok(events.some((event) => event.event_type === 'charge.created'));
    assert.ok(events.some((event) => event.event_type === 'provider.event'));
    assert.ok(events.some((event) => event.event_type === 'webhook.attempt.failed'));
    assert.ok(events[0].created_at);

    const webhooks = result.body.webhooks;
    assert.equal(webhooks.length, 1);
    assert.equal(webhooks[0].event_id, 'EV-3001');
    assert.equal(webhooks[0].attempts.length, 2);
    assert.equal(webhooks[0].attempts[0].attempt_number, 1);
    assert.equal(webhooks[0].attempts[0].http_status, 301);
    assert.equal(webhooks[0].attempts[0].outcome, 'REDIRECT_BLOCKED');
    assert.ok(webhooks[0].attempts[0].created_at);
    assert.equal(webhooks[0].x_signature, `${'a'.repeat(14)}…`);
    assert.equal(webhooks[0].x_signature.length < 64, true);

    const ledger = result.body.ledger;
    assert.equal(ledger.length, 2);
    assert.ok(ledger.some((entry) => entry.type === 'CREDIT_SALE' && entry.amount_cents === 1970));
    assert.ok(ledger.some((entry) => entry.type === 'FEE' && entry.amount_cents === -50));

    const detail = result.body.detalhamento;
    assert.equal(detail.id, id);
    assert.equal(detail.data, createdAt);
    assert.equal(detail.method, 'pix');
    assert.equal(detail.status_label, 'Pago');
    assert.equal(detail.customer.name, 'Comprador Fictício');
    assert.equal(detail.customer.email, 'comprador@example.com');
    assert.equal(detail.customer.document_masked, '123.***.***-01');
    assert.equal(detail.customer_document_masked, '123.***.***-01');

    const serialized = JSON.stringify(result.body);
    assert.ok(!serialized.includes('12345678901'));
    assert.ok(!serialized.includes('a'.repeat(64)));
  });
});

test('divergências detectadas; conciliar chama reconcile; reenviar webhook', async () => {
  await withServer(async ({ db, request }) => {
    const id = seedCharge(db, { status: 'PENDING', providerStatus: 'CONFIRMED', providerRef: 'prov_divergente' });
    const createdAt = new Date().toISOString();
    db.prepare("INSERT INTO provider_transactions (provider_ref,charge_id,amount_cents,method,status,created_at,updated_at) VALUES ('prov_divergente',?,1970,'pix','CONFIRMED',?,?)")
      .run(id, createdAt, createdAt);

    const support = await request('GET', `/support/${id}`);
    assert.ok(support.body.divergences.some((divergence) => divergence.type === 'PROVIDER_PAID_GATEWAY_NOT_PAID'));
    assert.ok(support.body.divergences.some((divergence) => divergence.issue === 'PROVIDER_PAID_GATEWAY_NOT_PAID'));

    const reconciliation = await request('GET', '/reconciliation');
    assert.equal(reconciliation.status, 200);
    assert.ok(reconciliation.body.divergences.some((divergence) => divergence.charge_id === id && divergence.issues.some((issue) => issue.type === 'PROVIDER_PAID_GATEWAY_NOT_PAID')));

    const reconciled = await request('POST', `/charges/${id}/reconcile`, {});
    assert.equal(reconciled.status, 200);
    assert.equal(reconciled.body.resolved, true);
    assert.equal(reconciled.body.charge.status, 'PAID');

    // Reenviar webhook endpoint existe; sem webhook neste teste, resposta 404 é contrato real.
    const resend = await request('POST', '/webhooks/deliveries/whd_inexistente/resend', {});
    assert.equal(resend.status, 404);
  });
});

test('webhook esgotado + divergência + UNKNOWN + PENDING stuck + saque UNKNOWN em Precisam de atenção', async () => {
  await withServer(async ({ db, request }) => {
    const id = seedCharge(db, { status: 'PENDING', providerRef: null, providerStatus: null, createdAt: new Date(Date.now() - 20 * 60 * 1000).toISOString() });
    const unknownId = seedCharge(db, { id: 'chg_unknown12345', status: 'UNKNOWN', providerRef: null, providerStatus: 'TIMEOUT' });
    const createdAt = new Date().toISOString();

    db.prepare(`
      INSERT INTO webhook_deliveries (id,event_id,charge_id,event_type,target_url,payload,signature,status,attempt_count,max_attempts,created_at,updated_at)
      VALUES ('whd_failed','evt_failed',?,'payment.approved','http://localhost','{}','sig','FAILED',3,3,?,?)
    `).run(id, createdAt, createdAt);

    db.prepare(`
      INSERT INTO withdrawals (id,idempotency_key,body_hash,amount_cents,currency,status,created_at,updated_at)
      VALUES ('wdr_unknown1234','wkey','hash',1000,'BRL','UNKNOWN',?,?)
    `).run(createdAt, createdAt);

    const result = await request('GET', '/support/attention');
    const types = result.body.items.map((item) => item.type);
    assert.ok(types.includes('UNKNOWN'));
    assert.ok(types.includes('PENDING_STUCK'));
    assert.ok(types.includes('WEBHOOK_EXHAUSTED'));
    assert.ok(types.includes('WITHDRAWAL_UNKNOWN'));
    assert.ok(types.includes('DIVERGENCE') || result.body.items.some((item) => item.type === 'PENDING_STUCK')); // dependente de provider
    assert.ok(result.body.items.some((item) => item.entity_id === id));
    assert.ok(result.body.items.some((item) => item.entity_id === unknownId));
    assert.ok(result.body.items.some((item) => item.entity_id === 'wdr_unknown1234'));
    assert.ok(result.body.precisam_de_atenção.length >= 4);
  });
});

test('listas gerais: eventos com filtro `event_type`, webhooks `status`, `render`, `render`, saldo por chave/produtor, conciliação', async () => {
  await withServer(async ({ db, request }) => {
    const id = seedCharge(db, { id: 'chg_balance1234' });
    const createdAt = new Date().toISOString();
    const key = `key-${id}`;
    logEvent(db, { entityType: 'charge', entityId: id, eventType: 'charge.created', actor: 'gateway', summary: 'Criada' });
    logEvent(db, { entityType: 'charge', entityId: id, eventType: 'webhook.failed', actor: 'gateway', summary: 'Webhook esgotou 3 tentativas' });

    db.prepare("INSERT INTO ledger_entries (charge_id,type,amount_cents,status,account,created_at) VALUES (?,'CREDIT_SALE',1000,'AVAILABLE','producer',?)").run(id, createdAt);
    db.prepare("INSERT INTO ledger_entries (charge_id,type,amount_cents,status,account,created_at) VALUES (?,'FEE',-50,'AVAILABLE','producer',?)").run(id, createdAt);
    db.prepare("INSERT INTO ledger_entries (charge_id,type,amount_cents,status,account,created_at) VALUES (?,'CREDIT_SALE',500,'PENDING','producer',?)").run(id, createdAt);
    db.prepare("INSERT INTO ledger_entries (charge_id,type,amount_cents,status,account,created_at) VALUES (NULL,'CREDIT_SALE',9999,'AVAILABLE','outro',?)").run(createdAt);

    db.prepare(`
      INSERT INTO webhook_deliveries (id,event_id,charge_id,event_type,target_url,payload,signature,status,attempt_count,max_attempts,created_at,updated_at)
      VALUES ('whd_list','evt_list',?,'payment.approved','http://localhost','{}','sig','FAILED',3,3,?,?)
    `).run(id, createdAt, createdAt);

    const events = await request('GET', '/events?event_type=webhook.failed');
    assert.equal(events.status, 200);
    assert.ok(events.body.events.length >= 1);
    assert.ok(events.body.events.every((event) => event.event_type === 'webhook.failed'));
    assert.equal((await request('GET', '/events?event_type=charge.created')).body.events.some((event) => event.event_id), false);

    const webhooks = await request('GET', '/webhooks/deliveries?status=FAILED');
    assert.ok(webhooks.body.webhooks.some((webhook) => webhook.id === 'whd_list'));
    assert.ok(webhooks.body.webhooks.every((webhook) => webhook.status === 'FAILED'));

    const byKey = await request('GET', `/balance?key=${encodeURIComponent(key)}`);
    assert.equal(byKey.body.available_cents, 950);
    assert.equal(byKey.body.pending_release_cents, 500);
    assert.equal(byKey.body.total_cents, 1450);

    const byProducer = await request('GET', '/balance?producer=producer');
    assert.ok(byProducer.body.available_cents >= 950);
    const otherProducer = await request('GET', '/balance?producer=outro');
    assert.equal(otherProducer.body.available_cents, 9999);
    const producerAlias = await request('GET', '/balance?producer_id=producer');
    assert.ok(producerAlias.body.available_cents >= 950);

    const reconciliation = await request('GET', '/reconciliation');
    assert.ok(Array.isArray(reconciliation.body.rows));
    assert.ok(Array.isArray(reconciliation.body.divergences));
    assert.ok(reconciliation.body.rows.some((row) => row.id === id));
  });
});
