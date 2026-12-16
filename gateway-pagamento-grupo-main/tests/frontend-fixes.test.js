import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, '..', 'public');
const producerJs = await readFile(path.join(publicDir, 'producer.js'), 'utf8');
const providerJs = await readFile(path.join(publicDir, 'provider.js'), 'utf8');
const checkoutJs = await readFile(path.join(publicDir, 'checkout.js'), 'utf8');

// ---------------------------------------------------------------------------
// DOM mínimo: textContent é a única via de inserção; nada de innerHTML.
// ---------------------------------------------------------------------------

class FakeElement {
  constructor(tagName = 'div') {
    this.tagName = tagName.toUpperCase();
    this.children = [];
    this.attributes = {};
    this.listeners = {};
    this.className = '';
    this.type = '';
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this.hidden = false;
    this.style = {};
    this._textContent = '';
  }

  appendChild(child) { this.children.push(child); return child; }
  append(...nodes) { for (const node of nodes) this.children.push(typeof node === 'string' ? new FakeText(node) : node); }
  replaceChildren(...nodes) { this.children = []; this._textContent = ''; this.append(...nodes); }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
    if (name === 'hidden') this.hidden = true;
  }
  getAttribute(name) { return this.attributes[name]; }
  addEventListener(type, listener) { (this.listeners[type] ||= []).push(listener); }
  removeChild(child) { this.children = this.children.filter((item) => item !== child); return child; }
  click() { for (const listener of this.listeners.click || []) listener({ preventDefault() {} }); }
  focus() {}
  select() {}
  get textContent() { return this._textContent + this.children.map((child) => child.textContent || '').join(''); }
  set textContent(value) { this._textContent = value == null ? '' : String(value); this.children = []; }
}

class FakeText {
  constructor(text) { this.textContent = String(text); this.children = []; }
}

function createDocument({ alwaysCreate = false } = {}) {
  const ids = new Map();
  function create(tagName = 'div') { return new FakeElement(tagName); }
  function getElementById(id) {
    if (!ids.has(id) && alwaysCreate) ids.set(id, create());
    return ids.get(id) || null;
  }
  const document = {
    readyState: 'loading',
    createElement: create,
    createTextNode(text) { return new FakeText(text); },
    createDocumentFragment() { return create('fragment'); },
    getElementById,
    querySelectorAll() { return []; },
    addEventListener() {},
    removeEventListener() {},
    body: create('body')
  };
  return {
    document,
    ids,
    ensure(id, tagName = 'div') { if (!ids.has(id)) ids.set(id, create(tagName)); return ids.get(id); },
    byId(id) { return ids.get(id) || null; }
  };
}

function findAll(node, predicate, found = []) {
  if (predicate(node)) found.push(node);
  for (const child of node.children || []) findAll(child, predicate, found);
  return found;
}

function findButton(root, text) {
  return findAll(root, (node) => node.tagName === 'BUTTON' && node.textContent === text);
}

// fetch falso: registra método/caminho/headers e devolve o corpo mapeado.
function makeFetch(routes) {
  const calls = [];
  async function fetchStub(url, options = {}) {
    const method = String(options.method || 'GET').toUpperCase();
    const requestPath = String(url);
    calls.push({ method, path: requestPath, headers: options.headers || {}, body: options.body });
    const route = routes[method + ' ' + requestPath] ?? routes[requestPath] ?? routes['*'];
    const data = typeof route === 'function' ? await route({ method, path: requestPath, options }) : route;
    if (data instanceof Error) throw data;
    return { ok: true, status: 200, json: async () => (data === undefined ? {} : data) };
  }
  return { fetch: fetchStub, calls };
}

const EMPTY_ROUTES = {
  'GET /balance': { available_cents: 0, pending_release_cents: 0, total_cents: 0 },
  'GET /charges': { charges: [] },
  'GET /withdrawals': { withdrawals: [] },
  'GET /refunds': { refunds: [] },
  'GET /chargebacks': { chargebacks: [] },
  '*': {}
};

function loadProducer(overrides = {}) {
  const dom = createDocument({ alwaysCreate: true });
  const net = makeFetch({ ...EMPTY_ROUTES, ...overrides });
  const sandbox = { window: {}, document: dom.document, fetch: net.fetch, console, URLSearchParams, Intl, Date, Math, JSON };
  vm.runInNewContext(producerJs, sandbox, { filename: 'producer.js' });
  assert.ok(sandbox.window.AmploProducer, 'window.AmploProducer exposto');
  return { helpers: sandbox.window.AmploProducer, dom, net };
}

