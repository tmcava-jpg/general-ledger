const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../db');
const L = require('../ledger');
const R = require('../recurring');

function setup() {
  const db = openDb(':memory:');
  L.loadStarterChart(db);
  const id = (code) => L.listAccounts(db).find((a) => a.code === code).id;
  const lines = () => [{ account_id: id('6100'), debit: '1500' }, { account_id: id('1000'), credit: '1500' }];
  return { db, id, lines };
}

test('dates: month-end anchors, quarters, years, weeks', () => {
  assert.equal(R.addPeriod('2026-01-31', 'MONTHLY', 31), '2026-02-28');
  assert.equal(R.addPeriod('2026-02-28', 'MONTHLY', 31), '2026-03-31', 'returns to the 31st after a short month');
  assert.equal(R.addPeriod('2028-01-31', 'MONTHLY', 31), '2028-02-29', 'leap year');
  assert.equal(R.addPeriod('2026-11-15', 'QUARTERLY', 15), '2027-02-15');
  assert.equal(R.addPeriod('2026-12-28', 'WEEKLY', 28), '2027-01-04');
  assert.equal(R.addPeriod('2024-02-29', 'YEARLY', 29), '2025-02-28');
  assert.equal(R.referenceFor('RENT', 'MONTHLY', '2026-03-01'), 'RENT-2026-03');
  assert.equal(R.referenceFor('INS', 'YEARLY', '2026-03-01'), 'INS-2026');
  assert.equal(R.referenceFor('PAY', 'WEEKLY', '2026-03-06'), 'PAY-2026-03-06');
  assert.equal(R.defaultPrefix('RENT-01'), 'RENT');
  assert.equal(R.defaultPrefix('1234'), 'REC');
});

test('posting due entries catches up, uses unique references and stops at the end date', () => {
  const { db, lines } = setup();
  const s = R.createSchedule(db, { name: 'Shop rent', frequency: 'MONTHLY', next_date: '2026-01-31', end_date: '2026-04-30', reference_prefix: 'RENT', description: 'Monthly rent', lines: lines() });
  assert.equal(s.status, 'active');
  assert.deepEqual(s.upcoming, ['2026-01-31', '2026-02-28', '2026-03-31']);
  assert.equal(R.dueSummary(db, '2026-03-15').entries, 2);

  const r = R.postDue(db, { as_of: '2026-03-15', changed_by: 'TM' });
  assert.deepEqual(r.posted.map((p) => [p.date, p.reference]), [['2026-01-31', 'RENT-2026-01'], ['2026-02-28', 'RENT-2026-02']]);
  assert.equal(r.errors.length, 0);
  assert.equal(R.getSchedule(db, s.id).next_date, '2026-03-31');
  assert.equal(R.postDue(db, { as_of: '2026-03-15' }).posted.length, 0, 'running it again posts nothing');

  const e = L.getEntry(db, r.posted[0].entry_id);
  assert.equal(e.recurring_id, s.id);
  assert.equal(e.total_cents, 150000);
  assert.match(L.auditLog(db, { entry_id: e.id })[0].reason, /recurring entry "Shop rent"/);

  R.postDue(db, { as_of: '2026-12-31' });
  const done = R.getSchedule(db, s.id);
  assert.equal(done.status, 'ended');
  assert.equal(done.posted.length, 4);
  assert.ok(L.trialBalance(db, { as_of: '2026-12-31' }).balanced);
});

