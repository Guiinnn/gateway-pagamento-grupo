import { Router } from 'express';
import { z } from 'zod';
import { AppError } from '../../middlewares/errorHandler.js';
import { generateId, hashBody } from '../../utils/crypto.js';
import { releasePending } from '../ledger/ledger.js';

export const WITHDRAWAL_PROVIDER_ACTIONS = Object.freeze([
  'usar_modo_ativo',
  'ok',
  'recusa',
  'timeout',
  'erro500',
  'demora'
]);

const withdrawalSchema = z.object({
  amount_cents: z.number().int().positive(),
  currency: z.enum(['BRL']).default('BRL'),
  provider_action: z.string().trim().optional()
}).passthrough();

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function canonicalKey(value) {
  return String(value || '').trim().toLowerCase().replace(/\s+/g, '_').replace(/[-.]/g, '_');
}

function normalizeProviderAction(value) {
  const raw = value == null || value === '' ? 'usar_modo_ativo' : value;
  const key = canonicalKey(raw);
  const aliases = {
    usar_modo_ativo: 'usar_modo_ativo',
    using_active: 'usar_modo_ativo',
    default: 'usar_modo_ativo',
    active: 'usar_modo_ativo',
    ok: 'ok',
    concluido: 'ok',
    concluído: 'ok',
    completed: 'ok',
    paid: 'ok',
    recusa: 'recusa',
    recusado: 'recusa',
    refused: 'recusa',
    rejected: 'recusa',
    decline: 'recusa',
    declined: 'recusa',
    timeout: 'timeout',
    tempo_esgotado: 'timeout',
    erro500: 'erro500',
    erro_500: 'erro500',
    error500: 'erro500',
    error_500: 'erro500',
    erro_500_http: 'erro500',
    erro_500_no_provedor: 'erro500',
    erro_500_do_provedor: 'erro500',
    erro500_provedor: 'erro500',
    erro_500_provedor: 'erro500',
    erro_500_http_500: 'erro500',
    erro_500_500: 'erro500',
    '500': 'erro500',
    erro_500_500_ok: 'erro500',
    erro_500_ok: 'erro500',
    demora: 'demora',
    delay: 'demora',
    slow: 'demora',
    lento: 'demora',
    demora_ok: 'demora'
  };
  const normalized = aliases[key] || key;
  if (!WITHDRAWAL_PROVIDER_ACTIONS.includes(normalized)) {
    throw new AppError('Resposta do banco / provider_action inválida.', 422, 'VALIDATION_ERROR', { provider_action: raw });
  }
  return normalized;
}

function mapActiveProviderMode(provider) {
  const activeMode = provider?.getActiveMode ? provider.getActiveMode() : 'pay_pix';
  if (['pay_pix', 'approve_card', 'delay'].includes(activeMode)) return activeMode === 'delay' ? 'demora' : 'ok';
  if (activeMode === 'decline_card') return 'recusa';
  if (activeMode === 'timeout') return 'timeout';
  if (activeMode === 'error500') return 'erro500';
  if (activeMode === 'pay_pix_silent') {
    throw new AppError('Modo ativo pay_pix_silent não se aplica a saque.', 422, 'ACTION_METHOD_MISMATCH');
  }
  throw new AppError('Modo ativo do provedor não mapeia para saque.', 422, 'ACTION_METHOD_MISMATCH', { active_mode: activeMode });
}

function resolveProviderAction(rawValue, provider) {
  const normalized = normalizeProviderAction(rawValue);
  if (normalized !== 'usar_modo_ativo') return normalized;
  return mapActiveProviderMode(provider);
}