function loadProvider(overrides = {}) {
  const dom = createDocument({ alwaysCreate: true });
  const net = makeFetch({ ...EMPTY_ROUTES });
  const sandbox = { window: { location: { search: '' } }, document: dom.document, fetch: net.fetch, console, URLSearchParams, Intl, Date, Math, JSON, ...overrides };
  vm.runInNewContext(providerJs, sandbox, { filename: 'provider.js' });
  assert.ok(sandbox.window.AmploProvider, 'window.AmploProvider exposto');
  return { helpers: sandbox.window.AmploProvider, dom, net, sandbox };
}

// ---------------------------------------------------------------------------
// Support compartilha o DOM global (como no navegador).
// ---------------------------------------------------------------------------

const supportDom = createDocument();
globalThis.document = supportDom.document;
globalThis.window = globalThis;
globalThis.location = { search: '' };
await import('../public/support.js');
const support = globalThis.AmploSupport;

// ---------------------------------------------------------------------------
// Vendedor
// ---------------------------------------------------------------------------

test('vendedor: mensagem de "Consultar provedor" sobrevive ao refresh de saques', async () => {
  const { helpers, dom, net } = loadProducer({ 'POST /withdrawals/wdr_1/reconcile': { reconciled: true } });
  await new Promise((resolve) => setTimeout(resolve, 10)); // deixa o refresh inicial assentar
  net.calls.length = 0;
  dom.byId('withdrawalsMessage').textContent = 'Saques atualizados.';

  await helpers.reconcileWithdrawal('wdr_1');

  assert.equal(dom.byId('withdrawalsMessage').textContent, 'Provedor consultado; status atualizado.');
  assert.ok(net.calls.some((call) => call.method === 'POST' && call.path === '/withdrawals/wdr_1/reconcile'));
  assert.ok(net.calls.some((call) => call.method === 'GET' && call.path === '/withdrawals'), 'o refresh aconteceu depois da ação');
});

test('vendedor: estorno/chargeback continuam PAID com selo e sem botões repetidos', () => {
  const { helpers, dom } = loadProducer();
  const body = dom.ensure('salesBody', 'tbody');

  helpers.renderSales([{ id: 'chg_1', status: 'PAID', method: 'pix', amount_cents: 19700, created_at: '2026-12-09T12:00:00Z' }], { refunds: [{ id: 'ref_1', charge_id: 'chg_1', status: 'REFUNDED' }], chargebacks: [] });
  assert.ok(body.textContent.includes('Pago'));
  assert.ok(body.textContent.includes('Estornada'));
  assert.equal(findButton(body, 'Estornar').length, 0);
  assert.equal(findButton(body, 'Chargeback').length, 0);

  body.replaceChildren();
  helpers.renderSales([{ id: 'chg_2', status: 'PAID', method: 'card', amount_cents: 5000, created_at: '2026-12-09T12:00:00Z' }], { refunds: [], chargebacks: [{ id: 'cb_1', charge_id: 'chg_2', status: 'OPEN' }] });
  assert.ok(body.textContent.includes('Chargeback aberto'));
  assert.equal(findButton(body, 'Estornar').length, 0);
  assert.equal(findButton(body, 'Chargeback').length, 0);
  assert.equal(findButton(body, 'Ganhar (WON)').length, 1);
  assert.equal(findButton(body, 'Perder (LOST)').length, 1);

  for (const [status, label] of [['WON', 'Chargeback ganho'], ['LOST', 'Chargeback perdido']]) {
    body.replaceChildren();
    helpers.renderSales([{ id: 'chg_3', status: 'PAID', method: 'pix', amount_cents: 1000, created_at: '2026-12-09T12:00:00Z' }], { refunds: [], chargebacks: [{ id: 'cb_2', charge_id: 'chg_3', status }] });
    assert.ok(body.textContent.includes(label), label);
    assert.equal(findButton(body, 'Ganhar (WON)').length, 0);
    assert.equal(findButton(body, 'Perder (LOST)').length, 0);
  }
});

