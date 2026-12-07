const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../db');
const L = require('../ledger');
const { runImport } = require('../importer');

function setup() {
  const db = openDb(':memory:');
  L.loadStarterChart(db);
  const id = (code) => L.listAccounts(db).find((a) => a.code === code).id;
  const entry = (reference, extra = {}) => ({
    entry_date: '2026-03-01', reference, description: 'Rent',
    lines: [{ account_id: id('6100'), debit: '100' }, { account_id: id('1000'), credit: '100' }], ...extra,
  });
  return { db, id, entry };
}

test('references must be unique; the message suggests the next free number', () => {
  const { db, entry } = setup();
  const first = L.createEntry(db, entry('INV-0099'));
  L.createEntry(db, entry('INV-0100'));
  assert.throws(() => L.createEntry(db, entry('INV-0099')), /already used by entry #1.*"INV-0101" is available/);
  assert.throws(() => L.createEntry(db, entry('  inv-0099 ')), /already used/, 'case and spacing are ignored');

  const chk = L.checkReference(db, 'INV-0099');
  assert.equal(chk.in_use, true);
  assert.equal(chk.entry.id, first.id);
  assert.equal(chk.suggestion, 'INV-0101');
  assert.equal(L.checkReference(db, 'INV-0099', first.id).in_use, false, 'an entry does not clash with itself');
  L.createEntry(db, entry('Deposit'));
  assert.equal(L.suggestReference(db, 'Deposit'), 'Deposit-2');

  // Editing to a used number is blocked; keeping its own number is fine.
  const third = L.createEntry(db, entry('CHK-1'));
  assert.throws(() => L.updateEntry(db, third.id, { ...entry('INV-0100'), reason: 'x' }), /already used/);
  L.updateEntry(db, third.id, { ...entry('CHK-1'), description: 'Rent March', reason: 'wording' });

  // A voided entry frees its number.
  L.voidEntry(db, first.id, { reason: 'wrong' });
  assert.ok(L.createEntry(db, entry('INV-0099')).id);
});

test('older duplicate references stay editable and are flagged in the list', () => {
  const { db, entry } = setup();
  const a = L.createEntry(db, entry('LOAN-001'));
  const b = L.createEntry(db, entry('TEMP'));
  db.prepare("UPDATE journal_entries SET reference = 'LOAN-001' WHERE id = ?").run(b.id); // as if entered before the rule
  L.updateEntry(db, b.id, { ...entry('LOAN-001'), description: 'Loan payment', reason: 'wording' });
  const list = L.listEntries(db);
  assert.deepEqual(list.map((e) => e.duplicate_ref_count).sort(), [1, 1]);
  L.updateEntry(db, b.id, { ...entry('LOAN-002'), description: 'Loan payment', reason: 'fix duplicate' });
  assert.ok(L.listEntries(db).every((e) => e.duplicate_ref_count === 0));
  assert.ok(a.id);
});

test('accounts and contacts cannot be added twice', () => {
  const { db } = setup();
  assert.throws(() => L.createAccount(db, { code: '1001', name: 'cash - checking', type: 'ASSET' }), /already exists \(code 1000\)/);
  L.createContact(db, { name: 'Acme, Inc.', type: 'CUSTOMER', email: 'ap@acme.com' });
  assert.throws(() => L.createContact(db, { name: 'ACME Inc', type: 'CUSTOMER' }), /already a customer card for "Acme, Inc\."/);
  assert.throws(() => L.createContact(db, { name: 'Acme Holdings', type: 'CUSTOMER', email: 'AP@acme.com' }), /already belongs to the customer "Acme, Inc\."/);
  // The same business as a vendor is a separate card, and that's allowed.
  assert.equal(L.createContact(db, { name: 'Acme, Inc.', type: 'VENDOR', email: 'ap@acme.com' }).type, 'VENDOR');
  assert.throws(() => L.createContact(db, { name: 'Zed', type: 'BOTH' }), /customer or a vendor, not both/);
  assert.equal(L.loadStarterChart(db).added, 0, 'loading the starter chart again adds nothing');
});

test('imports: the same file twice is refused; nothing-new files do nothing', () => {
  const { db } = setup();
  const csv = 'code,name,type\n7000,Travel,Expense\n';
  assert.ok(runImport(db, 'accounts', { csv, commit: true, filename: 'a.csv' }).committed);
  // Same content, different line endings and file name: still the same file.
  assert.throws(() => runImport(db, 'accounts', { csv: '﻿code,name,type\r\n7000,Travel,Expense\r\n\r\n', filename: 'b.csv' }), /already imported .*"a\.csv"/);
  // A different file whose rows all exist already: nothing to do, nothing committed.
  const same = runImport(db, 'accounts', { csv: 'code,name,type\n7000,Travel,Expense\n1000,Cash - Checking,Asset\n', commit: true });
  assert.equal(same.committed, false);
  assert.equal(same.nothing_new, true);
  assert.match(same.notice, /Nothing to import/);
  // Duplicate names within one file / against the chart.
  assert.match(runImport(db, 'accounts', { csv: 'code,name,type\n7100,Meals,Expense\n7200,meals,Expense\n' }).errors[0].message, /used twice in the file/);
  assert.match(runImport(db, 'accounts', { csv: 'code,name,type\n7300,TRAVEL,Expense\n' }).errors[0].message, /already exists \(code 7000\)/);

  // Contacts match loosely, so a re-typed name updates instead of duplicating.
  runImport(db, 'contacts', { csv: 'name,type\n"Acme, Inc.",Customer\n', commit: true });
  const c = runImport(db, 'contacts', { csv: 'name,type,email\nACME Inc,Customer,ar@acme.com\n' });
  assert.equal(c.created, 0);
  assert.equal(c.updated, 1);
  assert.match(runImport(db, 'contacts', { csv: 'name,type\nBo,Vendor\nbo.,Vendor\n' }).errors[0].message, /more than once/);
});

test('imports: transaction references are unique within the file and against the books', () => {
  const { db } = setup();
  const hdr = 'entry,date,reference,description,account,debit,credit\n';
  const one = `${hdr}1,2026-03-01,INV-1,Sale,1000,50,\n1,2026-03-01,INV-1,Sale,4000,,50\n`;
  assert.ok(runImport(db, 'transactions', { csv: one, commit: true }).committed);
  // Same entries saved again with an extra column: not the same file, but the reference gives it away.
  const again = runImport(db, 'transactions', { csv: one.replace(/\n/g, ',\n').replace('credit,', 'credit,note'), commit: true });
  assert.equal(again.committed, false);
  assert.match(again.errors[0].message, /INV-1" is already on your books \(entry #1/);
  const twice = `${hdr}1,2026-03-02,INV-2,Sale,1000,10,\n1,2026-03-02,INV-2,Sale,4000,,10\n2,2026-03-03,inv-2,Sale,1000,20,\n2,2026-03-03,inv-2,Sale,4000,,20\n`;
  assert.match(runImport(db, 'transactions', { csv: twice }).errors[0].message, /also used by entry 1 in this file/);
  // Same date + amount + contact under a new number: imported, but flagged for a look.
  const similar = runImport(db, 'transactions', { csv: `${hdr}1,2026-03-01,INV-9,Sale,1000,50,\n1,2026-03-01,INV-9,Sale,4000,,50\n` });
  assert.equal(similar.errors.length, 0);
  assert.match(similar.warnings[0].message, /same date and amount as existing entry #1/);
});

test('contact import: a vendor row for an existing customer makes a separate vendor card', () => {
  const db = openDb(':memory:');
  L.createContact(db, { name: 'Mariano Rivera', type: 'CUSTOMER' });
  const r = runImport(db, 'contacts', { csv: 'name,type\nmariano rivera,Vendor\nMARIANO RIVERA,Customer\n', commit: true });
  assert.equal(r.created, 1);
  assert.equal(r.unchanged, 1);
  assert.deepEqual(L.listContacts(db).map((c) => [c.name, c.type]).sort(), [['Mariano Rivera', 'CUSTOMER'], ['mariano rivera', 'VENDOR']]);
  // With both cards on file, a row without a type is ambiguous.
  assert.match(runImport(db, 'contacts', { csv: 'name,phone\nMariano Rivera,555\n' }).errors[0].message, /both a customer card and a vendor card/);
});
