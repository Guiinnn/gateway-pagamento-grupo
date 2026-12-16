import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..', '..');
const schemaPath = path.resolve(projectRoot, 'database', 'schema.sql');

function readSchemaSql() {
  return fs.readFileSync(schemaPath, 'utf8');
}

export function initDatabase(dbPath = './data/amplopay.db') {
  const isMemory = dbPath === ':memory:';
  const resolved = isMemory ? ':memory:' : path.resolve(process.cwd(), dbPath);

  if (!isMemory) {
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
  }

  const db = new DatabaseSync(resolved);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  if (!isMemory) {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  db.exec(readSchemaSql());
  return db;
}

export function withTransaction(db, fn) {
  if (db.isTransaction) return fn();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Mantém o erro original se o rollback também falhar.
    }
    throw error;
  }
}
