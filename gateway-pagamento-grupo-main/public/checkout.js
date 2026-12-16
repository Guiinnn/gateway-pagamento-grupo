(function () {
  'use strict';

  var form = document.getElementById('checkoutForm');
  var message = document.getElementById('mensagem');
  var resultBox = document.getElementById('resultado');
  var keyParcial = document.getElementById('keyParcial');
  var reenviarButton = document.getElementById('reenviar');
  var key = newIdempotencyKey();
  var lastRequest = null;
  var currentChargeId = null;

  var STATUS_PT = {
    PENDING: 'Pendente',
    PAID: 'Pago',
    DECLINED: 'Recusado',
    FAILED: 'Falhou',
    EXPIRED: 'Expirado',
    UNKNOWN: 'Desconhecido / em análise'
  };

  function setText(id, value) {
    document.getElementById(id).textContent = value == null || value === '' ? '—' : String(value);
  }

  function showMessage(text, isError) {
    message.textContent = text || '';
    message.className = 'message' + (isError ? ' error' : '');
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (char) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char];
    });
  }

  function newIdempotencyKey() {
    var random = window.crypto && window.crypto.randomUUID ? window.crypto.randomUUID() : String(Math.random()).slice(2);
    return 'checkout-' + Date.now() + '-' + random.replace(/-/g, '').slice(0, 12);
  }

  function renderKey() {
    if (key.length <= 8) keyParcial.textContent = key;
    else keyParcial.textContent = key.slice(0, 4) + '…' + key.slice(-4);
  }

  async function copyText(text) {
    text = String(text || '');
    if (!text) return false;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        showMessage('Copiado.');
        return true;
      }
    } catch (_) {
      // Usa fallback abaixo.
    }
    var area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.left = '-9999px';
    document.body.appendChild(area);
    area.focus();
    area.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (_) { ok = false; }
    document.body.removeChild(area);
    showMessage(ok ? 'Copiado.' : 'Não foi possível copiar.', !ok);
    return ok;
  }

  function digitsOnly(value) { return String(value || '').replace(/\D/g, ''); }

  function maskCPF(value) {
    var digits = digitsOnly(value).slice(0, 11);
    var parts = [];
    if (digits.length > 0) parts.push(digits.slice(0, 3));
    if (digits.length > 3) parts.push(digits.slice(3, 6));
    var rendered = parts.join('.');
    if (digits.length > 6) rendered += (rendered ? '.' : '') + digits.slice(6, 9);
    if (digits.length > 9) rendered += '-' + digits.slice(9, 11);
    return rendered;
  }

  // Converte texto em reais (padrão pt-BR) para centavos inteiros, sem usar ponto flutuante.
  // Aceita: "19,70", "19.70", "197", "1.234,56", "1.500" (ponto de milhar), "R$ 19,70".
  // Rejeita (null): notação científica, hexadecimal, mais de 2 casas decimais, valor negativo ou inseguro.
  function reaisParaCentavos(value) {
    var raw = String(value || '').trim().replace(/R\$/gi, '').replace(/\s/g, '');
    if (!raw) return null;
    var intPart;
    var fracPart = '';
    if (raw.indexOf(',') >= 0) {
      var m = /^(\d{1,3}(?:\.\d{3})+|\d+),(\d{1,2})$/.exec(raw);
      if (!m) return null;
      intPart = m[1].replace(/\./g, '');
      fracPart = m[2];
    } else if (/^\d{1,3}(?:\.\d{3})+$/.test(raw)) {
      intPart = raw.replace(/\./g, '');
    } else {
      var d = /^(\d+)(?:\.(\d{1,2}))?$/.exec(raw);
      if (!d) return null;
      intPart = d[1];
      fracPart = d[2] || '';
    }
    var cents = Number(intPart) * 100 + Number((fracPart + '00').slice(0, 2));
    return Number.isSafeInteger(cents) ? cents : null;
  }

  function validEmail(value) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value); }

  function validateForm() {
    var valor = document.getElementById('valor').value;
    var cents = reaisParaCentavos(valor);
    var nome = document.getElementById('nome').value.trim();
    var email = document.getElementById('email').value.trim();
    var documento = digitsOnly(document.getElementById('documento').value);
    var metodo = document.getElementById('metodo').value;

    if (cents == null || cents <= 0) { showMessage('Informe um valor em reais maior que zero.', true); return null; }
    if (!nome) { showMessage('Informe o nome.', true); return null; }
    if (!email || !validEmail(email)) { showMessage('E-mail inválido. Verifique o formato.', true); return null; }
    if (documento.length !== 11) { showMessage('Documento inválido. Informe CPF fictício com 11 dígitos.', true); return null; }
    if (metodo !== 'pix' && metodo !== 'card') { showMessage('Escolha Pix ou Cartão.', true); return null; }

    return {
      amount_cents: cents,
      currency: 'BRL',
      method: metodo,
      customer: { name: nome, email: email, document: documento, document_type: 'CPF' },
      description: document.getElementById('descricao').value.trim() || undefined
    };
  }

  async function api(method, path, body, headers) {
    var response;
    try {
      response = await fetch(path, {
        method: method,
        headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}),
        body: body === undefined ? undefined : JSON.stringify(body)
      });
    } catch (error) {
      var offline = new Error('API está fora do ar. Verifique se o servidor está rodando.');
      offline.code = 'NETWORK_ERROR';
      throw offline;
    }
    var data = null;
    try { data = await response.json(); } catch (_) { data = null; }
    if (!response.ok) {
      var err = new Error((data && data.error && data.error.message) || 'Erro na API.');
      err.status = response.status;
      err.code = data && data.error && data.error.code;
      err.details = data && data.error && data.error.details;
      throw err;
    }
    return data;
  }

  function renderResult(charge, replayed) {
    currentChargeId = charge.id;
    resultBox.hidden = false;
    setText('resultadoId', charge.id);
    setText('resultadoStatus', STATUS_PT[charge.status] || charge.status);
    setText('resultadoMetodo', charge.method === 'pix' ? 'Pix' : 'Cartão');
    setText('resultadoReplay', replayed ? 'Sim' : 'Não');
    document.getElementById('suporteLink').href = '/support.html?q=' + encodeURIComponent(charge.id);

    var pixBox = document.getElementById('pixBox');
    var pixCode = document.getElementById('pixCode');
    var cardResult = document.getElementById('cardResult');
    if (charge.method === 'pix' && charge.pix_code) {
      pixBox.hidden = false;
      pixCode.textContent = charge.pix_code;
    } else {
      pixBox.hidden = true;
      pixCode.textContent = '';
    }

    cardResult.hidden = charge.method !== 'card';
    if (charge.method === 'card') {
      var cardTexto = document.getElementById('cardTexto');
      if (charge.status === 'PAID') cardTexto.textContent = 'Cartão aprovado no provedor simulado.';
      else if (charge.status === 'DECLINED') cardTexto.textContent = 'Cartão recusado no provedor simulado.';
      else if (charge.status === 'FAILED') cardTexto.textContent = 'Falha informada pelo provedor simulado.';
      else if (charge.status === 'UNKNOWN') cardTexto.textContent = 'Resultado incerto; concilie com o provedor.';
      else cardTexto.textContent = 'Resultado do cartão: aguardando resposta.';
    }
  }

  async function sendRequest(request) {
    var response = await api('POST', '/charges', request.body, { 'Idempotency-Key': request.key });
    renderResult(response.charge, response.replayed);
    showMessage(response.replayed ? 'Resposta replay idempotente.' : 'Cobrança criada.');
    return response;
  }

  async function submitForm() {
    var body = validateForm();
    if (!body) return;
    var reusable = lastRequest && JSON.stringify(lastRequest.body) === JSON.stringify(body);
    var request;
    if (reusable) {
      request = lastRequest;
    } else {
      if (lastRequest) { key = newIdempotencyKey(); renderKey(); }
      request = { key: key, body: body };
    }
    try {
      await sendRequest(request);
      lastRequest = request;
      reenviarButton.disabled = false;
    } catch (error) {
      showMessage(error.message || 'Erro ao criar cobrança.', true);
    }
  }

  async function sendSame() {
    if (!lastRequest) return;
    try { await sendRequest(lastRequest); } catch (error) { showMessage(error.message || 'Erro ao reenviar.', true); }
  }

  function newCharge() {
    key = newIdempotencyKey();
    lastRequest = null;
    currentChargeId = null;
    resultBox.hidden = true;
    reenviarButton.disabled = true;
    renderKey();
    showMessage('Nova cobrança: nova chave gerada.');
  }

  async function updateStatus() {
    if (!currentChargeId) return;
    try {
      var response = await api('GET', '/charges/' + encodeURIComponent(currentChargeId));
      renderResult(response.charge, false);
      showMessage('Status atualizado.');
    } catch (error) {
      showMessage(error.message || 'Erro ao atualizar.', true);
    }
  }

  form.addEventListener('submit', function (event) { event.preventDefault(); submitForm(); });
  document.getElementById('reenviar').addEventListener('click', sendSame);
  document.getElementById('novaCobranca').addEventListener('click', newCharge);
  document.getElementById('copiarKey').addEventListener('click', function () { copyText(key); });
  document.getElementById('copiarPix').addEventListener('click', function () { copyText(document.getElementById('pixCode').textContent); });
  document.getElementById('atualizar').addEventListener('click', updateStatus);
  document.getElementById('documento').addEventListener('input', function () { this.value = maskCPF(this.value); });
  renderKey();

  // Funções locais disponíveis só para testes leves; sem injetar HTML inseguro.
  window.AmploCheckout = { escapeHtml: escapeHtml, reaisParaCentavos: reaisParaCentavos, maskCPF: maskCPF, renderKey: renderKey, copyText: copyText };
}());
