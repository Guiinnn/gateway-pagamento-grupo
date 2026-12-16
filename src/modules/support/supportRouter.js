import { Router } from 'express';
import { AppError } from '../../middlewares/errorHandler.js';
import { getConfig } from '../../config/env.js';
import { computeFee, releasePending } from '../ledger/ledger.js';

const STATUS_PT = Object.freeze({
  PENDING: 'Pendente',
  PAID: 'Pago',
  DECLINED: 'Recusado',
  FAILED: 'Falhou',
  EXPIRED: 'Expirado',
  UNKNOWN: 'Desconhecido / em análise',
  PROCESSING: 'Em processamento',
  COMPLETED: 'Concluído',
  REFUSED: 'Recusado'
});

export function maskDocument(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 11) return `${digits.slice(0, 3)}.***.***-${digits.slice(-2)}`;
  if (raw.length <= 4) return '****';
  return `${raw.slice(0, 1)}${'*'.repeat(Math.max(2, raw.length - 2))}${raw.slice(-1)}`;
}

export function idMatches(fullId, needle) {
  const id = String(fullId ?? '').toLowerCase();
  const query = String(needle ?? '').trim().toLowerCase();
  if (!query) return false;
  if (id === query) return true;
  return query.length >= 4 && id.endsWith(query);
}

export function matchingRecords(records, query) {
  const needle = String(query ?? '').trim();
  if (needle.length < 4) return [];
  return records.filter((record) => idMatches(record.id, needle));
}

export function matchingCharge(charges, query) {
  return matchingRecords(charges.filter((record) => !record.entity_type || record.entity_type === 'charge'), query)[0] || null;
}

function statusLabel(status) {
  return STATUS_PT[status] || status || 'Sem status';
}

function parseMetadata(value) {
  if (!value) return null;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch {
    return { raw: value };
  }
}

function listCharges(db) {
  return db.prepare('SELECT * FROM charges ORDER BY created_at DESC, rowid DESC').all();
}

function listWithdrawals(db) {
  return db.prepare('SELECT * FROM withdrawals ORDER BY created_at DESC, rowid DESC').all();
}

function listEvents(db, filters = {}) {
  const rows = db.prepare('SELECT * FROM event_log ORDER BY id DESC LIMIT 500').all();
  let events = rows.map((row) => ({ ...row, metadata: parseMetadata(row.metadata) }));
  if (filters.event_type) events = events.filter((event) => event.event_type === filters.event_type);
  if (filters.entity_type) events = events.filter((event) => event.entity_type === filters.entity_type);
  if (filters.entity_id) events = events.filter((event) => event.entity_id === filters.entity_id);
  if (filters.actor) events = events.filter((event) => event.actor === filters.actor);
  if (filters.q) events = events.filter((event) => idMatches(event.entity_id, filters.q));
  return events;
}

function serializeDetail(charge) {
  const customerName = charge.customer_name || charge.buyer_name || null;
  const customerEmail = charge.customer_email || charge.buyer_email || null;
  const rawDocument = charge.customer_document || charge.buyer_cpf || null;
  return {
    id: charge.id,
    created_at: charge.created_at,
    data: charge.created_at,
    method: charge.method || null,
    método: charge.method || null,
    customer_name: customerName,
    customer_email: customerEmail,
    customer_document_masked: maskDocument(rawDocument),
    document_masked: maskDocument(rawDocument),
    customer: {
      name: customerName,
      email: customerEmail,
      document_masked: maskDocument(rawDocument),
      documento_mascarado: maskDocument(rawDocument)
    },
    informação_do_cliente: {
      nome: customerName,
      e_mail: customerEmail,
      documento_mascarado: maskDocument(rawDocument)
    },
    status: charge.status,
    status_label: statusLabel(charge.status),
    status_provedor: charge.provider_status,
    provider_status: charge.provider_status,
    amount_cents: charge.amount_cents,
    currency: charge.currency || 'BRL',
    description: charge.description ?? null,
    provider_ref: charge.provider_ref ?? null
  };
}

