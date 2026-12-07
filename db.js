// Database setup: schema + starter chart of accounts.
// Uses Node's built-in SQLite (node:sqlite) — no database server to install.
let DatabaseSync;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch {
  console.error(`This app needs Node.js 22.13 or newer (you have ${process.version}). Download the LTS version from https://nodejs.org and try again.`);
  process.exit(1);
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  id         INTEGER PRIMARY KEY,
  code       TEXT    NOT NULL UNIQUE,
  name       TEXT    NOT NULL,
  type       TEXT    NOT NULL CHECK (type IN ('ASSET','LIABILITY','EQUITY','REVENUE','EXPENSE')),
  is_active  INTEGER NOT NULL DEFAULT 1,
  parent_id  INTEGER REFERENCES accounts(id)   -- optional: makes this a sub-account
);

-- Customers and vendors. Each card is one or the other: someone you both sell to and buy from
-- gets two cards (a customer card and a vendor card). 'BOTH' is from older versions and is blocked below.
CREATE TABLE IF NOT EXISTS contacts (
  id         INTEGER PRIMARY KEY,
  name       TEXT    NOT NULL,
  type       TEXT    NOT NULL CHECK (type IN ('CUSTOMER','VENDOR','BOTH')),
  email      TEXT,
  phone      TEXT,
  is_active  INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS journal_entries (
  id           INTEGER PRIMARY KEY,
  entry_date   TEXT    NOT NULL,              -- YYYY-MM-DD
  reference    TEXT,                          -- invoice #, check #, etc.
  description  TEXT    NOT NULL,
  contact_id   INTEGER REFERENCES contacts(id),  -- optional customer/vendor
  status       TEXT    NOT NULL DEFAULT 'posted' CHECK (status IN ('posted','void')),
  created_at   TEXT    NOT NULL,
  updated_at   TEXT                           -- set when an entry is edited
);

-- Amounts are stored as integer cents. Each line is either a debit or a credit, never both.
CREATE TABLE IF NOT EXISTS journal_lines (
  id            INTEGER PRIMARY KEY,
  entry_id      INTEGER NOT NULL REFERENCES journal_entries(id) ON DELETE CASCADE,
  line_no       INTEGER NOT NULL,
  account_id    INTEGER NOT NULL REFERENCES accounts(id),
  debit_cents   INTEGER NOT NULL DEFAULT 0 CHECK (debit_cents  >= 0),
  credit_cents  INTEGER NOT NULL DEFAULT 0 CHECK (credit_cents >= 0),
  memo          TEXT,
  CHECK ((debit_cents > 0 AND credit_cents = 0) OR (credit_cents > 0 AND debit_cents = 0))
);

-- Append-only history of every change to a journal entry.
CREATE TABLE IF NOT EXISTS audit_log (
  id           INTEGER PRIMARY KEY,
  entry_id     INTEGER NOT NULL REFERENCES journal_entries(id),
  action       TEXT    NOT NULL CHECK (action IN ('CREATE','UPDATE','VOID')),
  changed_at   TEXT    NOT NULL,
  changed_by   TEXT,
  reason       TEXT,
  before_json  TEXT,   -- snapshot of the entry before the change (null on CREATE)
  after_json   TEXT    -- snapshot after the change
);

CREATE TRIGGER IF NOT EXISTS audit_log_no_update BEFORE UPDATE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_log_no_delete BEFORE DELETE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;

-- Recurring entries: a template that posts a journal entry every week/month/quarter/year.
-- Nothing posts by itself: the user reviews what's due and posts it (see Recurring Entries page).
CREATE TABLE IF NOT EXISTS recurring_entries (
  id                INTEGER PRIMARY KEY,
  name              TEXT    NOT NULL,
  frequency         TEXT    NOT NULL CHECK (frequency IN ('WEEKLY','MONTHLY','QUARTERLY','YEARLY')),
  anchor_day        INTEGER NOT NULL,          -- day of month to post on (clamped to short months)
  next_date         TEXT,                      -- next date to post; NULL once the schedule has ended
  end_date          TEXT,                      -- optional last date
  reference_prefix  TEXT    NOT NULL,          -- posted references are prefix + period, e.g. RENT-2026-03
  description       TEXT    NOT NULL,
  contact_id        INTEGER REFERENCES contacts(id),
  is_active         INTEGER NOT NULL DEFAULT 1, -- 0 = paused
  last_posted_date  TEXT,
  created_at        TEXT    NOT NULL,
  updated_at        TEXT
);
CREATE TABLE IF NOT EXISTS recurring_lines (
  id            INTEGER PRIMARY KEY,
  recurring_id  INTEGER NOT NULL REFERENCES recurring_entries(id) ON DELETE CASCADE,
  line_no       INTEGER NOT NULL,
  account_id    INTEGER NOT NULL REFERENCES accounts(id),
  debit_cents   INTEGER NOT NULL DEFAULT 0 CHECK (debit_cents  >= 0),
  credit_cents  INTEGER NOT NULL DEFAULT 0 CHECK (credit_cents >= 0),
  memo          TEXT,
  CHECK ((debit_cents > 0 AND credit_cents = 0) OR (credit_cents > 0 AND debit_cents = 0))
);

-- Every committed CSV import, with a fingerprint of the file so the same file can't be imported twice.
CREATE TABLE IF NOT EXISTS import_log (
  id           INTEGER PRIMARY KEY,
  kind         TEXT    NOT NULL,
  filename     TEXT,
  file_hash    TEXT    NOT NULL,
  rows         INTEGER NOT NULL,
  summary      TEXT,
  imported_at  TEXT    NOT NULL,
  imported_by  TEXT
);
CREATE INDEX IF NOT EXISTS idx_import_hash ON import_log(kind, file_hash);

CREATE TRIGGER IF NOT EXISTS contacts_one_type_insert BEFORE INSERT ON contacts WHEN NEW.type = 'BOTH'
BEGIN SELECT RAISE(ABORT, 'A card must be a customer or a vendor, not both'); END;
CREATE TRIGGER IF NOT EXISTS contacts_one_type_update BEFORE UPDATE OF type ON contacts WHEN NEW.type = 'BOTH'
BEGIN SELECT RAISE(ABORT, 'A card must be a customer or a vendor, not both'); END;

-- People who can sign in. OWNER = full access; VIEWER = can see everything, change nothing.
CREATE TABLE IF NOT EXISTS users (
  id             INTEGER PRIMARY KEY,
  username       TEXT    NOT NULL UNIQUE,
  name           TEXT    NOT NULL,              -- shown in the audit log
  role           TEXT    NOT NULL CHECK (role IN ('OWNER','VIEWER')),
  password_hash  TEXT    NOT NULL,              -- scrypt hash, never the password itself
  is_active      INTEGER NOT NULL DEFAULT 1,
  created_at     TEXT    NOT NULL,
  last_login_at  TEXT
);
-- Signed-in browsers. Only a hash of each session token is stored.
CREATE TABLE IF NOT EXISTS sessions (
  token_hash  TEXT PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE INDEX IF NOT EXISTS idx_lines_account ON journal_lines(account_id);
CREATE INDEX IF NOT EXISTS idx_lines_entry   ON journal_lines(entry_id);
CREATE INDEX IF NOT EXISTS idx_entries_date  ON journal_entries(entry_date);
CREATE INDEX IF NOT EXISTS idx_entries_contact ON journal_entries(contact_id);
CREATE INDEX IF NOT EXISTS idx_audit_entry   ON audit_log(entry_id);
`;

// Optional starter chart of accounts for a small business. Not loaded automatically:
// the user chooses it on the Chart of Accounts page (or imports/builds their own).
const STARTER_ACCOUNTS = [
  ['1000', 'Cash - Checking', 'ASSET'],
  ['1050', 'Cash - Savings', 'ASSET'],
  ['1100', 'Accounts Receivable', 'ASSET'],
  ['1200', 'Inventory', 'ASSET'],
  ['1300', 'Prepaid Expenses', 'ASSET'],
  ['1500', 'Equipment', 'ASSET'],
  ['1510', 'Accumulated Depreciation', 'ASSET'], // contra-asset (credit balance)
  ['2000', 'Accounts Payable', 'LIABILITY'],
  ['2100', 'Credit Card Payable', 'LIABILITY'],
  ['2200', 'Accrued Liabilities', 'LIABILITY'],
  ['2500', 'Loans Payable', 'LIABILITY'],
  ['3000', "Owner's Capital", 'EQUITY'],
  ['3100', "Owner's Draws", 'EQUITY'], // contra-equity (debit balance)
  ['3200', 'Retained Earnings', 'EQUITY'],
  ['4000', 'Sales Revenue', 'REVENUE'],
  ['4100', 'Service Revenue', 'REVENUE'],
  ['4900', 'Other Income', 'REVENUE'],
  ['5000', 'Cost of Goods Sold', 'EXPENSE'],
  ['6000', 'Rent Expense', 'EXPENSE'],
  ['6100', 'Utilities Expense', 'EXPENSE'],
  ['6200', 'Payroll Expense', 'EXPENSE'],
  ['6300', 'Office Supplies', 'EXPENSE'],
  ['6400', 'Advertising', 'EXPENSE'],
  ['6500', 'Insurance Expense', 'EXPENSE'],
  ['6600', 'Professional Fees', 'EXPENSE'],
  ['6700', 'Depreciation Expense', 'EXPENSE'],
  ['6800', 'Bank Fees', 'EXPENSE'],
  ['6900', 'Miscellaneous Expense', 'EXPENSE'],
];

function openDb(file = 'ledger.db') {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON;');
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  // Upgrade databases created before sub-accounts existed.
  const cols = db.prepare('PRAGMA table_info(accounts)').all().map((c) => c.name);
  if (!cols.includes('parent_id')) db.exec('ALTER TABLE accounts ADD COLUMN parent_id INTEGER REFERENCES accounts(id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_accounts_parent ON accounts(parent_id)');
  // Upgrade: link entries posted from a recurring schedule.
  const ecols = db.prepare('PRAGMA table_info(journal_entries)').all().map((c) => c.name);
  if (!ecols.includes('recurring_id')) db.exec('ALTER TABLE journal_entries ADD COLUMN recurring_id INTEGER REFERENCES recurring_entries(id)');
  const rcols = db.prepare('PRAGMA table_info(recurring_entries)').all().map((c) => c.name);
  if (!rcols.includes('last_error')) db.exec('ALTER TABLE recurring_entries ADD COLUMN last_error TEXT'); // why the last automatic posting failed
  db.exec('CREATE INDEX IF NOT EXISTS idx_entries_reference ON journal_entries(lower(trim(reference)))');
  return db;
}

module.exports = { openDb, STARTER_ACCOUNTS };