test('vendedor: botões Ganhar/Perder chamam POST /chargebacks/:id/resolve com chave estável', async () => {
  const { helpers, net } = loadProducer();
  net.calls.length = 0;
  const first = await helpers.resolveChargeback('cb_1', 'WON');
  const second = await helpers.resolveChargeback('cb_1', 'WON');
  assert.ok(first !== null && second !== null);
  const resolves = net.calls.filter((call) => call.method === 'POST' && call.path === '/chargebacks/cb_1/resolve');
  assert.equal(resolves.length, 2);
  assert.equal(resolves[0].headers['Idempotency-Key'], resolves[1].headers['Idempotency-Key']);
  assert.ok(resolves[0].headers['Idempotency-Key']);
  assert.equal(JSON.parse(resolves[0].body).result, 'WON');

  await helpers.resolveChargeback('cb_1', 'LOST');
  const lost = net.calls.filter((call) => call.method === 'POST' && call.path === '/chargebacks/cb_1/resolve').at(-1);
  const wonKey = resolves[0].headers['Idempotency-Key'];
  assert.notEqual(lost.headers['Idempotency-Key'], wonKey, 'resultado diferente usa outra chave');
});

test('vendedor: aviso de saldo negativo e erro de validação do saque com classe error', async () => {
  const { helpers, dom } = loadProducer();
  const warning = dom.ensure('saldoAviso');
  helpers.renderBalance({ available_cents: -100, pending_release_cents: 0, total_cents: -100, negative_balance: true });
  assert.equal(warning.hidden, false);
  assert.ok(warning.textContent.includes('Saldo negativo'));

  helpers.renderBalance({ available_cents: 100, pending_release_cents: 0, total_cents: 100, negative_balance: false });
  assert.equal(warning.hidden, true);

  dom.ensure('saqueValor').value = '0';
  const result = await helpers.submitWithdrawal();
  assert.equal(result, null);
  const message = dom.byId('saqueMensagem');
  assert.ok(message.textContent.includes('maior que zero'));
  assert.ok(message.className.includes('error'));
});

// ---------------------------------------------------------------------------
// Provedor
// ---------------------------------------------------------------------------

test('provedor: painel lista UNKNOWN com aviso, ações válidas e Conciliar', () => {
  const { helpers, dom } = loadProvider();
  const list = helpers.pendingCharges([
    { id: 'chg_pending', status: 'PENDING', method: 'pix' },
    { id: 'chg_unknown', status: 'UNKNOWN', method: 'pix', amount_cents: 1000 },
    { id: 'chg_paid', status: 'PAID', method: 'pix' }
  ]);
  assert.deepEqual(list.map((charge) => charge.id), ['chg_pending', 'chg_unknown']);

  const container = dom.ensure('pendingCharges');
  helpers.renderPendingCharges([{ id: 'chg_unknown', status: 'UNKNOWN', method: 'pix', amount_cents: 1000, provider_status: 'UNKNOWN' }]);
  const text = container.textContent;
  assert.ok(text.includes('Desconhecido / em análise'));
  assert.ok(text.includes('UNKNOWN'));
  assert.ok(findAll(container, (node) => node.tagName === 'BUTTON' && node.textContent === 'Conciliar').length >= 1);
  const actions = findAll(container, (node) => node.tagName === 'BUTTON' && node.attributes['data-action'] === 'pay_pix');
  assert.equal(actions.length, 1);
  assert.equal(actions[0].disabled, false);
});

test('provedor: receptor configurável por ?receiver= / __PRODUCER_PORT__ e rótulo IGNORED_FINAL_STATE', () => {
  const query = loadProvider({ window: { location: { search: '?receiver=http://127.0.0.1:4100/' } } });
  assert.equal(query.helpers.RECEIVER_URL, 'http://127.0.0.1:4100');

  const injected = loadProvider({ window: { location: { search: '' }, __PRODUCER_PORT__: '4321' } });
  assert.equal(injected.helpers.RECEIVER_URL, 'http://localhost:4321');

  const fallback = loadProvider();
  assert.equal(fallback.helpers.RECEIVER_URL, 'http://localhost:4000');

  assert.equal(fallback.helpers.OUTCOME_PT.IGNORED_FINAL_STATE, 'Cobrança já está em estado final; ação ignorada.');
});

// ---------------------------------------------------------------------------
// Checkout
// ---------------------------------------------------------------------------