function findChargeOrWithdrawal(db, id) {
  const charge = db.prepare('SELECT * FROM charges WHERE id = ?').get(id);
  if (charge) return { type: 'charge', record: charge };
  const withdrawal = db.prepare('SELECT * FROM withdrawals WHERE id = ?').get(id);
  if (withdrawal) return { type: 'withdrawal', record: withdrawal };
  return null;
}

function scrubMatch(match) {
  if (!match?.record) return match;
  if (match.type === 'charge') {
    const maskedDocument = maskDocument(match.record.customer_document);
    return { ...match, record: { ...match.record, customer_document: maskedDocument, customer_document_masked: maskedDocument } };
  }
  return match;
}

function findByQuery(db, query) {
  const q = String(query ?? '').trim();
  if (!q) return { matches: [], query: q };
  const exact = findChargeOrWithdrawal(db, q);
  if (exact) return { matches: [scrubMatch({ ...exact, id: exact.record.id })], query: q, resolved_id: exact.record.id };

  const charges = listCharges(db).map((record) => ({ type: 'charge', id: record.id, record }));
  const withdrawals = listWithdrawals(db).map((record) => ({ type: 'withdrawal', id: record.id, record }));
  const matches = matchingRecords([...charges, ...withdrawals], q).map(scrubMatch);
  return { matches, query: q, resolved_id: matches.length === 1 ? matches[0].record.id : null };
}

function ledgerForCharge(db, chargeId) {
  return db.prepare('SELECT * FROM ledger_entries WHERE charge_id = ? ORDER BY id ASC').all(chargeId);
}

function reversalsForCharge(db, chargeId) {
  const refunds = db.prepare('SELECT * FROM refunds WHERE charge_id = ? ORDER BY created_at DESC').all(chargeId);
  const chargebacks = db.prepare('SELECT * FROM chargebacks WHERE charge_id = ? ORDER BY created_at DESC').all(chargeId);
  return { refunds, chargebacks };
}

function partialKey(value) {
  if (!value) return null;
  const text = String(value);
  return text.length > 14 ? `${text.slice(0, 14)}…` : text;
}

function sanitizeWebhook(webhook) {
  const payload = webhook.payload ? JSON.parse(JSON.stringify(webhook.payload)) : webhook.payload;
  if (payload?.data?.customer?.document) {
    payload.data.customer.document = maskDocument(payload.data.customer.document);
    payload.data.customer.document_masked = payload.data.customer.document;
  }
  return {
    ...webhook,
    payload,
    payload_json: payload ? JSON.stringify(payload) : webhook.payload_json,
    signature: partialKey(webhook.signature),
    x_signature: partialKey(webhook.signature),
    'X-Signature': partialKey(webhook.signature),
    attempts: (webhook.attempts || []).map((attempt) => ({ ...attempt }))
  };
}

function webhooksForCharge(webhookService, chargeId) {
  if (!webhookService) return [];
  return webhookService.listDeliveries().filter((delivery) => delivery.charge_id === chargeId).map(sanitizeWebhook);
}

function providerForCharge(db, charge) {
  if (!charge?.provider_ref) return null;
  return db.prepare('SELECT * FROM provider_transactions WHERE provider_ref = ?').get(charge.provider_ref) || null;
}

// Taxa configurada de cada app (por conexão de banco); fallback = variáveis de ambiente.
const feeConfigByDb = new WeakMap();
function registerFeeConfig(db, { feePercentBps, feeFixedCents } = {}) {
  if (Number.isInteger(feePercentBps) && Number.isInteger(feeFixedCents)) {
    feeConfigByDb.set(db, { feePercentBps, feeFixedCents });
  }
}

