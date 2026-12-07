// Demo mode: builds a separate demo database with sample books, then starts the app on it.
//   npm run demo            -> http://localhost:3001 (your real books in ledger.db are never touched)
// Every run starts the demo fresh. Sign in with the demo accounts printed below.
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const DB_FILE = path.join(root, 'demo.db');
const PORT = process.env.PORT || '3001';

for (const f of [DB_FILE, `${DB_FILE}-wal`, `${DB_FILE}-shm`]) fs.rmSync(f, { force: true });

const { openDb } = require('../db');
const { runImport } = require('../importer');
const L = require('../ledger');
const R = require('../recurring');
const A = require('../auth');

const db = openDb(DB_FILE);
const load = (kind, file) => {
  const r = runImport(db, kind, { csv: fs.readFileSync(path.join(root, 'sample-data', file), 'utf8'), commit: true, filename: file, changed_by: 'Demo setup' });
  if (!r.committed) throw new Error(`Could not load ${file}: ${JSON.stringify(r.errors.slice(0, 3))}`);
  return r;
};
load('accounts', 'sample_accounts.csv');
load('contacts', 'sample_contacts.csv');
const t = load('transactions', 'sample_transactions.csv');

// A recurring entry, first due at the start of next month (so nothing posts right away).
const id = (code) => L.listAccounts(db).find((a) => a.code === code).id;
const d = new Date();
const nextMonth = new Date(d.getFullYear(), d.getMonth() + 1, 1).toLocaleDateString('en-CA');
R.createSchedule(db, { name: 'Shop rent', frequency: 'MONTHLY', next_date: nextMonth, reference_prefix: 'RENT', description: 'Monthly shop rent',
  lines: [{ account_id: id('6100'), debit: '2500' }, { account_id: id('1000'), credit: '2500' }] });

// Demo sign-ins. For trying the app only; your real books use the accounts you create.
A.createUser(db, { name: 'Demo Owner', username: 'owner', password: 'demo1234', role: 'OWNER' });
A.createUser(db, { name: 'Demo Viewer', username: 'viewer', password: 'view1234', role: 'VIEWER' });
db.close();

console.log(`Demo books ready: ${t.created} journal entries, plus a monthly recurring rent entry.`);
console.log('Sign in as  owner / demo1234  (full access)  or  viewer / view1234  (view only).');
process.env.DB_FILE = DB_FILE;
process.env.PORT = PORT;
require('../server');
