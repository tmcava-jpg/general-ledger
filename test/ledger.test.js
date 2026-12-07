const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../db');
const L = require('../ledger');

function setup() {
  const db = openDb(':memory:');
  L.loadStarterChart(db);
  const acct = Object.fromEntries(L.listAccounts(db).map((a) => [a.code, a.id]));
  return { db, acct };
}
let refNo = 0;
const je = (date, description, lines, extra = {}) => ({ entry_date: date, description, reference: `REF-${++refNo}`, lines, ...extra });

test('amounts are parsed exactly as cents', () => {
  assert.equal(L.toCents('1,234.56'), 123456);
  assert.equal(L.toCents('0.1'), 10);
  assert.equal(L.toCents('$19.99'), 1999);
  assert.equal(L.toCents(''), 0);
  assert.throws(() => L.toCents('1.234'), L.ValidationError);
  assert.throws(() => L.toCents('-5'), L.ValidationError);
  assert.throws(() => L.toCents('abc'), L.ValidationError);
});

test('rejects invalid entries', () => {
  const { db, acct } = setup();
  const bad = [
    je('2026-01-05', 'one line', [{ account_id: acct['1000'], debit: '100' }]),
    je('2026-01-05', 'unbalanced', [{ account_id: acct['1000'], debit: '100' }, { account_id: acct['3000'], credit: '99.99' }]),
    je('2026-01-05', 'both sides', [{ account_id: acct['1000'], debit: '100', credit: '100' }, { account_id: acct['3000'], credit: '100' }]),
    je('2026-02-30', 'bad date', [{ account_id: acct['1000'], debit: '100' }, { account_id: acct['3000'], credit: '100' }]),
    je('2026-01-05', '', [{ account_id: acct['1000'], debit: '100' }, { account_id: acct['3000'], credit: '100' }]),
    je('2026-01-05', 'no reference', [{ account_id: acct['1000'], debit: '100' }, { account_id: acct['3000'], credit: '100' }], { reference: '  ' }),
    je('2026-01-05', 'zero line', [{ account_id: acct['1000'], debit: '100' }, { account_id: acct['3000'], credit: '100' }, { account_id: acct['6000'], memo: 'x' }]),
  ];
  for (const e of bad) assert.throws(() => L.createEntry(db, e), L.ValidationError, e.description);
  assert.equal(L.listEntries(db).length, 0);
});

test('reports tie out across fiscal years', () => {
  const { db, acct } = setup();
  const cust = L.createContact(db, { name: 'Acme Co', type: 'CUSTOMER' });
  L.createEntry(db, je('2025-01-02', 'Owner investment', [{ account_id: acct['1000'], debit: '10000' }, { account_id: acct['3000'], credit: '10000' }]));
  L.createEntry(db, je('2025-06-01', 'Invoice 1', [{ account_id: acct['1100'], debit: '2500' }, { account_id: acct['4100'], credit: '2500' }], { contact_id: cust.id }));
  L.createEntry(db, je('2025-07-01', 'Rent', [{ account_id: acct['6000'], debit: '1000' }, { account_id: acct['1000'], credit: '1000' }]));
  L.createEntry(db, je('2026-01-15', 'Payment on invoice 1', [{ account_id: acct['1000'], debit: '2000' }, { account_id: acct['1100'], credit: '2000' }], { contact_id: cust.id }));
  L.createEntry(db, je('2026-02-01', 'Multi-line: supplies + draw', [
    { account_id: acct['6300'], debit: '150.25' }, { account_id: acct['3100'], debit: '500' }, { account_id: acct['1000'], credit: '650.25' },
  ]));
  L.createEntry(db, je('2026-03-01', 'Depreciation', [{ account_id: acct['6700'], debit: '100' }, { account_id: acct['1510'], credit: '100' }]));

  const tb = L.trialBalance(db, { as_of: '2026-12-31' });
  assert.ok(tb.balanced);
  assert.equal(tb.total_debit, tb.total_credit);

  const pl25 = L.incomeStatement(db, { from: '2025-01-01', to: '2025-12-31' });
  assert.equal(pl25.net_income, 150000);
  const pl26 = L.incomeStatement(db, { from: '2026-01-01', to: '2026-12-31' });
  assert.equal(pl26.net_income, -25025);

  const bs = L.balanceSheet(db, { as_of: '2026-12-31' });
  assert.ok(bs.balanced, 'Assets = Liabilities + Equity');
  assert.equal(bs.prior_years_income, 150000);
  assert.equal(bs.current_year_income, -25025);
  // Contra-asset shows as a negative asset
  assert.equal(bs.assets.find((a) => a.code === '1510').balance, -10000);
  assert.ok(L.balanceSheet(db, { as_of: '2025-06-30' }).balanced);

  const gl = L.accountLedger(db, acct['1000'], { from: '2026-01-01', to: '2026-12-31' });
  assert.equal(gl.opening_balance, 900000);
  assert.equal(gl.closing_balance, 900000 + 200000 - 65025);
  assert.equal(gl.rows.at(-1).balance, gl.closing_balance);

  const ca = L.contactActivity(db, cust.id);
  assert.equal(ca.entries.length, 2);
  assert.equal(ca.balances.find((b) => b.code === '1100').balance, 50000); // still owes $500
});