function getDivergences(db, charge) {
  if (!charge) return [];
  const divergences = [];

  if (charge.status === 'PAID') {
    const creditSales = db.prepare("SELECT id, amount_cents FROM ledger_entries WHERE charge_id = ? AND type = 'CREDIT_SALE'").all(charge.id);
    const feeEntries = db.prepare("SELECT id, amount_cents FROM ledger_entries WHERE charge_id = ? AND type = 'FEE'").all(charge.id);
    if (creditSales.length === 0) {
      divergences.push({ type: 'LEDGER_CREDIT_SALE_MISSING', issue: 'LEDGER_CREDIT_SALE_MISSING', diferença: 'Cobrança paga sem CREDIT_SALE no ledger.', difference: 'Paid charge without CREDIT_SALE.', charge_id: charge.id });
    } else if (creditSales.length > 1) {
      divergences.push({ type: 'LEDGER_DUPLICATE_CREDIT_SALE', issue: 'LEDGER_DUPLICATE_CREDIT_SALE', diferença: 'CREDIT_SALE duplicado.', difference: 'Duplicate CREDIT_SALE.', charge_id: charge.id });
    } else if (Number(creditSales[0].amount_cents) !== Number(charge.amount_cents)) {
      divergences.push({ type: 'LEDGER_CREDIT_AMOUNT_MISMATCH', issue: 'LEDGER_CREDIT_AMOUNT_MISMATCH', diferença: 'Valor CREDIT_SALE difere da cobrança.', difference: 'CREDIT_SALE amount mismatch.', charge_id: charge.id });
    }

    if (feeEntries.length === 0) {
      divergences.push({ type: 'LEDGER_FEE_MISSING', issue: 'LEDGER_FEE_MISSING', diferença: 'Cobrança paga sem FEE no ledger.', difference: 'Paid charge without FEE.', charge_id: charge.id });
    } else if (feeEntries.length > 1) {
      divergences.push({ type: 'LEDGER_DUPLICATE_FEE', issue: 'LEDGER_DUPLICATE_FEE', diferença: 'FEE duplicado.', difference: 'Duplicate FEE.', charge_id: charge.id });
    } else {
      const appConfig = feeConfigByDb.get(db) ?? getConfig();
      const expectedFeeTotal = computeFee(Number(charge.amount_cents), { feePercentBps: appConfig.feePercentBps, feeFixedCents: appConfig.feeFixedCents }).feeTotal;
      if (Number(feeEntries[0].amount_cents) !== -expectedFeeTotal) {
        divergences.push({ type: 'LEDGER_FEE_AMOUNT_MISMATCH', issue: 'LEDGER_FEE_AMOUNT_MISMATCH', diferença: 'FEE difere da taxa configurada.', difference: 'FEE amount mismatch.', charge_id: charge.id });
      }
    }
  }
  const providerRef = charge.provider_ref;
  const provider = providerForCharge(db, charge);
  const providerStatus = provider?.status || charge.provider_status || null;
  const providerStatusRaw = provider?.status || charge.provider_status || null;

  if (providerRef && !provider) {
    divergences.push({ type: 'MISSING_PROVIDER_TX', issue: 'MISSING_PROVIDER_TX', diferença: 'Cobrança no gateway sem transação no provedor.', difference: 'Gateway sem transação no provedor.', charge_id: charge.id });
  }

  if (providerStatusRaw === 'CONFIRMED' && charge.status !== 'PAID') {
    divergences.push({
      type: 'PROVIDER_PAID_GATEWAY_NOT_PAID',
      issue: 'PROVIDER_PAID_GATEWAY_NOT_PAID',
      diferença: `Provedor CONFIRMED x gateway ${charge.status}.`,
      difference: `Provider CONFIRMED x gateway ${charge.status}.`,
      charge_id: charge.id,
      status_gateway: charge.status,
      status_provedor: providerStatusRaw
    });
  }

  if ((providerStatusRaw === 'DECLINED' || providerStatusRaw === 'FAILED') && (charge.status === 'PENDING' || charge.status === 'UNKNOWN')) {
    divergences.push({
      type: 'PROVIDER_FAILED_GATEWAY_PENDING',
      issue: 'PROVIDER_FAILED_GATEWAY_PENDING',
      diferença: `Provedor ${providerStatusRaw} x gateway ${charge.status}.`,
      difference: `Provider ${providerStatusRaw} x gateway ${charge.status}.`,
      charge_id: charge.id,
      status_gateway: charge.status,
      status_provedor: providerStatusRaw
    });
  }

  if (provider && Number(provider.amount_cents) !== Number(charge.amount_cents)) {
    divergences.push({
      type: 'AMOUNT_MISMATCH',
      issue: 'AMOUNT_MISMATCH',
      diferença: `Valor provedor ${provider.amount_cents} x gateway ${charge.amount_cents}.`,
      difference: `Provider amount ${provider.amount_cents} x gateway ${charge.amount_cents}.`,
      charge_id: charge.id
    });
  }

  const providerStatusNormalized = String(providerStatusRaw || '').trim().toUpperCase();
  const reversal = reversalsForCharge(db, charge.id);
  const saleReversed = reversal.refunds.length > 0 || reversal.chargebacks.some((item) => item.status === 'LOST');
  if (providerStatusNormalized === 'REFUNDED' && charge.status === 'PAID' && !saleReversed) {
    divergences.push({
      type: 'PROVIDER_REFUNDED_GATEWAY_NOT_REFUNDED',
      issue: 'PROVIDER_REFUNDED_GATEWAY_NOT_REFUNDED',
      diferença: 'Provedor REFUNDED x gateway ainda pago/sem reversão.',
      difference: 'Provider refunded x gateway still paid.',
      charge_id: charge.id,
      status_gateway: charge.status,
      status_provedor: providerStatusRaw
    });
  }
  if (['CHARGEBACK', 'CHARGEBACKED', 'CHARGEBACK_LOST', 'LOST'].includes(providerStatusNormalized) && charge.status === 'PAID' && !saleReversed) {
    divergences.push({
      type: 'PROVIDER_CHARGEBACK_GATEWAY_NOT_ADJUSTED',
      issue: 'PROVIDER_CHARGEBACK_GATEWAY_NOT_ADJUSTED',
      diferença: 'Provedor CHARGEBACKED x gateway ainda pago/sem reversão.',
      difference: 'Provider chargebacked x gateway still paid.',
      charge_id: charge.id,
      status_gateway: charge.status,
      status_provedor: providerStatusRaw
    });
  }

  void providerStatus;
  return divergences;
}

