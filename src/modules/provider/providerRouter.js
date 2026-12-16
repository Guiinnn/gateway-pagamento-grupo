import { Router } from 'express';
import { AppError } from '../../middlewares/errorHandler.js';
import { withTransaction } from '../../database/db.js';
import { CHARGE_STATES } from '../charges/chargeStateMachine.js';
import { postSaleAndFee } from '../ledger/ledger.js';
import { nowIso } from '../support/eventLog.js';
import { providerEventSchema, providerModeSchema, simulateSchema } from './providerSchemas.js';
import { ACTION_METHOD } from './fakeProvider.js';

async function notifyProducer(repository, webhookService, chargeId, eventType) {
  if (!webhookService || !chargeId) return;
  const charge = repository.findById(chargeId);
  if (charge) await webhookService.dispatch(charge, eventType);
}

export function createProviderRouter({ provider, repository, webhookService = null }) {
  const router = Router();

  router.get('/mode', (_req, res) => {
    const mode = provider.getActiveMode();
    return res.json({ mode, active_mode: mode });
  });

  function setMode(req, res, next) {
    try {
      const parsed = providerModeSchema.safeParse(req.body ?? {});
      if (!parsed.success) throw new AppError('Modo ativo inválido.', 422, 'VALIDATION_ERROR', parsed.error.issues);
      const mode = provider.setActiveMode(parsed.data.mode || parsed.data.active_mode);
      return res.json({ mode, active_mode: mode });
    } catch (error) {
      return next(error);
    }
  }

  router.post('/mode', setMode);
  router.put('/mode', setMode);

  router.post('/simulate', async (req, res, next) => {
    try {
      const body = req.body ?? {};
      const parsed = simulateSchema.safeParse({
        ...body,
        chargeId: body.chargeId ?? body.charge_id ?? body.id,
        action: body.action ?? provider.getActiveMode()
      });
      if (!parsed.success) throw new AppError('chargeId + action válidos são obrigatórios.', 422, 'VALIDATION_ERROR', parsed.error.issues);

      const chargeId = parsed.data.chargeId;
      const action = parsed.data.action;
      const charge = repository.findById(chargeId);
      if (!charge) throw new AppError('Cobrança não encontrada.', 404, 'CHARGE_NOT_FOUND');

      const requiredMethod = ACTION_METHOD[action];
      if (requiredMethod && charge.method !== requiredMethod) {
        const nome = (method) => (method === 'pix' ? 'Pix' : 'Cartão');
        throw new AppError(
          `A ação ${action} só vale para cobranças ${nome(requiredMethod)}; esta cobrança é ${nome(charge.method)}.`,
          422,
          'ACTION_METHOD_MISMATCH'
        );
      }

      const result = await provider.simulate(chargeId, action);
      let finalCharge = repository.findById(chargeId);

      if (result.outcome === 'CONFIRMED' || result.outcome === 'CONFIRMED_LATE') {
        if (result.event) {
          const applied = await provider.applyProviderEvent(result.event);
          if (applied.applied) await notifyProducer(repository, webhookService, chargeId, 'payment.approved');
        }
      } else if (result.outcome === 'DECLINED') {
        if (result.event) {
          const applied = await provider.applyProviderEvent(result.event);
          if (applied.applied) await notifyProducer(repository, webhookService, chargeId, 'payment.declined');
        }
      } else if (result.outcome === 'PROVIDER_CONFIRMED_GATEWAY_NOT_NOTIFIED') {
        if (finalCharge.status === CHARGE_STATES.PENDING) {
          repository.db.prepare(`
            UPDATE charges
            SET provider_ref = ?, provider_status = 'CONFIRMED', updated_at = ?
            WHERE id = ? AND status = 'PENDING'
          `).run(result.provider_ref ?? null, nowIso(), finalCharge.id);
        }
      } else if (result.outcome === 'TIMEOUT' || result.outcome === 'ERROR_500') {
        if (finalCharge.status === CHARGE_STATES.PENDING) {
          repository.transition(finalCharge.id, CHARGE_STATES.UNKNOWN, {
            providerRef: result.provider_ref,
            providerStatus: result.outcome,
            eventType: 'provider.response',
            summary: `Resultado incerto (${result.outcome}); não marcar como recusa; reconciliar.`,
            metadata: { provider_ref: result.provider_ref },
            allowOnlyFromProviderCheck: true
          });
        }
      }

      finalCharge = repository.findById(chargeId);
      return res.json({ outcome: result.outcome, provider_ref: result.provider_ref, charge: finalCharge });
    } catch (error) {
      return next(error);
    }
  });

  router.post('/events', async (req, res, next) => {
    try {
      const parsed = providerEventSchema.safeParse(req.body ?? {});
      if (!parsed.success) throw new AppError('Evento do provedor inválido.', 422, 'VALIDATION_ERROR', parsed.error.issues);
      const result = await provider.applyProviderEvent(parsed.data);
      if (result.applied && result.producer_event) {
        await notifyProducer(repository, webhookService, result.charge_id || parsed.data.chargeId || parsed.data.charge_id, result.producer_event);
      }
      return res.status(200).json({ received: true, ...result });
    } catch (error) {
      return next(error);
    }
  });

  // Define o que o provedor responde ao consultar um saque pela Idempotency-Key (Caso B).
  function setWithdrawalOutcome(req, res, next) {
    try {
      const body = req.body ?? {};
      const status = body.status ?? body.provider_status ?? body.outcome;
      const lookup = provider.setWithdrawalOutcome(req.params.key, status);
      return res.json({ provider_lookup: lookup });
    } catch (error) {
      return next(error);
    }
  }
  router.post('/withdrawals/:key', setWithdrawalOutcome);
  router.put('/withdrawals/:key', setWithdrawalOutcome);
  router.get('/withdrawals/:key', (req, res) => {
    const lookup = provider.queryWithdrawal(req.params.key);
    if (!lookup.found) {
      return res.status(404).json({ error: { code: 'WITHDRAWAL_NOT_FOUND', message: 'Saque não encontrado.', details: null } });
    }
    return res.json({ provider_lookup: lookup });
  });

  router.get('/transactions/:ref', (req, res) => {
    const transaction = provider.getTransaction(req.params.ref);
    if (!transaction) {
      return res.status(404).json({ error: { code: 'PROVIDER_TX_NOT_FOUND', message: 'Transação não encontrada.', details: null } });
    }
    return res.json({ transaction });
  });

  return router;
}

