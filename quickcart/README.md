# QuickCart – click & collect shop

Customers choose a store, add in-stock products to a cart, and either **pay online (Razorpay)** or
**reserve and pay at the counter**. They get a 6-digit pickup code and collect from the store.
Sellers log in to manage products, prices, photos and stock, and to hand over orders.

No packages to install. You only need **Node.js 22.9 or newer** (https://nodejs.org).

## 1. Run it on your computer

    cp .env.example .env        # (Windows: copy .env.example .env)
    npm start                   # or: node --no-warnings --env-file-if-exists=.env server.js

Open http://localhost:3000. With no Razorpay keys, only "pay at the store" is offered.
Run the automated checks any time with `npm test`.

## 2. Turn on online payments (Razorpay)

1. Create an account at https://razorpay.com and complete business KYC (PAN, bank account, GST if registered).
2. Dashboard → Account & Settings → API Keys → generate **Test** keys. Put them in `.env`:
   `RAZORPAY_KEY_ID=rzp_test_...` and `RAZORPAY_KEY_SECRET=...`, then restart.
3. Make a test order as a customer, choose "Pay online", and pay with Razorpay's test UPI/card details
   (Dashboard → Test mode shows them). No real money moves in test mode.
4. Webhook (backup in case a customer closes the page right after paying): Dashboard → Webhooks → add
   `https://YOUR-SITE/api/razorpay/webhook`, event **payment.captured** (and **order.paid**), choose a secret,
   and put the same secret in `RAZORPAY_WEBHOOK_SECRET`.
5. Keep payment **auto-capture** enabled in Razorpay settings (it is by default).
6. When happy, swap in your **Live** keys (`rzp_live_...`) and set `COOKIE_SECURE=1`.

How payment safety works: the server creates the Razorpay order with the price from its own database,
and only marks an order paid after verifying Razorpay's signature (or a signed webhook). The browser
can never mark an order as paid, and customers cannot change prices.

## 3. Put it online (so customers can use it from their phones)

It is one Node process plus one database file. Any host that runs Node 22 works, for example:

* **A small VPS** (DigitalOcean, Hetzner, AWS Lightsail, ~₹400–600/month): install Node, copy this folder,
  run with `pm2` or systemd, and put **Caddy** or **Nginx** in front for free HTTPS.
* **Render / Railway / Fly.io**: create a Node web service with start command `npm start`, add the
  environment variables from `.env.example`, and **attach a persistent disk**; set `DB_PATH` to a path on
  that disk (otherwise the database is wiped on every deploy).

HTTPS is required for real payments. Run exactly **one** instance (the database is a single file).

## 4. Before you take real customers – checklist

- [ ] Every product has your real price and real stock (starter prices are only indicative MRPs).
- [ ] Test the full flow with Razorpay **test** keys, including a refund from the Razorpay dashboard.
- [ ] HTTPS on, `COOKIE_SECURE=1`, live keys set, webhook added.
- [ ] **Back up `data.db`** daily (copy the file while the server is stopped, or use `sqlite3 data.db ".backup backup.db"`).
- [ ] Add your shop's refund/return policy and privacy policy; you collect names, phones and emails.
- [ ] If you are GST-registered, issue GST invoices (this app gives a pickup code, not a tax invoice).

## 5. How an order works

* **Pay online:** stock is held for 15 minutes while the customer pays. Paid → "Paid · ready for pickup".
  Not paid in time → order expires and stock returns. If a customer pays just after the hold ended, the
  app re-takes the stock if there is some, otherwise it flags the order **Refund due**.
* **Pay at the counter:** items are reserved immediately. At pickup the seller picks UPI / cash / card and
  taps "Take payment & hand over". Customers or the seller can cancel to release the stock.
* **Refunds:** cancelling a paid order marks it **Refund due**; refund it from the Razorpay dashboard.

## 6. Known limits (honest list)

* Each seller account is one store; there is no staff-login separate from the owner login.
* No password reset by email yet, no SMS/WhatsApp alerts, no automatic refunds through the API.
* Product photos are stored in the database (resized in the browser to about 480 px).
* Starter-catalog photos come from Open Food Facts (CC BY-SA) when found; prices are Dec 2026 snapshots.
* Single server / single SQLite file: fine for a shop, not for thousands of orders per minute.
