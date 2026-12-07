// The accounting core: validation rules, journal entries, audit log, and reports.
// Every report is computed from journal_lines of POSTED entries; no balances are stored.

const { STARTER_ACCOUNTS } = require('./db');

class ValidationError extends Error {}

const TYPES = ['ASSET', 'LIABILITY', 'EQUITY', 'REVENUE', 'EXPENSE'];
const CONTACT_TYPES = ['CUSTOMER', 'VENDOR']; // a card is one or the other, never both
const DEBIT_NORMAL = new Set(['ASSET', 'EXPENSE']);

const fail = (msg) => { throw new ValidationError(msg); };
const now = () => new Date().toISOString();
const clean = (s) => (s == null ? '' : String(s).trim());
// Comparison key for names and references: case, spacing and punctuation don't make two things different.
// "Acme, Inc." = "acme inc"; "INV-1001" = "inv 1001".
const nameKey = (s) => clean(s).toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const refKey = (s) => clean(s).toLowerCase().replace(/\s+/g, ' ');

// ---------- helpers ----------

// "1,234.56" -> 123456. Parsed as text (not floating point) so there's never a rounding error.
function toCents(value) {
  if (value === null || value === undefined) return 0;
  const s = String(value).replace(/[$,\s]/g, '');
  if (s === '') return 0;
  if (!/^\d+(\.\d{0,2})?$/.test(s)) fail(`"${value}" is not a valid amount (use a positive number with up to 2 decimals)`);
  const [whole, frac = ''] = s.split('.');
  const cents = Number(whole) * 100 + Number((frac + '00').slice(0, 2));
  if (!Number.isSafeInteger(cents)) fail(`Amount "${value}" is too large`);
  return cents;
}

function isValidDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s || '')) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !isNaN(d) && d.toISOString().slice(0, 10) === s;
}

function requireDate(s, label = 'Date') {
  if (!isValidDate(s)) fail(`${label} must be a valid date (YYYY-MM-DD)`);
  return s;
}

// Balance expressed on the account's normal side (positive = normal balance).
const normalBalance = (type, debits, credits) => (DEBIT_NORMAL.has(type) ? debits - credits : credits - debits);

function inTransaction(db, fn) {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// ---------- chart of accounts ----------

// Orders accounts as a tree (parents first, then their sub-accounts, each level sorted by code)
// and adds depth, full_name ("Utilities : Electric") and has_children.
function orderTree(rows) {
  const kids = new Map();
  for (const r of rows) {
    const p = r.parent_id || 0;
    if (!kids.has(p)) kids.set(p, []);
    kids.get(p).push(r);
  }
  for (const list of kids.values()) list.sort((a, b) => a.code.localeCompare(b.code, undefined, { numeric: true }));
  const out = [];
  const walk = (pid, depth, path) => {
    for (const r of kids.get(pid) || []) {
      const full_name = path ? `${path} : ${r.name}` : r.name;
      out.push({ ...r, depth, full_name, has_children: kids.has(r.id) });
      walk(r.id, depth + 1, full_name);
    }
  };
  walk(0, 0, '');
  return out;
}

// Adds `total` (own balance + all sub-accounts) and `active` (any activity in the subtree).
// Works because orderTree lists every sub-account after its parent.
function withRollup(nodes) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  for (const n of nodes) { n.total = n.balance; n.active = !!(n.debits || n.credits); }
  for (let i = nodes.length - 1; i >= 0; i--) {
    const p = byId.get(nodes[i].parent_id);
    if (p) { p.total += nodes[i].total; p.active = p.active || nodes[i].active; }
  }
  return nodes;
}

function descendantIds(db, id) {
  const all = db.prepare('SELECT id, parent_id FROM accounts').all();
  const out = [id];
  for (let i = 0; i < out.length; i++) for (const a of all) if (a.parent_id === out[i]) out.push(a.id);
  return out;
}

function listAccounts(db) {
  return orderTree(db.prepare(`
    SELECT a.*, EXISTS(SELECT 1 FROM journal_lines l WHERE l.account_id = a.id) AS has_activity
    FROM accounts a`).all());
}

const TYPE_NAME = { ASSET: 'an Asset', LIABILITY: 'a Liability', EQUITY: 'Equity', REVENUE: 'Revenue', EXPENSE: 'an Expense' };

function validateAccount(input) {
  const code = clean(input.code), name = clean(input.name), type = clean(input.type).toUpperCase();
  if (!code) fail('Account code is required');
  if (!name) fail('Account name is required');
  if (!TYPES.includes(type)) fail(`Account type must be one of ${TYPES.join(', ')}`);
  const parent_id = input.parent_id ? Number(input.parent_id) : null;
  return { code, name, type, parent_id, is_active: input.is_active === undefined ? 1 : (input.is_active ? 1 : 0) };
}

// Sub-account rules: parent exists, same type, and no loops (an account can't sit under its own sub-account).
function checkParent(db, id, parentId, type) {
  if (!parentId) return;
  const get = (x) => db.prepare('SELECT * FROM accounts WHERE id = ?').get(x);
  const p = get(parentId) || fail('Parent account not found');
  if (p.id === id) fail("An account can't be its own parent");
  if (p.type !== type) fail(`A sub-account must be the same type as its parent: ${p.code} ${p.name} is ${TYPE_NAME[p.type]} account`);
  for (let cur = p; cur && cur.parent_id; cur = get(cur.parent_id)) {
    if (cur.parent_id === id) fail(`${p.code} ${p.name} is already a sub-account of this account, so it can't also be its parent`);
  }
}

function uniqueCode(fn) {
  try { return fn(); } catch (e) {
    if (/UNIQUE/.test(e.message)) fail('An account with that code already exists');
    throw e;
  }
}

