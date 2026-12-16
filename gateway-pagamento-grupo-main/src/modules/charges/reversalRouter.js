import { Router } from 'express';
import { z } from 'zod';
import { withTransaction } from '../../database/db.js';
import { AppError } from '../../middlewares/errorHandler.js';
import { generateId, hashBody } from '../../utils/crypto.js';
import { reverseSaleAndFee } from '../ledger/ledger.js';
import { logEvent, nowIso } from '../support/eventLog.js';

const reasonSchema = z.string().trim().max(500).optional();
const refundSchema = z.object({ reason: reasonSchema }).passthrough();
const chargebackSchema = z.object({ reason: reasonSchema }).passthrough();
const resolveSchema = z.object({ result: z.enum(['WON', 'LOST']) }).passthrough();

function keyFrom(req, prefix) {
  const provided = req.get('Idempotency-Key') ? String(req.get('Idempotency-Key')).trim() : '';
  return provided || generateId(prefix);
}

function findCharge(db, id) {
  return db.prepare('SELECT * FROM charges WHERE id = ?').get(id) || null;
}

function findRefund(db, id) {
  return db.prepare('SELECT * FROM refunds WHERE id = ?').get(id) || null;
}

function findChargeback(db, id) {
  return db.prepare('SELECT * FROM chargebacks WHERE id = ?').get(id) || null;
}

function requirePaidCharge(db, id) {
  const charge = findCharge(db, id);
  if (!charge) throw new AppError('Cobrança não encontrada.', 404, 'CHARGE_NOT_FOUND');
  if (charge.status !== 'PAID') throw new AppError('Somente cobranças pagas (PAID) podem ser revertidas.', 422, 'CHARGE_NOT_PAID');
  return charge;
}

function checkBodyConflict(existing, bodyHash, field = 'body_hash') {
  if (existing[field] !== bodyHash) throw new AppError('Idempotency-Key já usada com corpo diferente.', 409, 'IDEMPOTENCY_KEY_CONFLICT');
}

function availableCents(db) {
  const row = db.prepare("SELECT COALESCE(SUM(amount_cents),0) AS total FROM ledger_entries WHERE account='producer' AND status IN ('AVAILABLE','POSTED','RELEASED')").get();
  return Number(row?.total || 0);
}

function checkRefundAvailableFunds(db, chargeId) {
  const credit = db.prepare("SELECT * FROM ledger_entries WHERE charge_id=? AND type='CREDIT_SALE' ORDER BY id LIMIT 1").get(chargeId);
  const fee = db.prepare("SELECT * FROM ledger_entries WHERE charge_id=? AND type='FEE' ORDER BY id LIMIT 1").get(chargeId);
  if (!credit) return;
  const released = db.prepare("SELECT id FROM ledger_entries WHERE type='RELEASE' AND release_of=?").get(credit.id);
  if (!released) return; // Reversão PENDING cancela saldo a liberar, sem exigir disponível.

  const originalNetCents = Number(credit.amount_cents || 0) + Number(fee?.amount_cents || 0);
  const currentlyAvailable = availableCents(db);
  if (currentlyAvailable < originalNetCents) {
    throw new AppError('Saldo disponível insuficiente para estorno; valor líquido já reservado ou sacado.', 422, 'INSUFFICIENT_FUNDS', { available_cents: currentlyAvailable, amount_cents: originalNetCents });
  }
}

