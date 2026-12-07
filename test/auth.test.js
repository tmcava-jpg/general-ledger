const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { openDb } = require('../db');
const A = require('../auth');

test('passwords are hashed, verified, and never stored as typed', () => {
  const db = openDb(':memory:');
  const owner = A.setupOwner(db, { name: 'Theresa', username: 'Theresa', password: 'correct horse' });
  assert.equal(owner.role, 'OWNER');
  assert.equal(owner.username, 'theresa');
  const row = db.prepare('SELECT password_hash FROM users').get();
  assert.ok(!row.password_hash.includes('correct horse'));
  assert.ok(A.verifyPassword('correct horse', row.password_hash));
  assert.ok(!A.verifyPassword('wrong', row.password_hash));
  assert.throws(() => A.setupOwner(db, { name: 'X', username: 'x2', password: '12345678' }), /already done/);
  assert.throws(() => A.createUser(db, { name: 'Short', username: 'short', password: '123' }), /at least 8/);
  assert.throws(() => A.createUser(db, { name: 'Dup', username: 'THERESA', password: '12345678' }), /already taken/);
});

test('sessions, deactivation, last-owner protection and lockout', () => {
  const db = openDb(':memory:');
  const owner = A.setupOwner(db, { name: 'Theresa', username: 'theresa', password: 'owner-pass-1' });
  const cpa = A.createUser(db, { name: 'Pat CPA', username: 'pat', password: 'viewer-pass', role: 'VIEWER' });
  const s = A.login(db, { username: 'PAT', password: 'viewer-pass' }, '1.1.1.1');
  assert.equal(A.userForToken(db, s.token).role, 'VIEWER');
  assert.ok(!db.prepare('SELECT token_hash FROM sessions').get().token_hash.includes(s.token), 'only a hash is stored');

  A.updateUser(db, cpa.id, { is_active: false }, owner);
  assert.equal(A.userForToken(db, s.token), null, 'deactivating signs them out');
  assert.throws(() => A.login(db, { username: 'pat', password: 'viewer-pass' }, '1.1.1.1'), /deactivated/);

  assert.throws(() => A.updateUser(db, owner.id, { role: 'VIEWER' }, owner), /only owner/);
  assert.throws(() => A.updateUser(db, owner.id, { is_active: false }, owner), /only owner|own account/);

  for (let i = 0; i < 8; i++) assert.throws(() => A.login(db, { username: 'theresa', password: 'nope' }, '2.2.2.2'), /Wrong username or password/);
  assert.throws(() => A.login(db, { username: 'theresa', password: 'owner-pass-1' }, '3.3.3.3'), /Too many failed/);
  // The username is locked for a while, even from another address.
});

test('changing your password signs out your other sessions', () => {
  const db = openDb(':memory:');
  A.setupOwner(db, { name: 'T', username: 'tom', password: 'first-pass' });
  const a = A.login(db, { username: 'tom', password: 'first-pass' }, 'a');
  const b = A.login(db, { username: 'tom', password: 'first-pass' }, 'b');
  const user = A.userForToken(db, a.token);
  assert.throws(() => A.changeOwnPassword(db, user, { current_password: 'bad', new_password: 'second-pass' }, a.token), /not correct/);
  A.changeOwnPassword(db, user, { current_password: 'first-pass', new_password: 'second-pass' }, a.token);
  assert.ok(A.userForToken(db, a.token), 'this browser stays signed in');
  assert.equal(A.userForToken(db, b.token), null, 'other browsers are signed out');
});