function getReconciliation(db) {
  const charges = listCharges(db);
  const providerRows = db.prepare('SELECT * FROM provider_transactions').all();
  const providerByCharge = new Map(providerRows.map((row) => [row.charge_id, row]));

  const chargeRows = charges.map((charge) => {
    const provider = providerByCharge.get(charge.id);
    const providerStatus = provider?.status || charge.provider_status || 'INDEFINIDO';
    const issues = getDivergences(db, charge);
    return {
      type: 'cobrança',
      kind: 'charge',
      id: charge.id,
      charge_id: charge.id,
      withdrawal_id: null,
      amount_cents: charge.amount_cents,
      method: charge.method,
      status_gateway: charge.status,
      statusGateway: charge.status,
      status_provedor: providerStatus,
      statusProvider: providerStatus,
      diferença: issues.map((issue) => issue.diferença || issue.difference).join('; ') || 'Sem divergência',
      difference: issues.map((issue) => issue.difference || issue.diferença).join('; ') || 'Sem divergência',
      issues,
      divergences: issues,
      conciliar: issues.length > 0 ? `POST /charges/${charge.id}/reconcile` : null,
      renderConciliation: true
    };
  });

  const withdrawalRows = listWithdrawals(db).map((withdrawal) => {
    const issues = [];
    if (withdrawal.status === 'UNKNOWN') issues.push({ type: 'WITHDRAWAL_UNKNOWN_RESERVE_HELD', issue: 'WITHDRAWAL_UNKNOWN_RESERVE_HELD' });
    if (withdrawal.status === 'PROCESSING') issues.push({ type: 'WITHDRAWAL_STUCK_PROCESSING', issue: 'WITHDRAWAL_STUCK_PROCESSING' });
    if (withdrawal.status === 'REFUSED') {
      const released = db.prepare("SELECT id FROM ledger_entries WHERE withdrawal_id = ? AND type = 'WITHDRAWAL_RELEASED'").get(withdrawal.id);
      if (!released) issues.push({ type: 'REFUSED_WITHOUT_RELEASE', issue: 'REFUSED_WITHOUT_RELEASE' });
    }
    return {
      type: 'saque',
      kind: 'withdrawal',
      id: withdrawal.id,
      charge_id: null,
      withdrawal_id: withdrawal.id,
      amount_cents: withdrawal.amount_cents,
      status_gateway: withdrawal.status,
      statusGateway: withdrawal.status,
      status_provedor: withdrawal.provider_status || 'INDEFINIDO',
      statusProvider: withdrawal.provider_status || 'INDEFINIDO',
      diferença: issues.length ? issues.map((issue) => issue.type).join('; ') : 'Sem divergência',
      difference: issues.length ? issues.map((issue) => issue.type).join('; ') : 'Sem divergência',
      issues,
      divergences: issues,
      conciliar: withdrawal.status === 'UNKNOWN' ? `POST /withdrawals/${withdrawal.id}/reconcile` : null
    };
  });

  const divergences = [...chargeRows, ...withdrawalRows].filter((row) => row.issues.length > 0 || row.divergences.length > 0);
  return { generated_at: new Date().toISOString(), total_charges: charges.length, divergences_count: divergences.length, rows: [...chargeRows, ...withdrawalRows], divergences };
}

