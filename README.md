# General Ledger

A small, accurate double-entry general ledger for a small business: chart of accounts, journal entries,
customers & vendors, recurring entries, CSV import, and a dashboard, with these reports:
- transaction ledger
- trial balance
- balance sheet
- profit & loss

It runs in your web browser, on your own computer. Your data stays in one file on your computer.

## Quick start

### 1. Install Node.js (one time)

Download the **LTS** version from **https://nodejs.org** and run the installer (version 22.13 or newer).
To check, open Terminal (Mac) or Command Prompt (Windows) and run:

```bash
node --version
```

### 2. Get the app

- **From GitHub:** click the green **Code** button → **Download ZIP**, then unzip it. Or, if you use git:
  `git clone <repository URL>`
- **From a zip file someone sent you:** unzip it.

### 3. Install and start

In Terminal / Command Prompt, go into the app's folder and install (one time; this downloads the one library the app uses, Express):

```bash
cd path/to/general-ledger
npm install
```

Then pick one:

| To… | Run | Then open |
|---|---|---|
| **Try it with sample books** | `npm run demo` | http://localhost:3001 and sign in as **owner / demo1234** (full access) or **viewer / view1234** (view only) |
| **Use it for real** | `npm start` | http://localhost:3000 and create your owner account |

The demo uses its own `demo.db` and starts fresh every time, so play freely; it never touches real books.
Leave the Terminal window open while you use the app. To stop it, press **Ctrl+C** there.

### Run the tests

```bash
npm test
```

Runs 44 automated checks of the accounting rules, imports, recurring entries and sign-in.

### Your data and backups

Your books are in **`ledger.db`** in the app folder. To back up, stop the app and copy `ledger.db` somewhere safe.
To restore, put the copy back. `.gitignore` keeps your books out of git, so they're never uploaded with the code.

### Troubleshooting

- **"Port 3000 is already in use":** the app is already running in another window. Use that one, or stop it with Ctrl+C there.
- **"This app needs Node.js 22.13 or newer":** install the current LTS from nodejs.org, then close and reopen Terminal.
- **`npm` not found:** Node.js isn't installed, or Terminal was open during the install. Reopen Terminal.
- **Someone else on your Wi-Fi wants to look:** add them under **Users & access**. They open `http://<your computer's IP address>:3000`
  while the app is running on your computer.

## First-time setup

The chart of accounts starts empty. On **Chart of Accounts** choose one: use the built-in starter chart (28 common small-business accounts), import your own from CSV, or add accounts one at a time. You can mix them later: **Add missing starter accounts** adds only codes you don't already have and never changes existing accounts. Unused accounts can be deleted; accounts with transactions can only be deactivated.

## Files

| File | Purpose |
|---|---|
| `db.js` | Schema and the optional starter chart of accounts |
| `ledger.js` | All accounting rules: entry validation, edits/voids + audit log, reports |
| `importer.js` | CSV import for accounts, customers/vendors and transactions |
| `recurring.js` | Recurring entries: schedules and automatic posting |
| `auth.js` | Sign-in: users, roles (owner / view-only), passwords, sessions |
| `server.js` | JSON API (thin wrapper around the modules above) and the access rules |
| `public/` | Browser UI (plain HTML/CSS/JS, no build step) |
| `scripts/demo.js` | `npm run demo`: sample books on port 3001 |
| `sample-data/` | Sample accounts, customers & vendors and transactions (CSV) |
| `test/` | Automated tests (`npm test`) |

## Accounting rules

