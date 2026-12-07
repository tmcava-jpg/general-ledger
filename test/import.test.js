const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../db');
const L = require('../ledger');
const { parseCsv, runImport, TEMPLATES } = require('../importer');

test('CSV parser handles quotes, commas, newlines, BOM and CRLF', () => {
  const rows = parseCsv('﻿a,b,c\r\n"x, y","say ""hi""","multi\nline"\r\n\r\n1,2,3');
  assert.deepEqual(rows.map((r) => r.cells), [['a', 'b', 'c'], ['x, y', 'say "hi"', 'multi\nline'], ['1', '2', '3']]);
  assert.equal(rows[2].line, 5); // file line numbers survive multi-line fields
});

test('templates import cleanly in order: accounts, contacts, transactions', () => {
  const db = openDb(':memory:');
  const a = runImport(db, 'accounts', { csv: TEMPLATES.accounts, commit: true });
  assert.ok(a.committed);
  assert.equal(a.created + a.updated + a.unchanged, 8);
  const c = runImport(db, 'contacts', { csv: TEMPLATES.contacts, commit: true });
  assert.equal(c.created, 2);
  const t = runImport(db, 'transactions', { csv: TEMPLATES.transactions, commit: true, changed_by: 'TM', filename: 'jan.csv' });
  assert.ok(t.committed, JSON.stringify(t.errors));
  assert.equal(t.created, 2);
  assert.equal(t.total_cents, 350000);
  assert.ok(L.trialBalance(db, { as_of: '2026-12-31' }).balanced);
  const log = L.auditLog(db);
  assert.match(log[0].reason, /Imported from jan\.csv/);
  assert.equal(log[0].changed_by, 'TM');

  // Re-importing the same file is refused outright.
  assert.throws(() => runImport(db, 'transactions', { csv: TEMPLATES.transactions, commit: false }), /already imported .*jan\.csv/);
});

test('preview never writes, and one bad row blocks the whole import', () => {
  const db = openDb(':memory:');
  L.loadStarterChart(db);
  const before = L.listAccounts(db).length;
  const csv = 'Account Number,Account Name,Account Type\n7000,Travel,Expense\n7100,Meals,Expenses\n7200,Bad,Spaceship\n';
  const preview = runImport(db, 'accounts', { csv });
  assert.equal(preview.committed, false);
  assert.equal(preview.errors.length, 1);
  assert.equal(preview.errors[0].row, 4);
  assert.equal(L.listAccounts(db).length, before);
  const real = runImport(db, 'accounts', { csv, commit: true });
  assert.equal(real.committed, false);
  assert.equal(L.listAccounts(db).length, before, 'nothing imported when any row fails');
  runImport(db, 'accounts', { csv: csv.replace('Spaceship', 'Expense'), commit: true });
  assert.equal(L.listAccounts(db).length, before + 3);
});

test('existing accounts and contacts are updated, not duplicated', () => {
  const db = openDb(':memory:');
  L.loadStarterChart(db);
  const r = runImport(db, 'accounts', { csv: 'code,name,type\n1000,Operating Checking,Asset\n6000,Rent Expense,Expense\n', commit: true });
  assert.equal(r.updated, 1);
  assert.equal(r.unchanged, 1);
  assert.equal(L.listAccounts(db).find((a) => a.code === '1000').name, 'Operating Checking');

  runImport(db, 'contacts', { csv: 'name,email\nAcme,a@acme.example\n', default_type: 'Customer', commit: true });
  runImport(db, 'contacts', { csv: 'name,phone\nAcme,\n', default_type: 'Vendor', commit: true });
  assert.equal(L.listContacts(db)[0].type, 'CUSTOMER', 'default type never changes an existing contact');
  assert.match(runImport(db, 'contacts', { csv: 'name,type,phone\nACME,Both,555\n' }).errors[0].message, /customer or a vendor, not both/);
  runImport(db, 'contacts', { csv: 'name,type,phone\nACME,Customer,555\n', commit: true });
  const contacts = L.listContacts(db);
  assert.equal(contacts.length, 1);
  assert.equal(contacts[0].phone, '555');
  assert.equal(contacts[0].email, 'a@acme.example', 'blank cell keeps existing email');
});

test('transaction rows are validated per entry', () => {
  const db = openDb(':memory:');
  L.loadStarterChart(db);
  const head = 'entry,date,reference,description,contact,account,memo,debit,credit\n';
  const cases = {
    unbalanced: '1,2026-01-05,R1,x,,1000,,100,\n1,2026-01-05,R1,x,,4000,,,90\n',
    unknownAccount: '1,2026-01-05,R1,x,,9999,,100,\n1,2026-01-05,R1,x,,4000,,,100\n',
    unknownContact: '1,2026-01-05,R1,x,Nobody,1000,,100,\n1,2026-01-05,R1,x,Nobody,4000,,,100\n',
    mixedDates: '1,2026-01-05,R1,x,,1000,,100,\n1,2026-01-06,R1,x,,4000,,,100\n',
    negative: '1,2026-01-05,R1,x,,1000,,-100,\n1,2026-01-05,R1,x,,4000,,,-100\n',
    badDate: '1,13/45/2026,R1,x,,1000,,100,\n1,13/45/2026,R1,x,,4000,,,100\n',
    singleLine: '1,2026-01-05,R1,x,,1000,,100,\n',
    noReference: '1,2026-01-05,,x,,1000,,100,\n1,2026-01-05,,x,,4000,,,100\n',
  };
  for (const [name, rows] of Object.entries(cases)) {
    const r = runImport(db, 'transactions', { csv: head + rows, commit: true });
    assert.equal(r.committed, false, name);
    assert.equal(r.errors.length, 1, name);
  }
  // US dates, account names, $ and commas are accepted
  const ok = runImport(db, 'transactions', { csv: head + '7,1/5/2026,R7,x,,Cash - Checking,,"$1,000.50",\n7,1/5/2026,R7,x,,4000,,,1000.50\n', commit: true });
  assert.ok(ok.committed, JSON.stringify(ok.errors));
  assert.equal(L.listEntries(db)[0].entry_date, '2026-01-05');
  assert.equal(L.listEntries(db).length, 1);
});

test('missing required columns are reported clearly', () => {
  const db = openDb(':memory:');
  assert.throws(() => runImport(db, 'transactions', { csv: 'date,account,debit\n2026-01-01,1000,5\n' }), /Missing required column\(s\): entry, reference, credit/);
});