// No two accounts may share a name (or a code that differs only by capital letters).
function checkAccountUnique(db, id, a) {
  for (const other of db.prepare('SELECT * FROM accounts WHERE id <> ?').all(id ?? 0)) {
    if (other.code.toLowerCase() === a.code.toLowerCase()) fail(`An account with code ${other.code} already exists (${other.name})`);
    if (nameKey(other.name) === nameKey(a.name)) {
      fail(`An account named "${other.name}" already exists (code ${other.code}). Use a different name, or update that account instead`);
    }
  }
}

function createAccount(db, input) {
  const a = validateAccount(input);
  checkAccountUnique(db, null, a);
  checkParent(db, null, a.parent_id, a.type);
  return uniqueCode(() => {
    const r = db.prepare('INSERT INTO accounts (code, name, type, is_active, parent_id) VALUES (?, ?, ?, ?, ?)')
      .run(a.code, a.name, a.type, a.is_active, a.parent_id);
    return db.prepare('SELECT * FROM accounts WHERE id = ?').get(r.lastInsertRowid);
  });
}

function updateAccount(db, id, input) {
  const existing = db.prepare('SELECT * FROM accounts WHERE id = ?').get(id) || fail('Account not found');
  const a = validateAccount({ ...existing, ...input });
  const children = db.prepare('SELECT * FROM accounts WHERE parent_id = ?').all(id);
  if (a.type !== existing.type) {
    const used = db.prepare('SELECT 1 FROM journal_lines WHERE account_id = ? LIMIT 1').get(id);
    if (used) fail('Cannot change the type of an account that already has transactions');
    if (children.length) fail('Cannot change the type of an account that has sub-accounts');
  }
  if (!a.is_active && existing.is_active && children.some((c) => c.is_active)) {
    fail('Deactivate its sub-accounts first: ' + children.filter((c) => c.is_active).map((c) => `${c.code} ${c.name}`).join(', '));
  }
  checkAccountUnique(db, id, a);
  checkParent(db, id, a.parent_id, a.type);
  return uniqueCode(() => {
    db.prepare('UPDATE accounts SET code = ?, name = ?, type = ?, is_active = ?, parent_id = ? WHERE id = ?')
      .run(a.code, a.name, a.type, a.is_active, a.parent_id, id);
    return db.prepare('SELECT * FROM accounts WHERE id = ?').get(id);
  });
}

// Only accounts that have never been used (and have no sub-accounts) can be deleted.
function deleteAccount(db, id) {
  const a = db.prepare('SELECT * FROM accounts WHERE id = ?').get(id) || fail('Account not found');
  if (db.prepare('SELECT 1 FROM journal_lines WHERE account_id = ? LIMIT 1').get(id)) {
    fail(`${a.code} ${a.name} has transactions and can't be deleted — deactivate it instead`);
  }
  if (db.prepare('SELECT 1 FROM accounts WHERE parent_id = ? LIMIT 1').get(id)) {
    fail(`${a.code} ${a.name} has sub-accounts — move or delete them first`);
  }
  db.prepare('DELETE FROM accounts WHERE id = ?').run(id);
  return { deleted: a };
}

const starterChart = () => STARTER_ACCOUNTS.map(([code, name, type]) => ({ code, name, type }));

// Adds any starter accounts whose code or name isn't already in the chart. Never changes existing accounts.
function loadStarterChart(db) {
  const rows = db.prepare('SELECT code, name FROM accounts').all();
  const codes = new Set(rows.map((r) => r.code.toLowerCase())), names = new Set(rows.map((r) => nameKey(r.name)));
  const ins = db.prepare('INSERT INTO accounts (code, name, type) VALUES (?, ?, ?)');
  return inTransaction(db, () => {
    let added = 0, skipped = 0;
    for (const [code, name, type] of STARTER_ACCOUNTS) {
      if (codes.has(code.toLowerCase()) || names.has(nameKey(name))) { skipped++; continue; }
      ins.run(code, name, type);
      added++;
    }
    return { added, skipped };
  });
}

// ---------- customers & vendors ----------

function listContacts(db) {
  return db.prepare('SELECT * FROM contacts ORDER BY name COLLATE NOCASE').all();
}

function validateContact(input) {
  const name = clean(input.name), type = clean(input.type).toUpperCase();
  if (!name) fail('Name is required');
  if (type === 'BOTH') fail('A card must be a customer or a vendor, not both. If you sell to and buy from the same business, add a customer card and a separate vendor card');
  if (!CONTACT_TYPES.includes(type)) fail('Type must be Customer or Vendor');
  return {
    name, type, email: clean(input.email) || null, phone: clean(input.phone) || null,
    is_active: input.is_active === undefined ? 1 : (input.is_active ? 1 : 0),
  };
}

// No two customers may share a name ("Acme, Inc." and "ACME Inc" count as the same) or an email; same for vendors.
// A customer and a vendor can share a name: they're separate cards for the same business.
function findContactDuplicate(db, id, c) {
  for (const other of db.prepare('SELECT * FROM contacts WHERE id <> ? AND type = ?').all(id ?? 0, c.type)) {
    if (nameKey(other.name) === nameKey(c.name)) return { contact: other, field: 'name' };
    if (c.email && other.email && other.email.toLowerCase() === c.email.toLowerCase()) return { contact: other, field: 'email' };
  }
  return null;
}
function checkContactUnique(db, id, c) {
  const d = findContactDuplicate(db, id, c);
  if (!d) return;
  const kind = { CUSTOMER: 'customer', VENDOR: 'vendor' }[c.type];
  if (d.field === 'name') fail(`There's already a ${kind} card for "${d.contact.name}". Use a different name, or update the existing card`);
  fail(`The email ${c.email} already belongs to the ${kind} "${d.contact.name}". Update that card instead of adding a second one`);
}

function createContact(db, input) {
  const c = validateContact(input);
  checkContactUnique(db, null, c);
  const r = db.prepare('INSERT INTO contacts (name, type, email, phone, is_active) VALUES (?, ?, ?, ?, ?)')
    .run(c.name, c.type, c.email, c.phone, c.is_active);
  return db.prepare('SELECT * FROM contacts WHERE id = ?').get(r.lastInsertRowid);
}

