// HTTP API + static UI. All accounting logic lives in ledger.js.
const express = require('express');
const path = require('node:path');
const { openDb } = require('./db');
const L = require('./ledger');
const R = require('./recurring');
const A = require('./auth');
const { runImport, importHistory, TEMPLATES } = require('./importer');

const db = openDb(process.env.DB_FILE || path.join(__dirname, 'ledger.db'));
for (const x of L.splitCombinedContacts(db)) {
  console.log(`Split "${x.name}" into a customer card and a vendor card (${x.moved_to_vendor} entr${x.moved_to_vendor === 1 ? 'y' : 'ies'} moved to the vendor card).`);
}
const app = express();
app.use(express.json({ limit: '20mb' })); // room for CSV uploads
app.use(express.static(path.join(__dirname, 'public')));

// Wraps a handler: returns JSON, maps validation errors to 400.
const h = (fn) => (req, res) => {
  try {
    const result = fn(req);
    if (result === null || result === undefined) return res.status(404).json({ error: 'Not found' });
    res.json(result);
  } catch (e) {
    if (e instanceof L.ValidationError) return res.status(400).json({ error: e.message });
    console.error(e);
    res.status(500).json({ error: 'Unexpected error: ' + e.message });
  }
};
const id = (req) => Number(req.params.id);

// ---------- sign-in ----------
const isHttps = (req) => req.secure || req.headers['x-forwarded-proto'] === 'https';
const setCookie = (req, res, token, expires) => res.setHeader('Set-Cookie', A.sessionCookie(token, { secure: isHttps(req), expires }));
app.get('/api/auth/me', (req, res) => {
  const user = A.userForToken(db, A.readCookie(req));
  const setup_required = A.userCount(db) === 0;
  res.json({ user, setup_required, can_setup: setup_required && A.isLocalRequest(req) });
});
app.post('/api/auth/setup', h((req) => {
  if (!A.isLocalRequest(req)) throw new L.ValidationError('The owner account can only be created on the computer running the app (open http://localhost:3000 there)');
  return A.setupOwner(db, req.body);
}));
app.post('/api/auth/login', (req, res) => {
  try {
    const r = A.login(db, req.body, A.clientIp(req));
    setCookie(req, res, r.token, r.expires);
    res.json({ user: r.user });
  } catch (e) {
    if (e instanceof L.ValidationError) return res.status(400).json({ error: e.message });
    console.error(e); res.status(500).json({ error: 'Unexpected error' });
  }
});
app.post('/api/auth/logout', (req, res) => { A.logout(db, A.readCookie(req)); setCookie(req, res, null); res.json({ ok: true }); });

// Every other API call needs a signed-in user. Viewers can read but never change anything.
app.use('/api', (req, res, next) => {
  if (req.path.startsWith('/auth/')) return next();
  const user = A.userForToken(db, A.readCookie(req));
  if (!user) return res.status(401).json({ error: 'Please sign in', signed_out: true });
  req.user = user;
  const reading = req.method === 'GET' || req.method === 'HEAD';
  if (user.role !== 'OWNER' && !reading && req.path !== '/account/password') return res.status(403).json({ error: 'View-only access: you can look at everything, but not change anything' });
  if (req.path.startsWith('/users') && user.role !== 'OWNER') return res.status(403).json({ error: 'Only an owner can manage users' });
  // The audit log records who is signed in; whatever name a request claims is ignored.
  if (!reading && req.body && typeof req.body === 'object') req.body.changed_by = user.name;
  next();
});
app.post('/api/account/password', h((req) => A.changeOwnPassword(db, req.user, req.body, A.readCookie(req))));
app.get('/api/users', h(() => A.listUsers(db)));
app.post('/api/users', h((req) => A.createUser(db, req.body)));
app.put('/api/users/:id', h((req) => A.updateUser(db, id(req), req.body, req.user)));
app.post('/api/users/:id/password', h((req) => A.resetPassword(db, id(req), req.body.password)));
const todayLocal = () => new Date().toLocaleDateString('en-CA');

// Recurring entries post automatically on their date: at start-up, every hour, and before handling
// a request if the last run was over a minute ago (so today's entries appear as soon as the app is used).
let lastAutoPost = 0;
const logged = new Set();
function autoPost(ids) {
  lastAutoPost = Date.now();
  try {
    const r = R.autoPost(db, todayLocal(), ids);
    if (r.posted.length) console.log(`Posted ${r.posted.length} recurring entr${r.posted.length === 1 ? 'y' : 'ies'}: ${r.posted.map((p) => p.reference).join(', ')}`);
    for (const e of r.errors) {
      const msg = `Recurring entry "${e.name}" (${e.date}) could not post: ${e.message}`;
      if (!logged.has(msg)) { logged.add(msg); console.log(msg); } // say it once, not every minute
    }
    return r;
  } catch (e) { console.error('Automatic posting failed:', e); return { posted: [], errors: [] }; }
}
app.use('/api', (req, res, next) => { if (Date.now() - lastAutoPost > 60_000) autoPost(); next(); });
setInterval(autoPost, 60 * 60_000).unref();
// After a schedule is saved, post anything already due right away and say so.
const withPosting = (schedule) => {
  const r = autoPost([schedule.id]);
  return { ...R.getSchedule(db, schedule.id), auto_posted: r.posted, auto_errors: r.errors };
};

