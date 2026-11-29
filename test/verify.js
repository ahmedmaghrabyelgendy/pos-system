// End-to-end verification: spawns the real server on a throwaway DB and
// exercises every flow — auth, RBAC, barcode, sale, idempotency, returns,
// shifts, sync, reports, realtime, static pages. Exits non-zero on failure.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { io } = require('socket.io-client');

const ROOT = path.join(__dirname, '..');
const PORT = 3457;
const BASE = `http://127.0.0.1:${PORT}`;
const DB = path.join(ROOT, 'data', 'test-verify.db');

let passed = 0;
let failed = 0;
const failures = [];

async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    failures.push(name);
    console.log(`  ✗ ${name} — ${e.message}`);
  }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }
function eq(actual, expected, msg) {
  if (actual !== expected) throw new Error(`${msg}: expected ${expected}, got ${actual}`);
}

async function api(path, { method = 'GET', body, token } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const res = await fetch(BASE + path, {
    method, headers, body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

async function waitForHealth(proc) {
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(BASE + '/api/health');
      if (r.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('server did not start');
}

async function main() {
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(DB + suffix); } catch { /* ignore */ }
  }
  const proc = spawn('node', ['src/server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), POS_DB_PATH: DB },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  proc.stdout.on('data', (d) => { serverLog += d; });
  proc.stderr.on('data', (d) => { serverLog += d; });

  let mgrToken; let cashToken;
  let expectedSales = 0; let expectedProfit = 0; let expectedReturns = 0; let invoiceCount = 0;
  let firstInvoice; let testProduct;

  try {
    await waitForHealth(proc);
    console.log('Server up on test DB. Running checks...\n— auth & RBAC —');

    await check('health endpoint', async () => {
      const { status, json } = await api('/api/health');
      eq(status, 200, 'status'); eq(json.ok, true, 'ok');
    });
    await check('login as manager', async () => {
      const { status, json } = await api('/api/auth/login', {
        method: 'POST', body: { username: 'manager', password: '1234' },
      });
      eq(status, 200, 'status'); assert(json.token, 'token missing');
      eq(json.user.role, 'manager', 'role'); mgrToken = json.token;
    });
    await check('login as cashier', async () => {
      const { status, json } = await api('/api/auth/login', {
        method: 'POST', body: { username: 'cashier', password: '0000' },
      });
      eq(status, 200, 'status'); cashToken = json.token;
    });
    await check('wrong password rejected', async () => {
      const { status } = await api('/api/auth/login', {
        method: 'POST', body: { username: 'manager', password: 'wrong' },
      });
      eq(status, 401, 'status');
    });
    await check('no token → 401', async () => {
      const { status } = await api('/api/products');
      eq(status, 401, 'status');
    });
    await check('cashier cannot create products (403)', async () => {
      const { status } = await api('/api/products', {
        method: 'POST', token: cashToken, body: { name: 'x', price_cents: 100 },
      });
      eq(status, 403, 'status');
    });
    await check('cashier cannot open a shift (403)', async () => {
      const { status } = await api('/api/shifts/open', {
        method: 'POST', token: cashToken, body: { opening_cash_cents: 0 },
      });
      eq(status, 403, 'status');
    });

    console.log('— products & barcode —');
    await check('manager creates a product', async () => {
      const { status, json } = await api('/api/products', {
        method: 'POST', token: mgrToken,
        body: { barcode: '6229990000001', name: 'منتج اختبار', category: 'اختبار', cost_cents: 3000, price_cents: 5000, stock_qty: 10, min_stock: 2 },
      });
      eq(status, 201, 'status'); testProduct = json.product;
      assert(testProduct.id, 'no id');
    });
    await check('barcode lookup finds seeded rice', async () => {
      const { status, json } = await api('/api/products?barcode=6223001010018', { token: cashToken });
      eq(status, 200, 'status'); eq(json.products.length, 1, 'count');
      eq(json.products[0].name, 'أرز بسمتي 1كجم', 'name');
    });
    await check('search finds products', async () => {
      const { json } = await api('/api/products?search=شاي', { token: cashToken });
      assert(json.products.length >= 1, 'no results');
    });

    console.log('— sale flow —');
    let rice; let sugar;
    await check('full sale: totals, change, stock decrement', async () => {
      const { json: cat } = await api('/api/products', { token: cashToken });
      rice = cat.products.find((p) => p.barcode === '6223001010018');
      sugar = cat.products.find((p) => p.barcode === '6223001010025');
      const { status, json } = await api('/api/invoices', {
        method: 'POST', token: cashToken,
        body: {
          items: [{ product_id: rice.id, quantity: 2 }, { product_id: sugar.id, quantity: 1 }],
          discount_cents: 0, payment_method: 'cash', paid_cents: 20000,
          idempotency_key: 'verify-sale-1',
        },
      });
      eq(status, 201, 'status');
      firstInvoice = json.invoice;
      eq(firstInvoice.subtotal_cents, 17900, 'subtotal'); // 2×7200 + 3500
      eq(firstInvoice.total_cents, 17900, 'total');
      eq(firstInvoice.change_cents, 2100, 'change');
      assert(/^INV-\d{8}-\d{4}$/.test(firstInvoice.invoice_no), 'invoice_no format');
      const { json: cat2 } = await api('/api/products', { token: cashToken });
      eq(cat2.products.find((p) => p.id === rice.id).stock_qty, 38, 'rice stock');
      eq(cat2.products.find((p) => p.id === sugar.id).stock_qty, 59, 'sugar stock');
      expectedSales += 17900; expectedProfit += 4100; invoiceCount += 1; // (7200-5500)*2 + (3500-2800)
    });
    await check('stock_movements written for the sale', async () => {
      const tdb = new DatabaseSync(DB, { readOnly: true });
      const rows = tdb.prepare(
        "SELECT * FROM stock_movements WHERE ref_id = ? AND reason = 'sale'").all(firstInvoice.id);
      tdb.close();
      eq(rows.length, 2, 'movement rows');
      eq(rows.reduce((s, r) => s + r.change_qty, 0), -3, 'total change');
    });
    await check('idempotent retry returns the same invoice, stock untouched', async () => {
      const { status, json } = await api('/api/invoices', {
        method: 'POST', token: cashToken,
        body: {
          items: [{ product_id: rice.id, quantity: 2 }],
          payment_method: 'cash', paid_cents: 20000, idempotency_key: 'verify-sale-1',
        },
      });
      eq(status, 200, 'status'); eq(json.deduped, true, 'deduped');
      eq(json.invoice.id, firstInvoice.id, 'same id');
      const { json: cat } = await api('/api/products', { token: cashToken });
      eq(cat.products.find((p) => p.id === rice.id).stock_qty, 38, 'rice stock unchanged');
    });
    await check('insufficient stock → 400', async () => {
      const { status } = await api('/api/invoices', {
        method: 'POST', token: cashToken,
        body: { items: [{ product_id: rice.id, quantity: 100 }], payment_method: 'cash', paid_cents: 999999, idempotency_key: 'verify-sale-stock' },
      });
      eq(status, 400, 'status');
    });
    await check('discount above 10% by cashier → 400', async () => {
      const { status } = await api('/api/invoices', {
        method: 'POST', token: cashToken,
        body: {
          items: [{ product_id: rice.id, quantity: 1 }], discount_cents: 1000,
          payment_method: 'cash', paid_cents: 6200, idempotency_key: 'verify-sale-disc',
        },
      });
      eq(status, 400, 'status');
    });

    console.log('— returns —');
    let retId;
    await check('cashier creates a pending return', async () => {
      const { status, json } = await api('/api/returns', {
        method: 'POST', token: cashToken,
        body: { invoice_id: firstInvoice.id, product_id: rice.id, quantity: 1, reason: 'تالف', idempotency_key: 'verify-ret-1' },
      });
      eq(status, 201, 'status'); eq(json.return.status, 'pending', 'status');
      eq(json.return.refund_cents, 7200, 'refund'); retId = json.return.id;
    });
    await check('cashier cannot approve a return (403)', async () => {
      const { status } = await api(`/api/returns/${retId}/approve`, { method: 'POST', token: cashToken });
      eq(status, 403, 'status');
    });
    await check('manager approves: stock restored, refund recorded', async () => {
      const { status, json } = await api(`/api/returns/${retId}/approve`, { method: 'POST', token: mgrToken });
      eq(status, 200, 'status'); eq(json.return.status, 'approved', 'status');
      const { json: cat } = await api('/api/products', { token: cashToken });
      eq(cat.products.find((p) => p.id === rice.id).stock_qty, 39, 'rice stock restored');
      const { json: inv } = await api(`/api/invoices/${firstInvoice.id}`, { token: mgrToken });
      eq(inv.invoice.status, 'partially_returned', 'invoice status');
      expectedProfit -= 1700; expectedReturns += 7200; // (7200-5500)*1
    });

    console.log('— void —');
    await check('manager voids an invoice, stock restored', async () => {
      const { json: sale } = await api('/api/invoices', {
        method: 'POST', token: cashToken,
        body: { items: [{ product_id: sugar.id, quantity: 1 }], payment_method: 'cash', paid_cents: 3500, idempotency_key: 'verify-void-1' },
      });
      const { status } = await api(`/api/invoices/${sale.invoice.id}/void`, { method: 'POST', token: cashToken });
      eq(status, 403, 'cashier void forbidden');
      const v = await api(`/api/invoices/${sale.invoice.id}/void`, { method: 'POST', token: mgrToken });
      eq(v.status, 200, 'manager void status');
      eq(v.json.invoice.status, 'void', 'voided');
      const { json: cat } = await api('/api/products', { token: cashToken });
      eq(cat.products.find((p) => p.id === sugar.id).stock_qty, 59, 'sugar stock restored');
    });

    console.log('— shifts —');
    let shiftId;
    await check('manager opens a shift', async () => {
      const { status, json } = await api('/api/shifts/open', {
        method: 'POST', token: mgrToken, body: { opening_cash_cents: 10000 },
      });
      eq(status, 201, 'status'); shiftId = json.shift.id;
      const dup = await api('/api/shifts/open', {
        method: 'POST', token: mgrToken, body: { opening_cash_cents: 0 },
      });
      eq(dup.status, 400, 'second open rejected');
    });
    await check('sale inside the shift attaches to it', async () => {
      const { json: cat } = await api('/api/products', { token: cashToken });
      const water = cat.products.find((p) => p.barcode === '6223001010186');
      const { json } = await api('/api/invoices', {
        method: 'POST', token: cashToken,
        body: { items: [{ product_id: water.id, quantity: 1 }], payment_method: 'cash', paid_cents: 1000, idempotency_key: 'verify-shift-sale' },
      });
      eq(json.invoice.shift_id, shiftId, 'shift attached');
      eq(json.invoice.change_cents, 100, 'change');
      expectedSales += 900; expectedProfit += 300; invoiceCount += 1;
      const { json: list } = await api(`/api/invoices?shift_id=${shiftId}`, { token: mgrToken });
      assert(list.invoices.some((i) => i.id === json.invoice.id), 'sale listed under shift');
    });
    await check('close shift: expected cash + difference math', async () => {
      // expected = 10000 opening + 900 cash sale − 0 refunds in window = 10900
      const { status, json } = await api(`/api/shifts/${shiftId}/close`, {
        method: 'POST', token: mgrToken, body: { actual_cash_cents: 11400 },
      });
      eq(status, 200, 'status');
      eq(json.shift.expected_cash_cents, 10900, 'expected');
      eq(json.shift.actual_cash_cents, 11400, 'actual');
      eq(json.shift.difference_cents, 500, 'difference');
      const { json: cur } = await api('/api/shifts/current', { token: mgrToken });
      eq(cur.shift, null, 'no open shift');
    });

    console.log('— sync (offline outbox) —');
    await check('sync dedupes a known key and creates a new invoice', async () => {
      const { json: cat } = await api('/api/products', { token: cashToken });
      const tea = cat.products.find((p) => p.barcode === '6223001010063');
      const { status, json } = await api('/api/sync', {
        method: 'POST', token: cashToken,
        body: {
          invoices: [
            { items: [{ product_id: rice.id, quantity: 1 }], payment_method: 'cash', paid_cents: 7200, idempotency_key: 'verify-sale-1' },
            { items: [{ product_id: tea.id, quantity: 1 }], payment_method: 'cash', paid_cents: 3400, idempotency_key: 'verify-sync-1' },
          ],
          returns: [],
        },
      });
      eq(status, 200, 'status');
      eq(json.results[0].status, 'deduped', 'first deduped');
      eq(json.results[1].status, 'created', 'second created');
      expectedSales += 3400; expectedProfit += 900; invoiceCount += 1;
      const { json: cat2 } = await api('/api/products', { token: cashToken });
      eq(cat2.products.find((p) => p.id === tea.id).stock_qty, 44, 'tea stock decremented');
    });
    await check('sync can create a return, then manager approves it', async () => {
      const { json: list } = await api('/api/invoices?limit=5', { token: mgrToken });
      const teaInv = list.invoices.find((i) => i.idempotency_key === 'verify-sync-1');
      const { json: cat } = await api('/api/products', { token: cashToken });
      const tea = cat.products.find((p) => p.barcode === '6223001010063');
      const { json } = await api('/api/sync', {
        method: 'POST', token: cashToken,
        body: { invoices: [], returns: [{ invoice_id: teaInv.id, product_id: tea.id, quantity: 1, reason: 'زبون غيّر رأيه', idempotency_key: 'verify-sync-ret-1' }] },
      });
      eq(json.results[0].status, 'created', 'return created via sync');
      const { status } = await api(`/api/returns/${json.results[0].id}/approve`, { method: 'POST', token: mgrToken });
      eq(status, 200, 'approve status');
      expectedProfit -= 900; expectedReturns += 3400;
    });

    console.log('— realtime —');
    await check('socket admin room receives sale:created live', async () => {
      const socket = io(BASE, { transports: ['websocket'] });
      await new Promise((resolve, reject) => {
        socket.on('connect', resolve);
        socket.on('connect_error', reject);
        setTimeout(() => reject(new Error('socket connect timeout')), 5000);
      });
      socket.emit('join', { token: mgrToken, room: 'admin' });
      const got = new Promise((resolve, reject) => {
        socket.on('sale:created', (inv) => resolve(inv));
        setTimeout(() => reject(new Error('no sale:created event')), 5000);
      });
      const { json: cat } = await api('/api/products', { token: cashToken });
      const biscuit = cat.products.find((p) => p.barcode === '6223001010209');
      const { json: sale } = await api('/api/invoices', {
        method: 'POST', token: cashToken,
        body: { items: [{ product_id: biscuit.id, quantity: 1 }], payment_method: 'cash', paid_cents: 1500, idempotency_key: 'verify-socket-1' },
      });
      const eventInv = await got;
      eq(eventInv.invoice_no, sale.invoice.invoice_no, 'event invoice matches');
      socket.disconnect();
      expectedSales += 1500; expectedProfit += 500; invoiceCount += 1;
    });

    console.log('— reports & pages —');
    await check('daily report math matches created data', async () => {
      const { status, json } = await api('/api/reports/daily', { token: mgrToken });
      eq(status, 200, 'status');
      eq(json.sales_cents, expectedSales, 'sales');
      eq(json.profit_cents, expectedProfit, 'profit');
      eq(json.profit_margin_percent, Math.round((expectedProfit / expectedSales) * 1000) / 10, 'margin');
      eq(json.returns_cents, expectedReturns, 'returns');
      eq(json.invoices_count, invoiceCount, 'invoice count');
      assert(json.top_products.length >= 1, 'top products empty');
      eq(json.top_products[0].name, 'أرز بسمتي 1كجم', 'top product');
      const hourSum = json.sales_by_hour.reduce((s, h) => s + h.total_cents, 0);
      eq(hourSum, expectedSales, 'hourly sum');
    });
    await check('dashboard returns stats + low stock + no open shift', async () => {
      const { status, json } = await api('/api/reports/dashboard', { token: mgrToken });
      eq(status, 200, 'status');
      eq(json.sales_cents, expectedSales, 'sales');
      assert(Array.isArray(json.low_stock), 'low_stock not an array');
      eq(json.open_shift, null, 'no open shift');
    });
    await check('cashier cannot view reports (403)', async () => {
      const { status } = await api('/api/reports/dashboard', { token: cashToken });
      eq(status, 403, 'status');
    });
    await check('static pages serve HTML', async () => {
      const home = await fetch(BASE + '/');
      eq(home.status, 200, 'home status');
      assert((await home.text()).includes('نظام الكاشير'), 'home content');
      const mgmt = await fetch(BASE + '/manage');
      eq(mgmt.status, 200, 'manage status');
      assert((await mgmt.text()).includes('إدارة المحل'), 'manage content');
    });
    await check('users list is manager-only', async () => {
      const { status, json } = await api('/api/users', { token: mgrToken });
      eq(status, 200, 'manager status'); eq(json.users.length, 2, 'user count');
      const c = await api('/api/users', { token: cashToken });
      eq(c.status, 403, 'cashier status');
    });
    await check('logout invalidates the token', async () => {
      const { status } = await api('/api/auth/logout', { method: 'POST', token: mgrToken });
      eq(status, 200, 'logout status');
      const me = await api('/api/auth/me', { token: mgrToken });
      eq(me.status, 401, 'me after logout');
    });
  } finally {
    proc.kill();
  }

  console.log(`\n${passed} passed, ${failed} failed.`);
  if (failed) {
    console.log('Failures:', failures.join(', '));
    if (serverLog) console.log('--- server log ---\n' + serverLog.slice(-3000));
  }
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(DB + suffix); } catch { /* ignore */ }
  }
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error('verify crashed:', e); process.exit(1); });
