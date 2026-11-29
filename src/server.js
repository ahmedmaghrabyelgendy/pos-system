// POS server: Express + Socket.IO, SQLite via node:sqlite.
// All money in integer cents. All totals are computed server-side from DB
// prices — the client never decides what a sale costs.
const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
const { db, transaction } = require('./db');
const auth = require('./auth');
const { seedIfEmpty } = require('./seed');

seedIfEmpty();

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const PORT = process.env.PORT || 3000;
const MAX_DISCOUNT_RATE = 0.10; // discounts above 10% need discounts.override

app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'public')));

// ---------- helpers ----------
function todayStr() { return new Date().toISOString().slice(0, 10); }

function badRequest(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

function openShift() {
  return db.prepare("SELECT * FROM shifts WHERE status = 'open' ORDER BY id DESC LIMIT 1").get() || null;
}

function nextInvoiceNo() {
  const day = todayStr().replace(/-/g, '');
  const n = db.prepare('SELECT COUNT(*) c FROM invoices WHERE substr(created_at, 1, 10) = ?')
    .get(todayStr()).c + 1;
  return `INV-${day}-${String(n).padStart(4, '0')}`;
}

function fullInvoice(id) {
  const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(id);
  if (!inv) return null;
  inv.items = db.prepare(
    `SELECT ii.*, p.name, p.barcode,
            COALESCE((SELECT SUM(quantity) FROM returns r
                      WHERE r.invoice_id = ii.invoice_id AND r.product_id = ii.product_id
                        AND r.status IN ('pending', 'approved')), 0) AS returned_qty
     FROM invoice_items ii JOIN products p ON p.id = ii.product_id
     WHERE ii.invoice_id = ?`
  ).all(id);
  return inv;
}

// Core sale logic, shared by POST /api/invoices and POST /api/sync.
// Idempotency: the same key always returns the original invoice, so a
// retried request (dropped connection, outbox re-sync) can never double
// charge or double decrement stock.
function createInvoice(data, cashierId, canOverrideDiscount) {
  const { items, discount_cents = 0, payment_method = 'cash', paid_cents = 0, idempotency_key } = data;
  if (!idempotency_key) throw badRequest('idempotency_key مطلوب');
  const existing = db.prepare('SELECT id FROM invoices WHERE idempotency_key = ?').get(idempotency_key);
  if (existing) return { invoice: fullInvoice(existing.id), deduped: true };
  if (!Array.isArray(items) || items.length === 0) throw badRequest('الفاتورة فارغة');
  if (!['cash', 'card'].includes(payment_method)) throw badRequest('طريقة دفع غير صحيحة');

  // Resolve every line from the DB (never trust client prices).
  let subtotal = 0;
  const lines = [];
  for (const it of items) {
    const qty = Number(it.quantity);
    if (!Number.isInteger(qty) || qty < 1 || qty > 999) throw badRequest('كمية غير صحيحة');
    const p = it.product_id
      ? db.prepare('SELECT * FROM products WHERE id = ? AND is_active = 1').get(it.product_id)
      : db.prepare('SELECT * FROM products WHERE barcode = ? AND is_active = 1').get(it.barcode);
    if (!p) throw badRequest(`منتج غير موجود: ${it.product_id || it.barcode}`);
    if (p.stock_qty < qty) throw badRequest(`المخزون غير كافٍ: ${p.name} (المتاح ${p.stock_qty})`);
    subtotal += p.price_cents * qty;
    lines.push({ product: p, quantity: qty });
  }

  const discount = Number(discount_cents) || 0;
  if (discount < 0 || discount > subtotal) throw badRequest('خصم غير صحيح');
  if (discount > subtotal * MAX_DISCOUNT_RATE && !canOverrideDiscount) {
    throw badRequest('الخصم أكبر من 10% ويحتاج موافقة مدير');
  }
  const total = subtotal - discount;
  const paid = payment_method === 'card' ? total : (Number(paid_cents) || 0);
  if (payment_method === 'cash' && paid < total) throw badRequest('المبلغ المدفوع أقل من الإجمالي');
  const change = payment_method === 'cash' ? paid - total : 0;

  const shift = openShift();
  const invoiceId = transaction(() => {
    const r = db.prepare(
      `INSERT INTO invoices (invoice_no, shift_id, cashier_id, subtotal_cents, discount_cents,
        tax_cents, total_cents, paid_cents, change_cents, payment_method, idempotency_key, sync_status)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, 'synced')`
    ).run(nextInvoiceNo(), shift ? shift.id : null, cashierId, subtotal, discount,
      total, paid, change, payment_method, idempotency_key);
    const insItem = db.prepare(
      'INSERT INTO invoice_items (invoice_id, product_id, quantity, unit_price_cents, line_total_cents) VALUES (?, ?, ?, ?, ?)');
    const decStock = db.prepare('UPDATE products SET stock_qty = stock_qty - ? WHERE id = ?');
    const insMove = db.prepare(
      "INSERT INTO stock_movements (product_id, change_qty, reason, ref_id) VALUES (?, ?, 'sale', ?)");
    for (const l of lines) {
      insItem.run(r.lastInsertRowid, l.product.id, l.quantity, l.product.price_cents,
        l.product.price_cents * l.quantity);
      decStock.run(l.quantity, l.product.id);
      insMove.run(l.product.id, -l.quantity, r.lastInsertRowid);
    }
    return r.lastInsertRowid;
  });

  const invoice = fullInvoice(invoiceId);
  if (shift) io.to(`shift:${shift.id}`).emit('sale:created', invoice);
  io.to('admin').emit('sale:created', invoice);
  return { invoice, deduped: false };
}

// Core return logic, shared by POST /api/returns and POST /api/sync.
function createReturn(data, cashierId) {
  const { invoice_id, product_id, quantity, reason = '', idempotency_key } = data;
  if (!idempotency_key) throw badRequest('idempotency_key مطلوب');
  const existing = db.prepare('SELECT * FROM returns WHERE idempotency_key = ?').get(idempotency_key);
  if (existing) return { ret: existing, deduped: true };
  const qty = Number(quantity);
  if (!Number.isInteger(qty) || qty < 1) throw badRequest('كمية غير صحيحة');
  const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoice_id);
  if (!inv) throw badRequest('فاتورة غير موجودة');
  if (inv.status === 'void') throw badRequest('الفاتورة ملغاة');
  const item = db.prepare(
    'SELECT * FROM invoice_items WHERE invoice_id = ? AND product_id = ?').get(invoice_id, product_id);
  if (!item) throw badRequest('المنتج غير موجود في الفاتورة');
  const already = db.prepare(
    `SELECT COALESCE(SUM(quantity), 0) s FROM returns
     WHERE invoice_id = ? AND product_id = ? AND status IN ('pending', 'approved')`)
    .get(invoice_id, product_id).s;
  if (qty > item.quantity - already) {
    throw badRequest(`الكمية تتجاوز المباع (المتبقي ${item.quantity - already})`);
  }
  const refund = item.unit_price_cents * qty;
  const r = db.prepare(
    `INSERT INTO returns (invoice_id, product_id, quantity, reason, refund_cents,
       cashier_id, idempotency_key, sync_status)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'synced')`
  ).run(invoice_id, product_id, qty, reason, refund, cashierId, idempotency_key);
  return { ret: db.prepare('SELECT * FROM returns WHERE id = ?').get(r.lastInsertRowid), deduped: false };
}