function updateContact(db, id, input) {
  const existing = db.prepare('SELECT * FROM contacts WHERE id = ?').get(id) || fail('Contact not found');
  const c = validateContact({ ...existing, ...input });
  checkContactUnique(db, id, c);
  db.prepare('UPDATE contacts SET name = ?, type = ?, email = ?, phone = ?, is_active = ? WHERE id = ?')
    .run(c.name, c.type, c.email, c.phone, c.is_active, id);
  return db.prepare('SELECT * FROM contacts WHERE id = ?').get(id);
}

// Which side of the business an entry is on, from its accounts: sales/receivables = customer,
// expenses/payables = vendor. null when the accounts don't say (e.g. cash moved between banks).
function entrySide(lines) {
  let c = 0, v = 0;
  for (const l of lines) {
    const type = l.type || l.account_type, name = l.name || l.account_name || '';
    if (type === 'REVENUE' || (type === 'ASSET' && /receivable/i.test(name))) c++;
    if (type === 'EXPENSE' || (type === 'LIABILITY' && /payable/i.test(name))) v++;
  }
  return c > v ? 'CUSTOMER' : v > c ? 'VENDOR' : null;
}

// One-time upgrade: older versions allowed one card to be both a customer and a vendor. Each such card
// becomes a customer card plus a new vendor card with the same details; vendor-side entries (bills,
// purchases, payments) and recurring entries move to the vendor card. Entries keep the same name, so
// nothing on a printed entry or report changes. Returns what was split.
function splitCombinedContacts(db) {
  const combined = db.prepare("SELECT * FROM contacts WHERE type = 'BOTH'").all();
  if (!combined.length) return [];
  const linesOf = (table, key, id) => db.prepare(`SELECT a.type, a.name FROM ${table} l JOIN accounts a ON a.id = l.account_id WHERE l.${key} = ?`).all(id);
  return inTransaction(db, () => combined.map((c) => {
    db.prepare("UPDATE contacts SET type = 'CUSTOMER' WHERE id = ?").run(c.id);
    const v = Number(db.prepare('INSERT INTO contacts (name, type, email, phone, is_active) VALUES (?, ?, ?, ?, ?)')
      .run(c.name, 'VENDOR', c.email, c.phone, c.is_active).lastInsertRowid);
    let moved = 0, unclear = 0;
    for (const e of db.prepare('SELECT id FROM journal_entries WHERE contact_id = ?').all(c.id)) {
      const side = entrySide(linesOf('journal_lines', 'entry_id', e.id));
      if (side === 'VENDOR') { db.prepare('UPDATE journal_entries SET contact_id = ? WHERE id = ?').run(v, e.id); moved++; }
      else if (!side) unclear++;
    }
    for (const r of db.prepare('SELECT id FROM recurring_entries WHERE contact_id = ?').all(c.id)) {
      if (entrySide(linesOf('recurring_lines', 'recurring_id', r.id)) === 'VENDOR') db.prepare('UPDATE recurring_entries SET contact_id = ? WHERE id = ?').run(v, r.id);
    }
    return { name: c.name, customer_id: c.id, vendor_id: v, moved_to_vendor: moved, unclear_left_on_customer: unclear };
  }));
}

// ---------- journal entries ----------

// References (invoice #, check #) must be unique among posted entries. Voided entries free up their number.
function findReference(db, reference, excludeId = null) {
  const key = refKey(reference);
  if (!key) return null;
  return db.prepare(`SELECT id, entry_date, description, reference FROM journal_entries
    WHERE status = 'posted' AND id <> ? AND lower(trim(reference)) = ? ORDER BY id LIMIT 1`).get(excludeId ?? 0, key)
    // SQLite's lower() only folds A-Z, so double-check non-ASCII references in JS.
    || (/[^\x00-\x7f]/.test(key) ? db.prepare("SELECT id, entry_date, description, reference FROM journal_entries WHERE status = 'posted' AND id <> ?")
      .all(excludeId ?? 0).find((e) => refKey(e.reference) === key) || null : null);
}

// Next free reference: "INV-0099" -> "INV-0100"; "Deposit" -> "Deposit-2".
function suggestReference(db, reference, excludeId = null) {
  const ref = clean(reference);
  if (!ref) return '';
  const m = ref.match(/^(.*?)(\d+)(\D*)$/);
  for (let i = 1; i < 10000; i++) {
    const next = m
      ? m[1] + String(BigInt(m[2]) + BigInt(i)).padStart(m[2].length, '0') + m[3]
      : `${ref}-${i + 1}`;
    if (!findReference(db, next, excludeId)) return next;
  }
  return '';
}

function checkReference(db, reference, excludeId = null) {
  const entry = findReference(db, reference, excludeId);
  return { reference: clean(reference), in_use: !!entry, entry, suggestion: entry ? suggestReference(db, reference, excludeId) : null };
}

function referenceInUseMessage(db, reference, dup, excludeId) {
  const s = suggestReference(db, reference, excludeId);
  return `Reference "${clean(reference)}" is already used by entry #${dup.id} (${dup.entry_date}, ${dup.description}). Use a different number${s ? ` — "${s}" is available` : ''}`;
}