- Amounts are stored as integer cents.
- Every entry needs 2+ lines, each line is a debit or a credit (not both), and total debits must equal total credits. Checked on the server; saved in one transaction.
- Posted entries can be edited (a reason is required) or voided. Every create/edit/void is written to an append-only `audit_log` with before/after snapshots, who, when, and why. Voided entries stay on file but are excluded from all reports.
- Customers/vendors are optional on an entry. A contact's page shows its entries and its net balance per account (e.g. A/R owed by a customer).
- Reports are always computed from posted lines; no balances are stored.
- Fiscal year = calendar year, no closing entries. The balance sheet shows prior years' net income as retained earnings and current-year net income as its own equity line, so it always balances.
- Contra accounts (Accumulated Depreciation, Owner's Draws) are normal accounts of their parent type and show as negative amounts in that section.

## CSV import

**Setup → Import CSV.** Download a template from that page for the exact columns. Import in this order: chart of accounts → customers & vendors → transactions.

- **Preview first.** Preview runs the full import and then undoes it, so what you see is exactly what will be saved.
- **All-or-nothing.** If any row has a problem, nothing is saved, and each problem is listed with its CSV row number.
- **Accounts** are matched by code and **customers/vendors** by name (case-insensitive). A match is updated, not duplicated; blank cells keep existing details.
- **Transactions** use one row per line, grouped into journal entries by the `entry` column. Each entry must balance. Accounts can be given by code or exact name. Dates can be YYYY-MM-DD or MM/DD/YYYY. Amounts must be positive and go in the debit or credit column.
- Imported entries are written to the audit log with the file name. Entries that match an existing entry's date, reference and amount are flagged as possible duplicates (a warning, not a block).

## Sub-accounts

Any account can be made a sub-account of another (Chart of Accounts → "Sub-account of", or the `parent` column on import, using the parent's code).

- A sub-account must be the same type as its parent; loops are blocked. Nesting can go more than one level.
- Parent accounts can also receive postings directly. On the Balance Sheet and P&L those amounts show as "<Parent> – Other", followed by the sub-accounts and a "Total <Parent>" line. Untick **Show sub-accounts** to see parent totals only.
- The trial balance lists each account's own balance, indented under its parent, so totals never double count.
- The transaction ledger for a parent includes its sub-accounts by default; untick **Include sub-accounts** to see only postings made directly to the parent.
- A parent can't be deleted or have its type changed while it has sub-accounts, and can be deactivated only after its sub-accounts are.
- Existing databases are upgraded automatically on start.

## Print & export

Every review screen has **Print / PDF** and **Export to Excel (CSV)** buttons at the top right. To save a PDF, choose "Save as PDF" in the print dialog. Printouts leave out the menu, buttons and filters, show the active date range or filter, and are stamped with the print time.

- **Journal Entries** exports one row per line, in the import format (plus account name and status). You can edit the file in Excel and import it again.
- **Chart of Accounts** and **Customers & Vendors** export in their import formats.
- **Entry, Transaction Ledger, Trial Balance, Balance Sheet, P&L, customer/vendor activity, Audit Log** export what's on screen, with a title and date line. Amounts are plain numbers (negatives with a minus sign), so Excel can total them.

## Month-by-month reports

On **Profit & Loss** and **Balance Sheet**, set **Columns** to the month-by-month option.

- **P&L:** one column per calendar month in the From–To range, plus a **Total** column. The months add up exactly to the single-period P&L. A partial first or last month is labeled with its dates.
- **Balance Sheet:** month-end balances from the "From month" through the "Through (as of)" date. The last column is as of that date (labeled if mid-month). Each column is checked to balance, and each fiscal year's income moves to retained earnings at year-end.
- Up to 36 months. Sub-accounts, the Show sub-accounts toggle, Print (landscape) and Export work the same as in the single-column view.

## Dashboard

The app opens on the **Dashboard** (`#/dashboard`). It shows, as of any date you pick:

- **Cash on hand**: the balance of asset accounts whose names contain cash, bank, checking, savings or petty, plus their sub-accounts. Click *change* to pick the accounts yourself. The choice is saved in this browser; *Use automatic* goes back to the name-based pick.
- **Net income** month to date (compared with last month) and year to date.
- **Owed to you (A/R)** and **You owe (A/P)**, with the top customers and vendors by balance. Accounts are found by name ("Receivable", "Accounts Payable").
- **Transactions**: entry counts for this month, year to date and all time, plus the number of edited and voided entries.
- A books-in-balance check, revenue vs. expenses and month-end cash for the last 12 months (hover for figures; *View as table* shows the numbers), top expenses year to date and recent entries.

Every tile and row links to the report behind it.

## Transaction Ledger

Choose **All accounts** (the default) to see every posted line in a date range, with total debits and credits, which must match. Choose a single account to see its running balance.

## Reference numbers are unique

Every posted entry needs its own reference (invoice #, check #…). Case and spacing don't count, so `INV-1001` and `inv-1001` are the same number.
- Type a number that's already used and the form flags it, links to the other entry, and offers the next free number (`INV-0099` → `INV-0100`). Post stays disabled until it's changed. The server enforces the same rule.
- Voiding an entry frees its number.
- Entries that already shared a number before this rule are flagged **Duplicate ref** on Journal Entries. They can still be edited, but can't be changed to another number that's in use.

## Recurring entries

For rent, loan payments, subscriptions or monthly depreciation. Set one up in any of three ways:
- tick **Repeat this entry** when posting a new entry;
- click **Make recurring** on an existing entry;
- use **Recurring Entries → New Recurring Entry**.

Choose weekly, monthly, quarterly or yearly, a next date, an optional end date, and a reference prefix. Each posted entry is numbered prefix + period (`RENT-2026-03`, `INS-2026`, weekly `PAY-2026-03-06`), so references stay unique. Monthly entries keep their day: an entry on the 31st posts on the 30th or 28th in shorter months.

**Entries post automatically on their date.** The app checks when it starts, every hour while it runs, and whenever you use it. Each posting is validated and audit-logged like a typed entry, with "Automatic (recurring)" as the author. If the app was closed on a due date, missed dates are caught up the next time it runs. Saving a schedule whose next date is today or earlier posts those dates right away. If an entry can't post (its reference is taken, or an account was deactivated), the reason shows on the Recurring Entries page and the Dashboard, and the app keeps retrying. Fix the schedule or skip that date. You can also pause, resume, skip the next date, edit (including amounts) or delete a schedule. Deleting a schedule leaves the entries it already posted on your books.

## Import duplicate protection

- **The same file can't be imported twice.** Each committed import is fingerprinted. The same content is refused even if the file is renamed or re-saved with different line endings. The Import page lists previous imports.
- **Chart of accounts:** matched by code. A name that's already used by another account is refused, in the file or in your chart.
- **Customers & vendors:** matched by name and type, ignoring case and punctuation ("Acme, Inc." = "ACME Inc"). A match updates the existing card and keeps its spelling. A row whose type is "Both" is refused. An email that belongs to another card of the same type is refused.
- **Transactions:** if a customer and a vendor share a name, the entry's accounts pick the card: sales/receivables go to the customer, expenses/payables to the vendor. When the accounts don't say (e.g. a bank transfer), add a `contact_type` column (Customer or Vendor). Exported entries include that column.
- **Transactions:** a reference already on your books, or used twice in the file, blocks the import. An entry with the same date, amount and customer/vendor as an existing one under a different reference gets a warning.
- A file whose rows all already exist imports nothing and says so.
- Manual entry follows the same rules: you can't add a second account or contact with the same name.

## Customers and vendors are separate cards

A card is a customer or a vendor, never both. If you sell to and buy from the same business, add a customer card and a separate vendor card with the same name. Their balances and activity are kept apart, and the journal entry form lists customers and vendors in separate groups. The app and the database both refuse a combined card.

Older databases are upgraded automatically on start-up. Each combined card becomes a customer card plus a new vendor card with the same details. Entries and recurring entries on the vendor side (expenses, purchases, payables) move to the vendor card; everything else stays on the customer card. Balances don't change.

## Sign-in and view-only access

Everyone signs in. There are two kinds of access:
- **Owner:** can do everything, including **Users & access** (bottom of the sidebar), where you add people, change their access, set a new password for them, or deactivate them.
- **Viewer:** can see everything (dashboard, entries, ledgers, reports, recurring entries, audit log) and can print and export, but can't add, change, import, void or delete anything. This is enforced by the server for every request, not just hidden on screen.

**First start:** open http://localhost:3000 on the computer running the app and create the owner account. That account can only be created from that computer, so nobody on the network can claim it.

**Giving someone access:** Users & access → Add a person → choose *Viewer (view only)* and a temporary password. Give them the username and password in person or by phone; they can change it under **My password**. On the same Wi-Fi they open `http://<this Mac's address>:3000`.

**Security details:**
- Passwords are stored only as scrypt hashes, never as typed.
- Sign-ins last 14 days in an HttpOnly, SameSite=Strict cookie, and only a hash of the session token is stored.
- After 8 wrong passwords, that username is locked for 15 minutes.
- Deactivating someone, changing their access, or resetting their password signs them out at once. The last owner can't be removed.
- The audit log records the signed-in person's name automatically.
