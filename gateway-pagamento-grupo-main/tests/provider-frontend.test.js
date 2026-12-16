import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, '..', 'public');

const html = await readFile(path.join(publicDir, 'provider.html'), 'utf8');
const js = await readFile(path.join(publicDir, 'provider.js'), 'utf8');

const PROVIDER_ACTIONS = [
  'pay_pix',
  'pay_pix_silent',
  'approve_card',
  'decline_card',
  'delay',
  'timeout',
  'error500'
];

const ACTIVE_MODES = [
  'pay_pix',
  'approve_card',
  'decline_card',
  'delay',
  'timeout',
  'error500'
];

function loadProviderHelpers() {
  const sandbox = { window: {} };
  vm.runInNewContext(js, sandbox, { filename: 'provider.js' });
  assert.ok(sandbox.window.AmploProvider, 'window.AmploProvider exposto');
  return sandbox.window.AmploProvider;
}

test('navbar 4 páginas; página ativa Provedor falso; markup mínimo da Etapa 10', () => {
  assert.ok(html.includes('<a href="/checkout.html">Checkout</a>'));
  assert.ok(html.includes('<a href="/producer.html">Vendedor</a>'));
  assert.ok(html.includes('<a href="/provider.html" aria-current="page">Provedor falso</a>'));
  assert.ok(html.includes('<a href="/support.html">Suporte</a>'));
  assert.ok(html.includes('Checkout'));
  assert.ok(html.includes('Vendedor'));
  assert.ok(html.includes('Provedor falso'));
  assert.ok(html.includes('Suporte'));

  assert.ok(html.includes('<script src="/provider.js" defer></script>'));
  assert.ok(html.includes('id="modeSelect"'));
  assert.ok(html.includes('id="activeMode"'));
  assert.ok(html.includes('id="modeMap"'));
  assert.ok(html.includes('id="pendingCharges"'));
  assert.ok(html.includes('id="providerResponse"'));
  assert.ok(html.includes('id="providerError"'));
  assert.ok(html.includes('id="receptorOnline"'));
  assert.ok(html.includes('id="receptorMode"'));
  assert.ok(html.includes('id="receptorLog"'));
  assert.ok(html.includes('id="receptorLogQuery"'));
  assert.ok(html.includes('http://localhost:4000'));
});

test('Modo ativo persistido + valores reais + rótulos Português', () => {
  const helpers = loadProviderHelpers();

  assert.ok(html.includes('Modo ativo'));
  assert.ok(js.includes("api('GET', '/provider/mode'"));
  assert.ok(js.includes("api('POST', '/provider/mode', { mode: requested }"));
  assert.ok(js.includes("result.active_mode || result.mode || requested"));
  assert.ok(js.includes('mode.active_mode') || js.includes('active_mode || mode'));

  const modes = Array.from(helpers.ACTIVE_MODES, (item) => item.value);
  assert.deepEqual(modes, ACTIVE_MODES);
  for (const value of ACTIVE_MODES) assert.ok(html.includes(`value="${value}"`), value);
  assert.ok(html.includes('value="pay_pix_silent"') === false);

  for (const label of ['pagar Pix', 'aprovar cartão', 'recusar cartão', 'atrasar', 'timeout', 'erro 500']) {
    assert.ok(html.includes(label) || js.includes(label), label);
  }
  for (const label of ['Pagar Pix', 'Aprovar cartão', 'Recusar cartão', 'Atrasar', 'Timeout', 'Erro 500']) {
    assert.ok(js.includes(label) || html.includes(label), label);
  }
});

