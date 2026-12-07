// CSV import for accounts, customers/vendors, and journal entries.
// Every import runs inside one transaction. Preview = full run + ROLLBACK, so what you preview is
// exactly what gets imported. A real import commits only if every row is valid (all-or-nothing).
const crypto = require('node:crypto');
const L = require('./ledger');

// ---------- CSV parsing (RFC 4180: quoted fields, embedded commas/quotes/newlines) ----------
function parseCsv(text) {
  text = String(text || '').replace(/^﻿/, '');
  const rows = [];
  let row = [], field = '', inQuotes = false, line = 1, rowLine = 1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') inQuotes = false;
      else { if (ch === '\n') line++; field += ch; }
    } else if (ch === '"') inQuotes = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push({ line: rowLine, cells: row });
      row = []; field = ''; line++; rowLine = line;
    } else field += ch;
  }
  if (inQuotes) throw new L.ValidationError('The file has an unclosed quote (")');
  if (field !== '' || row.length) { row.push(field); rows.push({ line: rowLine, cells: row }); }
  return rows.filter((r) => r.cells.some((c) => c.trim() !== '')); // drop blank lines
}

const norm = (h) => h.trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// Turns CSV text into objects keyed by our column names, using header aliases.
function readTable(text, columns) {
  const rows = parseCsv(text);
  if (rows.length === 0) throw new L.ValidationError('The file is empty');
  const header = rows[0].cells.map(norm);
  const index = {};
  for (const [key, { aliases }] of Object.entries(columns)) {
    const i = header.findIndex((h) => aliases.includes(h));
    if (i >= 0) index[key] = i;
  }
  const missing = Object.entries(columns).filter(([k, c]) => c.required && index[k] === undefined).map(([k]) => k);
  if (missing.length) {
    throw new L.ValidationError(`Missing required column(s): ${missing.join(', ')}. Found: ${rows[0].cells.join(', ')}`);
  }
  return {
    present: index,
    records: rows.slice(1).map((r) => {
      const o = { _row: r.line };
      for (const [k, i] of Object.entries(index)) o[k] = (r.cells[i] ?? '').trim();
      return o;
    }),
  };
}

// ---------- value parsing ----------
const ACCOUNT_TYPES = {
  asset: 'ASSET', assets: 'ASSET',
  liability: 'LIABILITY', liabilities: 'LIABILITY',
  equity: 'EQUITY',
  revenue: 'REVENUE', income: 'REVENUE', 'other income': 'REVENUE', sales: 'REVENUE',
  expense: 'EXPENSE', expenses: 'EXPENSE', 'cost of goods sold': 'EXPENSE', cogs: 'EXPENSE', 'other expense': 'EXPENSE',
};
const CONTACT_TYPES = {
  customer: 'CUSTOMER', client: 'CUSTOMER',
  vendor: 'VENDOR', supplier: 'VENDOR',
  // Recognized only to explain that a card can't be both.
  both: 'BOTH', 'customer vendor': 'BOTH', 'customer and vendor': 'BOTH', 'customer & vendor': 'BOTH',
};
const BOTH_MESSAGE = 'A card must be a customer or a vendor, not both. Put this name on two rows: one with type Customer and one with type Vendor';
const KIND = { CUSTOMER: 'customer', VENDOR: 'vendor' };

function parseBool(v) {
  const s = norm(v || '');
  if (s === '') return undefined;
  if (['yes', 'y', 'true', '1', 'active'].includes(s)) return true;
  if (['no', 'n', 'false', '0', 'inactive'].includes(s)) return false;
  throw new L.ValidationError(`"${v}" is not yes/no`);
}

// Accepts YYYY-MM-DD or US-style M/D/YYYY.
function parseDate(v) {
  const s = (v || '').trim();
  let iso = s;
  const us = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (us) iso = `${us[3]}-${us[1].padStart(2, '0')}-${us[2].padStart(2, '0')}`;
  if (!L.isValidDate(iso)) throw new L.ValidationError(`"${v}" is not a valid date (use YYYY-MM-DD or MM/DD/YYYY)`);
  return iso;
}

