(function () {
  'use strict';

  var STATUS_PT = Object.freeze({
    PENDING: 'Pendente',
    PAID: 'Pago',
    DECLINED: 'Recusado',
    FAILED: 'Falhou',
    EXPIRED: 'Expirado',
    UNKNOWN: 'Desconhecido / em análise',
    PROCESSING: 'Em andamento',
    COMPLETED: 'Concluído',
    REFUSED: 'Recusado'
  });

  var key = newIdempotencyKey();
  var lastRequest = null;
  var loading = false;
  var reversalKeys = {};
  // Índice de estornos/chargebacks por cobrança. PAID continua PAID: o selo é só visual.
  var reversalState = { refunds: {}, chargebacks: {} };

  function setText(id, value) { document.getElementById(id).textContent = value == null || value === '' ? '—' : String(value); }
  function makeEl(tag, className, text) { var element = document.createElement(tag); if (className) element.className = className; if (text !== null && text !== undefined && text !== '') element.textContent = String(text); return element; }
  function clear(element) { if (element) element.replaceChildren(); }
  function escapeHtml(value) { return String(value == null ? '' : value).replace(/[&<>"']/g, function (char) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]; }); }
  function renderSafe(target, value) { var element = typeof target === 'string' ? document.getElementById(target) : target; if (element) element.textContent = value == null || value === '' ? '—' : String(value); }

  function formatCents(value) {
    var number = Number(value);
    if (!Number.isFinite(number)) return 'R$ 0,00';
    try { return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(number / 100); }
    catch (_) { return 'R$ ' + (number / 100).toFixed(2).replace('.', ','); }
  }

  function formatDate(value) {
    if (!value) return '—';
    var date = new Date(value);
    if (isNaN(date.getTime())) return String(value);
    try { return new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' }).format(date); }
    catch (_) { return String(value); }
  }

  function statusLabel(status) { return STATUS_PT[status] || status || 'Sem status'; }
  function methodLabel(method) { return method === 'pix' ? 'Pix' : method === 'card' ? 'Cartão' : (method || '—'); }

  function newIdempotencyKey() {
    var random = window.crypto && window.crypto.randomUUID ? window.crypto.randomUUID() : String(Math.random()).slice(2);
    return 'wdr-' + Date.now() + '-' + random.replace(/-/g, '').slice(0, 12);
  }

  function renderKey() {
    var output = key.length <= 8 ? key : key.slice(0, 4) + '…' + key.slice(-4);
    renderSafe('saqueKeyParcial', output);
  }

  async function copyText(text) {
    var value = String(text || '');
    if (!value) return false;
    try { if (navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(value); renderSafe('saqueMensagem', 'Copiado.'); return true; } } catch (_) {}
    var area = document.createElement('textarea');
    area.value = value; area.setAttribute('readonly', ''); area.style.position = 'fixed'; area.style.left = '-9999px';
    document.body.appendChild(area); area.focus(); area.select();
    var ok = false; try { ok = document.execCommand('copy'); } catch (_) { ok = false; }
    document.body.removeChild(area); renderSafe('saqueMensagem', ok ? 'Copiado.' : 'Não foi possível copiar.'); return ok;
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

  async function api(method, path, body) {
    var response;
    try { response = await fetch(path, { method: method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }); }
    catch (error) { var offline = new Error('API está fora do ar. Verifique se o servidor está rodando.'); offline.code = 'NETWORK_ERROR'; throw offline; }
    var data = null; try { data = await response.json(); } catch (_) { data = null; }
    if (!response.ok) { var err = new Error((data && data.error && data.error.message) || 'Erro na API.'); err.status = response.status; err.code = data && data.error && data.error.code; err.details = data && data.error && data.error.details; throw err; }
    return data;
  }

  function renderBalance(balance, errorMessage) {
    balance = balance || {};
    renderSafe('saldoDisponivel', formatCents(balance.available_cents || 0));
    renderSafe('saldoALiberar', formatCents(balance.pending_release_cents || 0));
    renderSafe('saldoTotal', formatCents(balance.total_cents || 0));
    renderSafe('balanceMessage', errorMessage ? '' : 'Saldo atualizado.');
    renderSafe('balanceError', errorMessage || '');

    // Chargeback perdido pode deixar o produtor devendo; o aviso evita confundir com saldo normal.
    var warning = document.getElementById('saldoAviso');
    if (warning) {
      var negative = balance.negative_balance === true
        || Number(balance.available_cents || 0) < 0
        || Number(balance.total_cents || 0) < 0;
      warning.hidden = !negative;
      warning.textContent = negative
        ? 'Saldo negativo: o produtor está devendo. Novos saques ficam bloqueados por INSUFFICIENT_FUNDS.'
        : '';
    }
  }

  function setSaqueMessage(text, isError) {
    var element = document.getElementById('saqueMensagem');
    if (!element) return;
    element.textContent = text || '';
    element.className = 'message' + (isError ? ' error' : '');
  }

  async function loadBalance() {
    renderSafe('balanceMessage', 'Carregando saldo…'); renderSafe('balanceError', '');
    try { renderBalance(await api('GET', '/balance')); }
    catch (error) { renderBalance(null, error.message || 'Erro ao carregar saldo.'); renderSafe('balanceMessage', 'Não foi possível carregar saldo.'); }
  }

  async function releasePending() {
    try { var result = await api('POST', '/balance/release-pending', {}); renderBalance(result.balance || result); renderSafe('balanceMessage', 'Liberação verificada.'); }
    catch (error) { renderSafe('balanceError', error.message || 'Erro ao liberar.'); }
  }

  function supportLink(id) { return '/support.html?q=' + encodeURIComponent(id || ''); }

  function reversalKey(action, id) {
    var slot = action + ':' + id;
    if (!reversalKeys[slot]) {
      var random = window.crypto && window.crypto.randomUUID ? window.crypto.randomUUID() : String(Math.random()).slice(2);
      reversalKeys[slot] = 'rev-' + Date.now() + '-' + random.replace(/-/g, '').slice(0, 12);
    }
    return reversalKeys[slot];
  }

  async function apiReversal(path, idempotencyKey, body = {}) {
    var response;
    try { response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey }, body: JSON.stringify(body) }); }
    catch (_) { throw new Error('API está fora do ar. Verifique se o servidor está rodando.'); }
    var data = null; try { data = await response.json(); } catch (_) { data = null; }
    if (!response.ok) { var err = new Error((data && data.error && data.error.message) || 'Erro na API.'); err.status = response.status; err.code = data && data.error && data.error.code; err.details = data && data.error && data.error.details; throw err; }
    return data;
  }

  async function refundCharge(id) {
    if (!id) return null;
    try { var result = await apiReversal('/charges/' + encodeURIComponent(id) + '/refund', reversalKey('refund', id), {}); await refresh(); renderSafe('salesMessage', result.replayed ? 'Estorno replay idempotente.' : 'Estorno solicitado; lançamentos reversos registrados.'); return result; }
    catch (error) { renderSafe('salesError', error.message || 'Erro ao estornar.'); return null; }
  }

  async function chargebackCharge(id) {
    if (!id) return null;
    try { var result = await apiReversal('/charges/' + encodeURIComponent(id) + '/chargeback', reversalKey('chargeback', id), {}); await refresh(); renderSafe('salesMessage', result.replayed ? 'Chargeback replay idempotente.' : 'Chargeback aberto; aguarde resultado.'); return result; }
    catch (error) { renderSafe('salesError', error.message || 'Erro ao abrir chargeback.'); return null; }
  }

  async function resolveChargeback(id, resultName) {
    if (!id || !resultName) return null;
    try {
      // Chave estável por chargeback + resultado: repetir o clique é replay, não um novo efeito.
      var result = await apiReversal('/chargebacks/' + encodeURIComponent(id) + '/resolve', reversalKey('resolve:' + resultName, id), { result: resultName });
      await refresh();
      renderSafe('salesMessage', result.replayed ? 'Resolução de chargeback replay idempotente.' : 'Chargeback resolvido como ' + resultName + '.');
      return result;
    } catch (error) { renderSafe('salesError', error.message || 'Erro ao resolver chargeback.'); return null; }
  }

  function indexReversals(refunds, chargebacks) {
    var byRefund = {};
    (refunds || []).forEach(function (refund) { if (refund && refund.charge_id) byRefund[refund.charge_id] = refund; });
    var byChargeback = {};
    (chargebacks || []).slice().sort(function (a, b) {
      return String((a && a.created_at) || '').localeCompare(String((b && b.created_at) || ''));
    }).forEach(function (chargeback) { if (chargeback && chargeback.charge_id) byChargeback[chargeback.charge_id] = chargeback; });
    return { refunds: byRefund, chargebacks: byChargeback };
  }

  async function loadReversals() {
    var results = await Promise.allSettled([api('GET', '/refunds'), api('GET', '/chargebacks')]);
    var refunds = results[0].status === 'fulfilled' ? ((results[0].value && results[0].value.refunds) || []) : [];
    var chargebacks = results[1].status === 'fulfilled' ? ((results[1].value && results[1].value.chargebacks) || []) : [];
    reversalState = indexReversals(refunds, chargebacks);
    return reversalState;
  }

  function reversalBadge(chargeId, reversals) {
    if (reversals.refunds[chargeId]) return { text: 'Estornada', kind: 'refund', refund: reversals.refunds[chargeId] };
    var chargeback = reversals.chargebacks[chargeId];
    if (!chargeback) return null;
    if (chargeback.status === 'OPEN') return { text: 'Chargeback aberto', kind: 'open', chargeback: chargeback };
    if (chargeback.status === 'WON') return { text: 'Chargeback ganho', kind: 'won', chargeback: chargeback };
    if (chargeback.status === 'LOST') return { text: 'Chargeback perdido', kind: 'lost', chargeback: chargeback };
    return { text: 'Chargeback ' + (chargeback.status || 'sem status'), kind: 'other', chargeback: chargeback };
  }

  function renderSales(charges, options = {}) {
    var tbody = document.getElementById('salesBody'); if (!tbody) return [];
    var reversals = options.reversals || reversalState;
    if (options.refunds || options.chargebacks) reversals = indexReversals(options.refunds, options.chargebacks);
    clear(tbody);
    if (options.loading) { var loadingRow = makeEl('tr'); var loadingCell = makeEl('td', 'muted', 'Carregando…'); loadingCell.colSpan = 6; loadingRow.appendChild(loadingCell); tbody.appendChild(loadingRow); return []; }
    if (options.error) { var errRow = makeEl('tr'); var errCell = makeEl('td', 'message error', options.error); errCell.colSpan = 6; errRow.appendChild(errCell); tbody.appendChild(errRow); return []; }
    if (!charges || !charges.length) { var emptyRow = makeEl('tr'); var emptyCell = makeEl('td', 'muted', 'Nenhuma venda.'); emptyCell.colSpan = 6; emptyRow.appendChild(emptyCell); tbody.appendChild(emptyRow); return []; }

    charges.forEach(function (charge) {
      var row = makeEl('tr');
      var idCell = makeEl('td'); idCell.appendChild(makeEl('code', null, charge.id)); row.appendChild(idCell);
      row.appendChild(makeEl('td', null, formatDate(charge.created_at)));
      row.appendChild(makeEl('td', null, methodLabel(charge.method)));
      row.appendChild(makeEl('td', null, formatCents(charge.amount_cents)));
      var statusCell = makeEl('td'); statusCell.appendChild(makeEl('span', 'badge', statusLabel(charge.status))); row.appendChild(statusCell);
      var badge = reversalBadge(charge.id, reversals);
      if (badge) statusCell.appendChild(makeEl('span', 'badge badge-reversal', badge.text));
      var actions = makeEl('td');
      var support = makeEl('a', null, 'Suporte'); support.href = supportLink(charge.id); actions.appendChild(support);
      if (charge.status === 'PAID' && !badge) {
        var refundButton = makeEl('button', null, 'Estornar'); refundButton.type = 'button'; refundButton.setAttribute('data-refund-charge', charge.id || '');
        refundButton.addEventListener('click', function () { refundCharge(charge.id); }); actions.appendChild(refundButton);
        var chargebackButton = makeEl('button', null, 'Chargeback'); chargebackButton.type = 'button'; chargebackButton.setAttribute('data-chargeback-charge', charge.id || '');
        chargebackButton.addEventListener('click', function () { chargebackCharge(charge.id); }); actions.appendChild(chargebackButton);
      } else if (charge.status === 'PAID' && badge.kind === 'open') {
        var wonButton = makeEl('button', null, 'Ganhar (WON)'); wonButton.type = 'button'; wonButton.setAttribute('data-resolve-chargeback', badge.chargeback.id || '');
        wonButton.addEventListener('click', function () { resolveChargeback(badge.chargeback.id, 'WON'); }); actions.appendChild(wonButton);
        var lostButton = makeEl('button', null, 'Perder (LOST)'); lostButton.type = 'button'; lostButton.setAttribute('data-resolve-chargeback', badge.chargeback.id || '');
        lostButton.addEventListener('click', function () { resolveChargeback(badge.chargeback.id, 'LOST'); }); actions.appendChild(lostButton);
      }
      row.appendChild(actions); tbody.appendChild(row);
    });
    return charges;
  }

  async function loadSales() {
    renderSafe('salesMessage', 'Carregando vendas…'); renderSafe('salesError', '');
    try { await loadReversals(); var response = await api('GET', '/charges'); renderSales(response.charges || []); renderSafe('salesMessage', 'Vendas atualizadas.'); }
    catch (error) { renderSales([], { error: error.message || 'Erro ao carregar vendas.' }); renderSafe('salesError', error.message || 'Erro ao carregar vendas.'); renderSafe('salesMessage', 'Não foi possível carregar vendas.'); }
  }

  function renderWithdrawals(withdrawals, options = {}) {
    var tbody = document.getElementById('withdrawalsBody'); if (!tbody) return [];
    clear(tbody);
    if (options.loading) { var loadingRow = makeEl('tr'); var loadingCell = makeEl('td', 'muted', 'Carregando…'); loadingCell.colSpan = 5; loadingRow.appendChild(loadingCell); tbody.appendChild(loadingRow); return []; }
    if (options.error) { var errRow = makeEl('tr'); var errCell = makeEl('td', 'message error', options.error); errCell.colSpan = 5; errRow.appendChild(errCell); tbody.appendChild(errRow); return []; }
    if (!withdrawals || !withdrawals.length) { var emptyRow = makeEl('tr'); var emptyCell = makeEl('td', 'muted', 'Nenhum saque.'); emptyCell.colSpan = 5; emptyRow.appendChild(emptyCell); tbody.appendChild(emptyRow); return []; }

    withdrawals.forEach(function (withdrawal) {
      var row = makeEl('tr');
      var idCell = makeEl('td'); idCell.appendChild(makeEl('code', null, withdrawal.id)); row.appendChild(idCell);
      row.appendChild(makeEl('td', null, formatDate(withdrawal.created_at)));
      row.appendChild(makeEl('td', null, formatCents(withdrawal.amount_cents)));
      var statusCell = makeEl('td', null, statusLabel(withdrawal.status)); row.appendChild(statusCell);
      var actions = makeEl('td');
      var support = makeEl('a', null, 'Suporte'); support.href = supportLink(withdrawal.id); actions.appendChild(support);
      var reconcileButton = makeEl('button', null, 'Consultar provedor'); reconcileButton.type = 'button'; reconcileButton.setAttribute('data-reconcile-withdrawal', withdrawal.id || '');
      reconcileButton.addEventListener('click', function () { reconcileWithdrawal(withdrawal.id); }); actions.appendChild(reconcileButton);
      row.appendChild(actions); tbody.appendChild(row);
    });
    return withdrawals;
  }

  async function loadWithdrawals() {
    renderSafe('withdrawalsMessage', 'Carregando saques…'); renderSafe('withdrawalsError', '');
    try { var response = await api('GET', '/withdrawals'); renderWithdrawals(response.withdrawals || []); renderSafe('withdrawalsMessage', 'Saques atualizados.'); }
    catch (error) { renderWithdrawals([], { error: error.message || 'Erro ao carregar saques.' }); renderSafe('withdrawalsError', error.message || 'Erro ao carregar saques.'); renderSafe('withdrawalsMessage', 'Não foi possível carregar saques.'); }
  }

  async function reconcileWithdrawal(id) {
    if (!id) return null;
    try {
      var result = await api('POST', '/withdrawals/' + encodeURIComponent(id) + '/reconcile', {});
      var message = result.reconciled ? 'Provedor consultado; status atualizado.' : 'Provedor consultado; sem resultado conclusivo.';
      // O refresh de saques grava "Saques atualizados."; reaplica a mensagem da ação depois dele.
      await refresh();
      renderSafe('withdrawalsMessage', message);
      return result;
    } catch (error) { renderSafe('withdrawalsError', error.message || 'Erro ao consultar provedor.'); return null; }
  }

  function renderProviderResponse(response, error) {
    var box = document.getElementById('saqueResposta');
    if (!box) return;
    if (error) { setSaqueMessage(error.message || 'Erro no saque.', true); box.hidden = false; renderSafe('saqueRespostaId', '—'); renderSafe('saqueRespostaStatus', 'Erro'); renderSafe('saqueRespostaProvider', error.message || 'Erro no provedor.'); renderSafe('saqueRespostaReplay', 'Não'); return; }
    if (!response) { box.hidden = true; return; }
    var withdrawal = response.withdrawal || {};
    box.hidden = false;
    renderSafe('saqueRespostaId', withdrawal.id);
    renderSafe('saqueRespostaStatus', statusLabel(withdrawal.status));
    renderSafe('saqueRespostaProvider', response.provider_response || response.provider_status_seen || withdrawal.provider_status || withdrawal.status || 'Sem resposta');
    renderSafe('saqueRespostaReplay', response.replayed ? 'Sim' : 'Não');
    setSaqueMessage(response.replayed ? 'Resposta replay idempotente.' : 'Saque enviado; resposta recebida.', false);
  }

  // `api` base acima não recebe headers; saque usa `apiWithdrawal` com `Idempotency-Key`.
  async function apiWithdrawal(body, idempotencyKey) {
    var response;
    try { response = await fetch('/withdrawals', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey }, body: JSON.stringify(body) }); }
    catch (error) { throw new Error('API está fora do ar. Verifique se o servidor está rodando.'); }
    var data = null; try { data = await response.json(); } catch (_) { data = null; }
    if (!response.ok) { var err = new Error((data && data.error && data.error.message) || 'Erro na API.'); err.status = response.status; err.code = data && data.error && data.error.code; err.details = data && data.error && data.error.details; throw err; }
    return data;
  }

  async function sendWithdrawalRequest(request) {
    var result = await apiWithdrawal(request.body, request.key);
    renderProviderResponse(result);
    return result;
  }

  function validateWithdrawal() {
    var cents = reaisParaCentavos(document.getElementById('saqueValor').value);
    if (cents == null || cents <= 0) { setSaqueMessage('Informe um valor em reais maior que zero.', true); return null; }
    return { amount_cents: cents, currency: 'BRL', provider_action: document.getElementById('saqueProviderAction').value || 'usar_modo_ativo' };
  }

  async function submitWithdrawal() {
    var body = validateWithdrawal(); if (!body) return null;
    var reusable = lastRequest && JSON.stringify(lastRequest.body) === JSON.stringify(body);
    var request;
    if (reusable) request = lastRequest;
    else { if (lastRequest) { key = newIdempotencyKey(); renderKey(); } request = { key: key, body: body }; }
    try { var result = await sendWithdrawalRequest(request); lastRequest = request; document.getElementById('reenviarSaque').disabled = false; await refresh(); return result; }
    catch (error) { renderProviderResponse(null, error); return null; }
  }

  async function sendSame() { if (!lastRequest) return null; try { return await sendWithdrawalRequest(lastRequest); } catch (error) { renderProviderResponse(null, error); return null; } }
  function newWithdrawal() { key = newIdempotencyKey(); lastRequest = null; document.getElementById('reenviarSaque').disabled = true; document.getElementById('saqueResposta').hidden = true; renderKey(); renderSafe('saqueMensagem', 'Novo saque: nova chave gerada.'); }

  async function refresh() { await Promise.allSettled([loadBalance(), loadSales(), loadWithdrawals()]); }
  function render(charges) { renderSales(charges); renderWithdrawals(); renderBalance(); renderKey(); }

  document.getElementById('refreshBalance').addEventListener('click', loadBalance);
  document.getElementById('releasePending').addEventListener('click', async function () { await releasePending(); await loadBalance(); });
  document.getElementById('refreshSales').addEventListener('click', loadSales);
  document.getElementById('refreshWithdrawals').addEventListener('click', loadWithdrawals);
  document.getElementById('withdrawalForm').addEventListener('submit', function (event) { event.preventDefault(); submitWithdrawal(); });
  document.getElementById('reenviarSaque').addEventListener('click', sendSame);
  document.getElementById('novoSaque').addEventListener('click', newWithdrawal);
  document.getElementById('copiarSaqueKey').addEventListener('click', function () { copyText(key); });
  renderKey(); refresh();

  window.AmploProducer = { render, renderSafe, renderSales, renderWithdrawals, renderBalance, renderProviderResponse, copyText, reaisParaCentavos, formatCents, statusLabel, newIdempotencyKey, submitWithdrawal, replayWithdrawal: sendSame, sendWithdrawal: sendWithdrawalRequest, reconcileWithdrawal, refundCharge, chargebackCharge, resolveChargeback, STATUS_PT };
}());
