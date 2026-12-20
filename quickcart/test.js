'use strict';
// End-to-end test: starts the server on a temp database and drives the real HTTP API.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const os = require('node:os'); const path = require('node:path'); const fs = require('node:fs');
const { createApp } = require('./server');

const tmp = path.join(os.tmpdir(), 'qc-test-' + Date.now() + '.db');
const SECRET = 'test_secret', WH = 'wh_secret';
let rzpCount = 0;
const app = createApp({
  dbPath: tmp, noImageFetch: true,
  env: { RAZORPAY_KEY_ID: 'rzp_test_x', RAZORPAY_KEY_SECRET: SECRET, RAZORPAY_WEBHOOK_SECRET: WH },
  rzp: { async createOrder({ amount }) { return { id: 'order_T' + (++rzpCount), amount }; } },
});
let base;
function client() {
  let cookie = '';
  return async (method, url, body, extra = {}) => {
    const r = await fetch(base + url, { method, headers: { 'X-Requested-With': 'QuickCart', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...extra.headers }, body: body ? JSON.stringify(body) : undefined });
    const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    let j = {}; try { j = await r.json(); } catch {}
    return { status: r.status, ...j };
  };
}
const sign = (orderId, payId) => crypto.createHmac('sha256', SECRET).update(orderId + '|' + payId).digest('hex');
let n = 0; const ok = (m) => console.log('  ✓ ' + m);

