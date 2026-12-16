import { AppError } from '../../middlewares/errorHandler.js';
import { generateId } from '../../utils/crypto.js';
import { withTransaction } from '../../database/db.js';
import { ChargeRepository } from '../charges/chargeRepository.js';
import { CHARGE_STATES } from '../charges/chargeStateMachine.js';
import { logEvent, nowIso } from '../support/eventLog.js';
import { postSaleAndFee } from '../ledger/ledger.js';
import { PROVIDER_ACTIONS } from './providerSchemas.js';
import { normalizeProviderWithdrawalStatus } from '../withdrawals/withdrawalRepository.js';

export const ACTION_METHOD = Object.freeze({
  pay_pix: 'pix',
  pay_pix_silent: 'pix',
  approve_card: 'card',
  decline_card: 'card'
});

const EVENT_TYPE_TO_STATE = Object.freeze({
  'payment.approved': CHARGE_STATES.PAID,
  'payment.declined': CHARGE_STATES.DECLINED,
  'payment.failed': CHARGE_STATES.FAILED,
  'payment.expired': CHARGE_STATES.EXPIRED
});

const EVENT_STATUS_TO_STATE = Object.freeze({
  CONFIRMED: CHARGE_STATES.PAID,
  DECLINED: CHARGE_STATES.DECLINED,
  FAILED: CHARGE_STATES.FAILED,
  EXPIRED: CHARGE_STATES.EXPIRED
});