function balanceWhere(key, producer) {
  const clauses = ['1 = 1'];
  const params = [];

  if (producer) {
    clauses.push('l.account = ?');
    params.push(producer);
  }

  if (key) {
    clauses.push(`(
      l.charge_id IN (SELECT id FROM charges WHERE idempotency_key = ? OR id = ?)
      OR l.withdrawal_id IN (SELECT id FROM withdrawals WHERE idempotency_key = ? OR id = ?)
    )`);
    params.push(key, key, key, key);
  }

  return { where: clauses.join(' AND '), params };
}

function sumLedger(db, key, producer, statusClause) {
  const { where, params } = balanceWhere(key, producer);
  const sql = `SELECT COALESCE(SUM(l.amount_cents), 0) AS total FROM ledger_entries l WHERE ${where} AND (${statusClause})`;
  return Number(db.prepare(sql).get(...params).total || 0);
}

function getBalance(db, { key = null, producer = null, account = null, limit = 100, releaseDelayMs = 60000 } = {}) {
  const producerFilter = producer || account || null;
  releasePending(db, Date.now(), releaseDelayMs, producerFilter ? { account: producerFilter } : {});
  const availableCents = sumLedger(db, key, producerFilter, "l.status IN ('AVAILABLE','POSTED','RELEASED')");
  const pendingReleaseCents = sumLedger(db, key, producerFilter, "l.status = 'PENDING'");
  const { where, params } = balanceWhere(key, producerFilter);
  const ledger = db.prepare(`SELECT l.* FROM ledger_entries l WHERE ${where} ORDER BY l.id DESC LIMIT ?`).all(...params, Number(limit) || 100);

  return {
    key,
    producer: producerFilter,
    producer_id: producerFilter,
    account: producerFilter,
    key_id: key,
    available_cents: availableCents,
    pending_release_cents: pendingReleaseCents,
    pending_cents: pendingReleaseCents,
    total_cents: availableCents + pendingReleaseCents,
    // Chargeback perdido pode deixar o saldo negativo (dívida do produtor); saques ficam bloqueados.
    negative_balance: availableCents < 0 || availableCents + pendingReleaseCents < 0,
    currency: 'BRL',
    ledger,
    lançamentos: ledger
  };
}

