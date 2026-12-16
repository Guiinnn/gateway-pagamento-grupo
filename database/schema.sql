-- Schema SQLite (node:sqlite) — AmploPay Payment Gateway simulador
-- Dinheiro sempre em centavos INTEGER. Tudo fictício.
-- event_log unificado para suporte; ledger_entries imutável por convenção e regras da aplicação.
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS charges (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  body_hash TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  currency TEXT NOT NULL DEFAULT 'BRL',
  method TEXT NOT NULL CHECK (method IN ('pix','card')),
  status TEXT NOT NULL CHECK (status IN ('PENDING','PAID','DECLINED','FAILED','EXPIRED','UNKNOWN')),
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_document TEXT NOT NULL,
  description TEXT,
  pix_code TEXT,
  provider_ref TEXT,
  provider_status TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_charges_status ON charges(status);
CREATE INDEX IF NOT EXISTS idx_charges_created_at ON charges(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_charges_provider_ref ON charges(provider_ref);
CREATE INDEX IF NOT EXISTS idx_charges_idempotency_key ON charges(idempotency_key);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  key TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  body_hash TEXT NOT NULL,
  resource_id TEXT,
  response_status INTEGER,
  response_body TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_idempotency_scope ON idempotency_keys(scope);

CREATE TABLE IF NOT EXISTS provider_events (
  provider_event_id TEXT PRIMARY KEY,
  charge_id TEXT,
  provider_ref TEXT,
  event_type TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('RECEIVED','PROCESSING','PROCESSED','FAILED')),
  payload TEXT NOT NULL,
  error_message TEXT,
  received_at TEXT NOT NULL,
  processed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_provider_events_charge ON provider_events(charge_id);
CREATE INDEX IF NOT EXISTS idx_provider_events_provider_ref ON provider_events(provider_ref);

CREATE TABLE IF NOT EXISTS provider_transactions (
  provider_ref TEXT PRIMARY KEY,
  charge_id TEXT NOT NULL,
  idempotency_key TEXT,
  amount_cents INTEGER NOT NULL,
  method TEXT NOT NULL,
  status TEXT NOT NULL,
  simulated_action TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_provider_tx_charge ON provider_transactions(charge_id);
CREATE INDEX IF NOT EXISTS idx_provider_tx_idempotency ON provider_transactions(idempotency_key);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL UNIQUE,
  charge_id TEXT,
  event_type TEXT NOT NULL,
  target_url TEXT NOT NULL,
  payload TEXT NOT NULL,
  signature TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING','DELIVERED','FAILED')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  last_http_status INTEGER,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_charge ON webhook_deliveries(charge_id);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_status ON webhook_deliveries(status);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_event_type ON webhook_deliveries(event_type);

CREATE TABLE IF NOT EXISTS webhook_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  delivery_id TEXT NOT NULL REFERENCES webhook_deliveries(id) ON DELETE CASCADE,
  attempt_number INTEGER NOT NULL,
  trigger_type TEXT NOT NULL CHECK (trigger_type IN ('AUTO','RETRY','MANUAL')),
  http_status INTEGER,
  response_body TEXT,
  redirect_location TEXT,
  duration_ms INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('SUCCESS','REDIRECT_BLOCKED','HTTP_ERROR','TIMEOUT','NETWORK_ERROR')),
  error_message TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_webhook_attempts_delivery ON webhook_attempts(delivery_id, id ASC);

CREATE TABLE IF NOT EXISTS provider_config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS producer_config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS producer_received_events (
  event_id TEXT PRIMARY KEY,
  event_type TEXT,
  charge_id TEXT,
  signature_valid INTEGER NOT NULL,
  payload TEXT NOT NULL,
  received_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_producer_received_events_received_at ON producer_received_events(received_at);

CREATE TABLE IF NOT EXISTS receiver_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  received_at TEXT NOT NULL,
  event_id TEXT,
  event_type TEXT,
  charge_id TEXT,
  x_signature TEXT,
  signature_valid INTEGER NOT NULL,
  response_status INTEGER NOT NULL,
  response_returned TEXT,
  attempt_number INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_receiver_logs_received_at ON receiver_logs(received_at);
CREATE INDEX IF NOT EXISTS idx_receiver_logs_event ON receiver_logs(event_id);

CREATE TABLE IF NOT EXISTS refunds (
  id TEXT PRIMARY KEY,
  charge_id TEXT NOT NULL REFERENCES charges(id),
  idempotency_key TEXT NOT NULL UNIQUE,
  body_hash TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  reason TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_refunds_charge ON refunds(charge_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_refunds_charge_unique ON refunds(charge_id);

CREATE TABLE IF NOT EXISTS chargebacks (
  id TEXT PRIMARY KEY,
  charge_id TEXT NOT NULL REFERENCES charges(id),
  idempotency_key TEXT NOT NULL UNIQUE,
  body_hash TEXT NOT NULL,
  reason TEXT,
  status TEXT NOT NULL CHECK (status IN ('OPEN','WON','LOST')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  resolved_at TEXT,
  resolution_idempotency_key TEXT UNIQUE,
  resolution_body_hash TEXT
);
CREATE INDEX IF NOT EXISTS idx_chargebacks_charge ON chargebacks(charge_id);
CREATE INDEX IF NOT EXISTS idx_chargebacks_status ON chargebacks(charge_id, status);

CREATE TABLE IF NOT EXISTS ledger_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  charge_id TEXT,
  withdrawal_id TEXT,
  type TEXT NOT NULL CHECK (type IN (
    'CREDIT_SALE',
    'FEE',
    'WITHDRAWAL_RESERVE',
    'WITHDRAWAL_COMPLETED',
    'WITHDRAWAL_RELEASED',
    'ADJUSTMENT',
    'RELEASE'
  )),
  account TEXT NOT NULL DEFAULT 'producer',
  amount_cents INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'POSTED' CHECK (status IN ('PENDING','AVAILABLE','POSTED','RELEASED')),
  memo TEXT,
  created_at TEXT NOT NULL,
  release_of INTEGER
);
CREATE INDEX IF NOT EXISTS idx_ledger_charge ON ledger_entries(charge_id);
CREATE INDEX IF NOT EXISTS idx_ledger_withdrawal ON ledger_entries(withdrawal_id);
CREATE INDEX IF NOT EXISTS idx_ledger_account ON ledger_entries(account);
CREATE INDEX IF NOT EXISTS idx_ledger_status ON ledger_entries(status);
CREATE INDEX IF NOT EXISTS idx_ledger_release_of ON ledger_entries(release_of);

-- Ledger append-only: correções só por lançamentos compensatórios (ADJUSTMENT/RELEASE...).
CREATE TRIGGER IF NOT EXISTS trg_ledger_no_update
BEFORE UPDATE ON ledger_entries
BEGIN
  SELECT RAISE(ABORT, 'ledger_entries é append-only: UPDATE proibido; use lançamento compensatório.');
END;

CREATE TRIGGER IF NOT EXISTS trg_ledger_no_delete
BEFORE DELETE ON ledger_entries
BEGIN
  SELECT RAISE(ABORT, 'ledger_entries é append-only: DELETE proibido; use lançamento compensatório.');
END;

CREATE TABLE IF NOT EXISTS withdrawals (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  body_hash TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  currency TEXT NOT NULL DEFAULT 'BRL',
  status TEXT NOT NULL CHECK (status IN ('PROCESSING','COMPLETED','REFUSED','UNKNOWN')),
  provider_ref TEXT,
  provider_status TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_withdrawals_status ON withdrawals(status);
CREATE INDEX IF NOT EXISTS idx_withdrawals_created_at ON withdrawals(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_withdrawals_idempotency_key ON withdrawals(idempotency_key);

CREATE TABLE IF NOT EXISTS event_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  actor TEXT NOT NULL DEFAULT 'gateway',
  from_status TEXT,
  to_status TEXT,
  summary TEXT NOT NULL,
  metadata TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_event_log_entity ON event_log(entity_type, entity_id, id ASC);
CREATE INDEX IF NOT EXISTS idx_event_log_type ON event_log(event_type);
CREATE INDEX IF NOT EXISTS idx_event_log_created_at ON event_log(created_at);