// ---------- column definitions + templates ----------
const COLUMNS = {
  accounts: {
    code: { required: true, aliases: ['code', 'account code', 'account number', 'number', 'account no', 'acct'] },
    name: { required: true, aliases: ['name', 'account name', 'account', 'description'] },
    type: { required: true, aliases: ['type', 'account type', 'category'] },
    active: { aliases: ['active', 'is active', 'status'] },
    parent: { aliases: ['parent', 'parent code', 'parent account', 'sub account of', 'subaccount of', 'parent account code'] },
  },
  contacts: {
    name: { required: true, aliases: ['name', 'customer', 'vendor', 'contact', 'company', 'display name'] },
    type: { aliases: ['type', 'contact type', 'kind'] },
    email: { aliases: ['email', 'e mail', 'email address'] },
    phone: { aliases: ['phone', 'phone number', 'telephone'] },
    active: { aliases: ['active', 'is active', 'status'] },
  },
  transactions: {
    entry: { required: true, aliases: ['entry', 'entry no', 'entry number', 'entry id', 'je', 'je no', 'journal', 'journal no', 'group'] },
    date: { required: true, aliases: ['date', 'entry date', 'transaction date'] },
    reference: { required: true, aliases: ['reference', 'ref', 'ref no', 'reference no', 'reference number', 'number', 'num', 'doc no', 'invoice', 'invoice no', 'check no'] },
    description: { aliases: ['description', 'entry description', 'details'] },
    contact: { aliases: ['contact', 'customer', 'vendor', 'customer vendor', 'name', 'payee'] },
    // Only needed when a customer and a vendor share a name: Customer or Vendor.
    contact_type: { aliases: ['contact type', 'customer vendor type', 'customer or vendor', 'party type'] },
    account: { required: true, aliases: ['account', 'account code', 'account number', 'acct', 'gl account'] },
    memo: { aliases: ['memo', 'line memo', 'line description'] },
    debit: { required: true, aliases: ['debit', 'debits', 'dr', 'debit amount'] },
    credit: { required: true, aliases: ['credit', 'credits', 'cr', 'credit amount'] },
  },
};

const TEMPLATES = {
  accounts: 'code,name,type,active,parent\n1000,Cash - Checking,Asset,yes,\n1100,Accounts Receivable,Asset,yes,\n2000,Accounts Payable,Liability,yes,\n3000,Owner\'s Capital,Equity,yes,\n4100,Service Revenue,Revenue,yes,\n6000,Rent Expense,Expense,yes,\n6010,Office Rent,Expense,yes,6000\n6020,Storage Rent,Expense,yes,6000\n',
  contacts: 'name,type,email,phone\nAcme Corp,Customer,billing@acme.example,555-0100\nOffice Landlord LLC,Vendor,,555-0199\n',
  transactions:
    'entry,date,reference,description,contact,account,memo,debit,credit\n' +
    '1,2026-01-31,INV-1001,January consulting,Acme Corp,1100,,1500.00,\n' +
    '1,2026-01-31,INV-1001,January consulting,Acme Corp,4100,,,1500.00\n' +
    '2,2026-02-01,BILL-77,February rent,Office Landlord LLC,6000,,2000.00,\n' +
    '2,2026-02-01,BILL-77,February rent,Office Landlord LLC,2000,,,2000.00\n',
};