export const ACTIVE_MODE_KEY = 'active_mode';
export const DEFAULT_ACTIVE_MODE = 'pay_pix';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class FakeProvider {
  constructor({ db, repository = null, timeoutMs = 6000, feePercentBps = 400, feeFixedCents = 50 } = {}) {
    this.db = db;
    this.repository = repository || new ChargeRepository(db);
    this.timeoutMs = timeoutMs;
    this.feePercentBps = feePercentBps;
    this.feeFixedCents = feeFixedCents;
  }

  findCharge(chargeId) {
    return this.db.prepare('SELECT * FROM charges WHERE id = ?').get(chargeId) || null;
  }

  getActiveMode() {
    const row = this.db.prepare('SELECT value FROM provider_config WHERE key = ?').get(ACTIVE_MODE_KEY);
    return row?.value || DEFAULT_ACTIVE_MODE;
  }

  setActiveMode(mode) {
    if (!PROVIDER_ACTIONS.includes(mode)) throw new AppError('Modo ativo do provedor inválido.', 422, 'VALIDATION_ERROR');
    this.db.prepare(`
      INSERT INTO provider_config (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(ACTIVE_MODE_KEY, mode);
    return this.getActiveMode();
  }

  ensureTransaction(charge, providerRef, action = null, status = 'PENDING') {
    const now = nowIso();
    this.db.prepare(`
      INSERT INTO provider_transactions (
        provider_ref, charge_id, idempotency_key, amount_cents, method, status,
        simulated_action, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(provider_ref) DO UPDATE SET
        simulated_action = COALESCE(excluded.simulated_action, provider_transactions.simulated_action),
        updated_at = excluded.updated_at
    `).run(
      providerRef,
      charge.id,
      charge.idempotency_key,
      charge.amount_cents,
      charge.method,
      status,
      action,
      now,
      now
    );

    this.db.prepare('UPDATE charges SET provider_ref = ?, updated_at = ? WHERE id = ?')
      .run(providerRef, now, charge.id);
  }

  setProviderStatus(providerRef, status) {
    this.db.prepare('UPDATE provider_transactions SET status = ?, updated_at = ? WHERE provider_ref = ?')
      .run(status, nowIso(), providerRef);
  }

  setProviderError(providerRef, status, errorMessage) {
    this.db.prepare(`
      UPDATE provider_transactions
      SET status = ?, updated_at = ?
      WHERE provider_ref = ?
    `).run(status, nowIso(), providerRef);

    const tx = this.getTransaction(providerRef);
    if (tx?.charge_id) {
      logEvent(this.db, {
        entityType: 'charge',
        entityId: tx.charge_id,
        eventType: status === 'ERROR_500' ? 'provider.error500' : 'provider.timeout',
        actor: 'fake-provider',
        summary: errorMessage,
        metadata: { provider_ref: providerRef, provider_status: status }
      });
    }
  }

  eventFor(charge, providerRef, eventType, status, extra = {}) {
    return {
      id: generateId('pev'),
      type: eventType,
      event_type: eventType,
      chargeId: charge.id,
      charge_id: charge.id,
      provider_ref: providerRef,
      amount_cents: charge.amount_cents,
      status,
      created_at: nowIso(),
      occurred_at: nowIso(),
      ...extra
    };
  }

  async simulate(chargeId, action) {
    const charge = this.findCharge(chargeId);
    if (!charge) throw new AppError('Cobrança não encontrada.', 404, 'CHARGE_NOT_FOUND');
    if (!PROVIDER_ACTIONS.includes(action)) throw new AppError('Ação do provedor inválida.', 422, 'VALIDATION_ERROR');

    // Cobrança já em estado final: o provedor não é alterado (evita provedor DECLINED x gateway PAID).
    if (['PAID', 'DECLINED', 'FAILED', 'EXPIRED'].includes(charge.status)) {
      logEvent(this.db, {
        entityType: 'charge',
        entityId: charge.id,
        eventType: 'provider.request.ignored',
        actor: 'gateway',
        summary: `Ação ${action} ignorada: cobrança já está ${charge.status}.`,
        metadata: { action, status: charge.status }
      });
      return { outcome: 'IGNORED_FINAL_STATE', provider_ref: charge.provider_ref ?? null };
    }

    const providerRef = charge.provider_ref || generateId('prov');
    this.ensureTransaction(charge, providerRef, action);

    logEvent(this.db, {
      entityType: 'charge',
      entityId: charge.id,
      eventType: 'provider.request',
      actor: 'gateway',
      summary: `Provedor falso chamado: ${action}`,
      metadata: { action, provider_ref: providerRef }
    });

    switch (action) {
      case 'approve_card':
        this.setProviderStatus(providerRef, 'CONFIRMED');
        return { outcome: 'CONFIRMED', provider_ref: providerRef, event: this.eventFor(charge, providerRef, 'payment.approved', 'CONFIRMED') };

      case 'decline_card':
        this.setProviderStatus(providerRef, 'DECLINED');
        return { outcome: 'DECLINED', provider_ref: providerRef, event: this.eventFor(charge, providerRef, 'payment.declined', 'DECLINED') };

      case 'pay_pix':
        this.setProviderStatus(providerRef, 'CONFIRMED');
        return { outcome: 'CONFIRMED', provider_ref: providerRef, event: this.eventFor(charge, providerRef, 'payment.approved', 'CONFIRMED') };

      case 'pay_pix_silent':
        this.setProviderStatus(providerRef, 'CONFIRMED');
        logEvent(this.db, {
          entityType: 'charge',
          entityId: charge.id,
          eventType: 'provider.silent',
          actor: 'fake-provider',
          summary: 'Banco recebeu no provedor; nenhum aviso ao gateway (Caso A).',
          metadata: { provider_ref: providerRef, provider_status: 'CONFIRMED' }
        });
        return { outcome: 'PROVIDER_CONFIRMED_GATEWAY_NOT_NOTIFIED', provider_ref: providerRef };

      case 'delay':
        await sleep(2000);
        this.setProviderStatus(providerRef, 'CONFIRMED');
        return { outcome: 'CONFIRMED_LATE', provider_ref: providerRef, event: this.eventFor(charge, providerRef, 'payment.approved', 'CONFIRMED') };

      case 'timeout':
        this.setProviderError(providerRef, 'UNKNOWN', 'Timeout do provedor; resultado incerto.');
        return { outcome: 'TIMEOUT', provider_ref: providerRef };

      case 'error500':
        this.setProviderError(providerRef, 'ERROR_500', 'Provedor retornou erro HTTP 500; resultado incerto.');
        return { outcome: 'ERROR_500', provider_ref: providerRef };

      default:
        return { outcome: 'NOOP', provider_ref: providerRef };
    }
  }

  applyProviderEvent(payload) {
    const providerEventId = payload.id || payload.provider_event_id || generateId('pev');
    const chargeId = payload.chargeId || payload.charge_id || null;
    const providerRef = payload.provider_ref || null;
    const eventType = payload.type || payload.event_type || 'provider.event';
    const status = payload.status || null;

    return withTransaction(this.db, () => {
      const existing = this.db.prepare('SELECT * FROM provider_events WHERE provider_event_id = ?').get(providerEventId);
      if (existing?.status === 'PROCESSED') return { duplicate: true, applied: false };

      const now = nowIso();
      if (!existing) {
        this.db.prepare(`
          INSERT INTO provider_events (
            provider_event_id, charge_id, provider_ref, event_type, status, payload, received_at
          ) VALUES (?, ?, ?, ?, 'RECEIVED', ?, ?)
        `).run(providerEventId, chargeId, providerRef, eventType, JSON.stringify(payload), now);
      } else {
        this.db.prepare("UPDATE provider_events SET status = 'RECEIVED' WHERE provider_event_id = ?").run(providerEventId);
      }

      const charge = (chargeId && this.repository.findById(chargeId)) ||
        (providerRef && this.db.prepare('SELECT * FROM charges WHERE provider_ref = ?').get(providerRef)) ||
        null;

      if (!charge) {
        this.db.prepare(`
          UPDATE provider_events SET status = 'FAILED', error_message = 'Cobrança não encontrada' WHERE provider_event_id = ?
        `).run(providerEventId);
        return { duplicate: false, applied: false };
      }

      const actualProviderRef = providerRef ?? charge.provider_ref ?? null;
      if (actualProviderRef) {
        this.db.prepare('UPDATE charges SET provider_ref = ?, updated_at = ? WHERE id = ?')
          .run(actualProviderRef, nowIso(), charge.id);
      }

      this.db.prepare("UPDATE provider_events SET status = 'PROCESSING' WHERE provider_event_id = ?").run(providerEventId);
      if (actualProviderRef) this.ensureTransaction(charge, actualProviderRef, null, 'PENDING');

      // Bug 3: type e status precisam concordar; se divergirem, o evento é rejeitado.
      const stateFromType = EVENT_TYPE_TO_STATE[eventType] ?? null;
      const stateFromStatus = EVENT_STATUS_TO_STATE[String(status ?? '').trim().toUpperCase()] ?? null;
      if (stateFromType && stateFromStatus && stateFromType !== stateFromStatus) {
        return this.rejectProviderEvent(providerEventId, charge, 'EVENT_TYPE_STATUS_CONFLICT',
          `Evento contraditório: type=${eventType} x status=${status}; nada aplicado.`);
      }

      // Bug 2: valor informado pelo provedor deve bater com o da cobrança.
      if (payload.amount_cents !== undefined && payload.amount_cents !== null
        && Number(payload.amount_cents) !== Number(charge.amount_cents)) {
        if (actualProviderRef) {
          this.db.prepare('UPDATE provider_transactions SET amount_cents = ?, updated_at = ? WHERE provider_ref = ?')
            .run(Number(payload.amount_cents), nowIso(), actualProviderRef);
        }
        return this.rejectProviderEvent(providerEventId, charge, 'AMOUNT_MISMATCH',
          `Valor do evento (${payload.amount_cents}) difere da cobrança (${charge.amount_cents}); nada aplicado.`);
      }

      const resolvedState = stateFromType || stateFromStatus;
      const providerSaysConfirmed = resolvedState === CHARGE_STATES.PAID;
      const providerSaysDeclined = resolvedState === CHARGE_STATES.DECLINED;
      const providerSaysFailed = resolvedState === CHARGE_STATES.FAILED;
      const providerSaysExpired = resolvedState === CHARGE_STATES.EXPIRED;

      let applied = false;
      let providerStatus = null;
      let target = null;
      let producerEvent = null;
      let summary = 'Evento sem mudança; sem efeito duplicado.';

      if (providerSaysConfirmed) {
        providerStatus = 'CONFIRMED';
        target = CHARGE_STATES.PAID;
        producerEvent = 'payment.approved';
        summary = 'Provedor confirmou pagamento (evento dedupe).';
      } else if (providerSaysDeclined) {
        providerStatus = 'DECLINED';
        target = CHARGE_STATES.DECLINED;
        producerEvent = 'payment.declined';
        summary = 'Provedor recusou pagamento (evento dedupe).';
      } else if (providerSaysFailed) {
        providerStatus = 'FAILED';
        target = CHARGE_STATES.FAILED;
        producerEvent = 'payment.failed';
        summary = 'Provedor reportou falha (evento dedupe); FAILED terminal.';
      } else if (providerSaysExpired) {
        providerStatus = 'EXPIRED';
        target = CHARGE_STATES.EXPIRED;
        producerEvent = 'payment.expired';
        summary = 'Provedor reportou expiração (evento dedupe); EXPIRED terminal.';
      }

      if (providerStatus && actualProviderRef) this.setProviderStatus(actualProviderRef, providerStatus);

      if (target && (charge.status === CHARGE_STATES.PENDING || charge.status === CHARGE_STATES.UNKNOWN)) {
        this.repository.transition(charge.id, target, {
          providerRef: actualProviderRef,
          providerStatus,
          eventType: 'provider.event',
          actor: 'fake-provider',
          summary,
          metadata: { provider_event_id: providerEventId },
          allowOnlyFromProviderCheck: true
        });
        if (target === CHARGE_STATES.PAID) {
          const paidCharge = this.repository.findById(charge.id);
          postSaleAndFee(this.db, paidCharge, { feePercentBps: this.feePercentBps, feeFixedCents: this.feeFixedCents });
        }
        applied = true;
      } else {
        logEvent(this.db, {
          entityType: 'charge',
          entityId: charge.id,
          eventType: 'provider.event.ignored',
          actor: 'fake-provider',
          summary,
          metadata: { provider_event_id: providerEventId }
        });
      }

      this.db.prepare(`
        UPDATE provider_events SET status = 'PROCESSED', processed_at = ? WHERE provider_event_id = ?
      `).run(nowIso(), providerEventId);

      return { duplicate: false, applied, producer_event: producerEvent, charge_id: charge.id };
    });
  }

  rejectProviderEvent(providerEventId, charge, code, message) {
    this.db.prepare("UPDATE provider_events SET status = 'FAILED', error_message = ? WHERE provider_event_id = ?")
      .run(code, providerEventId);
    logEvent(this.db, {
      entityType: 'charge',
      entityId: charge.id,
      eventType: 'provider.event.rejected',
      actor: 'fake-provider',
      summary: message,
      metadata: { provider_event_id: providerEventId, reason: code }
    });
    return { duplicate: false, applied: false, rejected: true, error: code, charge_id: charge.id };
  }

  getTransaction(ref) {
    return this.db.prepare('SELECT * FROM provider_transactions WHERE provider_ref = ?').get(ref) || null;
  }

  queryTransaction(ref) {
    return this.getTransaction(ref);
  }

  setWithdrawalOutcome(idempotencyKeyOrId, status) {
    const ref = String(idempotencyKeyOrId || '').trim();
    const withdrawal = this.db.prepare('SELECT * FROM withdrawals WHERE id = ? OR idempotency_key = ?').get(ref, ref) || null;
    if (!withdrawal) throw new AppError('Saque não encontrado.', 404, 'WITHDRAWAL_NOT_FOUND');
    const value = String(status ?? '').trim();
    const normalized = normalizeProviderWithdrawalStatus(value);
    if (!['COMPLETED', 'REFUSED', 'UNKNOWN', 'PROCESSING'].includes(normalized)) {
      throw new AppError('Resultado do saque inválido. Use CONCLUÍDO/COMPLETED, RECUSADO/REFUSED, UNKNOWN ou PROCESSING.', 422, 'VALIDATION_ERROR', { status });
    }
    this.db.prepare(`
      INSERT INTO provider_config (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(`withdrawal_provider_${withdrawal.idempotency_key}`, value);
    logEvent(this.db, {
      entityType: 'withdrawal',
      entityId: withdrawal.id,
      eventType: 'provider.withdrawal_outcome_set',
      actor: 'fake-provider',
      summary: `Provedor falso passou a responder ${value} para este saque; ainda precisa conciliar.`,
      metadata: { provider_status: value }
    });
    return this.queryWithdrawal(withdrawal.idempotency_key);
  }

  queryWithdrawal(idempotencyKey) {
    const key = String(idempotencyKey || '');
    const configuredRow = this.db.prepare('SELECT value FROM provider_config WHERE key = ?').get(`withdrawal_provider_${key}`);
    const withdrawal = this.db.prepare('SELECT * FROM withdrawals WHERE idempotency_key = ?').get(key) || null;
    const configuredStatus = configuredRow?.value || null;
    const currentStatus = withdrawal?.provider_status || withdrawal?.status || 'UNKNOWN';
    return {
      idempotency_key: key,
      key,
      status: configuredStatus || currentStatus,
      provider_status: configuredStatus || currentStatus,
      provider_ref: withdrawal?.provider_ref ?? null,
      provider_outcome: configuredStatus || currentStatus,
      found: Boolean(withdrawal || configuredStatus)
    };
  }
}