test('renderModeMap documenta mapa real + saque documentação sem inventar endpoint', () => {
  const helpers = loadProviderHelpers();
  const mapText = JSON.stringify(helpers.MODE_MAP.concat(helpers.WITHDRAWAL_MODE_MAP));

  assert.ok(js.includes('renderModeMap'));
  assert.ok(mapText.includes('pay_pix'));
  assert.ok(mapText.includes('approve_card'));
  assert.ok(mapText.includes('decline_card'));
  assert.ok(mapText.includes('delay'));
  assert.ok(mapText.includes('timeout'));
  assert.ok(mapText.includes('error500'));
  assert.ok(mapText.includes('ok'));
  assert.ok(mapText.includes('recusa'));
  assert.ok(mapText.includes('erro500'));
  assert.ok(mapText.includes('delay→ok'));
  assert.ok(mapText.includes('pay_pix/approve_card→ok'));
  assert.ok(mapText.includes('decline_card→recusa'));
  assert.ok(mapText.includes('error500→UNKNOWN/query'));
  assert.ok(mapText.includes('pay_pix_silent'));
  assert.ok(mapText.includes('n/a'));
  assert.ok(!js.includes('/withdrawals'));
  assert.ok(!js.includes('/provider/receiver'));
});

test('Cobranças pendentes PENDING; ações válidas por método; botões só POST /provider/simulate', () => {
  const helpers = loadProviderHelpers();

  assert.ok(js.includes("charge.status === 'PENDING'"));
  assert.ok(js.includes("pendingCharges"));
  assert.ok(js.includes("method === 'pix'"));
  assert.ok(js.includes("method === 'card'"));
  assert.ok(js.includes('Pagar Pix'));

  assert.deepEqual(Array.from(helpers.actionsForMethod('pix')), [
    'pay_pix', 'pay_pix_silent', 'delay', 'timeout', 'error500'
  ]);
  assert.deepEqual(Array.from(helpers.actionsForMethod('card')), [
    'approve_card', 'decline_card', 'delay', 'timeout', 'error500'
  ]);
  assert.deepEqual(Array.from(helpers.actionsForMethod('pix').slice(0, 2)), ['pay_pix', 'pay_pix_silent']);
  assert.deepEqual(Array.from(helpers.actionsForMethod('card').slice(0, 2)), ['approve_card', 'decline_card']);
  assert.deepEqual(Array.from(helpers.BOTH_ACTIONS), ['delay', 'timeout', 'error500']);

  for (const action of PROVIDER_ACTIONS) assert.ok(js.includes(action), action);

  assert.ok(helpers.isValidActionForMethod('pix', 'pay_pix'));
  assert.ok(helpers.isValidActionForMethod('pix', 'pay_pix_silent'));
  assert.ok(helpers.isValidActionForMethod('pix', 'delay'));
  assert.ok(helpers.isValidActionForMethod('pix', 'timeout'));
  assert.ok(helpers.isValidActionForMethod('pix', 'error500'));
  assert.ok(helpers.isValidActionForMethod('card', 'approve_card'));
  assert.ok(helpers.isValidActionForMethod('card', 'decline_card'));
  assert.ok(!helpers.isValidActionForMethod('pix', 'approve_card'));
  assert.ok(!helpers.isValidActionForMethod('pix', 'decline_card'));
  assert.ok(!helpers.isValidActionForMethod('card', 'pay_pix'));
  assert.ok(!helpers.isValidActionForMethod('card', 'pay_pix_silent'));
  assert.ok(!helpers.isValidActionForMethod('pix', 'pagar_pix'));
  assert.ok(!helpers.isValidActionForMethod('card', ''));

  assert.ok(js.includes("api('POST', '/provider/simulate', body)"));
  assert.ok(js.includes('var body = { chargeId: id };'));
  assert.ok(js.includes('if (requestedAction !== null) body.action = requestedAction;'));
  assert.ok(js.includes('!isValidActionForMethod(method, requestedAction)'));
  assert.ok(js.includes('ACTION_METHOD_MISMATCH'));
  assert.ok(js.includes('VALIDATION_ERROR'));
  assert.ok(js.includes('CHARGE_NOT_FOUND')); // erro real repassado quando vier do backend
  assert.ok(js.includes('err.status === 422'));
  assert.ok(js.includes('result.charge'));
  assert.ok(js.includes('result.outcome'));
  assert.ok(js.includes('renderProviderResponse'));
  assert.ok(js.includes("addEventListener('click', function () { simulate(charge.id, action); })"));
});

