import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, '..', 'public');
const html = await readFile(path.join(publicDir, 'producer.html'), 'utf8');
const js = await readFile(path.join(publicDir, 'producer.js'), 'utf8');

test('Vendedor navbar + saldo + saque + logs + render seguro + sem estorno saque', () => {
  for (const label of ['Checkout', 'Vendedor', 'Provedor falso', 'Suporte']) assert.ok(html.includes(label));
  assert.ok(html.includes('href="/producer.html" aria-current="page"'));
  for (const id of ['saldoDisponivel', 'saldoALiberar', 'saldoTotal']) assert.ok(html.includes(`id="${id}"`));
  assert.ok(html.includes('Disponível') && html.includes('A liberar') && html.includes('Total'));

  for (const id of ['saqueValor', 'saqueProviderAction', 'saqueKeyParcial', 'copiarSaqueKey', 'reenviarSaque', 'novoSaque', 'saqueRespostaProvider']) assert.ok(html.includes(`id="${id}"`));
  assert.ok(html.includes('Resposta do banco'));
  assert.ok(html.includes('Usar modo ativo do Provedor'));
  for (const value of ['usar_modo_ativo', 'ok', 'recusa', 'timeout', 'erro500']) assert.ok(html.includes(`value="${value}"`), value);
  assert.ok(html.includes('Idempotency-Key'));
  assert.ok(html.includes('Reenviar mesmo pedido') || js.includes('Reenviar mesmo pedido'));

  assert.ok(html.includes('<th>ID</th><th>Data</th><th>Método</th><th>Valor</th><th>Status</th><th>Ações</th>'));
  assert.ok(html.includes('<th>ID</th><th>Data</th><th>Valor</th><th>Status</th><th>Ações</th>'));
  assert.ok(html.includes('Suporte') === true); // renderizado por JS também
  assert.ok(js.includes("makeEl('a', null, 'Suporte')"));
  assert.ok(js.includes('Suporte'));
  assert.ok(js.includes('Consultar provedor'));
  assert.ok(js.includes('UNKNOWN') && html.includes('UNKNOWN') === false);
  assert.ok(js.includes('Desconhecido / em análise'));
  assert.ok(js.includes("makeEl('button', null, 'Estornar')")); // Etapa 12; só vendas pagas
  assert.ok(js.includes("charge.status === 'PAID'"));
  assert.ok(js.includes('/refund'));
  assert.ok(js.includes('/chargeback'));
  var withdrawalRendering = js.slice(js.indexOf('function renderWithdrawals'), js.indexOf('async function loadWithdrawals'));
  assert.ok(!withdrawalRendering.includes('Estornar') && !withdrawalRendering.includes('Chargeback'));
  assert.ok(!html.includes('Estorno saque') && !js.includes('Estorno saque')); // nunca em saque
});

test('APIs reais + idempotência + resposta + safe rendering + conversões', () => {
  assert.ok(js.includes("api('GET', '/balance'"));
  assert.ok(js.includes("api('GET', '/charges'"));
  assert.ok(js.includes("api('GET', '/withdrawals'"));
  assert.ok(js.includes("fetch('/withdrawals'"));
  assert.ok(js.includes("'Idempotency-Key': idempotencyKey"));
  assert.ok(js.includes("'/withdrawals/' + encodeURIComponent(id) + '/reconcile'"));
  assert.ok(js.includes("support.href = supportLink(charge.id)"));
  assert.ok(js.includes("support.href = supportLink(withdrawal.id)"));
  assert.ok(js.includes('/support.html?q='));
  assert.ok(js.includes('reaisParaCentavos'));
  assert.ok(js.includes('formatCents'));
  assert.ok(js.includes('renderKey'));
  assert.ok(js.includes('copyText'));
  assert.ok(js.includes('navigator.clipboard'));
  assert.ok(js.includes('document.execCommand'));
  assert.ok(js.includes('renderProviderResponse'));
  assert.ok(js.includes('renderSales'));
  assert.ok(js.includes('renderWithdrawals'));
  assert.ok(js.includes('renderBalance'));
  assert.ok(!js.includes('.innerHTML') && !js.includes('innerHTML ='));
});