test('checkout: falha de rede mostra texto em português, nunca "fetch failed"', async () => {
  const dom = createDocument({ alwaysCreate: true });
  const sandbox = {
    window: {},
    document: dom.document,
    fetch: async () => { throw new Error('fetch failed'); },
    console,
    URLSearchParams,
    Intl,
    Date,
    Math,
    JSON,
    navigator: {}
  };
  vm.runInNewContext(checkoutJs, sandbox, { filename: 'checkout.js' });
  dom.ensure('valor').value = '10,00';
  dom.ensure('nome').value = 'Ana Fictícia';
  dom.ensure('email').value = 'ana@example.com';
  dom.ensure('documento').value = '12345678901';
  dom.ensure('metodo').value = 'pix';
  dom.ensure('descricao').value = '';

  const form = dom.byId('checkoutForm');
  for (const listener of form.listeners.submit || []) listener({ preventDefault() {} });
  await new Promise((resolve) => setTimeout(resolve, 20));

  const message = dom.byId('mensagem');
  assert.ok(message.textContent.includes('API está fora do ar'), message.textContent);
  assert.ok(!message.textContent.includes('fetch failed'));
});

// ---------------------------------------------------------------------------
// Suporte
// ---------------------------------------------------------------------------

const SUPPORT_DETAIL = {
  id: 'chg_1',
  type: 'charge',
  entity_type: 'charge',
  entity_id: 'chg_1',
  status: 'UNKNOWN',
  status_label: 'Desconhecido / em análise',
  amount_cents: 1000,
  method: 'pix',
  events: [],
  webhooks: [],
  webhook_attempts: [],
  ledger: [],
  divergences: []
};

function supportFetch(extra = {}) {
  return makeFetch({
    'GET /support/search?q=chg_1': { matches: [{ type: 'charge', id: 'chg_1', record: { id: 'chg_1' } }], query: 'chg_1' },
    'GET /support/chg_1': SUPPORT_DETAIL,
    'POST /charges/chg_1/reconcile': {},
    'POST /withdrawals/wdr_2/reconcile': { reconciled: true },
    'GET /support/attention': { items: [] },
    'GET /webhooks/deliveries': { deliveries: [] },
    'GET /events': { events: [] },
    'GET /reconciliation': { rows: [] },
    ...extra
  });
}

test('suporte: detalhe UNKNOWN ganha Conciliar e a mensagem da ação não é sobrescrita', async () => {
  supportDom.ensure('results');
  supportDom.ensure('supportMessage');
  supportDom.ensure('supportQuery');
  const net = supportFetch();
  globalThis.fetch = net.fetch;

  const detail = await support.renderQuery('chg_1');
  assert.equal(detail.id, 'chg_1');
  const results = supportDom.byId('results');
  assert.ok(findAll(results, (node) => node.tagName === 'BUTTON' && node.textContent === 'Conciliar').length >= 1);

  const button = findAll(results, (node) => node.tagName === 'BUTTON' && node.textContent === 'Conciliar')[0];
  await support.conciliarCharge('chg_1', button);
  const message = supportDom.byId('supportMessage');
  assert.equal(message.textContent, 'Conciliação solicitada para chg_1.');
  assert.ok(net.calls.some((call) => call.method === 'POST' && call.path === '/charges/chg_1/reconcile'));
});

test('suporte: saque UNKNOWN tem Conciliar habilitado e chama POST /withdrawals/:id/reconcile', async () => {
  supportDom.ensure('supportMessage');
  const net = supportFetch();
  globalThis.fetch = net.fetch;

  const target = new FakeElement('section');
  support.renderConciliation({
    rows: [{ type: 'saque', kind: 'withdrawal', id: 'wdr_2', withdrawal_id: 'wdr_2', status_gateway: 'UNKNOWN', status_provedor: 'INDEFINIDO', diferença: 'Saque em análise.' }]
  }, target);

  const button = findButton(target, 'Conciliar')[0];
  assert.ok(button);
  assert.equal(button.disabled, false);
  assert.equal(button.attributes['data-kind'], 'withdrawal');
  button.click();
  await new Promise((resolve) => setTimeout(resolve, 30));

  const calls = net.calls.filter((call) => call.method === 'POST' && call.path === '/withdrawals/wdr_2/reconcile');
  assert.equal(calls.length, 1);
});