// End to end: the real server, a real owner and a real viewer.
test('server: sign-in required, viewers can read but not change, audit records the signed-in owner', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gl-auth-'));
  const port = 3900 + Math.floor(Math.random() * 90);
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: { ...process.env, PORT: String(port), DB_FILE: path.join(dir, 't.db') }, stdio: 'pipe' });
  try {
    await new Promise((resolve, reject) => {
      server.stdout.on('data', (d) => /running at/.test(d) && resolve());
      server.on('exit', () => reject(new Error('server exited')));
      setTimeout(() => reject(new Error('server did not start')), 5000);
    });
    const base = `http://localhost:${port}`;
    const call = async (method, url, body, cookie, headers = {}) => {
      const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
      return { status: r.status, body: await r.json(), cookie: (r.headers.get('set-cookie') || '').split(';')[0] };
    };

    assert.equal((await call('GET', '/api/accounts')).status, 401, 'nothing without signing in');
    const me0 = await call('GET', '/api/auth/me');
    assert.deepEqual([me0.body.setup_required, me0.body.can_setup], [true, true]);
    // Through a tunnel/proxy the owner account can't be claimed.
    assert.equal((await call('POST', '/api/auth/setup', { name: 'X', username: 'x', password: '12345678' }, null, { 'X-Forwarded-For': '9.9.9.9' })).status, 400);
    assert.equal((await call('POST', '/api/auth/setup', { name: 'Theresa', username: 'theresa', password: 'owner-pass' })).status, 200);

    const owner = (await call('POST', '/api/auth/login', { username: 'theresa', password: 'owner-pass' })).cookie;
    assert.match(owner, /^gl_session=/);
    assert.equal((await call('POST', '/api/accounts/starter', {}, owner)).status, 200);
    assert.equal((await call('POST', '/api/users', { name: 'Pat CPA', username: 'pat', password: 'viewer-pass', role: 'VIEWER' }, owner)).status, 200);

    const accts = (await call('GET', '/api/accounts', null, owner)).body;
    const idOf = (code) => accts.find((a) => a.code === code).id;
    const entry = { entry_date: '2026-03-01', reference: 'INV-1', description: 'Sale', changed_by: 'Someone Else',
      lines: [{ account_id: idOf('1000'), debit: '100' }, { account_id: idOf('4000'), credit: '100' }] };
    const posted = await call('POST', '/api/entries', entry, owner);
    assert.equal(posted.status, 200);
    const hist = (await call('GET', `/api/entries/${posted.body.id}`, null, owner)).body.history;
    assert.equal(hist[0].changed_by, 'Theresa', 'the audit log uses the signed-in name, not what the request claims');

    const viewer = (await call('POST', '/api/auth/login', { username: 'pat', password: 'viewer-pass' })).cookie;
    for (const url of ['/api/accounts', '/api/entries', '/api/dashboard', '/api/reports/trial-balance?as_of=2026-12-31', '/api/audit', '/api/recurring']) {
      assert.equal((await call('GET', url, null, viewer)).status, 200, `viewer can read ${url}`);
    }
    const blocked = [
      ['POST', '/api/entries', { ...entry, reference: 'INV-2' }], ['PUT', `/api/entries/${posted.body.id}`, { ...entry, reason: 'x' }],
      ['POST', `/api/entries/${posted.body.id}/void`, { reason: 'x' }], ['POST', '/api/accounts', { code: '9', name: 'X', type: 'ASSET' }],
      ['DELETE', `/api/accounts/${idOf('6900')}`], ['POST', '/api/contacts', { name: 'X', type: 'CUSTOMER' }],
      ['POST', '/api/import/accounts', { csv: 'code,name,type\n9,X,Asset\n' }], ['POST', '/api/recurring', {}],
    ];
    for (const [m, url, body] of blocked) {
      const r = await call(m, url, body, viewer);
      assert.equal(r.status, 403, `viewer blocked: ${m} ${url}`);
      assert.match(r.body.error, /View-only/);
    }
    assert.equal((await call('GET', '/api/users', null, viewer)).status, 403, 'viewers cannot see the user list');
    assert.equal((await call('POST', '/api/account/password', { current_password: 'viewer-pass', new_password: 'viewer-pass-2' }, viewer)).status, 200, 'viewers can change their own password');
    assert.equal((await call('GET', '/api/entries', null, viewer)).body.length, 1, 'nothing changed');

    assert.equal((await call('POST', '/api/auth/logout', {}, owner)).status, 200);
    assert.equal((await call('GET', '/api/accounts', null, owner)).status, 401, 'signed out means signed out');
  } finally {
    server.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