// ---------- auth ----------
app.get('/api/health', (req, res) => res.json({ ok: true }));

app.post('/api/auth/login', (req, res) => {
  const { username, password } = req.body || {};
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  if (!user || !user.is_active || !auth.verifyPassword(password || '', user.password_hash)) {
    return res.status(401).json({ error: 'بيانات الدخول غير صحيحة' });
  }
  const token = auth.createSession(user.id);
  res.json({ token, user: { id: user.id, name: user.name, username: user.username, role: user.role } });
});

app.post('/api/auth/logout', auth.authMiddleware, (req, res) => {
  auth.deleteSession(req.headers.authorization.slice(7));
  res.json({ ok: true });
});

app.get('/api/auth/me', auth.authMiddleware, (req, res) => res.json({ user: req.user }));

// ---------- products ----------
app.get('/api/products', auth.authMiddleware, (req, res) => {
  const { search = '', barcode = '', category = '' } = req.query;
  let sql = 'SELECT * FROM products WHERE is_active = 1';
  const params = [];
  if (barcode) { sql += ' AND barcode = ?'; params.push(barcode); }
  if (category) { sql += ' AND category = ?'; params.push(category); }
  if (search) { sql += ' AND name LIKE ?'; params.push(`%${search}%`); }
  sql += ' ORDER BY category, name';
  const rows = db.prepare(sql).all(...params);
  res.json({ products: rows.map((p) => ({ ...p, low_stock: p.stock_qty <= p.min_stock })) });
});

