# نظام كاشير POS — Point of Sale for a Small Retail Shop

A complete, runnable point-of-sale system for a small Egyptian retail shop.
Arabic RTL UI. Cashiers scan barcodes, build invoices, handle returns, and
close shifts; managers control products, users, approvals, and reports. The
system works fully offline and syncs automatically when the connection
returns.

> UI is in Arabic (Egyptian). All prices are in EGP. Cash/card are recorded
> only — no online payment processing (deliberately out of scope).

## Quick start

```bash
npm install
npm start          # → http://localhost:3000 (POS)
                   # → http://localhost:3000/manage (products / returns / shifts / reports)
npm run verify     # 31 automated end-to-end checks (spawns its own test server + DB)
```

Requirements: Node.js ≥ 22. No database server to install, no build step,
no accounts or API keys. The SQLite file is created at `data/pos.db` on first
start and seeded automatically (20 products, 2 demo users).

**Demo credentials (change before any real use):**

| Role | Username | Password |
|------|----------|----------|
| Manager | `manager` | `1234` |
| Cashier | `cashier` | `0000` |

Try it: log in as cashier, scan (or type + Enter) barcode `6223001010018`
(أرز بسمتي), add items, pay cash, and watch the change calculator. Open a
second tab as manager on `/manage` — the sale appears live. Then create a
return, approve it as manager, and watch the stock come back.

## 1. Stack — choices and why

| Layer | Choice | Why this one | Alternative considered |
|---|---|---|---|
| Frontend | Vanilla HTML/CSS/JS, no build step | Zero build, opens instantly, no toolchain to break; the whole UI fits in two pages | React — better for large teams and complex state, but needs a build pipeline for a demo of this size |
| Backend | Node.js + Express | One language everywhere; huge ecosystem; Socket.IO integrates naturally | Django/Python — excellent, but splits the codebase across two languages |
| Database | SQLite via Node's built-in `node:sqlite` | Zero setup, single file, perfect for a runnable demo/portfolio | PostgreSQL — the right production choice (concurrency, hosted); migration path below |
| Offline storage | IndexedDB catalog cache + localStorage outbox queue | The catalog must be searchable with no connection; the outbox survives reloads and syncs on `online`/load with exponential backoff | Firebase — faster to start, but needs a Google account, has quotas, and your data lives outside |
| Realtime | Socket.IO over WebSocket | A sale made at the till appears on the manager dashboard instantly, in the right room only | Polling — simpler, but delayed and wasteful (a request every few seconds forever) |
| Auth | Username + password/PIN, `crypto.scrypt` hashes, server-side sessions in SQLite | No external libs; sessions are revocable by deleting a row (a fired cashier is locked out immediately) | JWT — stateless, but harder to revoke; sessions fit a single shop better |
| Testing | Node's built-in test runner + `test/verify.js` | Zero extra dependencies; the verify script spawns a real server on a throwaway DB and checks every flow | Jest — heavier setup for a project this size |
| Hosting | One service (Render/Railway) serving API + static frontend | One URL, one deploy, nothing to wire together | Split deploy: Vercel frontend + Render backend — cleaner separation, more moving parts |

**Driver note:** the first choice was `better-sqlite3`, but its install fails in
environments where `node-gyp` cannot download the Node headers tarball (the
native build aborts). `node:sqlite` (`DatabaseSync`, bundled with Node ≥ 22)
is the same synchronous API shape with zero native dependencies.

## 2. Database design

All money is **integer cents** (piasters): `1 EGP = 100`. Never floats on money.
All timestamps carry **milliseconds** (`strftime('%Y-%m-%d %H:%M:%f','now')`) —
a deliberate choice: shift-window boundaries (a refund approved at 10:00:00.4
vs a shift opened at 10:00:00.9) must be exact, and second-precision stamps
made that boundary unreliable in testing.

