// Recurring journal entries: rent, loan payments, subscriptions, monthly depreciation...
// A schedule is a template (lines + description) plus a frequency and the next date it's due.
// Due entries post automatically on their date (the server runs autoPost on start-up, hourly, and
// whenever the app is used). If one can't post, the reason is saved on the schedule and shown in the app.
// Each posted entry gets a unique reference built from the schedule's prefix and the period,
// e.g. RENT-2026-03, and goes through the same validation and audit log as a hand-typed entry.
const L = require('./ledger');

const FREQUENCIES = { WEEKLY: 'Weekly', MONTHLY: 'Monthly', QUARTERLY: 'Quarterly', YEARLY: 'Yearly' };
const MAX_CATCH_UP = 120; // most occurrences posted for one schedule in one go
const fail = (msg) => { throw new L.ValidationError(msg); };
const clean = (s) => (s == null ? '' : String(s).trim());
const now = () => new Date().toISOString();
const pad = (n) => String(n).padStart(2, '0');

// Next date after `date`. Monthly-type schedules keep their day of month (the 31st becomes the
// 30th or 28th in shorter months, then goes back to the 31st).
function addPeriod(date, frequency, anchorDay) {
  const [y, m, d] = date.split('-').map(Number);
  if (frequency === 'WEEKLY') return new Date(Date.UTC(y, m - 1, d + 7)).toISOString().slice(0, 10);
  const months = { MONTHLY: 1, QUARTERLY: 3, YEARLY: 12 }[frequency];
  const idx = y * 12 + (m - 1) + months;
  const ny = Math.floor(idx / 12), nm = idx % 12;
  const daysInMonth = new Date(Date.UTC(ny, nm + 1, 0)).getUTCDate();
  return `${ny}-${pad(nm + 1)}-${pad(Math.min(anchorDay, daysInMonth))}`;
}

// The reference a posted entry gets: weekly uses the full date, monthly/quarterly the month, yearly the year.
function referenceFor(prefix, frequency, date) {
  const period = frequency === 'WEEKLY' ? date : frequency === 'YEARLY' ? date.slice(0, 4) : date.slice(0, 7);
  return `${prefix}-${period}`;
}

function datesDue(s, asOf, limit = MAX_CATCH_UP) {
  const out = [];
  for (let d = s.next_date; d && d <= asOf && (!s.end_date || d <= s.end_date) && out.length < limit; d = addPeriod(d, s.frequency, s.anchor_day)) out.push(d);
  return out;
}

function upcoming(s, n = 3) {
  const out = [];
  for (let d = s.next_date; d && (!s.end_date || d <= s.end_date) && out.length < n; d = addPeriod(d, s.frequency, s.anchor_day)) out.push(d);
  return out;
}

// Validates a schedule. Lines get the same checks as a journal entry (balanced, 2+ lines, active accounts).
function validateSchedule(db, input, existing = null) {
  const name = clean(input.name) || fail('Give the recurring entry a name (e.g. "Monthly rent")');
  const frequency = clean(input.frequency).toUpperCase();
  if (!FREQUENCIES[frequency]) fail('Choose how often it repeats: weekly, monthly, quarterly or yearly');
  const next_date = L.requireDate(clean(input.next_date), 'Next date');
  const end_date = clean(input.end_date) ? L.requireDate(clean(input.end_date), 'End date') : null;
  if (end_date && end_date < next_date) fail('The end date is before the next date');
  const reference_prefix = clean(input.reference_prefix).replace(/[-\s]+$/, '') || fail('Reference prefix is required (e.g. RENT)');
  if (reference_prefix.length > 30) fail('Keep the reference prefix to 30 characters or fewer');
  const clash = db.prepare('SELECT id, name, reference_prefix FROM recurring_entries WHERE id <> ?').all(existing?.id ?? 0)
    .find((r) => L.refKey(r.reference_prefix) === L.refKey(reference_prefix));
  if (clash) fail(`The reference prefix "${clash.reference_prefix}" is already used by the recurring entry "${clash.name}". Choose a different prefix so references stay unique`);
  // Same rules as a journal entry, except the reference (each posting gets its own).
  const e = L.validateEntry(db, { ...input, entry_date: next_date, reference: reference_prefix }, existing, { checkReference: false });
  // Keep the day of month unless the next date moved to a different day.
  const anchor_day = existing && existing.next_date === next_date ? existing.anchor_day : Number(next_date.slice(8, 10));
  return { name, frequency, next_date, end_date, reference_prefix, anchor_day, description: e.description, contact_id: e.contact_id, lines: e.lines };
}

