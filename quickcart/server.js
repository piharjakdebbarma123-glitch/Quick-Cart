'use strict';
/* ==========================================================================
   QuickCart server – click & collect shop
   - Zero dependencies: Node 22+ (built-in HTTP, SQLite, crypto, fetch)
   - Customers + sellers (each seller = one store), shared database
   - Stock is reserved when an order is placed (no overselling)
   - Two payment modes:
       online  -> Razorpay (order created on server, signature verified on server)
       counter -> customer reserves now, pays at the store (UPI / cash / card)
   Run:  node server.js        (see README.md for env vars)
   ========================================================================== */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const bad = (m) => new HttpError(400, m);

const STARTER_CATALOG = [
  { name: 'Maggi 2-Minute Masala Noodles (4 × 70 g)', cat: 'Grocery',       price: 58,  emoji: '🍜', barcode: '8901058009477', note: 'MRP on Zepto listing' },
  { name: 'Parle-G Original Gluco Biscuits 800 g',    cat: 'Grocery',       price: 100, emoji: '🍪', barcode: '8901719117312', note: 'MRP on BigBasket listing' },
  { name: 'Tata Salt Iodised 1 kg',                   cat: 'Grocery',       price: 30,  emoji: '🧂', barcode: '8904043901015', note: 'MRP on BigBasket / Hyperpure listings' },
  { name: 'Aashirvaad Superior MP Atta 1 kg',         cat: 'Grocery',       price: 66,  emoji: '🌾', barcode: '8901725016838', note: 'MRP on Flipkart listing' },
  { name: 'Amul Pasteurised Butter 100 g',            cat: 'Dairy',         price: 60,  emoji: '🧈', barcode: '8901262010016', note: 'MRP on BigBasket listing' },
  { name: 'Amul Gold Milk 1 L (pouch)',               cat: 'Dairy',         price: 67,  emoji: '🥛', barcode: '',              note: 'May 2025 price report; milk rates vary by city' },
  { name: 'Colgate Strong Teeth Toothpaste 200 g',    cat: 'Personal Care', price: 110, emoji: '🪥', barcode: '',              note: 'BigBasket listing; MRP differs by batch' },
];
const STARTER_STOCK = 10;

