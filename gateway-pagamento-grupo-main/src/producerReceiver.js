import express from 'express';
import cors from 'cors';
import { generateId, verifyHmac } from './utils/crypto.js';
import { getProducerConfig } from './modules/webhooks/producerConfig.js';
import { logEvent, nowIso } from './modules/support/eventLog.js';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getSetting(db, key, fallback) {
  const row = db.prepare('SELECT value FROM producer_config WHERE key = ?').get(key);
  return row?.value ?? fallback;
}

function setSetting(db, key, value) {
  db.prepare(`
    INSERT INTO producer_config (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, String(value));
}

function partialKey(value) {
  if (!value) return null;
  const text = String(value);
  return text.length > 14 ? `${text.slice(0, 14)}…` : text;
}

function boolSetting(db, key, fallback = true) {
  const value = getSetting(db, key, fallback ? 'true' : 'false');
  return value !== 'false' && value !== '0' && value !== 'off';
}

function normalizeMode(value) {
  const raw = String(value || 'ok').trim().toLowerCase();
  if (raw === 'on') return 'ok';
  if (raw === 'off') return 'ok';
  if (raw === '500' || raw === 'error500' || raw === 'error_500' || raw === 'erro500' || raw === 'erro_500') return '500';
  if (raw === '301' || raw === '302' || raw === 'redirect301' || raw === 'redirect_301') return '301';
  if (raw === 'lento' || raw === 'slow') return 'lento';
  return raw === 'ok' || raw === '500' || raw === '301' || raw === 'lento' ? raw : 'ok';
}

function readReceiverMode(db) {
  return normalizeMode(getSetting(db, 'receiver_mode', 'ok'));
}

function receiverSnapshot(db) {
  return {
    online: boolSetting(db, 'receiver_online', true),
    mode: readReceiverMode(db),
    receiver_mode: readReceiverMode(db),
    redirect_target: getSetting(db, 'redirect_target', 'https://example.com/webhook'),
    slow_delay_ms: Number(getSetting(db, 'slow_delay_ms', '2500')) || 2500
  };
}

function setReceiverMode(db, modeValue) {
  const raw = String(modeValue || '').trim().toLowerCase();
  if (raw === 'off') {
    setSetting(db, 'receiver_online', 'false');
    setSetting(db, 'receiver_mode', 'ok');
    return;
  }
  if (raw === 'on') {
    setSetting(db, 'receiver_online', 'true');
    setSetting(db, 'receiver_mode', 'ok');
    return;
  }
  setSetting(db, 'receiver_mode', normalizeMode(raw));
}

function insertReceiverLog(db, meta, responseStatus, responseReturned) {
  db.prepare(`
    INSERT INTO receiver_logs (
      received_at, event_id, event_type, charge_id, x_signature,
      signature_valid, response_status, response_returned, attempt_number
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    meta.received_at || nowIso(),
    meta.event_id ?? null,
    meta.event_type ?? null,
    meta.charge_id ?? null,
    partialKey(meta.x_signature),
    meta.signature_valid ? 1 : 0,
    responseStatus,
    JSON.stringify(responseReturned ?? null),
    Number(meta.attempt_number) || 1
  );
}

function send(res, db, status, body, meta) {
  insertReceiverLog(db, meta, status, body);
  return res.status(status).json(body);
}

function parseJson(rawBody) {
  try {
    return JSON.parse(Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || '{}'));
  } catch {
    return {};
  }
}

