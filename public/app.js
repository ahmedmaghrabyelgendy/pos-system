// POS screen: login, barcode scan (keyboard wedge + Enter), cart, sale,
// offline outbox with auto-sync, live updates via Socket.IO.
// Catalog is cached in IndexedDB so the POS works with no connection;
// sales made offline are queued in localStorage and synced by idempotency key.
const $ = (id) => document.getElementById(id);
const fmt = (cents) => (cents / 100).toFixed(2) + ' جنيه';
const toCents = (egp) => Math.round((parseFloat(egp) || 0) * 100);

let token = localStorage.getItem('pos_token') || null;
let user = JSON.parse(localStorage.getItem('pos_user') || 'null');
let catalog = [];
let cart = JSON.parse(localStorage.getItem('pos_cart_v1') || '[]');
let socket = null;

async function api(path, { method = 'GET', body, auth = true } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (auth && token) headers.Authorization = 'Bearer ' + token;
  const res = await fetch(path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || ('خطأ ' + res.status));
  return json;
}

// ---------- IndexedDB catalog cache ----------
function idb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('posdb', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('products', { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function cacheCatalog(products) {
  try {
    const db = await idb();
    const tx = db.transaction('products', 'readwrite');
    const store = tx.objectStore('products');
    store.clear();
    for (const p of products) store.put(p);
  } catch { /* cache is best-effort */ }
}
async function loadCachedCatalog() {
  const db = await idb();
  return new Promise((res, rej) => {
    const req = db.transaction('products').objectStore('products').getAll();
    req.onsuccess = () => res(req.result || []);
    req.onerror = () => rej(req.error);
  });
}

// ---------- outbox (offline sales/returns) ----------
// Each queued sale carries a client-generated idempotency key: when it
// finally syncs, the server returns the original invoice instead of
// creating a duplicate — a dropped connection can never double-sell.
function getOutbox() { return JSON.parse(localStorage.getItem('pos_outbox_v1') || '[]'); }
function setOutbox(items) {
  localStorage.setItem('pos_outbox_v1', JSON.stringify(items));
  updateSyncBadge();
}
function updateSyncBadge() {
  const pending = getOutbox().length;
  const badge = $('syncBadge');
  if (!navigator.onLine) {
    badge.textContent = pending ? `أوفلاين — ${pending} في الانتظار` : 'أوفلاين';
    badge.className = 'badge warn';
  } else {
    badge.textContent = pending ? `متصل — ${pending} بانتظار المزامنة` : 'متصل';
    badge.className = 'badge ok';
  }
}

async function syncOutbox() {
  const outbox = getOutbox();
  if (!outbox.length || !navigator.onLine || !token) return;
  try {
    const { results } = await api('/api/sync', {
      method: 'POST',
      body: { invoices: outbox.filter((o) => o.kind === 'invoice'), returns: outbox.filter((o) => o.kind === 'return') },
    });
    // 400s are terminal (e.g. item became unavailable): drop them and tell
    // the user; network errors throw and the queue is retried later.
    const failed = new Set(results.filter((r) => r.status === 'error').map((r) => r.key));
    const remaining = outbox.filter((o) => failed.has(o.key));
    setOutbox(remaining);
    if (failed.size) showMsg(`تعذرت مزامنة ${failed.size} عملية — راجع الإدارة`, true);
    else showMsg('تمت مزامنة العمليات المعلّقة ✓');
  } catch { /* offline again — retry on next online/load tick */ }
}

// ---------- auth / session ----------
async function refreshMe() {
  try {
    const { user: me } = await api('/api/auth/me');
    user = me;
    localStorage.setItem('pos_user', JSON.stringify(me));
  } catch { token = null; user = null; localStorage.removeItem('pos_token'); localStorage.removeItem('pos_user'); }
}

function showView() {
  const loggedIn = !!token && !!user;
  $('loginView').classList.toggle('hidden', loggedIn);
  $('posView').classList.toggle('hidden', !loggedIn);
  $('logoutBtn').classList.toggle('hidden', !loggedIn);
  if (loggedIn) {
    $('userBadge').textContent = `${user.name} (${user.role === 'manager' ? 'مدير' : 'كاشير'})`;
    connectSocket();
    loadCatalog();
    loadShiftBadge();
    renderCart();
    updateSyncBadge();
    syncOutbox();
  }
}

$('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('loginError').textContent = '';
  try {
    const { token: t, user: u } = await api('/api/auth/login', {
      method: 'POST', auth: false,
      body: { username: $('loginUser').value.trim(), password: $('loginPass').value },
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

// ---------- catalog ----------
async function loadCatalog() {
  try {
    const { products } = await api('/api/products');
    catalog = products;
    cacheCatalog(products);
  } catch {
    catalog = await loadCachedCatalog().catch(() => []);
    if (catalog.length) showMsg('تعمل من الكتالوج المحفوظ (أوفلاين)');
  }
  renderProducts('');
}

function renderProducts(filter) {
  const q = (filter || '').trim();
  const list = catalog.filter((p) => !q || p.name.includes(q) || (p.barcode || '').includes(q));
  $('productList').innerHTML = list.slice(0, 60).map((p) => `
    <div class="product ${p.stock_qty <= 0 ? 'out' : ''}" data-id="${p.id}">
      <b>${p.name}</b>
      <span class="muted">${p.category} — ${p.barcode || ''}</span>
      <span>${fmt(p.price_cents)} — مخزون: ${p.stock_qty}</span>
      ${p.stock_qty <= p.min_stock ? '<span class="badge warn">مخزون منخفض</span>' : ''}
    </div>`).join('') || '<p class="muted">لا توجد نتائج</p>';
  $('productList').querySelectorAll('.product').forEach((el) => {
    el.addEventListener('click', () => addToCart(Number(el.dataset.id), 1));
  });
}

$('searchInput').addEventListener('input', (e) => renderProducts(e.target.value));

// Barcode scanner = keyboard wedge: fast keystrokes + Enter.
$('barcodeInput').addEventListener('keydown', async (e) => {
  if (e.key !== 'Enter') return;
  const code = e.target.value.trim();
  e.target.value = '';
  if (!code) return;
  let p = catalog.find((x) => x.barcode === code);
  if (!p) {
    try { ({ products: [p] } = await api(`/api/products?barcode=${encodeURIComponent(code)}`)); } catch { /* offline */ }
  }
  if (p) { addToCart(p.id, 1); showMsg(`أُضيف: ${p.name}`); }
  else showMsg(`لا يوجد منتج بالباركود ${code}`, true);
  $('barcodeInput').focus();
});

// ---------- cart ----------
function saveCart() { localStorage.setItem('pos_cart_v1', JSON.stringify(cart)); }

function addToCart(productId, qty) {
  const p = catalog.find((x) => x.id === productId);
  if (!p) return;
  const line = cart.find((c) => c.product_id === productId);
  if (line) line.quantity += qty;
  else cart.push({ product_id: productId, name: p.name, price_cents: p.price_cents, quantity: qty });
  saveCart();
  renderCart();
}

function renderCart() {
  $('cartBody').innerHTML = cart.map((c, i) => `
    <tr>
      <td>${c.name}</td>
      <td><button data-i="${i}" data-d="-1">−</button> ${c.quantity} <button data-i="${i}" data-d="1">+</button></td>
      <td>${fmt(c.price_cents)}</td>
      <td>${fmt(c.price_cents * c.quantity)}</td>
      <td><button data-rm="${i}">✕</button></td>
    </tr>`).join('') || '<tr><td colspan="5" class="muted">السلة فارغة</td></tr>';
  $('cartBody').querySelectorAll('[data-d]').forEach((b) => b.addEventListener('click', () => {
    const line = cart[Number(b.dataset.i)];
    line.quantity += Number(b.dataset.d);
    if (line.quantity <= 0) cart.splice(Number(b.dataset.i), 1);
    saveCart(); renderCart();
  }));
  $('cartBody').querySelectorAll('[data-rm]').forEach((b) => b.addEventListener('click', () => {
    cart.splice(Number(b.dataset.rm), 1);
    saveCart(); renderCart();
  }));
  updateTotals();
}

function cartSubtotal() { return cart.reduce((s, c) => s + c.price_cents * c.quantity, 0); }

function updateTotals() {
  const subtotal = cartSubtotal();
  const discount = Math.min(toCents($('discountInput').value), subtotal);
  const total = subtotal - discount;
  const method = document.querySelector('input[name="pay"]:checked').value;
  $('subtotalEl').textContent = fmt(subtotal);
  $('discountEl').textContent = fmt(discount);
  $('totalEl').textContent = fmt(total);
  const paid = method === 'card' ? total : toCents($('paidInput').value);
  $('changeEl').textContent = fmt(Math.max(0, paid - total));
  $('paidRow').style.display = method === 'card' ? 'none' : '';
}

['discountInput', 'paidInput'].forEach((id) => $(id).addEventListener('input', updateTotals));
document.querySelectorAll('input[name="pay"]').forEach((r) => r.addEventListener('change', updateTotals));

$('holdBtn').addEventListener('click', () => {
  if (!cart.length) return;
  localStorage.setItem('pos_held_v1', JSON.stringify(cart));
  cart = []; saveCart(); renderCart();
  $('restoreHeldBtn').classList.remove('hidden');
  showMsg('تم تعليق البيع');
});
$('restoreHeldBtn').addEventListener('click', () => {
  cart = JSON.parse(localStorage.getItem('pos_held_v1') || '[]');
  localStorage.removeItem('pos_held_v1');
  $('restoreHeldBtn').classList.add('hidden');
  saveCart(); renderCart();
});
if (localStorage.getItem('pos_held_v1')) $('restoreHeldBtn').classList.remove('hidden');

$('clearBtn').addEventListener('click', () => { cart = []; saveCart(); renderCart(); });

$('completeBtn').addEventListener('click', async () => {
  $('posError').textContent = ''; $('posMsg').textContent = '';
  if (!cart.length) { showMsg('السلة فارغة', true); return; }
  const subtotal = cartSubtotal();
  const discount = Math.min(toCents($('discountInput').value), subtotal);
  const method = document.querySelector('input[name="pay"]:checked').value;
  const total = subtotal - discount;
  const paid = method === 'card' ? total : toCents($('paidInput').value);
  const payload = {
    kind: 'invoice',
    items: cart.map((c) => ({ product_id: c.product_id, quantity: c.quantity })),
    discount_cents: discount,
    payment_method: method,
    paid_cents: paid,
    idempotency_key: crypto.randomUUID(),
  };
  try {
    const { invoice } = await api('/api/invoices', { method: 'POST', body: payload });
    finishSale(invoice);
  } catch (err) {
    if (err instanceof TypeError) {
      // No connection: queue it — it syncs automatically when back online.
      setOutbox([...getOutbox(), payload]);
      cart = []; saveCart(); renderCart();
      showMsg('انقطع الاتصال — حُفظ البيع وسيُرسل تلقائيًا عند عودة النت');
    } else {
      showMsg(err.message, true);
    }
  }
});

function finishSale(invoice) {
  cart = []; saveCart(); renderCart();
  $('discountInput').value = 0; $('paidInput').value = '';
  loadCatalog(); // refresh stock counts
  showReceipt(invoice);
  showMsg(`تم البيع — فاتورة ${invoice.invoice_no}`);
}

function showReceipt(inv) {
  $('receiptBody').innerHTML = `
    <h3>فاتورة ${inv.invoice_no}</h3>
    <p class="muted">${inv.created_at} — ${inv.payment_method === 'cash' ? 'نقدي' : 'بطاقة'}</p>
    <table class="table">
      ${inv.items.map((i) => `<tr><td>${i.name} × ${i.quantity}</td><td>${fmt(i.line_total_cents)}</td></tr>`).join('')}
    </table>
    <div class="row"><span>الإجمالي الفرعي</span><b>${fmt(inv.subtotal_cents)}</b></div>
    <div class="row"><span>الخصم</span><b>${fmt(inv.discount_cents)}</b></div>
    <div class="row total"><span>الإجمالي</span><b>${fmt(inv.total_cents)}</b></div>
    <div class="row"><span>المدفوع</span><b>${fmt(inv.paid_cents)}</b></div>
    <div class="row"><span>الباقي</span><b>${fmt(inv.change_cents)}</b></div>
    <p class="center muted">شكرًا لتسوقكم</p>`;
  $('receiptModal').classList.remove('hidden');
}
$('closeReceiptBtn').addEventListener('click', () => $('receiptModal').classList.add('hidden'));

async function loadShiftBadge() {
  try {
    const { shift } = await api('/api/shifts/current');
    $('shiftBadge').textContent = shift
      ? `وردية مفتوحة #${shift.id} — بدأت ${shift.opened_at}`
      : 'لا توجد وردية مفتوحة';
    $('shiftBadge').className = 'badge ' + (shift ? 'ok' : 'warn');
  } catch { /* keep default */ }
}

function connectSocket() {
  if (socket) socket.disconnect();
  socket = io();
  socket.emit('join', { token, room: 'admin' });
  socket.on('sale:created', () => loadCatalog());
  socket.on('shift:updated', () => loadShiftBadge());
}

function showMsg(text, isError = false) {
  $(isError ? 'posError' : 'posMsg').textContent = text;
  setTimeout(() => { $('posError').textContent = ''; $('posMsg').textContent = ''; }, 6000);
}

window.addEventListener('online', () => { updateSyncBadge(); syncOutbox(); });
window.addEventListener('offline', updateSyncBadge);
setInterval(syncOutbox, 10000);

if (token) refreshMe().then(showView);
else showView();