// ---------- importers ----------
// Three passes so row order never matters:
// 1) create/update code, name, type (and re-activations), 2) set parents by code,
// 3) apply deactivations, sub-accounts first.
function importAccounts(db, records, present) {
  const errors = [];
  const before = new Map(L.listAccounts(db).map((a) => [a.code, a]));
  const seen = new Set(), seenNames = new Map();
  const work = []; // { r, input, active, rowOut, changed }

  for (const r of records) {
    try {
      if (!r.code) throw new L.ValidationError('Account code is required');
      if (seen.has(r.code)) throw new L.ValidationError(`Code ${r.code} appears more than once in the file`);
      seen.add(r.code);
      const nk = L.nameKey(r.name);
      if (nk && seenNames.has(nk)) throw new L.ValidationError(`The name "${r.name}" is used twice in the file (also code ${seenNames.get(nk)}). Each account needs its own name`);
      seenNames.set(nk, r.code);
      const type = ACCOUNT_TYPES[norm(r.type)];
      if (!type) throw new L.ValidationError(`Unknown account type "${r.type}" (use Asset, Liability, Equity, Revenue or Expense)`);
      const active = present.active !== undefined ? parseBool(r.active) : undefined;
      const existing = before.get(r.code);
      const input = { code: r.code, name: r.name, type };
      if (active === true) input.is_active = true;
      let changed;
      if (!existing) { L.createAccount(db, input); changed = 'Create'; }
      else if (existing.name !== input.name || existing.type !== type || (active === true && !existing.is_active)) {
        L.updateAccount(db, existing.id, input); changed = 'Update';
      }
      work.push({ r, active, existing, changed, row: { row: r._row, code: r.code, name: r.name, type, parent: '' } });
    } catch (e) { collect(e, r, errors); }
  }

  const accounts = () => L.listAccounts(db);
  if (present.parent !== undefined) {
    for (const w of work) {
      try {
        const all = accounts();
        const me = all.find((a) => a.code === w.r.code);
        const ref = (w.r.parent || '').trim();
        let parentId = null;
        if (ref) {
          const p = all.find((a) => a.code.toLowerCase() === ref.toLowerCase()) || all.find((a) => a.name.toLowerCase() === ref.toLowerCase());
          if (!p) throw new L.ValidationError(`Parent account "${ref}" not found (use the parent's code; it can be in this file or already in your chart)`);
          parentId = p.id;
          w.row.parent = p.code;
        }
        if ((me.parent_id || null) !== parentId) { L.updateAccount(db, me.id, { parent_id: parentId }); w.changed ||= 'Update'; }
      } catch (e) { collect(e, w.r, errors); }
    }
  } else {
    for (const w of work) {
      const me = accounts().find((a) => a.code === w.r.code);
      const p = me && accounts().find((a) => a.id === me.parent_id);
      w.row.parent = p ? p.code : '';
    }
  }

  // Deactivate deepest accounts first so a parent and its sub-accounts can be switched off in one file.
  const depthOf = new Map(accounts().map((a) => [a.code, a.depth]));
  for (const w of work.filter((x) => x.active === false).sort((a, b) => depthOf.get(b.r.code) - depthOf.get(a.r.code))) {
    try {
      const me = accounts().find((a) => a.code === w.r.code);
      if (me.is_active) { L.updateAccount(db, me.id, { is_active: false }); w.changed ||= 'Update'; }
    } catch (e) { collect(e, w.r, errors); }
  }

  const out = { created: 0, updated: 0, unchanged: 0, rows: [] };
  for (const w of work) {
    const action = w.changed || 'No change';
    if (action === 'Create') out.created++; else if (action === 'Update') out.updated++; else out.unchanged++;
    out.rows.push({ ...w.row, action });
  }
  out.rows.sort((a, b) => a.row - b.row);
  errors.sort((a, b) => a.row - b.row);
  return { ...out, errors };
}