function writeLines(db, id, lines) {
  db.prepare('DELETE FROM recurring_lines WHERE recurring_id = ?').run(id);
  const ins = db.prepare(`INSERT INTO recurring_lines (recurring_id, line_no, account_id, debit_cents, credit_cents, memo) VALUES (?, ?, ?, ?, ?, ?)`);
  lines.forEach((l, i) => ins.run(id, i + 1, l.account_id, l.debit_cents, l.credit_cents, l.memo));
}

// Caller supplies the transaction.
function insertSchedule(db, s) {
  const r = db.prepare(`INSERT INTO recurring_entries (name, frequency, anchor_day, next_date, end_date, reference_prefix, description, contact_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(s.name, s.frequency, s.anchor_day, s.next_date, s.end_date, s.reference_prefix, s.description, s.contact_id, now());
  const id = Number(r.lastInsertRowid);
  writeLines(db, id, s.lines);
  return id;
}

function getSchedule(db, id, { as_of } = {}) {
  const s = db.prepare(`SELECT r.*, c.name AS contact_name FROM recurring_entries r LEFT JOIN contacts c ON c.id = r.contact_id WHERE r.id = ?`).get(id);
  if (!s) return null;
  s.lines = db.prepare(`SELECT l.line_no, l.account_id, a.code AS account_code, a.name AS account_name, l.debit_cents, l.credit_cents, l.memo
    FROM recurring_lines l JOIN accounts a ON a.id = l.account_id WHERE l.recurring_id = ? ORDER BY l.line_no`).all(id);
  s.total_cents = s.lines.reduce((t, l) => t + l.debit_cents, 0);
  s.frequency_label = FREQUENCIES[s.frequency];
  s.status = !s.next_date ? 'ended' : s.is_active ? 'active' : 'paused';
  s.reference_example = referenceFor(s.reference_prefix, s.frequency, s.next_date || s.last_posted_date || '2026-01-01');
  s.upcoming = upcoming(s);
  s.due_dates = as_of && s.is_active ? datesDue(s, as_of) : [];
  s.posted = db.prepare(`SELECT id, entry_date, reference, status FROM journal_entries WHERE recurring_id = ? ORDER BY entry_date DESC, id DESC`).all(id);
  return s;
}

function listSchedules(db, { as_of } = {}) {
  const day = as_of ? L.requireDate(as_of, 'As-of date') : null;
  return db.prepare('SELECT id FROM recurring_entries ORDER BY is_active DESC, next_date IS NULL, next_date, name COLLATE NOCASE').all()
    .map((r) => getSchedule(db, r.id, { as_of: day }));
}

function createSchedule(db, input) {
  const s = validateSchedule(db, input);
  return L.inTransaction(db, () => getSchedule(db, insertSchedule(db, s)));
}

function updateSchedule(db, id, input) {
  const existing = getSchedule(db, id) || fail('Recurring entry not found');
  const s = validateSchedule(db, { ...existing, ...input, lines: input.lines || existing.lines.map(linesForInput) }, existing);
  return L.inTransaction(db, () => {
    db.prepare(`UPDATE recurring_entries SET name = ?, frequency = ?, anchor_day = ?, next_date = ?, end_date = ?, reference_prefix = ?,
      description = ?, contact_id = ?, last_error = NULL, updated_at = ? WHERE id = ?`)
      .run(s.name, s.frequency, s.anchor_day, s.next_date, s.end_date, s.reference_prefix, s.description, s.contact_id, now(), id);
    writeLines(db, id, s.lines);
    return getSchedule(db, id);
  });
}

const linesForInput = (l) => ({ account_id: l.account_id, memo: l.memo, debit: l.debit_cents ? (l.debit_cents / 100).toFixed(2) : '', credit: l.credit_cents ? (l.credit_cents / 100).toFixed(2) : '' });

function setPaused(db, id, paused) {
  const s = getSchedule(db, id) || fail('Recurring entry not found');
  if (!s.next_date) fail('This recurring entry has ended. Edit it and set a new next date to restart it');
  db.prepare('UPDATE recurring_entries SET is_active = ?, last_error = NULL, updated_at = ? WHERE id = ?').run(paused ? 0 : 1, now(), id);
  return getSchedule(db, id);
}

// Moves past the next occurrence without posting it (e.g. a month the rent was waived).
function skipNext(db, id) {
  const s = getSchedule(db, id) || fail('Recurring entry not found');
  if (!s.next_date) fail('This recurring entry has ended');
  const next = addPeriod(s.next_date, s.frequency, s.anchor_day);
  db.prepare('UPDATE recurring_entries SET next_date = ?, last_error = NULL, updated_at = ? WHERE id = ?').run(s.end_date && next > s.end_date ? null : next, now(), id);
  return getSchedule(db, id);
}

// Entries already posted stay on the books; they just lose the link to the schedule.
function deleteSchedule(db, id) {
  const s = getSchedule(db, id) || fail('Recurring entry not found');
  L.inTransaction(db, () => {
    db.prepare('UPDATE journal_entries SET recurring_id = NULL WHERE recurring_id = ?').run(id);
    db.prepare('DELETE FROM recurring_entries WHERE id = ?').run(id);
  });
  return { deleted: { id: s.id, name: s.name } };
}

// Posts every occurrence due on or before as_of (all schedules, or just `ids`). Each occurrence is its own
// all-or-nothing entry; if one can't post (e.g. an account was deactivated, or its reference is taken),
// that schedule stops there and the problem is reported. Nothing else is affected.
function postDue(db, { as_of, ids, changed_by } = {}) {
  const day = L.requireDate(clean(as_of), 'As-of date');
  const only = ids ? new Set([].concat(ids).map(Number)) : null;
  const posted = [], errors = [];
  for (const s of listSchedules(db, { as_of: day })) {
    if (only && !only.has(s.id)) continue;
    for (const date of s.due_dates) {
      const reference = referenceFor(s.reference_prefix, s.frequency, date);
      try {
        const e = L.validateEntry(db, { entry_date: date, reference, description: s.description, contact_id: s.contact_id, lines: s.lines.map(linesForInput) });
        const id = L.inTransaction(db, () => {
          const entryId = L.insertEntry(db, e, { changed_by, reason: `Posted from recurring entry "${s.name}" (${s.frequency_label.toLowerCase()})` });
          db.prepare('UPDATE journal_entries SET recurring_id = ? WHERE id = ?').run(s.id, entryId);
          const next = addPeriod(date, s.frequency, s.anchor_day);
          db.prepare('UPDATE recurring_entries SET next_date = ?, last_posted_date = ?, updated_at = ? WHERE id = ?')
            .run(s.end_date && next > s.end_date ? null : next, date, now(), s.id);
          return entryId;
        });
        db.prepare('UPDATE recurring_entries SET last_error = NULL WHERE id = ?').run(s.id);
        posted.push({ recurring_id: s.id, name: s.name, entry_id: id, date, reference, total_cents: s.total_cents });
      } catch (err) {
        if (!(err instanceof L.ValidationError)) throw err;
        db.prepare('UPDATE recurring_entries SET last_error = ? WHERE id = ?').run(`${date}: ${err.message}`, s.id);
        errors.push({ recurring_id: s.id, name: s.name, date, message: err.message });
        break;
      }
    }
  }
  return { posted, errors };
}

// Turn an existing entry into a schedule. Optionally used right after posting a new entry.
function scheduleFromEntry(db, entryId, opts) {
  const e = L.getEntry(db, entryId) || fail('Journal entry not found');
  if (e.status === 'void') fail('A voided entry cannot be made recurring');
  const frequency = clean(opts.frequency).toUpperCase();
  const input = {
    name: clean(opts.name) || e.description,
    frequency,
    next_date: clean(opts.next_date) || (FREQUENCIES[frequency] ? addPeriod(e.entry_date, frequency, Number(e.entry_date.slice(8, 10))) : ''),
    end_date: opts.end_date,
    reference_prefix: clean(opts.reference_prefix) || defaultPrefix(e.reference),
    description: e.description, contact_id: e.contact_id,
    lines: e.lines.map(linesForInput),
  };
  const s = validateSchedule(db, input);
  if (s.next_date <= e.entry_date) fail(`The next date must be after this entry's date (${e.entry_date})`);
  // Anchor on the original entry's day, so an entry on the 31st keeps posting on month-ends.
  s.anchor_day = Number(e.entry_date.slice(8, 10));
  return L.inTransaction(db, () => {
    const id = insertSchedule(db, s);
    db.prepare('UPDATE journal_entries SET recurring_id = ? WHERE id = ?').run(id, e.id);
    return getSchedule(db, id);
  });
}

// New entry + "repeat this entry": posts the entry and creates its schedule together (both or neither).
function createEntryWithSchedule(db, input) {
  const e = L.validateEntry(db, input);
  const r = input.repeat || {};
  const frequency = clean(r.frequency).toUpperCase();
  if (!FREQUENCIES[frequency]) fail('Choose how often the entry repeats');
  const anchor = Number(e.entry_date.slice(8, 10));
  const s = validateSchedule(db, {
    name: clean(r.name) || e.description, frequency,
    next_date: clean(r.next_date) || addPeriod(e.entry_date, frequency, anchor),
    end_date: r.end_date, reference_prefix: clean(r.reference_prefix) || defaultPrefix(e.reference),
    description: input.description, contact_id: input.contact_id, lines: input.lines,
  });
  if (s.next_date <= e.entry_date) fail(`The next date must be after this entry's date (${e.entry_date})`);
  s.anchor_day = anchor;
  return L.inTransaction(db, () => {
    const entryId = L.insertEntry(db, e, { changed_by: input.changed_by });
    const sid = insertSchedule(db, s);
    db.prepare('UPDATE journal_entries SET recurring_id = ? WHERE id = ?').run(sid, entryId);
    return { ...L.getEntry(db, entryId), recurring: { id: sid, name: s.name } };
  });
}

// "RENT-01" -> "RENT", "Inv 2041" -> "Inv", "1234" -> "REC"
const defaultPrefix = (ref) => clean(ref).replace(/[-_\s#/]*\d+[-_\s#/\d]*$/, '').slice(0, 30) || 'REC';

// Posts everything due today or earlier. Safe to call as often as you like: each date posts once.
const AUTO_USER = 'Automatic (recurring)';
function autoPost(db, today, ids) {
  return postDue(db, { as_of: today, ids, changed_by: AUTO_USER });
}

// Schedules whose last automatic posting failed, with the reason.
function problems(db) {
  return db.prepare('SELECT id, name, next_date, last_error FROM recurring_entries WHERE last_error IS NOT NULL AND is_active = 1 ORDER BY name').all();
}

function dueSummary(db, as_of) {
  const due = listSchedules(db, { as_of }).filter((s) => s.due_dates.length);
  return { schedules: due.length, entries: due.reduce((n, s) => n + s.due_dates.length, 0), total_cents: due.reduce((n, s) => n + s.total_cents * s.due_dates.length, 0) };
}

module.exports = {
  FREQUENCIES, addPeriod, referenceFor, defaultPrefix,
  listSchedules, getSchedule, createSchedule, updateSchedule, setPaused, skipNext, deleteSchedule, postDue, autoPost, problems, scheduleFromEntry, createEntryWithSchedule, dueSummary,
};
