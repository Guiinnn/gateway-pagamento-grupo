(function (global) {
  'use strict';

  var OFFLINE_MESSAGE = 'A API está fora do ar. Verifique se o servidor está rodando.';
  var LOADING_MESSAGE = 'Carregando…';
  var EMPTY_MESSAGE = 'Nenhum resultado.';
  var MIN_QUERY = 4;

  var STATUS_PT = Object.freeze({
    PENDING: 'Pendente',
    PAID: 'Pago',
    DECLINED: 'Recusado',
    FAILED: 'Falhou',
    EXPIRED: 'Expirado',
    UNKNOWN: 'Desconhecido / em análise',
    PROCESSING: 'Em processamento',
    COMPLETED: 'Concluído',
    REFUSED: 'Recusado',
    AVAILABLE: 'Disponível',
    PENDING_RELEASE: 'A liberar',
    RELEASED: 'Liberado'
  });

  var METHOD_PT = Object.freeze({
    pix: 'Pix',
    card: 'Cartão',
    PIX: 'Pix',
    CARD: 'Cartão',
    boleto: 'Boleto',
    withdrawal: 'Saque'
  });

  var ATTENTION_PT = Object.freeze({
    UNKNOWN: 'Cobrança em análise (UNKNOWN)',
    PENDING_STUCK: 'Cobrança pendente parada',
    WITHDRAWAL_UNKNOWN: 'Saque desconhecido',
    WITHDRAWAL_STUCK: 'Saque em processamento há muito tempo',
    WEBHOOK_EXHAUSTED: 'Webhook com tentativas esgotadas',
    DIVERGENCE: 'Divergência gateway x provedor'
  });

  var GROSS_KEYS = ['gross_cents', 'valor_bruto_cents', 'bruto_cents', 'gross_amount_cents', 'amount_gross_cents', 'valor_bruto', 'bruto', 'gross'];
  var FEE_KEYS = ['fee_cents', 'taxa_cents', 'valor_taxa_cents', 'fee_amount_cents', 'amount_fee_cents', 'taxa', 'valor_taxa', 'fee'];
  var NET_KEYS = ['net_cents', 'liquido_cents', 'líquido_cents', 'valor_liquido_cents', 'valor_líquido_cents', 'net_amount_cents', 'amount_net_cents', 'liquido', 'líquido', 'valor_liquido', 'valor_líquido', 'net'];

  // ---------------------------------------------------------------------------
  // Segurança e formatação
  // ---------------------------------------------------------------------------

  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (char) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char];
    });
  }

  function renderSafe(targetOrValue, maybeValue) {
    var hasTarget = targetOrValue && typeof targetOrValue === 'object' && 'textContent' in targetOrValue;
    if (hasTarget) {
      var text = maybeValue == null ? '' : String(maybeValue);
      targetOrValue.textContent = text; // inserção só como texto puro
      return targetOrValue;
    }
    return escapeHtml(targetOrValue);
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function append(parent, child) {
    if (child) parent.appendChild(child);
    return child;
  }

  function clear(node) {
    if (!node) return;
    if (typeof node.replaceChildren === 'function') node.replaceChildren();
    else node.textContent = '';
  }

  function output(container, node, fallbackId) {
    var target = container;
    if (!target && typeof document !== 'undefined' && document.getElementById) {
      target = document.getElementById(fallbackId);
    }
    if (target) {
      clear(target);
      target.appendChild(node);
      return target;
    }
    return node;
  }

  function renderMessage(container, text, kind) {
    var node = el('section', 'render-state', '');
    var p = el('p', kind === 'error' ? 'message error' : 'muted', text);
    node.appendChild(p);
    return output(container, node);
  }

  function display(value, fallback) {
    var empty = fallback == null ? '—' : fallback;
    if (value == null || value === '') return empty;
    return String(value);
  }

  function formatCents(value) {
    if (value == null || value === '') return '—';
    var cents = Number(value);
    if (!Number.isFinite(cents)) return String(value);
    return (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  }

  function formatMoneyMaybeCents(value) {
    if (value == null || value === '') return '—';
    var numeric = Number(value);
    if (Number.isFinite(numeric)) return formatCents(numeric);
    return String(value);
  }

  function formatDateTime(value) {
    if (value == null || value === '') return '—';
    var raw = String(value);
    var date = new Date(raw);
    if (Number.isNaN(date.getTime())) return raw;
    return date.toLocaleString('pt-BR');
  }

  function formatMethod(method) {
    if (method == null || method === '') return '—';
    var key = String(method);
    return METHOD_PT[key] || METHOD_PT[key.toLowerCase()] || key;
  }

  function formatStatus(status, statusLabel) {
    if (statusLabel) return String(statusLabel);
    if (status == null || status === '') return '—';
    return STATUS_PT[String(status)] || String(status);
  }

  function partialKey(value) {
    if (value == null || value === '') return null;
    var text = String(value);
    return text.length > 14 ? text.slice(0, 14) + '…' : text;
  }

  function firstPresent(obj, keys) {
    if (!obj) return null;
    for (var i = 0; i < keys.length; i++) {
      var key = keys[i];
      if (obj[key] != null && obj[key] !== '') return obj[key];
    }
    return null;
  }

  function firstAcross(objs, keys) {
    for (var i = 0; i < objs.length; i++) {
      var found = firstPresent(objs[i], keys);
      if (found != null && found !== '') return found;
    }
    return null;
  }

  function listFrom(data, keys) {
    if (Array.isArray(data)) return data;
    if (!data || typeof data !== 'object') return [];
    for (var i = 0; i < keys.length; i++) {
      if (Array.isArray(data[keys[i]])) return data[keys[i]];
    }
    return [];
  }

  function cloneArray(value) { return Array.isArray(value) ? value.slice() : []; }

  // ---------------------------------------------------------------------------
  // Busca por ID: completo ou sufixo mínimo 4
  // ---------------------------------------------------------------------------

  function idMatches(fullId, needle) {
    var id = String(fullId == null ? '' : fullId).toLowerCase();
    var query = String(needle == null ? '' : needle).trim().toLowerCase();
    if (!query || !id) return false;
    if (id === query) return true;
    return query.length >= MIN_QUERY && id.endsWith(query);
  }

  function recordId(record) {
    if (!record) return '';
    return record.id || record.entity_id || record.charge_id || record.withdrawal_id || (record.record && record.record.id) || '';
  }

  function matchingRecords(records, query) {
    var needle = String(query == null ? '' : query).trim();
    if (needle.length < MIN_QUERY) return [];
    return (records || []).filter(function (record) { return idMatches(recordId(record), needle); });
  }

  function matchingCharge(charges, query) {
    var records = (charges || []).filter(function (record) {
      var type = record && (record.type || record.entity_type || (record.record && record.record.entity_type));
      return !type || type === 'charge';
    });
    return matchingRecords(records, query)[0] || null;
  }

  function matchId(match) {
    if (!match) return '';
    return match.id || match.entity_id || match.charge_id || match.withdrawal_id || match.record_id || (match.record && match.record.id) || '';
  }

  function matchType(match) {
    if (!match) return 'charge';
    var type = match.type || match.entity_type || match.kind || (match.record && match.record.entity_type) || 'charge';
    if (type === 'withdrawal' || type === 'saque') return 'withdrawal';
    return type === 'charge' || type === 'cobrança' ? 'charge' : type;
  }

  // ---------------------------------------------------------------------------
  // Detalhamento da transação
  // ---------------------------------------------------------------------------

  function renderDetail(data, container) {
    var source = data || {};
    var inner = source.detalhamento || source.detail || source.charge || source.withdrawal || {};
    var customer = source.customer || inner.customer || source.informação_do_cliente || inner.informação_do_cliente || {};
    var info = source.informação_do_cliente || inner.informação_do_cliente || customer || {};
    var sources = [source, inner];

    var id = firstAcross(sources, ['id', 'entity_id']) || '';
    var createdAt = firstAcross(sources, ['created_at', 'data', 'created_at_data']);
    if (!createdAt && source.detalhamento) createdAt = source.detalhamento.data;
    var method = firstAcross(sources, ['method', 'método', 'metodo']);
    var status = firstAcross(sources, ['status', 'status_gateway']);
    var statusLabel = firstAcross(sources, ['status_label', 'statusLabel']);

    var customerName = firstAcross(sources, ['customer_name', 'customerName', 'nome']) ||
      customer.name || customer.nome || info.nome || info.name || firstPresent(info, ['nome', 'name']) || '';
    var customerEmail = firstAcross(sources, ['customer_email', 'customerEmail', 'email', 'e_mail']) ||
      customer.email || customer.e_mail || info.e_mail || info.email || firstPresent(info, ['e_mail', 'email']) || '';
    var customerDocumentMasked = firstAcross(sources, ['customer_document_masked', 'document_masked']) ||
      customer.document_masked || customer.documento_mascarado ||
      info.documento_mascarado || info.document_masked || firstPresent(info, ['documento_mascarado', 'document_masked']) || '';

    var node = el('section', 'support-detail');
    var title = el('h3', '', 'Detalhamento da transação');
    append(node, title);

    var dl = el('dl', 'support-dl');
    appendField(dl, 'ID', display(id));
    appendField(dl, 'Data', formatDateTime(createdAt));
    appendField(dl, 'Método', formatMethod(method));
    appendField(dl, 'Status', formatStatus(status, statusLabel));

    var providerStatus = firstAcross(sources, ['provider_status', 'status_provedor', 'statusProvider', 'status_provedor']);
    if (providerStatus) appendField(dl, 'Status no provedor', String(providerStatus));

    var customerBox = el('section', 'customer-info');
    append(customerBox, el('h4', '', 'Informação do cliente'));
    var customerDl = el('dl', 'customer-dl');
    appendField(customerDl, 'Nome', display(customerName));
    appendField(customerDl, 'E-mail', display(customerEmail));
    appendField(customerDl, 'Documento mascarado', display(customerDocumentMasked));
    append(customerBox, customerDl);

    var amountCents = firstAcross(sources, ['amount_cents', 'value_cents', 'valor_cents']);
    if (amountCents != null) appendField(dl, 'Valor', formatCents(amountCents));

    var type = firstAcross(sources, ['type', 'entity_type']);
    if (type === 'withdrawal') appendField(dl, 'Tipo', 'Saque');
    else if (type === 'charge') appendField(dl, 'Tipo', 'Cobrança');

    append(node, dl);
    append(node, customerBox);

    var breakdown = [
      { label: 'Bruto', keys: GROSS_KEYS },
      { label: 'Taxa', keys: FEE_KEYS },
      { label: 'Líquido', keys: NET_KEYS }
    ];
    var breakdownItems = [];
    breakdown.forEach(function (item) {
      var value = firstAcross(sources, item.keys);
      if (value != null) breakdownItems.push({ label: item.label, value: formatMoneyMaybeCents(value) });
    });
    if (breakdownItems.length) {
      var breakdownList = el('dl', 'breakdown-dl');
      breakdownItems.forEach(function (item) { appendField(breakdownList, item.label, item.value); });
      append(node, breakdownList);
    }

    return output(container, node, 'renderDetail');
  }

  function appendField(dl, label, value) {
    var dt = el('dt', '', label);
    var dd = el('dd', '', value);
    append(dl, dt);
    append(dl, dd);
    return dd;
  }

  // ---------------------------------------------------------------------------
  // Linha do tempo
  // ---------------------------------------------------------------------------

  function eventTime(event) {
    var raw = event && (event.created_at || event.data || event.timestamp || event.time);
    var time = raw ? new Date(raw).getTime() : 0;
    return Number.isFinite(time) ? time : 0;
  }

  function renderTimeline(data, container) {
    var events = listFrom(data || {}, ['events', 'eventos', 'timeline']);
    if (Array.isArray(data)) events = data.slice();
    var ordered = cloneArray(events).sort(function (a, b) { return eventTime(a) - eventTime(b); });

    var node = el('section', 'support-timeline');
    append(node, el('h3', '', 'Linha do tempo'));
    if (!ordered.length) {
      append(node, el('p', 'muted', 'Nenhum evento registrado.'));
      return output(container, node, 'renderTimeline');
    }

    var list = el('ol', 'timeline-list');
    ordered.forEach(function (event) {
      event = event || {};
      var item = el('li', 'timeline-event');

      var time = el('time', 'event-time', formatDateTime(event.created_at || event.data || event.timestamp));
      if (event.created_at || event.data) time.dateTime = String(event.created_at || event.data);
      append(item, time);

      var heading = el('div', 'event-heading');
      append(heading, el('strong', 'event-type', display(event.event_type || event.type, 'evento')));
      append(heading, el('span', 'event-actor muted', 'Origem: ' + display(event.actor, 'sistema')));
      append(item, heading);

      if (event.summary || event.description || event.descricao) append(item, el('p', 'event-summary', event.summary || event.description || event.descricao));
      if (event.from_status || event.to_status) {
        append(item, el('p', 'event-transition muted', display(event.from_status, 'sem status') + ' → ' + display(event.to_status, 'sem status')));
      }
      var entityType = event.entity_type ? String(event.entity_type) : '';
      var entityId = event.entity_id ? String(event.entity_id) : '';
      if (entityType || entityId) append(item, el('p', 'event-entity muted', [entityType, entityId].filter(Boolean).join(': ')));

      if (event.metadata != null && event.metadata !== '') {
        var metadataText;
        if (typeof event.metadata === 'string') metadataText = event.metadata;
        else {
          try { metadataText = JSON.stringify(event.metadata, null, 2); } catch (_) { metadataText = String(event.metadata); }
        }
        var pre = el('pre', 'event-metadata', metadataText);
        append(item, pre);
      }

      append(list, item);
    });
    append(node, list);
    return output(container, node, 'renderTimeline');
  }

  // ---------------------------------------------------------------------------
  // Lançamentos de saldo
  // ---------------------------------------------------------------------------

  function renderLedger(data, container) {
    var entries = listFrom(data || {}, ['ledger', 'ledger_entries', 'lançamentos', 'entries']);
    if (Array.isArray(data)) entries = data.slice();

    var node = el('section', 'support-ledger');
    append(node, el('h3', '', 'Lançamentos de saldo'));
    if (!entries.length) {
      append(node, el('p', 'muted', 'Nenhum lançamento vinculado.'));
      return output(container, node, 'renderLedger');
    }

    var breakdownDefs = [
      { label: 'Bruto', keys: GROSS_KEYS },
      { label: 'Taxa', keys: FEE_KEYS },
      { label: 'Líquido', keys: NET_KEYS }
    ];
    var hasBreakdown = entries.some(function (entry) {
      return breakdownDefs.some(function (def) { return firstPresent(entry || {}, def.keys) != null; });
    });

    var table = el('table', 'ledger-table');
    var thead = el('thead');
    var headerRow = el('tr');
    ['Tipo', 'Valor', 'Status', 'Data'].forEach(function (label) { headerRow.appendChild(el('th', '', label)); });
    if (hasBreakdown) breakdownDefs.forEach(function (def) { headerRow.appendChild(el('th', '', def.label)); });
    append(headerRow, el('th', '', 'Memo'));
    append(thead, headerRow);
    append(table, thead);

    var tbody = el('tbody');
    entries.forEach(function (entry) {
      entry = entry || {};
      var row = el('tr');
      var type = entry.type || entry.kind || entry.tipo || entry.type_label || '—';
      var amountCents = firstPresent(entry, ['amount_cents', 'value_cents', 'valor_cents', 'amount', 'valor']);
      var createdAt = entry.created_at || entry.data || entry.created_at || '';
      var status = entry.status || entry.status_label || '';
      var memo = entry.memo || entry.description || entry.descricao || entry.account || '';

      append(row, el('td', '', type));
      append(row, el('td', 'num', amountCents == null ? '—' : formatCents(amountCents)));
      append(row, el('td', '', display(status)));
      append(row, el('td', '', formatDateTime(createdAt)));
      if (hasBreakdown) {
        breakdownDefs.forEach(function (def) {
          var value = firstPresent(entry, def.keys);
          append(row, el('td', 'num', value == null ? '—' : formatMoneyMaybeCents(value)));
        });
      }
      append(row, el('td', '', display(memo, '')));
      append(tbody, row);
    });
    append(table, tbody);
    append(node, table);
    return output(container, node, 'renderLedger');
  }

  // ---------------------------------------------------------------------------
  // Webhooks + tentativas
  // ---------------------------------------------------------------------------

  function getSignature(webhook) {
    if (!webhook) return null;
    return webhook['X-Signature'] || webhook.x_signature || webhook.signature || webhook['x-signature'] || webhook['X-SIGNATURE'] || null;
  }

  function renderAttempts(attempts, webhook, container) {
    attempts = Array.isArray(attempts) ? attempts : [];
    var node = el('div', 'webhook-attempts');
    append(node, el('h4', '', 'Tentativas'));
    if (!attempts.length) {
      append(node, el('p', 'muted', 'Nenhuma tentativa registrada.'));
      return output(container, node);
    }

    var table = el('table', 'attempts-table');
    var thead = el('thead');
    var headerRow = el('tr');
    [
      'Data',
      'Nº',
      'Origem',
      'Resultado',
      'HTTP',
      'Erro',
      'Resposta',
      'Redirect',
      'Duração (ms)',
      'X-Signature'
    ].forEach(function (label) { headerRow.appendChild(el('th', '', label)); });
    append(thead, headerRow);
    append(table, thead);

    var tbody = el('tbody');
    attempts.slice().sort(function (a, b) { return Number((a && a.attempt_number) || 0) - Number((b && b.attempt_number) || 0); }).forEach(function (attempt) {
      attempt = attempt || {};
      var row = el('tr');
      append(row, el('td', '', formatDateTime(attempt.created_at || attempt.data)));
      append(row, el('td', 'num', display(attempt.attempt_number)));
      append(row, el('td', '', display(attempt.trigger_type)));
      append(row, el('td', '', display(attempt.outcome)));
      append(row, el('td', 'num', display(attempt.http_status)));
      append(row, el('td', '', display(attempt.error_message)));
      append(row, el('td', 'response-body', display(attempt.response_body)));
      append(row, el('td', '', display(attempt.redirect_location)));
      append(row, el('td', 'num', display(attempt.duration_ms)));
      append(row, el('td', '', display(partialKey(attempt['X-Signature'] || attempt.x_signature || attempt.signature || getSignature(webhook)))));
      append(tbody, row);
    });
    append(table, tbody);
    append(node, table);
    return output(container, node);
  }

  function renderWebhooks(data, container) {
    var webhooks = listFrom(data || {}, ['webhooks', 'deliveries']);
    var node = el('section', 'support-webhooks');
    append(node, el('h3', '', 'Tentativas de webhook'));

    var flatAttempts = listFrom(data || {}, ['webhook_attempts', 'attempts']);
    if (!webhooks.length && flatAttempts.length) {
      append(node, renderAttempts(flatAttempts, null));
      return output(container, node, 'renderWebhooks');
    }
    if (!webhooks.length) {
      append(node, el('p', 'muted', 'Nenhum webhook vinculado.'));
      return output(container, node, 'renderWebhooks');
    }

    webhooks.forEach(function (webhook) {
      webhook = webhook || {};
      var card = el('article', 'webhook-card');
      var title = display(webhook.event_type, 'webhook') + ' — ' + display(webhook.status, 'sem status');
      append(card, el('h4', '', title));

      var dl = el('dl', 'webhook-dl');
      appendField(dl, 'ID', display(webhook.id));
      appendField(dl, 'Event ID', display(webhook.event_id));
      appendField(dl, 'URL (target_url)', display(webhook.target_url));
      appendField(dl, 'Status', display(webhook.status));
      appendField(dl, 'Tentativas', display(webhook.attempt_count, '0') + (webhook.max_attempts != null ? ' / ' + webhook.max_attempts : ''));
      if (webhook.last_http_status != null) appendField(dl, 'Último HTTP', String(webhook.last_http_status));
      if (webhook.last_error) appendField(dl, 'Último erro', String(webhook.last_error));
      appendField(dl, 'Data', formatDateTime(webhook.created_at));
      if (webhook.updated_at) appendField(dl, 'Atualizado', formatDateTime(webhook.updated_at));
      var signature = partialKey(getSignature(webhook));
      if (signature) appendField(dl, 'X-Signature (parcial)', signature);
      append(card, dl);

      append(card, renderAttempts(webhook.attempts || webhook.webhook_attempts || [], webhook));

      var actions = el('div', 'actions');
      var resend = el('button', 'resend-webhook', 'Reenviar');
      resend.type = 'button';
      resend.setAttribute('data-webhook-id', webhook.id || '');
      resend.setAttribute('aria-label', 'Reenviar webhook ' + (webhook.id || ''));
      if (!webhook.id) resend.disabled = true;
      resend.addEventListener('click', function () { resendWebhook(webhook.id, resend); });
      append(actions, resend);
      append(card, actions);

      append(node, card);
    });

    var hasEmbeddedAttempts = webhooks.some(function (webhook) {
      return webhook && ((webhook.attempts || webhook.webhook_attempts || []).length > 0);
    });
    if (!hasEmbeddedAttempts && flatAttempts.length) append(node, renderAttempts(flatAttempts, null));

    return output(container, node, 'renderWebhooks');
  }

  async function resendWebhook(id, button) {
    if (!id) return;
    var original = button ? button.textContent : '';
    if (button) { button.disabled = true; button.textContent = 'Reenviando…'; }
    try {
      await api('POST', '/webhooks/deliveries/' + encodeURIComponent(id) + '/resend', {});
      await refreshCurrentAndLists('Reenvio solicitado para ' + id + '.');
    } catch (error) {
      setMessage(errorMessage(error, 'Erro ao reenviar webhook.'), true);
      if (button) { button.disabled = false; button.textContent = original || 'Reenviar'; }
      return;
    }
    if (button) { button.disabled = false; button.textContent = original || 'Reenviar'; }
  }

  // ---------------------------------------------------------------------------
  // Divergências + conciliar
  // ---------------------------------------------------------------------------

  function renderDivergences(data, container, chargeId, entityType, entityStatus) {
    var divergences = listFrom(data || {}, ['divergences', 'divergências', 'issues']);
    var node = el('section', 'support-divergences');
    append(node, el('h3', '', 'Divergências'));
    if (!divergences.length) {
      append(node, el('p', 'muted', 'Nenhuma divergência detectada.'));
      return output(container, node, 'renderDivergences');
    }

    var inferredId = chargeId || firstPresent(data || {}, ['charge_id', 'id', 'entity_id']);
    var inferredType = entityType || (data && (data.type || data.entity_type)) || 'charge';

    divergences.forEach(function (divergence) {
      divergence = divergence || {};
      var card = el('article', 'divergence-card');
      var type = divergence.type || divergence.issue || 'DIVERGENCE';
      append(card, el('h4', '', type));
      var reason = divergence.diferença || divergence.difference || divergence.issue || divergence.reason || divergence.description || divergence.summary;
      if (reason && reason !== type) append(card, el('p', '', reason));

      var dl = el('dl', 'divergence-dl');
      if (divergence.charge_id) appendField(dl, 'Cobrança', String(divergence.charge_id));
      if (divergence.withdrawal_id) appendField(dl, 'Saque', String(divergence.withdrawal_id));
      var statusGateway = divergence.status_gateway || divergence.statusGateway;
      var statusProvider = divergence.status_provedor || divergence.statusProvider || divergence.status_provider || divergence.provider_status;
      if (statusGateway) appendField(dl, 'Status gateway', String(statusGateway));
      if (statusProvider) appendField(dl, 'Status provedor', String(statusProvider));
      if (divergence.amount_cents != null) appendField(dl, 'Valor', formatCents(divergence.amount_cents));
      if (divergence.diferença || divergence.difference) appendField(dl, 'Diferença', String(divergence.diferença || divergence.difference));
      if (divergence.created_at || divergence.data) appendField(dl, 'Data', formatDateTime(divergence.created_at || divergence.data));
      if (dl.children && dl.children.length) append(card, dl);

      var targetId = divergence.charge_id || divergence.chargeId || divergence.entity_id || divergence.id || inferredId;
      var targetType = divergence.entity_type || divergence.type_entity || inferredType;
      var isWithdrawal = divergence.withdrawal_id && !divergence.charge_id ? true :
        targetType === 'withdrawal' || targetType === 'saque' || type === 'saque' || String(divergence.conciliar || '').indexOf('/withdrawals/') >= 0;
      // POST /withdrawals/:id/reconcile existe; só faz sentido para saque ainda UNKNOWN.
      var withdrawalUnknown = isWithdrawal && (String(entityStatus || '').toUpperCase() === 'UNKNOWN'
        || String(divergence.status_gateway || divergence.statusGateway || '').toUpperCase() === 'UNKNOWN'
        || String(divergence.conciliar || '').indexOf('/withdrawals/') >= 0);
      var canConciliar = !!targetId && (!isWithdrawal || withdrawalUnknown);
      var actions = el('div', 'actions');
      var reconcile = el('button', 'reconcile-divergence', 'Conciliar');
      reconcile.type = 'button';
      reconcile.setAttribute('data-charge-id', targetId || '');
      reconcile.setAttribute('data-kind', isWithdrawal ? 'withdrawal' : 'charge');
      if (!canConciliar) {
        reconcile.disabled = true;
        reconcile.title = isWithdrawal
          ? 'Conciliação de saque disponível apenas quando o saque está UNKNOWN.'
          : 'Conciliação automática disponível só para cobranças.';
      }
      reconcile.addEventListener('click', function () {
        if (isWithdrawal) conciliarWithdrawal(targetId, reconcile);
        else conciliarCharge(targetId, reconcile);
      });
      append(actions, reconcile);
      append(card, actions);
      append(node, card);
    });

    return output(container, node, 'renderDivergences');
  }

  async function conciliarCharge(id, button) {
    if (!id) return;
    var original = button ? button.textContent : '';
    if (button) { button.disabled = true; button.textContent = 'Conciliando…'; }
    try {
      await api('POST', '/charges/' + encodeURIComponent(id) + '/reconcile', {});
      await refreshCurrentAndLists('Conciliação solicitada para ' + id + '.');
    } catch (error) {
      setMessage(errorMessage(error, 'Erro ao conciliar.'), true);
      if (button) { button.disabled = false; button.textContent = original || 'Conciliar'; }
      return;
    }
    if (button) { button.disabled = false; button.textContent = original || 'Conciliar'; }
  }

  async function conciliarWithdrawal(id, button) {
    if (!id) return;
    var original = button ? button.textContent : '';
    if (button) { button.disabled = true; button.textContent = 'Conciliando…'; }
    try {
      var result = await api('POST', '/withdrawals/' + encodeURIComponent(id) + '/reconcile', {});
      var text = result && result.reconciled === false
        ? 'Provedor consultado; sem resultado conclusivo para ' + id + '.'
        : 'Conciliação solicitada para ' + id + '.';
      await refreshCurrentAndLists(text);
    } catch (error) {
      setMessage(errorMessage(error, 'Erro ao conciliar saque.'), true);
      if (button) { button.disabled = false; button.textContent = original || 'Conciliar'; }
      return;
    }
    if (button) { button.disabled = false; button.textContent = original || 'Conciliar'; }
  }

  // ---------------------------------------------------------------------------
  // Precisam de atenção
  // ---------------------------------------------------------------------------

  function renderAttention(data, container) {
    var items = listFrom(data || {}, ['items', 'attention', 'precisam_de_atenção', 'precisam_de_atencao']);
    var node = el('section', 'support-attention');
    append(node, el('h3', '', 'Precisam de atenção'));
    if (!items.length) {
      append(node, el('p', 'muted', 'Nada precisando de atenção no momento.'));
      return output(container, node, 'renderAttention');
    }

    var list = el('ul', 'attention-list');
    items.forEach(function (item) {
      item = item || {};
      var li = el('li', 'attention-item attention-' + String(item.type || 'other').toLowerCase());
      var button = el('button', 'attention-link', '');
      button.type = 'button';
      var title = ATTENTION_PT[item.type] || item.type || 'Atenção';
      append(button, el('strong', 'attention-type', title));
      if (item.reason || item.summary || item.diferença || item.difference) append(button, el('span', 'attention-reason', item.reason || item.summary || item.diferença || item.difference));
      var id = matchId(item) || (item.webhook && item.webhook.id) || '';
      append(button, el('span', 'muted attention-id', display(id)));
      if (item.entity_type || item.entity_id) {
        append(button, el('span', 'muted attention-entity', [item.entity_type || '', item.entity_id || ''].filter(Boolean).join(': ')));
      }
      if (item.created_at || item.data) append(button, el('span', 'muted attention-time', formatDateTime(item.created_at || item.data)));
      var target = attentionTarget(item);
      if (!target) button.disabled = true;
      button.addEventListener('click', function () { if (target) renderQuery(target); });
      append(li, button);
      append(list, li);
    });
    append(node, list);
    return output(container, node, 'renderAttention');
  }

  function attentionTarget(item) {
    if (!item) return '';
    if (item.type === 'WEBHOOK_EXHAUSTED') {
      var webhook = item.webhook || {};
      return webhook.charge_id || item.charge_id || item.entity_id || item.id || webhook.id || '';
    }
    return item.entity_id || item.charge_id || item.withdrawal_id || item.id || (item.record && item.record.id) || '';
  }

  // ---------------------------------------------------------------------------
  // Múltiplos resultados + abertura de cobranças/saques
  // ---------------------------------------------------------------------------

  function renderMultiple(data, container, query) {
    var matches = listFrom(data || {}, ['matches', 'items']);
    if (Array.isArray(data)) matches = data.slice();
    var node = el('section', 'support-multiple');
    append(node, el('h3', '', 'Resultados'));
    if (!matches.length) {
      append(node, el('p', 'muted', query ? 'Nenhum resultado para “' + query + '”.' : EMPTY_MESSAGE));
      return output(container, node, 'renderMultiple');
    }

    var list = el('ul', 'match-list');
    matches.forEach(function (match) {
      match = match || {};
      var id = matchId(match);
      var type = matchType(match);
      var record = match.record || match;
      var li = el('li', 'match-item match-' + type);
      var button = el('button', 'match-open', '');
      button.type = 'button';
      append(button, el('span', 'match-type', type === 'withdrawal' ? 'Saque' : type === 'charge' ? 'Cobrança' : type));
      append(button, el('code', 'match-id', display(id)));
      var createdAt = record.created_at || match.created_at;
      if (createdAt) append(button, el('span', 'muted', formatDateTime(createdAt)));
      var status = record.status || match.status;
      if (status) append(button, el('span', 'match-status', formatStatus(status, record.status_label || match.status_label)));
      if (!id) button.disabled = true;
      button.addEventListener('click', function () { renderQuery(id); });
      append(li, button);
      append(list, li);
    });
    append(node, list);
    return output(container, node, 'renderMultiple');
  }

  function renderMatching(records, query, container) {
    return renderMultiple(matchingRecords(records || [], query), container, query);
  }

  function renderOpenLists(data, container) {
    var charges = listFrom(data || {}, ['charges']);
    var withdrawals = listFrom(data || {}, ['withdrawals']);
    var node = el('section', 'support-open-lists');
    append(node, el('h3', '', 'Cobranças e saques'));

    var chargeSection = el('div', 'open-charges');
    append(chargeSection, el('h4', '', 'Cobranças abertas'));
    if (!charges.length) append(chargeSection, el('p', 'muted', 'Nenhuma cobrança.'));
    else {
      var chargeList = el('ul', 'open-list');
      charges.forEach(function (charge) {
        var li = el('li');
        var id = charge.id || charge.entity_id || '';
        var button = el('button', 'open-charge', [display(id), formatDateTime(charge.created_at), formatStatus(charge.status, charge.status_label)].join(' — '));
        button.type = 'button';
        button.addEventListener('click', function () { renderQuery(id); });
        append(li, button);
        append(chargeList, li);
      });
      append(chargeSection, chargeList);
    }
    append(node, chargeSection);

    var withdrawalSection = el('div', 'open-withdrawals');
    append(withdrawalSection, el('h4', '', 'Saques abertos'));
    if (!withdrawals.length) append(withdrawalSection, el('p', 'muted', 'Nenhum saque.'));
    else {
      var withdrawalList = el('ul', 'open-list');
      withdrawals.forEach(function (withdrawal) {
        var li = el('li');
        var id = withdrawal.id || withdrawal.entity_id || '';
        var amount = withdrawal.amount_cents == null ? '' : ' — ' + formatCents(withdrawal.amount_cents);
        var button = el('button', 'open-withdrawal', [display(id), formatDateTime(withdrawal.created_at), formatStatus(withdrawal.status, withdrawal.status_label) + amount].join(' — '));
        button.type = 'button';
        button.addEventListener('click', function () { renderQuery(id); });
        append(li, button);
        append(withdrawalList, li);
      });
      append(withdrawalSection, withdrawalList);
    }
    append(node, withdrawalSection);
    return output(container, node, 'renderOpenLists');
  }

  // ---------------------------------------------------------------------------
  // Saldo, webhooks gerais, eventos gerais, conciliação
  // ---------------------------------------------------------------------------

  function renderSaldo(data, container) {
    data = data || {};
    var ledger = listFrom(data, ['ledger', 'lançamentos']);
    var key = data.key || data.key_id || '';
    var producer = data.producer || data.producer_id || data.account || '';
    var available = Number(data.available_cents == null ? 0 : data.available_cents);
    var pending = Number(data.pending_release_cents == null ? (data.pending_cents == null ? 0 : data.pending_cents) : data.pending_release_cents);
    var total = Number(data.total_cents == null ? available + pending : data.total_cents);
    if (!Number.isFinite(available)) available = 0;
    if (!Number.isFinite(pending)) pending = 0;
    if (!Number.isFinite(total)) total = available + pending;

    var node = el('section', 'support-saldo');
    append(node, el('h3', '', 'Saldo'));

    var filters = el('dl', 'balance-dl');
    appendField(filters, 'Chave (key)', display(key));
    appendField(filters, 'Produtor (producer)', display(producer));
    if (data.key_id) appendField(filters, 'key_id', String(data.key_id));
    if (data.producer_id) appendField(filters, 'producer_id', String(data.producer_id));
    append(node, filters);

    var grid = el('div', 'balance-grid');
    append(grid, balanceBox('Disponível', formatCents(available)));
    append(grid, balanceBox('A liberar', formatCents(pending)));
    append(grid, balanceBox('Total', formatCents(total)));
    append(node, grid);
    if (data.currency) append(node, el('p', 'muted', 'Moeda: ' + String(data.currency)));

    append(node, renderLedger(ledger));
    return output(container, node, 'renderSaldo');
  }

  function balanceBox(label, value) {
    var box = el('div', 'balance-box');
    append(box, el('span', 'muted', label));
    append(box, el('strong', '', value));
    return box;
  }

  function renderEvents(data, container) {
    var events = listFrom(data || {}, ['events', 'eventos']);
    var node = el('section', 'support-events-list');
    append(node, el('h3', '', 'Eventos'));
    if (data && data.total != null) append(node, el('p', 'muted', 'Total: ' + data.total + ' · Limite: ' + display(data.limit, '—') + ' · Offset: ' + display(data.offset, '0')));
    if (!events.length) {
      append(node, el('p', 'muted', 'Nenhum evento.'));
      return output(container, node, 'renderEvents');
    }

    var ordered = cloneArray(events).sort(function (a, b) { return eventTime(a) - eventTime(b); });
    var table = el('table', 'events-table');
    var thead = el('thead');
    var headerRow = el('tr');
    ['Data/hora', 'Tipo (event_type)', 'Origem', 'Entidade', 'Resumo', 'De → Para'].forEach(function (label) { headerRow.appendChild(el('th', '', label)); });
    append(thead, headerRow);
    append(table, thead);
    var tbody = el('tbody');
    ordered.forEach(function (event) {
      event = event || {};
      var row = el('tr');
      append(row, el('td', '', formatDateTime(event.created_at || event.data)));
      append(row, el('td', '', display(event.event_type)));
      append(row, el('td', '', display(event.actor)));
      append(row, el('td', '', [event.entity_type || '', event.entity_id || ''].filter(Boolean).join(': ') || '—'));
      append(row, el('td', '', display(event.summary, '')));
      append(row, el('td', '', (event.from_status || event.to_status) ? display(event.from_status, '—') + ' → ' + display(event.to_status, '—') : '—'));
      append(tbody, row);
    });
    append(table, tbody);
    append(node, table);
    return output(container, node, 'renderEvents');
  }

  function renderWebhooksListAlias(data, container) { return renderWebhooks(data, container); }

  function renderConciliation(data, container) {
    var rows = [];
    if (Array.isArray(data)) rows = data.slice();
    else if (data && Array.isArray(data.rows)) rows = data.rows.slice();
    else if (data && Array.isArray(data.divergences)) rows = data.divergences.slice();
    else if (data && Array.isArray(data.divergências)) rows = data.divergências.slice();

    var node = el('section', 'support-conciliation');
    append(node, el('h3', '', 'Conciliação'));
    if (data && data.generated_at) append(node, el('p', 'muted', 'Gerado em ' + formatDateTime(data.generated_at)));
    if (data && data.divergences_count != null) append(node, el('p', 'muted', 'Divergências: ' + data.divergences_count + ' · Total: ' + display(data.total_charges, '—')));

    if (!rows.length) {
      append(node, el('p', 'muted', 'Nenhuma cobrança ou saque para conciliar.'));
      return output(container, node, 'renderConciliation');
    }

    var table = el('table', 'conciliation-table');
    var thead = el('thead');
    var headerRow = el('tr');
    ['Cobrança/Saque', 'Status gateway (status_gateway)', 'Status provedor (status_provedor)', 'Diferença (diferença)', 'Conciliar'].forEach(function (label) { headerRow.appendChild(el('th', '', label)); });
    append(thead, headerRow);
    append(table, thead);

    var tbody = el('tbody');
    rows.forEach(function (row) {
      row = row || {};
      var tr = el('tr');
      var kindRaw = String(row.type || row.kind || '').toLowerCase();
      var isWithdrawal = kindRaw === 'saque' || kindRaw === 'withdrawal' || kindRaw === 'saque';
      var typeLabel = isWithdrawal ? 'saque' : kindRaw === 'charge' || kindRaw === 'cobrança' || kindRaw === 'cobranca' ? 'cobrança' : (row.type || row.kind || 'cobrança');
      var id = row.charge_id || row.id || row.entity_id || '';
      var withdrawalId = row.withdrawal_id || id;
      var itemId = isWithdrawal ? withdrawalId : id;
      var itemCell = el('td', '');
      append(itemCell, el('span', 'kind-label', typeLabel));
      append(itemCell, el('code', 'item-id', display(itemId)));
      append(tr, itemCell);

      var statusGateway = row.status_gateway || row.statusGateway || row.status || '—';
      var statusProvider = row.status_provedor || row.statusProvider || row.status_provider || '—';
      var difference = row.diferença || row.difference || (Array.isArray(row.issues) && row.issues.length ? row.issues.map(function (issue) { return issue.diferença || issue.difference || issue.type || issue.issue; }).join('; ') : 'Sem divergência');
      append(tr, el('td', '', statusGateway));
      append(tr, el('td', '', statusProvider));
      append(tr, el('td', '', difference));

      var actions = el('td', '');
      var reconcile = el('button', 'reconcile-row', 'Conciliar');
      reconcile.type = 'button';
      reconcile.setAttribute('data-id', id || '');
      reconcile.setAttribute('data-kind', isWithdrawal ? 'withdrawal' : 'charge');
      // POST /withdrawals/:id/reconcile existe: habilita saque UNKNOWN em vez de deixar sempre desabilitado.
      var withdrawalUnknown = isWithdrawal && itemId && (String(statusGateway).toUpperCase() === 'UNKNOWN'
        || String(statusProvider).toUpperCase() === 'UNKNOWN');
      var canReconcile = !!itemId && (!isWithdrawal || withdrawalUnknown);
      if (!canReconcile) {
        reconcile.disabled = true;
        reconcile.title = isWithdrawal ? 'Conciliação de saque disponível apenas quando o saque está UNKNOWN.' : 'Sem ID para conciliar.';
      }
      reconcile.addEventListener('click', function () {
        if (isWithdrawal) conciliarWithdrawal(itemId, reconcile);
        else conciliarCharge(itemId, reconcile);
      });
      append(actions, reconcile);
      append(tr, actions);
      append(tbody, tr);
    });
    append(table, tbody);
    append(node, table);
    return output(container, node, 'renderConciliation');
  }

  function renderReconciliation(data, container) { return renderConciliation(data, container); }

  // ---------------------------------------------------------------------------
  // Renderização completa
  // ---------------------------------------------------------------------------

  function renderFull(data, container) {
    var source = data || {};
    var type = source.type || source.entity_type || 'charge';
    var id = source.id || source.entity_id || '';
    var innerDetail = source.detalhamento || source.detail || {};
    var events = source.events || source.eventos || source.timeline || [];
    var webhooks = source.webhooks || [];
    var flatAttempts = source.webhook_attempts || source.attempts || [];
    var ledger = source.ledger || source.ledger_entries || source.lançamentos || [];
    var divergences = source.divergences || source.divergências || innerDetail.divergences || [];

    var target = container || (typeof document !== 'undefined' && document.getElementById ? document.getElementById('results') : null);
    if (target) clear(target);

    var wrapper = el('section', 'support-full');
    var heading = el('h2', '', type === 'withdrawal' ? 'Saque' : 'Cobrança');
    append(wrapper, heading);
    if (id) append(wrapper, el('p', 'muted', 'ID: ' + id));

    var detailNode = renderDetail(source);
    append(wrapper, detailNode);
    append(wrapper, renderTimeline(events));

    var webhookPayload = { webhooks: webhooks, webhook_attempts: flatAttempts };
    append(wrapper, renderWebhooks(webhookPayload));

    append(wrapper, renderLedger(ledger));
    append(wrapper, renderDivergences(divergences, null, id, type, source.status));

    // Cobrança UNKNOWN/PENDING sem divergência também precisa de ação de conciliação.
    var detailStatus = String(source.status || (source.charge && source.charge.status) || '').toUpperCase();
    var canReconcileCharge = type !== 'withdrawal' && id && (detailStatus === 'UNKNOWN' || detailStatus === 'PENDING');
    if (canReconcileCharge && !divergences.length) {
      var reconcileSection = el('section', 'support-actions');
      append(reconcileSection, el('h3', '', 'Ações'));
      var reconcileButton = el('button', 'reconcile-detail', 'Conciliar');
      reconcileButton.type = 'button';
      reconcileButton.setAttribute('data-charge-id', id);
      reconcileButton.addEventListener('click', function () { conciliarCharge(id, reconcileButton); });
      append(reconcileSection, reconcileButton);
      append(wrapper, reconcileSection);
    }

    if (target) { target.appendChild(wrapper); return target; }
    return wrapper;
  }

  function render(data, container) {
    if (data == null) return renderMessage(container, EMPTY_MESSAGE);
    if (typeof data === 'string') return renderQuery(data);
    if (Array.isArray(data)) return renderMultiple(data, container);
    if (data.matches || data.ambiguous) return renderMultiple(data.matches || [], container, data.query || '');
    if (data.charges || data.withdrawals) return renderOpenLists(data, container);
    return renderFull(data, container);
  }

  // ---------------------------------------------------------------------------
  // API
  // ---------------------------------------------------------------------------

  async function api(method, path, body) {
    var response;
    try {
      response = await fetch(path, {
        method: method,
        headers: { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
    } catch (error) {
      var offline = new Error(OFFLINE_MESSAGE);
      offline.offline = true;
      offline.cause = error;
      throw offline;
    }

    var data = null;
    try { data = await response.json(); } catch (_) { data = null; }
    if (!response.ok) {
      var message = (data && data.error && data.error.message) || (data && data.message) || 'Erro na API.';
      var err = new Error(message);
      err.status = response.status;
      err.code = data && data.error && data.error.code;
      err.details = data && data.error && data.error.details;
      throw err;
    }
    return data;
  }

  function errorMessage(error, fallback) {
    if (!error) return fallback || 'Erro.';
    if (error.offline) return OFFLINE_MESSAGE;
    return error.message || fallback || 'Erro.';
  }

  function setMessage(text, isError) {
    var message = typeof document !== 'undefined' && document.getElementById ? document.getElementById('supportMessage') : null;
    if (!message) return;
    message.textContent = text || '';
    message.className = 'message' + (isError ? ' error' : '');
  }

  function resultsContainer() {
    return typeof document !== 'undefined' && document.getElementById ? document.getElementById('results') : null;
  }

  var currentRenderedId = null;

  async function renderQuery(query) {
    query = String(query || '').trim();
    var results = resultsContainer();
    if (queryInput()) queryInput().value = query;
    setMessage('');
    if (!query) return renderOverview();
    if (query.length < MIN_QUERY) {
      setMessage('Informe ID completo ou sufixo com mínimo 4 caracteres.', true);
      renderMessage(results, 'Informe ID completo ou sufixo com mínimo 4 caracteres.', 'error');
      return;
    }

    setMessage(LOADING_MESSAGE);
    renderMessage(results, LOADING_MESSAGE);
    try {
      var data = await api('GET', '/support/search?q=' + encodeURIComponent(query));
      var matches = data.matches || [];
      if (matches.length === 1) return renderFullById(matchId(matches[0]) || query);
      if (matches.length > 1) {
        renderMultiple(matches, results, query);
        setMessage(matches.length + ' resultados.');
        return;
      }
      renderMultiple([], results, query);
      setMessage('Nenhum resultado.');
      return;
    } catch (error) {
      var text = errorMessage(error, 'Erro ao buscar.');
      setMessage(text, true);
      renderMessage(results, text, 'error');
    }
  }

  async function renderFullById(id) {
    var results = resultsContainer();
    if (!id) return renderQuery('');
    currentRenderedId = id;
    setMessage(LOADING_MESSAGE);
    renderMessage(results, LOADING_MESSAGE);
    try {
      var data = await api('GET', '/support/' + encodeURIComponent(id));
      if (data && data.ambiguous) {
        renderMultiple(data.matches || [], results, id);
        setMessage((data.matches || []).length + ' resultados.');
        return;
      }
      renderFull(data, results);
      setMessage('Linha do tempo carregada.');
      return data;
    } catch (error) {
      var text = errorMessage(error, 'Erro ao carregar.');
      setMessage(text, true);
      renderMessage(results, text, 'error');
    }
  }

  async function renderOverview() {
    var results = resultsContainer();
    setMessage(LOADING_MESSAGE);
    renderMessage(results, LOADING_MESSAGE);
    try {
      var data = await api('GET', '/support');
      renderOpenLists(data, results);
      setMessage('Informe ID completo ou sufixo (mín. 4), ou abra um item listado.');
      return data;
    } catch (error) {
      var text = errorMessage(error, 'Erro ao listar.');
      setMessage(text, true);
      renderMessage(results, text, 'error');
    }
  }

  function queryInput() {
    return typeof document !== 'undefined' && document.getElementById ? document.getElementById('supportQuery') : null;
  }

  // ---------------------------------------------------------------------------
  // Listas gerais (carregamento + formulários)
  // ---------------------------------------------------------------------------

  function containerById(id) { return typeof document !== 'undefined' && document.getElementById ? document.getElementById(id) : null; }

  async function loadAttention() {
    var container = containerById('attentionList');
    if (!container) return;
    renderMessage(container, LOADING_MESSAGE);
    try {
      var data = await api('GET', '/support/attention');
      renderAttention(data, container);
    } catch (error) {
      renderMessage(container, error.offline ? OFFLINE_MESSAGE : errorMessage(error, 'Erro ao carregar atenção.'), 'error');
    }
  }

  async function loadWebhooks(status, eventType) {
    var container = containerById('webhooksList');
    if (!container) return;
    renderMessage(container, LOADING_MESSAGE);
    var params = [];
    if (status) params.push('status=' + encodeURIComponent(status));
    if (eventType) params.push('event_type=' + encodeURIComponent(eventType));
    var query = params.length ? '?' + params.join('&') : '';
    try {
      var data = await api('GET', '/webhooks/deliveries' + query);
      renderWebhooks(data, container);
    } catch (error) {
      renderMessage(container, error.offline ? OFFLINE_MESSAGE : errorMessage(error, 'Erro ao carregar webhooks.'), 'error');
    }
  }

  async function loadEvents(eventType, entityType, actor, q, limit, offset) {
    var container = containerById('eventsList');
    if (!container) return;
    renderMessage(container, LOADING_MESSAGE);
    var params = [];
    if (eventType) params.push('event_type=' + encodeURIComponent(eventType));
    if (entityType) params.push('entity_type=' + encodeURIComponent(entityType));
    if (actor) params.push('actor=' + encodeURIComponent(actor));
    if (q) params.push('q=' + encodeURIComponent(q));
    if (limit) params.push('limit=' + encodeURIComponent(limit));
    if (offset) params.push('offset=' + encodeURIComponent(offset));
    var query = params.length ? '?' + params.join('&') : '';
    try {
      var data = await api('GET', '/events' + query);
      renderEvents(data, container);
    } catch (error) {
      renderMessage(container, error.offline ? OFFLINE_MESSAGE : errorMessage(error, 'Erro ao carregar eventos.'), 'error');
    }
  }

  async function loadConciliation() {
    var container = containerById('conciliationList');
    if (!container) return;
    renderMessage(container, LOADING_MESSAGE);
    try {
      var data = await api('GET', '/reconciliation');
      renderConciliation(data, container);
    } catch (error) {
      renderMessage(container, error.offline ? OFFLINE_MESSAGE : errorMessage(error, 'Erro ao carregar conciliação.'), 'error');
    }
  }

  async function loadSaldo(params) {
    var container = containerById('saldoResult');
    if (!container) return;
    renderMessage(container, LOADING_MESSAGE);
    params = params || {};
    var query = [];
    ['key', 'producer', 'producer_id', 'account'].forEach(function (key) {
      if (params[key]) query.push(key + '=' + encodeURIComponent(params[key]));
    });
    var suffix = query.length ? '?' + query.join('&') : '';
    try {
      var data = await api('GET', '/balance' + suffix);
      renderSaldo(data, container);
    } catch (error) {
      renderMessage(container, error.offline ? OFFLINE_MESSAGE : errorMessage(error, 'Erro ao carregar saldo.'), 'error');
    }
  }

  async function refreshCurrentAndLists(message, isError) {
    await Promise.allSettled([
      currentRenderedId ? renderFullById(currentRenderedId) : Promise.resolve(),
      loadAttention(),
      loadWebhooks(currentValue('webhookStatus'), currentValue('webhookEventType')),
      loadEvents(currentValue('eventType')),
      loadConciliation()
    ]);
    // renderFullById grava "Linha do tempo carregada."; a mensagem da ação deve prevalecer.
    if (message !== undefined) setMessage(message, isError);
  }

  function currentValue(id) {
    var node = containerById(id);
    return node && node.value ? String(node.value).trim() : '';
  }

  // ---------------------------------------------------------------------------
  // Query inicial (?q / ?id)
  // ---------------------------------------------------------------------------

  function resolveInitialQuery(searchString) {
    var params = new URLSearchParams(searchString || '');
    return (params.get('q') || params.get('id') || '').trim();
  }

  function init() {
    var form = containerById('supportForm');
    var queryField = queryInput();
    if (form) {
      form.addEventListener('submit', function (event) {
        event.preventDefault();
        renderQuery(queryField ? queryField.value : '');
      });
    }

    var webhookForm = containerById('webhookFilterForm');
    if (webhookForm) {
      webhookForm.addEventListener('submit', function (event) {
        event.preventDefault();
        loadWebhooks(currentValue('webhookStatus'), currentValue('webhookEventType'));
      });
    }

    var eventForm = containerById('eventFilterForm');
    if (eventForm) {
      eventForm.addEventListener('submit', function (event) {
        event.preventDefault();
        loadEvents(currentValue('eventType'), currentValue('entityType'), currentValue('actor'), currentValue('eventQ'), currentValue('eventLimit'), currentValue('eventOffset'));
      });
    }

    var saldoForm = containerById('saldoForm');
    if (saldoForm) {
      saldoForm.addEventListener('submit', function (event) {
        event.preventDefault();
        loadSaldo({
          key: currentValue('saldoKey'),
          producer: currentValue('saldoProducer'),
          producer_id: currentValue('saldoProducer') ? '' : '',
          account: currentValue('saldoAccount')
        });
      });
    }

    var reconciliationButton = containerById('reconciliationRefresh');
    if (reconciliationButton) reconciliationButton.addEventListener('click', loadConciliation);

    var attentionButton = containerById('attentionRefresh');
    if (attentionButton) attentionButton.addEventListener('click', loadAttention);

    var location = global.location || (typeof window !== 'undefined' ? window.location : null);
    var initialQuery = location ? resolveInitialQuery(location.search) : '';
    if (initialQuery) {
      if (queryField) queryField.value = initialQuery;
      renderQuery(initialQuery);
    } else {
      renderOverview();
    }

    loadAttention();
    loadWebhooks('', '');
    loadEvents('');
    loadConciliation();
  }

  var apiPublic = {
    escapeHtml: escapeHtml,
    renderSafe: renderSafe,
    render: render,
    renderFull: renderFull,
    renderQuery: renderQuery,
    renderMatching: renderMatching,
    renderMultiple: renderMultiple,
    renderTimeline: renderTimeline,
    renderLedger: renderLedger,
    renderDetail: renderDetail,
    renderDivergences: renderDivergences,
    renderAttention: renderAttention,
    renderSaldo: renderSaldo,
    renderWebhooks: renderWebhooks,
    renderWebhooksList: renderWebhooksListAlias,
    renderEvents: renderEvents,
    renderConciliation: renderConciliation,
    renderReconciliation: renderReconciliation,
    idMatches: idMatches,
    matchingRecords: matchingRecords,
    matchingCharge: matchingCharge,
    formatCents: formatCents,
    formatDateTime: formatDateTime,
    formatStatus: formatStatus,
    formatMethod: formatMethod,
    resolveInitialQuery: resolveInitialQuery,
    api: api,
    conciliarCharge: conciliarCharge,
    resendWebhook: resendWebhook,
    OFFLINE_MESSAGE: OFFLINE_MESSAGE
  };

  // Exposição pública (namespaced + nomes diretos), sem inserir HTML.
  global.AmploSupport = apiPublic;
  Object.keys(apiPublic).forEach(function (key) {
    if (global[key] == null) global[key] = apiPublic[key];
  });

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
  }
})(typeof window !== 'undefined' ? window : globalThis);