test('edits are re-validated and recorded in the audit log', () => {
  const { db, acct } = setup();
  const e = L.createEntry(db, je('2026-01-05', 'Rent', [{ account_id: acct['6000'], debit: '1000' }, { account_id: acct['1000'], credit: '1000' }]));
  const edit = je('2026-01-05', 'Rent (Jan)', [{ account_id: acct['6000'], debit: '1200' }, { account_id: acct['1000'], credit: '1200' }], { changed_by: 'TM' });

  assert.throws(() => L.updateEntry(db, e.id, edit), /reason/);
  assert.throws(() => L.updateEntry(db, e.id, { ...edit, reason: 'x', lines: [{ account_id: acct['6000'], debit: '1200' }, { account_id: acct['1000'], credit: '1000' }] }), /out of balance/);
  assert.equal(L.getEntry(db, e.id).total_cents, 100000, 'failed edit leaves entry unchanged');

  L.updateEntry(db, e.id, { ...edit, reason: 'Rent increased' });
  const log = L.auditLog(db, { entry_id: e.id });
  assert.deepEqual(log.map((r) => r.action), ['UPDATE', 'CREATE']);
  assert.equal(log[0].reason, 'Rent increased');
  assert.equal(log[0].changed_by, 'TM');
  assert.equal(log[0].before.lines[0].debit_cents, 100000);
  assert.equal(log[0].after.lines[0].debit_cents, 120000);
  assert.ok(L.getEntry(db, e.id).updated_at);
  assert.equal(L.listEntries(db)[0].edit_count, 1);

  assert.throws(() => db.exec('DELETE FROM audit_log'), /append-only/);
});

test('voided entries drop out of every report but stay in history', () => {
  const { db, acct } = setup();
  const e = L.createEntry(db, je('2026-01-05', 'Sale', [{ account_id: acct['1000'], debit: '500' }, { account_id: acct['4000'], credit: '500' }]));
  assert.throws(() => L.voidEntry(db, e.id, {}), /reason/);
  L.voidEntry(db, e.id, { reason: 'Duplicate' });
  assert.equal(L.trialBalance(db, { as_of: '2026-12-31' }).rows.length, 0);
  assert.equal(L.incomeStatement(db, { from: '2026-01-01', to: '2026-12-31' }).net_income, 0);
  assert.equal(L.accountLedger(db, acct['1000']).rows.length, 0);
  assert.equal(L.listEntries(db).length, 1);
  assert.throws(() => L.updateEntry(db, e.id, { reason: 'x' }), /voided/);
});

test('account rules', () => {
  const { db, acct } = setup();
  assert.throws(() => L.createAccount(db, { code: '1000', name: 'Dup', type: 'ASSET' }), /already exists/);
  L.createEntry(db, je('2026-01-05', 'x', [{ account_id: acct['1000'], debit: '1' }, { account_id: acct['3000'], credit: '1' }]));
  assert.throws(() => L.updateAccount(db, acct['1000'], { type: 'EXPENSE' }), /Cannot change the type/);
  L.updateAccount(db, acct['6900'], { is_active: false });
  assert.throws(() => L.createEntry(db, je('2026-01-05', 'x', [{ account_id: acct['6900'], debit: '1' }, { account_id: acct['1000'], credit: '1' }])), /inactive/);
});

test('chart of accounts starts empty; starter chart is optional and never overwrites', () => {
  const db = openDb(':memory:');
  assert.equal(L.listAccounts(db).length, 0);
  L.createAccount(db, { code: '1000', name: 'Operating Account', type: 'ASSET' });
  const r = L.loadStarterChart(db);
  assert.equal(r.skipped, 1);
  assert.equal(r.added, L.starterChart().length - 1);
  assert.equal(L.listAccounts(db).find((a) => a.code === '1000').name, 'Operating Account');
  assert.equal(L.loadStarterChart(db).added, 0, 'loading twice adds nothing');
});

test('only unused accounts can be deleted', () => {
  const { db, acct } = setup();
  L.createEntry(db, je('2026-01-05', 'x', [{ account_id: acct['1000'], debit: '1' }, { account_id: acct['3000'], credit: '1' }]));
  assert.throws(() => L.deleteAccount(db, acct['1000']), /deactivate it instead/);
  L.deleteAccount(db, acct['6900']);
  assert.equal(L.listAccounts(db).some((a) => a.code === '6900'), false);
});
