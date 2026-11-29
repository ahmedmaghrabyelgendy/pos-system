// Management pages: products, returns, shifts, reports.
// The server enforces every permission — the UI only hides what the role
// cannot use (a cashier never sees product/shift/report tabs).
const $ = (id) => document.getElementById(id);
const fmt = (cents) => (cents / 100).toFixed(2) + ' جنيه';

let token = localStorage.getItem('pos_token') || null;
let user = JSON.parse(localStorage.getItem('pos_user') || 'null');
let socket = null;

async function api(path, { method = 'GET', body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const res = await fetch(path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || ('خطأ ' + res.status));
  return json;
}

function showView() {
  const loggedIn = !!token && !!user;
  $('loginView').classList.toggle('hidden', loggedIn);
  $('manageView').classList.toggle('hidden', !loggedIn);
  if (!loggedIn) return;
  $('userBadge').textContent = `${user.name} (${user.role === 'manager' ? 'مدير' : 'كاشير'})`;
  // Cashier: returns only.
  const isManager = user.role === 'manager';
  document.querySelectorAll('.tab').forEach((t) => {
    const show = t.dataset.tab === 'returns' || isManager;
    t.style.display = show ? '' : 'none';
  });
  if (!isManager) switchTab('returns');
  loadProducts();
  loadReturns();
  loadShifts();
  if (isManager) loadReports();
  connectSocket();
}

$('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('loginError').textContent = '';
  try {
    const { token: t, user: u } = await api('/api/auth/login', {
      method: 'POST', body: { username: $('loginUser').value.trim(), password: $('loginPass').value },
    });
    token = t; user = u;
    localStorage.setItem('pos_token', t);
    localStorage.setItem('pos_user', JSON.stringify(u));
    showView();
  } catch (err) { $('loginError').textContent = err.message; }
});

$('logoutBtn').addEventListener('click', async () => {
  try { await api('/api/auth/logout', { method: 'POST' }); } catch { /* ignore */ }
  token = null; user = null;
  localStorage.removeItem('pos_token'); localStorage.removeItem('pos_user');
  if (socket) socket.disconnect();
  showView();
});

function switchTab(name) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  document.querySelectorAll('.tabpane').forEach((p) => p.classList.toggle('hidden', p.id !== 'tab-' + name));
}
document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => switchTab(t.dataset.tab)));

function err(msg) { $('mgmtError').textContent = msg; setTimeout(() => { $('mgmtError').textContent = ''; }, 6000); }

// ---------- products ----------
async function loadProducts() {
  try {
    const q = $('prodSearch').value.trim();
    const { products } = await api('/api/products' + (q ? `?search=${encodeURIComponent(q)}` : ''));
    $('prodBody').innerHTML = products.map((p) => `
      <tr>
        <td>${p.barcode || '—'}</td><td>${p.name}</td><td>${p.category}</td>
        <td>${fmt(p.cost_cents)}</td><td>${fmt(p.price_cents)}</td>
        <td>${p.stock_qty} ${p.stock_qty <= p.min_stock ? '<span class="badge warn">منخفض</span>' : ''}</td>
        <td>${user.role === 'manager' ? `<button data-del="${p.id}" class="btn small danger">حذف</button>` : ''}</td>
      </tr>`).join('');
    $('prodBody').querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => {
      if (!confirm('حذف المنتج؟')) return;
      try { await api(`/api/products/${b.dataset.del}`, { method: 'DELETE' }); loadProducts(); }
      catch (e) { err(e.message); }
    }));
  } catch (e) { err(e.message); }
}
$('prodSearchBtn').addEventListener('click', loadProducts);
$('prodForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const body = Object.fromEntries(f.entries());
  for (const k of ['cost_cents', 'price_cents', 'stock_qty', 'min_stock']) body[k] = Number(body[k]) || 0;
  try {
    await api('/api/products', { method: 'POST', body });
    e.target.reset();
    loadProducts();
  } catch (e2) { err(e2.message); }
});

// ---------- returns ----------
async function loadReturns() {
  try {
    const { returns } = await api('/api/returns');
    $('retBody').innerHTML = returns.map((r) => `
      <tr>
        <td>${r.id}</td><td>${r.invoice_no}</td><td>${r.product_name}</td>
        <td>${r.quantity}</td><td>${fmt(r.refund_cents)}</td>
        <td>${{ pending: 'قيد الانتظار', approved: 'معتمد', rejected: 'مرفوض' }[r.status]}</td>
        <td>${r.status === 'pending' && user.role === 'manager'
          ? `<button data-ap="${r.id}" class="btn small primary">اعتماد</button>
             <button data-rj="${r.id}" class="btn small danger">رفض</button>` : ''}</td>
      </tr>`).join('') || '<tr><td colspan="7" class="muted">لا توجد مرتجعات</td></tr>';
    $('retBody').querySelectorAll('[data-ap]').forEach((b) => b.addEventListener('click', async () => {
      try { await api(`/api/returns/${b.dataset.ap}/approve`, { method: 'POST' }); loadReturns(); }
      catch (e) { err(e.message); }
    }));
    $('retBody').querySelectorAll('[data-rj]').forEach((b) => b.addEventListener('click', async () => {
      try { await api(`/api/returns/${b.dataset.rj}/reject`, { method: 'POST' }); loadReturns(); }
      catch (e) { err(e.message); }
    }));
  } catch (e) { err(e.message); }
}
$('returnForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  try {
    await api('/api/returns', {
      method: 'POST',
      body: {
        invoice_id: Number(f.get('invoice_id')),
        product_id: Number(f.get('product_id')),
        quantity: Number(f.get('quantity')),
        reason: f.get('reason') || '',
        idempotency_key: crypto.randomUUID(),
      },
    });
    e.target.reset();
    loadReturns();
  } catch (e2) { err(e2.message); }
});