function importContacts(db, records, present, { default_type } = {}) {
  const out = { created: 0, updated: 0, unchanged: 0, rows: [] };
  const errors = [];
  // Cards are matched by name and type. "Acme, Inc." and "ACME Inc" are the same name, so a customer
  // is updated, never added twice. A customer and a vendor with the same name are separate cards.
  const all = L.listContacts(db);
  const byKey = new Map(all.map((c) => [`${c.type}|${L.nameKey(c.name)}`, c]));
  const seen = new Map();
  for (const r of records) {
    try {
      const nk = L.nameKey(r.name);
      if (!nk) throw new L.ValidationError('Name is required');
      // The type cell wins; with no type, an existing card with that name decides; the default applies only to new cards.
      let type;
      if (r.type) {
        type = CONTACT_TYPES[norm(r.type)];
        if (type === 'BOTH') throw new L.ValidationError(BOTH_MESSAGE);
        if (!type) throw new L.ValidationError(`Unknown type "${r.type}" (use Customer or Vendor)`);
      } else {
        const named = all.filter((c) => L.nameKey(c.name) === nk);
        if (named.length > 1) throw new L.ValidationError(`"${r.name}" has both a customer card and a vendor card. Add a type (Customer or Vendor) to say which one this row updates`);
        type = named[0]?.type || CONTACT_TYPES[norm(default_type || '')];
        if (type === 'BOTH' || !type) throw new L.ValidationError('Type is required for new cards: Customer or Vendor (add a type column or choose a default type)');
      }
      const key = `${type}|${nk}`;
      if (seen.has(key)) throw new L.ValidationError(`"${r.name}" (${KIND[type]}) appears more than once in the file (also row ${seen.get(key)})`);
      seen.set(key, r._row);
      const existing = byKey.get(key);
      // Blank cells don't wipe out existing details, and a match keeps the existing name's spelling.
      const input = { name: existing ? existing.name : r.name, type, email: r.email || existing?.email, phone: r.phone || existing?.phone };
      const active = present.active !== undefined ? parseBool(r.active) : undefined;
      if (active !== undefined) input.is_active = active;
      let action, note = '';
      if (!existing) {
        L.createContact(db, input); action = 'Create'; out.created++;
        const other = byKey.get(`${type === 'CUSTOMER' ? 'VENDOR' : 'CUSTOMER'}|${nk}`);
        if (other) note = ` (separate ${KIND[type]} card; "${other.name}" is also a ${KIND[other.type]})`;
      } else if ((existing.email || '') === (input.email || '') && (existing.phone || '') === (input.phone || '')
        && (active === undefined || !!existing.is_active === active)) { action = 'No change'; out.unchanged++; }
      else { L.updateContact(db, existing.id, input); action = 'Update'; out.updated++; }
      out.rows.push({ row: r._row, action, name: (existing && existing.name !== r.name ? `${r.name} → matches "${existing.name}"` : r.name) + note, type, email: input.email || '', phone: input.phone || '' });
    } catch (e) { collect(e, r, errors); }
  }
  return { ...out, errors };
}

