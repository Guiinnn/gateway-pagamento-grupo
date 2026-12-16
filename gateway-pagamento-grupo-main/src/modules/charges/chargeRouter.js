import { Router } from 'express';
import { AppError } from '../../middlewares/errorHandler.js';
import { generateId, hashBody } from '../../utils/crypto.js';
import { createChargeSchema } from './chargeSchemas.js';
import { serializeCharge } from './chargeRepository.js';
import { computeFee } from '../ledger/ledger.js';

export function createChargeRouter({ repository, feePercentBps = 400, feeFixedCents = 50 }) {
  const router = Router();

  router.post('/', (req, res, next) => {
    try {
      const providedKey = req.get('Idempotency-Key') ? String(req.get('Idempotency-Key')).trim() : '';
      const idempotencyKey = providedKey || generateId('idem');

      const parsed = createChargeSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError('Dados da cobrança inválidos.', 422, 'VALIDATION_ERROR', parsed.error.issues);
      }

      const data = parsed.data;

      // A taxa não pode consumir todo o valor: o líquido do produtor precisa ser positivo.
      const { feeTotal, netCents } = computeFee(data.amount_cents, { feePercentBps, feeFixedCents });
      if (netCents <= 0) {
        throw new AppError(
          `Valor muito baixo: a taxa (${feeTotal} centavos) consome todo o valor da cobrança.`,
          422,
          'AMOUNT_TOO_LOW',
          { amount_cents: data.amount_cents, fee_cents: feeTotal, min_amount_cents: feeTotal + 1 }
        );
      }

      const bodyHash = hashBody({
        amount_cents: data.amount_cents,
        currency: data.currency,
        method: data.method,
        customer: {
          name: data.customer.name,
          email: data.customer.email,
          document: data.customer.document
        },
        description: data.description ?? null
      });

      const { replayed, charge } = repository.createPending({
        idempotencyKey,
        bodyHash,
        amountCents: data.amount_cents,
        currency: data.currency,
        method: data.method,
        customer: data.customer,
        description: data.description
      });

      return res.status(replayed ? 200 : 201).json({ replayed, charge: serializeCharge(charge) });
    } catch (error) {
      return next(error);
    }
  });

  router.get('/', (req, res, next) => {
    try {
      const requestedLimit = Number(req.query.limit);
      const limit = Number.isInteger(requestedLimit) && requestedLimit > 0 ? requestedLimit : 100;
      return res.json({ charges: repository.list(limit).map(serializeCharge) });
    } catch (error) {
      return next(error);
    }
  });

  router.get('/:id', (req, res, next) => {
    try {
      const charge = repository.findById(req.params.id);
      if (!charge) throw new AppError('Cobrança não encontrada.', 404, 'CHARGE_NOT_FOUND');
      return res.json({ charge: serializeCharge(charge) });
    } catch (error) {
      return next(error);
    }
  });

  return router;
}
