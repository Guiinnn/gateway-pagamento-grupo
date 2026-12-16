import { AppError } from '../../middlewares/errorHandler.js';
import { generateId } from '../../utils/crypto.js';
import { withTransaction } from '../../database/db.js';
import { logEvent, nowIso } from '../support/eventLog.js';

export const WITHDRAWAL_STATES = Object.freeze({
  PROCESSING: 'PROCESSING',
  COMPLETED: 'COMPLETED',
  REFUSED: 'REFUSED',
  UNKNOWN: 'UNKNOWN'
});

function getAvailableCents(db, account = 'producer') {
  const row = db.prepare(`
    SELECT COALESCE(SUM(amount_cents), 0) AS total
    FROM ledger_entries
    WHERE account = ? AND status IN ('AVAILABLE','POSTED','RELEASED')
  `).get(account);
  return Number(row?.total || 0);
}

function insertLedger(db, { withdrawalId, type, amountCents, status = 'POSTED', memo, createdAt = nowIso() }) {
  const result = db.prepare(`
    INSERT INTO ledger_entries (charge_id, withdrawal_id, type, account, amount_cents, status, memo, created_at, release_of)
    VALUES (NULL, ?, ?, 'producer', ?, ?, ?, ?, NULL)
  `).run(withdrawalId, type, amountCents, status, memo, createdAt);
  return Number(result.lastInsertRowid);
}

export class WithdrawalRepository {
  constructor(db) {
    this.db = db;
  }

  findById(id) {
    return this.db.prepare('SELECT * FROM withdrawals WHERE id = ?').get(id) || null;
  }

  findByIdempotencyKey(key) {
    return this.db.prepare('SELECT * FROM withdrawals WHERE idempotency_key = ?').get(key) || null;
  }

  list(limit = 100) {
    const safeLimit = Number.isInteger(Number(limit)) && Number(limit) > 0 ? Math.min(Number(limit), 500) : 100;
    return this.db.prepare(`
      SELECT * FROM withdrawals
      ORDER BY created_at DESC, rowid DESC
      LIMIT ?
    `).all(safeLimit);
  }

  createWithReserve(data) {
    return withTransaction(this.db, () => {
      const foreignScope = this.db.prepare(
        "SELECT scope FROM idempotency_keys WHERE key = ? AND scope <> 'withdrawal'"
      ).get(data.idempotencyKey);
      if (foreignScope) {
        throw new AppError('Idempotency-Key já usada em outro tipo de operação.', 409, 'IDEMPOTENCY_KEY_CONFLICT');
      }

      const existing = this.findByIdempotencyKey(data.idempotencyKey);
      if (existing) {
        if (existing.body_hash !== data.bodyHash) {
          throw new AppError('Idempotency-Key já usada com corpo diferente.', 409, 'IDEMPOTENCY_KEY_CONFLICT');
        }
        return { replayed: true, withdrawal: existing };
      }

      const amountCents = Number(data.amountCents);
      if (!Number.isInteger(amountCents) || amountCents <= 0) throw new AppError('Valor do saque inválido.', 422, 'VALIDATION_ERROR');
      const currency = data.currency || 'BRL';
      if (currency !== 'BRL') throw new AppError('Moeda inválida; apenas BRL.', 422, 'VALIDATION_ERROR');

      const availableCents = getAvailableCents(this.db);
      if (availableCents < amountCents) {
        throw new AppError('Saldo disponível insuficiente.', 422, 'INSUFFICIENT_FUNDS', { available_cents: availableCents, amount_cents: amountCents });
      }

      const id = generateId('wdr');
      const now = nowIso();
      this.db.prepare(`
        INSERT INTO withdrawals (
          id, idempotency_key, body_hash, amount_cents, currency, status,
          provider_ref, provider_status, error_message, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'PROCESSING', NULL, 'PROCESSING', NULL, ?, ?)
      `).run(id, data.idempotencyKey, data.bodyHash, amountCents, currency, now, now);

      const ledgerId = insertLedger(this.db, {
        withdrawalId: id,
        type: 'WITHDRAWAL_RESERVE',
        amountCents: -amountCents,
        memo: `Reserva saque ${id}`,
        createdAt: now
      });

      this.db.prepare(`
        INSERT INTO idempotency_keys (key, scope, body_hash, resource_id, response_status, response_body, created_at)
        VALUES (?, 'withdrawal', ?, ?, 201, NULL, ?)
        ON CONFLICT(key) DO NOTHING
      `).run(data.idempotencyKey, data.bodyHash, id, now);

      logEvent(this.db, {
        entityType: 'withdrawal',
        entityId: id,
        eventType: 'withdrawal.created',
        actor: 'gateway',
        fromStatus: null,
        toStatus: WITHDRAWAL_STATES.PROCESSING,
        summary: `Saque criado ${amountCents} centavos; reserva feita`,
        metadata: { amount_cents: amountCents, idempotency_key: data.idempotencyKey }
      });
      logEvent(this.db, {
        entityType: 'withdrawal',
        entityId: id,
        eventType: 'withdrawal.reserve',
        actor: 'gateway',
        summary: `Lançamento WITHDRAWAL_RESERVE -${amountCents}`,
        metadata: { ledger_id: ledgerId, amount_cents: amountCents }
      });

      return { replayed: false, withdrawal: this.findById(id) };
    });
  }