// ---------- shifts ----------
let currentShiftId = null;
async function loadShifts() {
  try {
    const { shift } = await api('/api/shifts/current');
    currentShiftId = shift ? shift.id : null;
    $('currentShift').innerHTML = shift
      ? `<p>وردية مفتوحة #${shift.id} — بدأت ${shift.opened_at} — نقدية البداية: ${fmt(shift.opening_cash_cents)}</p>`
      : '<p class="muted">لا توجد وردية مفتوحة</p>';
    $('openShiftForm').classList.toggle('hidden', !!shift);
    $('closeShiftForm').classList.toggle('hidden', !shift || user.role !== 'manager');
    const { shifts } = await api('/api/shifts');
    $('shiftBody').innerHTML = shifts.map((s) => `
      <tr>
        <td>${s.id}</td><td>${s.opened_at}</td><td>${s.closed_at || '—'}</td>
        <td>${s.expected_cash_cents != null ? fmt(s.expected_cash_cents) : '—'}</td>
        <td>${s.actual_cash_cents != null ? fmt(s.actual_cash_cents) : '—'}</td>
        <td>${s.difference_cents != null ? fmt(s.difference_cents) : '—'}</td>
        <td>${s.status === 'open' ? 'مفتوحة' : 'مقفلة'}</td>
      </tr>`).join('');
  } catch (e) { err(e.message); }
}
$('openShiftForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/shifts/open', {
      method: 'POST',
      body: { opening_cash_cents: Number(new FormData(e.target).get('opening_cash_cents')) || 0 },
    });
    e.target.reset();
    loadShifts();
  } catch (e2) { err(e2.message); }
});
$('closeShiftForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!currentShiftId) return;
  try {
    const { shift } = await api(`/api/shifts/${currentShiftId}/close`, {
      method: 'POST',
      body: { actual_cash_cents: Number(new FormData(e.target).get('actual_cash_cents')) || 0 },
    });
    $('closeResult').innerHTML = `<p>تم التقفيل — المتوقع: ${fmt(shift.expected_cash_cents)} — الفعلي: ${fmt(shift.actual_cash_cents)} — الفرق: <b>${fmt(shift.difference_cents)}</b></p>`;
    loadShifts();
  } catch (e2) { err(e2.message); }
});

// ---------- reports ----------
async function loadReports() {
  try {
    const d = await api('/api/reports/dashboard');
    $('dashStats').innerHTML = `
      <div class="stat"><span>مبيعات اليوم</span><b>${fmt(d.sales_cents)}</b></div>
      <div class="stat"><span>الربح</span><b>${fmt(d.profit_cents)}</b></div>
      <div class="stat"><span>هامش الربح</span><b>${d.profit_margin_percent}%</b></div>
      <div class="stat"><span>المرتجعات</span><b>${fmt(d.returns_cents)}</b></div>
      <div class="stat"><span>عدد الفواتير</span><b>${d.invoices_count}</b></div>`;
    const max = Math.max(1, ...d.sales_by_hour.map((h) => h.total_cents));
    $('hourly').innerHTML = d.sales_by_hour.map((h) => `
      <div class="bar-row"><span>${h.hour}:00</span>
        <div class="bar" style="width:${Math.round((h.total_cents / max) * 100)}%"></div>
        <span>${fmt(h.total_cents)}</span></div>`).join('') || '<p class="muted">لا توجد مبيعات اليوم بعد</p>';
    $('topBody').innerHTML = d.top_products.map((p) => `
      <tr><td>${p.name}</td><td>${p.qty}</td><td>${fmt(p.total_cents)}</td></tr>`).join('')
      || '<tr><td colspan="3" class="muted">لا توجد مبيعات</td></tr>';
    $('lowBody').innerHTML = d.low_stock.map((p) => `
      <tr><td>${p.name}</td><td>${p.stock_qty}</td><td>${p.min_stock}</td></tr>`).join('')
      || '<tr><td colspan="3" class="muted">لا يوجد مخزون منخفض</td></tr>';
  } catch (e) { err(e.message); }
}

function connectSocket() {
  if (socket) socket.disconnect();
  socket = io();
  socket.emit('join', { token, room: 'admin' });
  socket.on('sale:created', () => { loadReturns(); if (user.role === 'manager') loadReports(); });
  socket.on('return:approved', loadReturns);
  socket.on('shift:updated', loadShifts);
}

if (token) {
  api('/api/auth/me').then(({ user: me }) => { user = me; showView(); })
    .catch(() => { token = null; user = null; showView(); });
} else showView();
