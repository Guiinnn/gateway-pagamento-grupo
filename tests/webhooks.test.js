import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createApp } from '../src/app.js';
import { createProducerReceiver } from '../src/producerReceiver.js';
import { initDatabase } from '../src/database/db.js';
import { setProducerConfig } from '../src/modules/webhooks/producerConfig.js';
import { generateId, signHmac, verifyHmac } from '../src/utils/crypto.js';
import { CHARGE_STATES } from '../src/modules/charges/chargeStateMachine.js';

const secret = 'whsec_ficticio_amplopay_local_dev';

async function listen(server) {
  if (!server.listening) await new Promise((resolve) => server.listen(0, resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return `http://127.0.0.1:${address.port}`;
}

async function close(server) {
  if (!server?.listening) return;
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
}

function post(url, body, headers = {}) {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body,
    redirect: 'manual'
  });
}

async function withReceptor(fn) {
  const db = initDatabase(':memory:');
  const app = createProducerReceiver({ db, config: { webhookSecret: secret } });
  const server = app.listen(0);
  try {
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const baseUrl = `http://127.0.0.1:${address.port}`;
    setProducerConfig(db, { url: `${baseUrl}/hook`, secret });
    await fn({ baseUrl, db, app });
  } finally {
    await close(server);
    db.close();
  }
}

function signedHeaders(rawBody, eventId, eventType = 'payment.approved', attemptNumber = 1, signature = null) {
  return {
    'X-Signature': signature ?? signHmac(rawBody, secret),
    'X-Event-Id': eventId,
    'X-Event-Type': eventType,
    'X-Attempt-Number': String(attemptNumber)
  };
}

test('receptor valida HMAC-SHA256 X-Signature sobre corpo bruto, não re-serializado; assinatura inválida 401', async () => {
  await withReceptor(async ({ baseUrl, db }) => {
    const rawBody = '{"event_id":"EV-RAW","event_type":"payment.approved","charge_id":"chg_1","amount_cents":1970,"status":"PAID","created_at":"2026-12-09T00:00:00.000Z","data":{}}';
    const response = await post(`${baseUrl}/hook`, rawBody, signedHeaders(rawBody, 'EV-RAW'));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).received, true);
    assert.ok(verifyHmac(rawBody, signHmac(rawBody, secret), secret));

    const stored = db.prepare('SELECT * FROM producer_received_events WHERE event_id = ?').get('EV-RAW');
    assert.equal(stored.payload, rawBody);

    const invalidRaw = '{"event_id":"EV-INVALID"}';
    const invalid = await post(`${baseUrl}/hook`, invalidRaw, signedHeaders(invalidRaw, 'EV-INVALID', 'payment.approved', 1, 'assinatura-inválida'));
    assert.equal(invalid.status, 401);

    const logs = db.prepare('SELECT * FROM receiver_logs ORDER BY id').all();
    const validLog = logs.find((log) => log.event_id === 'EV-RAW');
    assert.equal(validLog.signature_valid, 1);
    assert.ok(validLog.x_signature.length < signHmac(rawBody, secret).length);
    assert.ok(validLog.x_signature.endsWith('…'));
    assert.ok(!validLog.x_signature.includes(signHmac(rawBody, secret).slice(15)));

    const invalidLog = logs.find((log) => log.event_id === 'EV-INVALID');
    assert.equal(invalidLog.signature_valid, 0);
    assert.equal(invalidLog.response_status, 401);
  });
});

test('receptor event_id dedupe; evento repetido não repete modo e responde duplicate', async () => {
  await withReceptor(async ({ baseUrl, db }) => {
    const rawBody = JSON.stringify({ event_id: 'EV-DUP', event_type: 'payment.approved', charge_id: 'chg_dup', amount_cents: 1970, status: 'PAID', created_at: new Date().toISOString(), data: {} });
    const headers = signedHeaders(rawBody, 'EV-DUP');
    const first = await post(`${baseUrl}/hook`, rawBody, headers);
    const second = await post(`${baseUrl}/hook`, rawBody, headers);
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal((await first.json()).duplicate, false);
    assert.equal((await second.json()).duplicate, true);

    const total = db.prepare('SELECT COUNT(*) AS total FROM producer_received_events WHERE event_id = ?').get('EV-DUP').total;
    assert.equal(total, 1);
  });
});