export function createReconcileRouter({ provider, repository, webhookService = null }) {
  const router = Router();

  router.post('/:id/reconcile', async (req, res, next) => {
    try {
      const charge = repository.findById(req.params.id);
      if (!charge) throw new AppError('Cobrança não encontrada.', 404, 'CHARGE_NOT_FOUND');

      if (TERMINAL_FOR_RECONCILE.has(charge.status)) {
        return res.json({ resolved: true, charge, provider: providerRefTransaction(charge, provider) });
      }

      if (charge.status !== CHARGE_STATES.PENDING && charge.status !== CHARGE_STATES.UNKNOWN) {
        return res.json({ resolved: false, message: `Sem resultado conclusivo do provedor (${charge.status}).`, charge });
      }

      const providerRef = charge.provider_ref;
      const transaction = providerRef ? provider.getTransaction(providerRef) : null;
      const providerStatus = transaction?.status;

      let target = null;
      if (providerStatus === 'CONFIRMED') target = CHARGE_STATES.PAID;
      else if (providerStatus === 'DECLINED') target = CHARGE_STATES.DECLINED;
      else if (providerStatus === 'FAILED') target = CHARGE_STATES.FAILED;
      else if (providerStatus === 'EXPIRED') target = CHARGE_STATES.EXPIRED;

      if (!target) {
        return res.status(200).json({
          resolved: false,
          message: `Sem resultado conclusivo do provedor (${providerStatus ?? 'INDEFINIDO'}).`,
          charge,
          provider: transaction
        });
      }

      const updated = withTransaction(repository.db, () => {
        const transitioned = repository.transition(charge.id, target, {
          providerRef,
          providerStatus,
          eventType: 'charge.reconciled',
          actor: 'support',
          summary: `Reconciliado com provedor: ${target}`,
          metadata: { provider_status: providerStatus },
          allowOnlyFromProviderCheck: true
        });

        if (target === CHARGE_STATES.PAID) {
          const paidCharge = repository.findById(charge.id) || transitioned;
          postSaleAndFee(repository.db, paidCharge, {
            feePercentBps: provider.feePercentBps ?? 400,
            feeFixedCents: provider.feeFixedCents ?? 50
          });
        }

        return transitioned;
      });

      const producerEvent = target === CHARGE_STATES.PAID
        ? 'payment.approved'
        : target === CHARGE_STATES.DECLINED
          ? 'payment.declined'
          : target === CHARGE_STATES.FAILED
            ? 'payment.failed'
            : 'payment.expired';
      await notifyProducer(repository, webhookService, charge.id, producerEvent);

      return res.json({ resolved: true, charge: repository.findById(charge.id) || updated, provider: transaction });
    } catch (error) {
      return next(error);
    }
  });

  return router;
}

const TERMINAL_FOR_RECONCILE = new Set([
  CHARGE_STATES.PAID,
  CHARGE_STATES.DECLINED,
  CHARGE_STATES.FAILED,
  CHARGE_STATES.EXPIRED
]);

function providerRefTransaction(charge, provider) {
  return charge.provider_ref ? provider.getTransaction(charge.provider_ref) : null;
}