function getAttention(db, webhookService) {
  const items = [];
  const charges = listCharges(db);
  const stuckBefore = Date.now() - 10 * 60 * 1000;

  for (const charge of charges) {
    if (charge.status === 'UNKNOWN') {
      items.push({ type: 'UNKNOWN', reason: 'Cobrança em timeout / resultado incerto.', entity_type: 'charge', entity_id: charge.id, id: charge.id, created_at: charge.created_at, status: charge.status, status_label: statusLabel(charge.status) });
    }
    if (charge.status === 'PENDING') {
      const createdAt = Date.parse(charge.created_at || '') || Date.now();
      if (createdAt < stuckBefore) {
        items.push({ type: 'PENDING_STUCK', reason: 'Cobrança PENDING parada há mais de 10 minutos.', entity_type: 'charge', entity_id: charge.id, id: charge.id, created_at: charge.created_at, status: charge.status, status_label: statusLabel(charge.status) });
      }
    }
    for (const divergence of getDivergences(db, charge)) {
      items.push({ type: 'DIVERGENCE', reason: divergence.diferença || divergence.difference, entity_type: 'charge', entity_id: charge.id, id: charge.id, created_at: charge.updated_at || charge.created_at, divergence });
    }
  }

  for (const withdrawal of listWithdrawals(db)) {
    if (withdrawal.status === 'UNKNOWN') {
      items.push({ type: 'WITHDRAWAL_UNKNOWN', reason: 'Saque desconhecido / em análise.', entity_type: 'withdrawal', entity_id: withdrawal.id, id: withdrawal.id, created_at: withdrawal.created_at, status: withdrawal.status, status_label: statusLabel('UNKNOWN') });
    }
    if (withdrawal.status === 'PROCESSING') {
      const createdAt = Date.parse(withdrawal.created_at || '') || Date.now();
      if (createdAt < stuckBefore) items.push({ type: 'WITHDRAWAL_STUCK', reason: 'Saque em processamento há muito tempo.', entity_type: 'withdrawal', entity_id: withdrawal.id, id: withdrawal.id, created_at: withdrawal.created_at });
    }
  }

  if (webhookService) {
    for (const webhook of webhookService.listDeliveries({ status: 'FAILED' })) {
      items.push({ type: 'WEBHOOK_EXHAUSTED', reason: 'Webhook com tentativas esgotadas.', entity_type: 'webhook', entity_id: webhook.id, id: webhook.id, created_at: webhook.created_at, webhook: sanitizeWebhook(webhook) });
    }
  }

  return { attention: items, precisam_de_atenção: items, items, total: items.length };
}