test('renderProviderResponse mostra outcome, provider_ref, charge retornado, erro 422 e demais desfechos', () => {
  for (const outcome of [
    'CONFIRMED',
    'CONFIRMED_LATE',
    'DECLINED',
    'PROVIDER_CONFIRMED_GATEWAY_NOT_NOTIFIED',
    'TIMEOUT',
    'ERROR_500',
    'NOOP'
  ]) {
    assert.ok(js.includes(outcome), outcome);
  }

  assert.ok(js.includes('provider_ref'));
  assert.ok(js.includes('provider_status'));
  assert.ok(js.includes('error_message'));
  assert.ok(js.includes('amount_cents'));
  assert.ok(js.includes('created_at'));
  assert.ok(js.includes('updated_at'));
  assert.ok(js.includes('renderSafe'));
  assert.ok(js.includes('422'));
  assert.ok(js.includes('ACTION_METHOD_MISMATCH'));
  assert.ok(js.includes('VALIDATION_ERROR'));
  assert.ok(js.includes('status === 422') || js.includes('statusText = err.status === 422') || js.includes('err.status === 422'));
});

test('Caso A pay_pix_silent; divergência PROVIDER_PAID_GATEWAY_NOT_PAID + conciliar reconcile', () => {
  assert.ok(js.includes('pay_pix_silent'));
  assert.ok(js.includes('Pix pago sem avisar o gateway'));
  assert.ok(html.includes('Pix pago sem avisar o gateway'));
  assert.ok(js.includes('PROVIDER_PAID_GATEWAY_NOT_PAID'));
  assert.ok(html.includes('PROVIDER_PAID_GATEWAY_NOT_PAID'));
  assert.ok(js.includes('PROVIDER_CONFIRMED_GATEWAY_NOT_NOTIFIED'));
  assert.ok(js.includes("api('POST', '/charges/' + encodeURIComponent(id) + '/reconcile', {})"));
  assert.ok(js.includes('Conciliar'));
  assert.ok(js.includes("charge.status === 'PENDING' && charge.provider_status === 'CONFIRMED'"));
  assert.ok(js.includes("outcome === PROVIDER_CONFIRMED_GATEWAY_NOT_NOTIFIED"));
});

test('Receptor :4000 ligado/desligado online + modos ok 500 301 lento + Location + controle real', () => {
  // URL do receptor configurável por ?receiver= ou window.__PRODUCER_PORT__, com fallback :4000.
  assert.ok(js.includes('var RECEIVER_URL = resolveReceiverUrl();'));
  assert.ok(js.includes('function resolveReceiverUrl()'));
  assert.ok(js.includes("params.get('receiver')"));
  assert.ok(js.includes('window.__PRODUCER_PORT__'));
  assert.ok(js.includes("'http://localhost:4000'"));
  assert.ok(!js.includes('/provider/receiver'));
  assert.ok(!html.includes('/provider/receiver'));

  assert.ok(js.includes("api('GET', '/admin/mode', undefined, null, RECEIVER_URL)"));
  assert.ok(js.includes("api('POST', '/admin/mode', update, null, RECEIVER_URL)"));
  assert.ok(js.includes("api('POST', '/admin/mode', update, null, RECEIVER_URL)")); // controle usa POST real; PUT também existe no backend
  assert.ok(js.includes('/admin/mode'));
  assert.ok(js.includes('online'));
  assert.ok(html.includes('Online'));
  assert.ok(js.includes('receptorOnlineStatus'));
  assert.ok(js.includes("online ? 'online' : 'desligado'"));

  for (const mode of ['ok', '500', '301', 'lento']) {
    assert.ok(html.includes(`value="${mode}"`), mode);
    assert.ok(js.includes(mode), mode);
  }
  assert.ok(js.includes('mode'));
  assert.ok(js.includes('receiver_mode'));
  assert.ok(js.includes('renderReceiver'));
  assert.ok(js.includes("mode !== '301'"));
  assert.ok(js.includes('Location'));
  assert.ok(html.includes('Location'));
  assert.ok(js.includes('redirect_target'));
  assert.ok(js.includes('setReceiverOnline'));
  assert.ok(js.includes('setReceiverMode'));
});

