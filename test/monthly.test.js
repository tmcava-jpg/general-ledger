const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../db');
const L = require('../ledger');

let refNo = 0;
function setup() {
  const db = openDb(':memory:');
  L.loadStarterChart(db);
  const id = (code) => L.listAccounts(db).find((a) => a.code === code).id;
  const post = (date, lines) => L.createEntry(db, { entry_date: date, reference: `R-${++refNo}`, description: 'x', lines });
  return { db, id, post };
}

test('month periods are calendar months, clipped at the ends', () => {
  const p = L.monthPeriods('2026-01-15', '2026-03-10');
  assert.deepEqual(p.map((x) => [x.label, x.from, x.to, x.partial]), [
    ['Jan 2026', '2026-01-15', '2026-01-31', true],
    ['Feb 2026', '2026-02-01', '2026-02-28', false],
    ['Mar 2026', '2026-03-01', '2026-03-10', true],
  ]);
  assert.equal(L.monthPeriods('2025-11-01', '2026-02-28').map((x) => x.label).join(), 'Nov 2025,Dec 2025,Jan 2026,Feb 2026');
  assert.equal(L.monthPeriods('2024-02-01', '2024-02-29')[0].partial, false, 'leap year end of month');
  assert.throws(() => L.monthPeriods('2020-01-01', '2026-01-01'), /36 months or fewer/);
});

test('monthly P&L columns add up to the full-period P&L', () => {
  const { db, id, post } = setup();
  const electric = L.createAccount(db, { code: '6110', name: 'Electric', type: 'EXPENSE', parent_id: id('6100') });
  post('2026-01-10', [{ account_id: id('1000'), debit: '1000' }, { account_id: id('4000'), credit: '1000' }]);
  post('2026-02-10', [{ account_id: id('1000'), debit: '1500.25' }, { account_id: id('4000'), credit: '1500.25' }]);
  post('2026-02-11', [{ account_id: electric.id, debit: '120' }, { account_id: id('1000'), credit: '120' }]);
  post('2026-03-05', [{ account_id: id('6100'), debit: '30' }, { account_id: id('1000'), credit: '30' }]);

  const m = L.incomeStatementByMonth(db, { from: '2026-01-01', to: '2026-03-31' });
  const full = L.incomeStatement(db, { from: '2026-01-01', to: '2026-03-31' });
  const sum = (a) => a.reduce((s, x) => s + x, 0);
  assert.deepEqual(m.periods.map((p) => p.label), ['Jan 2026', 'Feb 2026', 'Mar 2026']);
  assert.deepEqual(m.total_revenue, [100000, 150025, 0]);
  assert.equal(sum(m.net_income), full.net_income);
  assert.equal(sum(m.total_expenses), full.total_expenses);
  const util = m.expenses.find((n) => n.code === '6100');
  assert.deepEqual(util.totals, [0, 12000, 3000], 'parent total rolls up sub-accounts per month');
  assert.deepEqual(util.balances, [0, 0, 3000], "parent's own postings per month");
  assert.ok(util.own_active);
  assert.deepEqual(m.expenses.find((n) => n.code === '6110').balances, [0, 12000, 0]);
});

test('monthly balance sheet uses month-end balances and balances every month', () => {
  const { db, id, post } = setup();
  post('2025-12-15', [{ account_id: id('1000'), debit: '5000' }, { account_id: id('3000'), credit: '5000' }]);
  post('2025-12-20', [{ account_id: id('1000'), debit: '700' }, { account_id: id('4000'), credit: '700' }]);
  post('2026-01-20', [{ account_id: id('1000'), debit: '300' }, { account_id: id('4000'), credit: '300' }]);
  post('2026-02-03', [{ account_id: id('6000'), debit: '200' }, { account_id: id('1000'), credit: '200' }]);

  const m = L.balanceSheetByMonth(db, { from: '2025-12-01', to: '2026-02-15' });
  assert.deepEqual(m.periods.map((p) => p.as_of), ['2025-12-31', '2026-01-31', '2026-02-15']);
  assert.deepEqual(m.total_assets, [570000, 600000, 580000]);
  assert.deepEqual(m.balanced, [true, true, true]);
  // New fiscal year: December income moves to prior years, January starts current year
  assert.deepEqual(m.prior_years_income, [0, 70000, 70000]);
  assert.deepEqual(m.current_year_income, [70000, 30000, 10000]);
  // Each column matches the single-date balance sheet
  for (const [i, p] of m.periods.entries()) {
    assert.equal(m.total_assets[i], L.balanceSheet(db, { as_of: p.as_of }).total_assets);
  }
});