```
users                    products                 shifts
┌──────────────────┐     ┌──────────────────┐     ┌──────────────────────┐
│ id PK            │     │ id PK            │     │ id PK                │
│ name             │     │ barcode UNIQUE   │     │ cashier_id FK ───────┼──► users
│ username UNIQUE  │     │ name             │     │ opened_at / closed_at│
│ password_hash    │     │ category         │     │ opening_cash_cents   │
│ role CHECK       │     │ cost_cents       │     │ expected/actual/     │
│  cashier/manager │     │ price_cents      │     │   difference_cents   │
│ is_active        │     │ stock_qty        │     │ status open/closed   │
└──────────────────┘     │ min_stock        │     │ closed_by FK ────────┼──► users
       ▲                 └──────────────────┘     └──────────────────────┘
       │                        ▲                            ▲
permissions            invoice_items                   invoices
┌──────────────────┐     ┌──────────────────┐     ┌──────────────────────┐
│ id PK            │     │ id PK            │     │ id PK                │
│ code UNIQUE      │     │ invoice_id FK ───┼────►│ invoice_no UNIQUE    │
│ description      │     │ product_id FK ───┼────►│ shift_id FK ─────────┼──► shifts
└──────────────────┘     │ quantity         │     │ cashier_id FK ───────┼──► users
       ▲                 │ unit_price_cents │     │ status CHECK         │
role_permissions         │ line_total_cents │     │  completed /         │
┌──────────────────┐     └──────────────────┘     │  partially_returned /│
│ role PK          │                              │  void                │
│ permission_code  │     returns                  │ subtotal/discount/   │
│  FK ─────────────┼──►  ┌──────────────────┐     │  tax/total/paid/     │
└──────────────────┘     │ id PK            │     │  change_cents        │
                         │ invoice_id FK ───┼────►│ payment_method       │
                         │ product_id FK    │     │  cash/card           │
                         │ quantity         │     │ idempotency_key      │
                         │ reason           │     │  UNIQUE              │
                         │ refund_cents     │     │ sync_status          │
                         │ cashier_id FK    │     └──────────────────────┘
                         │ approved_by FK   │
                         │ status CHECK     │     stock_movements
                         │  pending /       │     ┌──────────────────┐
                         │  approved /      │     │ id PK            │
                         │  rejected        │     │ product_id FK    │
                         │ idempotency_key  │     │ change_qty       │
                         │  UNIQUE          │     │ reason CHECK     │
                         └──────────────────┘     │  sale/return/void/ │
                                                  │  adjustment/opening│
                         sessions                 │ ref_id           │
                         ┌──────────────────┐     └──────────────────┘
                         │ token PK         │
                         │ user_id FK       │
                         │ expires_at       │
                         └──────────────────┘
```

Indexes: `products(barcode)`, `products(category)`, `sessions(user_id)`,
`invoices(shift_id)`, `invoices(cashier_id)`, `invoices(created_at)`,
`invoice_items(invoice_id)`, `returns(invoice_id)`,
`stock_movements(product_id)`, `shifts(cashier_id)`, `shifts(opened_at)`.

**Roles & permissions** (`role_permissions`): the manager holds all 10
permissions; the cashier holds only `pos.sell` and `returns.create`. Every
endpoint enforces its permission server-side — the UI only hides what the
role cannot use.

| Permission | Manager | Cashier |
|---|---|---|
| `pos.sell`, `returns.create` | ✓ | ✓ |
| `returns.approve`, `products.manage`, `users.manage`, `shifts.open`, `shifts.close`, `reports.view`, `discounts.override`, `invoices.void` | ✓ | — |

**Status flows:**
- Invoice: `completed` → `partially_returned` (any approved return) or `void`
  (manager only; restores stock).
- Return: `pending` → `approved` (restores stock, records the refund) or
  `rejected`. A return can never exceed the sold quantity minus already
  returned quantity.
- Shift: `open` → `closed`. Only one open shift at a time.

**Cash reconciliation (the core of shift close):**
`expected = opening_cash + cash sales in the shift − approved refunds
(approved inside the shift window)`. The counted `actual` cash is compared
and the `difference` is recorded — never silently absorbed. A positive
difference means extra cash in the drawer; negative means short.

**Stock audit trail:** every stock change writes a `stock_movements` row
(sale −qty, return +qty, void +qty, adjustment, opening), so the current
stock is always explainable from history.

### PostgreSQL migration path

The SQL is standard enough to move with minimal changes: replace
`node:sqlite` with `pg` (or Prisma), change `AUTOINCREMENT` → `SERIAL`,
`datetime` defaults → `now()`, and `substr(created_at,1,10)` → `DATE(...)`.
The Express routes, Socket.IO rooms, and frontend stay untouched.

## 3. API

Base: same origin as the frontend. Auth: `Authorization: Bearer <token>`.
All errors are `{ "error": "..." }`. All money in cents.

### `POST /api/auth/login` → `{ token, user }`

```json
{ "username": "cashier", "password": "0000" }
```

`POST /api/auth/logout` · `GET /api/auth/me` → `{ user }`.

### `GET /api/products?search=&barcode=&category=`

```json
{ "products": [{ "id": 1, "barcode": "6223001010018", "name": "أرز بسمتي 1كجم",
  "category": "بقالة", "cost_cents": 5500, "price_cents": 7200,
  "stock_qty": 40, "min_stock": 5, "low_stock": false }] }
```