export function createProducerReceiver({ db, config = {} } = {}) {
  const app = express();
  app.use(cors());

  app.get('/', (_req, res) => {
    return res.status(200).send('Receptor local do produtor AmploPay (POST /hook; POST /admin/mode; GET /logs).');
  });

  app.post('/hook', express.raw({ type: '*/*', limit: '1mb' }), async (req, res, next) => {
    try {
      const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body ?? '');
      const payload = parseJson(rawBody);
      const signatureHeader = req.get('X-Signature') || '';
      const eventId = req.get('X-Event-Id') || payload.event_id || payload.id || generateId('evt');
      const eventType = req.get('X-Event-Type') || payload.event_type || payload.type || null;
      const chargeId = payload.charge_id || payload.chargeId || null;
      const attemptNumber = Number(req.get('X-Attempt-Number') || payload.attempt_number || 1) || 1;
      const producer = getProducerConfig(db, {
        webhookSecret: config.webhookSecret,
        defaultWebhookUrl: config.defaultWebhookUrl
      });
      const signatureValid = verifyHmac(rawBody, signatureHeader, producer.secret || config.webhookSecret);
      const baseMeta = {
        received_at: nowIso(),
        event_id: eventId,
        event_type: eventType,
        charge_id: chargeId,
        x_signature: signatureHeader,
        signature_valid: signatureValid,
        attempt_number: attemptNumber
      };

      if (!signatureValid) {
        return send(res, db, 401, { received: false, error: 'Assinatura inválida.' }, baseMeta);
      }

      const alreadyProcessed = db.prepare('SELECT event_id FROM producer_received_events WHERE event_id = ?').get(eventId);
      if (alreadyProcessed) {
        return send(res, db, 200, { received: true, duplicate: true }, baseMeta);
      }

      const snapshot = receiverSnapshot(db);
      if (!snapshot.online) {
        return send(res, db, 503, { received: false, mode: snapshot.mode, online: false }, baseMeta);
      }

      if (snapshot.mode === '500') {
        return send(res, db, 500, { received: false, mode: snapshot.mode }, baseMeta);
      }

      if (snapshot.mode === '301') {
        res.set('Location', snapshot.redirect_target);
        return send(res, db, 301, { received: false, mode: snapshot.mode, location: snapshot.redirect_target }, baseMeta);
      }

      if (snapshot.mode === 'lento') {
        await sleep(snapshot.slow_delay_ms);
      }

      // Após a espera do modo lento outra tentativa pode ter registrado o mesmo evento:
      // INSERT OR IGNORE decide atomicamente quem processa; o outro recebe duplicate.
      const inserted = db.prepare(`
        INSERT OR IGNORE INTO producer_received_events (
          event_id, event_type, charge_id, signature_valid, payload, received_at
        ) VALUES (?, ?, ?, 1, ?, ?)
      `).run(eventId, eventType, chargeId, rawBody.toString('utf8'), baseMeta.received_at);
      if (Number(inserted.changes) === 0) {
        return send(res, db, 200, { received: true, duplicate: true }, baseMeta);
      }

      if (chargeId) {
        logEvent(db, {
          entityType: 'charge',
          entityId: chargeId,
          eventType: 'webhook.received',
          actor: 'producer',
          summary: `Receptor recebeu webhook ${eventType || ''}`.trim(),
          metadata: { event_id: eventId, attempt_number: attemptNumber }
        });
      }

      return send(res, db, 200, { received: true, duplicate: false }, baseMeta);
    } catch (error) {
      return next(error);
    }
  });

  app.use(express.json());

  app.get('/admin/mode', (_req, res) => res.json(receiverSnapshot(db)));
  app.get('/mode', (_req, res) => res.json(receiverSnapshot(db)));

  function setMode(req, res, next) {
    try {
      const body = req.body ?? {};
      if (body.online !== undefined) setSetting(db, 'receiver_online', body.online ? 'true' : 'false');
      if (body.mode !== undefined) setReceiverMode(db, body.mode);
      if (body.receiver_mode !== undefined) setReceiverMode(db, body.receiver_mode);
      if (body.redirect_target !== undefined) setSetting(db, 'redirect_target', body.redirect_target);
      if (body.slow_delay_ms !== undefined) setSetting(db, 'slow_delay_ms', String(Number(body.slow_delay_ms) || 2500));
      if (body.clear_events) {
        db.exec('DELETE FROM producer_received_events; DELETE FROM receiver_logs;');
      }
      if (body.reset_seen) db.exec('DELETE FROM producer_received_events;');
      return res.json(receiverSnapshot(db));
    } catch (error) {
      return next(error);
    }
  }

  app.post('/admin/mode', setMode);
  app.put('/admin/mode', setMode);

  app.get('/logs', (_req, res) => {
    const logs = db.prepare('SELECT * FROM receiver_logs ORDER BY id DESC LIMIT 200').all();
    return res.json({ logs });
  });

  app.get('/receiver-logs', (_req, res) => {
    const logs = db.prepare('SELECT * FROM receiver_logs ORDER BY id DESC LIMIT 200').all();
    return res.json({ logs });
  });

  app.use((error, _req, res, _next) => {
    return res.status(error.statusCode || 500).json({ error: { code: error.code || 'ERRO_INTERNO', message: error.message || 'Erro interno.' } });
  });

  return app;
}
