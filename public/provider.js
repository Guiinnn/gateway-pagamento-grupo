(function () {
  'use strict';

  // Provedor falso — Etapa 10. Renderização segura com textContent; sem injetar marcação.
  // O receptor do produtor pode ser apontado por ?receiver=http://host:porta ou por window.__PRODUCER_PORT__.
  function resolveReceiverUrl() {
    var fallback = 'http://localhost:4000';
    try {
      if (typeof window !== 'undefined') {
        var params = new URLSearchParams(window.location.search || '');
        var fromQuery = params.get('receiver');
        if (fromQuery) return fromQuery.replace(/\/+$/, '');
        if (window.__PRODUCER_PORT__) return 'http://localhost:' + String(window.__PRODUCER_PORT__).replace(/[^0-9]/g, '');
      }
    } catch (_) {}
    return fallback;
  }

  var RECEIVER_URL = resolveReceiverUrl();
  var CASO_A_ACTION = 'pay_pix_silent';
  var PROVIDER_PAID_GATEWAY_NOT_PAID = 'PROVIDER_PAID_GATEWAY_NOT_PAID';
  var PROVIDER_CONFIRMED_GATEWAY_NOT_NOTIFIED = 'PROVIDER_CONFIRMED_GATEWAY_NOT_NOTIFIED';

  var STATUS_PT = {
    PENDING: 'Pendente',
    PAID: 'Pago',
    DECLINED: 'Recusado',
    FAILED: 'Falhou',
    EXPIRED: 'Expirado',
    UNKNOWN: 'Desconhecido / em análise'
  };

  var OUTCOME_PT = {
    CONFIRMED: 'Pagamento confirmado.',
    CONFIRMED_LATE: 'Resposta atrasada; pagamento confirmado.',
    DECLINED: 'Pagamento recusado.',
    PROVIDER_CONFIRMED_GATEWAY_NOT_NOTIFIED: 'Provedor pago; sistema ainda não foi avisado.',
    PROVIDER_PAID_GATEWAY_NOT_PAID: 'Provedor pago; sistema ainda pendente. Clique em Conciliar.',
    TIMEOUT: 'Sem resposta clara; verifique depois.',
    ERROR_500: 'Erro no provedor; verifique depois.',
    NOOP: 'Sem alteração.',
    IGNORED_FINAL_STATE: 'Cobrança já está em estado final; ação ignorada.',
    RECONCILED: 'Conciliado.',
    NOT_RESOLVED: 'Sem resultado conclusivo.'
  };

  var ACTIVE_MODES = Object.freeze([
    { value: 'pay_pix', label: 'pagar Pix', modeLabel: 'Pagar Pix', charge: 'Pix confirma pagamento.', withdrawal: 'ok.' },
    { value: 'approve_card', label: 'aprovar cartão', modeLabel: 'Aprovar cartão', charge: 'Cartão é aprovado.', withdrawal: 'ok.' },
    { value: 'decline_card', label: 'recusar cartão', modeLabel: 'Recusar cartão', charge: 'Cartão é recusado.', withdrawal: 'recusa.' },
    { value: 'delay', label: 'atrasar', modeLabel: 'Atrasar', charge: 'Resposta atrasa, mas confirma.', withdrawal: 'ok.' },
    { value: 'timeout', label: 'timeout', modeLabel: 'Timeout', charge: 'Sem resposta clara; verificar depois.', withdrawal: 'UNKNOWN; verificar.' },
    { value: 'error500', label: 'erro 500', modeLabel: 'Erro 500', charge: 'Erro no provedor; verificar depois.', withdrawal: 'UNKNOWN; verificar.' }
  ]);

  var WITHDRAWAL_MODE_MAP = Object.freeze([
    'Modo ativo persistido: pay_pix, approve_card, decline_card, delay, timeout, error500.',
    'ok',
    'recusa',
    'timeout',
    'erro500',
    'delay→ok',
    'pay_pix/approve_card→ok',
    'decline_card→recusa',
    'timeout',
    'error500→UNKNOWN/query',
    'pay_pix_silent n/a',
    'pay_pix_silent: n/a para saque.',
    'Saque documentado apenas; nenhum endpoint de saque é chamado.'
  ]);

  var ACTION_LABELS = Object.freeze({
    pay_pix: 'Pagar Pix',
    pay_pix_silent: 'Pix pago sem avisar o gateway',
    approve_card: 'Aprovar cartão',
    decline_card: 'Recusar cartão',
    delay: 'Atrasar',
    timeout: 'Timeout',
    error500: 'Erro 500'
  });

  var BOTH_ACTIONS = Object.freeze(['delay', 'timeout', 'error500']);
  var PIX_ACTIONS = Object.freeze(['pay_pix', 'pay_pix_silent']);
  var CARD_ACTIONS = Object.freeze(['approve_card', 'decline_card']);
  var ALL_ACTIONS = Object.freeze(PIX_ACTIONS.concat(CARD_ACTIONS, BOTH_ACTIONS));
  var RECEIVER_MODES = Object.freeze(['ok', '500', '301', 'lento']);
  var ERROR_HELP = Object.freeze({
    VALIDATION_ERROR: 'Verifique os campos enviados.',
    ACTION_METHOD_MISMATCH: 'A ação não é compatível com Pix/Cartão desta cobrança.',
    CHARGE_NOT_FOUND: 'Cobrança não encontrada.'
  });

  var state = {
    activeMode: 'pay_pix',
    pending: [],
    providerResponse: null,
    providerError: null,
    providerMessage: '',
    modeMessage: '',
    modeError: '',
    pendingMessage: '',
    pendingError: null,
    receiver: { online: false, mode: 'ok', receiver_mode: 'ok', redirect_target: '', slow_delay_ms: 2500 },
    receiverLogs: [],
    receiverError: '',
    receptorMessage: '',
    receiverQuery: '',
    loading: false,
    disabled: false,
    error: '',
    message: ''
  };

  function renderSafe(target, value) {
    var text = value === null || value === undefined ? '—' : String(value);
    var element;
    if (typeof target === 'string') {
      if (typeof document === 'undefined') return text;
      element = document.getElementById(target);
    } else {
      element = target;
    }
    if (!element) return '';
    element.textContent = text;
    return text;
  }

  function makeEl(tag, className, text) {
    var element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== null && text !== undefined && text !== '') element.textContent = String(text);
    return element;
  }

  function clear(element) { if (element) element.replaceChildren(); }

  function appendDtDd(list, term, value) {
    var dt = makeEl('dt', null, term);
    var dd = makeEl('dd', null, value === null || value === undefined || value === '' ? '—' : String(value));
    list.appendChild(dt);
    list.appendChild(dd);
    return dd;
  }

  function formatCents(value) {
    var number = Number(value);
    if (!Number.isFinite(number)) return '—';
    var reais = number / 100;
    try {
      return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(reais);
    } catch (_) {
      return 'R$ ' + reais.toFixed(2).replace('.', ',');
    }
  }

  function formatBool(value) {
    return value === true || value === 1 || value === '1' || value === 'true' ? 'true' : 'false';
  }

  function formatResponseReturned(value) {
    if (value === null || value === undefined || value === '') return '—';
    if (typeof value === 'string') {
      try { return JSON.stringify(JSON.parse(value), null, 2); } catch (_) { return value; }
    }
    try { return JSON.stringify(value, null, 2); } catch (_) { return String(value); }
  }

  function normalizeError(error) {
    var normalized = error instanceof Error ? error : new Error(String(error || 'Erro.'));
    if (!normalized.message) normalized.message = 'Erro.';
    return normalized;
  }

  function errorMessage(error, fallback) {
    var err = normalizeError(error);
    var status = err.status ? 'HTTP ' + err.status + ' ' : '';
    var code = err.code ? '[' + err.code + '] ' : '';
    return status + code + (err.message || fallback || 'Erro na API.');
  }

  async function api(method, path, body, headers, baseUrl) {
    var response;
    try {
      response = await fetch((baseUrl || '') + path, {
        method: method,
        headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}),
        body: body === undefined ? undefined : JSON.stringify(body)
      });
    } catch (networkError) {
      var offline = new Error('API está fora do ar. Verifique se o servidor está rodando.');
      offline.code = 'NETWORK_ERROR';
      offline.cause = networkError;
      throw offline;
    }

    var data = null;
    try { data = await response.json(); } catch (_) { data = null; }

    if (!response.ok) {
      var apiError = data && data.error ? data.error : {};
      var err = new Error(apiError.message || ('Erro na API. HTTP ' + response.status));
      err.status = response.status;
      err.code = apiError.code || 'HTTP_ERROR';
      err.details = apiError.details || null;
      throw err;
    }

    return data;
  }

  function renderActiveMode(mode) {
    var value = mode || state.activeMode || 'pay_pix';
    var known = ACTIVE_MODES.find(function (item) { return item.value === value; });
    state.activeMode = known ? known.value : value;

    var select = document.getElementById('modeSelect');
    if (select) select.value = known ? known.value : 'pay_pix';
    renderSafe('activeMode', state.activeMode);
    renderSafe('activeModeLabel', known ? known.label : state.activeMode);
    renderSafe('modeMessage', state.modeError || state.modeMessage || '');
    return state.activeMode;
  }

  function renderModeMap() {
    var container = document.getElementById('modeMap');
    if (!container) return ACTIVE_MODES;

    var list = makeEl('ul');
    ACTIVE_MODES.forEach(function (mode) {
      list.appendChild(makeEl('li', null, (mode.label || mode.value) + ': ' + (mode.charge || '')));
    });
    container.replaceChildren(list);
    return ACTIVE_MODES;
  }

  function actionsForMethod(method) {
    if (method === 'pix') return PIX_ACTIONS.concat(BOTH_ACTIONS);
    if (method === 'card') return CARD_ACTIONS.concat(BOTH_ACTIONS);
    return [];
  }

  function isValidActionForMethod(method, action) {
    return actionsForMethod(method).indexOf(action) !== -1;
  }

  function isKnownAction(action) { return ALL_ACTIONS.indexOf(action) !== -1; }

  function findCharge(chargeId) {
    return (state.pending || []).find(function (charge) { return charge.id === chargeId; }) || null;
  }

  function pendingCharges(charges) {
    return (charges || []).filter(function (charge) {
      return charge && (charge.status === 'PENDING' || charge.status === 'UNKNOWN');
    });
  }

  function renderPendingCharges(charges) {
    var container = document.getElementById('pendingCharges');
    if (!container) return;

    var list = pendingCharges(charges || state.pending || []);
    if (state.loading) {
      renderSafe('pendingMessage', 'Carregando cobranças pendentes…');
      container.replaceChildren(makeEl('p', 'muted', 'Carregando…'));
      return;
    }

    if (state.pendingError) {
      renderSafe('pendingMessage', 'Erro ao carregar cobranças.');
      var errorBox = makeEl('p', 'message error', state.pendingError);
      container.replaceChildren(errorBox);
      return;
    }

    if (!list.length) {
      renderSafe('pendingMessage', 'Nenhuma cobrança pendente.');
      container.replaceChildren(makeEl('p', 'muted', 'Nenhuma cobrança pendente.'));
      applyActionAvailability();
      return;
    }

    var unknownCount = list.filter(function (charge) { return charge.status === 'UNKNOWN'; }).length;
    renderSafe('pendingMessage', list.length + ' cobrança(s) pendente(s)' + (unknownCount ? ' · ' + unknownCount + ' desconhecida(s)' : '') + '.');
    var fragment = document.createDocumentFragment();

    list.forEach(function (charge) {
      var article = makeEl('article', 'result');
      article.appendChild(makeEl('h3', null, 'Cobrança ' + (charge.id || '—')));

      var details = makeEl('dl');
      appendDtDd(details, 'ID', charge.id);
      appendDtDd(details, 'Método', charge.method === 'pix' ? 'Pix' : charge.method === 'card' ? 'Cartão' : charge.method);
      appendDtDd(details, 'Valor', formatCents(charge.amount_cents));
      appendDtDd(details, 'Status', STATUS_PT[charge.status] || charge.status);
      appendDtDd(details, 'Descrição', charge.description);
      article.appendChild(details);

      var providerPaidGatewayPending = charge.status === 'PENDING' && charge.provider_status === 'CONFIRMED';
      var isUnknown = charge.status === 'UNKNOWN';
      if (providerPaidGatewayPending) {
        article.appendChild(makeEl('p', 'message error', 'Provedor pago; sistema pendente. Clique em Conciliar.'));
      }
      if (isUnknown) {
        article.appendChild(makeEl('p', 'message error', 'Cobrança UNKNOWN: o provedor não deu resposta clara. Use uma ação compatível ou Conciliar.'));
      }

      var actions = makeEl('div', 'actions');
      actionsForMethod(charge.method).forEach(function (action) {
        var button = makeEl('button', null, ACTION_LABELS[action] || action);
        button.type = 'button';
        button.setAttribute('data-action', action);
        button.setAttribute('data-method', charge.method || '');
        button.setAttribute('data-charge-id', charge.id || '');
        button.disabled = state.disabled || !isValidActionForMethod(charge.method, action);
        button.addEventListener('click', function () { simulate(charge.id, action); });
        actions.appendChild(button);
      });

      if (providerPaidGatewayPending || isUnknown) {
        var reconcileButton = makeEl('button', null, 'Conciliar');
        reconcileButton.type = 'button';
        reconcileButton.disabled = state.disabled;
        reconcileButton.setAttribute('data-reconcile-id', charge.id || '');
        reconcileButton.addEventListener('click', function () { reconcileCharge(charge.id); });
        actions.appendChild(reconcileButton);
      }

      article.appendChild(actions);
      fragment.appendChild(article);
    });

    container.replaceChildren(fragment);
    applyActionAvailability();
  }

  function renderProviderResponse(result, error) {
    var container = document.getElementById('providerResponse');
    if (!container) return;

    if (error) {
      var err = normalizeError(error);
      var status = err.status || '—';
      var code = err.code || 'ERROR';
      var message = err.message || 'Erro no provedor.';
      var statusText = err.status === 422 ? '422' : String(status);
      var help = ERROR_HELP[code] || 'Verifique se escolheu a ação certa para Pix ou Cartão.';
      renderSafe('providerError', message + ' ' + help);
      renderSafe('providerMessage', 'Não foi possível simular. Nada foi enviado quando a combinação é inválida.');
      container.replaceChildren(
        makeEl('p', 'message error', message),
        makeEl('p', 'muted', help)
      );
      applyActionAvailability();
      return;
    }

    renderSafe('providerError', '');

    if (!result) {
      renderSafe('providerMessage', '');
      container.replaceChildren(makeEl('p', 'muted', 'Nenhuma resposta ainda.'));
      return;
    }

    var outcome = result.outcome || result.result || (result.resolved ? 'RECONCILED' : result.resolved === false ? 'NOT_RESOLVED' : 'NOOP');
    var charge = result.charge || null;
    var providerRef = result.provider_ref || (charge && charge.provider_ref) || null;
    var chargeId = (charge && charge.id) || result.charge_id || result.chargeId || null;
    var providerPaidGatewayPending = outcome === PROVIDER_CONFIRMED_GATEWAY_NOT_NOTIFIED ||
      outcome === PROVIDER_PAID_GATEWAY_NOT_PAID ||
      Boolean(charge && charge.status === 'PENDING' && charge.provider_status === 'CONFIRMED');

    renderSafe('providerMessage', result.message || OUTCOME_PT[outcome] || outcome);
    renderSafe('providerError', result.error || '');

    var fragment = document.createDocumentFragment();
    var summary = makeEl('dl');
    appendDtDd(summary, 'Resultado', OUTCOME_PT[outcome] || outcome);
    appendDtDd(summary, 'Situação', result.provider ? result.provider.status : (charge && charge.provider_status));
    appendDtDd(summary, 'ID da cobrança', chargeId);
    appendDtDd(summary, 'Referência', providerRef);
    appendDtDd(summary, 'O que fazer', result.message || result.error || OUTCOME_PT[outcome] || outcome);
    fragment.appendChild(summary);

    if (providerPaidGatewayPending) {
      var divergence = makeEl('p', 'message error', 'Provedor pago; sistema pendente. Clique em Conciliar.');
      fragment.appendChild(divergence);
      if (chargeId) {
        var reconcileButton = makeEl('button', null, 'Conciliar');
        reconcileButton.type = 'button';
        reconcileButton.disabled = state.disabled;
        reconcileButton.setAttribute('data-reconcile-id', chargeId);
        reconcileButton.addEventListener('click', function () { reconcileCharge(chargeId); });
        var actionBox = makeEl('div', 'actions');
        actionBox.appendChild(reconcileButton);
        fragment.appendChild(actionBox);
      }
    }

    if (charge) {
      var chargeBox = makeEl('details', 'result');
      chargeBox.appendChild(makeEl('summary', null, 'Detalhes da cobrança'));
      var chargeDetails = makeEl('dl');
      appendDtDd(chargeDetails, 'id', charge.id);
      appendDtDd(chargeDetails, 'idempotency_key', charge.idempotency_key);
      appendDtDd(chargeDetails, 'amount_cents', charge.amount_cents);
      appendDtDd(chargeDetails, 'valor', formatCents(charge.amount_cents));
      appendDtDd(chargeDetails, 'currency', charge.currency);
      appendDtDd(chargeDetails, 'method', charge.method);
      appendDtDd(chargeDetails, 'status', STATUS_PT[charge.status] || charge.status);
      appendDtDd(chargeDetails, 'status_raw', charge.status);
      appendDtDd(chargeDetails, 'customer.name', charge.customer ? charge.customer.name : null);
      appendDtDd(chargeDetails, 'customer.email', charge.customer ? charge.customer.email : null);
      appendDtDd(chargeDetails, 'description', charge.description);
      appendDtDd(chargeDetails, 'pix_code', charge.pix_code);
      appendDtDd(chargeDetails, 'provider_ref', charge.provider_ref);
      appendDtDd(chargeDetails, 'provider_status', charge.provider_status);
      appendDtDd(chargeDetails, 'error_message', charge.error_message);
      appendDtDd(chargeDetails, 'created_at', charge.created_at);
      appendDtDd(chargeDetails, 'updated_at', charge.updated_at);
      chargeBox.appendChild(chargeDetails);
      fragment.appendChild(chargeBox);
    }

    var rawDetails = makeEl('details', 'result');
    rawDetails.appendChild(makeEl('summary', null, 'Detalhes técnicos'));
    var raw = makeEl('pre', 'result-pre');
    raw.textContent = formatResponseReturned(result);
    rawDetails.appendChild(raw);
    fragment.appendChild(rawDetails);
    container.replaceChildren(fragment);
    applyActionAvailability();
  }

  function updatePendingCharge(charge) {
    if (!charge || !charge.id) return;
    var next = (state.pending || []).filter(function (item) { return item.id !== charge.id; });
    // UNKNOWN também permanece visível: o painel precisa permitir ação/Conciliação depois do timeout.
    if (charge.status === 'PENDING' || charge.status === 'UNKNOWN') next.unshift(charge);
    state.pending = next;
  }

  async function simulate(chargeId, action) {
    var id = String(chargeId || '');
    var requestedAction = action === undefined || action === null || action === '' ? null : String(action);
    var charge = findCharge(id);
    var method = charge ? charge.method : '';

    if (!id) {
      renderProviderResponse(null, { status: 422, code: 'VALIDATION_ERROR', message: 'chargeId é obrigatório.' });
      return null;
    }

    if (requestedAction !== null && !isKnownAction(requestedAction)) {
      renderProviderResponse(null, { status: 422, code: 'VALIDATION_ERROR', message: 'Ação do provedor inválida.' });
      return null;
    }

    // Combinação inválida não é enviada; UI só habilita ações compatíveis.
    if (requestedAction !== null && !isValidActionForMethod(method, requestedAction)) {
      renderProviderResponse(null, {
        status: 422,
        code: 'ACTION_METHOD_MISMATCH',
        message: 'A ação ' + requestedAction + ' não é compatível com o método ' + (method || 'indefinido') + '; nada foi enviado.'
      });
      return null;
    }

    try {
      var body = { chargeId: id };
      if (requestedAction !== null) body.action = requestedAction;
      var result = await api('POST', '/provider/simulate', body);
      state.providerResponse = result;
      state.providerError = null;
      if (result && result.charge) updatePendingCharge(result.charge);
      render();
      return result;
    } catch (error) {
      var normalized = normalizeError(error);
      state.providerResponse = null;
      state.providerError = normalized;
      renderProviderResponse(null, normalized);
      renderSafe('pageMessage', errorMessage(normalized, 'Erro ao simular provedor.'));
      return null;
    }
  }

  async function reconcileCharge(chargeId) {
    var id = String(chargeId || '');
    if (!id) return null;
    try {
      var result = await api('POST', '/charges/' + encodeURIComponent(id) + '/reconcile', {});
      if (result && result.charge) updatePendingCharge(result.charge);
      else state.pending = (state.pending || []).filter(function (item) { return item.id !== id; });
      state.providerResponse = Object.assign({}, result, {
        outcome: result.resolved ? 'RECONCILED' : 'NOT_RESOLVED',
        provider_ref: result.charge ? result.charge.provider_ref : null
      });
      state.providerError = null;
      render();
      return result;
    } catch (error) {
      var normalized = normalizeError(error);
      state.providerError = normalized;
      renderProviderResponse(null, normalized);
      return null;
    }
  }

  async function changeActiveMode(mode) {
    var requested = String(mode || '');
    if (!ACTIVE_MODES.find(function (item) { return item.value === requested; })) {
      state.modeError = 'Modo ativo inválido. Escolha um dos modos reais.';
      renderActiveMode(state.activeMode);
      return null;
    }

    try {
      var result = await api('POST', '/provider/mode', { mode: requested });
      state.activeMode = result.active_mode || result.mode || requested;
      state.modeMessage = 'Modo ativo persistido: ' + state.activeMode;
      state.modeError = '';
      render();
      return result;
    } catch (error) {
      var normalized = normalizeError(error);
      state.modeError = errorMessage(normalized, 'Erro ao mudar modo ativo.');
      renderActiveMode(state.activeMode);
      return null;
    }
  }

  async function setActiveMode(mode) { return changeActiveMode(mode); }

  function renderReceiver(receiverState) {
    var data = receiverState || state.receiver || {};
    var online = Boolean(data.online);
    var mode = data.mode || data.receiver_mode || 'ok';
    if (RECEIVER_MODES.indexOf(mode) === -1) mode = 'ok';

    var onlineCheckbox = document.getElementById('receptorOnline');
    if (onlineCheckbox) onlineCheckbox.checked = online;
    var modeSelect = document.getElementById('receptorMode');
    if (modeSelect) modeSelect.value = mode;

    renderSafe('receptorOnlineStatus', online ? 'online' : 'desligado');
    renderSafe('receptorOnlineValue', online ? 'online' : 'desligado');
    renderSafe('receptorModeValue', mode);
    renderSafe('receptorReceiverModeValue', data.receiver_mode || mode);
    renderSafe('receptorLocation', findReceiverLocation(data));
    renderSafe('receptorRedirectTarget', data.redirect_target);
    renderSafe('receptorSlowDelayMs', data.slow_delay_ms);

    var locationBox = document.getElementById('receptorLocation');
    if (locationBox) locationBox.setAttribute('data-location', findReceiverLocation(data));
    return data;
  }

  function renderReceiverLog(logs, query) {
    var container = document.getElementById('receptorLog');
    if (!container) return [];

    var search = query === undefined || query === null ? currentReceiverQuery() : String(query);
    var list = filterReceiverLogs(logs || state.receiverLogs || [], search);

    if (!(logs || state.receiverLogs || []).length) {
      renderSafe('receptorLogMessage', 'Nenhum registro no receptor.');
      container.replaceChildren(makeEl('p', 'muted', 'Nenhum registro no receptor.'));
      return [];
    }

    if (!list.length) {
      renderSafe('receptorLogMessage', 'Nenhum registro corresponde à busca.');
      container.replaceChildren(makeEl('p', 'muted', 'Nenhum registro corresponde à busca.'));
      return [];
    }

    renderSafe('receptorLogMessage', list.length + ' registro(s) no receptor.');
    var fragment = document.createDocumentFragment();

    list.forEach(function (log) {
      var item = makeEl('article', 'result');
      item.appendChild(makeEl('h3', null, log.event_type || 'Evento'));
      var details = makeEl('dl');
      appendDtDd(details, 'id', log.id);
      appendDtDd(details, 'X-Signature', log.x_signature);
      appendDtDd(details, 'x_signature', log.x_signature);
      appendDtDd(details, 'signature_valid', formatBool(log.signature_valid));
      appendDtDd(details, 'response_status', log.response_status);
      appendDtDd(details, 'attempt_number', log.attempt_number);
      appendDtDd(details, 'received_at', log.received_at);
      appendDtDd(details, 'event_id', log.event_id);
      appendDtDd(details, 'event_type', log.event_type);
      appendDtDd(details, 'charge_id', log.charge_id);
      appendDtDd(details, 'Location', extractLocation(log) || findReceiverLocation(state.receiver || {}));
      item.appendChild(details);

      var response = makeEl('pre', 'result-pre', formatResponseReturned(log.response_returned));
      response.setAttribute('aria-label', 'response_returned');
      item.appendChild(makeEl('p', 'muted', 'response_returned'));
      item.appendChild(response);

      var keyBox = makeEl('div', 'key-box');
      var keyLabel = makeEl('span', null, 'X-Signature');
      var keyCode = makeEl('code', null, log.x_signature || '—');
      var copyButton = makeEl('button', null, 'Copiar X-Signature');
      copyButton.type = 'button';
      copyButton.addEventListener('click', function () { copyText(log.x_signature || ''); });
      keyBox.appendChild(keyLabel);
      keyBox.appendChild(keyCode);
      keyBox.appendChild(copyButton);
      item.appendChild(keyBox);

      fragment.appendChild(item);
    });

    container.replaceChildren(fragment);
    return list;
  }

  function currentReceiverQuery() {
    var input = document.getElementById('receptorLogQuery');
    return input ? input.value : state.receiverQuery || '';
  }

  function filterReceiverLogs(logs, query) {
    var list = logs || [];
    var search = String(query || '').trim().toLowerCase();
    if (!search) return list.slice();
    return list.filter(function (log) {
      var haystack = [
        log.id, log.received_at, log.event_id, log.event_type, log.charge_id,
        log.x_signature, log.signature_valid, log.response_status, log.response_returned,
        log.attempt_number, formatResponseReturned(log.response_returned)
      ].map(function (value) { return value == null ? '' : String(value); }).join(' ').toLowerCase();
      return haystack.indexOf(search) !== -1;
    });
  }

  function extractLocation(log) {
    var response = log && log.response_returned;
    if (response === null || response === undefined || response === '') return null;
    var parsed = response;
    if (typeof response === 'string') { try { parsed = JSON.parse(response); } catch (_) { parsed = null; } }
    if (parsed && typeof parsed === 'object') return parsed.location || parsed.Location || parsed.redirect_location || null;
    return null;
  }

  function findReceiverLocation(receiverState) {
    var data = receiverState || {};
    var mode = data.mode || data.receiver_mode || 'ok';
    if (mode !== '301') return '—';
    if (data.redirect_target) return data.redirect_target;
    var logs = state.receiverLogs || [];
    for (var i = 0; i < logs.length; i++) {
      var location = extractLocation(logs[i]);
      if (location) return location;
    }
    return '—';
  }

  async function copyText(text) {
    var value = String(text || '');
    if (!value) return false;

    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(value);
        renderSafe('receptorMessage', 'Copiado.');
        return true;
      }
    } catch (_) {
      // Fallback abaixo.
    }

    var area = document.createElement('textarea');
    area.value = value;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.left = '-9999px';
    document.body.appendChild(area);
    area.focus();
    area.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (_) { ok = false; }
    document.body.removeChild(area);
    renderSafe('receptorMessage', ok ? 'Copiado.' : 'Não foi possível copiar.');
    return ok;
  }

  function normalizeReceiver(data) {
    var source = data || {};
    var mode = source.mode || source.receiver_mode || 'ok';
    if (RECEIVER_MODES.indexOf(mode) === -1) mode = 'ok';
    return Object.assign({}, source, { online: Boolean(source.online), mode: mode, receiver_mode: source.receiver_mode || mode });
  }

  async function refreshReceiver() {
    try {
      var data = await api('GET', '/admin/mode', undefined, null, RECEIVER_URL);
      state.receiver = normalizeReceiver(data);
      state.receiverError = '';
    } catch (error) {
      var normalized = normalizeError(error);
      state.receiver = normalizeReceiver({ online: false, mode: state.receiver.mode || 'ok', receiver_mode: state.receiver.receiver_mode || 'ok' });
      state.receiverError = errorMessage(normalized, 'Receptor :4000 indisponível.');
    }
    renderReceiver(state.receiver);
    renderSafe('receptorError', state.receiverError || '');
    renderSafe('receptorMessage', state.receiverError ? 'Receptor desligado ou indisponível.' : 'Receptor consultado.');
  }

  async function refreshReceiverLog() {
    try {
      var data = await api('GET', '/logs', undefined, null, RECEIVER_URL);
      state.receiverLogs = (data && data.logs) || [];
      state.receiverError = '';
      renderReceiverLog(state.receiverLogs, currentReceiverQuery());
      renderSafe('receptorError', '');
    } catch (error) {
      var normalized = normalizeError(error);
      state.receiverLogs = [];
      renderReceiverLog([], currentReceiverQuery());
      renderSafe('receptorLogMessage', 'Erro ao carregar log do receptor.');
      renderSafe('receptorError', errorMessage(normalized, 'Receptor :4000 indisponível.'));
    }
  }

  async function sendReceiverMode(update) {
    try {
      var data = await api('POST', '/admin/mode', update, null, RECEIVER_URL);
      state.receiver = normalizeReceiver(data);
      state.receiverError = '';
      renderReceiver(state.receiver);
      renderSafe('receptorMessage', 'Receptor atualizado.');
      await refreshReceiverLog();
    } catch (error) {
      var normalized = normalizeError(error);
      state.receiverError = errorMessage(normalized, 'Erro ao atualizar receptor.');
      renderSafe('receptorError', state.receiverError);
      renderSafe('receptorMessage', 'Não foi possível atualizar o receptor.');
    }
  }

  async function setReceiverOnline(online) { return sendReceiverMode({ online: Boolean(online) }); }
  async function setReceiverMode(mode) { return sendReceiverMode({ mode: String(mode || 'ok') }); }

  function renderDisabled(disabled, message) {
    var off = Boolean(disabled);
    state.disabled = off;

    if (typeof document !== 'undefined') {
      var controls = document.querySelectorAll('button, input, select, textarea');
      for (var i = 0; i < controls.length; i++) controls[i].disabled = off;
      if (message !== undefined && message !== null) renderSafe('pageMessage', message);
      if (!off) applyActionAvailability();
    }
    return off;
  }

  function applyActionAvailability(root) {
    var scope = root || (typeof document !== 'undefined' ? document : null);
    if (!scope) return;

    var buttons = scope.querySelectorAll('button[data-action]');
    for (var i = 0; i < buttons.length; i++) {
      var button = buttons[i];
      var method = button.getAttribute('data-method') || '';
      var action = button.getAttribute('data-action') || '';
      button.disabled = Boolean(state.disabled) || !isValidActionForMethod(method, action);
    }
  }

  function render(charges) {
    if (typeof document === 'undefined') return;
    if (charges) state.pending = pendingCharges(charges);

    renderActiveMode(state.activeMode);
    renderModeMap();
    renderPendingCharges(state.pending);
    renderProviderResponse(state.providerResponse, state.providerError);
    renderReceiver(state.receiver);
    renderReceiverLog(state.receiverLogs, currentReceiverQuery());
    renderSafe('pageMessage', state.error || state.message || '');
    renderSafe('modeMessage', state.modeError || state.modeMessage || '');
    renderSafe('receptorMessage', state.receiverError || state.receptorMessage || '');
    renderSafe('receptorError', state.receiverError || '');
    renderSafe('providerError', state.providerError ? errorMessage(state.providerError) : '');
    renderDisabled(state.disabled);
  }

  async function refresh() {
    state.loading = true;
    state.pendingError = null;
    render();

    try {
      var mode = await api('GET', '/provider/mode');
      state.activeMode = mode.active_mode || mode.mode || 'pay_pix';
    } catch (error) {
      var normalizedModeError = normalizeError(error);
      state.error = errorMessage(normalizedModeError, 'API está fora do ar.');
      state.disabled = true;
      state.pendingError = state.error;
      state.loading = false;
      render();
      return;
    }

    try {
      var response = await api('GET', '/charges');
      state.pending = pendingCharges((response && response.charges) || []);
      state.error = '';
      state.disabled = false;
    } catch (error) {
      var normalized = normalizeError(error);
      state.pending = [];
      state.error = errorMessage(normalized, 'API está fora do ar.');
      state.pendingError = state.error;
      state.disabled = true;
    }

    state.loading = false;
    render();
  }

  async function refreshAll() {
    await refresh();
    await refreshReceiver();
    await refreshReceiverLog();
  }

  function init() {
    render();

    var modeSelect = document.getElementById('modeSelect');
    if (modeSelect) modeSelect.addEventListener('change', function () { changeActiveMode(this.value); });

    var refreshButton = document.getElementById('refreshCharges');
    if (refreshButton) refreshButton.addEventListener('click', refresh);

    var receptorOnline = document.getElementById('receptorOnline');
    if (receptorOnline) receptorOnline.addEventListener('change', function () { setReceiverOnline(this.checked); });

    var receptorMode = document.getElementById('receptorMode');
    if (receptorMode) receptorMode.addEventListener('change', function () { setReceiverMode(this.value); });

    var refreshReceptorButton = document.getElementById('refreshReceptor');
    if (refreshReceptorButton) refreshReceptorButton.addEventListener('click', refreshReceiver);

    var refreshReceptorLogButton = document.getElementById('refreshReceptorLog');
    if (refreshReceptorLogButton) refreshReceptorLogButton.addEventListener('click', refreshReceiverLog);

    var receptorLogForm = document.getElementById('receptorLogForm');
    if (receptorLogForm) receptorLogForm.addEventListener('submit', function (event) {
      event.preventDefault();
      var query = currentReceiverQuery();
      state.receiverQuery = query;
      renderReceiverLog(state.receiverLogs, query);
    });

    refreshAll();
  }

  if (typeof window !== 'undefined') {
    window.AmploProvider = {
      RECEIVER_URL: RECEIVER_URL,
      ACTIVE_MODES: ACTIVE_MODES,
      ACTION_LABELS: ACTION_LABELS,
      BOTH_ACTIONS: BOTH_ACTIONS,
      PIX_ACTIONS: PIX_ACTIONS,
      CARD_ACTIONS: CARD_ACTIONS,
      ALL_ACTIONS: ALL_ACTIONS,
      MODE_MAP: ACTIVE_MODES,
      WITHDRAWAL_MODE_MAP: WITHDRAWAL_MODE_MAP,
      STATUS_PT: STATUS_PT,
      OUTCOME_PT: OUTCOME_PT,
      CASO_A_ACTION: CASO_A_ACTION,
      PROVIDER_PAID_GATEWAY_NOT_PAID: PROVIDER_PAID_GATEWAY_NOT_PAID,
      PROVIDER_CONFIRMED_GATEWAY_NOT_NOTIFIED: PROVIDER_CONFIRMED_GATEWAY_NOT_NOTIFIED,
      renderSafe: renderSafe,
      render: render,
      renderActiveMode: renderActiveMode,
      renderModeMap: renderModeMap,
      renderReceiver: renderReceiver,
      renderReceiverLog: renderReceiverLog,
      renderProviderResponse: renderProviderResponse,
      renderDisabled: renderDisabled,
      renderPendingCharges: renderPendingCharges,
      pendingCharges: pendingCharges,
      applyActionAvailability: applyActionAvailability,
      actionsForMethod: actionsForMethod,
      isValidActionForMethod: isValidActionForMethod,
      filterReceiverLogs: filterReceiverLogs,
      formatCents: formatCents,
      formatResponseReturned: formatResponseReturned,
      simulate: simulate,
      reconcileCharge: reconcileCharge,
      changeActiveMode: changeActiveMode,
      setActiveMode: setActiveMode,
      refresh: refresh,
      refreshReceiver: refreshReceiver,
      refreshReceiverLog: refreshReceiverLog,
      copyText: copyText
    };
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
  }
}());