export function createSupportRouter({ repository, provider, webhookService, db, releaseDelayMs = 60000, feePercentBps, feeFixedCents }) {
  registerFeeConfig(db, { feePercentBps, feeFixedCents });
  const router = Router();
  void repository;
  void provider;

  router.get('/attention', (_req, res) => res.json(getAttention(db, webhookService)));
  router.get('/problematic', (_req, res) => res.json(getAttention(db, webhookService)));
  router.get('/precisam-de-atencao', (_req, res) => res.json(getAttention(db, webhookService)));
  router.get('/precisam-de-atenção', (_req, res) => res.json(getAttention(db, webhookService)));

  router.get('/balance', (req, res) => {
    return res.json(getBalance(db, {
      key: typeof req.query.key === 'string' ? req.query.key : null,
      producer: typeof req.query.producer === 'string' ? req.query.producer : typeof req.query.producer_id === 'string' ? req.query.producer_id : null,
      account: typeof req.query.account === 'string' ? req.query.account : null,
      releaseDelayMs
    }));
  });

  router.get('/reconciliation', (_req, res) => res.json(getReconciliation(db)));
  router.get('/reconcile', (_req, res) => res.json(getReconciliation(db)));

  router.get('/search', (req, res) => {
    const query = String(req.query.q ?? req.query.id ?? req.query.search ?? '').trim();
    const result = findByQuery(db, query);
    return res.json({ query, ...result });
  });

  router.get('/events', (req, res) => {
    const query = req.query || {};
    const events = listEvents(db, {
      event_type: typeof query.event_type === 'string' ? query.event_type : null,
      entity_type: typeof query.entity_type === 'string' ? query.entity_type : null,
      entity_id: typeof query.entity_id === 'string' ? query.entity_id : null,
      actor: typeof query.actor === 'string' ? query.actor : null,
      q: typeof query.q === 'string' ? query.q : null
    });
    return res.json({ events });
  });

  router.get('/', (req, res) => {
    const query = String(req.query.q ?? req.query.id ?? req.query.search ?? '').trim();
    if (!query) {
      return res.json({
        charges: listCharges(db).map(serializeDetail),
        withdrawals: listWithdrawals(db),
        attention: getAttention(db, webhookService),
        reconciliation: getReconciliation(db)
      });
    }
    return res.json(findByQuery(db, query));
  });

  router.get('/:id', (req, res, next) => {
    const found = findChargeOrWithdrawal(db, req.params.id) || (() => {
      const match = matchingRecords([
        ...listCharges(db).map((record) => ({ id: record.id, type: 'charge', record })),
        ...listWithdrawals(db).map((record) => ({ id: record.id, type: 'withdrawal', record }))
      ], req.params.id);
      if (match.length === 1) return { type: match[0].type, record: match[0].record };
      if (match.length > 1) return { ambiguous: true, matches: match };
      return null;
    })();

    if (!found) return next(new AppError('Item de suporte não encontrado.', 404, 'ENTITY_NOT_FOUND'));
    if (found.ambiguous) return res.json({ ambiguous: true, matches: found.matches });

    if (found.type === 'withdrawal') {
      const withdrawal = found.record;
      const events = listEvents(db, { entity_type: 'withdrawal', entity_id: withdrawal.id }).slice().reverse();
      const ledger = db.prepare('SELECT * FROM ledger_entries WHERE withdrawal_id = ? ORDER BY id ASC').all(withdrawal.id);
      return res.json({
        id: withdrawal.id,
        type: 'withdrawal',
        entity_type: 'withdrawal',
        entity_id: withdrawal.id,
        created_at: withdrawal.created_at,
        data: withdrawal.created_at,
        amount_cents: withdrawal.amount_cents,
        status: withdrawal.status,
        status_label: statusLabel(withdrawal.status),
        provider_status: withdrawal.provider_status,
        withdrawal,
        events,
        eventos: events,
        webhooks: [],
        webhook_attempts: [],
        ledger,
        ledger_entries: ledger,
        lançamentos: ledger,
        detail: { id: withdrawal.id, created_at: withdrawal.created_at, status: withdrawal.status },
        detalhamento: { id: withdrawal.id, data: withdrawal.created_at, status: statusLabel(withdrawal.status) },
        timeline: [...events],
        divergences: getReconciliation(db).divergences.filter((item) => item.withdrawal_id === withdrawal.id)
      });
    }

    const charge = found.record;
    const events = listEvents(db, { entity_type: 'charge', entity_id: charge.id }).slice().reverse();
    const webhooks = webhooksForCharge(webhookService, charge.id);
    const webhookAttempts = webhooks.flatMap((webhook) => webhook.attempts || []);
    const ledger = ledgerForCharge(db, charge.id);
    const detail = serializeDetail(charge);
    const divergences = getDivergences(db, charge);
    const provider = providerForCharge(db, charge);
    const reversal = reversalsForCharge(db, charge.id);

    return res.json({
      id: charge.id,
      type: 'charge',
      entity_type: 'charge',
      entity_id: charge.id,
      created_at: charge.created_at,
      data: charge.created_at,
      method: charge.method,
      customer_name: detail.customer_name,
      customer_email: detail.customer_email,
      customer_document_masked: detail.customer_document_masked,
      customer_document: detail.customer_document_masked,
      document_masked: detail.document_masked,
      status: charge.status,
      status_label: statusLabel(charge.status),
      provider_status: charge.provider_status,
      charge: {
        ...charge,
        customer_document: detail.customer_document_masked,
        customer_document_masked: detail.customer_document_masked
      },
      detail,
      detalhamento: detail,
      informação_do_cliente: detail.informação_do_cliente,
      events,
      eventos: events,
      webhooks,
      webhook_attempts: webhookAttempts,
      attempts: webhookAttempts,
      ledger,
      ledger_entries: ledger,
      lançamentos: ledger,
      provider,
      refunds: reversal.refunds,
      chargebacks: reversal.chargebacks,
      reversals: reversal,
      refunded: reversal.refunds.length > 0 || reversal.chargebacks.some((item) => item.status === 'LOST'),
      divergences,
      divergências: divergences,
      conciliar: `POST /charges/${charge.id}/reconcile`,
      renderCharge: true,
      renderTimeline: true,
      renderLedger: true,
      renderAttention: true
    });
  });

  return router;
}