`POST /api/products` · `PATCH /api/products/:id` · `DELETE /api/products/:id`
(soft delete: `is_active = 0`) — all manager only (`products.manage`).

### `POST /api/invoices` → `201` (or `200` + `deduped: true` on retry)

```json
{ "items": [{ "product_id": 1, "quantity": 2 }, { "barcode": "6223001010025", "quantity": 1 }],
  "discount_cents": 0, "payment_method": "cash", "paid_cents": 20000,
  "idempotency_key": "uuid-v4" }
```

The server validates stock, prices every line from the DB, computes totals,
decrements stock, writes `stock_movements`, and computes change. Discounts
above 10% of the subtotal need `discounts.override` (manager). Cash sales
require `paid ≥ total`; card sales set `paid = total`, `change = 0`.

### `GET /api/invoices/:id` · `GET /api/invoices?shift_id=&limit=`

### `POST /api/invoices/:id/void` (manager) — restores stock, writes movements.

### `POST /api/returns` → `201` (pending)

```json
{ "invoice_id": 42, "product_id": 1, "quantity": 1, "reason": "تالف", "idempotency_key": "uuid-v4" }
```

`POST /api/returns/:id/approve` (manager) — restores stock, records the
refund, marks the invoice `partially_returned`. `POST /api/returns/:id/reject`
(manager). `GET /api/returns?status=`.

### `POST /api/shifts/open` `{ opening_cash_cents }` · `GET /api/shifts/current` · `GET /api/shifts`

### `POST /api/shifts/:id/close` `{ actual_cash_cents }`

```json
{ "shift": { "id": 3, "opening_cash_cents": 10000, "expected_cash_cents": 10900,
  "actual_cash_cents": 11400, "difference_cents": 500, "status": "closed" } }
```

### `POST /api/sync` — bulk upsert for the offline outbox

```json
{ "invoices": [{ "...same shape as POST /api/invoices..." }],
  "returns": [{ "...same shape as POST /api/returns..." }] }
```

Response: per-item results — `{ key, kind, status: "created" | "deduped" | "error", id?, error? }`.
One bad item never fails the whole batch.

### `GET /api/reports/daily?date=YYYY-MM-DD`

```json
{ "date": "2026-11-29", "sales_cents": 23700, "profit_cents": 3200,
  "profit_margin_percent": 13.5, "returns_cents": 10600, "invoices_count": 4,
  "top_products": [{ "name": "أرز بسمتي 1كجم", "qty": 2, "total_cents": 14400 }],
  "sales_by_hour": [{ "hour": "03", "total_cents": 23700, "count": 4 }] }
```

Profit is computed from current product cost (a documented approximation —
per-sale cost snapshots would be more exact); approved returns subtract
their profit back out. `GET /api/reports/dashboard` adds today's stats,
the low-stock list, and the open shift.

### Socket.IO

- Client emits `join` with `{ token, room }`. Room `shift:<id>` gets
  `sale:created` and `shift:updated`; room `admin` (manager only) gets
  everything, including `return:approved` and `sale:voided`.

## 4. Offline — how it works

This is the core reliability feature, and the one to talk about in interviews:

1. **Catalog** is cached in IndexedDB (`posdb`) on every successful load.
   With no connection the POS still searches and sells from the cache.
2. **Placing a sale offline:** `fetch` throws (`TypeError`) → the sale
   payload goes to an **outbox queue** (`localStorage`, `pos_outbox_v1`)
   with a `crypto.randomUUID()` **idempotency key**, and the cart is cleared.
   The UI says plainly the sale is saved and will send automatically.
3. **Sync:** on `window 'online'`, on page load, and every 10s while entries
   are due — `POST /api/sync` with exponential backoff on the client side.
4. **Idempotency:** the retry sends the *same* key. The server returns the
   original invoice (`200`, `deduped: true`) instead of creating a duplicate —
   so a dropped connection can never double-charge or double-decrement stock.
5. **Permanent failure:** a `400` from sync (e.g. an item became unavailable
   while offline) is *not* retried — the entry is dropped from the queue and
   the UI tells the user; network errors are retried.

The barcode scanner is a USB keyboard wedge: fast keystrokes + Enter. The
POS input handles that, plus manual entry and product search.

## 5. Phases — what was built, in order