test('a taken reference or inactive account stops that schedule and is reported', () => {
  const { db, id, lines } = setup();
  const s = R.createSchedule(db, { name: 'Rent', frequency: 'MONTHLY', next_date: '2026-01-01', reference_prefix: 'RENT', description: 'Rent', lines: lines() });
  L.createEntry(db, { entry_date: '2026-02-01', reference: 'RENT-2026-02', description: 'typed by hand', lines: lines() });
  const r = R.postDue(db, { as_of: '2026-03-01' });
  assert.equal(r.posted.length, 1);
  assert.match(r.errors[0].message, /RENT-2026-02" is already used/);
  assert.equal(R.getSchedule(db, s.id).next_date, '2026-02-01', 'stays due until sorted out');
  R.skipNext(db, s.id);
  assert.equal(R.postDue(db, { as_of: '2026-03-01' }).posted[0].reference, 'RENT-2026-03');

  const other = R.createSchedule(db, { name: 'Ads', frequency: 'MONTHLY', next_date: '2026-04-01', reference_prefix: 'ADS', description: 'Ads',
    lines: [{ account_id: id('6400'), debit: '50' }, { account_id: id('1000'), credit: '50' }] });
  L.updateAccount(db, id('6400'), { is_active: false });
  assert.match(R.postDue(db, { as_of: '2026-04-30' }).errors.find((e) => e.recurring_id === other.id).message, /inactive/);
});

test('validation, pause, edit, delete', () => {
  const { db, id, lines } = setup();
  assert.throws(() => R.createSchedule(db, { name: 'x', frequency: 'MONTHLY', next_date: '2026-01-01', reference_prefix: 'X', description: 'x',
    lines: [{ account_id: id('6100'), debit: '10' }, { account_id: id('1000'), credit: '9' }] }), /out of balance/);
  const s = R.createSchedule(db, { name: 'Rent', frequency: 'MONTHLY', next_date: '2026-01-01', reference_prefix: 'RENT', description: 'Rent', lines: lines() });
  assert.throws(() => R.createSchedule(db, { name: 'Rent 2', frequency: 'MONTHLY', next_date: '2026-01-01', reference_prefix: 'rent', description: 'Rent', lines: lines() }), /prefix "RENT" is already used/);

  R.setPaused(db, s.id, true);
  assert.equal(R.postDue(db, { as_of: '2026-06-30' }).posted.length, 0, 'paused schedules do not post');
  R.setPaused(db, s.id, false);

  const edited = R.updateSchedule(db, s.id, { lines: [{ account_id: id('6100'), debit: '1600' }, { account_id: id('1000'), credit: '1600' }] });
  assert.equal(edited.total_cents, 160000);
  assert.equal(edited.next_date, '2026-01-01');

  const p = R.postDue(db, { as_of: '2026-01-31' });
  R.deleteSchedule(db, s.id);
  assert.equal(L.getEntry(db, p.posted[0].entry_id).status, 'posted', 'posted entries stay after a schedule is deleted');
  assert.equal(L.getEntry(db, p.posted[0].entry_id).recurring_id, null);
});

test('a new entry can start a schedule; an existing entry can be made recurring', () => {
  const { db, lines } = setup();
  const e = R.createEntryWithSchedule(db, { entry_date: '2026-01-31', reference: 'RENT-01', description: 'Rent', lines: lines(), repeat: { frequency: 'MONTHLY' } });
  const s = R.getSchedule(db, e.recurring.id);
  assert.equal(s.next_date, '2026-02-28');
  assert.equal(s.reference_prefix, 'RENT');
  assert.equal(s.posted.length, 1);
  // Schedule problems mean nothing is written.
  assert.throws(() => R.createEntryWithSchedule(db, { entry_date: '2026-01-31', reference: 'X-1', description: 'Rent', lines: lines(), repeat: { frequency: 'MONTHLY', reference_prefix: 'RENT' } }), /prefix/);
  assert.equal(L.findReference(db, 'X-1'), null);

  const loan = L.createEntry(db, { entry_date: '2026-01-15', reference: 'LOAN-1', description: 'Loan payment', lines: lines() });
  const s2 = R.scheduleFromEntry(db, loan.id, { frequency: 'QUARTERLY' });
  assert.equal(s2.next_date, '2026-04-15');
  assert.equal(s2.reference_prefix, 'LOAN');
  assert.throws(() => R.scheduleFromEntry(db, loan.id, { frequency: 'MONTHLY', next_date: '2026-01-01', reference_prefix: 'L2' }), /must be after/);
});

test('automatic posting: runs repeatedly without double-posting; problems are saved and cleared', () => {
  const { db, id, lines } = setup();
  const s = R.createSchedule(db, { name: 'Rent', frequency: 'MONTHLY', next_date: '2026-01-05', reference_prefix: 'RENT', description: 'Rent', lines: lines() });
  assert.equal(R.autoPost(db, '2026-02-10').posted.length, 2);
  assert.equal(R.autoPost(db, '2026-02-10').posted.length, 0, 'a second run the same day posts nothing');
  const e = L.getEntry(db, R.getSchedule(db, s.id).posted[0].id);
  assert.equal(L.auditLog(db, { entry_id: e.id })[0].changed_by, 'Automatic (recurring)');

  L.updateAccount(db, id('6100'), { is_active: false });
  R.autoPost(db, '2026-03-10');
  assert.deepEqual(R.problems(db).map((p) => p.name), ['Rent']);
  assert.match(R.problems(db)[0].last_error, /^2026-03-05: .*inactive/);
  L.updateAccount(db, id('6100'), { is_active: true });
  assert.equal(R.autoPost(db, '2026-03-10').posted.length, 1, 'retries on its own once fixed');
  assert.equal(R.problems(db).length, 0);
});