export function createReversalRouter({ db }) {
  const router = Router();

  router.post('/charges/:id/refund', (req, res, next) => {
    try {
      const rawBody = req.body ?? {};
      if (Object.prototype.hasOwnProperty.call(rawBody, 'amount_cents')) {
        throw new AppError('Estorno total apenas; amount_cents não pode ser informado.', 422, 'PARTIAL_REFUND_NOT_SUPPORTED');
      }
      const parsed = refundSchema.safeParse(rawBody);
      if (!parsed.success) throw new AppError('Dados de estorno inválidos.', 422, 'VALIDATION_ERROR', parsed.error.issues);

      const chargeId = req.params.id;
      const reason = parsed.data.reason ?? null;
      const idempotencyKey = keyFrom(req, 'refidem');
      const bodyHash = hashBody({ charge_id: chargeId, reason });

      const result = withTransaction(db, () => {
        const existingByKey = db.prepare('SELECT * FROM refunds WHERE idempotency_key = ?').get(idempotencyKey);
        if (existingByKey) {
          checkBodyConflict(existingByKey, bodyHash);
          return { replayed: true, refund: findRefund(db, existingByKey.id) };
        }

        const existingByCharge = db.prepare('SELECT * FROM refunds WHERE charge_id = ?').get(chargeId);
        if (existingByCharge) throw new AppError('Cobrança já foi estornada.', 409, 'CHARGE_ALREADY_REFUNDED');

        const charge = requirePaidCharge(db, chargeId);
        const dispute = db.prepare('SELECT * FROM chargebacks WHERE charge_id = ? ORDER BY created_at DESC').all(chargeId);
        if (dispute.some((item) => item.status === 'OPEN')) throw new AppError('Há chargeback em disputa.', 409, 'CHARGEBACK_IN_PROGRESS');
        if (dispute.some((item) => item.status === 'LOST')) throw new AppError('Chargeback perdido já reverteu a cobrança.', 409, 'CHARGE_ALREADY_REVERSED');
        checkRefundAvailableFunds(db, chargeId);

        const id = generateId('ref');
        const createdAt = nowIso();
        db.prepare(`
          INSERT INTO refunds (id, charge_id, idempotency_key, body_hash, amount_cents, reason, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(id, chargeId, idempotencyKey, bodyHash, charge.amount_cents, reason, createdAt);

        const reversal = reverseSaleAndFee(db, charge, { referenceId: id, kind: 'REFUND' });
        logEvent(db, {
          entityType: 'charge', entityId: chargeId, eventType: 'charge.refund', actor: 'support',
          summary: `Estorno total de ${charge.amount_cents} centavos; lançamentos originais preservados.`,
          metadata: { refund_id: id, amount_cents: charge.amount_cents, reversal }
        });

        return { replayed: false, refund: findRefund(db, id), reversal };
      });

      return res.status(result.replayed ? 200 : 201).json(result);
    } catch (error) { return next(error); }
  });

  router.post('/charges/:id/chargeback', (req, res, next) => {
    try {
      const parsed = chargebackSchema.safeParse(req.body ?? {});
      if (!parsed.success) throw new AppError('Dados de chargeback inválidos.', 422, 'VALIDATION_ERROR', parsed.error.issues);

      const chargeId = req.params.id;
      const reason = parsed.data.reason ?? null;
      const idempotencyKey = keyFrom(req, 'cbidm');
      const bodyHash = hashBody({ charge_id: chargeId, reason });

      const result = withTransaction(db, () => {
        const existingByKey = db.prepare('SELECT * FROM chargebacks WHERE idempotency_key = ?').get(idempotencyKey);
        if (existingByKey) {
          checkBodyConflict(existingByKey, bodyHash);
          return { replayed: true, chargeback: findChargeback(db, existingByKey.id) };
        }

        const refund = db.prepare('SELECT id FROM refunds WHERE charge_id = ?').get(chargeId);
        if (refund) throw new AppError('Cobrança já foi estornada; não há disputa a abrir.', 409, 'CHARGE_ALREADY_REFUNDED');

        const existing = db.prepare("SELECT * FROM chargebacks WHERE charge_id = ? AND status = 'OPEN'").get(chargeId);
        if (existing) throw new AppError('Já há chargeback em disputa.', 409, 'CHARGEBACK_IN_PROGRESS');
        const resolved = db.prepare("SELECT * FROM chargebacks WHERE charge_id = ? AND status IN ('WON','LOST')").get(chargeId);
        if (resolved) throw new AppError('Chargeback desta cobrança já foi resolvido.', 409, 'CHARGEBACK_ALREADY_RESOLVED');

        requirePaidCharge(db, chargeId);
        const id = generateId('cbk');
        const now = nowIso();
        db.prepare(`
          INSERT INTO chargebacks (id, charge_id, idempotency_key, body_hash, reason, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, 'OPEN', ?, ?)
        `).run(id, chargeId, idempotencyKey, bodyHash, reason, now, now);

        logEvent(db, {
          entityType: 'charge', entityId: chargeId, eventType: 'chargeback.opened', actor: 'support',
          summary: 'Disputa/chargeback aberta; saldo não alterado até resultado.',
          metadata: { chargeback_id: id, reason }
        });
        return { replayed: false, chargeback: findChargeback(db, id) };
      });

      return res.status(result.replayed ? 200 : 201).json(result);
    } catch (error) { return next(error); }
  });

  router.post('/chargebacks/:id/resolve', (req, res, next) => {
    try {
      const parsed = resolveSchema.safeParse(req.body ?? {});
      if (!parsed.success) throw new AppError('Resultado de chargeback inválido; use WON ou LOST.', 422, 'VALIDATION_ERROR', parsed.error.issues);

      const id = req.params.id;
      const resultName = parsed.data.result;
      const idempotencyKey = keyFrom(req, 'cbres');
      const bodyHash = hashBody({ result: resultName });

      const result = withTransaction(db, () => {
        const current = findChargeback(db, id);
        if (!current) throw new AppError('Chargeback não encontrado.', 404, 'CHARGEBACK_NOT_FOUND');

        if (current.status === 'WON' || current.status === 'LOST') {
          if (current.resolution_idempotency_key === idempotencyKey) {
            checkBodyConflict(current, bodyHash, 'resolution_body_hash');
            return { replayed: true, chargeback: current };
          }
          throw new AppError('Chargeback já foi resolvido.', 409, 'CHARGEBACK_ALREADY_RESOLVED');
        }

        const keyOwner = db.prepare('SELECT id FROM chargebacks WHERE resolution_idempotency_key = ?').get(idempotencyKey);
        if (keyOwner && keyOwner.id !== id) throw new AppError('Idempotency-Key já usada com corpo diferente.', 409, 'IDEMPOTENCY_KEY_CONFLICT');

        if (resultName === 'LOST') {
          const refund = db.prepare('SELECT id FROM refunds WHERE charge_id = ?').get(current.charge_id);
          if (refund) throw new AppError('Cobrança já foi estornada.', 409, 'CHARGE_ALREADY_REFUNDED');
        }

        const charge = requirePaidCharge(db, current.charge_id);
        let reversal = null;
        if (resultName === 'LOST') reversal = reverseSaleAndFee(db, charge, { referenceId: current.id, kind: 'CHARGEBACK_LOST' });

        const now = nowIso();
        db.prepare(`
          UPDATE chargebacks
          SET status = ?, updated_at = ?, resolved_at = ?, resolution_idempotency_key = ?, resolution_body_hash = ?
          WHERE id = ? AND status = 'OPEN'
        `).run(resultName, now, now, idempotencyKey, bodyHash, id);

        logEvent(db, {
          entityType: 'charge', entityId: current.charge_id, eventType: resultName === 'LOST' ? 'chargeback.lost' : 'chargeback.won', actor: 'support',
          summary: resultName === 'LOST' ? 'Chargeback perdido; reversão append-only.' : 'Chargeback ganho; saldo mantido.',
          metadata: { chargeback_id: id, result: resultName, reversal }
        });
        return { replayed: false, chargeback: findChargeback(db, id), reversal };
      });

      return res.json(result);
    } catch (error) { return next(error); }
  });

  router.get('/refunds', (_req, res) => {
    return res.json({ refunds: db.prepare('SELECT * FROM refunds ORDER BY created_at DESC').all() });
  });
  router.get('/chargebacks', (req, res) => {
    const status = typeof req.query.status === 'string' ? req.query.status : null;
    let rows = db.prepare('SELECT * FROM chargebacks ORDER BY created_at DESC').all();
    if (status) rows = rows.filter((row) => row.status === status);
    return res.json({ chargebacks: rows });
  });
  router.get('/chargebacks/:id', (req, res, next) => {
    const chargeback = findChargeback(db, req.params.id);
    if (!chargeback) return next(new AppError('Chargeback não encontrado.', 404, 'CHARGEBACK_NOT_FOUND'));
    return res.json({ chargeback });
  });

  return router;
}