test('renderReceiverLog renderiza log real, campos X-Signature, query, resposta, copiar com clipboard + fallback', () => {
  const helpers = loadProviderHelpers();
  const sample = [{
    id: 1,
    received_at: '2026-12-09T12:00:00.000Z',
    event_id: 'EV-3001',
    event_type: 'payment.approved',
    charge_id: 'chg_1',
    x_signature: 'abc123…def',
    signature_valid: 1,
    response_status: 301,
    response_returned: JSON.stringify({ received: false, mode: '301', location: 'https://example.com/webhook' }),
    attempt_number: 3
  }];

  assert.ok(js.includes("api('GET', '/logs', undefined, null, RECEIVER_URL)"));
  assert.ok(js.includes('renderReceiverLog'));
  for (const field of [
    'X-Signature',
    'x_signature',
    'signature_valid',
    'response_status',
    'attempt_number',
    'received_at',
    'event_id',
    'event_type',
    'charge_id',
    'response_returned'
  ]) {
    assert.ok(js.includes(field), field);
    assert.ok(html.includes(field) || js.includes(field), `markup/js ${field}`);
  }

  const filtered = Array.from(helpers.filterReceiverLogs(sample, 'EV-3001'));
  assert.equal(filtered.length, 1);
  assert.equal(helpers.filterReceiverLogs(sample, 'nao-existe').length, 0);
  assert.equal(helpers.filterReceiverLogs(sample, 'payment.approved').length, 1);
  assert.ok(js.includes('navigator.clipboard'));
  assert.ok(js.includes('document.execCommand'));
});

test('renderSafe usa textContent e nunca injeta HTML; nenhum innerHTML; nenhum /render inventado', () => {
  const helpers = loadProviderHelpers();
  const target = { textContent: '' };
  const dangerous = '<img src=x onerror="alert(1)"><script>alert(1)</script>';
  helpers.renderSafe(target, dangerous);
  assert.equal(target.textContent, dangerous);
  helpers.renderSafe(target, null);
  assert.equal(target.textContent, '—');

  assert.ok(js.includes('textContent'));
  assert.ok(!html.includes('innerHTML'));
  assert.ok(!js.includes('innerHTML'));
  assert.ok(!html.includes('/render'));
  assert.ok(!js.includes('/render'));
  assert.ok(!js.includes('/provider/receiver'));
  assert.ok(!js.includes('GET /render'));
});

test('Funções render exigidas + renderDisabled + applyActionAvailability + loading/empty/error + offline', () => {
  for (const name of [
    'renderReceiver',
    'renderReceiverLog',
    'renderActiveMode',
    'renderModeMap',
    'renderProviderResponse',
    'renderDisabled',
    'applyActionAvailability',
    'renderSafe',
    'render'
  ]) {
    assert.ok(js.includes('function ' + name + '(') || js.includes(name + ':'), name);
  }

  assert.ok(js.includes('Carregando'));
  assert.ok(js.includes('Nenhuma cobrança pendente'));
  assert.ok(js.includes('Nenhum registro no receptor') || js.includes('Nenhum registro corresponde à busca'));
  assert.ok(js.includes('Erro ao carregar') || js.includes('Erro'));
  assert.ok(js.includes('API está fora do ar'));
  assert.ok(js.includes('renderDisabled(state.disabled)'));
  assert.ok(js.includes('state.disabled = true'));
  assert.ok(js.includes('button.disabled'));
  assert.ok(js.includes('controls[i].disabled = off'));
  assert.ok(js.includes('applyActionAvailability();'));
});

test('`render`, `render`; página não quebra se API offline; nenhuma ação fora do escopo', async () => {
  assert.ok(js.includes('render();'));
  assert.ok(js.includes('render(charges)') || js.includes('function render('));
  assert.ok(js.includes('async function refresh'));
  assert.ok(js.includes('catch (error)'));
  assert.ok(js.includes("typeof document !== 'undefined'"));
  assert.ok(!js.includes('/render'));
  assert.ok(!js.includes('innerHTML'));
});