// Validates user input and returns a normalized entry. This is where double-entry rules are enforced.
// `existing` is passed on edit so lines that already use a now-inactive account/contact stay valid.
// options.checkReference = false skips the duplicate-reference rule (used for recurring templates).
function validateEntry(db, input, existing = null, { checkReference: checkRef = true } = {}) {
  const entry_date = requireDate(clean(input.entry_date), 'Entry date');
  const description = clean(input.description) || fail('Description is required');
  const reference = clean(input.reference) || fail('Reference is required (invoice #, check #, receipt #, etc.)');
  // On an edit the rule applies only if the reference was changed, so older entries stay editable.
  if (checkRef && (!existing || refKey(existing.reference) !== refKey(reference))) {
    const dup = findReference(db, reference, existing?.id);
    if (dup) fail(referenceInUseMessage(db, reference, dup, existing?.id));
  }

  let contact_id = input.contact_id ? Number(input.contact_id) : null;
  if (contact_id) {
    const c = db.prepare('SELECT * FROM contacts WHERE id = ?').get(contact_id) || fail('Customer/vendor not found');
    if (!c.is_active && contact_id !== existing?.contact_id) fail(`${c.name} is inactive`);
  }

  const previouslyUsed = new Set((existing?.lines || []).map((l) => l.account_id));
  const lines = [];
  for (const raw of input.lines || []) {
    const debit_cents = toCents(raw.debit);
    const credit_cents = toCents(raw.credit);
    const memo = clean(raw.memo) || null;
    if (!raw.account_id && debit_cents === 0 && credit_cents === 0 && !memo) continue; // blank row
    const n = lines.length + 1;
    if (!raw.account_id) fail(`Line ${n}: choose an account`);
    const acct = db.prepare('SELECT * FROM accounts WHERE id = ?').get(Number(raw.account_id)) || fail(`Line ${n}: account not found`);
    if (!acct.is_active && !previouslyUsed.has(acct.id)) fail(`Line ${n}: account ${acct.code} ${acct.name} is inactive`);
    if (debit_cents > 0 && credit_cents > 0) fail(`Line ${n}: enter a debit or a credit, not both`);
    if (debit_cents === 0 && credit_cents === 0) fail(`Line ${n}: enter an amount`);
    lines.push({ account_id: acct.id, debit_cents, credit_cents, memo });
  }

  if (lines.length < 2) fail('A journal entry needs at least 2 lines');
  const totalDebits = lines.reduce((s, l) => s + l.debit_cents, 0);
  const totalCredits = lines.reduce((s, l) => s + l.credit_cents, 0);
  if (totalDebits !== totalCredits) {
    fail(`Entry is out of balance: debits ${fmt(totalDebits)} vs credits ${fmt(totalCredits)} (difference ${fmt(Math.abs(totalDebits - totalCredits))})`);
  }
  return { entry_date, reference, description, contact_id, lines };
}

