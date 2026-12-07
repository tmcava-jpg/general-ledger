const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { openDb } = require('../db');
const L = require('../ledger');
const R = require('../recurring');
const { runImport } = require('../importer');

test('older combined cards are split; vendor-side entries move to the new vendor card', () => {
  const db = openDb(':memory:');
  L.loadStarterChart(db);
  const id = (code) => L.listAccounts(db).find((a) => a.code === code).id;
  // Simulate an older database: a card that was both (the database now refuses new ones, so drop the guard first).
  db.exec('DROP TRIGGER contacts_one_type_insert');
  db.prepare("INSERT INTO contacts (name, type, email) VALUES ('Mariano Rivera', 'BOTH', 'm@x.com')").run();
  const m = L.listContacts(db)[0].id;
  const sale = L.createEntry(db, { entry_date: '2026-04-04', reference: 'INV-1', description: 'Sale', contact_id: m,
    lines: [{ account_id: id('1100'), debit: '1475' }, { account_id: id('4000'), credit: '1475' }] });
  const bill = L.createEntry(db, { entry_date: '2026-04-06', reference: 'BILL-1', description: 'Bill', contact_id: m,
    lines: [{ account_id: id('1200'), debit: '820' }, { account_id: id('2000'), credit: '820' }] });
  const rec = R.createSchedule(db, { name: 'Stems', frequency: 'MONTHLY', next_date: '2027-01-01', reference_prefix: 'ST', description: 'Stems', contact_id: m,
    lines: [{ account_id: id('5000'), debit: '50' }, { account_id: id('1000'), credit: '50' }] });

  const tbBefore = L.trialBalance(db, { as_of: '2026-12-31' });
  const [s] = L.splitCombinedContacts(db);
  assert.equal(s.moved_to_vendor, 1);
  const cards = L.listContacts(db);
  assert.deepEqual(cards.map((c) => [c.name, c.type, c.email]).sort(), [['Mariano Rivera', 'CUSTOMER', 'm@x.com'], ['Mariano Rivera', 'VENDOR', 'm@x.com']]);
  assert.equal(L.getEntry(db, sale.id).contact_id, s.customer_id);
  assert.equal(L.getEntry(db, bill.id).contact_id, s.vendor_id);
  assert.equal(R.getSchedule(db, rec.id).contact_id, s.vendor_id);
  assert.deepEqual(L.trialBalance(db, { as_of: '2026-12-31' }), tbBefore, 'balances are unchanged');
  assert.equal(L.contactActivity(db, s.customer_id).entries.length, 1);
  assert.equal(L.contactActivity(db, s.vendor_id).entries.length, 1);
  assert.deepEqual(L.splitCombinedContacts(db), [], 'runs once');
});

test('the database itself refuses a combined card', () => {
  const db = openDb(':memory:');
  assert.throws(() => db.prepare("INSERT INTO contacts (name, type) VALUES ('X', 'BOTH')").run(), /customer or a vendor, not both/);
  const c = L.createContact(db, { name: 'Y', type: 'CUSTOMER' });
  assert.throws(() => db.prepare("UPDATE contacts SET type = 'BOTH' WHERE id = ?").run(c.id), /not both/);
  assert.ok(DatabaseSync);
});

test('transaction import picks the right card when a customer and vendor share a name', () => {
  const db = openDb(':memory:');
  L.loadStarterChart(db);
  const cust = L.createContact(db, { name: 'Acme', type: 'CUSTOMER' });
  const vend = L.createContact(db, { name: 'Acme', type: 'VENDOR' });
  const hdr = 'entry,date,reference,description,contact,account,debit,credit\n';
  const csv = hdr
    + '1,2026-03-01,INV-1,Sale,Acme,1100,100,\n1,2026-03-01,INV-1,Sale,Acme,4000,,100\n'
    + '2,2026-03-02,BILL-1,Bill,acme,6300,40,\n2,2026-03-02,BILL-1,Bill,acme,2000,,40\n';
  const r = runImport(db, 'transactions', { csv, commit: true });
  assert.ok(r.committed, JSON.stringify(r.errors));
  const list = L.listEntries(db);
  assert.equal(L.getEntry(db, list.find((e) => e.reference === 'INV-1').id).contact_id, cust.id);
  assert.equal(L.getEntry(db, list.find((e) => e.reference === 'BILL-1').id).contact_id, vend.id);

  // Cash between banks says nothing about the side: needs a contact_type.
  const unclear = hdr + '1,2026-03-03,X-1,Transfer,Acme,1000,5,\n1,2026-03-03,X-1,Transfer,Acme,1050,,5\n';
  assert.match(runImport(db, 'transactions', { csv: unclear }).errors[0].message, /contact_type/);
  const typed = unclear.replace('debit,credit', 'debit,credit,contact type').replace(/\n1,/g, '\n1,').split('\n').map((l, i) => (i && l ? l + ',Vendor' : l)).join('\n');
  const t = runImport(db, 'transactions', { csv: typed, commit: true });
  assert.ok(t.committed, JSON.stringify(t.errors));
  assert.equal(L.getEntry(db, L.listEntries(db).find((e) => e.reference === 'X-1').id).contact_id, vend.id);

  // Exports carry the contact type so they import back to the same cards.
  assert.deepEqual([...new Set(L.exportEntryLines(db).map((l) => l.contact_type))].sort(), ['Customer', 'Vendor']);
});
