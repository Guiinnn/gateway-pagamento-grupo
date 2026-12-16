import { Router } from 'express';
import { z } from 'zod';
import { AppError } from '../../middlewares/errorHandler.js';
import { getProducerConfig, setProducerConfig } from './producerConfig.js';

const BLOCKED_HOSTS = new Set(['0.0.0.0', '169.254.169.254', 'metadata.google.internal', '[::]', '[::1]']);

// Só http/https, sem credenciais embutidas e sem destinos de metadados de nuvem / link-local.
function isSafeProducerUrl(value) {
  let parsed;
  try { parsed = new URL(value); } catch { return false; }
  if (!['http:', 'https:'].includes(parsed.protocol)) return false;
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase();
  if (BLOCKED_HOSTS.has(host) || host.startsWith('169.254.')) return false;
  return true;
}

const producerSchema = z.object({
  url: z.url('URL do produtor inválida.')
    .refine(isSafeProducerUrl, 'Use uma URL http(s) sem credenciais e fora de endereços link-local/metadados.')
    .optional(),
  secret: z.string().trim().min(1).optional()
}).passthrough().refine((body) => body.url !== undefined || body.secret !== undefined, {
  message: 'Informe url e/ou secret.'
});

function maskSecret(secret) {
  const value = String(secret ?? '');
  if (value.length <= 8) return '********';
  return `${value.slice(0, 4)}…${value.slice(-2)}`;
}

// O segredo HMAC nunca sai pela API: só uma versão mascarada.
function publicProducer(producer) {
  const { secret, ...rest } = producer;
  return { ...rest, secret_masked: maskSecret(secret), has_secret: Boolean(secret) };
}

export function createWebhookRouter({ webhookService, db, config = {} }) {
  const router = Router();

  router.get('/producer', (_req, res) => {
    return res.json({ producer: publicProducer(getProducerConfig(db, config)) });
  });

  router.put('/producer', (req, res, next) => {
    try {
      const parsed = producerSchema.safeParse(req.body ?? {});
      if (!parsed.success) throw new AppError('Dados do produtor inválidos.', 422, 'VALIDATION_ERROR', parsed.error.issues);
      const producer = setProducerConfig(db, parsed.data);
      return res.json({ producer: publicProducer(producer) });
    } catch (error) {
      return next(error);
    }
  });

  router.post('/producer', (req, res, next) => {
    try {
      const parsed = producerSchema.safeParse(req.body ?? {});
      if (!parsed.success) throw new AppError('Dados do produtor inválidos.', 422, 'VALIDATION_ERROR', parsed.error.issues);
      const producer = setProducerConfig(db, parsed.data);
      return res.json({ producer: publicProducer(producer) });
    } catch (error) {
      return next(error);
    }
  });

  router.get('/webhooks/deliveries', (req, res) => {
    const status = typeof req.query.status === 'string' ? req.query.status : null;
    const event_type = typeof req.query.event_type === 'string' ? req.query.event_type : null;
    return res.json({ webhooks: webhookService.listDeliveries({ status, event_type }) });
  });

  router.get('/webhooks/deliveries/:id', (req, res, next) => {
    const delivery = webhookService.getDelivery(req.params.id);
    if (!delivery) return next(new AppError('Webhook não encontrado.', 404, 'WEBHOOK_NOT_FOUND'));
    return res.json({ webhook: delivery });
  });

  router.post('/webhooks/deliveries/:id/resend', async (req, res, next) => {
    try {
      const delivery = await webhookService.resend(req.params.id);
      if (!delivery) throw new AppError('Webhook não encontrado.', 404, 'WEBHOOK_NOT_FOUND');
      return res.json({ webhook: delivery });
    } catch (error) {
      return next(error);
    }
  });

  router.post('/webhooks/resend', async (req, res, next) => {
    try {
      const deliveryId = req.body?.delivery_id || req.body?.deliveryId || req.body?.id;
      if (!deliveryId) throw new AppError('delivery_id obrigatório.', 422, 'VALIDATION_ERROR');
      const delivery = await webhookService.resend(String(deliveryId));
      if (!delivery) throw new AppError('Webhook não encontrado.', 404, 'WEBHOOK_NOT_FOUND');
      return res.json({ webhook: delivery });
    } catch (error) {
      return next(error);
    }
  });

  return router;
}
