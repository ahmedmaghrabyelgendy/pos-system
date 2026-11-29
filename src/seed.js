// Seed: permissions, role → permission map, demo users, ~20 products.
// Runs automatically on server start when the users table is empty;
// `npm run seed` forces the same check. DEMO credentials only — change them
// before any real use.
const { db } = require('./db');
const { hashPassword } = require('./auth');

const PERMISSIONS = [
  ['pos.sell', 'إجراء عملية بيع'],
  ['returns.create', 'إنشاء مرتجع'],
  ['returns.approve', 'اعتماد أو رفض مرتجع'],
  ['products.manage', 'إدارة المنتجات'],
  ['users.manage', 'إدارة المستخدمين'],
  ['shifts.open', 'فتح وردية'],
  ['shifts.close', 'تقفيل وردية'],
  ['reports.view', 'عرض التقارير'],
  ['discounts.override', 'تجاوز حد الخصم (أكثر من 10% من الإجمالي)'],
  ['invoices.void', 'إلغاء فاتورة'],
];

const ROLE_PERMS = {
  manager: PERMISSIONS.map(([code]) => code),
  cashier: ['pos.sell', 'returns.create'],
};

// Barcodes use the Egyptian GS1 prefix 622. Prices in cents (1 EGP = 100).
const PRODUCTS = [
  { barcode: '6223001010018', name: 'أرز بسمتي 1كجم', category: 'بقالة', cost_cents: 5500, price_cents: 7200, stock_qty: 40, min_stock: 5 },
  { barcode: '6223001010025', name: 'سكر أبيض 1كجم', category: 'بقالة', cost_cents: 2800, price_cents: 3500, stock_qty: 60, min_stock: 10 },
  { barcode: '6223001010032', name: 'زيت عباد الشمس 1لتر', category: 'بقالة', cost_cents: 6500, price_cents: 8200, stock_qty: 35, min_stock: 5 },
  { barcode: '6223001010049', name: 'مكرونة 400جم', category: 'بقالة', cost_cents: 1200, price_cents: 1800, stock_qty: 80, min_stock: 10 },
  { barcode: '6223001010056', name: 'دقيق فاخر 1كجم', category: 'بقالة', cost_cents: 2200, price_cents: 3000, stock_qty: 50, min_stock: 5 },
  { barcode: '6223001010063', name: 'شاي أسود 100جم', category: 'مشروبات', cost_cents: 2500, price_cents: 3400, stock_qty: 45, min_stock: 5 },
  { barcode: '6223001010070', name: 'قهوة سريعة 200جم', category: 'مشروبات', cost_cents: 9000, price_cents: 11500, stock_qty: 25, min_stock: 3 },
  { barcode: '6223001010087', name: 'لبن بودرة 400جم', category: 'ألبان', cost_cents: 11000, price_cents: 13800, stock_qty: 20, min_stock: 3 },
  { barcode: '6223001010094', name: 'جبنة رومي 250جم', category: 'ألبان', cost_cents: 4500, price_cents: 5800, stock_qty: 30, min_stock: 5 },
  { barcode: '6223001010100', name: 'زبادي 105جم', category: 'ألبان', cost_cents: 700, price_cents: 1000, stock_qty: 60, min_stock: 10 },
  { barcode: '6223001010117', name: 'بيض بلدي (10)', category: 'ألبان', cost_cents: 6000, price_cents: 7500, stock_qty: 25, min_stock: 5 },
  { barcode: '6223001010124', name: 'خبز توست', category: 'بقالة', cost_cents: 1800, price_cents: 2500, stock_qty: 40, min_stock: 5 },
  { barcode: '6223001010131', name: 'صابون غسيل', category: 'منظفات', cost_cents: 1500, price_cents: 2200, stock_qty: 70, min_stock: 10 },
  { barcode: '6223001010148', name: 'مسحوق غسيل 1كجم', category: 'منظفات', cost_cents: 8500, price_cents: 10800, stock_qty: 30, min_stock: 5 },
  { barcode: '6223001010155', name: 'شامبو 400مل', category: 'عناية', cost_cents: 6000, price_cents: 7800, stock_qty: 25, min_stock: 3 },
  { barcode: '6223001010162', name: 'معجون أسنان 100جم', category: 'عناية', cost_cents: 3200, price_cents: 4200, stock_qty: 40, min_stock: 5 },
  { barcode: '6223001010179', name: 'مناديل ورقية (5)', category: 'منظفات', cost_cents: 2500, price_cents: 3400, stock_qty: 50, min_stock: 5 },
  { barcode: '6223001010186', name: 'مياه معدنية 1.5لتر', category: 'مشروبات', cost_cents: 600, price_cents: 900, stock_qty: 100, min_stock: 20 },
  { barcode: '6223001010193', name: 'عصير برتقال 1لتر', category: 'مشروبات', cost_cents: 1800, price_cents: 2500, stock_qty: 35, min_stock: 5 },
  { barcode: '6223001010209', name: 'بسكويت شوكولاتة', category: 'حلويات', cost_cents: 1000, price_cents: 1500, stock_qty: 60, min_stock: 10 },
];

const DEMO_USERS = [
  { name: 'مدير المحل', username: 'manager', password: '1234', role: 'manager' },
  { name: 'كاشير', username: 'cashier', password: '0000', role: 'cashier' },
];

function seedIfEmpty() {
  if (db.prepare('SELECT COUNT(*) c FROM users').get().c > 0) return;
  const insPerm = db.prepare('INSERT INTO permissions (code, description) VALUES (?, ?)');
  const insRolePerm = db.prepare('INSERT INTO role_permissions (role, permission_code) VALUES (?, ?)');
  const insUser = db.prepare(
    'INSERT INTO users (name, username, password_hash, role) VALUES (?, ?, ?, ?)');
  const insProduct = db.prepare(
    `INSERT INTO products (barcode, name, category, cost_cents, price_cents, stock_qty, min_stock)
     VALUES (?, ?, ?, ?, ?, ?, ?)`);
  for (const [code, desc] of PERMISSIONS) insPerm.run(code, desc);
  for (const [role, codes] of Object.entries(ROLE_PERMS)) {
    for (const code of codes) insRolePerm.run(role, code);
  }
  for (const u of DEMO_USERS) insUser.run(u.name, u.username, hashPassword(u.password), u.role);
  for (const p of PRODUCTS) {
    insProduct.run(p.barcode, p.name, p.category, p.cost_cents, p.price_cents, p.stock_qty, p.min_stock);
  }
  console.log(`Seeded ${PERMISSIONS.length} permissions, ${DEMO_USERS.length} users, ${PRODUCTS.length} products.`);
}

if (require.main === module) seedIfEmpty();

module.exports = { seedIfEmpty, PRODUCTS, PERMISSIONS, ROLE_PERMS };