function createApp(opts = {}) {
  const env = opts.env || process.env;
  const PAY_HOLD_MS = Number(env.PAY_HOLD_MINUTES || 15) * 60e3;   // stock held while customer pays online
  const GRACE_MS = 5 * 60e3;                                       // extra wait for webhook before releasing stock
  const SECURE_COOKIE = env.COOKIE_SECURE === '1';
  const ALLOW_COUNTER = env.ALLOW_PAY_AT_COUNTER !== '0';
  const KEY_ID = env.RAZORPAY_KEY_ID || '', KEY_SECRET = env.RAZORPAY_KEY_SECRET || '';
  const WEBHOOK_SECRET = env.RAZORPAY_WEBHOOK_SECRET || '';
  const ONLINE = !!(KEY_ID && KEY_SECRET);

  /* ---------- Razorpay (REST, no SDK). Injectable for tests ---------- */
  const rzp = opts.rzp || {
    async createOrder({ amount, receipt }) {
      const r = await fetch('https://api.razorpay.com/v1/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Basic ' + Buffer.from(KEY_ID + ':' + KEY_SECRET).toString('base64') },
        body: JSON.stringify({ amount, currency: 'INR', receipt }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error((j.error && j.error.description) || 'Razorpay error');
      return j;
    },
  };

  /* ---------- database ---------- */
  const db = new DatabaseSync(opts.dbPath || env.DB_PATH || path.join(__dirname, 'data.db'));
  db.exec(`
    PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS users(
      id TEXT PRIMARY KEY, role TEXT NOT NULL CHECK(role IN('customer','seller')),
      name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, phone TEXT NOT NULL,
      pw_salt TEXT NOT NULL, pw_hash TEXT NOT NULL,
      store_name TEXT, address TEXT, created INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions(
      token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS products(
      id TEXT PRIMARY KEY, seller_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL, cat TEXT NOT NULL, price_paise INTEGER NOT NULL CHECK(price_paise>=0),
      stock INTEGER NOT NULL CHECK(stock>=0), emoji TEXT, img TEXT DEFAULT '', img_locked INTEGER DEFAULT 0,
      barcode TEXT DEFAULT '', note TEXT DEFAULT '', created INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_products_seller ON products(seller_id);
    CREATE TABLE IF NOT EXISTS orders(
      id TEXT PRIMARY KEY, code TEXT NOT NULL, seller_id TEXT NOT NULL REFERENCES users(id),
      user_id TEXT NOT NULL REFERENCES users(id), name TEXT NOT NULL, phone TEXT NOT NULL,
      total_paise INTEGER NOT NULL, status TEXT NOT NULL, pay_mode TEXT NOT NULL,
      pay_status TEXT NOT NULL, pay_method TEXT, rzp_order_id TEXT, rzp_payment_id TEXT,
      created INTEGER NOT NULL, expires_at INTEGER, collected_at INTEGER);
    CREATE INDEX IF NOT EXISTS idx_orders_seller ON orders(seller_id, status);
    CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id);
    CREATE INDEX IF NOT EXISTS idx_orders_rzp ON orders(rzp_order_id);
    CREATE TABLE IF NOT EXISTS order_items(
      order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE, product_id TEXT,
      name TEXT NOT NULL, qty INTEGER NOT NULL, price_paise INTEGER NOT NULL);
  `);

  const q = (sql) => db.prepare(sql);
  const uid = () => crypto.randomBytes(8).toString('hex');
  const now = () => Date.now();
  function tx(fn) {
    db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); db.exec('COMMIT'); return r; }
    catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
  }

  /* ---------- validation ---------- */
  const str = (v, min, max, label) => {
    if (typeof v !== 'string') throw bad(`${label} is required.`);
    const s = v.trim();
    if (s.length < min || s.length > max) throw bad(`${label} must be ${min}-${max} characters.`);
    return s;
  };
  const intIn = (v, min, max, label) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) throw bad(`${label} must be a whole number between ${min} and ${max}.`);
    return n;
  };
  const phoneOf = (v) => { const s = String(v || '').trim(); if (!/^[6-9]\d{9}$/.test(s)) throw bad('Enter a valid 10-digit Indian mobile number.'); return s; };
  const paise = (v, label) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0 || n > 1e6) throw bad(`${label} must be between 0 and 10,00,000.`);
    return Math.round(n * 100);
  };
  const imgOf = (v) => {
    if (v == null || v === '') return '';
    if (typeof v !== 'string') throw bad('Invalid picture.');
    if (/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(v) && v.length <= 700000) return v;
    if (/^https:\/\/[^\s"'<>]{4,480}$/.test(v)) return v;
    throw bad('Picture must be a JPEG/PNG/WebP under about 500 KB.');
  };

  /* ---------- passwords & sessions ---------- */
  const hashPw = (pw, salt) => crypto.scryptSync(pw, salt, 64).toString('hex');
  const sameHex = (a, b) => { const x = Buffer.from(a, 'hex'), y = Buffer.from(b, 'hex'); return x.length === y.length && crypto.timingSafeEqual(x, y); };
  const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
  const SESSION_MS = 7 * 864e5;

  function newSession(userId) {
    const token = crypto.randomBytes(32).toString('hex');
    q('INSERT INTO sessions(token_hash,user_id,expires) VALUES(?,?,?)').run(sha(token), userId, now() + SESSION_MS);
    return token;
  }
  const cookieHeader = (token, maxAge, req) =>
    `qc_sid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}` +
    ((SECURE_COOKIE || (req && req.headers['x-forwarded-proto'] === 'https')) ? '; Secure' : '');
  function parseCookies(req) {
    const o = {};
    (req.headers.cookie || '').split(';').forEach((c) => { const i = c.indexOf('='); if (i > 0) o[c.slice(0, i).trim()] = c.slice(i + 1).trim(); });
    return o;
  }
  function userFromReq(req) {
    const t = parseCookies(req).qc_sid; if (!t || !/^[0-9a-f]{64}$/.test(t)) return null;
    return q(`SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires>?`).get(sha(t), now()) || null;
  }
  const loginTries = new Map();
  function throttle(key, limit = 10) {
    const t = now(), e = loginTries.get(key);
    if (!e || e.reset < t) { loginTries.set(key, { n: 1, reset: t + 15 * 60e3 }); return; }
    if (++e.n > limit) throw new HttpError(429, 'Too many attempts. Try again in a few minutes.');
  }

  /* ---------- JSON shapes ---------- */
  const rupees = (p) => p / 100;
  const userJson = (u) => ({ id: u.id, role: u.role, name: u.name, email: u.email, phone: u.phone, storeName: u.store_name, address: u.address });
  const productJson = (p, seller) => ({
    id: p.id, sellerId: p.seller_id, name: p.name, cat: p.cat, price: rupees(p.price_paise), stock: p.stock,
    emoji: p.emoji || '📦', img: p.img || '', ...(seller ? { note: p.note || '', barcode: p.barcode || '' } : {}),
  });
  function orderJson(o) {
    const items = q('SELECT product_id, name, qty, price_paise FROM order_items WHERE order_id=?').all(o.id)
      .map((i) => ({ productId: i.product_id, name: i.name, qty: i.qty, price: rupees(i.price_paise) }));
    const store = q('SELECT store_name, address FROM users WHERE id=?').get(o.seller_id) || {};
    return {
      id: o.id, code: o.status === 'pending_payment' ? null : o.code, status: o.status, payMode: o.pay_mode, payStatus: o.pay_status,
      payMethod: o.pay_method, total: rupees(o.total_paise), name: o.name, phone: o.phone, created: o.created,
      storeName: store.store_name, storeAddress: store.address, items,
    };
  }

  /* ---------- stock helpers ---------- */
  function restock(orderId) {
    q('SELECT product_id, qty FROM order_items WHERE order_id=?').all(orderId)
      .forEach((i) => { if (i.product_id) q('UPDATE products SET stock=stock+? WHERE id=?').run(i.qty, i.product_id); });
  }
  function closeOrder(o, status, payStatus) {
    return tx(() => {
      const cur = q('SELECT * FROM orders WHERE id=?').get(o.id);
      if (!['pending_payment', 'reserved', 'ready'].includes(cur.status)) return cur;
      restock(cur.id);
      q('UPDATE orders SET status=?, pay_status=? WHERE id=?').run(status, payStatus || cur.pay_status, cur.id);
      return q('SELECT * FROM orders WHERE id=?').get(cur.id);
    });
  }
  const openCode = (sellerId) => {
    for (let i = 0; i < 50; i++) {
      const c = String(crypto.randomInt(100000, 1000000));
      if (!q(`SELECT 1 FROM orders WHERE seller_id=? AND code=? AND status IN('pending_payment','reserved','ready')`).get(sellerId, c)) return c;
    }
    throw new HttpError(503, 'Please try again.');
  };

  /* mark an online order as paid (called from verify endpoint and webhook) */
  function markPaid(order, paymentId) {
    return tx(() => {
      const cur = q('SELECT * FROM orders WHERE id=?').get(order.id);
      if (cur.status === 'pending_payment') {
        q(`UPDATE orders SET status='ready', pay_status='paid', pay_method='razorpay', rzp_payment_id=?, expires_at=NULL WHERE id=?`).run(paymentId, cur.id);
      } else if (cur.status === 'expired' || cur.status === 'cancelled') {
        // customer paid after the hold ended: try to take the stock again, otherwise flag for refund
        const items = q('SELECT product_id, qty FROM order_items WHERE order_id=?').all(cur.id);
        const ok = items.every((i) => i.product_id && (q('SELECT stock FROM products WHERE id=?').get(i.product_id) || { stock: -1 }).stock >= i.qty);
        if (ok) {
          items.forEach((i) => q('UPDATE products SET stock=stock-? WHERE id=?').run(i.qty, i.product_id));
          q(`UPDATE orders SET status='ready', pay_status='paid', pay_method='razorpay', rzp_payment_id=? WHERE id=?`).run(paymentId, cur.id);
        } else {
          q(`UPDATE orders SET status='refund_due', pay_status='paid', pay_method='razorpay', rzp_payment_id=? WHERE id=?`).run(paymentId, cur.id);
        }
      }
      return q('SELECT * FROM orders WHERE id=?').get(cur.id);
    });
  }

  /* ---------- starter catalog ---------- */
  function addStarter(sellerId) {
    const have = new Set(q('SELECT lower(name) n FROM products WHERE seller_id=?').all(sellerId).map((r) => r.n));
    let n = 0;
    tx(() => STARTER_CATALOG.forEach((s) => {
      if (have.has(s.name.toLowerCase())) return;
      q(`INSERT INTO products(id,seller_id,name,cat,price_paise,stock,emoji,img,barcode,note,created) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
        .run(uid(), sellerId, s.name, s.cat, Math.round(s.price * 100), STARTER_STOCK, s.emoji, '', s.barcode, s.note, now());
      n++;
    }));
    if (n && !opts.noImageFetch) hydrateImages(sellerId).catch(() => {});
    return n;
  }
  // photos from Open Food Facts (CC BY-SA) by barcode; best effort
  async function hydrateImages(sellerId) {
    const rows = q(`SELECT id, barcode FROM products WHERE seller_id=? AND barcode!='' AND (img IS NULL OR img='') AND img_locked=0`).all(sellerId);
    for (const p of rows) {
      try {
        const r = await fetch(`https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(p.barcode)}.json?fields=image_front_url,image_front_small_url`,
          { signal: AbortSignal.timeout(8000), headers: { 'User-Agent': 'QuickCart/1.0' } });
        const j = await r.json();
        const url = j && j.product && (j.product.image_front_url || j.product.image_front_small_url);
        if (url && /^https:\/\//.test(url)) q(`UPDATE products SET img=? WHERE id=? AND img_locked=0 AND (img IS NULL OR img='')`).run(url, p.id);
      } catch { /* leave emoji */ }
    }
  }

  /* ---------- routes ---------- */
  const routes = [];
  function route(method, pattern, role, handler, o = {}) {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:([a-z]+)/gi, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
    routes.push({ method, re, keys, role, handler, raw: !!o.raw });
  }

  route('GET', '/api/config', null, () => ({ onlinePayments: ONLINE, payAtCounter: ALLOW_COUNTER, razorpayKeyId: ONLINE ? KEY_ID : null }));

  route('POST', '/api/signup', null, ({ body, req, ip }) => {
    throttle('signup:' + ip, 30);
    const role = body.role === 'seller' ? 'seller' : 'customer';
    const name = str(body.name, 2, 80, 'Name'), email = str(body.email, 5, 120, 'Email').toLowerCase();
    if (!/^\S+@\S+\.\S+$/.test(email)) throw bad('Enter a valid email.');
    const password = str(body.password, 8, 128, 'Password');
    const phone = phoneOf(body.phone);
    let storeName = null, address = null;
    if (role === 'seller') { storeName = str(body.storeName, 2, 80, 'Store name'); address = str(body.address, 5, 200, 'Store address'); }
    if (q('SELECT 1 FROM users WHERE email=?').get(email)) throw new HttpError(409, 'An account with this email already exists.');
    const id = uid(), salt = crypto.randomBytes(16).toString('hex');
    q('INSERT INTO users(id,role,name,email,phone,pw_salt,pw_hash,store_name,address,created) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(id, role, name, email, phone, salt, hashPw(password, salt), storeName, address, now());
    if (role === 'seller' && body.starter !== false) addStarter(id);
    const token = newSession(id);
    return { status: 201, headers: { 'Set-Cookie': cookieHeader(token, SESSION_MS / 1000, req) }, json: { user: userJson(q('SELECT * FROM users WHERE id=?').get(id)) } };
  });

  route('POST', '/api/login', null, ({ body, req, ip }) => {
    const email = String(body.email || '').trim().toLowerCase();
    throttle('login:' + ip + ':' + email);
    const u = q('SELECT * FROM users WHERE email=? AND role=?').get(email, body.role === 'seller' ? 'seller' : 'customer');
    const given = hashPw(String(body.password || '').slice(0, 128), u ? u.pw_salt : '0'.repeat(32));
    if (!u || !sameHex(given, u.pw_hash)) throw new HttpError(401, 'Wrong email or password for this account type.');
    const token = newSession(u.id);
    return { headers: { 'Set-Cookie': cookieHeader(token, SESSION_MS / 1000, req) }, json: { user: userJson(u) } };
  });

  route('POST', '/api/logout', null, ({ req }) => {
    const t = parseCookies(req).qc_sid; if (t) q('DELETE FROM sessions WHERE token_hash=?').run(sha(t));
    return { headers: { 'Set-Cookie': cookieHeader('', 0, req) }, json: { ok: true } };
  });

  route('GET', '/api/me', 'any', ({ user }) => ({ user: userJson(user) }));

  /* --- browsing (any logged-in user) --- */
  route('GET', '/api/stores', 'any', () => ({
    stores: q(`SELECT id, store_name, address FROM users WHERE role='seller' ORDER BY store_name`).all().map((s) => ({ id: s.id, name: s.store_name, address: s.address })),
  }));
  route('GET', '/api/stores/:id/products', 'any', ({ params }) => ({
    products: q('SELECT * FROM products WHERE seller_id=? ORDER BY cat, name').all(params.id).map((p) => productJson(p, false)),
  }));

  /* --- seller: products --- */
  route('GET', '/api/seller/products', 'seller', ({ user }) => ({
    products: q('SELECT * FROM products WHERE seller_id=? ORDER BY cat, name').all(user.id).map((p) => productJson(p, true)),
  }));
  route('POST', '/api/seller/products', 'seller', ({ user, body }) => {
    const id = uid();
    q(`INSERT INTO products(id,seller_id,name,cat,price_paise,stock,emoji,img,img_locked,created) VALUES(?,?,?,?,?,?,?,?,?,?)`)
      .run(id, user.id, str(body.name, 1, 80, 'Product name'), str(body.cat, 1, 40, 'Category'), paise(body.price, 'Price'),
        intIn(body.stock, 0, 100000, 'Stock'), String(body.emoji || '📦').slice(0, 8), imgOf(body.img), body.img ? 1 : 0, now());
    return { status: 201, json: { product: productJson(q('SELECT * FROM products WHERE id=?').get(id), true) } };
  });
  route('PUT', '/api/seller/products/:id', 'seller', ({ user, params, body }) => {
    const p = q('SELECT * FROM products WHERE id=? AND seller_id=?').get(params.id, user.id);
    if (!p) throw new HttpError(404, 'Product not found.');
    const img = 'img' in body ? imgOf(body.img) : p.img;
    const locked = 'img' in body && img !== p.img ? 1 : p.img_locked;
    q(`UPDATE products SET name=?, cat=?, price_paise=?, stock=?, emoji=?, img=?, img_locked=? WHERE id=?`).run(
      'name' in body ? str(body.name, 1, 80, 'Product name') : p.name,
      'cat' in body ? str(body.cat, 1, 40, 'Category') : p.cat,
      'price' in body ? paise(body.price, 'Price') : p.price_paise,
      'stock' in body ? intIn(body.stock, 0, 100000, 'Stock') : p.stock,
      'emoji' in body ? String(body.emoji || '📦').slice(0, 8) : p.emoji, img, locked, p.id);
    return { product: productJson(q('SELECT * FROM products WHERE id=?').get(p.id), true) };
  });
  route('DELETE', '/api/seller/products/:id', 'seller', ({ user, params }) => {
    q('DELETE FROM products WHERE id=? AND seller_id=?').run(params.id, user.id);   // order history keeps its own copy of name/price
    return { ok: true };
  });
  route('POST', '/api/seller/starter', 'seller', ({ user }) => ({ added: addStarter(user.id) }));

  /* --- seller: orders --- */
  route('GET', '/api/seller/orders', 'seller', ({ user, query }) => {
    const term = (query.get('q') || '').trim().toLowerCase();
    const rows = q('SELECT * FROM orders WHERE seller_id=? ORDER BY created DESC LIMIT 300').all(user.id)
      .filter((o) => !term || o.code.includes(term) || o.name.toLowerCase().includes(term) || o.phone.includes(term));
    return { orders: rows.map((o) => ({ ...orderJson(o), code: o.code })) };
  });
  route('POST', '/api/seller/orders/:id/collect', 'seller', ({ user, params, body }) => {
    const o = q('SELECT * FROM orders WHERE id=? AND seller_id=?').get(params.id, user.id);
    if (!o) throw new HttpError(404, 'Order not found.');
    if (o.status === 'ready') q(`UPDATE orders SET status='collected', collected_at=? WHERE id=?`).run(now(), o.id);
    else if (o.status === 'reserved') {
      const method = ['upi', 'cash', 'card'].includes(body.method) ? body.method : null;
      if (!method) throw bad('Choose how the customer paid at the counter (UPI, cash or card).');
      q(`UPDATE orders SET status='collected', pay_status='paid', pay_method=?, collected_at=? WHERE id=?`).run(method, now(), o.id);
    } else throw new HttpError(409, `This order is "${o.status}" and cannot be handed over.`);
    return { order: { ...orderJson(q('SELECT * FROM orders WHERE id=?').get(o.id)), code: o.code } };
  });

  /* --- customer: orders --- */
  route('GET', '/api/orders', 'customer', ({ user }) => ({
    orders: q('SELECT * FROM orders WHERE user_id=? ORDER BY created DESC LIMIT 100').all(user.id).map(orderJson),
  }));

  route('POST', '/api/orders', 'customer', async ({ user, body }) => {
    const payMode = body.payMode === 'online' ? 'online' : 'counter';
    if (payMode === 'online' && !ONLINE) throw bad('Online payment is not enabled for this shop.');
    if (payMode === 'counter' && !ALLOW_COUNTER) throw bad('Pay-at-counter is not enabled for this shop.');
    const phone = phoneOf(body.phone);
    const seller = q(`SELECT * FROM users WHERE id=? AND role='seller'`).get(String(body.storeId || ''));
    if (!seller) throw bad('Choose a store.');
    if (!Array.isArray(body.items) || !body.items.length || body.items.length > 50) throw bad('Your cart is empty.');
    const want = new Map();
    for (const it of body.items) {
      const pid = String(it.productId || ''), n = intIn(it.qty, 1, 99, 'Quantity');
      want.set(pid, (want.get(pid) || 0) + n);
    }
    const order = tx(() => {
      let total = 0; const lines = [];
      for (const [pid, qty] of want) {
        const p = q('SELECT * FROM products WHERE id=? AND seller_id=?').get(pid, seller.id);
        if (!p) throw bad('A product in your cart is no longer sold here.');
        const r = q('UPDATE products SET stock=stock-? WHERE id=? AND stock>=?').run(qty, p.id, qty);
        if (!r.changes) throw new HttpError(409, `"${p.name}" has only ${p.stock} left.`);
        total += p.price_paise * qty; lines.push({ p, qty });
      }
      const id = uid(), code = openCode(seller.id), online = payMode === 'online';
      q(`INSERT INTO orders(id,code,seller_id,user_id,name,phone,total_paise,status,pay_mode,pay_status,created,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id, code, seller.id, user.id, user.name, phone, total, online ? 'pending_payment' : 'reserved', payMode, 'unpaid', now(), online ? now() + PAY_HOLD_MS : null);
      lines.forEach(({ p, qty }) => q('INSERT INTO order_items(order_id,product_id,name,qty,price_paise) VALUES(?,?,?,?,?)').run(id, p.id, p.name, qty, p.price_paise));
      return q('SELECT * FROM orders WHERE id=?').get(id);
    });
    if (payMode === 'counter') return { status: 201, json: { order: orderJson(order) } };

    try {
      const ro = await rzp.createOrder({ amount: order.total_paise, receipt: order.id });
      q('UPDATE orders SET rzp_order_id=? WHERE id=?').run(ro.id, order.id);
      return { status: 201, json: { order: orderJson(order), razorpay: { keyId: KEY_ID, orderId: ro.id, amount: order.total_paise, currency: 'INR', storeName: seller.store_name } } };
    } catch (e) {
      closeOrder(order, 'cancelled');
      throw new HttpError(502, 'Could not start the payment. Please try again.');
    }
  });

  route('POST', '/api/orders/:id/verify', 'customer', ({ user, params, body }) => {
    const o = q('SELECT * FROM orders WHERE id=? AND user_id=?').get(params.id, user.id);
    if (!o || o.pay_mode !== 'online' || !o.rzp_order_id) throw new HttpError(404, 'Order not found.');
    const pid = String(body.razorpay_payment_id || ''), sig = String(body.razorpay_signature || '');
    if (!/^[\w]{5,40}$/.test(pid) || !/^[0-9a-f]{64}$/.test(sig)) throw bad('Invalid payment details.');
    const expected = crypto.createHmac('sha256', KEY_SECRET).update(o.rzp_order_id + '|' + pid).digest('hex');
    if (!sameHex(expected, sig)) throw new HttpError(400, 'Payment could not be verified.');
    const done = markPaid(o, pid);
    if (done.status === 'refund_due') throw new HttpError(409, 'Your payment went through but the items sold out meanwhile. The shop will refund you.');
    return { order: orderJson(done) };
  });

  route('POST', '/api/orders/:id/cancel', 'any', ({ user, params }) => {
    const o = q('SELECT * FROM orders WHERE id=?').get(params.id);
    if (!o) throw new HttpError(404, 'Order not found.');
    const isOwner = user.role === 'customer' && o.user_id === user.id, isSeller = user.role === 'seller' && o.seller_id === user.id;
    if (!isOwner && !isSeller) throw new HttpError(404, 'Order not found.');
    if (isOwner && !['reserved', 'pending_payment'].includes(o.status)) throw new HttpError(409, 'Paid orders can only be cancelled by the shop.');
    if (!['reserved', 'pending_payment', 'ready'].includes(o.status)) throw new HttpError(409, `This order is already "${o.status}".`);
    const closed = closeOrder(o, 'cancelled', o.pay_status === 'paid' ? 'refund_due' : o.pay_status);
    return { order: orderJson(closed) };
  });

  /* --- Razorpay webhook (backup if the customer closes the page after paying) --- */
  route('POST', '/api/razorpay/webhook', null, ({ raw, req }) => {
    if (!WEBHOOK_SECRET) throw new HttpError(404, 'Not enabled.');
    const sig = String(req.headers['x-razorpay-signature'] || '');
    const expected = crypto.createHmac('sha256', WEBHOOK_SECRET).update(raw).digest('hex');
    if (!/^[0-9a-f]{64}$/.test(sig) || !sameHex(expected, sig)) throw new HttpError(400, 'Bad signature.');
    let ev; try { ev = JSON.parse(raw); } catch { throw bad('Bad JSON.'); }
    if (ev.event === 'payment.captured' || ev.event === 'order.paid') {
      const pay = ev.payload && ev.payload.payment && ev.payload.payment.entity;
      if (pay && pay.order_id) {
        const o = q('SELECT * FROM orders WHERE rzp_order_id=?').get(pay.order_id);
        if (o && pay.amount === o.total_paise && pay.currency === 'INR') markPaid(o, pay.id);
      }
    }
    return { ok: true };
  }, { raw: true });

  /* ---------- expire unpaid online orders, release stock ---------- */
  function sweep() {
    q(`SELECT * FROM orders WHERE status='pending_payment' AND expires_at<?`).all(now() - GRACE_MS).forEach((o) => closeOrder(o, 'expired'));
    q('DELETE FROM sessions WHERE expires<?').run(now());
  }
  const sweeper = setInterval(sweep, 60e3); sweeper.unref();

  /* ---------- HTTP plumbing ---------- */
  const INDEX = path.join(__dirname, 'public', 'index.html');
  function send(res, status, obj, headers = {}) {
    const body = JSON.stringify(obj);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...baseHeaders, ...headers });
    res.end(body);
  }
  const baseHeaders = { 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin' };
  function readBody(req, limit = 1.2e6) {
    return new Promise((resolve, reject) => {
      let n = 0; const chunks = [];
      req.on('data', (c) => { n += c.length; if (n > limit) { reject(new HttpError(413, 'Request too large.')); req.destroy(); } else chunks.push(c); });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost'), p = url.pathname;
      if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', ...baseHeaders });
        return res.end(fs.readFileSync(INDEX));
      }
      if (!p.startsWith('/api/')) return send(res, 404, { error: 'Not found' });
      const r = routes.find((x) => x.method === req.method && x.re.test(p));
      if (!r) return send(res, 404, { error: 'Not found' });
      const isWebhook = r.raw;
      if (req.method !== 'GET' && !isWebhook && req.headers['x-requested-with'] !== 'QuickCart') throw new HttpError(403, 'Forbidden.');
      const m = p.match(r.re), params = {};
      r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
      let user = null;
      if (r.role) {
        user = userFromReq(req);
        if (!user) throw new HttpError(401, 'Please log in.');
        if (r.role !== 'any' && user.role !== r.role) throw new HttpError(403, 'Not allowed for this account type.');
      }
      let raw = '', body = {};
      if (req.method !== 'GET' && req.method !== 'DELETE') {
        raw = await readBody(req);
        if (!r.raw && raw) { try { body = JSON.parse(raw); } catch { throw bad('Invalid JSON.'); } }
        if (body === null || typeof body !== 'object' || Array.isArray(body)) throw bad('Invalid request.');
      }
      const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').toString().split(',')[0].trim();
      const out = await r.handler({ req, res, user, params, body, raw, query: url.searchParams, ip });
      if (out && out.json) send(res, out.status || 200, out.json, out.headers);
      else send(res, 200, out || { ok: true });
    } catch (e) {
      if (e instanceof HttpError) return send(res, e.status, { error: e.message });
      console.error(e);
      send(res, 500, { error: 'Something went wrong.' });
    }
  });

  return { server, db, sweep, close() { clearInterval(sweeper); server.close(); db.close(); } };
}

module.exports = { createApp };

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  const app = createApp();
  app.server.listen(port, () => console.log(`QuickCart running on http://localhost:${port}`));
}
