import { generateId, signHmac } from '../../utils/crypto.js';
import { logEvent, nowIso } from '../support/eventLog.js';
import { getProducerConfig } from './producerConfig.js';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class WebhookService {
  constructor({ db, config = {} }) {
    this.db = db;
    this.config = config;
    this.maxAttempts = 3;
    this.retryDelaysMs = Array.isArray(config.webhookRetryDelaysMs) && config.webhookRetryDelaysMs.length
      ? config.webhookRetryDelaysMs
      : [2000, 4000];
    this.webhookTimeoutMs = config.webhookTimeoutMs ?? 5000;
  }

  async dispatch(charge, eventType, { eventId = null } = {}) {
    const producer = getProducerConfig(this.db, this.config);
    const payload = {
      event_id: eventId || generateId('evt'),
      event_type: eventType,
      charge_id: charge.id,
      amount_cents: charge.amount_cents,
      currency: charge.currency,
      method: charge.method,
      status: charge.status,
      provider_ref: charge.provider_ref ?? null,
      created_at: nowIso(),
      data: {
        customer: {
          name: charge.customer_name,
          email: charge.customer_email,
          document: charge.customer_document
        },
        description: charge.description ?? null,
        pix_code: charge.pix_code ?? null
      }
    };

    const rawBody = JSON.stringify(payload);
    const signature = signHmac(rawBody, producer.secret);
    const deliveryId = generateId('whd');
    const targetUrl = producer.url || this.config.defaultWebhookUrl;
    const now = nowIso();

    this.db.prepare(`
      INSERT INTO webhook_deliveries (
        id, event_id, charge_id, event_type, target_url, payload, signature,
        status, attempt_count, max_attempts, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', 0, 3, ?, ?)
    `).run(deliveryId, payload.event_id, charge.id, eventType, targetUrl, rawBody, signature, now, now);

    if (charge.id) {
      logEvent(this.db, {
        entityType: 'charge',
        entityId: charge.id,
        eventType: 'webhook.generated',
        actor: 'gateway',
        summary: `Webhook ${eventType} gerado`,
        metadata: { event_id: payload.event_id, target_url: targetUrl }
      });
    }

    if (this.config.webhookAsync) {
      // Entrega em segundo plano: a API responde sem esperar timeout/retries do produtor.
      this.deliver(deliveryId, 'AUTO').catch((error) => {
        logEvent(this.db, {
          entityType: 'charge', entityId: charge.id, eventType: 'webhook.delivery_error', actor: 'gateway',
          summary: `Falha inesperada na entrega em segundo plano: ${error.message}`, metadata: { delivery_id: deliveryId }
        });
      });
    } else {
      await this.deliver(deliveryId, 'AUTO');
    }
    return this.getDelivery(deliveryId);
  }

  async deliver(deliveryId, triggerType = 'AUTO', maxAttemptsOverride = null) {
    const delivery = this.getDelivery(deliveryId);
    if (!delivery) return null;
    const maxAttempts = maxAttemptsOverride ?? delivery.max_attempts ?? this.maxAttempts;

    for (let attempt = delivery.attempt_count + 1; attempt <= maxAttempts; attempt++) {
      const result = await this.performAttempt(delivery, attempt, triggerType);

      if (result.outcome === 'SUCCESS') {
        this.updateDelivery(deliveryId, { status: 'DELIVERED', attempt_count: attempt, last_http_status: result.httpStatus, last_error: null });
        return this.getDelivery(deliveryId);
      }

      this.updateDelivery(deliveryId, { attempt_count: attempt, last_http_status: result.httpStatus, last_error: result.errorMessage });

      if (attempt < maxAttempts) {
        const delayIndex = Math.min(attempt - 1, this.retryDelaysMs.length - 1);
        await sleep(this.retryDelaysMs[delayIndex] ?? 0);
      }
    }

    this.updateDelivery(deliveryId, { status: delivery.status === 'DELIVERED' ? 'DELIVERED' : 'FAILED' });
    if (delivery.charge_id) {
      logEvent(this.db, {
        entityType: 'charge',
        entityId: delivery.charge_id,
        eventType: 'webhook.failed',
        actor: 'gateway',
        summary: 'Webhook esgotou 3 tentativas',
        metadata: { event_id: delivery.event_id }
      });
    }
    return this.getDelivery(deliveryId);
  }

  async performAttempt(delivery, attemptNumber, triggerType) {
    const started = Date.now();
    let httpStatus = null;
    let responseBody = null;
    let redirectLocation = null;
    let outcome;
    let errorMessage = null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.webhookTimeoutMs);

    try {
      const response = await fetch(delivery.target_url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Signature': delivery.signature,
          'X-Event-Id': delivery.event_id,
          'X-Event-Type': delivery.event_type,
          'X-Attempt-Number': String(attemptNumber)
        },
        body: delivery.payload_json ?? JSON.stringify(delivery.payload),
        redirect: 'manual',
        signal: controller.signal
      });

      httpStatus = response.status;
      responseBody = await response.text();

      if (httpStatus >= 300 && httpStatus < 400) {
        outcome = 'REDIRECT_BLOCKED';
        redirectLocation = response.headers.get('location') || null;
        errorMessage = `Redirect HTTP ${httpStatus} não seguido por segurança.`;
      } else if (httpStatus >= 200 && httpStatus < 300) {
        outcome = 'SUCCESS';
      } else {
        outcome = 'HTTP_ERROR';
        errorMessage = `Produtor respondeu HTTP ${httpStatus}.`;
      }
    } catch (error) {
      if (error?.name === 'AbortError') {
        outcome = 'TIMEOUT';
        errorMessage = `Timeout ${this.webhookTimeoutMs}ms.`;
      } else {
        outcome = 'NETWORK_ERROR';
        errorMessage = error?.message || 'Erro de rede.';
      }
    } finally {
      clearTimeout(timer);
    }

    const durationMs = Date.now() - started;
    this.db.prepare(`
      INSERT INTO webhook_attempts (
        delivery_id, attempt_number, trigger_type, http_status, response_body,
        redirect_location, duration_ms, outcome, error_message, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      delivery.id,
      attemptNumber,
      triggerType,
      httpStatus,
      responseBody ? responseBody.slice(0, 2000) : null,
      redirectLocation,
      durationMs,
      outcome,
      errorMessage,
      nowIso()
    );

    if (delivery.charge_id) {
      logEvent(this.db, {
        entityType: 'charge',
        entityId: delivery.charge_id,
        eventType: outcome === 'SUCCESS' ? 'webhook.attempt.success' : 'webhook.attempt.failed',
        actor: 'gateway',
        summary: `${triggerType === 'MANUAL' ? `Webhook reenvio manual (envio nº ${attemptNumber})` : `Webhook tentativa ${attemptNumber}/${delivery.max_attempts}`} ${outcome}${httpStatus !== null ? ` HTTP ${httpStatus}` : ''}`,
        metadata: { event_id: delivery.event_id, attempt_number: attemptNumber, trigger_type: triggerType, http_status: httpStatus, outcome, redirect_location: redirectLocation }
      });
    }

    return { outcome, httpStatus, errorMessage };
  }

  async resend(deliveryId) {
    const delivery = this.getDelivery(deliveryId);
    if (!delivery) return null;

    // Envios manuais são contados à parte: attempt_count guarda só as automáticas (máx. 3).
    // O número do envio (X-Attempt-Number) continua a sequência de todas as tentativas.
    const nextAttempt = delivery.attempts.length + 1;
    const result = await this.performAttempt(delivery, nextAttempt, 'MANUAL');

    if (result.outcome === 'SUCCESS') {
      this.updateDelivery(deliveryId, { status: 'DELIVERED', last_http_status: result.httpStatus, last_error: null });
    } else {
      this.updateDelivery(deliveryId, {
        status: delivery.status === 'DELIVERED' ? 'DELIVERED' : 'FAILED',
        last_http_status: result.httpStatus,
        last_error: result.errorMessage
      });
    }

    return this.getDelivery(deliveryId);
  }

  updateDelivery(id, updates) {
    const current = this.db.prepare('SELECT * FROM webhook_deliveries WHERE id = ?').get(id);
    if (!current) return;

    const has = (key) => Object.prototype.hasOwnProperty.call(updates, key);
    this.db.prepare(`
      UPDATE webhook_deliveries
      SET status = ?, attempt_count = ?, last_http_status = ?, last_error = ?, updated_at = ?
      WHERE id = ?
    `).run(
      has('status') ? updates.status : current.status,
      has('attempt_count') ? updates.attempt_count : current.attempt_count,
      has('last_http_status') ? updates.last_http_status : current.last_http_status,
      has('last_error') ? updates.last_error : current.last_error,
      nowIso(),
      id
    );
  }

  getDelivery(id) {
    const delivery = this.db.prepare('SELECT * FROM webhook_deliveries WHERE id = ?').get(id);
    if (!delivery) return null;
    const attempts = this.db.prepare(`
      SELECT * FROM webhook_attempts WHERE delivery_id = ? ORDER BY attempt_number ASC, id ASC
    `).all(id);
    const manualAttemptCount = attempts.filter((attempt) => attempt.trigger_type === 'MANUAL').length;
    return {
      ...delivery,
      manual_attempt_count: manualAttemptCount,
      payload_json: delivery.payload,
      payload: JSON.parse(delivery.payload),
      attempts
    };
  }

  listDeliveries({ status = null, eventType = null, event_type = null } = {}) {
    const rows = this.db.prepare('SELECT id FROM webhook_deliveries ORDER BY created_at DESC LIMIT 200').all();
    let deliveries = rows.map((row) => this.getDelivery(row.id));
    const typeFilter = eventType || event_type;
    if (status) deliveries = deliveries.filter((delivery) => delivery.status === status);
    if (typeFilter) deliveries = deliveries.filter((delivery) => delivery.event_type === typeFilter);
    return deliveries;
  }
}