const fmt = (cents) => (cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function getEntry(db, id) {
  const e = db.prepare(`
    SELECT e.*, c.name AS contact_name FROM journal_entries e
    LEFT JOIN contacts c ON c.id = e.contact_id WHERE e.id = ?`).get(id);
  if (!e) return null;
  e.lines = db.prepare(`
    SELECT l.id, l.line_no, l.account_id, a.code AS account_code, a.name AS account_name, a.type AS account_type,
           l.debit_cents, l.credit_cents, l.memo
    FROM journal_lines l JOIN accounts a ON a.id = l.account_id
    WHERE l.entry_id = ? ORDER BY l.line_no`).all(id);
  e.total_cents = e.lines.reduce((s, l) => s + l.debit_cents, 0);
  return e;
}

// Human-readable snapshot stored in the audit log.
function snapshot(db, id) {
  const e = getEntry(db, id);
  return {
    entry_date: e.entry_date, reference: e.reference, description: e.description,
    contact: e.contact_name, status: e.status,
    lines: e.lines.map((l) => ({
      account: `${l.account_code} ${l.account_name}`, debit_cents: l.debit_cents, credit_cents: l.credit_cents, memo: l.memo,
    })),
  };
}

function writeAudit(db, entryId, action, { changed_by, reason, before, after }) {
  db.prepare(`INSERT INTO audit_log (entry_id, action, changed_at, changed_by, reason, before_json, after_json)
              VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(entryId, action, now(), clean(changed_by) || null, clean(reason) || null,
      before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null);
}

function insertLines(db, entryId, lines) {
  const ins = db.prepare(`INSERT INTO journal_lines (entry_id, line_no, account_id, debit_cents, credit_cents, memo)
                          VALUES (?, ?, ?, ?, ?, ?)`);
  lines.forEach((l, i) => ins.run(entryId, i + 1, l.account_id, l.debit_cents, l.credit_cents, l.memo));
}

// Writes an already-validated entry. Caller must be inside a transaction.
function insertEntry(db, e, { changed_by, reason } = {}) {
  const r = db.prepare(`INSERT INTO journal_entries (entry_date, reference, description, contact_id, created_at)
                        VALUES (?, ?, ?, ?, ?)`).run(e.entry_date, e.reference, e.description, e.contact_id, now());
  const id = Number(r.lastInsertRowid);
  insertLines(db, id, e.lines);
  writeAudit(db, id, 'CREATE', { changed_by, reason, after: snapshot(db, id) });
  return id;
}

function createEntry(db, input) {
  const e = validateEntry(db, input);
  return inTransaction(db, () => getEntry(db, insertEntry(db, e, { changed_by: input.changed_by })));
}

function updateEntry(db, id, input) {
  const existing = getEntry(db, id) || fail('Journal entry not found');
  if (existing.status === 'void') fail('A voided entry cannot be edited');
  if (!clean(input.reason)) fail('Please give a reason for editing this entry');
  const e = validateEntry(db, input, existing);
  return inTransaction(db, () => {
    const before = snapshot(db, id);
    db.prepare(`UPDATE journal_entries SET entry_date = ?, reference = ?, description = ?, contact_id = ?, updated_at = ?
                WHERE id = ?`).run(e.entry_date, e.reference, e.description, e.contact_id, now(), id);
    db.prepare('DELETE FROM journal_lines WHERE entry_id = ?').run(id);
    insertLines(db, id, e.lines);
    const after = snapshot(db, id);
    if (JSON.stringify(before) === JSON.stringify(after)) fail('No changes to save');
    writeAudit(db, id, 'UPDATE', { changed_by: input.changed_by, reason: input.reason, before, after });
    return getEntry(db, id);
  });
}

function voidEntry(db, id, { reason, changed_by } = {}) {
  const existing = getEntry(db, id) || fail('Journal entry not found');
  if (existing.status === 'void') fail('Entry is already void');
  if (!clean(reason)) fail('Please give a reason for voiding this entry');
  return inTransaction(db, () => {
    const before = snapshot(db, id);
    db.prepare("UPDATE journal_entries SET status = 'void', updated_at = ? WHERE id = ?").run(now(), id);
    writeAudit(db, id, 'VOID', { changed_by, reason, before, after: snapshot(db, id) });
    return getEntry(db, id);
  });
}

function entryFilter({ from, to, contact_id, status, recurring } = {}) {
  const where = [], params = [];
  if (recurring) { where.push('e.recurring_id = ?'); params.push(Number(recurring)); }
  if (from) { where.push('e.entry_date >= ?'); params.push(requireDate(from, 'From date')); }
  if (to) { where.push('e.entry_date <= ?'); params.push(requireDate(to, 'To date')); }
  if (contact_id) { where.push('e.contact_id = ?'); params.push(Number(contact_id)); }
  if (status) { where.push('e.status = ?'); params.push(status); }
  return { where: where.length ? 'WHERE ' + where.join(' AND ') : '', params };
}

function listEntries(db, filters = {}) {
  const { where, params } = entryFilter(filters);
  return db.prepare(`
    SELECT e.id, e.entry_date, e.reference, e.description, e.status, e.created_at, e.updated_at,
           c.name AS contact_name,
           (SELECT SUM(debit_cents) FROM journal_lines l WHERE l.entry_id = e.id) AS total_cents,
           (SELECT COUNT(*) FROM audit_log a WHERE a.entry_id = e.id AND a.action = 'UPDATE') AS edit_count,
           CASE WHEN e.status = 'posted' THEN (SELECT COUNT(*) FROM journal_entries d WHERE d.status = 'posted' AND d.id <> e.id
             AND lower(trim(d.reference)) = lower(trim(e.reference))) ELSE 0 END AS duplicate_ref_count,
           e.recurring_id
    FROM journal_entries e LEFT JOIN contacts c ON c.id = e.contact_id
    ${where}
    ORDER BY e.entry_date DESC, e.id DESC`).all(...params);
}

// Every line of the matching entries, one row per line. Columns match the import format,
// so an export can be edited in Excel and imported again.
function exportEntryLines(db, filters = {}) {
  const { where, params } = entryFilter(filters);
  return db.prepare(`
    SELECT e.id AS entry, e.entry_date AS date, e.reference, e.description, c.name AS contact, CASE c.type WHEN 'CUSTOMER' THEN 'Customer' WHEN 'VENDOR' THEN 'Vendor' ELSE '' END AS contact_type,
           a.code AS account, a.name AS account_name, l.memo, l.debit_cents, l.credit_cents, e.status
    FROM journal_lines l
    JOIN journal_entries e ON e.id = l.entry_id
    JOIN accounts a ON a.id = l.account_id
    LEFT JOIN contacts c ON c.id = e.contact_id
    ${where}
    ORDER BY e.entry_date, e.id, l.line_no`).all(...params);
}

function auditLog(db, { entry_id } = {}) {
  const rows = db.prepare(`
    SELECT a.*, e.description AS entry_description FROM audit_log a
    JOIN journal_entries e ON e.id = a.entry_id
    ${entry_id ? 'WHERE a.entry_id = ?' : ''}
    ORDER BY a.id DESC LIMIT 500`).all(...(entry_id ? [Number(entry_id)] : []));
  return rows.map((r) => ({
    ...r,
    before: r.before_json ? JSON.parse(r.before_json) : null,
    after: r.after_json ? JSON.parse(r.after_json) : null,
    before_json: undefined, after_json: undefined,
  }));
}

// ---------- reports ----------

// Sum of posted debits/credits per account (its OWN postings) within an optional date range.
function accountTotals(db, { from, to } = {}) {
  const cond = ["e.status = 'posted'"], params = [];
  if (from) { cond.push('e.entry_date >= ?'); params.push(from); }
  if (to) { cond.push('e.entry_date <= ?'); params.push(to); }
  return db.prepare(`
    SELECT a.id, a.code, a.name, a.type, a.parent_id,
           COALESCE(SUM(l.debit_cents), 0)  AS debits,
           COALESCE(SUM(l.credit_cents), 0) AS credits
    FROM accounts a
    LEFT JOIN journal_lines l ON l.account_id = a.id
      AND l.entry_id IN (SELECT e.id FROM journal_entries e WHERE ${cond.join(' AND ')})
    GROUP BY a.id ORDER BY a.code`).all(...params)
    .map((r) => ({ ...r, balance: normalBalance(r.type, r.debits, r.credits) }));
}

// One statement section as a tree: each node has its own `balance` and a rolled-up `total`.
// Section total = sum of every account's own balance (= sum of top-level totals).
function section(totals, type) {
  const nodes = withRollup(orderTree(totals.filter((r) => r.type === type))).filter((n) => n.active);
  return { nodes, total: nodes.reduce((s, n) => s + n.balance, 0) };
}

// For a parent account, include_sub (default on) combines its own and all sub-accounts' postings.
function accountLedger(db, accountId, { from, to, include_sub } = {}) {
  const account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(accountId) || fail('Account not found');
  if (from) requireDate(from, 'From date');
  if (to) requireDate(to, 'To date');
  const has_children = !!db.prepare('SELECT 1 FROM accounts WHERE parent_id = ? LIMIT 1').get(accountId);
  const includeSub = has_children && include_sub !== 'false' && include_sub !== false && include_sub !== '0';
  const ids = includeSub ? descendantIds(db, Number(accountId)) : [Number(accountId)];
  const inIds = `l.account_id IN (${ids.map(() => '?').join(',')})`;

  let opening = 0;
  if (from) {
    const o = db.prepare(`
      SELECT COALESCE(SUM(l.debit_cents),0) AS d, COALESCE(SUM(l.credit_cents),0) AS c
      FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
      WHERE ${inIds} AND e.status = 'posted' AND e.entry_date < ?`).get(...ids, from);
    opening = normalBalance(account.type, o.d, o.c);
  }

  const cond = [inIds, "e.status = 'posted'"], params = [...ids];
  if (from) { cond.push('e.entry_date >= ?'); params.push(from); }
  if (to) { cond.push('e.entry_date <= ?'); params.push(to); }
  const rows = db.prepare(`
    SELECT e.id AS entry_id, e.entry_date, e.reference, e.description, c.name AS contact_name,
           l.memo, l.debit_cents, l.credit_cents, a.id AS account_id, a.code AS account_code, a.name AS account_name
    FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
    JOIN accounts a ON a.id = l.account_id
    LEFT JOIN contacts c ON c.id = e.contact_id
    WHERE ${cond.join(' AND ')}
    ORDER BY e.entry_date, e.id, l.line_no`).all(...params);

  let running = opening, totalDebits = 0, totalCredits = 0;
  for (const r of rows) {
    running += normalBalance(account.type, r.debit_cents, r.credit_cents); // sub-accounts share the parent's type
    totalDebits += r.debit_cents;
    totalCredits += r.credit_cents;
    r.balance = running;
  }
  return {
    account: { ...account, normal_side: DEBIT_NORMAL.has(account.type) ? 'DEBIT' : 'CREDIT', has_children },
    include_sub: includeSub, from: from || null, to: to || null,
    opening_balance: opening, rows, total_debits: totalDebits, total_credits: totalCredits, closing_balance: running,
  };
}

// Every posted line in every account for the period, in date order. There is no running balance
// (accounts of different types can't be added together); instead total debits must equal total credits.
function allAccountsLedger(db, { from, to } = {}) {
  if (from) requireDate(from, 'From date');
  if (to) requireDate(to, 'To date');
  const cond = ["e.status = 'posted'"], params = [];
  if (from) { cond.push('e.entry_date >= ?'); params.push(from); }
  if (to) { cond.push('e.entry_date <= ?'); params.push(to); }
  const rows = db.prepare(`
    SELECT e.id AS entry_id, e.entry_date, e.reference, e.description, c.name AS contact_name,
           l.memo, l.debit_cents, l.credit_cents, a.id AS account_id, a.code AS account_code, a.name AS account_name, a.type AS account_type
    FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
    JOIN accounts a ON a.id = l.account_id
    LEFT JOIN contacts c ON c.id = e.contact_id
    WHERE ${cond.join(' AND ')}
    ORDER BY e.entry_date, e.id, l.line_no`).all(...params);
  const total_debits = rows.reduce((t, r) => t + r.debit_cents, 0);
  const total_credits = rows.reduce((t, r) => t + r.credit_cents, 0);
  return {
    all: true, from: from || null, to: to || null, rows, total_debits, total_credits,
    entries: new Set(rows.map((r) => r.entry_id)).size, balanced: total_debits === total_credits,
  };
}

// Every account with a balance, in chart order. Parents with no balance of their own appear as
// headings (zero debit/credit) so sub-accounts stay grouped. Totals use own balances only.
function trialBalance(db, { as_of }) {
  requireDate(as_of, 'As-of date');
  const nodes = orderTree(accountTotals(db, { to: as_of }));
  const byId = new Map(nodes.map((n) => [n.id, n]));
  for (const n of nodes) n.show = n.debits !== n.credits;
  for (let i = nodes.length - 1; i >= 0; i--) {
    const p = byId.get(nodes[i].parent_id);
    if (p && nodes[i].show) p.show = true;
  }
  const rows = nodes.filter((n) => n.show).map((r) => {
    const net = r.debits - r.credits;
    return {
      id: r.id, code: r.code, name: r.name, type: r.type, depth: r.depth,
      heading: net === 0, debit: net > 0 ? net : 0, credit: net < 0 ? -net : 0,
    };
  });
  const total_debit = rows.reduce((s, r) => s + r.debit, 0);
  const total_credit = rows.reduce((s, r) => s + r.credit, 0);
  return { as_of, rows, total_debit, total_credit, balanced: total_debit === total_credit };
}

function netIncome(db, from, to) {
  const t = accountTotals(db, { from, to });
  const rev = t.filter((r) => r.type === 'REVENUE').reduce((s, r) => s + r.balance, 0);
  const exp = t.filter((r) => r.type === 'EXPENSE').reduce((s, r) => s + r.balance, 0);
  return rev - exp;
}

function incomeStatement(db, { from, to }) {
  requireDate(from, 'From date');
  requireDate(to, 'To date');
  if (from > to) fail('From date must be on or before To date');
  const t = accountTotals(db, { from, to });
  const rev = section(t, 'REVENUE'), exp = section(t, 'EXPENSE');
  return {
    from, to, revenue: rev.nodes, expenses: exp.nodes,
    total_revenue: rev.total, total_expenses: exp.total, net_income: rev.total - exp.total,
  };
}

// Fiscal year = calendar year. With no closing entries, prior-year income is shown as
// retained earnings and current-year income as its own line, so the sheet always balances.
function balanceSheet(db, { as_of }) {
  requireDate(as_of, 'As-of date');
  const fyStart = as_of.slice(0, 4) + '-01-01';
  const dayBefore = (d) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() - 1); return x.toISOString().slice(0, 10); };

  const t = accountTotals(db, { to: as_of });
  const assets = section(t, 'ASSET'), liabilities = section(t, 'LIABILITY'), equity = section(t, 'EQUITY');

  const prior_years_income = netIncome(db, null, dayBefore(fyStart));
  const current_year_income = netIncome(db, fyStart, as_of);

  const total_assets = assets.total;
  const total_liabilities = liabilities.total;
  const total_equity = equity.total + prior_years_income + current_year_income;
  return {
    as_of, fiscal_year_start: fyStart,
    assets: assets.nodes, liabilities: liabilities.nodes, equity: equity.nodes,
    prior_years_income, current_year_income,
    total_assets, total_liabilities, total_equity,
    total_liabilities_and_equity: total_liabilities + total_equity,
    balanced: total_assets === total_liabilities + total_equity,
  };
}

// ---------- month-by-month reports ----------

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MAX_COLUMNS = 36;

// Calendar months from `from` through `to`; the first and last are clipped to the range (marked partial).
function monthPeriods(from, to) {
  requireDate(from, 'From date');
  requireDate(to, 'To date');
  if (from > to) fail('From date must be on or before To date');
  const out = [];
  let y = Number(from.slice(0, 4)), m = Number(from.slice(5, 7));
  for (;;) {
    const mm = String(m).padStart(2, '0');
    const start = `${y}-${mm}-01`;
    const end = `${y}-${mm}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
    const pFrom = start < from ? from : start, pTo = end > to ? to : end;
    out.push({ label: `${MONTHS[m - 1]} ${y}`, from: pFrom, to: pTo, partial: pFrom !== start || pTo !== end });
    if (end >= to) break;
    if (out.length >= MAX_COLUMNS) fail(`Choose a range of ${MAX_COLUMNS} months or fewer`);
    if (++m > 12) { m = 1; y++; }
  }
  return out;
}

// Lines up one statement section across periods: every account active in ANY period gets a row,
// with its own balance (`balances`) and rolled-up total (`totals`) for each column.
function mergeColumns(db, results, key, type) {
  const tree = orderTree(db.prepare('SELECT id, code, name, type, parent_id FROM accounts WHERE type = ?').all(type));
  const maps = results.map((r) => new Map(r[key].map((n) => [n.id, n])));
  return tree.map((n) => {
    const per = maps.map((m) => m.get(n.id));
    return {
      ...n,
      balances: per.map((p) => (p ? p.balance : 0)),
      totals: per.map((p) => (p ? p.total : 0)),
      own_active: per.some((p) => p && (p.debits || p.credits)),
      active: per.some(Boolean),
    };
  }).filter((n) => n.active);
}

// P&L with one column per month. Months partition the range, so row sums equal the full-range P&L.
function incomeStatementByMonth(db, { from, to }) {
  const periods = monthPeriods(from, to);
  const results = periods.map((p) => incomeStatement(db, p));
  return {
    from, to, periods,
    revenue: mergeColumns(db, results, 'revenue', 'REVENUE'),
    expenses: mergeColumns(db, results, 'expenses', 'EXPENSE'),
    total_revenue: results.map((r) => r.total_revenue),
    total_expenses: results.map((r) => r.total_expenses),
    net_income: results.map((r) => r.net_income),
  };
}

// Balance sheet at each month-end from `from`'s month through `to` (the last column is as of `to`).
function balanceSheetByMonth(db, { from, to }) {
  // A balance sheet column is "partial" only when it isn't a month-end (e.g. the last column mid-month).
  const isMonthEnd = (d) => new Date(d + 'T00:00:00Z').getUTCMonth() !== new Date(Date.parse(d + 'T00:00:00Z') + 864e5).getUTCMonth();
  const periods = monthPeriods(from, to).map((p) => ({ ...p, as_of: p.to, partial: !isMonthEnd(p.to) }));
  const results = periods.map((p) => balanceSheet(db, { as_of: p.as_of }));
  const col = (k) => results.map((r) => r[k]);
  return {
    from, to, periods,
    assets: mergeColumns(db, results, 'assets', 'ASSET'),
    liabilities: mergeColumns(db, results, 'liabilities', 'LIABILITY'),
    equity: mergeColumns(db, results, 'equity', 'EQUITY'),
    prior_years_income: col('prior_years_income'), current_year_income: col('current_year_income'),
    total_assets: col('total_assets'), total_liabilities: col('total_liabilities'), total_equity: col('total_equity'),
    total_liabilities_and_equity: col('total_liabilities_and_equity'), balanced: col('balanced'),
  };
}

// ---------- dashboard ----------

// Which accounts count as cash / receivables / payables. Cash can be chosen by the user (cash_ids);
// otherwise asset accounts named like cash, bank, checking, savings or petty cash are used.
// Sub-accounts of a chosen account are always included, and nothing is counted twice.
const CASH_NAME = /\b(cash|bank|checking|chequing|savings|petty)\b/i;
function pickAccounts(db, all, test, chosenIds) {
  const base = chosenIds && chosenIds.length ? all.filter((a) => chosenIds.includes(a.id)) : all.filter(test);
  const ids = new Set();
  for (const a of base) for (const d of descendantIds(db, a.id)) ids.add(d);
  return all.filter((a) => ids.has(a.id));
}

function dashboard(db, { as_of, cash_ids } = {}) {
  requireDate(as_of, 'As-of date');
  const all = listAccounts(db);
  const chosen = String(cash_ids || '').split(',').map(Number).filter(Boolean);
  const cashAccts = pickAccounts(db, all, (a) => a.type === 'ASSET' && CASH_NAME.test(a.name), chosen);
  const arAccts = pickAccounts(db, all, (a) => a.type === 'ASSET' && /receivable/i.test(a.name));
  const apAccts = pickAccounts(db, all, (a) => a.type === 'LIABILITY' && (/accounts payable|trade payable/i.test(a.name) ||
    (/payable/i.test(a.name) && !/loan|note|tax|wage|payroll|interest|credit card/i.test(a.name))));
  const sumOf = (totals, accts) => { const ids = new Set(accts.map((a) => a.id)); return totals.filter((t) => ids.has(t.id)).reduce((x, t) => x + t.balance, 0); };

  const nowTotals = accountTotals(db, { to: as_of });
  const monthStart = as_of.slice(0, 8) + '01', yearStart = as_of.slice(0, 4) + '-01-01';
  const prevMonthEnd = new Date(Date.parse(monthStart + 'T00:00:00Z') - 864e5).toISOString().slice(0, 10);
  const prevMonthStart = prevMonthEnd.slice(0, 8) + '01';
  const pl = (from, to) => { const r = incomeStatement(db, { from, to }); return { revenue: r.total_revenue, expenses: r.total_expenses, net_income: r.net_income }; };

  // Last 12 months (through as_of): revenue, expenses, net income and month-end cash.
  const d = new Date(Date.parse(monthStart + 'T00:00:00Z')); d.setUTCMonth(d.getUTCMonth() - 11);
  const trend = monthPeriods(d.toISOString().slice(0, 10), as_of).map((p) => ({
    label: p.label, from: p.from, to: p.to, ...pl(p.from, p.to),
    cash: sumOf(accountTotals(db, { to: p.to }), cashAccts),
  }));

  const count = (where, ...params) => db.prepare(`SELECT COUNT(*) AS n FROM journal_entries WHERE ${where}`).get(...params).n;
  const posted = "status = 'posted' AND entry_date <= ?";

  // Who owes you / who you owe: receivable and payable balances by customer/vendor.
  const byContact = (accts, type) => {
    if (!accts.length) return [];
    const ids = accts.map((a) => a.id);
    return db.prepare(`
      SELECT c.id, c.name, SUM(l.debit_cents) AS debits, SUM(l.credit_cents) AS credits
      FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id JOIN contacts c ON c.id = e.contact_id
      WHERE e.status = 'posted' AND e.entry_date <= ? AND l.account_id IN (${ids.map(() => '?').join(',')})
      GROUP BY c.id`).all(as_of, ...ids)
      .map((r) => ({ id: r.id, name: r.name, balance: normalBalance(type, r.debits, r.credits) }))
      .filter((r) => r.balance !== 0).sort((a, b) => b.balance - a.balance);
  };

  const ytdExpenses = section(accountTotals(db, { from: yearStart, to: as_of }), 'EXPENSE').nodes
    .filter((n) => n.depth === 0 && n.total !== 0).map((n) => ({ id: n.id, code: n.code, name: n.name, total: n.total }))
    .sort((a, b) => b.total - a.total);

  const tb = trialBalance(db, { as_of });
  const last = db.prepare("SELECT MAX(entry_date) AS d FROM journal_entries WHERE status = 'posted'").get().d;
  const label = (a) => ({ id: a.id, code: a.code, name: a.name });
  return {
    as_of, month_start: monthStart, year_start: yearStart,
    cash: { total: sumOf(nowTotals, cashAccts), accounts: cashAccts.map(label), chosen: chosen.length > 0 },
    receivables: { total: sumOf(nowTotals, arAccts), accounts: arAccts.map(label), by_customer: byContact(arAccts, 'ASSET').slice(0, 5) },
    payables: { total: sumOf(nowTotals, apAccts), accounts: apAccts.map(label), by_vendor: byContact(apAccts, 'LIABILITY').slice(0, 5) },
    this_month: pl(monthStart, as_of), last_month: pl(prevMonthStart, prevMonthEnd), year_to_date: pl(yearStart, as_of),
    transactions: {
      this_month: count(`${posted} AND entry_date >= ?`, as_of, monthStart),
      year_to_date: count(`${posted} AND entry_date >= ?`, as_of, yearStart),
      all_time: count(posted, as_of),
      voided: count("status = 'void'"),
      edited: db.prepare("SELECT COUNT(DISTINCT entry_id) AS n FROM audit_log WHERE action = 'UPDATE'").get().n,
      last_entry_date: last,
    },
    trend, top_expenses: ytdExpenses.slice(0, 6), expenses_ytd_total: ytdExpenses.reduce((x, e) => x + e.total, 0),
    recent: listEntries(db, { to: as_of }).slice(0, 8),
    books_balanced: tb.balanced, cash_candidates: all.filter((a) => a.type === 'ASSET').map((a) => ({ ...label(a), depth: a.depth })),
  };
}

// Everything tied to one customer/vendor, plus the net balance by account (e.g. what they owe in A/R).
function contactActivity(db, contactId, { from, to } = {}) {
  const contact = db.prepare('SELECT * FROM contacts WHERE id = ?').get(contactId) || fail('Contact not found');
  const entries = listEntries(db, { from, to, contact_id: contactId, status: 'posted' });
  const balances = db.prepare(`
    SELECT a.id, a.code, a.name, a.type, SUM(l.debit_cents) AS debits, SUM(l.credit_cents) AS credits
    FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id JOIN accounts a ON a.id = l.account_id
    WHERE e.contact_id = ? AND e.status = 'posted' ${to ? 'AND e.entry_date <= ?' : ''}
    GROUP BY a.id ORDER BY a.code`).all(...[contactId, ...(to ? [to] : [])])
    .map((r) => ({ ...r, balance: normalBalance(r.type, r.debits, r.credits) }));
  return { contact, entries, balances };
}

module.exports = {
  ValidationError, toCents, isValidDate, requireDate, inTransaction, validateEntry, insertEntry, nameKey, refKey,
  findReference, suggestReference, checkReference, findContactDuplicate, splitCombinedContacts, entrySide,
  listAccounts, createAccount, updateAccount, deleteAccount, starterChart, loadStarterChart,
  listContacts, createContact, updateContact,
  getEntry, listEntries, exportEntryLines, createEntry, updateEntry, voidEntry, auditLog,
  accountLedger, allAccountsLedger, trialBalance, incomeStatement, balanceSheet, incomeStatementByMonth, balanceSheetByMonth, monthPeriods, dashboard, contactActivity,
};
