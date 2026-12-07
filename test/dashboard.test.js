const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../db');
const L = require('../ledger');

function setup() {
  const db = openDb(':memory:');
  L.loadStarterChart(db);
  const id = (code) => L.listAccounts(db).find((a) => a.code === code).id;
  const cust = L.createContact(db, { name: 'Acme Co', type: 'CUSTOMER' });
  const vend = L.createContact(db, { name: 'Supply Inc', type: 'VENDOR' });
  const post = (date, ref, lines, contact_id) => L.createEntry(db, { entry_date: date, reference: ref, description: 'x', contact_id, lines });
  post('2026-01-02', 'OPEN', [{ account_id: id('1000'), debit: '5000' }, { account_id: id('3000'), credit: '5000' }]);
  post('2026-02-10', 'INV-1', [{ account_id: id('1100'), debit: '1200' }, { account_id: id('4000'), credit: '1200' }], cust.id);
  post('2026-02-20', 'DEP-1', [{ account_id: id('1050'), debit: '400' }, { account_id: id('1100'), credit: '400' }], cust.id);
  post('2026-03-05', 'BILL-1', [{ account_id: id('6100'), debit: '750.50' }, { account_id: id('2000'), credit: '750.50' }], vend.id);
  post('2026-03-15', 'CHK-1', [{ account_id: id('2000'), debit: '250.50' }, { account_id: id('1000'), credit: '250.50' }], vend.id);
  return { db, id, cust, vend, post };
}

test('all-accounts ledger lists every posted line and balances', () => {
  const { db, post, id } = setup();
  const e = post('2026-03-20', 'VOID-ME', [{ account_id: id('6100'), debit: '10' }, { account_id: id('1000'), credit: '10' }]);
  L.voidEntry(db, e.id, { reason: 'mistake' });
  const r = L.allAccountsLedger(db, { from: '2026-01-01', to: '2026-12-31' });
  assert.equal(r.all, true);
  assert.equal(r.rows.length, 10, 'voided entry lines are excluded');
  assert.equal(r.entries, 5);
  assert.equal(r.total_debits, r.total_credits);
  assert.equal(r.balanced, true);
  assert.ok(r.rows.every((x) => x.account_code && x.account_name));
  const feb = L.allAccountsLedger(db, { from: '2026-02-01', to: '2026-02-28' });
  assert.equal(feb.rows.length, 4);
  assert.equal(feb.total_debits, 160000);
});

test('dashboard: cash, receivables, payables and counts', () => {
  const { db, id, post } = setup();
  const d = L.dashboard(db, { as_of: '2026-03-31' });
  // Cash = checking (5000 - 250.50) + savings (400), found automatically by name.
  assert.deepEqual(d.cash.accounts.map((a) => a.code).sort(), ['1000', '1050']);
  assert.equal(d.cash.total, 514950);
  assert.equal(d.receivables.total, 80000);
  assert.deepEqual(d.receivables.by_customer.map((c) => [c.name, c.balance]), [['Acme Co', 80000]]);
  assert.equal(d.payables.total, 50000);
  assert.deepEqual(d.payables.by_vendor.map((c) => [c.name, c.balance]), [['Supply Inc', 50000]]);
  assert.equal(d.this_month.expenses, 75050);
  assert.equal(d.last_month.revenue, 120000);
  assert.equal(d.year_to_date.net_income, 120000 - 75050);
  assert.deepEqual(
    [d.transactions.this_month, d.transactions.year_to_date, d.transactions.all_time, d.transactions.last_entry_date],
    [2, 5, 5, '2026-03-15'],
  );
  assert.equal(d.books_balanced, true);

  // User-chosen cash accounts override the automatic pick.
  const only = L.dashboard(db, { as_of: '2026-03-31', cash_ids: String(id('1050')) });
  assert.equal(only.cash.total, 40000);
  assert.equal(only.cash.chosen, true);

  // Edits and voids are counted.
  const e = post('2026-03-20', 'X', [{ account_id: id('6100'), debit: '5' }, { account_id: id('1000'), credit: '5' }]);
  L.updateEntry(db, e.id, { ...L.getEntry(db, e.id), description: 'changed', reason: 'fix', lines: L.getEntry(db, e.id).lines.map((l) => ({ account_id: l.account_id, debit: l.debit_cents / 100 || '', credit: l.credit_cents / 100 || '' })) });
  L.voidEntry(db, e.id, { reason: 'dup' });
  const after = L.dashboard(db, { as_of: '2026-03-31' });
  assert.equal(after.transactions.edited, 1);
  assert.equal(after.transactions.voided, 1);
  assert.equal(after.cash.total, 514950, 'voided entry does not move cash');
});

test('dashboard trend: 12 months, sums match the P&L, cash is month-end', () => {
  const { db } = setup();
  const d = L.dashboard(db, { as_of: '2026-03-31' });
  assert.equal(d.trend.length, 12);
  assert.equal(d.trend.at(-1).label, 'Mar 2026');
  assert.equal(d.trend[0].label, 'Apr 2025');
  const sum = (k) => d.trend.reduce((s, t) => s + t[k], 0);
  const pnl = L.incomeStatement(db, { from: '2025-04-01', to: '2026-03-31' });
  assert.equal(sum('revenue'), pnl.total_revenue);
  assert.equal(sum('expenses'), pnl.total_expenses);
  assert.deepEqual(d.trend.slice(-3).map((t) => t.cash), [500000, 540000, 514950]);
  assert.equal(d.top_expenses[0].total, 75050);
});
