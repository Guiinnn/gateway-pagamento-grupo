import test from 'node:test';
import assert from 'node:assert/strict';
import { initDatabase, withTransaction } from '../src/database/db.js';

const requiredTables = [
  'charges',
  'idempotency_keys',
  'provider_events',
  'event_log',
  'webhook_deliveries',
  'webhook_attempts',
  'ledger_entries',
  'withdrawals',
  'provider_config',
  'producer_config'
];

test('banco cria schema completo com PRAGMAs ativos', () => {
  const db = initDatabase(':memory:');
  try {
    const tables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name)
    );

    for (const table of requiredTables) {
      assert.ok(tables.has(table), `tabela ausente: ${table}`);
    }

    assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout, 5000);
  } finally {
    db.close();
  }
});

test('withTransaction confirma e reverte alterações com BEGIN IMMEDIATE', () => {
  const db = initDatabase(':memory:');
  try {
    withTransaction(db, () => {
      db.prepare('INSERT INTO producer_config (key, value) VALUES (?, ?)').run('modo', 'on');
    });

    assert.equal(db.prepare('SELECT value FROM producer_config WHERE key = ?').get('modo').value, 'on');

    assert.throws(() => {
      withTransaction(db, () => {
        db.prepare('INSERT INTO producer_config (key, value) VALUES (?, ?)').run('temporario', '1');
        throw new Error('falha simulada');
      });
    }, /falha simulada/);

    assert.equal(db.prepare('SELECT value FROM producer_config WHERE key = ?').get('temporario'), undefined);
    assert.equal(db.prepare('SELECT value FROM producer_config WHERE key = ?').get('modo').value, 'on');
  } finally {
    db.close();
  }
});