// Chart of accounts
app.get('/api/accounts', h(() => L.listAccounts(db)));
app.post('/api/accounts', h((req) => L.createAccount(db, req.body)));
app.get('/api/accounts/starter', h(() => L.starterChart()));
app.post('/api/accounts/starter', h(() => L.loadStarterChart(db)));
app.put('/api/accounts/:id', h((req) => L.updateAccount(db, id(req), req.body)));
app.delete('/api/accounts/:id', h((req) => L.deleteAccount(db, id(req))));

// Customers & vendors
app.get('/api/contacts', h(() => L.listContacts(db)));
app.post('/api/contacts', h((req) => L.createContact(db, req.body)));
app.put('/api/contacts/:id', h((req) => L.updateContact(db, id(req), req.body)));

// Journal entries
app.get('/api/entries', h((req) => L.listEntries(db, req.query)));
app.get('/api/entries/export', h((req) => L.exportEntryLines(db, req.query)));
// Is this reference already used? { in_use, entry, suggestion }. exclude = the entry being edited.
app.get('/api/entries/check-reference', h((req) => L.checkReference(db, req.query.reference, Number(req.query.exclude) || null)));
app.get('/api/entries/:id', h((req) => {
  const e = L.getEntry(db, id(req));
  return e && { ...e, history: L.auditLog(db, { entry_id: e.id }), recurring: e.recurring_id ? R.getSchedule(db, e.recurring_id) : null };
}));
app.post('/api/entries', h((req) => {
  if (!req.body.repeat) return L.createEntry(db, req.body);
  const e = R.createEntryWithSchedule(db, req.body);
  return { ...e, auto_posted: autoPost([e.recurring.id]).posted };
}));
app.post('/api/entries/:id/recurring', h((req) => withPosting(R.scheduleFromEntry(db, id(req), req.body))));
app.put('/api/entries/:id', h((req) => L.updateEntry(db, id(req), req.body)));
app.post('/api/entries/:id/void', h((req) => L.voidEntry(db, id(req), req.body)));
app.get('/api/audit', h(() => L.auditLog(db)));

// Recurring entries
app.get('/api/recurring', h(() => R.listSchedules(db)));
app.get('/api/recurring/:id', h((req) => R.getSchedule(db, id(req))));
app.post('/api/recurring', h((req) => withPosting(R.createSchedule(db, req.body))));
app.put('/api/recurring/:id', h((req) => withPosting(R.updateSchedule(db, id(req), req.body))));
app.post('/api/recurring/:id/pause', h((req) => R.setPaused(db, id(req), true)));
app.post('/api/recurring/:id/resume', h((req) => withPosting(R.setPaused(db, id(req), false))));
app.post('/api/recurring/:id/skip', h((req) => withPosting(R.skipNext(db, id(req)))));
app.delete('/api/recurring/:id', h((req) => R.deleteSchedule(db, id(req))));

// Reports
app.get('/api/dashboard', h((req) => {
  const as_of = req.query.as_of || todayLocal();
  return { ...L.dashboard(db, { ...req.query, as_of }), recurring_problems: R.problems(db) };
}));
app.get('/api/reports/ledger/all', h((req) => L.allAccountsLedger(db, req.query)));
app.get('/api/reports/ledger/:id', h((req) => L.accountLedger(db, id(req), req.query)));
app.get('/api/reports/trial-balance', h((req) => L.trialBalance(db, req.query)));
// by=month returns one column per month
app.get('/api/reports/income-statement', h((req) => (req.query.by === 'month' ? L.incomeStatementByMonth : L.incomeStatement)(db, req.query)));
app.get('/api/reports/balance-sheet', h((req) => (req.query.by === 'month'
  ? L.balanceSheetByMonth(db, { from: req.query.from, to: req.query.as_of })
  : L.balanceSheet(db, req.query))));
app.get('/api/reports/contact/:id', h((req) => L.contactActivity(db, id(req), req.query)));

// CSV import: { csv, commit, default_type, changed_by, filename }. commit=false is a preview.
app.post('/api/import/:kind', h((req) => runImport(db, req.params.kind, req.body)));
app.get('/api/imports', h(() => importHistory(db)));
app.get('/api/import/template/:kind', (req, res) => {
  const t = TEMPLATES[req.params.kind];
  if (!t) return res.status(404).json({ error: 'Not found' });
  res.attachment(`${req.params.kind}-template.csv`).type('text/csv').send(t);
});

const port =Number(process.env.PORT) || 3000;
app.listen(port, (err) => {
  if (err) {
    console.error(err.code === 'EADDRINUSE'
      ? `Port ${port} is already in use. The ledger may already be running in another terminal; stop it with Ctrl+C there, then run npm start again.`
      : `Could not start: ${err.message}`);
    process.exit(1);
  }
  console.log(`General Ledger running at http://localhost:${port}`);
  autoPost();
});
