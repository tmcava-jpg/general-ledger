const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../db');
const L = require('../ledger');
const { runImport } = require('../importer');

function setup() {
  const db = openDb(':memory:');
  L.loadStarterChart(db);
  const id = (code) => L.listAccounts(db).find((a) => a.code === code).id;
  return { db, id };
}
let refNo = 0;
const post = (db, date, lines) => L.createEntry(db, { entry_date: date, description: 'x', reference: `REF-${++refNo}`, lines });

test('sub-account rules: same type, no loops, safe delete/deactivate/type change', () => {
  const { db, id } = setup();
  const electric = L.createAccount(db, { code: '6110', name: 'Electric', type: 'EXPENSE', parent_id: id('6100') });
  const backup = L.createAccount(db, { code: '6111', name: 'Backup power', type: 'EXPENSE', parent_id: electric.id });

  assert.throws(() => L.createAccount(db, { code: '6120', name: 'Bad', type: 'ASSET', parent_id: id('6100') }), /same type as its parent/);
  assert.throws(() => L.updateAccount(db, id('6100'), { parent_id: backup.id }), /already a sub-account/);
  assert.throws(() => L.updateAccount(db, electric.id, { parent_id: electric.id }), /own parent/);
  assert.throws(() => L.updateAccount(db, id('6100'), { type: 'ASSET' }), /has sub-accounts/);
  assert.throws(() => L.deleteAccount(db, electric.id), /has sub-accounts/);
  assert.throws(() => L.updateAccount(db, electric.id, { is_active: false }), /Deactivate its sub-accounts first/);
  L.updateAccount(db, backup.id, { is_active: false });
  L.updateAccount(db, electric.id, { is_active: false });

  const list = L.listAccounts(db);
  const e = list.find((a) => a.code === '6110');
  assert.equal(e.depth, 1);
  assert.equal(e.full_name, 'Utilities Expense : Electric');
  assert.equal(list.find((a) => a.code === '6111').depth, 2);
  assert.ok(list.find((a) => a.code === '6100').has_children);
  // Tree order: sub-accounts directly after their parent
  const codes = list.map((a) => a.code);
  assert.deepEqual(codes.slice(codes.indexOf('6100'), codes.indexOf('6100') + 3), ['6100', '6110', '6111']);
});

test('parents can hold their own postings; reports roll up and still balance', () => {
  const { db, id } = setup();
  const electric = L.createAccount(db, { code: '6110', name: 'Electric', type: 'EXPENSE', parent_id: id('6100') });
  const internet = L.createAccount(db, { code: '6120', name: 'Internet', type: 'EXPENSE', parent_id: id('6100') });
  post(db, '2026-01-01', [{ account_id: id('1000'), debit: '10000' }, { account_id: id('3000'), credit: '10000' }]);
  post(db, '2026-02-01', [{ account_id: electric.id, debit: '200' }, { account_id: id('1000'), credit: '200' }]);
  post(db, '2026-02-02', [{ account_id: internet.id, debit: '80' }, { account_id: id('1000'), credit: '80' }]);
  post(db, '2026-02-03', [{ account_id: id('6100'), debit: '20' }, { account_id: id('1000'), credit: '20' }]); // straight to parent

  const pl = L.incomeStatement(db, { from: '2026-01-01', to: '2026-12-31' });
  const util = pl.expenses.find((n) => n.code === '6100');
  assert.equal(util.balance, 2000, "parent's own postings");
  assert.equal(util.total, 30000, 'parent total includes sub-accounts');
  assert.equal(pl.total_expenses, 30000, 'no double counting');
  assert.equal(pl.expenses.find((n) => n.code === '6110').depth, 1);

  const bs = L.balanceSheet(db, { as_of: '2026-12-31' });
  assert.ok(bs.balanced);
  const tb = L.trialBalance(db, { as_of: '2026-12-31' });
  assert.ok(tb.balanced);
  assert.equal(tb.rows.find((r) => r.code === '6110').depth, 1);

  const gl = L.accountLedger(db, id('6100'), { from: '2026-01-01', to: '2026-12-31' });
  assert.equal(gl.rows.length, 3);
  assert.equal(gl.closing_balance, 30000);
  assert.deepEqual(gl.rows.map((r) => r.account_code), ['6110', '6120', '6100']);
  const own = L.accountLedger(db, id('6100'), { from: '2026-01-01', to: '2026-12-31', include_sub: 'false' });
  assert.equal(own.closing_balance, 2000);
});

test('trial balance shows a parent with no own balance as a heading', () => {
  const { db, id } = setup();
  const electric = L.createAccount(db, { code: '6110', name: 'Electric', type: 'EXPENSE', parent_id: id('6100') });
  post(db, '2026-02-01', [{ account_id: electric.id, debit: '50' }, { account_id: id('1000'), credit: '50' }]);
  const tb = L.trialBalance(db, { as_of: '2026-12-31' });
  const head = tb.rows.find((r) => r.code === '6100');
  assert.ok(head.heading);
  assert.equal(head.debit + head.credit, 0);
  assert.ok(tb.balanced);
});

test('import sets parents in any row order and validates them', () => {
  const db = openDb(':memory:');
  const csv = 'code,name,type,parent\n6110,Electric,Expense,6100\n6111,Backup power,Expense,6110\n6100,Utilities,Expense,\n1000,Cash,Asset,\n';
  const r = runImport(db, 'accounts', { csv, commit: true });
  assert.ok(r.committed, JSON.stringify(r.errors));
  const list = L.listAccounts(db);
  assert.equal(list.find((a) => a.code === '6111').full_name, 'Utilities : Electric : Backup power');

  const bad = runImport(db, 'accounts', { csv: 'code,name,type,parent\n1010,Petty Cash,Asset,9999\n1020,Wrong,Asset,6100\n', commit: true });
  assert.equal(bad.committed, false);
  assert.deepEqual(bad.errors.map((e) => e.row), [2, 3]);
  assert.match(bad.errors[0].message, /not found/);
  assert.match(bad.errors[1].message, /same type/);

  // Moving an account back to the top level with a blank parent cell
  runImport(db, 'accounts', { csv: 'code,name,type,parent\n6111,Backup power,Expense,\n', commit: true });
  assert.equal(L.listAccounts(db).find((a) => a.code === '6111').depth, 0);

  // Deactivating a parent and its sub-account in one file works regardless of order
  const off = runImport(db, 'accounts', { csv: 'code,name,type,active\n6100,Utilities,Expense,no\n6110,Electric,Expense,no\n', commit: true });
  assert.ok(off.committed, JSON.stringify(off.errors));
});

test('older databases are upgraded with the parent column', () => {
  const { DatabaseSync } = require('node:sqlite');
  const path = require('node:path'), os = require('node:os'), fs = require('node:fs');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gl-')), 'old.db');
  const old = new DatabaseSync(file);
  old.exec("CREATE TABLE accounts (id INTEGER PRIMARY KEY, code TEXT NOT NULL UNIQUE, name TEXT NOT NULL, type TEXT NOT NULL, is_active INTEGER NOT NULL DEFAULT 1); INSERT INTO accounts (code,name,type) VALUES ('1000','Cash','ASSET');");
  old.close();
  const db = openDb(file);
  const a = L.listAccounts(db)[0];
  assert.equal(a.parent_id, null);
  L.createAccount(db, { code: '1010', name: 'Petty', type: 'ASSET', parent_id: a.id });
  assert.equal(L.listAccounts(db)[1].depth, 1);
});