function importTransactions(db, records, _present, { changed_by, filename } = {}) {
  const errors = [], warnings = [], entries = [];
  const accounts = L.listAccounts(db);
  const byCode = new Map(accounts.map((a) => [a.code.toLowerCase(), a]));
  const byName = new Map(accounts.map((a) => [a.name.toLowerCase(), a]));
  const contactsByName = new Map();
  for (const c of L.listContacts(db)) {
    const k = L.nameKey(c.name);
    contactsByName.set(k, [...(contactsByName.get(k) || []), c]);
  }

  const refsInFile = new Map(); // reference key -> entry number in this file
  // Group lines into entries by the "entry" column, in order of first appearance.
  const groups = new Map();
  for (const r of records) {
    if (!r.entry) { errors.push({ row: r._row, message: 'Entry number is required (it groups lines into one journal entry)' }); continue; }
    if (!groups.has(r.entry)) groups.set(r.entry, []);
    groups.get(r.entry).push(r);
  }

  for (const [entryKey, rows] of groups) {
    const first = rows[0];
    const rowList = rows.map((r) => r._row).join(', ');
    try {
      const date = parseDate(first.date);
      for (const r of rows) {
        if (r.date && parseDate(r.date) !== date) throw new L.ValidationError(`All lines of entry ${entryKey} must have the same date (row ${r._row} differs)`);
      }
      const pick = (f) => rows.map((r) => r[f]).find((v) => v) || '';
      const contactName = pick('contact');
      for (const r of rows) {
        if (r.contact && r.contact.toLowerCase() !== contactName.toLowerCase()) {
          throw new L.ValidationError(`Entry ${entryKey} names more than one customer/vendor (row ${r._row}). Use one per entry.`);
        }
      }
      const lines = rows.map((r) => {
        const a = byCode.get(r.account.toLowerCase()) || byName.get(r.account.toLowerCase());
        if (!a) throw new L.ValidationError(`Row ${r._row}: account "${r.account}" not found (use the account code or exact name)`);
        if (/^\(|^-/.test(r.debit) || /^\(|^-/.test(r.credit)) throw new L.ValidationError(`Row ${r._row}: amounts must be positive — put them in the Debit or Credit column`);
        return { account_id: a.id, debit: r.debit, credit: r.credit, memo: r.memo, _a: a };
      });
      let contact_id = null;
      if (contactName) {
        let found = contactsByName.get(L.nameKey(contactName)) || [];
        if (!found.length) throw new L.ValidationError(`Customer/vendor "${contactName}" not found — import or add it first`);
        const typeCell = pick('contact_type');
        if (typeCell) {
          const t = CONTACT_TYPES[norm(typeCell)];
          if (t !== 'CUSTOMER' && t !== 'VENDOR') throw new L.ValidationError(`Contact type "${typeCell}" must be Customer or Vendor`);
          found = found.filter((c) => c.type === t);
          if (!found.length) throw new L.ValidationError(`There's no ${KIND[t]} card for "${contactName}" — import or add it first`);
        } else if (found.length > 1) {
          // Same name as a customer and a vendor: the entry's accounts decide (sales/receivables vs expenses/payables).
          const side = L.entrySide(lines.map((l) => l._a));
          if (!side) throw new L.ValidationError(`"${contactName}" is both a customer and a vendor. Add a contact_type column (Customer or Vendor) to say which card this entry belongs to`);
          found = found.filter((c) => c.type === side);
        }
        contact_id = found[0].id;
      }
      const description = pick('description') || `Imported entry ${entryKey}`;
      const reference = pick('reference');
      for (const r of rows) {
        if (r.reference && L.refKey(r.reference) !== L.refKey(reference)) throw new L.ValidationError(`All lines of entry ${entryKey} must have the same reference (row ${r._row} differs)`);
      }
      const rk = L.refKey(reference);
      if (rk && refsInFile.has(rk)) throw new L.ValidationError(`Reference "${reference}" is also used by entry ${refsInFile.get(rk)} in this file. Each entry needs its own reference`);
      if (rk) refsInFile.set(rk, entryKey);
      // Already on the books? (checked before anything from this file is written, so the message names a real entry)
      const onBooks = L.findReference(db, reference);
      if (onBooks && !entries.some((x) => x.id === onBooks.id)) {
        throw new L.ValidationError(`Reference "${reference}" is already on your books (entry #${onBooks.id}, ${onBooks.entry_date}, ${onBooks.description}). This entry was probably imported before; remove it from the file or give it a different reference`);
      }
      const e = L.validateEntry(db, { entry_date: date, reference, description, contact_id, lines });
      const id = L.insertEntry(db, e, { changed_by, reason: `Imported${filename ? ` from ${filename}` : ''}, entry ${entryKey}` });
      const total = e.lines.reduce((s, l) => s + l.debit_cents, 0);

      // Same date, amount and customer/vendor as an entry already on the books, but a different reference:
      // could be the same transaction typed with another number. Flagged so you can check before importing.
      const similar = db.prepare(`
        SELECT e.id, e.reference FROM journal_entries e WHERE e.status = 'posted' AND e.id <> ? AND e.entry_date = ?
          AND COALESCE(e.contact_id, 0) = ? AND (SELECT SUM(debit_cents) FROM journal_lines l WHERE l.entry_id = e.id) = ?
          AND e.id NOT IN (${entries.map((x) => x.id).join(',') || 0})`)
        .get(id, date, contact_id || 0, total);
      if (similar) warnings.push({ row: first._row, message: `Entry ${entryKey} (${reference}) has the same date${contactName ? ', amount and customer/vendor' : ' and amount'} as existing entry #${similar.id} (${similar.reference}). Check it isn't the same transaction` });

      entries.push({
        id, entry: entryKey, rows: rowList, date, reference, description, contact: contactName, total_cents: total,
        lines: e.lines.map((l) => {
          const a = accounts.find((x) => x.id === l.account_id);
          return { account: `${a.code} ${a.name}`, debit_cents: l.debit_cents, credit_cents: l.credit_cents, memo: l.memo };
        }),
      });
    } catch (e) {
      if (!(e instanceof L.ValidationError)) throw e;
      errors.push({ row: first._row, message: `Entry ${entryKey} (rows ${rowList}): ${e.message}` });
    }
  }
  const dates = entries.map((e) => e.date).sort();
  return {
    created: entries.length, lines: entries.reduce((s, e) => s + e.lines.length, 0),
    total_cents: entries.reduce((s, e) => s + e.total_cents, 0),
    first_date: dates[0] || null, last_date: dates.at(-1) || null,
    entries, errors, warnings,
  };
}

function collect(e, r, errors) {
  if (!(e instanceof L.ValidationError)) throw e;
  errors.push({ row: r._row, message: e.message });
}

const IMPORTERS = { accounts: importAccounts, contacts: importContacts, transactions: importTransactions };

const KIND_LABEL = { accounts: 'chart of accounts', contacts: 'customers & vendors', transactions: 'transactions' };

// Fingerprint of the file's content (ignores line endings, a byte-order mark and trailing blank lines),
// so the same file can't be imported twice even under a different name.
function fileHash(csv) {
  const t = String(csv).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n').map((l) => l.trimEnd()).join('\n').trim();
  return crypto.createHash('sha256').update(t).digest('hex');
}

function importHistory(db) {
  return db.prepare('SELECT id, kind, filename, rows, summary, imported_at, imported_by FROM import_log ORDER BY id DESC LIMIT 50').all();
}

// kind: accounts | contacts | transactions. commit=false runs a preview.
function runImport(db, kind, { csv, commit = false, ...options }) {
  const importer = IMPORTERS[kind];
  if (!importer) throw new L.ValidationError(`Unknown import type "${kind}"`);
  const hash = fileHash(csv || '');
  const before = db.prepare('SELECT * FROM import_log WHERE kind = ? AND file_hash = ? ORDER BY id DESC LIMIT 1').get(kind, hash);
  if (before) {
    throw new L.ValidationError(`This file was already imported on ${new Date(before.imported_at).toLocaleString('en-US')}${before.filename ? ` (as "${before.filename}")` : ''}: ${before.summary}. To protect your books it can't be imported again. If you really need to add more, put only the new rows in a new file`);
  }
  const { records, present } = readTable(csv, COLUMNS[kind]);
  if (records.length === 0) throw new L.ValidationError('The file has a header row but no data rows');
  if (records.length > 20000) throw new L.ValidationError('Files are limited to 20,000 rows');

  db.exec('BEGIN');
  let result;
  try {
    result = importer(db, records, present, options);
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  const changes = (result.created || 0) + (result.updated || 0);
  const nothing_new = result.errors.length === 0 && changes === 0;
  const ok = result.errors.length === 0 && !nothing_new;
  const summary = kind === 'transactions'
    ? `${result.created} entr${result.created === 1 ? 'y' : 'ies'}, ${result.lines} lines`
    : `${result.created} added, ${result.updated} updated, ${result.unchanged} unchanged`;
  if (commit && ok) {
    db.prepare('INSERT INTO import_log (kind, filename, file_hash, rows, summary, imported_at, imported_by) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(kind, options.filename || null, hash, records.length, summary, new Date().toISOString(), options.changed_by || null);
    db.exec('COMMIT');
  } else db.exec('ROLLBACK');
  return {
    kind, committed: commit && ok, ok, nothing_new, rows_read: records.length, warnings: [], ...result,
    ...(nothing_new ? { notice: `Nothing to import: every row is already in your ${KIND_LABEL[kind]} with the same details.` } : {}),
  };
}

module.exports = { parseCsv, runImport, importHistory, fileHash, TEMPLATES };
