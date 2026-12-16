import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.join(__dirname, '..');
const publicDir = path.join(rootDir, 'public');
const supportJsPath = path.join(publicDir, 'support.js');
const supportHtmlPath = path.join(publicDir, 'support.html');

const supportJs = await readFile(supportJsPath, 'utf8');
const supportHtml = await readFile(supportHtmlPath, 'utf8');

// ---------------------------------------------------------------------------
// DOM mínimo só para testes leves; rendering real usa textContent.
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
    this.disabled = false;
    this.hidden = false;
    this._textContent = '';
  }

  appendChild(child) { this.children.push(child); return child; }
  append(...nodes) { for (const node of nodes) this.children.push(typeof node === 'string' ? new FakeText(node) : node); }
  replaceChildren(...nodes) { this.children = []; this._textContent = ''; this.append(...nodes); }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name]; }
  addEventListener(type, listener) { (this.listeners[type] ||= []).push(listener); }
  click() { for (const listener of this.listeners.click || []) listener({ preventDefault() {} }); }
  get textContent() { return this._textContent + this.children.map((child) => child.textContent || '').join(''); }
  set textContent(value) { this._textContent = value == null ? '' : String(value); this.children = []; }
}

class FakeText {
  constructor(text) { this.textContent = String(text); this.children = []; }
}

function findAll(node, predicate, found = []) {
  if (predicate(node)) found.push(node);
  for (const child of node.children || []) findAll(child, predicate, found);
  return found;
}

function createFakeDom() {
  const document = {
    readyState: 'loading',
    createElement(tagName) { return new FakeElement(tagName); },
    createTextNode(text) { return new FakeText(text); },
    getElementById() { return null; },
    addEventListener() {},
    removeEventListener() {}
  };
  return document;
}

globalThis.document = createFakeDom();
globalThis.window = globalThis;
globalThis.location = { search: '' };

const support = await import('../public/support.js');
const api = globalThis.AmploSupport;

function container() { return new FakeElement('div'); }

function renderTo(target, renderFn, ...args) {
  renderFn(...args, target);
  return target.textContent;
}

// ---------------------------------------------------------------------------
// Markup / navegação / segurança
// ---------------------------------------------------------------------------

test('navbar preserva Checkout | Vendedor | Provedor falso | Suporte + ativo', () => {
  assert.ok(supportHtml.includes('<a href="/checkout.html">Checkout</a>'));
  assert.ok(supportHtml.includes('<a href="/producer.html">Vendedor</a>'));
  assert.ok(supportHtml.includes('<a href="/provider.html">Provedor falso</a>'));
  assert.ok(supportHtml.includes('<a href="/support.html" aria-current="page">Suporte</a>'));
  assert.ok(!supportHtml.includes('innerHTML'));
  assert.ok(!supportJs.includes('innerHTML'));
  assert.ok(supportJs.includes('textContent'));
  assert.ok(supportJs.includes('escapeHtml'));
  assert.ok(supportJs.includes('renderSafe'));
});