| Phase | What | Test it |
|---|---|---|
| **P0** Setup | `package.json`, `schema.sql`, `src/db.js`, `src/seed.js` (10 permissions, 2 users, 20 products), `src/auth.js` (scrypt + sessions + RBAC) | `npm install && npm start` — server starts, `data/pos.db` created |
| **P1** Products | `GET/POST/PATCH/DELETE /api/products`, barcode lookup, products page | `curl localhost:3000/api/products?barcode=6223001010018` |
| **P2** POS sale | Cart → invoice → stock decrement → change, POS screen, barcode input, hold sale, receipt | Log in as cashier, scan a barcode, complete a cash sale |
| **P3** Returns | Pending return → manager approve/reject → stock restore + refund | Create a return, approve it, watch stock come back |
| **P4** Shifts | Open/close, cash reconciliation, shifts page | Open with 10000, sell, close with counted cash, check the difference |
| **P5** Offline + realtime | Outbox + `POST /api/sync`, Socket.IO rooms (`shift:<id>`, `admin`) | Go offline in DevTools, sell, go back online, watch it sync |
| **P6** Reports + portfolio | Daily/dashboard reports, reports page, this README, `.gitignore`, MIT `LICENSE`, `test/verify.js` | `npm run verify` — 31 checks |

`npm run verify` covers: auth + RBAC (8 checks), products + barcode (3),
sale flow (5), returns (3), void (1), shifts (3), sync (2), realtime (1),
reports + pages + users + logout (5). **31/31 pass.**

## 6. Project structure

```
pos-system/
├── README.md            # this file (design doc + portfolio guide)
├── LICENSE              # MIT
├── package.json         # start / dev / seed / verify scripts
├── schema.sql           # all tables + indexes
├── src/
│   ├── server.js        # Express + Socket.IO, all endpoints
│   ├── db.js            # node:sqlite setup + transaction() helper
│   ├── auth.js          # scrypt hashing, sessions, RBAC middleware
│   └── seed.js          # permissions, demo users, 20 products
├── public/
│   ├── index.html       # login + POS screen
│   ├── app.js           # cart, barcode, offline outbox, socket client
│   ├── manage.html      # products / returns / shifts / reports
│   ├── manage.js        # management pages
│   └── styles.css       # RTL theme, no framework
└── test/
    └── verify.js        # 31 automated end-to-end checks
```

## 7. Deploy (Render — free tier)

1. Create a Web Service from the repo. Build command: `npm install`.
   Start command: `npm start`. Set the port from the `PORT` env var (the
   server already reads it).
2. Attach a **Persistent Disk** mounted at `/data` and set an env var so the
   SQLite file lives there — otherwise deploys wipe the database. (On
   Railway the same applies to volumes.)
3. The service serves the API **and** the frontend on one URL — nothing else
   to deploy. When traffic grows, move the DB to PostgreSQL (see §2).

## 8. Portfolio — how to present it

**Screenshots to take (in order):**
1. POS screen with a scanned product in the cart and the change calculator.
2. Receipt view after a completed sale.
3. Products page with a low-stock badge.
4. Returns page: a pending return, then the manager approval.
5. Shift close: expected vs actual cash with the difference shown.
6. Reports dashboard: today's sales/profit, sales-by-hour, top products.

**Demo video (60–90s) outline:**
- 0:00–0:10 — the problem: a small shop sells on paper, loses track of stock and cash.
- 0:10–0:30 — cashier flow: scan barcode → cart → cash payment → change → receipt.
- 0:30–0:50 — go offline in DevTools, make a sale, go back online, watch it sync.
- 0:50–1:10 — manager approves a return; stock comes back; shift closes with the cash difference.
- 1:10–1:30 — dashboard: revenue, profit, top products, low stock. End card: stack + repo link.

**Interview talking points (the decisions that show engineering judgment):**
- **Idempotency:** retries after a dropped connection return the original invoice instead of a duplicate — the key is generated client-side and unique in the DB; the sync endpoint reports per-item `created | deduped | error`.
- **Offline-first POS:** IndexedDB catalog + localStorage outbox with exponential backoff; 400s are terminal (item unavailable), network errors retry.
- **RBAC:** 10 permission codes in the database, enforced server-side on every endpoint; the UI only hides what the role cannot use. Sessions are revocable server-side (unlike JWT).
- **Cash reconciliation:** expected cash is derived from opening + cash sales − refunds inside the shift window; the difference is recorded, never absorbed.
- **Stock audit trail:** every stock change writes a `stock_movements` row, so any quantity is explainable from history.
- **Integer-cents money:** totals are computed server-side from DB prices; the client never decides what a sale costs. Discounts above 10% need a manager permission.
- **The timestamp lesson:** shift-window math first used second-precision timestamps, and a refund approved in the same second a shift opened was counted in the wrong shift — all timestamps now carry milliseconds.

## 9. Out of scope (deliberately)

Online payment processing, multi-branch support, supplier/purchase orders,
barcode label printing, and push notifications. Each is a real feature with
real cost; the MVP proves the full sales loop end to end without them.
