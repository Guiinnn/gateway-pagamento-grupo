import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, '..', 'public');

test('Etapa 8 checkout: obrigatórios, Pix/Cartão, CPF, valor, key, render, resultado, atualizar, erros', async () => {
  const html = await readFile(path.join(publicDir, 'checkout.html'), 'utf8');
  const js = await readFile(path.join(publicDir, 'checkout.js'), 'utf8');

  assert.ok(html.includes('name="valor"') && html.includes('required'));
  assert.ok(html.includes('name="nome"') && html.includes('name="email"') && html.includes('name="documento"'));
  assert.ok(html.includes('name="descricao"'));
  assert.ok(html.includes('name="metodo"') && html.includes('value="pix"') && html.includes('value="card"'));
  assert.ok(html.includes('CPF fictício'));
  assert.ok(html.includes('type="email"'));

  assert.ok(html.includes('id="keyParcial"'));
  assert.ok(html.includes('id="copiarKey"'));
  assert.ok(html.includes('id="reenviar"'));
  assert.ok(html.includes('id="novaCobranca"'));
  assert.ok(html.includes('Reenviar mesmo pedido'));
  assert.ok(html.includes('Idempotency-Key'));

  assert.ok(html.includes('id="resultadoId"'));
  assert.ok(html.includes('id="resultadoStatus"'));
  assert.ok(html.includes('id="pixCode"'));
  assert.ok(html.includes('id="copiarPix"'));
  assert.ok(html.includes('id="cardResult"'));
  assert.ok(html.includes('id="atualizar"'));
  assert.ok(html.includes('id="mensagem"'));

  assert.ok(js.includes('reaisParaCentavos'));
  assert.ok(js.includes('maskCPF'));
  assert.ok(js.includes("documento.length !== 11"));
  assert.ok(js.includes("metodo !== 'pix' && metodo !== 'card'"));
  assert.ok(js.includes('validEmail'));
  assert.ok(js.includes('navigator.clipboard'));
  assert.ok(js.includes('document.execCommand'));
  assert.ok(js.includes('renderKey'));
  assert.ok(js.includes('renderResult'));
  assert.ok(js.includes("STATUS_PT"));
  assert.ok(js.includes('Pendente'));
  assert.ok(js.includes('Pago'));
  assert.ok(js.includes('Recusado'));
  assert.ok(js.includes('Desconhecido / em análise'));
  assert.ok(js.includes('replayed'));
  assert.ok(js.includes("'Idempotency-Key': request.key"));

  // Segurança: nenhum `innerHTML`; qualquer conteúdo vindo da API é `textContent`.
  assert.ok(!js.includes('.innerHTML'));
  assert.ok(!js.includes('innerHTML ='));
  assert.ok(js.includes('textContent'));
  assert.ok(js.includes('escapeHtml'));
});

test('checkout usa `textContent` em resultados', async () => {
  const js = await readFile(path.join(publicDir, 'checkout.js'), 'utf8');
  assert.ok(js.includes('setText(id, value)'));
  assert.ok(js.includes('document.getElementById(id).textContent'));
});