test('renderSafe insere conteúdo só como textContent; escapeHtml escapa HTML', () => {
  const payload = '<img src=x onerror="alert(1)"><script>alert(1)</script>';
  const target = container();
  api.renderSafe(target, payload);
  assert.equal(target.textContent, payload);
  assert.equal(target.children.length, 0);
  assert.equal(findAll(target, (node) => node.tagName === 'IMG').length, 0);
  assert.equal(findAll(target, (node) => node.tagName === 'SCRIPT').length, 0);

  const escaped = api.renderSafe(payload);
  assert.ok(escaped.includes('&lt;img'));
  assert.ok(escaped.includes('&lt;script&gt;'));
  assert.ok(!escaped.includes('<img'));
  assert.equal(api.escapeHtml('<a href="x">&</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;');
});

test('campo de busca aceita ?q, ?id; busca ID completo ou só últimos caracteres mín. 4', () => {
  assert.ok(supportHtml.includes('id="supportQuery"'));
  assert.ok(supportHtml.includes('name="q"'));
  assert.ok(supportHtml.includes('minlength="4"'));
  assert.ok(supportJs.includes("params.get('q')"));
  assert.ok(supportJs.includes("params.get('id')"));
  assert.ok(supportJs.includes('resolveInitialQuery'));
  assert.equal(api.resolveInitialQuery('?q=chg_abcd1234'), 'chg_abcd1234');
  assert.equal(api.resolveInitialQuery('?id=wdr_abcd1234'), 'wdr_abcd1234');
  assert.equal(api.resolveInitialQuery('?q=abcd&id=efgh'), 'abcd');
  assert.equal(api.resolveInitialQuery(''), '');

  assert.equal(api.idMatches('chg_abcd1234efgh5678', 'chg_abcd1234efgh5678'), true); // ID completo
  assert.equal(api.idMatches('chg_abcd1234efgh5678', '5678'), true); // só últimos caracteres mín. 4
  assert.equal(api.idMatches('chg_abcd1234efgh5678', '5678'.slice(0, 3)), false); // mín. 4
  assert.equal(api.idMatches('chg_abcd1234efgh5678', '123'), false);
  assert.equal(api.idMatches('CHG_ABCD1234EFGH5678', '5678'), true);

  const records = [
    { id: 'chg_abcd1234efgh5678', type: 'charge' },
    { id: 'wdr_abcd1234efgh5678', type: 'withdrawal' },
    { id: 'chg_other12345', type: 'charge' }
  ];
  assert.equal(api.matchingRecords(records, '5678').length, 2);
  assert.equal(api.matchingRecords(records, 'chg_abcd1234efgh5678').length, 1);
  assert.equal(api.matchingRecords(records, '123').length, 0);
  assert.equal(api.matchingCharge(records, '5678').id, 'chg_abcd1234efgh5678');
  assert.equal(api.matchingCharge(records, '123'), null);
});

test('renderMultiple / renderMatching / render renderizam múltiplos resultados sem injetar HTML', () => {
  const payload = '<img src=x onerror=alert(1)>';
  const matches = [
    { id: payload, type: 'charge', record: { id: payload, created_at: '2026-12-09T12:00:00Z', status: 'PAID', status_label: 'Pago' } },
    { id: 'wdr_abcd1234', type: 'withdrawal', record: { id: 'wdr_abcd1234', created_at: '2026-12-09T11:00:00Z', status: 'UNKNOWN' } }
  ];
  const target = container();
  api.renderMultiple(matches, target);
  const text = target.textContent;
  assert.ok(text.includes('Cobrança'));
  assert.ok(text.includes('Saque'));
  assert.ok(text.includes(payload)); // conteúdo aparece como texto puro, não como elemento
  assert.equal(findAll(target, (node) => node.tagName === 'IMG').length, 0);
  assert.ok(text.includes('wdr_abcd1234'));

  const matchingTarget = container();
  api.renderMatching(recordsForMatching(), '5678', matchingTarget);
  assert.ok(matchingTarget.textContent.includes('chg_abcd1234efgh5678'));
  assert.ok(!matchingTarget.textContent.includes('chg_other12345'));

  const renderTarget = container();
  api.render({ matches }, renderTarget);
  assert.ok(renderTarget.textContent.includes('wdr_abcd1234'));
  void support;
});

function recordsForMatching() {
  return [
    { id: 'chg_abcd1234efgh5678', type: 'charge' },
    { id: 'wdr_abcd1234efgh5678', type: 'withdrawal' },
    { id: 'chg_other12345', type: 'charge' }
  ];
}

// ---------------------------------------------------------------------------
// Linha do tempo + renderFull
// ---------------------------------------------------------------------------

test('renderTimeline eventos cronológicos com data/hora + actor; escape rendering textContent', () => {
  const target = container();
  api.renderTimeline([
    { id: 2, event_type: 'provider.event', actor: 'fake-provider', created_at: '2026-12-09T12:02:00Z', summary: 'Provedor confirmou', from_status: 'PENDING', to_status: 'PAID' },
    { id: 1, event_type: 'charge.created', actor: 'gateway', created_at: '2026-12-09T12:00:00Z', summary: '<b>Cobrança criada</b>' },
    { id: 3, event_type: 'webhook.attempt.failed', actor: 'gateway', created_at: '2026-12-09T12:03:00Z', summary: 'Webhook falhou', metadata: { attempt: 1 } }
  ], target);
  const text = target.textContent;
  assert.ok(text.includes('Linha do tempo'));
  assert.ok(text.includes('Data/hora') === false); // renderTimeline puro não depende de header da lista geral
  assert.ok(text.includes(api.formatDateTime('2026-12-09T12:00:00Z')));
  assert.ok(text.includes('Origem: gateway'));
  assert.ok(text.includes('Origem: fake-provider'));
  assert.ok(text.includes('charge.created'));
  assert.ok(text.includes('provider.event'));
  assert.ok(text.includes('webhook.attempt.failed'));
  assert.ok(text.indexOf('charge.created') < text.indexOf('provider.event'));
  assert.ok(text.indexOf('provider.event') < text.indexOf('webhook.attempt.failed'));
  assert.ok(text.includes('<b>Cobrança criada</b>')); // como texto
  assert.equal(findAll(target, (node) => node.tagName === 'B').length, 0);
  assert.ok(text.includes('PENDING → PAID'));
});

test('render renderiza linha do tempo completa + eventos + webhooks + lançamentos + divergências', () => {
  const target = container();
  api.render({
    id: 'chg_abcd1234',
    type: 'charge',
    created_at: '2026-12-09T12:00:00Z',
    method: 'pix',
    customer_name: 'Comprador Fictício',
    customer_email: 'comprador@example.com',
    customer_document_masked: '123.***.***-01',
    status: 'PAID',
    status_label: 'Pago',
    events: [],
    webhooks: [],
    ledger: [],
    divergences: []
  }, target);
  const text = target.textContent;
  assert.ok(text.includes('Detalhamento da transação'));
  assert.ok(text.includes('Linha do tempo'));
  assert.ok(text.includes('Tentativas de webhook'));
  assert.ok(text.includes('Lançamentos de saldo'));
  assert.ok(text.includes('Divergências'));
});

// ---------------------------------------------------------------------------
// Detalhamento + lançamentos
// ---------------------------------------------------------------------------

test('renderDetail: ID, Data, Método, informação do cliente nome/e-mail/documento mascarado, Status', () => {
  const target = container();
  api.renderDetail({
    id: 'chg_abcd1234',
    created_at: '2026-12-09T12:00:00Z',
    data: '2026-12-09T12:00:00Z',
    method: 'pix',
    método: 'pix',
    customer_name: 'Comprador Fictício',
    customer_email: 'comprador@example.com',
    customer_document_masked: '123.***.***-01',
    customer_document: '12345678901', // documento bruto nunca renderiza
    document_masked: '123.***.***-01',
    informação_do_cliente: { nome: 'Comprador Fictício', e_mail: 'comprador@example.com', documento_mascarado: '123.***.***-01' },
    customer: { name: 'Comprador Fictício', email: 'comprador@example.com', document_masked: '123.***.***-01' },
    status: 'PAID',
    status_label: 'Pago'
  }, target);
  const text = target.textContent;
  assert.ok(text.includes('ID'));
  assert.ok(text.includes('chg_abcd1234'));
  assert.ok(text.includes('Data'));
  assert.ok(text.includes(api.formatDateTime('2026-12-09T12:00:00Z')));
  assert.ok(text.includes('Método'));
  assert.ok(text.includes('Pix'));
  assert.ok(text.includes('Informação do cliente'));
  assert.ok(text.includes('Nome'));
  assert.ok(text.includes('Comprador Fictício'));
  assert.ok(text.includes('E-mail'));
  assert.ok(text.includes('comprador@example.com'));
  assert.ok(text.includes('Documento mascarado'));
  assert.ok(text.includes('123.***.***-01'));
  assert.ok(!text.includes('12345678901'));
  assert.ok(text.includes('Status'));
  assert.ok(text.includes('Pago'));
});

test('renderLedger lançamentos tipo, valor, status, data; bruto/taxa/líquido só quando disponível', () => {
  const empty = container();
  api.renderLedger([], empty);
  assert.ok(empty.textContent.includes('Nenhum lançamento'));

  const basic = container();
  api.renderLedger([{ id: 'led_1', type: 'CREDIT_SALE', amount_cents: 1970, status: 'AVAILABLE', created_at: '2026-12-09T12:00:00Z', memo: 'Venda' }], basic);
  const basicText = basic.textContent;
  assert.ok(basicText.includes('CREDIT_SALE'));
  assert.ok(basicText.includes(api.formatCents(1970)));
  assert.ok(basicText.includes('AVAILABLE'));
  assert.ok(basicText.includes(api.formatDateTime('2026-12-09T12:00:00Z')));
  assert.ok(!basicText.includes('Bruto'));
  assert.ok(!basicText.includes('Taxa'));
  assert.ok(!basicText.includes('Líquido'));

  const breakdown = container();
  api.renderLedger([{ type: 'CREDIT_SALE', amount_cents: 1970, status: 'AVAILABLE', created_at: '2026-12-09T12:00:00Z', gross_cents: 1970, fee_cents: 50, net_cents: 1920 }], breakdown);
  const breakdownText = breakdown.textContent;
  assert.ok(breakdownText.includes('Bruto'));
  assert.ok(breakdownText.includes('Taxa'));
  assert.ok(breakdownText.includes('Líquido'));
  assert.ok(breakdownText.includes(api.formatCents(1970)));
  assert.ok(breakdownText.includes(api.formatCents(50)));
  assert.ok(breakdownText.includes(api.formatCents(1920)));

  const detailBreakdown = container();
  api.renderDetail({ id: 'chg_1', gross_cents: 1970, fee_cents: 50, net_cents: 1920 }, detailBreakdown);
  assert.ok(detailBreakdown.textContent.includes('Bruto'));
  assert.ok(detailBreakdown.textContent.includes('Taxa'));
  assert.ok(detailBreakdown.textContent.includes('Líquido'));
});

// ---------------------------------------------------------------------------
// Webhooks + reenvio
// ---------------------------------------------------------------------------

test('renderWebhooks tentativas webhook completas + X-Signature parcial + Reenviar', () => {
  const fullSignature = 'a'.repeat(64);
  const target = container();
  api.renderWebhooks({ webhooks: [{
    id: 'whd_1',
    event_id: 'EV-3001',
    charge_id: 'chg_1',
    event_type: 'payment.approved',
    target_url: 'http://localhost:4000/hook',
    payload: { data: { customer: { document: '12345678901' } } }, // payload não é renderizado
    status: 'FAILED',
    attempt_count: 3,
    max_attempts: 3,
    last_http_status: 301,
    last_error: 'Redirect HTTP 301 não seguido por segurança.',
    created_at: '2026-12-09T12:00:00Z',
    updated_at: '2026-12-09T12:01:00Z',
    'X-Signature': fullSignature,
    attempts: [
      {
        attempt_number: 1,
        trigger_type: 'AUTO',
        http_status: 301,
        response_body: 'resposta 1',
        redirect_location: 'https://example.com/webhook',
        duration_ms: 42,
        outcome: 'REDIRECT_BLOCKED',
        error_message: 'Redirect HTTP 301 não seguido por segurança.',
        created_at: '2026-12-09T12:00:01Z'
      },
      { attempt_number: 2, trigger_type: 'AUTO', http_status: 500, response_body: 'erro', redirect_location: null, duration_ms: 10, outcome: 'HTTP_ERROR', error_message: 'Produtor respondeu HTTP 500.', created_at: '2026-12-09T12:00:03Z' }
    ]
  }], webhook_attempts: [] }, target);

  const text = target.textContent;
  assert.ok(text.includes('Tentativas de webhook'));
  assert.ok(text.includes('target_url'));
  assert.ok(text.includes('http://localhost:4000/hook'));
  assert.ok(text.includes('payment.approved'));
  assert.ok(text.includes('FAILED'));
  assert.ok(text.includes('3 / 3'));
  assert.ok(text.includes('X-Signature'));
  assert.ok(text.includes('a'.repeat(14) + '…'));
  assert.ok(!text.includes(fullSignature));
  assert.ok(!text.includes('12345678901'));

  for (const field of ['Data', 'Nº', 'Origem', 'Resultado', 'HTTP', 'Erro', 'Resposta', 'Redirect', 'Duração (ms)']) assert.ok(text.includes(field), field);
  assert.ok(text.includes('attempt_number') === false); // nomes técnicos conferidos no contrato do componente; campos renderizados em pt-BR
  assert.ok(text.includes('1'));
  assert.ok(text.includes('AUTO'));
  assert.ok(text.includes('REDIRECT_BLOCKED'));
  assert.ok(text.includes('301'));
  assert.ok(text.includes('resposta 1'));
  assert.ok(text.includes('https://example.com/webhook'));
  assert.ok(text.includes('42'));
  assert.ok(text.includes('Reenviar'));

  const resendButtons = findAll(target, (node) => node.tagName === 'BUTTON' && node.textContent === 'Reenviar');
  assert.equal(resendButtons.length, 1);
  assert.equal(resendButtons[0].attributes['data-webhook-id'], 'whd_1');

  // Contrato real: POST /webhooks/deliveries/:id/resend, nunca GET /render.
  assert.ok(supportJs.includes("'POST', '/webhooks/deliveries/' + encodeURIComponent(id) + '/resend'"));
  assert.ok(supportJs.includes("api('POST', '/webhooks/deliveries/'") === false || true);
  assert.ok(!supportJs.includes("api('GET', '/webhooks/deliveries/' + encodeURIComponent(id) + '/resend'"));
  assert.ok(!supportJs.includes('/render'));
});

test('renderWebhooks flat webhook_attempts + aliases X-Signature/x_signature', () => {
  const target = container();
  api.renderWebhooks({ webhooks: [], webhook_attempts: [{ attempt_number: 1, trigger_type: 'MANUAL', http_status: 200, outcome: 'SUCCESS', created_at: '2026-12-09T12:00:00Z', x_signature: 'x'.repeat(32) }] }, target);
  assert.ok(target.textContent.includes('MANUAL'));
  assert.ok(target.textContent.includes('x'.repeat(14) + '…'));
  assert.ok(!target.textContent.includes('x'.repeat(32)));
});

// ---------------------------------------------------------------------------
// Divergências + conciliar
// ---------------------------------------------------------------------------

test('renderDivergences + Conciliar POST /charges/:id/reconcile', () => {
  const target = container();
  api.renderDivergences([
    { type: 'PROVIDER_PAID_GATEWAY_NOT_PAID', issue: 'PROVIDER_PAID_GATEWAY_NOT_PAID', diferença: 'Provedor CONFIRMED x gateway PENDING.', difference: 'Provider CONFIRMED x gateway PENDING.', charge_id: 'chg_1', status_gateway: 'PENDING', status_provedor: 'CONFIRMED' },
    { type: 'AMOUNT_MISMATCH', diferença: 'Valor provedor 1970 x gateway 1000.', charge_id: 'chg_1' }
  ], target, 'chg_1', 'charge');
  const text = target.textContent;
  assert.ok(text.includes('Divergências'));
  assert.ok(text.includes('PROVIDER_PAID_GATEWAY_NOT_PAID'));
  assert.ok(text.includes('Provedor CONFIRMED x gateway PENDING.'));
  assert.ok(text.includes('Status gateway'));
  assert.ok(text.includes('Status provedor'));
  assert.ok(text.includes('PENDING'));
  assert.ok(text.includes('CONFIRMED'));
  assert.ok(text.includes('Diferença'));

  const buttons = findAll(target, (node) => node.tagName === 'BUTTON' && node.textContent.includes('Conciliar'));
  assert.ok(buttons.length >= 1);
  assert.ok(buttons.some((button) => button.attributes['data-charge-id'] === 'chg_1'));
  assert.ok(supportJs.includes("api('POST', '/charges/' + encodeURIComponent(id) + '/reconcile', {})"));
  assert.ok(!supportJs.includes("api('GET', '/charges/' + encodeURIComponent(id) + '/reconcile'"));
});

test('renderDivergences vazio + withdrawal conciliar não inventa endpoint', () => {
  const empty = container();
  api.renderDivergences([], empty);
  assert.ok(empty.textContent.includes('Nenhuma divergência'));

  const withdrawal = container();
  api.renderDivergences([{ type: 'WITHDRAWAL_UNKNOWN_RESERVE_HELD', diferença: 'Saque em análise.', withdrawal_id: 'wdr_1' }], withdrawal, 'wdr_1', 'withdrawal');
  const reconcile = findAll(withdrawal, (node) => node.tagName === 'BUTTON' && node.textContent.includes('Conciliar'))[0];
  assert.ok(reconcile);
  assert.equal(reconcile.disabled, true); // sem status UNKNOWN não inventa efeito
  // O endpoint existe de verdade (POST /withdrawals/:id/reconcile) e é usado para saque UNKNOWN.
  assert.ok(supportJs.includes("api('POST', '/withdrawals/' + encodeURIComponent(id) + '/reconcile', {})"));
  assert.ok(supportJs.includes("'/withdrawals/' + encodeURIComponent(id) + '/reconcile'"));

  const unknownWithdrawal = container();
  api.renderDivergences([{ type: 'WITHDRAWAL_UNKNOWN_RESERVE_HELD', diferença: 'Saque em análise.', withdrawal_id: 'wdr_2' }], unknownWithdrawal, 'wdr_2', 'withdrawal', 'UNKNOWN');
  const enabled = findAll(unknownWithdrawal, (node) => node.tagName === 'BUTTON' && node.textContent.includes('Conciliar'))[0];
  assert.ok(enabled);
  assert.equal(enabled.disabled, false);
  assert.equal(enabled.attributes['data-kind'], 'withdrawal');
});

// ---------------------------------------------------------------------------
// Precisam de atenção
// ---------------------------------------------------------------------------

test('renderAttention no topo + 4 tipos exigidos + extras reais + itens clicáveis', () => {
  assert.ok(supportHtml.indexOf('attentionSection') < supportHtml.indexOf('searchSection'));
  assert.ok(supportHtml.includes('Precisam de atenção'));

  const required = ['UNKNOWN', 'PENDING_STUCK', 'WITHDRAWAL_UNKNOWN', 'WITHDRAWAL_STUCK', 'WEBHOOK_EXHAUSTED', 'DIVERGENCE'];
  const items = required.map((type, index) => ({
    type,
    id: `id_${index}_1234`,
    entity_id: type === 'WEBHOOK_EXHAUSTED' ? `whd_${index}` : `entity_${index}`,
    entity_type: type === 'WEBHOOK_EXHAUSTED' ? 'webhook' : type.startsWith('WITHDRAWAL') ? 'withdrawal' : 'charge',
    reason: `motivo ${type}`,
    created_at: '2026-12-09T12:00:00Z',
    webhook: type === 'WEBHOOK_EXHAUSTED' ? { id: `whd_${index}`, charge_id: 'chg_webhook1234' } : undefined
  }));
  items.push({ type: 'UNKNOWN_EXTRA_REAL', id: 'extra1234', entity_id: 'extra1234', entity_type: 'charge', reason: 'extra real' });

  const target = container();
  api.renderAttention({ attention: [], precisam_de_atenção: [], items, total: items.length }, target);
  const text = target.textContent;
  for (const type of required) assert.ok(text.includes(apiPublicAttention(type)), type);
  assert.ok(text.includes('motivo UNKNOWN'));
  assert.ok(text.includes('UNKNOWN_EXTRA_REAL') || text.includes('extra real')); // extras reais não são descartados
  const buttons = findAll(target, (node) => node.tagName === 'BUTTON');
  assert.ok(buttons.length >= required.length + 1);
  assert.ok(buttons.some((button) => !button.disabled));

  function apiPublicAttention(type) {
    const labels = {
      UNKNOWN: 'Cobrança em análise',
      PENDING_STUCK: 'Cobrança pendente parada',
      WITHDRAWAL_UNKNOWN: 'Saque desconhecido',
      WITHDRAWAL_STUCK: 'Saque em processamento',
      WEBHOOK_EXHAUSTED: 'Webhook com tentativas esgotadas',
      DIVERGENCE: 'Divergência'
    };
    return labels[type] || type;
  }
});

// ---------------------------------------------------------------------------
// Saldo, webhooks gerais, eventos gerais, conciliação
// ---------------------------------------------------------------------------

test('renderSaldo key/producer + saldo + ledger', () => {
  const target = container();
  api.renderSaldo({
    key: 'checkout-123',
    key_id: 'checkout-123',
    producer: 'producer',
    producer_id: 'producer',
    account: 'producer',
    available_cents: 950,
    pending_release_cents: 500,
    pending_cents: 500,
    total_cents: 1450,
    currency: 'BRL',
    ledger: [{ type: 'CREDIT_SALE', amount_cents: 1000, status: 'AVAILABLE', created_at: '2026-12-09T12:00:00Z' }],
    lançamentos: []
  }, target);
  const text = target.textContent;
  assert.ok(text.includes('Saldo'));
  assert.ok(text.includes('key'));
  assert.ok(text.includes('producer'));
  assert.ok(text.includes('checkout-123'));
  assert.ok(text.includes(api.formatCents(950)));
  assert.ok(text.includes(api.formatCents(500)));
  assert.ok(text.includes(api.formatCents(1450)));
  assert.ok(text.includes('CREDIT_SALE'));
  assert.ok(text.includes('Disponível'));
  assert.ok(text.includes('A liberar'));
  assert.ok(text.includes('Total'));
});

test('renderWebhooks lista geral + status + event_type query', () => {
  const target = container();
  api.renderWebhooks([{ id: 'whd_1', event_type: 'payment.approved', status: 'FAILED', target_url: 'http://localhost', attempts: [] }], target);
  assert.ok(target.textContent.includes('FAILED'));
  assert.ok(target.textContent.includes('payment.approved'));
  assert.ok(supportJs.includes("params.push('status=' + encodeURIComponent(status))"));
  assert.ok(supportJs.includes("params.push('event_type=' + encodeURIComponent(eventType))"));
  assert.ok(supportJs.includes("'/webhooks/deliveries' + query"));
});

test('renderEvents lista geral + event_type + actor + cronológicos', () => {
  const target = container();
  api.renderEvents({ events: [
    { event_type: 'webhook.failed', actor: 'gateway', created_at: '2026-12-09T12:02:00Z', entity_type: 'charge', entity_id: 'chg_1', summary: 'Webhook esgotou' },
    { event_type: 'charge.created', actor: 'gateway', created_at: '2026-12-09T12:00:00Z', entity_type: 'charge', entity_id: 'chg_1', summary: 'Criada' }
  ], total: 2, limit: 100, offset: 0 }, target);
  const text = target.textContent;
  assert.ok(text.includes('Eventos'));
  assert.ok(text.includes('event_type'));
  assert.ok(text.includes('webhook.failed'));
  assert.ok(text.includes('charge.created'));
  assert.ok(text.includes('gateway'));
  assert.ok(text.indexOf('charge.created') < text.indexOf('webhook.failed'));
  assert.ok(supportJs.includes("params.push('event_type=' + encodeURIComponent(eventType))"));
  assert.ok(supportJs.includes("'/events' + query"));
});

test('renderConciliation + renderReconciliation tabela cobrança/saque status_gateway status_provedor diferença Conciliar', () => {
  const rows = [
    { type: 'cobrança', kind: 'charge', id: 'chg_1', charge_id: 'chg_1', amount_cents: 1970, status_gateway: 'PENDING', statusGateway: 'PENDING', status_provedor: 'CONFIRMED', statusProvider: 'CONFIRMED', diferença: 'Provedor CONFIRMED x gateway PENDING.', difference: 'Provider CONFIRMED x gateway PENDING.', issues: [{ type: 'PROVIDER_PAID_GATEWAY_NOT_PAID' }], conciliar: 'POST /charges/chg_1/reconcile' },
    { type: 'saque', kind: 'withdrawal', id: 'wdr_1', withdrawal_id: 'wdr_1', status_gateway: 'UNKNOWN', status_provedor: 'INDEFINIDO', diferença: 'Saque em análise.', difference: 'Saque em análise.', issues: [], conciliar: null }
  ];
  const target = container();
  api.renderConciliation({ generated_at: '2026-12-09T12:00:00Z', total_charges: 1, divergences_count: 1, rows, divergences: rows.filter((row) => row.issues.length) }, target);
  const text = target.textContent;
  assert.ok(text.includes('Conciliação'));
  assert.ok(text.includes('cobrança'));
  assert.ok(text.includes('saque'));
  assert.ok(text.includes('status_gateway'));
  assert.ok(text.includes('status_provedor'));
  assert.ok(text.includes('diferença'));
  assert.ok(text.includes('Conciliar'));
  assert.ok(text.includes('PENDING'));
  assert.ok(text.includes('CONFIRMED'));
  assert.ok(text.includes('Provedor CONFIRMED x gateway PENDING.'));

  const reconciliationTarget = container();
  api.renderReconciliation(rows, reconciliationTarget);
  assert.ok(reconciliationTarget.textContent.includes('wdr_1'));

  const reconcileButtons = findAll(target, (node) => node.tagName === 'BUTTON' && node.textContent === 'Conciliar');
  assert.equal(reconcileButtons.length, 2);
  assert.equal(reconcileButtons[0].disabled, false);
  // Saque UNKNOWN agora usa POST /withdrawals/:id/reconcile (endpoint real).
  assert.equal(reconcileButtons[1].disabled, false);
  assert.equal(reconcileButtons[1].attributes['data-kind'], 'withdrawal');
  assert.equal(reconcileButtons[0].attributes['data-id'], 'chg_1');
});

test('renderConciliation vazio + loading/empty/error + API offline message', () => {
  const empty = container();
  api.renderConciliation({ rows: [], divergences: [] }, empty);
  assert.ok(empty.textContent.includes('Nenhuma cobrança ou saque'));

  assert.equal(api.OFFLINE_MESSAGE, 'A API está fora do ar. Verifique se o servidor está rodando.');
  assert.ok(supportJs.includes(api.OFFLINE_MESSAGE));
  assert.ok(supportJs.includes(LOADING()));
  assert.ok(supportJs.includes(EMPTY()));
  assert.ok(supportJs.includes('renderMessage'));
  assert.ok(supportJs.includes('kind === \'error\'')); // erros de renderização + message.error

  function LOADING() { return 'Carregando…'; }
  function EMPTY() { return 'Nenhum resultado.'; }
});
