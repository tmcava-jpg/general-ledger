// Single-page UI. Hash routes: #/entries, #/entries/new, #/entries/12, #/entries/12/edit,
// #/accounts, #/contacts, #/contacts/3, #/ledger/5, #/trial-balance, #/balance-sheet, #/pnl, #/audit
const $app = document.getElementById('app');

// ---------- helpers ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (cents, { blankZero = false } = {}) => {
  if (blankZero && !cents) return '';
  const s = (Math.abs(cents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return cents < 0 ? `(${s})` : s;
};
const centsToInput = (c) => (c ? (c / 100).toFixed(2) : '');
const today = () => new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD, local time
const yearStart = () => today().slice(0, 4) + '-01-01';
const when = (iso) => (iso ? new Date(iso).toLocaleString() : '');
const TYPE_LABEL = { ASSET: 'Asset', LIABILITY: 'Liability', EQUITY: 'Equity', REVENUE: 'Revenue', EXPENSE: 'Expense' };
const CONTACT_LABEL = { CUSTOMER: 'Customer', VENDOR: 'Vendor' }; // a card is one or the other

// Same rule as the server: positive number, up to 2 decimals. Returns null if invalid.
function parseCents(v) {
  const s = String(v ?? '').replace(/[$,\s]/g, '');
  if (s === '') return 0;
  if (!/^\d+(\.\d{0,2})?$/.test(s)) return null;
  const [w, f = ''] = s.split('.');
  return Number(w) * 100 + Number((f + '00').slice(0, 2));
}

async function api(method, url, body) {
  const res = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && data.signed_out && !url.startsWith('/api/auth/')) {
    me = null; document.body.classList.add('signed-out'); drawUserBox();
    loginScreen('You were signed out. Please sign in again.');
  }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}
const get = (url) => api('GET', url);

function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast.timer); toast.timer = setTimeout(() => (t.hidden = true), 2500);
}

function query() {
  const q = location.hash.split('?')[1] || '';
  return Object.fromEntries(new URLSearchParams(q));
}
function setQuery(base, params) {
  const clean = Object.fromEntries(Object.entries(params).filter(([, v]) => v));
  location.hash = base + (Object.keys(clean).length ? '?' + new URLSearchParams(clean) : '');
}
// Reads all named inputs inside a form element into an object.
const formData = (el) => Object.fromEntries([...el.querySelectorAll('[name]')].map((i) => [i.name, i.type === 'checkbox' ? i.checked : i.value]));

const accountOptions = (accounts, selected, { includeInactive = false } = {}) =>
  accounts.filter((a) => a.is_active || includeInactive || a.id === selected)
    .map((a) => `<option value="${a.id}" ${a.id === selected ? 'selected' : ''}>${'\u00a0\u00a0\u00a0'.repeat(a.depth || 0)}${esc(a.code)} · ${esc(a.name)}${a.is_active ? '' : ' (inactive)'}</option>`).join('');


// ---------- print & export ----------
// Exports are CSV with a UTF-8 marker so Excel opens them directly (accents, $ and commas intact).
function downloadCsv(filename, rows) {
  const csv = '﻿' + rows.map((r) => r.map((v) => csvCell(String(v ?? ''))).join(',')).join('\r\n') + '\r\n';
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  a.download = filename.replace(/[^\p{L}\p{N}._-]+/gu, '-');
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  toast(`Exported ${filename}`);
}

// Turns an on-screen table into rows. Money cells become plain numbers (negative instead of
// parentheses) so Excel can total them; data-indent keeps statement indentation; colspans stay aligned.
function tableToRows(table) {
  const out = [];
  for (const tr of table.rows) {
    if (tr.hidden) continue;
    const cells = [];
    for (const td of tr.cells) {
      // textContent ignores on-screen styling such as ALL-CAPS headings
      let v = td.textContent.replace(/\s+/g, ' ').trim();
      if (td.classList.contains('num') && v) {
        const n = v.replace(/,/g, '').replace(/^\((.*)\)$/, '-$1');
        if (/^-?\d+(\.\d+)?$/.test(n)) v = n;
      }
      if (td.dataset.indent) v = '    '.repeat(Number(td.dataset.indent)) + v;
      cells.push(v, ...Array(Math.max(0, (td.colSpan || 1) - 1)).fill(''));
    }
    if (cells.some((c) => c !== '')) out.push(cells);
  }
  return out;
}