test('receptor modos ok | 500 | 301 | lento; ligado/desligado; logs `X-Signature`, resposta, tentativa, data; Location', async () => {
  await withReceptor(async ({ baseUrl }) => {
    async function setMode(body) {
      const response = await post(`${baseUrl}/admin/mode`, JSON.stringify(body), {});
      assert.equal(response.status, 200);
      return response.json();
    }

    async function send(eventId, attempt = 1) {
      const rawBody = JSON.stringify({ event_id: eventId, event_type: 'payment.approved', charge_id: 'chg_modes', amount_cents: 1970, status: 'PAID', created_at: new Date().toISOString(), data: {} });
      return post(`${baseUrl}/hook`, rawBody, signedHeaders(rawBody, eventId, 'payment.approved', attempt));
    }

    assert.equal((await setMode({ mode: 'ok' })).mode, 'ok');
    assert.equal((await send('EV-OK')).status, 200);

    assert.equal((await setMode({ mode: '500' })).mode, '500');
    assert.equal((await send('EV-500')).status, 500);

    const mode301 = await setMode({ mode: '301', redirect_target: `${baseUrl}/nao-seguir` });
    assert.equal(mode301.mode, '301');
    const response301 = await send('EV-301');
    assert.equal(response301.status, 301);
    assert.equal(response301.headers.get('location'), `${baseUrl}/nao-seguir`);

    const lento = await setMode({ mode: 'lento', slow_delay_ms: 50 });
    assert.equal(lento.mode, 'lento');
    const slowStart = Date.now();
    const slowResponse = await send('EV-LENTO');
    assert.equal(slowResponse.status, 200);
    assert.ok(Date.now() - slowStart >= 35);

    assert.equal((await setMode({ mode: 'off' })).online, false);
    assert.equal((await send('EV-OFF')).status, 503);
    assert.equal((await setMode({ mode: 'on' })).online, true);
    assert.equal((await send('EV-ON')).status, 200);
    assert.equal((await setMode({ online: false, mode: 'ok' })).online, false);
    assert.equal((await send('EV-OFFLINE')).status, 503);
  });
});

test('Caso C: evento payment.approved EV-3001, receptor 301, 3 tentativas, esgotado, reenviar; gateway não segue redirect; dinheiro não muda', async () => {
  const db = initDatabase(':memory:');
  const receiverApp = createProducerReceiver({ db, config: { webhookSecret: secret } });
  const receiverServer = receiverApp.listen(0);
  let redirectHits = 0;
  const redirectServer = createServer((_req, res) => {
    redirectHits++;
    res.end('não seguir');
  });
  let appServer;
  let app;

  try {
    const actualReceiverBaseUrl = await listen(receiverServer);
    const redirectBaseUrl = await listen(redirectServer);
    setProducerConfig(db, { url: `${actualReceiverBaseUrl}/hook`, secret });

    const adminResponse = await post(`${actualReceiverBaseUrl}/admin/mode`, JSON.stringify({
      mode: '301',
      redirect_target: `${redirectBaseUrl}/final`,
      reset_seen: true
    }));
    assert.equal(adminResponse.status, 200);
    assert.equal((await adminResponse.json()).mode, '301');

    app = createApp({
      db,
      webhookRetryDelaysMs: [0, 0],
      webhookTimeoutMs: 500,
      providerTimeoutMs: 50
    });
    appServer = app.listen(0);
    const appAddress = appServer.address();
    assert.ok(appAddress && typeof appAddress === 'object');
    const appBaseUrl = `http://127.0.0.1:${appAddress.port}`;

    const chargeResponse = await post(`${appBaseUrl}/charges`, JSON.stringify({
      amount_cents: 19700,
      currency: 'BRL',
      method: 'pix',
      customer: { name: 'Duda Infoprodutos Fictícia', email: 'duda@example.com', document: '12345678901' },
      description: 'Caso C'
    }), { 'Idempotency-Key': 'caso-c-ev-3001' });
    assert.equal(chargeResponse.status, 201);
    const charge = (await chargeResponse.json()).charge;

    // Disparo com event_id explícito EV-3001, sem mexer em provedor real.
    const currentCharge = app.locals.repository.findById(charge.id);
    db.prepare("UPDATE charges SET status = 'PAID', provider_status = 'CONFIRMED', updated_at = ? WHERE id = ?")
      .run(new Date().toISOString(), currentCharge.id);
    await app.locals.webhookService.dispatch(app.locals.repository.findById(charge.id), 'payment.approved', { eventId: 'EV-3001' });

    const deliveriesResponse = await fetch(`${appBaseUrl}/webhooks/deliveries?event_type=payment.approved`);
    const deliveries = (await deliveriesResponse.json()).webhooks;
    const delivery = deliveries.find((item) => item.event_id === 'EV-3001');
    assert.ok(delivery);
    assert.equal(delivery.event_type, 'payment.approved');
    assert.equal(delivery.status, 'FAILED');
    assert.equal(delivery.attempt_count, 3);
    assert.equal(delivery.attempts.length, 3);
    assert.equal(delivery.last_http_status, 301);
    assert.ok(delivery.last_error);
    assert.equal(delivery.payload.event_id, 'EV-3001');

    const attempts = delivery.attempts;
    attempts.forEach((attempt, index) => {
      assert.equal(attempt.attempt_number, index + 1);
      assert.equal(attempt.http_status, 301);
      assert.equal(attempt.outcome, 'REDIRECT_BLOCKED');
      assert.equal(attempt.redirect_location, `${redirectBaseUrl}/final`);
      assert.ok(attempt.created_at);
      assert.ok(attempt.response_body !== undefined);
    });
    assert.equal(redirectHits, 0);
    assert.equal(app.locals.repository.findById(charge.id).status, CHARGE_STATES.PAID);

    const okResponse = await post(`${actualReceiverBaseUrl}/admin/mode`, JSON.stringify({ mode: 'ok' }));
    assert.equal(okResponse.status, 200);
    const resendResponse = await post(`${appBaseUrl}/webhooks/deliveries/${delivery.id}/resend`, JSON.stringify({}));
    assert.equal(resendResponse.status, 200);
    const resent = (await resendResponse.json()).webhook;
    assert.equal(resent.status, 'DELIVERED');
    assert.equal(resent.attempt_count, 3, 'attempt_count guarda só as automáticas');
    assert.equal(resent.manual_attempt_count, 1);
    assert.equal(resent.attempts.length, 4);
    assert.equal(resent.attempts.at(-1).trigger_type, 'MANUAL');
    assert.equal(resent.attempts.at(-1).http_status, 200);
    assert.equal(resent.attempts.at(-1).outcome, 'SUCCESS');
    assert.equal(resent.last_error, null);
    assert.equal(resent.payload.event_id, 'EV-3001');

    const autoAttempts = resent.attempts.filter((attempt) => attempt.trigger_type !== 'MANUAL');
    const manualAttempts = resent.attempts.filter((attempt) => attempt.trigger_type === 'MANUAL');
    assert.equal(autoAttempts.length, 3);
    assert.equal(manualAttempts.length, 1);
    assert.equal(redirectHits, 0);
  } finally {
    if (appServer) await close(appServer);
    await close(receiverServer);
    await close(redirectServer);
    db.close();
  }
});