app.post('/api/products', auth.authMiddleware, auth.requirePerm('products.manage'), (req, res) => {
  const { barcode, name, category = 'عام', cost_cents = 0, price_cents = 0, stock_qty = 0, min_stock = 0 } = req.body || {};
  if (!name) return res.status(400).json({ error: 'اسم المنتج مطلوب' });
  try {
    const r = db.prepare(
      `INSERT INTO products (barcode, name, category, cost_cents, price_cents, stock_qty, min_stock)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(barcode || null, name, category, cost_cents, price_cents, stock_qty, min_stock);
    res.status(201).json({ product: db.prepare('SELECT * FROM products WHERE id = ?').get(r.lastInsertRowid) });
  } catch (e) {
    res.status(400).json({ error: 'الباركود موجود من قبل' });
  }
});

app.patch('/api/products/:id', auth.authMiddleware, auth.requirePerm('products.manage'), (req, res) => {
  const allowed = ['name', 'category', 'cost_cents', 'price_cents', 'stock_qty', 'min_stock', 'barcode'];
  const sets = [];
  const params = [];
  for (const key of allowed) {
    if (req.body[key] !== undefined) { sets.push(`${key} = ?`); params.push(req.body[key]); }
  }
  if (!sets.length) return res.status(400).json({ error: 'لا توجد حقول للتعديل' });
  sets.push("updated_at = strftime('%Y-%m-%d %H:%M:%f', 'now')");
  db.prepare(`UPDATE products SET ${sets.join(', ')} WHERE id = ?`).run(...params, req.params.id);
  res.json({ product: db.prepare('SELECT * FROM products WHERE id = ?').get(req.params.id) });
});

app.delete('/api/products/:id', auth.authMiddleware, auth.requirePerm('products.manage'), (req, res) => {
  db.prepare('UPDATE products SET is_active = 0 WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

// ---------- invoices ----------
app.post('/api/invoices', auth.authMiddleware, auth.requirePerm('pos.sell'), (req, res, next) => {
  try {
    const canOverride = !!db.prepare(
      'SELECT 1 FROM role_permissions WHERE role = ? AND permission_code = ?'
    ).get(req.user.role, 'discounts.override');
    const { invoice, deduped } = createInvoice(req.body || {}, req.user.id, canOverride);
    res.status(deduped ? 200 : 201).json({ invoice, deduped });
  } catch (e) { next(e); }
});

app.get('/api/invoices/:id', auth.authMiddleware, (req, res) => {
  const inv = fullInvoice(req.params.id);
  if (!inv) return res.status(404).json({ error: 'فاتورة غير موجودة' });
  res.json({ invoice: inv });
});

app.get('/api/invoices', auth.authMiddleware, (req, res) => {
  const { shift_id = '', limit = 50 } = req.query;
  let sql = 'SELECT * FROM invoices';
  const params = [];
  if (shift_id) { sql += ' WHERE shift_id = ?'; params.push(shift_id); }
  sql += ' ORDER BY id DESC LIMIT ?';
  params.push(Math.max(1, Math.min(200, Number(limit) || 50)));
  res.json({ invoices: db.prepare(sql).all(...params) });
});

app.post('/api/invoices/:id/void', auth.authMiddleware, auth.requirePerm('invoices.void'), (req, res, next) => {
  try {
    const inv = fullInvoice(req.params.id);
    if (!inv) return res.status(404).json({ error: 'فاتورة غير موجودة' });
    if (inv.status === 'void') return res.status(400).json({ error: 'الفاتورة ملغاة بالفعل' });
    transaction(() => {
      db.prepare("UPDATE invoices SET status = 'void' WHERE id = ?").run(inv.id);
      const restock = db.prepare('UPDATE products SET stock_qty = stock_qty + ? WHERE id = ?');
      const insMove = db.prepare(
        "INSERT INTO stock_movements (product_id, change_qty, reason, ref_id) VALUES (?, ?, 'void', ?)");
      for (const it of inv.items) {
        restock.run(it.quantity, it.product_id);
        insMove.run(it.product_id, it.quantity, inv.id);
      }
    });
    io.to('admin').emit('sale:voided', { invoice_id: inv.id });
    res.json({ invoice: fullInvoice(inv.id) });
  } catch (e) { next(e); }
});

// ---------- returns ----------
app.post('/api/returns', auth.authMiddleware, auth.requirePerm('returns.create'), (req, res, next) => {
  try {
    const { ret, deduped } = createReturn(req.body || {}, req.user.id);
    res.status(deduped ? 200 : 201).json({ return: ret, deduped });
  } catch (e) { next(e); }
});

app.get('/api/returns', auth.authMiddleware, (req, res) => {
  const { status = '' } = req.query;
  let sql = `SELECT r.*, p.name AS product_name, i.invoice_no
             FROM returns r JOIN products p ON p.id = r.product_id
             JOIN invoices i ON i.id = r.invoice_id`;
  const params = [];
  if (status) { sql += ' WHERE r.status = ?'; params.push(status); }
  sql += ' ORDER BY r.id DESC LIMIT 100';
  res.json({ returns: db.prepare(sql).all(...params) });
});

app.post('/api/returns/:id/approve', auth.authMiddleware, auth.requirePerm('returns.approve'), (req, res, next) => {
  try {
    const ret = db.prepare('SELECT * FROM returns WHERE id = ?').get(req.params.id);
    if (!ret) return res.status(404).json({ error: 'مرتجع غير موجود' });
    if (ret.status !== 'pending') return res.status(400).json({ error: 'المرتجع ليس قيد الانتظار' });
    transaction(() => {
      db.prepare("UPDATE returns SET status = 'approved', approved_by = ? WHERE id = ?")
        .run(req.user.id, ret.id);
      db.prepare('UPDATE products SET stock_qty = stock_qty + ? WHERE id = ?')
        .run(ret.quantity, ret.product_id);
      db.prepare("INSERT INTO stock_movements (product_id, change_qty, reason, ref_id) VALUES (?, ?, 'return', ?)")
        .run(ret.product_id, ret.quantity, ret.id);
      db.prepare("UPDATE invoices SET status = 'partially_returned' WHERE id = ? AND status = 'completed'")
        .run(ret.invoice_id);
    });
    io.to('admin').emit('return:approved', { return_id: ret.id });
    res.json({ return: db.prepare('SELECT * FROM returns WHERE id = ?').get(ret.id) });
  } catch (e) { next(e); }
});

app.post('/api/returns/:id/reject', auth.authMiddleware, auth.requirePerm('returns.approve'), (req, res) => {
  const ret = db.prepare('SELECT * FROM returns WHERE id = ?').get(req.params.id);
  if (!ret) return res.status(404).json({ error: 'مرتجع غير موجود' });
  if (ret.status !== 'pending') return res.status(400).json({ error: 'المرتجع ليس قيد الانتظار' });
  db.prepare("UPDATE returns SET status = 'rejected', approved_by = ? WHERE id = ?")
    .run(req.user.id, ret.id);
  res.json({ return: db.prepare('SELECT * FROM returns WHERE id = ?').get(ret.id) });
});

// ---------- shifts ----------
app.post('/api/shifts/open', auth.authMiddleware, auth.requirePerm('shifts.open'), (req, res) => {
  if (openShift()) return res.status(400).json({ error: 'توجد وردية مفتوحة بالفعل' });
  const opening = Number(req.body?.opening_cash_cents) || 0;
  const r = db.prepare('INSERT INTO shifts (cashier_id, opening_cash_cents) VALUES (?, ?)')
    .run(req.user.id, opening);
  const shift = db.prepare('SELECT * FROM shifts WHERE id = ?').get(r.lastInsertRowid);
  io.to('admin').emit('shift:updated', shift);
  res.status(201).json({ shift });
});

app.get('/api/shifts/current', auth.authMiddleware, (req, res) => {
  res.json({ shift: openShift() });
});

app.get('/api/shifts', auth.authMiddleware, (req, res) => {
  res.json({ shifts: db.prepare('SELECT * FROM shifts ORDER BY id DESC LIMIT 20').all() });
});

// Closing a shift: expected cash = opening + cash sales − approved refunds
// (refunds counted by approval time inside the shift window). The difference
// is recorded, never silently absorbed.
app.post('/api/shifts/:id/close', auth.authMiddleware, auth.requirePerm('shifts.close'), (req, res, next) => {
  try {
    const shift = db.prepare('SELECT * FROM shifts WHERE id = ?').get(req.params.id);
    if (!shift) return res.status(404).json({ error: 'وردية غير موجودة' });
    if (shift.status !== 'open') return res.status(400).json({ error: 'الوردية مقفلة بالفعل' });
    const actual = Number(req.body?.actual_cash_cents);
    if (!Number.isInteger(actual) || actual < 0) throw badRequest('المبلغ الفعلي غير صحيح');
    const cashSales = db.prepare(
      `SELECT COALESCE(SUM(total_cents), 0) s FROM invoices
       WHERE shift_id = ? AND status IN ('completed', 'partially_returned') AND payment_method = 'cash'`)
      .get(shift.id).s;
    const refunds = db.prepare(
      `SELECT COALESCE(SUM(refund_cents), 0) s FROM returns
       WHERE status = 'approved' AND created_at >= ?`)
      .get(shift.opened_at).s;
    const expected = shift.opening_cash_cents + cashSales - refunds;
    const closed = transaction(() => {
      db.prepare(
        `UPDATE shifts SET status = 'closed', closed_at = strftime('%Y-%m-%d %H:%M:%f', 'now'),
           closing_cash_cents = ?, expected_cash_cents = ?, actual_cash_cents = ?,
           difference_cents = ?, closed_by = ? WHERE id = ?`
      ).run(actual, expected, actual, actual - expected, req.user.id, shift.id);
      return db.prepare('SELECT * FROM shifts WHERE id = ?').get(shift.id);
    });
    io.to('admin').emit('shift:updated', closed);
    io.to(`shift:${shift.id}`).emit('shift:updated', closed);
    res.json({ shift: closed });
  } catch (e) { next(e); }
});

// ---------- sync (offline outbox) ----------
// Bulk upsert by idempotency_key: each item reports created | deduped | error,
// so one bad item never fails the whole batch.
app.post('/api/sync', auth.authMiddleware, (req, res) => {
  const { invoices = [], returns = [] } = req.body || {};
  const canOverride = !!db.prepare(
    'SELECT 1 FROM role_permissions WHERE role = ? AND permission_code = ?'
  ).get(req.user.role, 'discounts.override');
  const results = [];
  for (const inv of invoices) {
    try {
      const { invoice, deduped } = createInvoice(inv, req.user.id, canOverride);
      results.push({ key: inv.idempotency_key, kind: 'invoice', status: deduped ? 'deduped' : 'created', id: invoice.id });
    } catch (e) {
      results.push({ key: inv.idempotency_key, kind: 'invoice', status: 'error', error: e.message });
    }
  }
  for (const ret of returns) {
    try {
      const { ret: created, deduped } = createReturn(ret, req.user.id);
      results.push({ key: ret.idempotency_key, kind: 'return', status: deduped ? 'deduped' : 'created', id: created.id });
    } catch (e) {
      results.push({ key: ret.idempotency_key, kind: 'return', status: 'error', error: e.message });
    }
  }
  res.json({ results });
});

// ---------- users (manager) ----------
app.get('/api/users', auth.authMiddleware, auth.requirePerm('users.manage'), (req, res) => {
  res.json({
    users: db.prepare('SELECT id, name, username, role, is_active, created_at FROM users ORDER BY id').all(),
  });
});

app.post('/api/users', auth.authMiddleware, auth.requirePerm('users.manage'), (req, res) => {
  const { name, username, password, role } = req.body || {};
  if (!name || !username || !password || !['cashier', 'manager'].includes(role)) {
    return res.status(400).json({ error: 'بيانات غير كاملة' });
  }
  try {
    const r = db.prepare('INSERT INTO users (name, username, password_hash, role) VALUES (?, ?, ?, ?)')
      .run(name, username, auth.hashPassword(password), role);
    res.status(201).json({ user: { id: r.lastInsertRowid, name, username, role } });
  } catch {
    res.status(400).json({ error: 'اسم المستخدم موجود من قبل' });
  }
});

// ---------- reports ----------
// Profit uses the product's current cost (a documented approximation —
// per-sale cost snapshots would be more exact). Returns subtract their
// profit back out.
function dailyStats(day) {
  const sales = db.prepare(
    `SELECT COALESCE(SUM(total_cents), 0) AS sales_cents, COUNT(*) AS invoices_count
     FROM invoices WHERE substr(created_at, 1, 10) = ? AND status IN ('completed', 'partially_returned')`
  ).get(day);
  const grossProfit = db.prepare(
    `SELECT COALESCE(SUM((ii.unit_price_cents - p.cost_cents) * ii.quantity), 0) AS profit
     FROM invoice_items ii JOIN invoices i ON i.id = ii.invoice_id
     JOIN products p ON p.id = ii.product_id
     WHERE substr(i.created_at, 1, 10) = ? AND i.status IN ('completed', 'partially_returned')`
  ).get(day).profit;
  const ret = db.prepare(
    `SELECT COALESCE(SUM(r.refund_cents), 0) AS returns_cents,
            COALESCE(SUM((ii.unit_price_cents - p.cost_cents) * r.quantity), 0) AS returns_profit
     FROM returns r JOIN invoice_items ii ON ii.invoice_id = r.invoice_id AND ii.product_id = r.product_id
     JOIN products p ON p.id = r.product_id
     WHERE r.status = 'approved' AND substr(r.created_at, 1, 10) = ?`
  ).get(day);
  const topProducts = db.prepare(
    `SELECT p.name, SUM(ii.quantity) AS qty, SUM(ii.line_total_cents) AS total_cents
     FROM invoice_items ii JOIN invoices i ON i.id = ii.invoice_id
     JOIN products p ON p.id = ii.product_id
     WHERE substr(i.created_at, 1, 10) = ? AND i.status IN ('completed', 'partially_returned')
     GROUP BY p.id ORDER BY qty DESC LIMIT 5`
  ).all(day);
  const salesByHour = db.prepare(
    `SELECT substr(created_at, 12, 2) AS hour, SUM(total_cents) AS total_cents, COUNT(*) AS count
     FROM invoices WHERE substr(created_at, 1, 10) = ? AND status IN ('completed', 'partially_returned')
     GROUP BY hour ORDER BY hour`
  ).all(day);
  // profit margin as a percentage with one decimal (0 when no sales yet)
  const profit = grossProfit - ret.returns_profit;
  return {
    date: day,
    sales_cents: sales.sales_cents,
    invoices_count: sales.invoices_count,
    profit_cents: profit,
    profit_margin_percent: sales.sales_cents > 0 ? Math.round((profit / sales.sales_cents) * 1000) / 10 : 0,
    returns_cents: ret.returns_cents,
    top_products: topProducts,
    sales_by_hour: salesByHour,
  };
}

app.get('/api/reports/daily', auth.authMiddleware, auth.requirePerm('reports.view'), (req, res) => {
  res.json(dailyStats(req.query.date || todayStr()));
});

app.get('/api/reports/dashboard', auth.authMiddleware, auth.requirePerm('reports.view'), (req, res) => {
  res.json({
    ...dailyStats(todayStr()),
    low_stock: db.prepare(
      'SELECT * FROM products WHERE is_active = 1 AND stock_qty <= min_stock ORDER BY stock_qty'
    ).all(),
    open_shift: openShift(),
  });
});

// ---------- socket.io ----------
io.on('connection', (socket) => {
  socket.on('join', ({ token, room }) => {
    if (!token || !room) return;
    const row = db.prepare(
      `SELECT u.role FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?`
    ).get(token);
    if (!row) return;
    if (room === 'admin' && row.role !== 'manager') return;
    if (room === 'admin' || room.startsWith('shift:')) socket.join(room);
  });
});

// ---------- static pages ----------
app.get('/', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'index.html')));
app.get('/manage', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'manage.html')));

// ---------- errors ----------
app.use((err, req, res, next) => {
  console.error(err);
  res.status(err.status || 500).json({ error: err.message || 'خطأ داخلي' });
});

server.listen(PORT, () => {
  console.log(`نظام الكاشير شغال على http://localhost:${PORT} — الإدارة: /manage`);
});