// Report header lines (title, the page's subtitle lines, export time) followed by each table.
function exportTables(filename, sections) {
  const title = $app.querySelector('h1')?.innerText.replace(/\s+/g, ' ').trim() || 'Report';
  const subs = [...$app.querySelectorAll('.sub')].filter((s) => !s.closest('.no-export')).map((s) => s.innerText.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const rows = [[title], ...subs.map((s) => [s]), [`Exported ${new Date().toLocaleString()}`], []];
  for (const { heading, table } of sections) {
    if (!table) continue;
    if (heading) rows.push([heading]);
    rows.push(...tableToRows(table), []);
  }
  downloadCsv(filename, rows);
}

// Adds Print / Export buttons at the top right of the page.
// exportFn: custom export; otherwise every table marked .export on the page is exported.
function pageTools({ filename, exportFn, print = true, exportLabel = 'Export to Excel (CSV)' } = {}) {
  const h1 = $app.querySelector('h1');
  if (!h1) return;
  const box = document.createElement('div');
  box.className = 'page-tools';
  box.innerHTML = `${print ? '<button data-tool="print" title="Print, or choose Save as PDF in the print dialog">Print / PDF</button>' : ''}
    <button data-tool="export">${exportLabel}</button>`;
  h1.before(box);
  box.querySelector('[data-tool=print]')?.addEventListener('click', () => window.print());
  box.querySelector('[data-tool=export]').addEventListener('click', async () => {
    try {
      if (exportFn) await exportFn();
      else {
        const tables = [...$app.querySelectorAll('table.export')].map((t) => ({ heading: t.dataset.heading, table: t }));
        exportTables(filename, tables);
      }
    } catch (err) { alert(err.message); }
  });
}

// Stamp printouts with the print time.
window.addEventListener('beforeprint', () => {
  document.getElementById('printStamp').textContent = `Printed ${new Date().toLocaleString()}`;
});

// ---------- router ----------
const routes = [
  [/^#\/recurring$/, recurringPage],
  [/^#\/recurring\/new$/, () => entryForm(null, { recurring: true })],
  [/^#\/recurring\/(\d+)$/, (m) => entryForm(Number(m[1]), { recurring: true })],
  [/^#\/entries\/new$/, () => entryForm(null)],
  [/^#\/entries\/(\d+)\/edit$/, (m) => entryForm(Number(m[1]))],
  [/^#\/entries\/(\d+)$/, (m) => entryView(Number(m[1]))],
  [/^#\/dashboard$/, dashboardPage],
  [/^#\/users$/, usersPage],
  [/^#\/account$/, accountPage],
  [/^#\/entries$/, entriesList],
  [/^#\/accounts$/, accountsPage],
  [/^#\/contacts\/(\d+)$/, (m) => contactPage(Number(m[1]))],
  [/^#\/contacts$/, contactsPage],
  [/^#\/ledger(?:\/(\d+|all))?$/, (m) => ledgerPage(m[1] && m[1] !== 'all' ? Number(m[1]) : 'all')],
  [/^#\/trial-balance$/, trialBalancePage],
  [/^#\/balance-sheet$/, balanceSheetPage],
  [/^#\/pnl$/, pnlPage],
  [/^#\/audit$/, auditPage],
  [/^#\/import$/, importPage],
];

async function render() {
  if (!me) return boot();
  const path = (location.hash || '#/dashboard').split('?')[0];
  document.querySelectorAll('.sidebar a').forEach((a) => {
    const href = a.getAttribute('href');
    a.classList.toggle('active', path === href || (href !== '#/entries' && path.startsWith(href + '/') && href !== '#/entries/new'));
  });
  for (const [re, fn] of routes) {
    const m = path.match(re);
    if (m) {
      if (isViewer() && OWNER_ONLY.some((r) => r.test(path))) return viewOnlyNotice();
      try { await fn(m); lockForViewer(); } catch (e) { if (me) $app.innerHTML = `<div class="error">${esc(e.message)}</div>`; }
      return;
    }
  }
  location.hash = '#/dashboard';
}
window.addEventListener('hashchange', render);
// Initial render runs at the end of this file, once every page function and constant is defined.

// ---------- journal entries ----------
async function entriesList() {
  const q = query();
  const [entries, contacts] = await Promise.all([
    get('/api/entries?' + new URLSearchParams(Object.fromEntries(Object.entries(q).filter(([, v]) => v)))),
    get('/api/contacts'),
  ]);
  const dupes = entries.filter((e) => e.duplicate_ref_count > 0);
  const recName = q.recurring ? (await get(`/api/recurring/${q.recurring}`).catch(() => null))?.name : null;
  $app.innerHTML = `
    <h1>Journal Entries</h1>
    ${dupes.length ? `<div class="status warn no-print">⚠ ${dupes.length} entries share a reference number with another entry
      (${[...new Set(dupes.map((e) => e.reference))].slice(0, 5).map(esc).join(', ')}). They were entered before duplicates were blocked.
      Open one and edit its reference to fix it.</div>` : ''}
    ${q.recurring ? `<div class="status no-print">Showing entries posted by the recurring entry <b>${esc(recName || '#' + q.recurring)}</b>. <a href="#/entries">Show all entries</a></div>` : ''}
    <div class="sub no-print">Click an entry to see its lines and change history.</div>
    <div class="sub print-only">${[q.from && `From ${esc(q.from)}`, q.to && `To ${esc(q.to)}`, q.contact_id && esc(contacts.find((c) => String(c.id) === q.contact_id)?.name || ''), q.status && (q.status === 'void' ? 'Void only' : 'Posted only')].filter(Boolean).join(' · ') || 'All entries'} · ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}</div>
    <div class="filters" id="f">
      <div><label>From</label><input type="date" name="from" value="${esc(q.from)}"></div>
      <div><label>To</label><input type="date" name="to" value="${esc(q.to)}"></div>
      <div><label>Customer / Vendor</label><select name="contact_id"><option value="">All</option>
        ${contacts.map((c) => `<option value="${c.id}" ${String(c.id) === q.contact_id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></div>
      <div><label>Status</label><select name="status"><option value="">All</option>
        <option value="posted" ${q.status === 'posted' ? 'selected' : ''}>Posted</option>
        <option value="void" ${q.status === 'void' ? 'selected' : ''}>Void</option></select></div>
      <button id="apply">Filter</button>
      <div class="spacer"></div>
      <a class="btn" href="#/import?kind=transactions">Import entries</a>
      <a class="btn btn-primary" href="#/entries/new">+ New Entry</a>
    </div>
    <table id="entriesTable">
      <thead><tr><th>#</th><th>Date</th><th>Ref</th><th>Description</th><th>Customer / Vendor</th><th class="num">Amount</th><th>Status</th></tr></thead>
      <tbody>${entries.map((e) => `
        <tr class="clickable ${e.status === 'void' ? 'void' : ''}" data-href="#/entries/${e.id}">
          <td data-sort="${e.id}">${e.id}</td><td>${e.entry_date}</td><td class="nowrap">${esc(e.reference)}${e.duplicate_ref_count ? ' <span class="badge dup" title="Another posted entry has the same reference">Duplicate ref</span>' : ''}</td><td>${esc(e.description)}</td>
          <td>${esc(e.contact_name)}</td><td class="num" data-sort="${e.total_cents}">${money(e.total_cents)}</td>
          <td data-sort="${e.status}${e.edit_count ? ' edited' : ''}">${e.status === 'void' ? '<span class="badge void">Void</span>' : '<span class="badge ok">Posted</span>'}
              ${e.recurring_id ? '<span class="badge rec" title="Posted from a recurring entry">↻ Recurring</span>' : ''}
              ${e.edit_count ? `<span class="badge edited" title="Last edited ${esc(when(e.updated_at))}">Edited ×${e.edit_count}</span>` : ''}</td>
        </tr>`).join('') || '<tr><td colspan="7" class="muted">No journal entries yet. <a href="#/entries/new">Record your first entry</a> or <a href="#/import?kind=transactions">import entries</a>.</td></tr>'}
      </tbody>
    </table>`;
  document.getElementById('apply').onclick = () => setQuery('#/entries', formData(document.getElementById('f')));
  makeSortable(document.getElementById('entriesTable'), 'sort:entries');
  pageTools({
    exportLabel: 'Export lines to Excel (CSV)',
    exportFn: async () => {
      const lines = await get('/api/entries/export?' + new URLSearchParams(Object.fromEntries(Object.entries(q).filter(([, v]) => v))));
      if (!lines.length) { toast('No entries to export'); return; }
      downloadCsv(`journal-entries-${today()}.csv`, [
        ['entry', 'date', 'reference', 'description', 'contact', 'contact_type', 'account', 'account_name', 'memo', 'debit', 'credit', 'status'],
        ...lines.map((l) => [l.entry, l.date, l.reference, l.description, l.contact, l.contact_type, l.account, l.account_name, l.memo,
          l.debit_cents ? (l.debit_cents / 100).toFixed(2) : '', l.credit_cents ? (l.credit_cents / 100).toFixed(2) : '', l.status]),
      ]);
    },
  });
  bindRowLinks();
}

// Click a column header to sort; click again to reverse. Rows marked data-fixed (opening/closing
// lines) stay in place. Cells can carry data-sort with an exact value (cents, ids) to sort by.
// The chosen sort is remembered for the browser session under storeKey.
function makeSortable(table, storeKey, { defaultSort, onChange } = {}) {
  const ths = [...table.tHead.rows[0].cells];
  const body = table.tBodies[0];
  const isData = (tr) => !tr.dataset.fixed && !(tr.cells.length === 1 && tr.cells[0].colSpan > 1);
  const original = [...body.rows].filter(isData);
  const valueOf = (td) => {
    if (!td) return '';
    if (td.dataset.sort !== undefined) return td.dataset.sort === '' ? '' : (isNaN(td.dataset.sort) ? td.dataset.sort.toLowerCase() : Number(td.dataset.sort));
    const t = td.innerText.trim();
    const n = t.replace(/[#,$\s]/g, '').replace(/^\((.*)\)$/, '-$1');
    return t === '' ? '' : (/^-?\d+(\.\d+)?$/.test(n) ? Number(n) : t.toLowerCase());
  };
  const apply = (state) => {
    ths.forEach((th, i) => {
      th.classList.toggle('sorted', !!state && state.col === i);
      th.dataset.dir = state && state.col === i ? state.dir : '';
    });
    const rows = state ? [...original].sort((a, b) => {
      const x = valueOf(a.cells[state.col]), y = valueOf(b.cells[state.col]);
      if (x === '' && y === '') return 0;
      if (x === '') return 1; // blanks always last
      if (y === '') return -1;
      const c = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true });
      return state.dir === 'asc' ? c : -c;
    }) : original;
    const anchor = [...body.rows].find((tr) => tr.dataset.fixed === 'bottom') || null;
    rows.forEach((tr) => body.insertBefore(tr, anchor));
    onChange?.(state);
  };
  let state = JSON.parse(sessionStorage.getItem(storeKey) || 'null') || defaultSort || null;
  ths.forEach((th, i) => {
    if (th.dataset.nosort !== undefined) return;
    th.classList.add('sortable');
    th.title = 'Click to sort';
    th.onclick = () => {
      state = state && state.col === i ? { col: i, dir: state.dir === 'asc' ? 'desc' : 'asc' } : { col: i, dir: 'asc' };
      sessionStorage.setItem(storeKey, JSON.stringify(state));
      apply(state);
    };
  });
  apply(state);
  return { reset: () => { state = defaultSort || null; sessionStorage.removeItem(storeKey); apply(state); } };
}

function bindRowLinks() {
  $app.querySelectorAll('tr[data-href]').forEach((tr) => (tr.onclick = (ev) => {
    if (ev.target.closest('a,button')) return;
    location.hash = tr.dataset.href;
  }));
}

// ---------- recurring helpers (same date rules as recurring.js on the server) ----------
const FREQ_LABEL = { WEEKLY: 'Weekly', MONTHLY: 'Monthly', QUARTERLY: 'Quarterly', YEARLY: 'Yearly' };
function addPeriod(date, frequency, anchorDay) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return '';
  const [y, m, d] = date.split('-').map(Number);
  if (frequency === 'WEEKLY') return new Date(Date.UTC(y, m - 1, d + 7)).toISOString().slice(0, 10);
  const idx = y * 12 + (m - 1) + { MONTHLY: 1, QUARTERLY: 3, YEARLY: 12 }[frequency];
  const ny = Math.floor(idx / 12), nm = idx % 12, dim = new Date(Date.UTC(ny, nm + 1, 0)).getUTCDate();
  return `${ny}-${String(nm + 1).padStart(2, '0')}-${String(Math.min(anchorDay || d, dim)).padStart(2, '0')}`;
}
const referenceFor = (prefix, frequency, date) => `${prefix}-${frequency === 'WEEKLY' ? date : frequency === 'YEARLY' ? date.slice(0, 4) : date.slice(0, 7)}`;
const defaultPrefix = (ref) => String(ref || '').trim().replace(/[-_\s#/]*\d+[-_\s#/\d]*$/, '').slice(0, 30) || 'REC';
const refKey = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
const freqOptions = (sel) => Object.entries(FREQ_LABEL).map(([k, v]) => `<option value="${k}" ${k === sel ? 'selected' : ''}>${v}</option>`).join('');

// Journal entry form. With { recurring: true } the same form edits a recurring-entry template
// (id = the schedule's id), which has a name, frequency and next date instead of a date and reference.
async function entryForm(id, { recurring = false } = {}) {
  const [accounts, contacts, existing] = await Promise.all([
    get('/api/accounts'), get('/api/contacts'), id ? get(recurring ? `/api/recurring/${id}` : `/api/entries/${id}`) : null,
  ]);
  if (!recurring && existing?.status === 'void') { location.hash = `#/entries/${id}`; return; }
  const title = recurring ? (id ? `Edit Recurring Entry: ${existing.name}` : 'New Recurring Entry') : (id ? `Edit Journal Entry #${id}` : 'New Journal Entry');
  if (accounts.length === 0) {
    $app.innerHTML = `<h1>${title}</h1>
      <div class="panel">You need a chart of accounts before recording entries.
        <a href="#/accounts">Set up your chart of accounts</a> using the starter chart, a CSV import, or your own accounts.</div>`;
    return;
  }

  let lines = existing
    ? existing.lines.map((l) => ({ account_id: l.account_id, memo: l.memo || '', debit: centsToInput(l.debit_cents), credit: centsToInput(l.credit_cents) }))
    : [{}, {}].map(() => ({ account_id: '', memo: '', debit: '', credit: '' }));
  const e = existing || { entry_date: today(), reference: '', description: '', contact_id: '', name: '', frequency: 'MONTHLY', next_date: today(), end_date: '', reference_prefix: '' };
  const contactSelect = `<div><label>Customer / Vendor</label><select name="contact_id"><option value="">— none —</option>
    ${[['CUSTOMER', 'Customers'], ['VENDOR', 'Vendors']].map(([t, label]) => {
      const list = contacts.filter((c) => c.type === t && (c.is_active || c.id === e.contact_id));
      return list.length ? `<optgroup label="${label}">${list.map((c) => `<option value="${c.id}" ${c.id === e.contact_id ? 'selected' : ''}>${esc(c.name)} (${CONTACT_LABEL[c.type]})</option>`).join('')}</optgroup>` : '';
    }).join('')}
  </select></div>`;

  const header = recurring ? `
      <div class="grid">
        <div><label>Name *</label><input name="name" value="${esc(e.name)}" placeholder="e.g. Shop rent"></div>
        <div><label>How often *</label><select name="frequency">${freqOptions(e.frequency)}</select></div>
        <div><label>Next date *</label><input type="date" name="next_date" value="${esc(e.next_date || '')}"></div>
        <div><label>End date (optional)</label><input type="date" name="end_date" value="${esc(e.end_date || '')}"></div>
        <div><label>Reference prefix *</label><input name="reference_prefix" value="${esc(e.reference_prefix)}" placeholder="e.g. RENT"></div>
        ${contactSelect}
      </div>
      <label>Description *</label><input name="description" value="${esc(e.description)}" placeholder="Shown on every posted entry">
      <div class="muted small" id="recNote" style="margin-top:8px"></div>` : `
      <div class="grid">
        <div><label>Date *</label><input type="date" name="entry_date" value="${esc(e.entry_date)}"></div>
        <div><label>Reference *</label><input name="reference" id="reference" placeholder="Invoice #, check #…" value="${esc(e.reference)}" required autocomplete="off">
          <div id="refFlag"></div></div>
        ${contactSelect}
      </div>
      <label>Description *</label><input name="description" value="${esc(e.description)}" placeholder="What is this entry for?">`;

  $app.innerHTML = `
    <h1>${esc(title)}</h1>
    <div class="sub">${recurring ? 'A template that posts the same entry automatically on a schedule.'
      : id ? 'Changes are re-checked for balance and recorded in the audit log.' : 'Debits must equal credits. Use at least two lines. Each entry needs its own reference number.'}</div>
    <div class="panel" id="hdr">${header}</div>
    <table>
      <thead><tr><th style="width:34%">Account</th><th>Memo</th><th class="num" style="width:140px">Debit</th><th class="num" style="width:140px">Credit</th><th style="width:40px"></th></tr></thead>
      <tbody id="lines"></tbody>
      <tfoot>
        <tr class="total"><td><button id="add" type="button">+ Add line</button></td><td class="num">Totals</td>
          <td class="num" id="td"></td><td class="num" id="tc"></td><td></td></tr>
      </tfoot>
    </table>
    <div id="bal" class="status"></div>
    ${!recurring && !id ? `
    <div class="panel" id="repeat">
      <label class="check"><input type="checkbox" id="repeatOn"> <b>Repeat this entry</b> &nbsp;<span class="muted">(rent, loan payments, subscriptions…)</span></label>
      <div id="repeatFields" hidden>
        <div class="grid">
          <div><label>How often</label><select name="frequency">${freqOptions('MONTHLY')}</select></div>
          <div><label>Next date</label><input type="date" name="next_date"></div>
          <div><label>End date (optional)</label><input type="date" name="end_date"></div>
          <div><label>Reference prefix</label><input name="reference_prefix" placeholder="e.g. RENT"></div>
        </div>
        <div class="muted small" id="repeatNote"></div>
      </div>
    </div>` : ''}
    ${recurring ? '' : `
    <div class="panel" id="meta">
      <div class="grid">
        <div><label>Recorded in the audit log as</label><div class="readonly-field">${esc(me.name)}</div></div>
        ${id ? '<div style="grid-column: span 2"><label>Reason for edit *</label><input name="reason" placeholder="e.g. Corrected amount per vendor invoice"></div>' : ''}
      </div>
    </div>`}
    <div id="err"></div>
    <div class="actions">
      <button class="primary" id="save">${recurring ? (id ? 'Save Recurring Entry' : 'Create Recurring Entry') : id ? 'Save Changes' : 'Post Entry'}</button>
      <a class="btn" href="${recurring ? '#/recurring' : id ? `#/entries/${id}` : '#/entries'}">Cancel</a>
    </div>`;

  let refBlocked = false, balanced = false;
  const setSave = () => { document.getElementById('save').disabled = !balanced || refBlocked; };

  const $lines = document.getElementById('lines');
  const drawLines = () => {
    $lines.innerHTML = lines.map((l, i) => `
      <tr data-i="${i}">
        <td><select data-f="account_id"><option value="">Choose account…</option>${accountOptions(accounts, Number(l.account_id) || null)}</select></td>
        <td><input data-f="memo" value="${esc(l.memo)}"></td>
        <td><input class="num" data-f="debit" inputmode="decimal" value="${esc(l.debit)}"></td>
        <td><input class="num" data-f="credit" inputmode="decimal" value="${esc(l.credit)}"></td>
        <td><button class="link" data-remove="${i}" title="Remove line" ${lines.length <= 2 ? 'disabled' : ''}>✕</button></td>
      </tr>`).join('');
    updateTotals();
  };
  const updateTotals = () => {
    let d = 0, c = 0, bad = false;
    for (const l of lines) {
      const ld = parseCents(l.debit), lc = parseCents(l.credit);
      if (ld === null || lc === null || (ld > 0 && lc > 0)) bad = true;
      d += ld || 0; c += lc || 0;
    }
    document.getElementById('td').textContent = money(d);
    document.getElementById('tc').textContent = money(c);
    const filled = lines.filter((l) => l.account_id && (parseCents(l.debit) || parseCents(l.credit))).length;
    const bal = document.getElementById('bal');
    let ok = false;
    if (bad) bal.textContent = 'Each line needs a valid amount in either Debit or Credit (not both).';
    else if (d !== c) bal.textContent = `Out of balance by ${money(Math.abs(d - c))}`;
    else if (d === 0) bal.textContent = 'Enter amounts to begin.';
    else if (filled < 2) bal.textContent = 'Choose an account for at least two lines.';
    else { bal.textContent = `Balanced ✓  (${money(d)})`; ok = true; }
    bal.className = 'status ' + (ok ? 'ok' : 'bad');
    balanced = ok;
    setSave();
  };

  const onLineEdit = (ev) => {
    const tr = ev.target.closest('tr'); const f = ev.target.dataset.f;
    if (!tr || !f) return;
    const l = lines[tr.dataset.i];
    l[f] = ev.target.value;
    // Typing a debit clears the credit on the same line, and vice versa.
    if (f === 'debit' && ev.target.value) { l.credit = ''; tr.querySelector('[data-f=credit]').value = ''; }
    if (f === 'credit' && ev.target.value) { l.debit = ''; tr.querySelector('[data-f=debit]').value = ''; }
    updateTotals();
  };
  $lines.addEventListener('input', onLineEdit);
  $lines.addEventListener('change', onLineEdit);
  $lines.addEventListener('click', (ev) => {
    const r = ev.target.dataset.remove;
    if (r !== undefined) { lines.splice(Number(r), 1); drawLines(); }
  });
  document.getElementById('add').onclick = () => {
    // Pre-fill the new line with whatever amount would balance the entry.
    const d = lines.reduce((s, l) => s + (parseCents(l.debit) || 0), 0), c = lines.reduce((s, l) => s + (parseCents(l.credit) || 0), 0);
    lines.push({ account_id: '', memo: '', debit: c > d ? centsToInput(c - d) : '', credit: d > c ? centsToInput(d - c) : '' });
    drawLines();
  };
  drawLines();

  const $hdr = document.getElementById('hdr');

  // Duplicate reference check, as you type. A number already on another posted entry can't be posted;
  // the flag offers the next free number. (Keeping an older entry's own number on edit is allowed.)
  if (!recurring) {
    const $ref = document.getElementById('reference'), $flag = document.getElementById('refFlag');
    let timer, seq = 0;
    const check = async () => {
      const value = $ref.value.trim(), mine = ++seq;
      if (!value) { refBlocked = false; $flag.innerHTML = ''; setSave(); return; }
      const unchanged = id && refKey(value) === refKey(existing.reference);
      try {
        const r = await get(`/api/entries/check-reference?reference=${encodeURIComponent(value)}${id ? `&exclude=${id}` : ''}`);
        if (mine !== seq) return; // a newer keystroke is already being checked
        refBlocked = r.in_use && !unchanged;
        $ref.classList.toggle('invalid', refBlocked);
        $flag.innerHTML = !r.in_use ? '' : `<div class="ref-flag ${refBlocked ? '' : 'soft'}">
          ⚠ ${refBlocked ? 'Already used by' : 'Also used by'} <a href="#/entries/${r.entry.id}" target="_blank">entry #${r.entry.id}</a>
          (${esc(r.entry.entry_date)} · ${esc(r.entry.description)}).
          ${refBlocked ? `Use a different number.${r.suggestion ? ` <button type="button" class="link" id="useRef">Use ${esc(r.suggestion)}</button>` : ''}`
            : 'This was entered before duplicates were blocked; consider changing one of them.'}</div>`;
        document.getElementById('useRef')?.addEventListener('click', () => { $ref.value = r.suggestion; check(); syncRepeat(); });
        setSave();
      } catch { /* the server re-checks on save anyway */ }
    };
    $ref.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(check, 250); });
    if (e.reference) check();
  }

  // "Repeat this entry": fills in sensible defaults from the entry and previews the numbering.
  const $repeat = document.getElementById('repeat');
  const touched = new Set();
  const syncRepeat = () => {
    if (!$repeat || !document.getElementById('repeatOn').checked) return;
    const f = formData($repeat), h = formData($hdr);
    const nd = $repeat.querySelector('[name=next_date]'), pf = $repeat.querySelector('[name=reference_prefix]');
    if (!touched.has('next_date')) nd.value = addPeriod(h.entry_date, f.frequency);
    if (!touched.has('reference_prefix')) pf.value = defaultPrefix(h.reference);
    const n1 = nd.value, n2 = addPeriod(n1, f.frequency, Number((h.entry_date || n1).slice(8, 10)));
    document.getElementById('repeatNote').innerHTML = n1 && pf.value.trim()
      ? `This entry posts now. Then ${FREQ_LABEL[f.frequency].toLowerCase()} copies are due from <b>${n1}</b>${f.end_date ? ` until ${esc(f.end_date)}` : ''}, numbered
         <b>${esc(referenceFor(pf.value.trim(), f.frequency, n1))}</b>, <b>${esc(referenceFor(pf.value.trim(), f.frequency, n2))}</b>…
         Each one posts automatically on its date${n1 <= today() ? ' (dates up to today post right away)' : ''}.` : '';
  };
  if ($repeat) {
    document.getElementById('repeatOn').onchange = (ev) => { document.getElementById('repeatFields').hidden = !ev.target.checked; syncRepeat(); };
    $repeat.addEventListener('input', (ev) => { if (ev.target.name === 'next_date' || ev.target.name === 'reference_prefix') touched.add(ev.target.name); syncRepeat(); });
    $repeat.addEventListener('change', syncRepeat);
    $hdr.addEventListener('input', syncRepeat);
  }

  // Recurring template: preview the numbering.
  const syncRecNote = () => {
    const h = formData($hdr), n1 = h.next_date, p = h.reference_prefix.trim();
    if (!n1 || !p) { document.getElementById('recNote').textContent = ''; return; }
    const n2 = addPeriod(n1, h.frequency, existing && existing.next_date === n1 ? existing.anchor_day : Number(n1.slice(8, 10)));
    document.getElementById('recNote').innerHTML = `Posts automatically: <b>${n1}</b> as ${esc(referenceFor(p, h.frequency, n1))}, then <b>${n2}</b> as ${esc(referenceFor(p, h.frequency, n2))}…${h.end_date ? ` Last one on or before ${esc(h.end_date)}.` : ' No end date.'}${n1 <= today() ? ' <b>Dates up to today post as soon as you save.</b>' : ''}`;
  };
  if (recurring) { $hdr.addEventListener('input', syncRecNote); $hdr.addEventListener('change', syncRecNote); syncRecNote(); }

  document.getElementById('save').onclick = async () => {
    const meta = recurring ? {} : formData(document.getElementById('meta'));
    const body = { ...formData($hdr), ...meta, lines };
    if ($repeat && document.getElementById('repeatOn').checked) body.repeat = formData($repeat);
    try {
      if (recurring) {
        const saved = await api(id ? 'PUT' : 'POST', id ? `/api/recurring/${id}` : '/api/recurring', body);
        toast((id ? `Saved "${saved.name}"` : `Created "${saved.name}"`) + postedNote(saved));
        location.hash = '#/recurring';
        return;
      }
      const saved = await api(id ? 'PUT' : 'POST', id ? `/api/entries/${id}` : '/api/entries', body);
      toast(id ? `Entry #${saved.id} updated` : saved.recurring ? `Entry #${saved.id} posted and set to repeat${postedNote(saved)}` : `Entry #${saved.id} posted`);
      location.hash = `#/entries/${saved.id}`;
    } catch (err) {
      document.getElementById('err').innerHTML = `<div class="error">${esc(err.message)}</div>`;
    }
  };
}

async function entryView(id) {
  const e = await get(`/api/entries/${id}`);
  if (!e) throw new Error('Entry not found');
  const edits = e.history.filter((h) => h.action === 'UPDATE').length;
  $app.innerHTML = `
    <h1>Journal Entry #${e.id}
      ${e.status === 'void' ? '<span class="badge void">Void</span>' : '<span class="badge ok">Posted</span>'}
      ${edits ? `<span class="badge edited">Edited ×${edits}</span>` : ''}</h1>
    <div class="sub">Created ${esc(when(e.created_at))}${e.updated_at ? ` · Last changed ${esc(when(e.updated_at))}` : ''}</div>
    <div class="panel">
      <div class="grid">
        <div><label>Date</label>${e.entry_date}</div>
        <div><label>Reference</label>${esc(e.reference) || '<span class="muted">—</span>'}</div>
        <div><label>Customer / Vendor</label>${e.contact_id ? `<a href="#/contacts/${e.contact_id}">${esc(e.contact_name)}</a>` : '<span class="muted">—</span>'}</div>
      </div>
      <label>Description</label>${esc(e.description)}
      ${e.recurring ? `<div class="recurring-note">↻ Part of the recurring entry <a href="#/recurring/${e.recurring.id}">${esc(e.recurring.name)}</a>
        (${esc(e.recurring.frequency_label.toLowerCase())}${e.recurring.next_date ? `, next due ${e.recurring.next_date}` : ', ended'})</div>` : ''}
    </div>
    <table class="export">
      <thead><tr><th>Account</th><th>Memo</th><th class="num">Debit</th><th class="num">Credit</th></tr></thead>
      <tbody>${e.lines.map((l) => `
        <tr><td><a href="#/ledger/${l.account_id}">${esc(l.account_code)} · ${esc(l.account_name)}</a></td><td>${esc(l.memo)}</td>
        <td class="num">${money(l.debit_cents, { blankZero: true })}</td><td class="num">${money(l.credit_cents, { blankZero: true })}</td></tr>`).join('')}
        <tr class="total"><td></td><td class="num">Totals</td><td class="num">${money(e.total_cents)}</td><td class="num">${money(e.total_cents)}</td></tr>
      </tbody>
    </table>
    ${e.status === 'posted' ? `
    <div class="actions">
      <a class="btn" href="#/entries/${e.id}/edit">Edit Entry</a>
      ${e.recurring ? '' : '<button id="makeRec">↻ Make recurring</button>'}
      <div class="spacer"></div>
      <button class="danger" id="void">Void Entry</button>
    </div>` : ''}
    <div class="panel" id="makeRecurring" hidden></div>
    <h2>Change History</h2>
    <div>${e.history.map(historyItem).join('')}</div>`;
  document.getElementById('makeRec')?.addEventListener('click', () => makeRecurringDialog(e));
  pageTools({
    exportFn: () => {
      const rows = [[`Journal Entry #${e.id}`], ['Date', e.entry_date], ['Reference', e.reference || ''], ['Customer / Vendor', e.contact_name || ''],
        ['Description', e.description], ['Status', e.status], [], ['Account', 'Memo', 'Debit', 'Credit'],
        ...e.lines.map((l) => [`${l.account_code} ${l.account_name}`, l.memo || '', l.debit_cents ? (l.debit_cents / 100).toFixed(2) : '', l.credit_cents ? (l.credit_cents / 100).toFixed(2) : '']),
        ['', 'Totals', (e.total_cents / 100).toFixed(2), (e.total_cents / 100).toFixed(2)]];
      downloadCsv(`journal-entry-${e.id}.csv`, rows);
    },
  });

  const v = document.getElementById('void');
  if (v) v.onclick = async () => {
    const reason = prompt('Reason for voiding this entry? (A voided entry stays on file but is excluded from all reports.)');
    if (!reason) return;
    try {
      await api('POST', `/api/entries/${id}/void`, { reason });
      toast('Entry voided'); render();
    } catch (err) { alert(err.message); }
  };
}

function historyItem(h) {
  const label = { CREATE: 'Created', UPDATE: 'Edited', VOID: 'Voided' }[h.action];
  return `<div class="history-item ${h.action}">
    <strong>${label}</strong> · ${esc(when(h.changed_at))}${h.changed_by ? ` · by ${esc(h.changed_by)}` : ''}
    ${h.reason ? `<div>Reason: ${esc(h.reason)}</div>` : ''}
    ${h.action === 'UPDATE' ? diffView(h.before, h.after) : ''}
  </div>`;
}

function snapshotTable(s, other) {
  const field = (k, label, v) => `<tr class="${other && String(other[k] ?? '') !== String(s[k] ?? '') ? 'changed' : ''}"><td>${label}</td><td colspan="3">${esc(v ?? '—')}</td></tr>`;
  const lineKey = (l) => `${l.account}|${l.debit_cents}|${l.credit_cents}|${l.memo ?? ''}`;
  const otherKeys = new Set((other?.lines || []).map(lineKey));
  return `<table>
    ${field('entry_date', 'Date', s.entry_date)}${field('reference', 'Ref', s.reference)}
    ${field('contact', 'Contact', s.contact)}${field('description', 'Description', s.description)}
    ${s.lines.map((l) => `<tr class="${otherKeys.has(lineKey(l)) ? '' : 'changed'}"><td>${esc(l.account)}</td><td>${esc(l.memo)}</td>
      <td class="num">${money(l.debit_cents, { blankZero: true })}</td><td class="num">${money(l.credit_cents, { blankZero: true })}</td></tr>`).join('')}
  </table>`;
}
const diffView = (before, after) => `<div class="diff">
  <div><label>Before</label>${snapshotTable(before, after)}</div>
  <div><label>After</label>${snapshotTable(after, before)}</div></div>`;

// ---------- chart of accounts ----------
// Possible parents for an account: same type, not itself, and not one of its own sub-accounts.
function parentChoices(accounts, acct) {
  const below = new Set([acct.id]);
  for (const a of accounts) if (below.has(a.parent_id)) below.add(a.id); // tree order: parents come first
  return accounts.filter((p) => p.type === acct.type && !below.has(p.id));
}

async function accountsPage() {
  const accounts = await get('/api/accounts');
  const groups = Object.keys(TYPE_LABEL);
  const empty = accounts.length === 0;
  const addForm = `
    <div class="panel" id="new">
      <h2 style="margin-top:0">Add an account</h2>
      <div class="filters" style="margin:0">
        <div style="min-width:100px"><label>Code</label><input name="code" placeholder="e.g. 6950"></div>
        <div style="flex:1"><label>Name</label><input name="name"></div>
        <div><label>Type</label><select name="type" id="newType">${groups.map((t) => `<option value="${t}">${TYPE_LABEL[t]}</option>`).join('')}</select></div>
        <div style="min-width:220px"><label>Sub-account of (optional)</label><select name="parent_id" id="newParent"><option value="">— none (top level) —</option>
          ${accounts.map((a) => `<option value="${a.id}" data-type="${a.type}">${'\u00a0\u00a0\u00a0'.repeat(a.depth)}${esc(a.code)} · ${esc(a.name)}</option>`).join('')}</select></div>
        <button class="primary" id="create">Add Account</button>
      </div>
      <div id="err"></div>
    </div>`;

  if (empty) {
    $app.innerHTML = `
      <h1>Set Up Your Chart of Accounts</h1>
      <div class="sub">Your chart of accounts is empty. Choose how you'd like to start. You can change, add or remove accounts at any time.</div>
      <div class="choices">
        <div class="panel choice">
          <h2>Use the starter chart</h2>
          <p>A ready-made list of common small-business accounts: cash, receivables, payables, equity, revenue and typical expenses. Rename, add or delete any of them later.</p>
          <div class="actions"><button class="primary" id="starter">Use starter chart</button><button id="peek">Preview accounts</button></div>
        </div>
        <div class="panel choice">
          <h2>Import your own</h2>
          <p>Already have a chart of accounts, for example exported from other software or kept in a spreadsheet? Paste it into an Excel-style grid or upload a CSV file with code, name and type columns.</p>
          <div class="actions"><a class="btn" href="#/import?kind=accounts">Import accounts</a></div>
        </div>
        <div class="panel choice">
          <h2>Build it yourself</h2>
          <p>Add accounts one at a time using the form below.</p>
          <div class="actions"><button id="build">Start adding accounts</button></div>
        </div>
      </div>
      <div id="peekList"></div>
      ${addForm}`;
    document.getElementById('build').onclick = () => document.querySelector('#new [name=code]').focus();
    document.getElementById('peek').onclick = async () => {
      const list = await get('/api/accounts/starter');
      document.getElementById('peekList').innerHTML = `<h2>Starter chart (${list.length} accounts)</h2>
        <table style="margin-bottom:18px"><thead><tr><th>Code</th><th>Name</th><th>Type</th></tr></thead>
        <tbody>${list.map((a) => `<tr><td>${esc(a.code)}</td><td>${esc(a.name)}</td><td>${TYPE_LABEL[a.type]}</td></tr>`).join('')}</tbody></table>`;
    };
  } else {
    $app.innerHTML = `
      <h1>Chart of Accounts</h1>
      <div class="sub">Assets and expenses carry debit balances; liabilities, equity and revenue carry credit balances.
        Unused accounts can be deleted; accounts with transactions can only be deactivated.</div>
      <div class="actions" style="margin:0 0 14px">
        <a class="btn" href="#/import?kind=accounts">Import accounts</a>
        <button id="starter" title="Adds starter accounts whose codes you don't already have. Existing accounts are not changed.">Add missing starter accounts</button>
      </div>
      ${addForm}
      <div class="table-scroll"><table class="coa">
        <thead><tr><th>Code</th><th>Name</th><th>Type</th><th>Sub-account of</th><th>Status</th><th></th></tr></thead>
        <tbody>${groups.filter((t) => accounts.some((a) => a.type === t)).map((t) => `
          <tr class="section"><td colspan="6">${TYPE_LABEL[t]}</td></tr>
          ${accounts.filter((a) => a.type === t).map((a) => `
            <tr data-id="${a.id}" data-label="${esc(a.code)} ${esc(a.name)}" class="${a.is_active ? '' : 'muted'}">
              <td><input name="code" value="${esc(a.code)}" style="width:80px"></td>
              <td><div style="padding-left:${a.depth * 22}px;display:flex;align-items:center;gap:4px">${a.depth ? '<span class="muted">↳</span>' : ''}<input name="name" value="${esc(a.name)}"></div></td>
              <td><select name="type" ${a.has_activity ? 'disabled title="Type is locked once an account has transactions"' : ''}>
                ${groups.map((g) => `<option value="${g}" ${g === a.type ? 'selected' : ''}>${TYPE_LABEL[g]}</option>`).join('')}</select></td>
              <td><select name="parent_id"><option value="">— none —</option>${parentChoices(accounts, a).map((p) => `<option value="${p.id}" ${p.id === a.parent_id ? 'selected' : ''}>${'\u00a0\u00a0\u00a0'.repeat(p.depth)}${esc(p.code)} · ${esc(p.name)}</option>`).join('')}</select></td>
              <td><label style="display:flex;gap:6px;align-items:center;margin:0"><input type="checkbox" name="is_active" style="width:auto" ${a.is_active ? 'checked' : ''}> Active</label></td>
              <td class="num"><button data-save>Save</button> <a class="btn" href="#/ledger/${a.id}">Ledger</a>
                ${a.has_activity || a.has_children ? '' : '<button class="link" data-delete title="Delete this unused account">Delete</button>'}</td>
            </tr>`).join('')}`).join('')}
        </tbody>
      </table></div>`;
  }

  if (!empty) pageTools({
    print: false, exportLabel: 'Export chart to Excel (CSV)',
    exportFn: () => {
      const byId = new Map(accounts.map((a) => [a.id, a]));
      downloadCsv(`chart-of-accounts-${today()}.csv`, [['code', 'name', 'type', 'active', 'parent'],
        ...accounts.map((a) => [a.code, a.name, TYPE_LABEL[a.type], a.is_active ? 'yes' : 'no', byId.get(a.parent_id)?.code || ''])]);
    },
  });
  document.getElementById('starter').onclick = async () => {
    if (!empty && !confirm('Add any starter accounts whose codes are not already in your chart? Existing accounts will not be changed.')) return;
    try {
      const r = await api('POST', '/api/accounts/starter');
      toast(r.added ? `Added ${r.added} starter account${r.added === 1 ? '' : 's'}` : 'You already have every starter account');
      render();
    } catch (err) { alert(err.message); }
  };
  // Picking a parent sets the type to match (sub-accounts must share their parent's type).
  document.getElementById('newParent').onchange = (ev) => {
    const t = ev.target.selectedOptions[0]?.dataset.type;
    if (t) document.getElementById('newType').value = t;
  };
  document.getElementById('create').onclick = async () => {
    try { await api('POST', '/api/accounts', formData(document.getElementById('new'))); toast('Account added'); render(); }
    catch (err) { document.getElementById('err').innerHTML = `<div class="error">${esc(err.message)}</div>`; }
  };
  $app.querySelectorAll('[data-save]').forEach((b) => (b.onclick = async () => {
    const tr = b.closest('tr');
    const body = formData(tr);
    if (tr.querySelector('[name=type]').disabled) delete body.type;
    try { await api('PUT', `/api/accounts/${tr.dataset.id}`, body); toast('Account saved'); render(); }
    catch (err) { alert(err.message); }
  }));
  $app.querySelectorAll('[data-delete]').forEach((b) => (b.onclick = async () => {
    const tr = b.closest('tr');
    if (!confirm(`Delete account ${tr.dataset.label}? It has no transactions.`)) return;
    try { await api('DELETE', `/api/accounts/${tr.dataset.id}`); toast('Account deleted'); render(); }
    catch (err) { alert(err.message); }
  }));
}

// ---------- customers & vendors ----------
async function contactsPage() {
  const contacts = await get('/api/contacts');
  const typeSel = (sel) => Object.entries(CONTACT_LABEL).map(([k, v]) => `<option value="${k}" ${k === sel ? 'selected' : ''}>${v}</option>`).join('');
  $app.innerHTML = `
    <h1>Customers &amp; Vendors</h1>
    <div class="sub">Tag a journal entry with a customer or vendor to track their activity and balances. Each card is a customer or a vendor:
      if you both sell to and buy from the same business, add a customer card and a separate vendor card.</div>
    <div class="actions" style="margin:0 0 14px">
      <a class="btn" href="#/import?kind=contacts">Import customers &amp; vendors</a>
      <span class="muted">Paste a list from Excel into a grid, or upload a CSV file.</span>
    </div>
    <div class="panel" id="new">
      <div class="filters" style="margin:0">
        <div style="flex:1"><label>Name *</label><input name="name"></div>
        <div><label>Type</label><select name="type">${typeSel('CUSTOMER')}</select></div>
        <div><label>Email</label><input name="email" type="email"></div>
        <div><label>Phone</label><input name="phone"></div>
        <button class="primary" id="create">Add</button>
      </div>
      <div id="err"></div>
    </div>
    <div class="table-scroll"><table class="contacts-table">
      <thead><tr><th>Name</th><th>Type</th><th>Email</th><th>Phone</th><th>Status</th><th></th></tr></thead>
      <tbody>${contacts.map((c) => `
        <tr data-id="${c.id}">
          <td><input name="name" value="${esc(c.name)}"></td>
          <td><select name="type">${typeSel(c.type)}</select></td>
          <td><input name="email" value="${esc(c.email)}"></td>
          <td><input name="phone" value="${esc(c.phone)}"></td>
          <td><label style="display:flex;gap:6px;align-items:center;margin:0"><input type="checkbox" name="is_active" style="width:auto" ${c.is_active ? 'checked' : ''}> Active</label></td>
          <td class="num"><button data-save>Save</button> <a class="btn" href="#/contacts/${c.id}">Activity</a></td>
        </tr>`).join('') || '<tr><td colspan="6" class="muted">No customers or vendors yet. Add them above or <a href="#/import?kind=contacts">import a list</a>.</td></tr>'}
      </tbody>
    </table></div>`;
  if (contacts.length) pageTools({
    print: false, exportLabel: 'Export list to Excel (CSV)',
    exportFn: () => downloadCsv(`customers-vendors-${today()}.csv`, [['name', 'type', 'email', 'phone', 'active'],
      ...contacts.map((c) => [c.name, CONTACT_LABEL[c.type], c.email || '', c.phone || '', c.is_active ? 'yes' : 'no'])]),
  });
  document.getElementById('create').onclick = async () => {
    try { await api('POST', '/api/contacts', formData(document.getElementById('new'))); toast('Added'); render(); }
    catch (err) { document.getElementById('err').innerHTML = `<div class="error">${esc(err.message)}</div>`; }
  };
  $app.querySelectorAll('[data-save]').forEach((b) => (b.onclick = async () => {
    const tr = b.closest('tr');
    try { await api('PUT', `/api/contacts/${tr.dataset.id}`, formData(tr)); toast('Saved'); render(); }
    catch (err) { alert(err.message); }
  }));
}

async function contactPage(id) {
  const q = query();
  const r = await get(`/api/reports/contact/${id}?` + new URLSearchParams(Object.fromEntries(Object.entries(q).filter(([, v]) => v))));
  $app.innerHTML = `
    <h1>${esc(r.contact.name)} <span class="badge">${CONTACT_LABEL[r.contact.type]}</span></h1>
    <div class="sub">${[r.contact.email, r.contact.phone].filter(Boolean).map(esc).join(' · ') || 'Posted activity tagged to this contact.'}</div>
    <div class="sub print-only">${q.from || q.to ? `${esc(q.from || 'Beginning')} through ${esc(q.to || 'today')}` : 'All dates'}</div>
    <div class="filters" id="f">
      <div><label>From</label><input type="date" name="from" value="${esc(q.from)}"></div>
      <div><label>To</label><input type="date" name="to" value="${esc(q.to)}"></div>
      <button id="apply">Run</button>
    </div>
    <h2>Balances by account${q.to ? ` as of ${esc(q.to)}` : ''}</h2>
    <table class="export" data-heading="Balances by account">
      <thead><tr><th>Account</th><th class="num">Debits</th><th class="num">Credits</th><th class="num">Balance</th></tr></thead>
      <tbody>${r.balances.map((b) => `<tr><td><a href="#/ledger/${b.id}">${esc(b.code)} · ${esc(b.name)}</a></td>
        <td class="num">${money(b.debits)}</td><td class="num">${money(b.credits)}</td><td class="num"><strong>${money(b.balance)}</strong></td></tr>`).join('')
        || '<tr><td colspan="4" class="muted">No activity.</td></tr>'}</tbody>
    </table>
    <p class="muted">Tip: the Accounts Receivable balance is what this customer owes; Accounts Payable is what you owe this vendor.</p>
    <h2>Entries</h2>
    <table class="export" data-heading="Entries">
      <thead><tr><th>#</th><th>Date</th><th>Ref</th><th>Description</th><th class="num">Amount</th></tr></thead>
      <tbody>${r.entries.map((e) => `<tr class="clickable" data-href="#/entries/${e.id}"><td>${e.id}</td><td>${e.entry_date}</td>
        <td>${esc(e.reference)}</td><td>${esc(e.description)}</td><td class="num">${money(e.total_cents)}</td></tr>`).join('')
        || '<tr><td colspan="5" class="muted">No entries.</td></tr>'}</tbody>
    </table>`;
  document.getElementById('apply').onclick = () => setQuery(`#/contacts/${id}`, formData(document.getElementById('f')));
  pageTools({ filename: `${r.contact.name}-activity-${today()}.csv` });
  bindRowLinks();
}

// ---------- account ledger ----------
// accountId: a number for one account, or 'all' / null for every account.
async function ledgerPage(accountId) {
  const q = query();
  const from = q.from || yearStart(), to = q.to || today();
  const includeSub = q.include_sub !== 'false';
  const all = !accountId || accountId === 'all';
  const accounts = await get('/api/accounts');
  const r = all
    ? await get(`/api/reports/ledger/all?from=${from}&to=${to}`)
    : await get(`/api/reports/ledger/${accountId}?from=${from}&to=${to}&include_sub=${includeSub}`);
  const multi = !all && r.include_sub;
  const desc = (x) => `<td>${esc(x.description)}${x.memo ? ` <span class="muted">— ${esc(x.memo)}</span>` : ''}</td>`;
  const amt = (x) => `<td class="num" data-sort="${x.debit_cents || ''}">${money(x.debit_cents, { blankZero: true })}</td><td class="num" data-sort="${x.credit_cents || ''}">${money(x.credit_cents, { blankZero: true })}</td>`;
  const dateCell = (x, i) => `<td data-sort="${x.entry_date}#${String(i).padStart(6, '0')}">${x.entry_date}</td><td data-sort="${x.entry_id}">#${x.entry_id}</td>`;

  let body;
  if (all) {
    body = `
    <div class="sub"><strong>All accounts</strong> — ${from} through ${to} · ${r.entries} entr${r.entries === 1 ? 'y' : 'ies'}, ${r.rows.length} line${r.rows.length === 1 ? '' : 's'}</div>
    <div class="status ${r.balanced ? 'ok' : 'bad'}">${r.balanced ? `Total debits = total credits ✓` : `Debits and credits differ by ${money(Math.abs(r.total_debits - r.total_credits))}`}</div>
    <div class="table-scroll"><table id="ledgerTable" class="export ledger">
      <thead><tr><th>Date</th><th>Entry</th><th>Account</th><th>Ref</th><th>Description</th><th>Customer / Vendor</th><th class="num">Debit</th><th class="num">Credit</th></tr></thead>
      <tbody>
        ${r.rows.map((x, i) => `<tr class="clickable" data-href="#/entries/${x.entry_id}">${dateCell(x, i)}
          <td data-sort="${esc(x.account_code)}">${esc(x.account_code)} · ${esc(x.account_name)}</td><td class="nowrap">${esc(x.reference)}</td>${desc(x)}<td>${esc(x.contact_name)}</td>${amt(x)}</tr>`).join('')
          || '<tr><td colspan="8" class="muted">No activity in this period.</td></tr>'}
        <tr class="total" data-fixed="bottom"><td>${to}</td><td colspan="5">Totals</td><td class="num">${money(r.total_debits)}</td><td class="num">${money(r.total_credits)}</td></tr>
      </tbody>
    </table></div>`;
  } else {
    body = `
    <div class="sub"><strong>${esc(r.account.code)} · ${esc(r.account.name)}</strong> — ${from} through ${to} · ${TYPE_LABEL[r.account.type]}, normal ${r.account.normal_side.toLowerCase()} balance
      ${r.account.has_children ? (multi ? ' · <span class="badge">includes sub-accounts</span>' : ' · <span class="badge">this account only</span>') : ''}</div>
    <div id="sortNote" class="status" style="background:var(--warn-soft);color:#8a5a00" hidden>
      Sorted by a column other than date: each row's Balance is still its running balance in date order. <button class="link" id="resetSort" style="color:inherit;text-decoration:underline">Back to date order</button></div>
    <div class="table-scroll"><table id="ledgerTable" class="export ledger">
      <thead><tr><th>Date</th><th>Entry</th>${multi ? '<th>Account</th>' : ''}<th>Ref</th><th>Description</th><th>Customer / Vendor</th><th class="num">Debit</th><th class="num">Credit</th><th class="num">Balance</th></tr></thead>
      <tbody>
        <tr class="subtotal" data-fixed="top"><td>${from}</td><td colspan="${multi ? 7 : 6}">Opening balance</td><td class="num">${money(r.opening_balance)}</td></tr>
        ${r.rows.map((x, i) => `<tr class="clickable" data-href="#/entries/${x.entry_id}">${dateCell(x, i)}
          ${multi ? `<td>${esc(x.account_code)} · ${esc(x.account_name)}</td>` : ''}<td class="nowrap">${esc(x.reference)}</td>${desc(x)}<td>${esc(x.contact_name)}</td>
          ${amt(x)}<td class="num" data-sort="${x.balance}">${money(x.balance)}</td></tr>`).join('')
          || `<tr><td colspan="${multi ? 9 : 8}" class="muted">No activity in this period.</td></tr>`}
        <tr class="total" data-fixed="bottom"><td>${to}</td><td colspan="${multi ? 5 : 4}">Totals / Closing balance</td><td class="num">${money(r.total_debits)}</td><td class="num">${money(r.total_credits)}</td><td class="num">${money(r.closing_balance)}</td></tr>
      </tbody>
    </table></div>`;
  }

  $app.innerHTML = `
    <h1>Transaction Ledger</h1>
    <div class="sub no-print no-export">Every posted transaction for all accounts or one account. A single account also shows a running balance on its normal side.</div>
    <div class="filters" id="f">
      <div style="min-width:280px"><label>Account</label><select name="account">
        <option value="all" ${all ? 'selected' : ''}>All accounts</option>
        ${accountOptions(accounts, all ? null : accountId, { includeInactive: true })}</select></div>
      <div><label>From</label><input type="date" name="from" value="${from}"></div>
      <div><label>To</label><input type="date" name="to" value="${to}"></div>
      ${!all && r.account.has_children ? `<div style="min-width:auto"><label>&nbsp;</label><label class="check"><input type="checkbox" name="include_sub" ${includeSub ? 'checked' : ''}> Include sub-accounts</label></div>` : ''}
      <button id="apply">Run</button>
    </div>
    ${body}`;

  document.querySelector('#f [name=account]').onchange = () => document.getElementById('apply').click();
  document.getElementById('apply').onclick = () => {
    const f = formData(document.getElementById('f'));
    const params = { from: f.from, to: f.to };
    if (f.include_sub === false) params.include_sub = 'false';
    setQuery(f.account && f.account !== 'all' ? `#/ledger/${f.account}` : '#/ledger/all', params);
  };
  const table = document.getElementById('ledgerTable');
  if (all) {
    makeSortable(table, 'sort:ledger-all', { defaultSort: { col: 0, dir: 'asc' } });
    pageTools({ filename: `transaction-ledger-all-${from}-to-${to}.csv` });
  } else {
    // Date order (with original sequence as tiebreak) is the default; any other sort shows a note.
    const sorter = makeSortable(table, 'sort:ledger', {
      defaultSort: { col: 0, dir: 'asc' },
      onChange: (st) => { document.getElementById('sortNote').hidden = !st || (st.col === 0 && st.dir === 'asc'); },
    });
    document.getElementById('resetSort').onclick = () => sorter.reset();
    pageTools({ filename: `transaction-ledger-${r.account.code}-${from}-to-${to}.csv` });
  }
  bindRowLinks();
}

// ---------- trial balance ----------
async function trialBalancePage() {
  const as_of = query().as_of || today();
  const r = await get(`/api/reports/trial-balance?as_of=${as_of}`);
  $app.innerHTML = `
    <h1>Trial Balance</h1>
    <div class="sub">As of ${as_of}. Total debits must equal total credits. Each account shows its own balance; sub-accounts are indented under their parent.</div>
    <div class="filters" id="f"><div><label>As of</label><input type="date" name="as_of" value="${as_of}"></div><button id="apply">Run</button>
</div>
    <div class="status ${r.balanced ? 'ok' : 'bad'}">${r.balanced ? 'In balance ✓' : `OUT OF BALANCE by ${money(Math.abs(r.total_debit - r.total_credit))}`}</div>
    <table class="export">
      <thead><tr><th>Code</th><th>Account</th><th>Type</th><th class="num">Debit</th><th class="num">Credit</th></tr></thead>
      <tbody>${r.rows.map((x) => `<tr class="clickable ${x.heading ? 'heading' : ''}" data-href="#/ledger/${x.id}?to=${as_of}"><td>${esc(x.code)}</td>
        <td style="padding-left:${10 + x.depth * 20}px" data-indent="${x.depth}">${esc(x.name)}</td><td>${TYPE_LABEL[x.type]}</td>
        <td class="num">${money(x.debit, { blankZero: true })}</td><td class="num">${money(x.credit, { blankZero: true })}</td></tr>`).join('')
        || '<tr><td colspan="5" class="muted">No balances.</td></tr>'}
        <tr class="total"><td colspan="3">Total</td><td class="num">${money(r.total_debit)}</td><td class="num">${money(r.total_credit)}</td></tr>
      </tbody>
    </table>`;
  document.getElementById('apply').onclick = () => setQuery('#/trial-balance', formData(document.getElementById('f')));
  pageTools({ filename: `trial-balance-${as_of}.csv` });
  bindRowLinks();
}

// ---------- financial statements ----------
// Renders a section as a tree. A parent with sub-accounts gets a heading, an "Other" line for any
// amounts posted straight to it, its sub-accounts, and a "Total" line. Collapsed view shows parents only.
function stmtRows(nodes, link, showSubs) {
  const pad = (d) => `style="padding-left:${26 + d * 20}px" data-indent="${d + 1}"`;
  const label = (n) => `${esc(n.code)} · ${esc(n.name)}`;
  const line = (n, text, amount, href, cls = '') => `<tr class="clickable ${cls}" data-href="${href}"><td ${pad(n.depth)}>${text}</td><td class="num">${money(amount)}</td></tr>`;
  const href = (n, own) => `#/ledger/${n.id}${link}${own ? '&include_sub=false' : ''}`;
  const roots = nodes.filter((n) => n.depth === 0);
  if (!showSubs) return roots.map((n) => line(n, label(n), n.total, href(n))).join('');
  const kids = new Map();
  for (const n of nodes) if (n.parent_id) { if (!kids.has(n.parent_id)) kids.set(n.parent_id, []); kids.get(n.parent_id).push(n); }
  const render = (n) => {
    const ch = kids.get(n.id) || [];
    if (!ch.length) return line(n, label(n), n.balance, href(n));
    let html = `<tr class="clickable stmt-parent" data-href="${href(n)}"><td ${pad(n.depth)}>${label(n)}</td><td></td></tr>`;
    if (n.debits || n.credits) html += line({ depth: n.depth + 1 }, `${esc(n.name)} – Other <span class="muted">(posted directly to ${esc(n.code)})</span>`, n.balance, href(n, true));
    html += ch.map(render).join('');
    html += `<tr class="stmt-subtotal"><td ${pad(n.depth)}>Total ${esc(n.name)}</td><td class="num">${money(n.total)}</td></tr>`;
    return html;
  };
  return roots.map(render).join('');
}

const subsToggle = (sections, showSubs) => sections.some((s) => s.some((n) => n.depth > 0))
  ? `<div style="min-width:auto"><label>&nbsp;</label><label class="check"><input type="checkbox" name="subs" ${showSubs ? 'checked' : ''}> Show sub-accounts</label></div>` : '';
const reportParams = (f) => { const p = { ...f }; if (p.subs === false) p.subs = '0'; else delete p.subs; if (!p.by) { delete p.by; if ('from' in p && location.hash.startsWith('#/balance-sheet')) delete p.from; } return p; };

// Multi-column version of stmtRows: one amount column per period (+ optional Total column).
// Nodes carry balances[] (own postings) and totals[] (including sub-accounts).
function stmtRowsMulti(nodes, link, showSubs, withTotal) {
  const pad = (d) => `style="padding-left:${16 + d * 20}px" data-indent="${d + 1}"`;
  const label = (n) => `${esc(n.code)} · ${esc(n.name)}`;
  const cells = (vals) => vals.map((v) => `<td class="num">${money(v)}</td>`).join('') +
    (withTotal ? `<td class="num col-total">${money(vals.reduce((s, x) => s + x, 0))}</td>` : '');
  const blank = (n) => `<td colspan="${n + (withTotal ? 1 : 0)}"></td>`;
  const href = (n, own) => `#/ledger/${n.id}${link}${own ? '&include_sub=false' : ''}`;
  const roots = nodes.filter((n) => n.depth === 0);
  const ncols = nodes[0]?.balances.length || 0;
  if (!showSubs) return roots.map((n) => `<tr class="clickable" data-href="${href(n)}"><td ${pad(0)}>${label(n)}</td>${cells(n.totals)}</tr>`).join('');
  const kids = new Map();
  for (const n of nodes) if (n.parent_id) { if (!kids.has(n.parent_id)) kids.set(n.parent_id, []); kids.get(n.parent_id).push(n); }
  const render = (n) => {
    const ch = kids.get(n.id) || [];
    if (!ch.length) return `<tr class="clickable" data-href="${href(n)}"><td ${pad(n.depth)}>${label(n)}</td>${cells(n.balances)}</tr>`;
    let html = `<tr class="clickable stmt-parent" data-href="${href(n)}"><td ${pad(n.depth)}>${label(n)}</td>${blank(ncols)}</tr>`;
    if (n.own_active) html += `<tr class="clickable" data-href="${href(n, true)}"><td ${pad(n.depth + 1)}>${esc(n.name)} – Other</td>${cells(n.balances)}</tr>`;
    html += ch.map(render).join('');
    html += `<tr class="stmt-subtotal"><td ${pad(n.depth)}>Total ${esc(n.name)}</td>${cells(n.totals)}</tr>`;
    return html;
  };
  return roots.map(render).join('');
}

const periodHead = (periods, withTotal, asOf = false) => `<thead><tr><th></th>${periods.map((p) =>
  `<th class="num">${esc(p.label)}${p.partial ? ` <div class="period-note">${asOf ? `as of ${p.to.slice(5)}` : `${p.from.slice(5)} to ${p.to.slice(5)}`}</div>` : ''}</th>`).join('')}
  ${withTotal ? '<th class="num col-total">Total</th>' : ''}</tr></thead>`;
const totalCells = (vals, withTotal) => vals.map((v) => `<td class="num">${money(v)}</td>`).join('') +
  (withTotal ? `<td class="num col-total">${money(vals.reduce((s, x) => s + x, 0))}</td>` : '');
const sectionRow = (title, n) => `<tr class="section"><td>${title}</td><td colspan="${n}"></td></tr>`;
const columnsPicker = (by, singleLabel, monthLabel) => `<div><label>Columns</label><select name="by">
  <option value="" ${by !== 'month' ? 'selected' : ''}>${singleLabel}</option>
  <option value="month" ${by === 'month' ? 'selected' : ''}>${monthLabel}</option></select></div>`;

async function balanceSheetPage() {
  const q = query();
  const as_of = q.as_of || today(), showSubs = q.subs !== '0', by = q.by === 'month' ? 'month' : '';
  const from = q.from || yearStart();
  const r = await get(by ? `/api/reports/balance-sheet?by=month&from=${from}&as_of=${as_of}` : `/api/reports/balance-sheet?as_of=${as_of}`);
  const link = `?to=${as_of}`;
  const filters = `
    <div class="filters" id="f">
      ${columnsPicker(by, 'Single date', 'Month-end, month by month')}
      ${by ? `<div><label>From month</label><input type="date" name="from" value="${from}"></div>` : ''}
      <div><label>${by ? 'Through (as of)' : 'As of'}</label><input type="date" name="as_of" value="${as_of}"></div>
      ${subsToggle(by ? [r.assets, r.liabilities, r.equity] : [r.assets, r.liabilities, r.equity], showSubs)}<button id="apply">Run</button></div>`;

  if (!by) {
    $app.innerHTML = `
      <h1>Balance Sheet</h1>
      <div class="sub">As of ${as_of}. Fiscal year begins ${r.fiscal_year_start}.</div>
      ${filters}
      <div class="status ${r.balanced ? 'ok' : 'bad'}">${r.balanced ? 'Assets = Liabilities + Equity ✓' : `Does not balance — difference ${money(r.total_assets - r.total_liabilities_and_equity)}`}</div>
      <table style="max-width:760px" class="export">
        <tbody>
          <tr class="section"><td>Assets</td><td></td></tr>${stmtRows(r.assets, link, showSubs)}
          <tr class="subtotal"><td>Total Assets</td><td class="num">${money(r.total_assets)}</td></tr>
          <tr class="section"><td>Liabilities</td><td></td></tr>${stmtRows(r.liabilities, link, showSubs)}
          <tr class="subtotal"><td>Total Liabilities</td><td class="num">${money(r.total_liabilities)}</td></tr>
          <tr class="section"><td>Equity</td><td></td></tr>${stmtRows(r.equity, link, showSubs)}
          <tr class="indent"><td>Retained earnings — prior years' net income</td><td class="num">${money(r.prior_years_income)}</td></tr>
          <tr class="indent"><td>Net income — current year</td><td class="num">${money(r.current_year_income)}</td></tr>
          <tr class="subtotal"><td>Total Equity</td><td class="num">${money(r.total_equity)}</td></tr>
          <tr class="total"><td>Total Liabilities &amp; Equity</td><td class="num">${money(r.total_liabilities_and_equity)}</td></tr>
        </tbody>
      </table>`;
  } else {
    const n = r.periods.length;
    const off = r.periods.filter((p, i) => !r.balanced[i]).map((p) => p.label);
    $app.innerHTML = `
      <h1>Balance Sheet</h1>
      <div class="sub">Month-end balances, ${esc(r.periods[0].label)} through ${esc(r.periods.at(-1).label)} (last column as of ${as_of}). Each year's net income moves to retained earnings when the next fiscal year starts.</div>
      ${filters}
      <div class="status ${off.length ? 'bad' : 'ok'}">${off.length ? `Does not balance in: ${off.map(esc).join(', ')}` : `Assets = Liabilities + Equity in every month ✓`}</div>
      <div class="table-scroll"><table class="export mom">
        ${periodHead(r.periods, false, true)}
        <tbody>
          ${sectionRow('Assets', n)}${stmtRowsMulti(r.assets, link, showSubs, false)}
          <tr class="subtotal"><td>Total Assets</td>${totalCells(r.total_assets)}</tr>
          ${sectionRow('Liabilities', n)}${stmtRowsMulti(r.liabilities, link, showSubs, false)}
          <tr class="subtotal"><td>Total Liabilities</td>${totalCells(r.total_liabilities)}</tr>
          ${sectionRow('Equity', n)}${stmtRowsMulti(r.equity, link, showSubs, false)}
          <tr class="indent"><td>Retained earnings — prior years' net income</td>${totalCells(r.prior_years_income)}</tr>
          <tr class="indent"><td>Net income — current year</td>${totalCells(r.current_year_income)}</tr>
          <tr class="subtotal"><td>Total Equity</td>${totalCells(r.total_equity)}</tr>
          <tr class="total"><td>Total Liabilities &amp; Equity</td>${totalCells(r.total_liabilities_and_equity)}</tr>
        </tbody>
      </table></div>`;
  }
  document.querySelector('#f [name=by]').onchange = () => document.getElementById('apply').click();
  document.getElementById('apply').onclick = () => setQuery('#/balance-sheet', reportParams(formData(document.getElementById('f'))));
  pageTools({ filename: by ? `balance-sheet-monthly-${from.slice(0, 7)}-to-${as_of}.csv` : `balance-sheet-${as_of}.csv` });
  bindRowLinks();
}

async function pnlPage() {
  const q = query();
  const from = q.from || yearStart(), to = q.to || today(), showSubs = q.subs !== '0', by = q.by === 'month' ? 'month' : '';
  const r = await get(`/api/reports/income-statement?from=${from}&to=${to}${by ? '&by=month' : ''}`);
  const link = `?from=${from}&to=${to}`;
  const filters = `
    <div class="filters" id="f">
      ${columnsPicker(by, 'Total only', 'Month by month')}
      <div><label>From</label><input type="date" name="from" value="${from}"></div>
      <div><label>To</label><input type="date" name="to" value="${to}"></div>
      ${subsToggle([r.revenue, r.expenses], showSubs)}
      <button id="apply">Run</button></div>`;

  if (!by) {
    $app.innerHTML = `
      <h1>Profit &amp; Loss</h1>
      <div class="sub">${from} through ${to}</div>
      ${filters}
      <table style="max-width:760px" class="export">
        <tbody>
          <tr class="section"><td>Revenue</td><td></td></tr>${stmtRows(r.revenue, link, showSubs)}
          <tr class="subtotal"><td>Total Revenue</td><td class="num">${money(r.total_revenue)}</td></tr>
          <tr class="section"><td>Expenses</td><td></td></tr>${stmtRows(r.expenses, link, showSubs)}
          <tr class="subtotal"><td>Total Expenses</td><td class="num">${money(r.total_expenses)}</td></tr>
          <tr class="total"><td>Net ${r.net_income >= 0 ? 'Income' : 'Loss'}</td><td class="num">${money(r.net_income)}</td></tr>
        </tbody>
      </table>`;
  } else {
    const n = r.periods.length + 1;
    $app.innerHTML = `
      <h1>Profit &amp; Loss</h1>
      <div class="sub">Month by month, ${from} through ${to}</div>
      ${filters}
      <div class="table-scroll"><table class="export mom">
        ${periodHead(r.periods, true)}
        <tbody>
          ${sectionRow('Revenue', n)}${stmtRowsMulti(r.revenue, link, showSubs, true)}
          <tr class="subtotal"><td>Total Revenue</td>${totalCells(r.total_revenue, true)}</tr>
          ${sectionRow('Expenses', n)}${stmtRowsMulti(r.expenses, link, showSubs, true)}
          <tr class="subtotal"><td>Total Expenses</td>${totalCells(r.total_expenses, true)}</tr>
          <tr class="total"><td>Net Income (Loss)</td>${totalCells(r.net_income, true)}</tr>
        </tbody>
      </table></div>`;
  }
  document.querySelector('#f [name=by]').onchange = () => document.getElementById('apply').click();
  document.getElementById('apply').onclick = () => setQuery('#/pnl', reportParams(formData(document.getElementById('f'))));
  pageTools({ filename: by ? `profit-and-loss-monthly-${from}-to-${to}.csv` : `profit-and-loss-${from}-to-${to}.csv` });
  bindRowLinks();
}

// ---------- audit log ----------
async function auditPage() {
  const rows = await get('/api/audit');
  const label = { CREATE: 'Created', UPDATE: 'Edited', VOID: 'Voided' };
  $app.innerHTML = `
    <h1>Audit Log</h1>
    <div class="sub">Every create, edit and void of a journal entry (most recent first). This log cannot be changed or deleted.</div>
    <table class="export">
      <thead><tr><th>When</th><th>Action</th><th>Entry</th><th>By</th><th>Reason</th></tr></thead>
      <tbody>${rows.map((h) => `<tr class="clickable" data-href="#/entries/${h.entry_id}">
        <td>${esc(when(h.changed_at))}</td>
        <td><span class="badge ${h.action === 'UPDATE' ? 'edited' : h.action === 'VOID' ? 'void' : ''}">${label[h.action]}</span></td>
        <td>#${h.entry_id} ${esc(h.entry_description)}</td><td>${esc(h.changed_by)}</td><td>${esc(h.reason)}</td></tr>`).join('')
        || '<tr><td colspan="5" class="muted">No activity yet.</td></tr>'}</tbody>
    </table>`;
  pageTools({ filename: `audit-log-${today()}.csv` });
  bindRowLinks();
}

// ---------- CSV import ----------
const IMPORT_KINDS = {
  accounts: {
    label: 'Chart of Accounts',
    help: `Columns: <b>code</b>, <b>name</b>, <b>type</b> (Asset, Liability, Equity, Revenue/Income, Expense), <i>active</i> (yes/no, optional), <i>parent</i> (the parent account's code, to make it a sub-account).
           Rows whose code already exists update that account.`,
  },
  contacts: {
    label: 'Customers & Vendors',
    help: `Columns: <b>name</b>, <i>type</i> (Customer or Vendor; someone you both sell to and buy from goes on two rows, one of each), <i>email</i>, <i>phone</i>, <i>active</i>.
           If there's no type column, the default type below is used. Rows whose name already exists update that contact; blank cells keep existing details.`,
  },
  transactions: {
    label: 'Transactions (journal entries)',
    help: `One row per <b>line</b>. Columns: <b>entry</b> (groups lines into one journal entry), <b>date</b> (YYYY-MM-DD or MM/DD/YYYY),
           <b>reference</b> (invoice #, check #, etc.), <i>description</i>, <i>contact</i> (customer/vendor name), <b>account</b> (code or exact name), <i>memo</i>, <b>debit</b>, <b>credit</b>.
           Each entry must balance. Import accounts and customers/vendors first.`,
  },
};

async function importPage() {
  const q = query();
  const kind = q.kind || 'accounts';
  const src = q.src || 'grid';
  const info = IMPORT_KINDS[kind];
  const [accounts, contacts] = kind === 'transactions' ? await Promise.all([get('/api/accounts'), get('/api/contacts')]) : [[], []];

  $app.innerHTML = `
    <h1>Import</h1>
    <div class="sub">Preview first: nothing is saved until you click Import, and the import is all-or-nothing. If any row has a problem, no rows are saved.</div>
    <div class="sub no-print">🛡 Duplicate protection: the same file can't be imported twice. Accounts are matched by code and name, customers and vendors by name, so existing ones are updated, never added again. Transactions whose reference is already on your books are refused.</div>
    <div class="panel" id="f">
      <div class="grid">
        <div><label>What are you importing?</label><select name="kind" id="kind">
          ${Object.entries(IMPORT_KINDS).map(([k, v]) => `<option value="${k}" ${k === kind ? 'selected' : ''}>${v.label}</option>`).join('')}</select></div>
        ${kind === 'contacts' ? `<div><label>Default type (for rows with no type)</label><select name="default_type">
          <option value="">— require a type —</option><option value="Customer">Customer</option><option value="Vendor">Vendor</option></select></div>` : ''}
        <div><label>Recorded in the audit log as</label><div class="readonly-field">${esc(me.name)}</div></div>
      </div>
      <p style="margin:0">${info.help}</p>
    </div>
    <div class="tabs">
      <a href="#/import?kind=${kind}&src=grid" class="${src === 'grid' ? 'active' : ''}">Type or paste into a grid</a>
      <a href="#/import?kind=${kind}&src=file" class="${src === 'file' ? 'active' : ''}">Upload a CSV file</a>
    </div>
    <div class="panel tab-body" id="source"></div>
    <div id="result"></div>
    <div id="history"></div>`;
  get('/api/imports').then((h) => {
    const mine = h.filter((x) => x.kind === kind);
    if (!mine.length) return;
    document.getElementById('history').innerHTML = `<h2>Previous ${esc(info.label.toLowerCase())} imports</h2>
      <table class="mini"><thead><tr><th>When</th><th>File</th><th>Rows</th><th>Result</th><th>By</th></tr></thead>
      <tbody>${mine.slice(0, 10).map((x) => `<tr><td>${esc(when(x.imported_at))}</td><td>${esc(x.filename || 'grid')}</td><td>${x.rows}</td><td>${esc(x.summary)}</td><td>${esc(x.imported_by)}</td></tr>`).join('')}</tbody></table>`;
  }).catch(() => {});

  document.getElementById('kind').onchange = (ev) => setQuery('#/import', { kind: ev.target.value, src });
  const $src = document.getElementById('source');
  let getCsv; // returns { csv, filename } or null

  if (src === 'file') {
    $src.innerHTML = `
      <label>CSV file</label><input type="file" id="file" accept=".csv,text/csv">
      <p class="muted" style="margin:10px 0 0">Need a starting point? <a href="/api/import/template/${kind}">Download a CSV template</a>. It opens in Excel, Numbers or Google Sheets; save it as CSV when you're done.
        Or use the <a href="#/import?kind=${kind}&src=grid">grid</a> instead.</p>
      <div class="actions"><button class="primary" id="preview">Preview</button></div>`;
    let cached = null;
    document.getElementById('file').onchange = () => { cached = null; document.getElementById('result').innerHTML = ''; };
    getCsv = async () => {
      const file = document.getElementById('file').files[0];
      if (file) cached = { csv: await file.text(), filename: file.name };
      return cached;
    };
  } else {
    getCsv = mountGrid($src, kind, { accounts, contacts });
  }

  const run = async (commit) => {
    const $r = document.getElementById('result');
    const data = await getCsv();
    if (!data) { $r.innerHTML = `<div class="error">${src === 'file' ? 'Choose a CSV file first.' : 'The grid is empty. Type or paste some rows first.'}</div>`; return; }
    const opts = formData(document.getElementById('f'));
    $r.innerHTML = '<p class="muted">Working…</p>';
    try {
      const r = await api('POST', `/api/import/${kind}`, { ...opts, ...data, filename: data.filename || (src === 'grid' ? `grid-${kind}` : undefined), commit });
      $r.innerHTML = importResult(kind, r);
      if (r.committed && src === 'grid') localStorage.removeItem(`importGrid:${kind}`);
      const btn = document.getElementById('commit');
      if (btn) btn.onclick = () => run(true);
      $r.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (err) {
      $r.innerHTML = /already imported/.test(err.message)
        ? `<div class="error"><b>🛑 Already imported.</b> ${esc(err.message)}</div>`
        : `<div class="error">${esc(err.message)}</div>`;
    }
  };
  document.getElementById('preview').onclick = () => run(false);
}

// ---------- spreadsheet-style grid ----------
// Row numbers start at 2 (row 1 is the header), exactly like Excel and like the CSV it produces,
// so "row 5" in an import error points at grid row 5.
function gridColumns(kind, { accounts, contacts }) {
  const opts = (list) => list.map((v) => (typeof v === 'string' ? { value: v, label: v } : v));
  const yesNo = opts(['yes', 'no']);
  if (kind === 'accounts') return [
    { key: 'code', label: 'Code', width: 90 },
    { key: 'name', label: 'Account name', width: 280 },
    { key: 'type', label: 'Type', width: 130, options: opts(['Asset', 'Liability', 'Equity', 'Revenue', 'Expense']) },
    { key: 'active', label: 'Active', width: 90, options: yesNo, blank: 'yes' },
    { key: 'parent', label: 'Parent code (optional)', width: 160 },
  ];
  if (kind === 'contacts') return [
    { key: 'name', label: 'Name', width: 240 },
    { key: 'type', label: 'Type', width: 130, options: opts(['Customer', 'Vendor']) },
    { key: 'email', label: 'Email', width: 220 },
    { key: 'phone', label: 'Phone', width: 140 },
    { key: 'active', label: 'Active', width: 90, options: yesNo, blank: 'yes' },
  ];
  return [
    { key: 'entry', label: 'Entry #', width: 70 },
    { key: 'date', label: 'Date', width: 110, placeholder: 'YYYY-MM-DD' },
    { key: 'reference', label: 'Ref *', width: 100 },
    { key: 'description', label: 'Description', width: 200 },
    // A name that's both a customer and a vendor appears once; the entry's accounts pick the card.
    { key: 'contact', label: 'Customer / Vendor', width: 170, options: [...new Set(contacts.map((c) => c.name))].map((n) => ({ value: n, label: n })) },
    { key: 'account', label: 'Account', width: 220, options: accounts.filter((a) => a.is_active).map((a) => ({ value: a.code, label: `${a.code} · ${a.full_name}`, alt: a.name })) },
    { key: 'memo', label: 'Memo', width: 140 },
    { key: 'debit', label: 'Debit', width: 100, num: true },
    { key: 'credit', label: 'Credit', width: 100, num: true },
  ];
}

// Matches typed/pasted text to a dropdown option by value, label or alternate name (case-insensitive).
function matchOption(col, text) {
  const t = String(text ?? '').trim();
  if (!t || !col.options) return t;
  const lc = t.toLowerCase();
  const hit = col.options.find((o) => [o.value, o.label, o.alt].some((v) => v && v.toLowerCase() === lc));
  return hit ? hit.value : t; // unknown values are kept so the preview can point them out
}

const csvCell = (v) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

function mountGrid($el, kind, lookups) {
  const cols = gridColumns(kind, lookups);
  const storeKey = `importGrid:${kind}`;
  const blankRow = () => Object.fromEntries(cols.map((c) => [c.key, '']));
  let rows;
  try { rows = JSON.parse(localStorage.getItem(storeKey)) || null; } catch { rows = null; }
  if (!Array.isArray(rows) || rows.length === 0) rows = Array.from({ length: 10 }, blankRow);
  const isEmpty = (r) => cols.every((c) => !String(r[c.key] ?? '').trim());
  const save = () => localStorage.setItem(storeKey, JSON.stringify(rows));

  $el.innerHTML = `
    <div class="sheet-tools">
      ${kind === 'transactions'
        ? '<button id="addLine">+ Line (same entry)</button><button id="addEntry">+ New entry</button>'
        : '<button id="addRow">+ Row</button>'}
      <button id="add10">+ 10 rows</button>
      <button id="example">Fill with example</button>
      <button id="clear">Clear</button>
      <div class="spacer"></div>
      <button id="download">Download as CSV</button>
    </div>
    <p class="muted" style="margin:0 0 8px">Tip: copy cells from Excel or Google Sheets and paste into any cell. Columns fill left to right and rows are added as needed. Your work is saved in this browser until you import or clear it.</p>
    <div class="sheet-wrap"><table class="sheet">
      <thead><tr><th class="rn">1</th>${cols.map((c) => `<th style="min-width:${c.width}px">${esc(c.label)}</th>`).join('')}<th class="rn"></th></tr></thead>
      <tbody id="sheet"></tbody>
      ${kind === 'transactions' ? '<tfoot><tr><td colspan="99" id="sheetTotals" class="sheet-totals"></td></tr></tfoot>' : ''}
    </table></div>
    <div class="actions"><button class="primary" id="preview">Preview</button></div>`;

  const $body = document.getElementById('sheet');
  const cell = (r, c, i) => {
    const v = r[c.key] ?? '';
    if (c.options) {
      const known = c.options.some((o) => o.value === v);
      return `<select data-r="${i}" data-k="${c.key}" class="${v && !known ? 'unknown' : ''}">
        <option value="">${c.blank ? `(${c.blank})` : ''}</option>
        ${v && !known ? `<option value="${esc(v)}" selected>${esc(v)} (not found)</option>` : ''}
        ${c.options.map((o) => `<option value="${esc(o.value)}" ${o.value === v ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}</select>`;
    }
    return `<input data-r="${i}" data-k="${c.key}" value="${esc(v)}" ${c.placeholder ? `placeholder="${c.placeholder}"` : ''} class="${c.num ? 'num' : ''}" ${c.num ? 'inputmode="decimal"' : ''}>`;
  };
  const draw = () => {
    $body.innerHTML = rows.map((r, i) => `<tr><td class="rn">${i + 2}</td>${cols.map((c) => `<td>${cell(r, c, i)}</td>`).join('')}
      <td class="rn"><button class="link" data-del="${i}" title="Delete row">✕</button></td></tr>`).join('');
    totals();
  };
  const totals = () => {
    const $t = document.getElementById('sheetTotals');
    if (!$t) return;
    const byEntry = new Map();
    let d = 0, c = 0;
    for (const r of rows) {
      if (isEmpty(r)) continue;
      const rd = parseCents(r.debit) || 0, rc = parseCents(r.credit) || 0;
      d += rd; c += rc;
      const e = byEntry.get(r.entry) || 0;
      byEntry.set(r.entry, e + rd - rc);
    }
    const off = [...byEntry].filter(([, v]) => v !== 0).map(([k]) => k || '(blank)');
    $t.innerHTML = `Total debits <b>${money(d)}</b> · Total credits <b>${money(c)}</b> · ${byEntry.size} entr${byEntry.size === 1 ? 'y' : 'ies'}
      ${off.length ? `<span class="off"> · Out of balance: entry ${off.map(esc).join(', ')}</span>` : byEntry.size ? '<span class="on"> · All entries balance ✓</span>' : ''}`;
  };

  const update = (ev) => {
    const k = ev.target.dataset.k;
    if (!k) return;
    rows[ev.target.dataset.r][k] = ev.target.value;
    if (ev.target.tagName === 'SELECT') ev.target.classList.remove('unknown');
    save(); totals();
  };
  $body.addEventListener('input', update);
  $body.addEventListener('change', update);
  $body.addEventListener('click', (ev) => {
    const d = ev.target.dataset.del;
    if (d === undefined) return;
    rows.splice(Number(d), 1);
    if (rows.length === 0) rows.push(blankRow());
    save(); draw();
  });
  // Enter moves down a row (adding one at the bottom), like a spreadsheet.
  $body.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter' || !ev.target.dataset.k) return;
    ev.preventDefault();
    const r = Number(ev.target.dataset.r) + 1, k = ev.target.dataset.k;
    if (r >= rows.length) { rows.push(blankRow()); save(); draw(); }
    $body.querySelector(`[data-r="${r}"][data-k="${k}"]`)?.focus();
  });
  // Paste a block copied from Excel/Sheets (tab-separated), starting at the focused cell.
  $body.addEventListener('paste', (ev) => {
    const k = ev.target.dataset.k;
    if (!k) return;
    const text = (ev.clipboardData || window.clipboardData).getData('text');
    if (!/[\t\n]/.test(text.replace(/\r?\n$/, ''))) return; // a single value: let the browser paste normally
    ev.preventDefault();
    const block = text.replace(/\r/g, '').replace(/\n$/, '').split('\n').map((line) => line.split('\t'));
    const r0 = Number(ev.target.dataset.r), c0 = cols.findIndex((c) => c.key === k);
    // Skip a pasted header row if it matches our column names.
    const looksLikeHeader = block.length > 1 && block[0].some((h, j) => cols[c0 + j] && norm(h) && [norm(cols[c0 + j].label), cols[c0 + j].key].includes(norm(h)));
    const data = looksLikeHeader ? block.slice(1) : block;
    data.forEach((vals, i) => {
      while (rows.length <= r0 + i) rows.push(blankRow());
      vals.forEach((v, j) => {
        const col = cols[c0 + j];
        if (col) rows[r0 + i][col.key] = matchOption(col, v.trim());
      });
    });
    save(); draw();
    toast(`Pasted ${data.length} row${data.length === 1 ? '' : 's'}`);
  });

  const lastFilled = () => [...rows].reverse().find((r) => !isEmpty(r));
  const add = (row) => { const i = rows.findIndex(isEmpty); if (i >= 0 && rows.slice(i).every(isEmpty)) rows[i] = row; else rows.push(row); save(); draw(); };
  const on = (id, fn) => { const b = document.getElementById(id); if (b) b.onclick = fn; };
  on('addRow', () => { rows.push(blankRow()); save(); draw(); });
  on('add10', () => { for (let i = 0; i < 10; i++) rows.push(blankRow()); save(); draw(); });
  on('addLine', () => {
    const p = lastFilled() || {};
    add({ ...blankRow(), entry: p.entry || '1', date: p.date || '', reference: p.reference || '', description: p.description || '', contact: p.contact || '' });
  });
  on('addEntry', () => {
    const nums = rows.map((r) => parseInt(r.entry, 10)).filter((n) => !isNaN(n));
    const p = lastFilled() || {};
    add({ ...blankRow(), entry: String(nums.length ? Math.max(...nums) + 1 : 1), date: p.date || '' });
  });
  on('example', async () => {
    if (rows.some((r) => !isEmpty(r)) && !confirm('Replace what is in the grid with example rows?')) return;
    const text = await (await fetch(`/api/import/template/${kind}`)).text();
    const [head, ...lines] = text.trim().split('\n').map((l) => l.split(','));
    rows = lines.map((vals) => {
      const r = blankRow();
      head.forEach((h, j) => { const col = cols.find((c) => c.key === h); if (col) r[col.key] = matchOption(col, vals[j]); });
      return r;
    });
    save(); draw();
  });
  on('clear', () => {
    if (!confirm('Clear every row in the grid?')) return;
    rows = Array.from({ length: 10 }, blankRow);
    localStorage.removeItem(storeKey); draw();
  });

  const toCsv = () => {
    let end = rows.length;
    while (end > 0 && isEmpty(rows[end - 1])) end--;
    if (end === 0) return null;
    const lines = rows.slice(0, end).map((r) => cols.map((c) => csvCell(String(r[c.key] ?? '').trim())).join(','));
    return [cols.map((c) => c.key).join(','), ...lines].join('\n') + '\n';
  };
  on('download', () => {
    const csv = toCsv();
    if (!csv) { toast('The grid is empty'); return; }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
    a.download = `${kind}-${today()}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  });

  draw();
  return async () => { const csv = toCsv(); return csv ? { csv, filename: 'the import grid' } : null; };
}

const norm = (s) => String(s || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

function importResult(kind, r) {
  const errors = r.errors.length ? `
    <h2>${r.errors.length} problem${r.errors.length > 1 ? 's' : ''} to fix — nothing was imported</h2>
    <table><thead><tr><th style="width:80px">Row</th><th>Problem</th></tr></thead>
    <tbody>${r.errors.map((e) => `<tr><td>${e.row}</td><td>${esc(e.message)}</td></tr>`).join('')}</tbody></table>` : '';
  const warnings = r.warnings.length ? `<div class="status" style="background:var(--warn-soft);color:#8a5a00">
    ${r.warnings.map((w) => `⚠ Row ${w.row}: ${esc(w.message)}`).join('<br>')}
    <div class="small" style="margin-top:4px">Possible duplicates are imported if you continue; remove those rows first if they're already on your books.</div></div>` : '';

  let summary, table;
  if (kind === 'transactions') {
    summary = `${r.created} journal entr${r.created === 1 ? 'y' : 'ies'}, ${r.lines} lines, ${money(r.total_cents)} total debits = credits${r.first_date ? `, dated ${r.first_date} to ${r.last_date}` : ''}`;
    table = r.entries.length ? `<table>
      <thead><tr><th>Entry</th><th>Date</th><th>Ref</th><th>Description</th><th>Customer / Vendor</th><th>Account</th><th class="num">Debit</th><th class="num">Credit</th></tr></thead>
      <tbody>${r.entries.slice(0, 200).map((e) => e.lines.map((l, i) => `<tr>
        ${i === 0 ? `<td rowspan="${e.lines.length}">${esc(e.entry)}</td><td rowspan="${e.lines.length}">${e.date}</td><td rowspan="${e.lines.length}">${esc(e.reference)}</td>
          <td rowspan="${e.lines.length}">${esc(e.description)}</td><td rowspan="${e.lines.length}">${esc(e.contact)}</td>` : ''}
        <td>${esc(l.account)}${l.memo ? ` <span class="muted">— ${esc(l.memo)}</span>` : ''}</td>
        <td class="num">${money(l.debit_cents, { blankZero: true })}</td><td class="num">${money(l.credit_cents, { blankZero: true })}</td></tr>`).join('')).join('')}
      </tbody></table>${r.entries.length > 200 ? `<p class="muted">Showing the first 200 of ${r.entries.length} entries.</p>` : ''}` : '';
  } else {
    summary = `${r.created} new, ${r.updated} updated, ${r.unchanged} unchanged`;
    const cols = kind === 'accounts' ? ['code', 'name', 'type', 'parent'] : ['name', 'type', 'email', 'phone'];
    table = r.rows.length ? `<table>
      <thead><tr><th>Row</th><th>Action</th>${cols.map((c) => `<th>${c}</th>`).join('')}</tr></thead>
      <tbody>${r.rows.slice(0, 500).map((x) => `<tr><td>${x.row}</td>
        <td><span class="badge ${x.action === 'Create' ? 'ok' : x.action === 'Update' ? 'edited' : ''}">${x.action}</span></td>
        ${cols.map((c) => `<td>${esc(c === 'type' ? (TYPE_LABEL[x[c]] || CONTACT_LABEL[x[c]]) : x[c])}</td>`).join('')}</tr>`).join('')}
      </tbody></table>` : '';
  }

  const link = { accounts: '#/accounts', contacts: '#/contacts', transactions: '#/entries' }[kind];
  if (r.committed) {
    return `<div class="status ok">Imported ✓ — ${summary}. <a href="${link}">View them</a></div>${warnings}${table}`;
  }
  if (r.nothing_new) {
    return `<div class="status ok">✓ ${esc(r.notice)} Nothing needs importing.</div>${table ? `<h2>Preview</h2>${table}` : ''}`;
  }
  return `${errors}${warnings}
    ${r.ok ? `<div class="status ok">Ready to import: ${summary}.</div>
      <div class="actions"><button class="primary" id="commit">Import ${r.rows_read} row${r.rows_read === 1 ? '' : 's'}</button>
      <span class="muted">Preview below — nothing has been saved yet.</span></div>` : ''}
    ${table ? `<h2>Preview</h2>${table}` : ''}`;
}

// ---------- recurring entries ----------
async function recurringPage() {
  const list = await get('/api/recurring');
  const problems = list.filter((s) => s.last_error && s.status === 'active');
  const statusBadge = (s) => s.status === 'active' ? (s.last_error ? '<span class="badge dup">Needs attention</span>' : '<span class="badge ok">Active</span>')
    : s.status === 'paused' ? '<span class="badge edited">Paused</span>' : '<span class="badge">Ended</span>';

  $app.innerHTML = `
    <h1>Recurring Entries</h1>
    <div class="sub">Entries that repeat on a schedule. Each one posts automatically on its date, with its own reference (prefix + period, e.g. RENT-2026-03),
      and is recorded in the audit log as posted by "Automatic (recurring)".</div>
    <div class="filters no-print"><div class="spacer"></div><a class="btn btn-primary" href="#/recurring/new">+ New Recurring Entry</a></div>
    ${problems.map((s) => `<div class="error"><b>${esc(s.name)}</b> couldn't post automatically. ${esc(s.last_error)}
      <a href="#/recurring/${s.id}">Edit it</a> to fix the problem${s.next_date ? `, or <button class="link" data-act="skip" data-id="${s.id}">skip ${s.next_date}</button>` : ''}. It tries again automatically.</div>`).join('')}
    <div class="table-scroll"><table id="recTable" class="export rec-table">
      <thead><tr><th>Name</th><th>How often</th><th>Next date</th><th>Ends</th><th>References</th><th>Customer / Vendor</th><th class="num">Amount</th><th>Posted</th><th>Status</th><th data-nosort></th></tr></thead>
      <tbody>${list.map((s) => `<tr>
        <td><a href="#/recurring/${s.id}">${esc(s.name)}</a><div class="muted small">${esc(s.description)}</div></td>
        <td>${s.frequency_label}</td>
        <td data-sort="${s.next_date || '9999'}">${s.next_date || '—'}${s.status === 'active' && s.upcoming.length > 1 ? `<div class="muted small">then ${s.upcoming.slice(1).join(', ')}</div>` : ''}</td>
        <td>${s.end_date || '<span class="muted">No end</span>'}</td>
        <td class="nowrap">${esc(s.reference_prefix)}-…<div class="muted small">e.g. ${esc(s.reference_example)}</div></td>
        <td>${esc(s.contact_name)}</td>
        <td class="num" data-sort="${s.total_cents}">${money(s.total_cents)}</td>
        <td data-sort="${s.posted.length}">${s.posted.length ? `<a href="#/entries?recurring=${s.id}" class="small">${s.posted.length} entr${s.posted.length === 1 ? 'y' : 'ies'}</a>` : '<span class="muted">none yet</span>'}
          ${s.last_posted_date ? `<div class="muted small">last ${s.last_posted_date}</div>` : ''}</td>
        <td>${statusBadge(s)}</td>
        <td class="row-actions no-print">
          <a href="#/recurring/${s.id}">Edit</a>
          ${s.status !== 'ended' ? `<button class="link" data-act="${s.status === 'paused' ? 'resume' : 'pause'}" data-id="${s.id}">${s.status === 'paused' ? 'Resume' : 'Pause'}</button>
            <button class="link" data-act="skip" data-id="${s.id}" title="Move past ${s.next_date} without posting it">Skip next</button>` : ''}
          <button class="link danger-link" data-act="delete" data-id="${s.id}">Delete</button>
        </td></tr>`).join('') || `<tr><td colspan="10" class="muted">No recurring entries yet. Create one here, or tick <b>Repeat this entry</b> when you post a
          <a href="#/entries/new">new journal entry</a>, or open an existing entry and click <b>Make recurring</b>.</td></tr>`}</tbody>
    </table></div>`;

  makeSortable(document.getElementById('recTable'), 'sort:recurring');
  pageTools({ filename: `recurring-entries-${today()}.csv` });

  $app.querySelectorAll('[data-act]').forEach((b) => (b.onclick = async () => {
    const s = list.find((x) => x.id === Number(b.dataset.id));
    const act = b.dataset.act;
    if (act === 'delete' && !confirm(`Delete the recurring entry "${s.name}"? Entries it already posted stay on your books; only the schedule is removed.`)) return;
    if (act === 'skip' && !confirm(`Skip ${s.next_date} for "${s.name}" without posting it? The next date becomes ${s.upcoming[1] || 'none (the schedule ends)'}.`)) return;
    try {
      const r = await api(act === 'delete' ? 'DELETE' : 'POST', act === 'delete' ? `/api/recurring/${s.id}` : `/api/recurring/${s.id}/${act}`);
      toast({ delete: 'Deleted', pause: 'Paused', resume: 'Resumed', skip: 'Skipped' }[act] + postedNote(r));
      render();
    } catch (err) { alert(err.message); }
  }));
}
// " · posted 2 entries" when saving a schedule caught up on dates that were already due.
const postedNote = (r) => (r?.auto_posted?.length ? ` · posted ${r.auto_posted.length} entr${r.auto_posted.length === 1 ? 'y' : 'ies'} that ${r.auto_posted.length === 1 ? 'was' : 'were'} due` : '');
const refFor = (s, date) => referenceFor(s.reference_prefix, s.frequency, date);

// From an entry's page: turn it into a recurring entry.
function makeRecurringDialog(e) {
  const box = document.getElementById('makeRecurring');
  const anchor = Number(e.entry_date.slice(8, 10));
  box.hidden = false;
  box.innerHTML = `
    <h2 style="margin-top:0">Make this entry recurring</h2>
    <div class="grid" id="mr">
      <div><label>Name</label><input name="name" value="${esc(e.description)}"></div>
      <div><label>How often</label><select name="frequency">${freqOptions('MONTHLY')}</select></div>
      <div><label>Next date</label><input type="date" name="next_date" value="${addPeriod(e.entry_date, 'MONTHLY', anchor)}"></div>
      <div><label>End date (optional)</label><input type="date" name="end_date"></div>
      <div><label>Reference prefix</label><input name="reference_prefix" value="${esc(defaultPrefix(e.reference))}"></div>
    </div>
    <div class="muted small" id="mrNote"></div>
    <div id="mrErr"></div>
    <div class="actions"><button class="primary" id="mrSave">Create Recurring Entry</button><button id="mrCancel">Cancel</button></div>`;
  const $f = document.getElementById('mr');
  let dateTouched = false;
  const sync = (ev) => {
    if (ev?.target.name === 'next_date') dateTouched = true;
    const f = formData($f);
    if (ev?.target.name === 'frequency' && !dateTouched) $f.querySelector('[name=next_date]').value = f.next_date = addPeriod(e.entry_date, f.frequency, anchor);
    const n2 = addPeriod(f.next_date, f.frequency, anchor);
    document.getElementById('mrNote').innerHTML = f.next_date && f.reference_prefix.trim()
      ? `Copies of this entry will be due on <b>${f.next_date}</b>, <b>${n2}</b>… numbered ${esc(referenceFor(f.reference_prefix.trim(), f.frequency, f.next_date))}, ${esc(referenceFor(f.reference_prefix.trim(), f.frequency, n2))}… They post automatically on each date${f.next_date <= today() ? ' (dates up to today post right away)' : ''}.` : '';
  };
  $f.addEventListener('input', sync); $f.addEventListener('change', sync); sync();
  document.getElementById('mrCancel').onclick = () => { box.hidden = true; };
  document.getElementById('mrSave').onclick = async () => {
    try {
      const s = await api('POST', `/api/entries/${e.id}/recurring`, formData($f));
      toast(`Created "${s.name}"` + postedNote(s));
      location.hash = '#/recurring';
    } catch (err) { document.getElementById('mrErr').innerHTML = `<div class="error">${esc(err.message)}</div>`; }
  };
  box.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

// ---------- dashboard ----------
// Chart colors: validated pair (colorblind-safe, ≥3:1 on white) in the blue & gold theme.
const SERIES = { revenue: '#1f5bd1', expenses: '#c98500', cash: '#1f5bd1' };
const compact = (cents) => {
  const v = cents / 100, a = Math.abs(v);
  const s = a >= 1e6 ? `${+(a / 1e6).toFixed(1)}M` : a >= 1e4 ? `${+(a / 1e3).toFixed(0)}K` : a >= 1e3 ? `${+(a / 1e3).toFixed(1)}K` : `${Math.round(a)}`;
  return (v < 0 ? '-$' : '$') + s;
};
const dollars = (cents) => (cents < 0 ? '-$' : '$') + money(Math.abs(cents));

// Clean axis ticks covering [min, max] (values in cents).
function niceTicks(min, max, count = 4) {
  if (max === min) max = min + 100;
  const raw = (max - min) / count, mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw);
  const lo = Math.floor(min / step) * step, hi = Math.ceil(max / step) * step, out = [];
  for (let v = lo; v <= hi + step / 2; v += step) out.push(Math.round(v));
  return out;
}

function chartFrame(el, n, values) {
  const W = Math.max(320, el.clientWidth), H = 230, m = { l: 56, r: 16, t: 14, b: 30 };
  const ticks = niceTicks(Math.min(0, ...values), Math.max(0, ...values));
  const lo = ticks[0], hi = ticks.at(-1);
  const y = (v) => m.t + (H - m.t - m.b) * (1 - (v - lo) / (hi - lo));
  const band = (W - m.l - m.r) / n;
  const x = (i) => m.l + band * i + band / 2;
  const grid = ticks.map((t) => `<line x1="${m.l}" x2="${W - m.r}" y1="${y(t)}" y2="${y(t)}" stroke="${t === 0 ? '#c3cad8' : '#e8ecf3'}" stroke-width="1"/>
    <text x="${m.l - 8}" y="${y(t) + 4}" text-anchor="end" class="axis">${compact(t)}</text>`).join('');
  return { W, H, m, y, x, band, grid };
}

function tooltip(el) {
  let tip = el.querySelector('.chart-tip');
  if (!tip) { tip = document.createElement('div'); tip.className = 'chart-tip'; tip.hidden = true; el.appendChild(tip); }
  return {
    show(html, px, py) {
      tip.innerHTML = html; tip.hidden = false;
      // Sit beside the hovered point (right, or left near the edge) so the data stays visible.
      const w = tip.offsetWidth, gap = 18;
      const left = px + gap + w <= el.clientWidth ? px + gap : Math.max(px - gap - w, 0);
      tip.style.left = `${left}px`; tip.style.top = `${Math.max(py - tip.offsetHeight / 2, 0)}px`;
    },
    hide() { tip.hidden = true; },
  };
}

const monthTick = (t, i) => (i === 0 || t.label.startsWith('Jan') ? `${t.label.slice(0, 3)} '${t.label.slice(-2)}` : t.label.slice(0, 3));
const swatch = (c, line) => `<span class="swatch${line ? ' line' : ''}" style="background:${c}"></span>`;

// Revenue vs expenses: grouped columns, one group per month, hover shows the month's numbers.
function revenueChart(el, trend) {
  const n = trend.length;
  const f = chartFrame(el, n, trend.flatMap((t) => [t.revenue, t.expenses]));
  const bw = Math.max(4, Math.min(24, (f.band - 10) / 2 - 1));
  const col = (cx, v, color) => {
    const top = f.y(Math.max(v, 0)), base = f.y(Math.min(v, 0)), h = Math.max(base - top, 0), r = Math.min(4, h, bw / 2);
    if (h === 0) return '';
    const x0 = cx, x1 = cx + bw;
    // 4px rounded data end (top for positive, bottom for negative), square at the baseline
    return v >= 0
      ? `<path d="M${x0},${base} V${top + r} Q${x0},${top} ${x0 + r},${top} H${x1 - r} Q${x1},${top} ${x1},${top + r} V${base} Z" fill="${color}"/>`
      : `<path d="M${x0},${top} V${base - r} Q${x0},${base} ${x0 + r},${base} H${x1 - r} Q${x1},${base} ${x1},${base - r} V${top} Z" fill="${color}"/>`;
  };
  const bars = trend.map((t, i) => col(f.x(i) - bw - 1, t.revenue, SERIES.revenue) + col(f.x(i) + 1, t.expenses, SERIES.expenses)).join('');
  const labels = trend.map((t, i) => `<text x="${f.x(i)}" y="${f.H - 10}" text-anchor="middle" class="axis">${monthTick(t, i)}</text>`).join('');
  const hits = trend.map((t, i) => `<rect class="hit" data-i="${i}" x="${f.x(i) - f.band / 2}" y="0" width="${f.band}" height="${f.H - f.m.b}" fill="transparent"/>`).join('');
  el.innerHTML = `<svg width="${f.W}" height="${f.H}" role="img" aria-label="Revenue and expenses by month">${f.grid}${bars}${labels}
    <rect class="hover-band" x="0" y="${f.m.t}" width="${f.band}" height="${f.H - f.m.t - f.m.b}" fill="#1f5bd1" opacity="0" />${hits}</svg>`;
  const tip = tooltip(el), hb = el.querySelector('.hover-band');
  el.querySelectorAll('.hit').forEach((h) => {
    h.addEventListener('mouseenter', () => {
      const t = trend[h.dataset.i];
      hb.setAttribute('x', f.x(+h.dataset.i) - f.band / 2); hb.setAttribute('opacity', '0.06');
      tip.show(`<b>${esc(t.label)}</b><div>${swatch(SERIES.revenue)}Revenue <span>${dollars(t.revenue)}</span></div>
        <div>${swatch(SERIES.expenses)}Expenses <span>${dollars(t.expenses)}</span></div>
        <div class="tip-total">Net income <span>${dollars(t.net_income)}</span></div>`, f.x(+h.dataset.i), f.m.t + 20);
    });
    h.addEventListener('click', () => { const t = trend[h.dataset.i]; location.hash = `#/pnl?from=${t.from}&to=${t.to}`; });
  });
  el.querySelector('svg').addEventListener('mouseleave', () => { tip.hide(); hb.setAttribute('opacity', '0'); });
}

// Month-end cash: 2px line over a light wash, end dot + label, crosshair tooltip.
function cashChart(el, trend) {
  const n = trend.length;
  const f = chartFrame(el, n, trend.map((t) => t.cash));
  const pts = trend.map((t, i) => [f.x(i), f.y(t.cash)]);
  const line = pts.map((p, i) => `${i ? 'L' : 'M'}${p[0]},${p[1]}`).join(' ');
  const last = pts.at(-1);
  const labels = trend.map((t, i) => `<text x="${f.x(i)}" y="${f.H - 10}" text-anchor="middle" class="axis">${monthTick(t, i)}</text>`).join('');
  const hits = trend.map((t, i) => `<rect class="hit" data-i="${i}" x="${f.x(i) - f.band / 2}" y="0" width="${f.band}" height="${f.H - f.m.b}" fill="transparent"/>`).join('');
  el.innerHTML = `<svg width="${f.W}" height="${f.H}" role="img" aria-label="Month-end cash balance">${f.grid}
    <path d="M${pts[0][0]},${f.y(0)} ${line.slice(1).replace(/^[\d.]+,[\d.]+/, (s) => s)} L${last[0]},${f.y(0)} Z" fill="${SERIES.cash}" opacity="0.1"/>
    <path d="${line}" fill="none" stroke="${SERIES.cash}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
    <line class="xhair" x1="0" x2="0" y1="${f.m.t}" y2="${f.H - f.m.b}" stroke="#9aa6bd" stroke-width="1" opacity="0"/>
    <circle class="hover-dot" r="4.5" fill="${SERIES.cash}" stroke="#fff" stroke-width="2" opacity="0"/>
    <circle cx="${last[0]}" cy="${last[1]}" r="4.5" fill="${SERIES.cash}" stroke="#fff" stroke-width="2"/>
    <text x="${last[0] - 8}" y="${last[1] - 10}" text-anchor="end" class="end-label">${compact(trend.at(-1).cash)}</text>
    ${labels}${hits}</svg>`;
  const tip = tooltip(el), xh = el.querySelector('.xhair'), dot = el.querySelector('.hover-dot');
  el.querySelectorAll('.hit').forEach((h) => h.addEventListener('mouseenter', () => {
    const i = +h.dataset.i, t = trend[i];
    xh.setAttribute('x1', pts[i][0]); xh.setAttribute('x2', pts[i][0]); xh.setAttribute('opacity', '1');
    dot.setAttribute('cx', pts[i][0]); dot.setAttribute('cy', pts[i][1]); dot.setAttribute('opacity', '1');
    tip.show(`<b>${esc(t.label)}</b><div>Cash at ${t.to.slice(5)} <span>${dollars(t.cash)}</span></div>`, pts[i][0], pts[i][1]);
  }));
  el.querySelector('svg').addEventListener('mouseleave', () => { tip.hide(); xh.setAttribute('opacity', '0'); dot.setAttribute('opacity', '0'); });
}

async function dashboardPage() {
  const as_of = query().as_of || today();
  const chosen = JSON.parse(localStorage.getItem('dash_cash_ids') || '[]');
  const d = await get(`/api/dashboard?as_of=${as_of}${chosen.length ? `&cash_ids=${chosen.join(',')}` : ''}`);
  const mo = d.this_month, lm = d.last_month, ytd = d.year_to_date, tx = d.transactions;
  const change = mo.net_income - lm.net_income;
  const names = (accts) => accts.length ? accts.map((a) => `${esc(a.code)} ${esc(a.name)}`).join(', ') : 'none found';
  const tile = (label, value, sub, href, cls = '') => `<a class="tile ${cls}" href="${href}"><div class="tile-label">${label}</div><div class="tile-value">${value}</div><div class="tile-sub">${sub}</div></a>`;
  const maxExp = Math.max(1, ...d.top_expenses.map((e) => e.total));
  const people = (list, empty, href) => list.length ? `<table class="mini"><tbody>${list.map((p) => `<tr class="clickable" data-href="#/contacts/${p.id}"><td>${esc(p.name)}</td><td class="num">${dollars(p.balance)}</td></tr>`).join('')}</tbody></table>` : `<p class="muted">${empty}</p>`;
  const monthName = d.trend.at(-1).label;

  $app.innerHTML = `
    <h1>Dashboard</h1>
    <div class="sub">As of ${as_of} · ${esc(monthName)} month to date · fiscal year from ${d.year_start}</div>
    <div class="filters" id="f"><div><label>As of</label><input type="date" name="as_of" value="${as_of}"></div><button id="apply">Update</button>
      <div class="spacer"></div><a class="btn" href="#/import">Import</a><a class="btn btn-primary" href="#/entries/new">+ New Journal Entry</a></div>

    <div class="books ${d.books_balanced ? 'ok' : 'bad'}">
      <span>${d.books_balanced ? '✓ Books in balance (debits = credits)' : '⚠ Books out of balance — check the trial balance'}</span>
      <span>Last entry: ${d.transactions.last_entry_date || '—'}</span>
      <span>${tx.edited} edited entr${tx.edited === 1 ? 'y' : 'ies'} · ${tx.voided} voided</span>
      <a href="#/audit">Audit log</a>
    </div>

    ${d.recurring_problems.length ? `<div class="status warn"><b>⚠ ${d.recurring_problems.length} recurring entr${d.recurring_problems.length === 1 ? 'y' : 'ies'} couldn't post automatically</b>
      (${d.recurring_problems.map((p) => esc(p.name)).join(', ')}). <a href="#/recurring">See why</a></div>` : ''}
    <div class="tiles">
      ${tile('Cash on hand', dollars(d.cash.total), `${names(d.cash.accounts)} · <button class="link" id="pickCash">change</button>`, `#/ledger/all`, 'tile-hero')}
      ${tile(`Net income · ${esc(monthName.slice(0, 3))} to date`, dollars(mo.net_income), `${change === 0 ? 'Same as' : change > 0 ? `▲ ${dollars(change)} vs` : `▼ ${dollars(-change)} vs`} last month (${dollars(lm.net_income)})`, `#/pnl?from=${d.month_start}&to=${as_of}`)}
      ${tile('Net income · year to date', dollars(ytd.net_income), `Revenue ${dollars(ytd.revenue)} · Expenses ${dollars(ytd.expenses)}`, `#/pnl?from=${d.year_start}&to=${as_of}`)}
      ${tile('Owed to you (A/R)', dollars(d.receivables.total), d.receivables.accounts.length ? `${d.receivables.by_customer.length} customer${d.receivables.by_customer.length === 1 ? '' : 's'} with a balance` : 'No receivable account found', d.receivables.accounts[0] ? `#/ledger/${d.receivables.accounts[0].id}?to=${as_of}` : '#/accounts')}
      ${tile('You owe (A/P)', dollars(d.payables.total), d.payables.accounts.length ? `${d.payables.by_vendor.length} vendor${d.payables.by_vendor.length === 1 ? '' : 's'} with a balance` : 'No payable account found', d.payables.accounts[0] ? `#/ledger/${d.payables.accounts[0].id}?to=${as_of}` : '#/accounts')}
      ${tile('Transactions', `${tx.this_month} <small>this month</small>`, `${tx.year_to_date} year to date · ${tx.all_time} all time`, `#/entries?from=${d.month_start}&to=${as_of}`)}
    </div>
    <div id="cashPicker" class="panel" hidden>
      <b>Accounts counted as cash</b> <span class="muted">(sub-accounts are included automatically)</span>
      <div class="check-grid">${d.cash_candidates.map((a) => `<label class="check" style="padding-left:${a.depth * 18}px"><input type="checkbox" value="${a.id}" ${d.cash.accounts.some((c) => c.id === a.id) ? 'checked' : ''}> ${esc(a.code)} · ${esc(a.name)}</label>`).join('')}</div>
      <div class="actions"><button class="primary" id="saveCash">Save</button><button id="autoCash">Use automatic</button></div>
    </div>

    <div class="dash-grid">
      <div class="panel">
        <div class="chart-head"><h2>Revenue vs. expenses</h2><div class="legend">${swatch(SERIES.revenue)}Revenue ${swatch(SERIES.expenses)}Expenses</div></div>
        <div class="muted small">Last 12 months · click a month to open its P&amp;L</div>
        <div class="chart" id="revChart"></div>
        <details><summary>View as table</summary><table class="mini"><thead><tr><th>Month</th><th class="num">Revenue</th><th class="num">Expenses</th><th class="num">Net income</th></tr></thead>
          <tbody>${d.trend.map((t) => `<tr><td>${esc(t.label)}</td><td class="num">${money(t.revenue)}</td><td class="num">${money(t.expenses)}</td><td class="num">${money(t.net_income)}</td></tr>`).join('')}</tbody></table></details>
      </div>
      <div class="panel">
        <div class="chart-head"><h2>Cash on hand, month-end</h2></div>
        <div class="muted small">Last 12 months · ${names(d.cash.accounts)}</div>
        <div class="chart" id="cashChart"></div>
        <details><summary>View as table</summary><table class="mini"><thead><tr><th>Month-end</th><th class="num">Cash</th></tr></thead>
          <tbody>${d.trend.map((t) => `<tr><td>${t.to}</td><td class="num">${money(t.cash)}</td></tr>`).join('')}</tbody></table></details>
      </div>
      <div class="panel">
        <h2>Top expenses · year to date</h2>
        ${d.top_expenses.length ? `<table class="mini bars"><tbody>${d.top_expenses.map((e) => `<tr class="clickable" data-href="#/ledger/${e.id}?from=${d.year_start}&to=${as_of}">
          <td>${esc(e.code)} · ${esc(e.name)}</td><td class="bar-cell"><span class="hbar" style="width:${(e.total / maxExp) * 100}%"></span></td>
          <td class="num">${dollars(e.total)}</td><td class="num muted">${Math.round((e.total / d.expenses_ytd_total) * 100)}%</td></tr>`).join('')}</tbody></table>` : '<p class="muted">No expenses yet this year.</p>'}
      </div>
      <div class="panel">
        <h2>Recent entries</h2>
        ${d.recent.length ? `<table class="mini"><tbody>${d.recent.map((e) => `<tr class="clickable ${e.status === 'void' ? 'void' : ''}" data-href="#/entries/${e.id}">
          <td>${e.entry_date}</td><td>${esc(e.reference)}</td><td>${esc(e.description)}</td><td class="num">${money(e.total_cents)}</td></tr>`).join('')}</tbody></table>
          <a href="#/entries" class="small">All journal entries →</a>` : '<p class="muted">No entries yet. <a href="#/entries/new">Record one</a>.</p>'}
      </div>
      <div class="panel">
        <h2>Who owes you</h2>
        ${people(d.receivables.by_customer, 'No customer balances.')}
      </div>
      <div class="panel">
        <h2>Who you owe</h2>
        ${people(d.payables.by_vendor, 'No vendor balances.')}
      </div>
    </div>`;

  revenueChart(document.getElementById('revChart'), d.trend);
  cashChart(document.getElementById('cashChart'), d.trend);
  document.getElementById('apply').onclick = () => setQuery('#/dashboard', formData(document.getElementById('f')));
  document.getElementById('pickCash').onclick = (ev) => { ev.preventDefault(); ev.stopPropagation(); const p = document.getElementById('cashPicker'); p.hidden = !p.hidden; };
  document.getElementById('saveCash').onclick = () => {
    const ids = [...document.querySelectorAll('#cashPicker input:checked')].map((i) => Number(i.value));
    localStorage.setItem('dash_cash_ids', JSON.stringify(ids)); render();
  };
  document.getElementById('autoCash').onclick = () => { localStorage.removeItem('dash_cash_ids'); render(); };
  pageTools({
    exportLabel: 'Export to Excel (CSV)',
    exportFn: () => downloadCsv(`dashboard-${as_of}.csv`, [
      ['Dashboard', `As of ${as_of}`], [],
      ['Cash on hand', (d.cash.total / 100).toFixed(2)], ['Owed to you (A/R)', (d.receivables.total / 100).toFixed(2)], ['You owe (A/P)', (d.payables.total / 100).toFixed(2)],
      ['Net income this month', (mo.net_income / 100).toFixed(2)], ['Net income last month', (lm.net_income / 100).toFixed(2)], ['Net income year to date', (ytd.net_income / 100).toFixed(2)],
      ['Transactions this month', tx.this_month], ['Transactions year to date', tx.year_to_date], ['Transactions all time', tx.all_time], [],
      ['Month', 'Revenue', 'Expenses', 'Net income', 'Month-end cash'],
      ...d.trend.map((t) => [t.label, (t.revenue / 100).toFixed(2), (t.expenses / 100).toFixed(2), (t.net_income / 100).toFixed(2), (t.cash / 100).toFixed(2)]),
    ]),
  });
  bindRowLinks();
  // Redraw charts at the new width when the window is resized.
  clearTimeout(dashboardPage.t);
  window.onresize = () => { clearTimeout(dashboardPage.t); dashboardPage.t = setTimeout(() => {
    const r = document.getElementById('revChart'), c = document.getElementById('cashChart');
    if (r && c) { revenueChart(r, d.trend); cashChart(c, d.trend); }
  }, 150); };
}


// ---------- sign-in, users & view-only mode ----------
let me = null; // the signed-in user: { id, name, username, role }
const isViewer = () => me?.role === 'VIEWER';

// Screens a viewer has no use for (they only make changes).
const OWNER_ONLY = [/^#\/entries\/new$/, /^#\/entries\/\d+\/edit$/, /^#\/import$/, /^#\/recurring\/new$/, /^#\/users$/];

async function boot() {
  const s = await get('/api/auth/me').catch(() => ({}));
  me = s.user || null;
  document.body.classList.toggle('signed-out', !me);
  document.body.classList.toggle('viewer', isViewer());
  drawUserBox();
  if (me) return render();
  if (s.setup_required) return s.can_setup ? setupScreen() : waitingForSetupScreen();
  loginScreen();
}

function drawUserBox() {
  const box = document.getElementById('userBox');
  if (!box) return;
  box.innerHTML = me ? `
    <div class="who">${esc(me.name)}<span>${isViewer() ? 'View only' : 'Owner'}</span></div>
    ${me.role === 'OWNER' ? '<a href="#/users">Users &amp; access</a>' : ''}
    <a href="#/account">My password</a>
    <button type="button" class="sign-out" id="signOut">Sign out</button>` : '';
  document.getElementById('signOut')?.addEventListener('click', async (ev) => {
    ev.preventDefault();
    await api('POST', '/api/auth/logout').catch(() => {});
    me = null; location.hash = '#/dashboard'; boot();
  });
}

function authCard(title, sub, fields, button) {
  $app.innerHTML = `
    <div class="auth-card">
      <div class="auth-brand">General Ledger</div>
      <h1>${title}</h1>
      <div class="sub">${sub}</div>
      <form id="authForm" autocomplete="on">${fields}
        <div id="err"></div>
        ${button ? `<button class="primary" type="submit" style="width:100%">${button}</button>` : ''}
      </form>
    </div>`;
  return document.getElementById('authForm');
}

function loginScreen(message) {
  const form = authCard('Sign in', message ? esc(message) : 'Sign in to see your books.', `
    <label>Username</label><input name="username" autocomplete="username" autofocus required>
    <label>Password</label><input name="password" type="password" autocomplete="current-password" required>`, 'Sign in');
  form.onsubmit = async (ev) => {
    ev.preventDefault();
    try {
      await api('POST', '/api/auth/login', formData(form));
      boot();
    } catch (err) { document.getElementById('err').innerHTML = `<div class="error">${esc(err.message)}</div>`; }
  };
}

function setupScreen() {
  const form = authCard('Create the owner account', `Before anyone can open the books, set up your own sign-in. As the owner you can do everything,
    and you'll be able to add view-only users for others (an accountant, a partner…).`, `
    <label>Your name (shown in the audit log)</label><input name="name" autocomplete="name" required autofocus>
    <label>Username</label><input name="username" autocomplete="username" required placeholder="e.g. theresa">
    <label>Password (at least 8 characters)</label><input name="password" type="password" autocomplete="new-password" required>
    <label>Type the password again</label><input name="confirm" type="password" autocomplete="new-password" required>`, 'Create owner account');
  form.onsubmit = async (ev) => {
    ev.preventDefault();
    const f = formData(form);
    if (f.password !== f.confirm) { document.getElementById('err').innerHTML = '<div class="error">The two passwords don\'t match</div>'; return; }
    try {
      await api('POST', '/api/auth/setup', f);
      await api('POST', '/api/auth/login', { username: f.username, password: f.password });
      toast('Owner account created');
      boot();
    } catch (err) { document.getElementById('err').innerHTML = `<div class="error">${esc(err.message)}</div>`; }
  };
}

function waitingForSetupScreen() {
  authCard('Not set up yet', `The owner needs to create their account first, on the computer that runs the app (at http://localhost:3000).
    Once that's done, ask them for a username and password.`, '', '');
}

function viewOnlyNotice() {
  $app.innerHTML = `<h1>View-only access</h1>
    <div class="panel">You can see everything in these books, but you can't add or change anything. <a href="#/dashboard">Back to the dashboard</a></div>`;
}

// For viewers: after a page draws, switch off anything that would change data. (The server refuses
// changes from viewers anyway; this just keeps the screens honest.) Filters, print/export and
// report options stay usable.
const VIEWER_KEEP = '.filters, #f, .page-tools, #cashPicker, details, .tabs, .columns-picker, .tile-sub';
const VIEWER_HIDE = ['a[href="#/entries/new"]', 'a[href$="/edit"]', 'a[href^="#/import"]', 'a[href="#/recurring/new"]', '.row-actions',
  '#makeRec', '#void', '#save', '#create', '#commit', '#starter', '#build', '#peek', '[data-save]', '[data-delete]', '[data-act]', '#add', '[data-remove]',
  '#repeat', '#meta', '#new'].join(',');
function lockForViewer() {
  if (!isViewer()) return;
  $app.querySelectorAll(VIEWER_HIDE).forEach((el) => { el.style.display = 'none'; });
  $app.querySelectorAll('input, select, textarea, button').forEach((el) => {
    if (el.closest(VIEWER_KEEP) || el.matches('[data-tool], #apply, #resetSort')) return;
    if (el.tagName === 'BUTTON') el.style.display = 'none';
    else el.disabled = true;
  });
}

// ---------- my password ----------
async function accountPage() {
  $app.innerHTML = `
    <h1>My password</h1>
    <div class="sub">Signed in as <b>${esc(me.name)}</b> (${esc(me.username)}) · ${isViewer() ? 'view-only access' : 'owner'}.</div>
    <div class="panel" id="pw" style="max-width:460px">
      <label>Current password</label><input name="current_password" type="password" autocomplete="current-password">
      <label>New password (at least 8 characters)</label><input name="new_password" type="password" autocomplete="new-password">
      <label>Type the new password again</label><input name="confirm" type="password" autocomplete="new-password">
      <div id="err"></div>
      <div class="actions"><button class="primary" id="savePw">Change password</button></div>
      <p class="muted small">Other computers where you're signed in will be signed out.</p>
    </div>`;
  document.getElementById('savePw').onclick = async () => {
    const f = formData(document.getElementById('pw'));
    if (f.new_password !== f.confirm) { document.getElementById('err').innerHTML = '<div class="error">The two new passwords don\'t match</div>'; return; }
    try { await api('POST', '/api/account/password', f); toast('Password changed'); location.hash = '#/dashboard'; }
    catch (err) { document.getElementById('err').innerHTML = `<div class="error">${esc(err.message)}</div>`; }
  };
}

// ---------- users & access (owners) ----------
async function usersPage() {
  const users = await get('/api/users');
  const roleSel = (sel) => `<option value="VIEWER" ${sel === 'VIEWER' ? 'selected' : ''}>Viewer (view only)</option><option value="OWNER" ${sel === 'OWNER' ? 'selected' : ''}>Owner (full access)</option>`;
  $app.innerHTML = `
    <h1>Users &amp; access</h1>
    <div class="sub">Give someone their own sign-in. <b>Viewers</b> can see everything (entries, ledgers, reports, the audit log) and can print and export,
      but can't add, change, import or delete anything. <b>Owners</b> can do everything, including managing users.</div>
    <div class="panel" id="newUser">
      <h2 style="margin-top:0">Add a person</h2>
      <div class="grid">
        <div><label>Name *</label><input name="name" placeholder="e.g. Pat Smith (CPA)"></div>
        <div><label>Username *</label><input name="username" placeholder="e.g. pat" autocomplete="off"></div>
        <div><label>Access</label><select name="role">${roleSel('VIEWER')}</select></div>
        <div><label>Temporary password * (8+ characters)</label><input name="password" type="text" autocomplete="off"></div>
      </div>
      <div id="err"></div>
      <div class="actions"><button class="primary" id="addUser">Add person</button>
        <span class="muted">Give them the username and temporary password in person or by phone, and ask them to change it under <b>My password</b>.</span></div>
    </div>
    <table class="users-table">
      <thead><tr><th>Name</th><th>Username</th><th>Access</th><th>Last signed in</th><th>Status</th><th></th></tr></thead>
      <tbody>${users.map((u) => `<tr data-id="${u.id}">
        <td>${esc(u.name)}${u.id === me.id ? ' <span class="badge">You</span>' : ''}</td>
        <td>${esc(u.username)}</td>
        <td><select data-role>${roleSel(u.role)}</select></td>
        <td>${u.last_login_at ? esc(when(u.last_login_at)) : '<span class="muted">Never</span>'}</td>
        <td>${u.is_active ? '<span class="badge ok">Active</span>' : '<span class="badge void">Deactivated</span>'}</td>
        <td class="row-actions">
          <button class="link" data-reset>Set new password</button>
          ${u.id === me.id ? '' : `<button class="link ${u.is_active ? 'danger-link' : ''}" data-toggle>${u.is_active ? 'Deactivate' : 'Reactivate'}</button>`}
        </td></tr>`).join('')}</tbody>
    </table>`;

  document.getElementById('addUser').onclick = async () => {
    try {
      const u = await api('POST', '/api/users', formData(document.getElementById('newUser')));
      toast(`Added ${u.name} (${u.role === 'VIEWER' ? 'view only' : 'owner'})`); render();
    } catch (err) { document.getElementById('err').innerHTML = `<div class="error">${esc(err.message)}</div>`; }
  };
  const userOf = (el) => users.find((u) => u.id === Number(el.closest('tr').dataset.id));
  $app.querySelectorAll('[data-role]').forEach((sel) => (sel.onchange = async () => {
    const u = userOf(sel);
    try { await api('PUT', `/api/users/${u.id}`, { role: sel.value }); toast(`${u.name} is now ${sel.value === 'VIEWER' ? 'view only' : 'an owner'}`); render(); }
    catch (err) { alert(err.message); render(); }
  }));
  $app.querySelectorAll('[data-toggle]').forEach((b) => (b.onclick = async () => {
    const u = userOf(b);
    if (u.is_active && !confirm(`Deactivate ${u.name}? They'll be signed out and can't sign in until you reactivate them.`)) return;
    try { await api('PUT', `/api/users/${u.id}`, { is_active: !u.is_active }); toast(u.is_active ? 'Deactivated' : 'Reactivated'); render(); }
    catch (err) { alert(err.message); }
  }));
  $app.querySelectorAll('[data-reset]').forEach((b) => (b.onclick = async () => {
    const u = userOf(b);
    const pw = prompt(`New temporary password for ${u.name} (at least 8 characters). They'll be signed out everywhere.`);
    if (!pw) return;
    try { await api('POST', `/api/users/${u.id}/password`, { password: pw }); toast(`Password set for ${u.name}`); if (u.id === me.id) boot(); }
    catch (err) { alert(err.message); }
  }));
}

boot();