  complete(id, { providerStatus = 'COMPLETED', providerRef = null, eventType = 'withdrawal.completed', actor = 'gateway', summary = null } = {}) {
    return withTransaction(this.db, () => {
      const current = this.findById(id);
      if (!current) throw new AppError('Saque não encontrado.', 404, 'WITHDRAWAL_NOT_FOUND');
      if (current.status === WITHDRAWAL_STATES.COMPLETED) return current;
      if (current.status !== WITHDRAWAL_STATES.PROCESSING && current.status !== WITHDRAWAL_STATES.UNKNOWN) {
        throw new AppError(`Saque não pode concluir a partir de ${current.status}.`, 409, 'INVALID_WITHDRAWAL_TRANSITION');
      }

      const now = nowIso();
      this.db.prepare(`
        UPDATE withdrawals
        SET status = 'COMPLETED', provider_status = ?, provider_ref = COALESCE(?, provider_ref), error_message = NULL, updated_at = ?
        WHERE id = ?
      `).run(providerStatus || 'COMPLETED', providerRef, now, id);

      logEvent(this.db, {
        entityType: 'withdrawal',
        entityId: id,
        eventType,
        actor,
        fromStatus: current.status,
        toStatus: WITHDRAWAL_STATES.COMPLETED,
        summary: summary || 'Saque concluído; reserva permanece como débito.',
        metadata: { provider_status: providerStatus }
      });
      return this.findById(id);
    });
  }

  refuse(id, { providerStatus = 'REFUSED', providerRef = null, errorMessage = null, eventType = 'withdrawal.refused', actor = 'gateway', summary = null } = {}) {
    return withTransaction(this.db, () => {
      const current = this.findById(id);
      if (!current) throw new AppError('Saque não encontrado.', 404, 'WITHDRAWAL_NOT_FOUND');
      if (current.status === WITHDRAWAL_STATES.REFUSED) return current;
      if (current.status !== WITHDRAWAL_STATES.PROCESSING && current.status !== WITHDRAWAL_STATES.UNKNOWN) {
        throw new AppError(`Saque não pode recusar a partir de ${current.status}.`, 409, 'INVALID_WITHDRAWAL_TRANSITION');
      }

      const alreadyReleased = this.db.prepare("SELECT id FROM ledger_entries WHERE withdrawal_id = ? AND type = 'WITHDRAWAL_RELEASED'").get(id);
      const amountCents = Number(current.amount_cents);
      const releaseId = alreadyReleased ? null : insertLedger(this.db, {
        withdrawalId: id,
        type: 'WITHDRAWAL_RELEASED',
        amountCents,
        memo: `Devolução reserva saque ${id}`,
        createdAt: nowIso()
      });

      const now = nowIso();
      this.db.prepare(`
        UPDATE withdrawals
        SET status = 'REFUSED', provider_status = ?, provider_ref = COALESCE(?, provider_ref), error_message = ?, updated_at = ?
        WHERE id = ?
      `).run(providerStatus || 'REFUSED', providerRef, errorMessage, now, id);

      logEvent(this.db, {
        entityType: 'withdrawal',
        entityId: id,
        eventType,
        actor,
        fromStatus: current.status,
        toStatus: WITHDRAWAL_STATES.REFUSED,
        summary: summary || 'Saque recusado; reserva devolvida.',
        metadata: { release_ledger_id: releaseId, provider_status: providerStatus }
      });
      return this.findById(id);
    });
  }

