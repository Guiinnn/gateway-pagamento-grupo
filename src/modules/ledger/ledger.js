import { withTransaction } from '../../database/db.js';
import { logEvent, nowIso } from '../support/eventLog.js';

export function computeFee(amountCents, { feePercentBps = 400, feeFixedCents = 50 } = {}) {
  const amount = Number(amountCents);
  if (!Number.isInteger(amount) || amount < 0) throw new Error('Valor em centavos inválido.');
  if (!Number.isInteger(feePercentBps) || feePercentBps < 0) throw new Error('Percentual da taxa inválido.');
  if (!Number.isInteger(feeFixedCents) || feeFixedCents < 0) throw new Error('Taxa fixa inválida.');

  const percentPart = Math.round((amount * feePercentBps) / 10000);
  const fixedPart = feeFixedCents;
  const feeTotal = percentPart + fixedPart;
  return { percentPart, fixedPart, feeTotal, netCents: amount - feeTotal };
}

function insertLedgerEntry(db, {
  chargeId = null,
  withdrawalId = null,
  type,
  account = 'producer',
  amountCents,
  status = 'POSTED',
  memo = null,
  createdAt = nowIso(),
  releaseOf = null
}) {
  const result = db.prepare(`
    INSERT INTO ledger_entries (
      charge_id, withdrawal_id, type, account, amount_cents, status, memo, created_at, release_of
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(chargeId, withdrawalId, type, account, amountCents, status, memo, createdAt, releaseOf);
  return Number(result.lastInsertRowid);
}

export function postSaleAndFee(db, charge, { feePercentBps = 400, feeFixedCents = 50 } = {}) {
  return withTransaction(db, () => {
    const existing = db.prepare("SELECT id FROM ledger_entries WHERE charge_id = ? AND type = 'CREDIT_SALE'").get(charge.id);
    if (existing) return { recorded: false, replayed: true, existing_id: existing.id };

    const amountCents = Number(charge.amount_cents);
    if (!Number.isInteger(amountCents) || amountCents <= 0) throw new Error('Valor da cobrança inválido.');

    const fee = computeFee(amountCents, { feePercentBps, feeFixedCents });
    const createdAt = nowIso();
    const account = 'producer';
    const chargeId = charge.id;

    const creditId = insertLedgerEntry(db, {
      chargeId,
      type: 'CREDIT_SALE',
      account,
      amountCents,
      status: 'PENDING',
      memo: `Venda bruta ${chargeId}`,
      createdAt
    });
    const feeId = insertLedgerEntry(db, {
      chargeId,
      type: 'FEE',
      account,
      amountCents: -fee.feeTotal,
      status: 'PENDING',
      memo: `Taxa ${feePercentBps / 100}% + ${feeFixedCents}c`,
      createdAt
    });

    logEvent(db, {
      entityType: 'charge',
      entityId: chargeId,
      eventType: 'ledger.credit_sale',
      actor: 'gateway',
      summary: `Lançamento CREDIT_SALE +${amountCents} centavos`,
      metadata: { ledger_id: creditId, amount_cents: amountCents }
    });
    logEvent(db, {
      entityType: 'charge',
      entityId: chargeId,
      eventType: 'ledger.fee',
      actor: 'gateway',
      summary: `Lançamento FEE -${fee.feeTotal} centavos`,
      metadata: { ledger_id: feeId, fee, amount_cents: amountCents }
    });

    return { recorded: true, replayed: false, creditId, feeId, fee };
  });
}

export function releasePending(db, now = Date.now(), releaseDelayMs = 60000, filters = {}) {
  const conditions = [
    "e.status = 'PENDING'",
    "e.type IN ('CREDIT_SALE','FEE')",
    'NOT EXISTS (SELECT 1 FROM ledger_entries r WHERE r.type = \'RELEASE\' AND r.release_of = e.id)',
    'NOT EXISTS (SELECT 1 FROM refunds refund WHERE refund.charge_id = e.charge_id)',
    "NOT EXISTS (SELECT 1 FROM chargebacks dispute WHERE dispute.charge_id = e.charge_id AND dispute.status = 'LOST')"
  ];
  const params = [];

  if (filters.account) {
    conditions.push('e.account = ?');
    params.push(filters.account);
  }

  const rows = db.prepare(`
    SELECT e.* FROM ledger_entries e
    WHERE ${conditions.join(' AND ')}
  `).all(...params);

  const released = [];
  for (const row of rows) {
    const created = Date.parse(row.created_at);
    if (!Number.isFinite(created) || now - created < releaseDelayMs) continue;

    const original = Number(row.amount_cents) || 0;
    if (original === 0) continue;

    withTransaction(db, () => {
      const stillUnreleased = db.prepare("SELECT id FROM ledger_entries WHERE type = 'RELEASE' AND release_of = ?").get(row.id);
      if (stillUnreleased) return;

      const releaseAt = new Date().toISOString();
      const base = {
        chargeId: row.charge_id ?? null,
        withdrawalId: row.withdrawal_id ?? null,
        type: 'RELEASE',
        account: row.account ?? 'producer',
        createdAt: releaseAt,
        releaseOf: row.id
      };

      const cancelPendingId = insertLedgerEntry(db, {
        ...base,
        amountCents: -original,
        status: 'PENDING',
        memo: `Liberação cancela pendente lançamento ${row.id}`
      });
      const availableId = insertLedgerEntry(db, {
        ...base,
        amountCents: original,
        status: 'AVAILABLE',
        memo: `Liberação disponível lançamento ${row.id}`
      });

      if (row.charge_id) {
        logEvent(db, {
          entityType: 'charge',
          entityId: row.charge_id,
          eventType: 'ledger.release',
          actor: 'gateway',
          summary: `Liberação lançamento ${row.id}`,
          metadata: { original_id: row.id, cancel_pending_id: cancelPendingId, available_id: availableId }
        });
      }

      released.push({ original_id: row.id, cancel_pending_id: cancelPendingId, available_id: availableId });
    });
  }

  return released;
}

export function reverseSaleAndFee(db, charge, { referenceId = null, kind = 'ADJUSTMENT' } = {}) {
  return withTransaction(db, () => {
    const originals = db.prepare(`
      SELECT * FROM ledger_entries
      WHERE charge_id = ? AND type IN ('CREDIT_SALE','FEE')
      ORDER BY id ASC
    `).all(charge.id);

    const credit = originals.find((entry) => entry.type === 'CREDIT_SALE');
    const fee = originals.find((entry) => entry.type === 'FEE');
    if (!credit || !fee) throw new Error('Lançamentos originais CREDIT_SALE/FEE não encontrados.');

    const createdAt = nowIso();
    const inserted = [];
    for (const original of [credit, fee]) {
      const releaseExists = db.prepare("SELECT id FROM ledger_entries WHERE type='RELEASE' AND release_of=?").get(original.id);
      const result = db.prepare(`
        INSERT INTO ledger_entries (
          charge_id, withdrawal_id, type, account, amount_cents, status, memo, created_at, release_of
        ) VALUES (?, NULL, 'ADJUSTMENT', ?, ?, ?, ?, ?, NULL)
      `).run(
        charge.id,
        original.account || 'producer',
        -Number(original.amount_cents || 0),
        releaseExists ? 'AVAILABLE' : 'PENDING',
        `${kind}: reversão de ${original.type}${referenceId ? ` ${referenceId}` : ''}`,
        createdAt
      );
      inserted.push(Number(result.lastInsertRowid));
    }

    logEvent(db, {
      entityType: 'charge',
      entityId: charge.id,
      eventType: 'ledger.adjustment',
      actor: 'gateway',
      summary: `${kind}: reversão append-only CREDIT_SALE/FEE.`,
      metadata: { reference_id: referenceId, kind, ledger_ids: inserted, amount_cents: charge.amount_cents }
    });

    return { inserted_ids: inserted, original_ids: [credit.id, fee.id] };
  });
}

export function getLedger(db, { key = null, producer = null, account = null, chargeId = null, withdrawalId = null, limit = 500 } = {}) {
  const clauses = ['1 = 1'];
  const params = [];
  const producerFilter = producer || account || null;

  if (producerFilter) { clauses.push('l.account = ?'); params.push(producerFilter); }
  if (chargeId) { clauses.push('l.charge_id = ?'); params.push(chargeId); }
  if (withdrawalId) { clauses.push('l.withdrawal_id = ?'); params.push(withdrawalId); }
  if (key) {
    clauses.push(`(
      l.charge_id IN (SELECT id FROM charges WHERE idempotency_key = ? OR id = ?)
      OR l.withdrawal_id IN (SELECT id FROM withdrawals WHERE idempotency_key = ? OR id = ?)
    )`);
    params.push(key, key, key, key);
  }

  const safeLimit = Number.isInteger(Number(limit)) && Number(limit) > 0 ? Math.min(Number(limit), 500) : 500;
  return db.prepare(`
    SELECT l.* FROM ledger_entries l
    WHERE ${clauses.join(' AND ')}
    ORDER BY l.id ASC
    LIMIT ?
  `).all(...params, safeLimit);
}