export function createWithdrawalRouter({ repository, provider = null, releaseDelayMs = 60000 }) {
  const router = Router();

  router.post('/', async (req, res, next) => {
    try {
      const providedKey = req.get('Idempotency-Key') ? String(req.get('Idempotency-Key')).trim() : '';
      const idempotencyKey = providedKey || generateId('idem');
      const body = req.body ?? {};
      const rawProviderAction = body.provider_action ?? body.provider_outcome ?? body.simulated_action ?? 'usar_modo_ativo';

      const parsed = withdrawalSchema.safeParse({
        amount_cents: body.amount_cents ?? body.amountCents,
        currency: body.currency || 'BRL',
        provider_action: typeof rawProviderAction === 'string' ? rawProviderAction : rawProviderAction
      });
      if (!parsed.success) throw new AppError('Dados do saque inválidos.', 422, 'VALIDATION_ERROR', parsed.error.issues);

      // Valida a escolha do provedor antes de reservar saldo.
      const providerAction = resolveProviderAction(rawProviderAction, provider);
      const bodyHash = hashBody({ amount_cents: parsed.data.amount_cents, currency: parsed.data.currency });

      // Libera pendentes vencidos sem criar dinheiro novo; recheck do saldo acontece em BEGIN IMMEDIATE.
      releasePending(repository.db, Date.now(), releaseDelayMs);

      const { replayed, withdrawal } = repository.createWithReserve({
        idempotencyKey,
        bodyHash,
        amountCents: parsed.data.amount_cents,
        currency: parsed.data.currency
      });

      if (replayed) return res.status(200).json({ replayed: true, withdrawal });

      // Simulação/provider responde para este pedido; modo ativo quando `provider_action` ausente.
      if (providerAction === 'ok') {
        const completed = repository.complete(withdrawal.id, { providerStatus: 'COMPLETED', providerRef: `fake_${withdrawal.id}` });
        return res.status(201).json({ replayed: false, withdrawal: completed, provider_response: 'ok', provider_action: providerAction });
      }

      if (providerAction === 'recusa') {
        const refused = repository.refuse(withdrawal.id, { providerStatus: 'REFUSED', errorMessage: 'Provedor recusou o saque.', providerRef: `fake_${withdrawal.id}` });
        return res.status(201).json({ replayed: false, withdrawal: refused, provider_response: 'recusa', provider_action: providerAction });
      }

      if (providerAction === 'timeout') {
        const unknown = repository.markUnknown(withdrawal.id, { providerStatus: 'TIMEOUT', errorMessage: 'Timeout ao chamar provedor; resultado incerto.', providerRef: `fake_${withdrawal.id}` });
        return res.status(201).json({ replayed: false, withdrawal: unknown, provider_response: 'timeout', provider_action: providerAction });
      }

      if (providerAction === 'erro500') {
        const unknown = repository.markUnknown(withdrawal.id, { providerStatus: 'ERROR_500', errorMessage: 'Provedor retornou erro 500; resultado incerto.', providerRef: `fake_${withdrawal.id}` });
        return res.status(201).json({ replayed: false, withdrawal: unknown, provider_response: 'erro500', provider_action: providerAction });
      }

      if (providerAction === 'demora') {
        await sleep(2000);
        const completed = repository.complete(withdrawal.id, { providerStatus: 'COMPLETED', providerRef: `fake_${withdrawal.id}` });
        return res.status(201).json({ replayed: false, withdrawal: completed, provider_response: 'demora→ok', provider_action: providerAction });
      }

      const unknown = repository.markUnknown(withdrawal.id, { providerStatus: 'UNKNOWN', errorMessage: 'Resultado incerto.' });
      return res.status(201).json({ replayed: false, withdrawal: unknown, provider_action: providerAction });
    } catch (error) {
      return next(error);
    }
  });

  router.get('/', (req, res, next) => {
    try {
      const requestedLimit = Number(req.query.limit);
      const limit = Number.isInteger(requestedLimit) && requestedLimit > 0 ? requestedLimit : 100;
      const status = typeof req.query.status === 'string' ? req.query.status : null;
      let withdrawals = repository.list(limit);
      if (status) withdrawals = withdrawals.filter((withdrawal) => withdrawal.status === status);
      return res.json({ withdrawals });
    } catch (error) { return next(error); }
  });

  router.get('/:id', (req, res, next) => {
    try {
      const withdrawal = repository.findById(req.params.id) || repository.findByIdempotencyKey(req.params.id);
      if (!withdrawal) throw new AppError('Saque não encontrado.', 404, 'WITHDRAWAL_NOT_FOUND');
      const ledger = repository.db.prepare('SELECT * FROM ledger_entries WHERE withdrawal_id = ? ORDER BY id ASC').all(withdrawal.id);
      const events = repository.db.prepare("SELECT * FROM event_log WHERE entity_type = 'withdrawal' AND entity_id = ? ORDER BY id ASC").all(withdrawal.id);
      const providerLookup = provider?.queryWithdrawal ? provider.queryWithdrawal(withdrawal.idempotency_key) : null;
      return res.json({ withdrawal, ledger, events, provider_lookup: providerLookup });
    } catch (error) { return next(error); }
  });

  router.post('/:id/reconcile', async (req, res, next) => {
    try {
      const withdrawal = repository.findById(req.params.id);
      if (!withdrawal) throw new AppError('Saque não encontrado.', 404, 'WITHDRAWAL_NOT_FOUND');
      if (!provider?.queryWithdrawal) throw new AppError('Provedor não permite consulta por chave.', 422, 'PROVIDER_QUERY_UNAVAILABLE');

      const providerInfo = await provider.queryWithdrawal(withdrawal.idempotency_key);
      const providerStatus = providerInfo?.status || providerInfo?.provider_status || providerInfo?.provider_outcome || providerInfo?.outcome || null;
      const result = repository.reconcile(withdrawal.id, providerStatus, {
        actor: 'support',
        metadata: { provider: providerInfo, idempotency_key: withdrawal.idempotency_key, query: 'Idempotency-Key' }
      });
      return res.json({ provider_status_seen: providerStatus, provider: providerInfo, ...result });
    } catch (error) { return next(error); }
  });

  return router;
}