test('webhook retry 500; falha webhook nunca altera dinheiro; timeout por tentativa inclui corpo', async () => {
  const db = initDatabase(':memory:');
  let hits = 0;
  const producerServer = createServer((_req, res) => {
    hits++;
    res.statusCode = 500;
    res.end('erro interno do receptor');
  });
  let appServer;
  try {
    const producerUrl = await listen(producerServer);
    setProducerConfig(db, { url: `${producerUrl}/hook`, secret });
    const app = createApp({ db, webhookRetryDelaysMs: [0, 0], webhookTimeoutMs: 100 });
    appServer = app.listen(0);
    const address = appServer.address();
    assert.ok(address && typeof address === 'object');
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const chargeResponse = await post(`${baseUrl}/charges`, JSON.stringify({
      amount_cents: 1000,
      method: 'card',
      customer: { name: 'Comprador Fictício', email: 'comprador@example.com', document: '12345678901' }
    }), { 'Idempotency-Key': generateId('key') });
    const charge = (await chargeResponse.json()).charge;
    db.prepare("UPDATE charges SET status = 'PAID', updated_at = ? WHERE id = ?").run(new Date().toISOString(), charge.id);

    const delivery = await app.locals.webhookService.dispatch(app.locals.repository.findById(charge.id), 'payment.approved');
    assert.equal(delivery.status, 'FAILED');
    assert.equal(delivery.attempts.length, 3);
    assert.ok(delivery.attempts.every((attempt) => attempt.http_status === 500 && attempt.outcome === 'HTTP_ERROR'));
    assert.equal(hits, 3);
    assert.equal(app.locals.repository.findById(charge.id).status, CHARGE_STATES.PAID);
  } finally {
    if (appServer) await close(appServer);
    await close(producerServer);
    db.close();
  }
});

test('timeout por tentativa cobre corpo lento, não só headers; receptor lento responde ok se der tempo', async () => {
  const db = initDatabase(':memory:');
  let hits = 0;
  const slowBodyServer = createServer((_req, res) => {
    hits++;
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    res.flushHeaders();
    setTimeout(() => {
      res.end('{}');
    }, 100);
  });
  let appServer;
  try {
    const producerUrl = await listen(slowBodyServer);
    setProducerConfig(db, { url: producerUrl, secret });
    const app = createApp({ db, webhookRetryDelaysMs: [0, 0], webhookTimeoutMs: 30 });
    appServer = app.listen(0);
    const address = appServer.address();
    assert.ok(address && typeof address === 'object');

    const charge = app.locals.repository.createPending({
      idempotencyKey: 'slow-body',
      bodyHash: 'hash',
      amountCents: 1000,
      currency: 'BRL',
      method: 'pix',
      customer: { name: 'Comprador Fictício', email: 'comprador@example.com', document: '12345678901' },
      description: null
    }).charge;
    db.prepare("UPDATE charges SET status = 'PAID', updated_at = ? WHERE id = ?").run(new Date().toISOString(), charge.id);

    const delivery = await app.locals.webhookService.dispatch(app.locals.repository.findById(charge.id), 'payment.approved');
    assert.equal(delivery.status, 'FAILED');
    assert.equal(delivery.attempts.length, 3);
    assert.ok(delivery.attempts.every((attempt) => attempt.outcome === 'TIMEOUT'));
    assert.equal(hits, 3);
  } finally {
    if (appServer) await close(appServer);
    await close(slowBodyServer);
    db.close();
  }
});