  markUnknown(id, { providerStatus = 'UNKNOWN', providerRef = null, errorMessage = null, eventType = 'withdrawal.unknown', actor = 'gateway', summary = null } = {}) {
    return withTransaction(this.db, () => {
      const current = this.findById(id);
      if (!current) throw new AppError('Saque não encontrado.', 404, 'WITHDRAWAL_NOT_FOUND');
      if (current.status === WITHDRAWAL_STATES.UNKNOWN) return current;
      if (current.status !== WITHDRAWAL_STATES.PROCESSING) {
        throw new AppError(`Saque não pode ficar UNKNOWN a partir de ${current.status}.`, 409, 'INVALID_WITHDRAWAL_TRANSITION');
      }

      const now = nowIso();
      this.db.prepare(`
        UPDATE withdrawals
        SET status = 'UNKNOWN', provider_status = ?, provider_ref = COALESCE(?, provider_ref), error_message = ?, updated_at = ?
        WHERE id = ?
      `).run(providerStatus || 'UNKNOWN', providerRef, errorMessage, now, id);

      logEvent(this.db, {
        entityType: 'withdrawal',
        entityId: id,
        eventType,
        actor,
        fromStatus: current.status,
        toStatus: WITHDRAWAL_STATES.UNKNOWN,
        summary: summary || 'Resultado incerto; reserva mantida; não devolver saldo até consultar provedor.',
        metadata: { provider_status: providerStatus }
      });
      return this.findById(id);
    });
  }

  reconcile(id, providerStatus, { actor = 'support', metadata = null } = {}) {
    const current = this.findById(id);
    if (!current) throw new AppError('Saque não encontrado.', 404, 'WITHDRAWAL_NOT_FOUND');
    if (current.status === WITHDRAWAL_STATES.COMPLETED || current.status === WITHDRAWAL_STATES.REFUSED) return { reconciled: false, withdrawal: current };
    if (current.status !== WITHDRAWAL_STATES.UNKNOWN && current.status !== WITHDRAWAL_STATES.PROCESSING) return { reconciled: false, withdrawal: current };

    const normalized = normalizeProviderWithdrawalStatus(providerStatus);
    if (normalized === WITHDRAWAL_STATES.COMPLETED) {
      const withdrawal = this.complete(id, { providerStatus, eventType: 'withdrawal.reconciled', actor, summary: 'Consulta ao provedor confirmou CONCLUÍDO; reserva permanece.', providerRef: current.provider_ref });
      logReconcile(this.db, id, current.status, withdrawal.status, providerStatus, metadata);
      return { reconciled: true, withdrawal };
    }
    if (normalized === WITHDRAWAL_STATES.REFUSED) {
      const withdrawal = this.refuse(id, { providerStatus, eventType: 'withdrawal.reconciled', actor, summary: 'Consulta ao provedor confirmou RECUSA; reserva devolvida.', providerRef: current.provider_ref });
      logReconcile(this.db, id, current.status, withdrawal.status, providerStatus, metadata);
      return { reconciled: true, withdrawal };
    }

    logReconcile(this.db, id, current.status, current.status, providerStatus, metadata);
    return { reconciled: false, withdrawal: current };
  }
}

function logReconcile(db, id, fromStatus, toStatus, providerStatus, metadata = null) {
  logEvent(db, {
    entityType: 'withdrawal',
    entityId: id,
    eventType: 'withdrawal.reconcile_provider',
    actor: 'support',
    fromStatus,
    toStatus,
    summary: `Consulta provedor pela Idempotency-Key; status provedor ${providerStatus ?? 'INDEFINIDO'}.`,
    metadata
  });
}

export function normalizeProviderWithdrawalStatus(status) {
  const value = String(status ?? '').trim().toUpperCase();
  if (['COMPLETED', 'COMPLETE', 'CONCLUIDO', 'CONCLUÍDO', 'PAID', 'OK'].includes(value)) return WITHDRAWAL_STATES.COMPLETED;
  if (['REFUSED', 'REFUSA', 'RECUSA', 'RECUSADO', 'REJECTED', 'FAILED', 'FALHOU', 'DECLINED'].includes(value)) return WITHDRAWAL_STATES.REFUSED;
  if (['UNKNOWN', 'DESCONHECIDO', 'INDEFINIDO'].includes(value)) return WITHDRAWAL_STATES.UNKNOWN;
  if (['PROCESSING', 'PROCESSANDO', 'PENDING', 'PENDENTE'].includes(value)) return WITHDRAWAL_STATES.PROCESSING;
  return value || null;
}