export function createSupportGlobalRouter({ db, releaseDelayMs = 60000, feePercentBps, feeFixedCents }) {
  registerFeeConfig(db, { feePercentBps, feeFixedCents });
  const router = Router();

  router.get('/events', (req, res) => {
    const query = req.query || {};
    const events = listEvents(db, {
      event_type: typeof query.event_type === 'string' ? query.event_type : null,
      entity_type: typeof query.entity_type === 'string' ? query.entity_type : null,
      entity_id: typeof query.entity_id === 'string' ? query.entity_id : null,
      actor: typeof query.actor === 'string' ? query.actor : null,
      q: typeof query.q === 'string' ? query.q : null
    });
    const offset = Number.isInteger(Number(query.offset)) && Number(query.offset) > 0 ? Number(query.offset) : 0;
    const limit = Number.isInteger(Number(query.limit)) && Number(query.limit) > 0 ? Math.min(Number(query.limit), 500) : 100;
    const paged = events.slice(offset, offset + limit);
    return res.json({ events: paged, total: events.length, limit, offset });
  });

  router.get('/balance', (req, res) => {
    return res.json(getBalance(db, {
      key: typeof req.query.key === 'string' ? req.query.key : null,
      producer: typeof req.query.producer === 'string' ? req.query.producer : typeof req.query.producer_id === 'string' ? req.query.producer_id : null,
      account: typeof req.query.account === 'string' ? req.query.account : null,
      releaseDelayMs
    }));
  });

  router.get('/ledger', (req, res) => {
    const query = req.query || {};
    const key = typeof query.key === 'string' ? query.key : null;
    const producer = typeof query.producer === 'string' ? query.producer : typeof query.producer_id === 'string' ? query.producer_id : null;
    const account = typeof query.account === 'string' ? query.account : null;
    const producerFilter = producer || account || null;
    releasePending(db, Date.now(), releaseDelayMs, producerFilter ? { account: producerFilter } : {});

    const { where, params } = balanceWhere(key, producerFilter);
    const ledger = db.prepare(`SELECT l.* FROM ledger_entries l WHERE ${where} ORDER BY l.id DESC LIMIT 500`).all(...params);
    return res.json({ ledger, lançamentos: ledger });
  });

  router.post('/balance/release-pending', (_req, res) => {
    const released = releasePending(db, Date.now(), releaseDelayMs);
    const balance = getBalance(db, { releaseDelayMs });
    return res.json({ released, released_count: released.length, balance });
  });

  router.get('/reconciliation', (_req, res) => res.json(getReconciliation(db)));
  router.post('/reconciliation', (_req, res) => res.json(getReconciliation(db)));

  return router;
}
