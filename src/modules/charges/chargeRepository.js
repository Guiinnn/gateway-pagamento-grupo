import { AppError } from '../../middlewares/errorHandler.js';
import { generateId } from '../../utils/crypto.js';
import { withTransaction } from '../../database/db.js';
import { CHARGE_STATES, assertValidTransition } from './chargeStateMachine.js';
import { logEvent, nowIso } from '../support/eventLog.js';

export class ChargeRepository {
  constructor(db) {
    this.db = db;
  }

  findById(id) {
    return this.db.prepare('SELECT * FROM charges WHERE id = ?').get(id) || null;
  }

  findByIdempotencyKey(key) {
    return this.db.prepare('SELECT * FROM charges WHERE idempotency_key = ?').get(key) || null;
  }

  list(limit = 100) {
    const safeLimit = Number.isInteger(Number(limit)) && Number(limit) > 0 ? Math.min(Number(limit), 500) : 100;
    return this.db.prepare(`
      SELECT * FROM charges
      ORDER BY created_at DESC, rowid DESC
      LIMIT ?
    `).all(safeLimit);
  }

  createPending(data) {
    return withTransaction(this.db, () => {
      const foreignScope = this.db.prepare(
        "SELECT scope FROM idempotency_keys WHERE key = ? AND scope <> 'charge'"
      ).get(data.idempotencyKey);
      if (foreignScope) {
        throw new AppError('Idempotency-Key já usada em outro tipo de operação.', 409, 'IDEMPOTENCY_KEY_CONFLICT');
      }

      const existing = this.findByIdempotencyKey(data.idempotencyKey);
      if (existing) {
        if (existing.body_hash !== data.bodyHash) {
          throw new AppError('Idempotency-Key já usada com corpo diferente.', 409, 'IDEMPOTENCY_KEY_CONFLICT');
        }
        return { replayed: true, charge: existing };
      }

      const id = generateId('chg');
      const now = nowIso();
      const pixCode = data.method === 'pix' ? `00020126PIX.FICTICIO.AMPLOPAY.${id}` : null;

      this.db.prepare(`
        INSERT INTO charges (
          id, idempotency_key, body_hash, amount_cents, currency, method, status,
          customer_name, customer_email, customer_document, description, pix_code,
          provider_ref, provider_status, error_message, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?)
      `).run(
        id,
        data.idempotencyKey,
        data.bodyHash,
        data.amountCents,
        data.currency,
        data.method,
        CHARGE_STATES.PENDING,
        data.customer.name,
        data.customer.email,
        data.customer.document,
        data.description ?? null,
        pixCode,
        now,
        now
      );

      this.db.prepare(`
        INSERT INTO idempotency_keys (key, scope, body_hash, resource_id, response_status, response_body, created_at)
        VALUES (?, 'charge', ?, ?, 201, NULL, ?)
      `).run(data.idempotencyKey, data.bodyHash, id, now);

      logEvent(this.db, {
        entityType: 'charge',
        entityId: id,
        eventType: 'charge.created',
        actor: 'gateway',
        fromStatus: null,
        toStatus: CHARGE_STATES.PENDING,
        summary: `Cobrança criada (${data.method}) ${data.amountCents} centavos`,
        metadata: {
          idempotency_key: data.idempotencyKey,
          amount_cents: data.amountCents,
          method: data.method
        }
      });

      return { replayed: false, charge: this.findById(id) };
    });
  }

  transition(id, toStatus, {
    providerRef = null,
    providerStatus = null,
    errorMessage = null,
    eventType = 'charge.status_changed',
    actor = 'gateway',
    summary = null,
    metadata = null,
    allowOnlyFromProviderCheck = false
  } = {}) {
    return withTransaction(this.db, () => {
      const current = this.findById(id);
      if (!current) throw new AppError('Cobrança não encontrada.', 404, 'CHARGE_NOT_FOUND');

      if (current.status === CHARGE_STATES.UNKNOWN && !allowOnlyFromProviderCheck) {
        throw new AppError('UNKNOWN só sai por consulta ao provedor.', 409, 'UNKNOWN_REQUIRES_PROVIDER_CHECK');
      }

      assertValidTransition(current.status, toStatus);

      const now = nowIso();
      this.db.prepare(`
        UPDATE charges
        SET status = ?,
            provider_ref = COALESCE(?, provider_ref),
            provider_status = COALESCE(?, provider_status),
            error_message = ?,
            updated_at = ?
        WHERE id = ?
      `).run(toStatus, providerRef, providerStatus, errorMessage, now, id);

      logEvent(this.db, {
        entityType: 'charge',
        entityId: id,
        eventType,
        actor,
        fromStatus: current.status,
        toStatus,
        summary: summary || `${current.status} -> ${toStatus}`,
        metadata
      });

      return this.findById(id);
    });
  }
}

export function serializeCharge(charge) {
  if (!charge) return null;
  return {
    id: charge.id,
    idempotency_key: charge.idempotency_key,
    amount_cents: charge.amount_cents,
    currency: charge.currency,
    method: charge.method,
    status: charge.status,
    customer: {
      name: charge.customer_name,
      email: charge.customer_email,
      document: charge.customer_document
    },
    description: charge.description,
    pix_code: charge.pix_code,
    provider_ref: charge.provider_ref,
    provider_status: charge.provider_status,
    error_message: charge.error_message,
    created_at: charge.created_at,
    updated_at: charge.updated_at
  };
}