(async () => {
  await new Promise((r) => app.server.listen(0, r)); base = 'http://127.0.0.1:' + app.server.address().port;
  const S = client(), C = client(), C2 = client(), S2 = client(), anon = client();

  let r = await anon('GET', '/api/config'); assert.equal(r.onlinePayments, true); ok('config reports online payments on');

  r = await S('POST', '/api/signup', { role: 'seller', name: 'Ravi', email: 'ravi@shop.in', password: 'password1', phone: '9876543210', storeName: 'Ravi Mart', address: '12 MG Road' });
  assert.equal(r.status, 201); r = await S('GET', '/api/seller/products'); assert.equal(r.products.length, 7); ok('seller signup pre-lists 7 starter products');
  const prods = r.products, rice = prods.find((p) => p.name.startsWith('Tata Salt'));
  assert.equal(rice.stock, 10); assert.equal(rice.price, 30); ok('starter product has price and default stock');

  r = await C('POST', '/api/signup', { role: 'customer', name: 'Asha', email: 'asha@x.in', password: 'password1', phone: '9123456780' }); assert.equal(r.status, 201);
  r = await C2('POST', '/api/signup', { role: 'customer', name: 'Bala', email: 'bala@x.in', password: 'password1', phone: '9123456781' }); assert.equal(r.status, 201);
  r = await S2('POST', '/api/signup', { role: 'seller', name: 'Other', email: 'o@shop.in', password: 'password1', phone: '9000000000', storeName: 'Other Store', address: '5 Lake Road', starter: false });
  assert.equal(r.status, 201); ok('signups work; starter can be skipped');

  assert.equal((await anon('GET', '/api/stores')).status, 401);
  assert.equal((await C('GET', '/api/seller/products')).status, 403);
  assert.equal((await S('POST', '/api/orders', { storeId: 'x', items: [], phone: '9876543210' })).status, 403);
  assert.equal((await C('POST', '/api/logout', undefined, { headers: { 'X-Requested-With': '' } })).status, 403);
  ok('auth, role checks and CSRF header enforced');

  assert.equal((await anon('POST', '/api/login', { role: 'customer', email: 'asha@x.in', password: 'wrongwrong' })).status, 401);
  assert.equal((await anon('POST', '/api/login', { role: 'seller', email: 'asha@x.in', password: 'password1' })).status, 401);
  assert.equal((await anon('POST', '/api/login', { role: 'customer', email: 'asha@x.in', password: 'password1' })).status, 200);
  const row = app.db.prepare("SELECT pw_hash FROM users WHERE email='asha@x.in'").get(); assert.ok(!row.pw_hash.includes('password1'));
  ok('login checks password and account type; password stored hashed');

  const store = (await C('GET', '/api/stores')).stores.find((s) => s.name === 'Ravi Mart');
  const salt = (await C('GET', `/api/stores/${store.id}/products`)).products.find((p) => p.name.startsWith('Tata Salt'));

  // counter order
  r = await C('POST', '/api/orders', { storeId: store.id, payMode: 'counter', phone: '9123456780', items: [{ productId: salt.id, qty: 2 }] });
  assert.equal(r.status, 201); assert.equal(r.order.status, 'reserved'); assert.equal(r.order.total, 60); assert.match(r.order.code, /^\d{6}$/);
  const counterOrder = r.order;
  let stock = () => app.db.prepare('SELECT stock FROM products WHERE id=?').get(salt.id).stock;
  assert.equal(stock(), 8); ok('counter order reserves stock (10 -> 8)');

  r = await C('POST', '/api/orders', { storeId: store.id, payMode: 'counter', phone: '9123456780', items: [{ productId: salt.id, qty: 9 }] });
  assert.equal(r.status, 409); assert.equal(stock(), 8); ok('cannot order more than stock; stock unchanged');

  // price tampering is impossible: server uses its own price
  r = await C('POST', '/api/orders', { storeId: store.id, payMode: 'counter', phone: '9123456780', items: [{ productId: salt.id, qty: 1, price: 1 }] });
  assert.equal(r.order.total, 30); await C('POST', `/api/orders/${r.order.id}/cancel`, {}); assert.equal(stock(), 8); ok('client-sent price ignored; cancel restocks');

  // race on last unit
  await S('PUT', `/api/seller/products/${salt.id}`, { stock: 1 });
  const race = await Promise.all([C, C2].map((c) => c('POST', '/api/orders', { storeId: store.id, payMode: 'counter', phone: '9123456780', items: [{ productId: salt.id, qty: 1 }] })));
  assert.deepEqual(race.map((x) => x.status).sort(), [201, 409]); assert.equal(stock(), 0); ok('two buyers racing for last unit: exactly one wins');
  const winner = race.find((x) => x.status === 201).order;
  await S('PUT', `/api/seller/products/${salt.id}`, { stock: 20 });

  // online order
  r = await C('POST', '/api/orders', { storeId: store.id, payMode: 'online', phone: '9123456780', items: [{ productId: salt.id, qty: 3 }] });
  assert.equal(r.status, 201); assert.equal(r.order.status, 'pending_payment'); assert.equal(r.order.code, null); assert.equal(r.razorpay.amount, 9000); assert.equal(stock(), 17);
  const on = r; ok('online order: pending, code hidden, amount in paise, stock held');
  assert.equal((await C('POST', `/api/orders/${on.order.id}/verify`, { razorpay_payment_id: 'pay_ABC12345', razorpay_signature: 'a'.repeat(64) })).status, 400);
  assert.equal((await C2('POST', `/api/orders/${on.order.id}/verify`, { razorpay_payment_id: 'pay_ABC12345', razorpay_signature: sign(on.razorpay.orderId, 'pay_ABC12345') })).status, 404);
  r = await C('POST', `/api/orders/${on.order.id}/verify`, { razorpay_payment_id: 'pay_ABC12345', razorpay_signature: sign(on.razorpay.orderId, 'pay_ABC12345') });
  assert.equal(r.status, 200); assert.equal(r.order.status, 'ready'); assert.equal(r.order.payStatus, 'paid'); assert.match(r.order.code, /^\d{6}$/);
  ok('bad/foreign signature rejected; correct signature marks paid and reveals code');

  // webhook path
  r = await C('POST', '/api/orders', { storeId: store.id, payMode: 'online', phone: '9123456780', items: [{ productId: salt.id, qty: 1 }] });
  const hookOrder = r, body = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_HOOK1', order_id: r.razorpay.orderId, amount: 3000, currency: 'INR' } } } });
  const raw = (b, secret) => fetch(base + '/api/razorpay/webhook', { method: 'POST', headers: { 'X-Razorpay-Signature': crypto.createHmac('sha256', secret).update(b).digest('hex') }, body: b });
  assert.equal((await raw(body, 'wrong')).status, 400);
  assert.equal((await raw(body, WH)).status, 200);
  r = await C('GET', '/api/orders'); assert.equal(r.orders.find((o) => o.id === hookOrder.order.id).status, 'ready'); ok('webhook: bad signature rejected, valid one marks order paid');

  // expiry releases stock; late payment re-reserves
  r = await C('POST', '/api/orders', { storeId: store.id, payMode: 'online', phone: '9123456780', items: [{ productId: salt.id, qty: 2 }] });
  const before = stock(); app.db.prepare('UPDATE orders SET expires_at=? WHERE id=?').run(Date.now() - 3600e3, r.order.id); app.sweep();
  assert.equal(stock(), before + 2); assert.equal(app.db.prepare('SELECT status FROM orders WHERE id=?').get(r.order.id).status, 'expired'); ok('unpaid online order expires and stock is released');
  let r2 = await C('POST', `/api/orders/${r.order.id}/verify`, { razorpay_payment_id: 'pay_LATE1', razorpay_signature: sign(r.razorpay.orderId, 'pay_LATE1') });
  assert.equal(r2.status, 200); assert.equal(r2.order.status, 'ready'); assert.equal(stock(), before); ok('late payment re-takes stock when available');
  r = await C('POST', '/api/orders', { storeId: store.id, payMode: 'online', phone: '9123456780', items: [{ productId: salt.id, qty: stock() }] });
  app.db.prepare('UPDATE orders SET expires_at=? WHERE id=?').run(Date.now() - 3600e3, r.order.id); app.sweep();
  await S('PUT', `/api/seller/products/${salt.id}`, { stock: 0 });
  r2 = await C('POST', `/api/orders/${r.order.id}/verify`, { razorpay_payment_id: 'pay_LATE2', razorpay_signature: sign(r.razorpay.orderId, 'pay_LATE2') });
  assert.equal(r2.status, 409); assert.equal(app.db.prepare('SELECT status FROM orders WHERE id=?').get(r.order.id).status, 'refund_due'); ok('late payment with no stock is flagged refund_due');

  // seller handover
  r = await S('GET', '/api/seller/orders'); assert.ok(r.orders.length >= 4);
  assert.equal((await S2('GET', '/api/seller/orders')).orders.length, 0); ok('seller sees only own store orders');
  assert.equal((await S2('POST', `/api/seller/orders/${winner.id}/collect`, { method: 'cash' })).status, 404);
  assert.equal((await S('POST', `/api/seller/orders/${winner.id}/collect`, {})).status, 400);
  r = await S('POST', `/api/seller/orders/${winner.id}/collect`, { method: 'upi' });
  assert.equal(r.order.status, 'collected'); assert.equal(r.order.payStatus, 'paid'); assert.equal(r.order.payMethod, 'upi');
  assert.equal((await S('POST', `/api/seller/orders/${winner.id}/collect`, { method: 'upi' })).status, 409); ok('counter order: must record payment method; cannot be handed over twice');
  assert.equal((await C2('POST', `/api/orders/${counterOrder.id}/cancel`, {})).status, 404); ok("customers cannot touch other customers' orders");

  // validation
  assert.equal((await S('POST', '/api/seller/products', { name: 'X', cat: 'Y', price: -5, stock: 1 })).status, 400);
  assert.equal((await S('POST', '/api/seller/products', { name: 'X', cat: 'Y', price: 5, stock: 1.5 })).status, 400);
  assert.equal((await S('POST', '/api/seller/products', { name: 'X', cat: 'Y', price: 5, stock: 1, img: 'javascript:alert(1)' })).status, 400);
  r = await S('POST', '/api/seller/products', { name: '<img src=x onerror=alert(1)>', cat: 'Y', price: 12.5, stock: 3, img: 'data:image/jpeg;base64,/9j/AAAA' }); assert.equal(r.status, 201);
  assert.equal(r.product.price, 12.5); ok('input validation: bad price/stock/picture rejected');
  console.log('\nALL TESTS PASSED'); app.close(); fs.rmSync(tmp, { force: true }); process.exit(0);
})().catch((e) => { console.error('\nTEST FAILED:', e); app.close(); process.exit(1); });
