const express = require('express');
const crypto = require('crypto');
const { pool, waitForDb, migrate } = require('./db');
const { fetchWithCircuit, getAllCircuitStates } = require('./lib/http');

const app = express();
app.use(express.json());

const PORT = Number(process.env.PORT || 3003);
const PRODUCT_SERVICE_URL = process.env.PRODUCT_SERVICE_URL || 'http://localhost:3001';
const CART_SERVICE_URL = process.env.CART_SERVICE_URL || 'http://localhost:3002';

// In-memory idempotency store (keyed by `${userId}:${idempotencyKey}`)
const idempotencyStore = new Map();

const httpError = (status, code, extra = {}) =>
  Object.assign(new Error(code), { status, code, ...extra });

// --- Health (includes circuit breaker states for Step 5.6) ---
app.get('/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({
      service: 'order-service',
      status: 'UP',
      db: 'UP',
      circuits: getAllCircuitStates(),
    });
  } catch {
    res.status(503).json({
      service: 'order-service',
      status: 'DOWN',
      db: 'DOWN',
      circuits: getAllCircuitStates(),
    });
  }
});

// --- Checkout: Create Order from Cart (Level 2 & Level 5 Saga/Idempotency) ---
app.post('/orders', async (req, res, next) => {
  try {
    const user_id = req.headers['x-user-id'] || (req.body && req.body.user_id);
    if (!user_id || typeof user_id !== 'string') {
      throw httpError(400, 'VALIDATION_ERROR', { details: ['user_id is required'] });
    }

    const reqHeaders = {
      'Content-Type': 'application/json',
      ...(req.headers['x-request-id'] && { 'x-request-id': req.headers['x-request-id'] }),
    };

    // Level 5: Idempotency check
    const idempotencyKey = req.headers['idempotency-key'];
    const cacheKey = idempotencyKey ? `${user_id}:${idempotencyKey}` : null;
    if (cacheKey && idempotencyStore.has(cacheKey)) {
      return res.status(200).json(idempotencyStore.get(cacheKey));
    }

    // 1. Fetch user's cart from cart-service via Circuit Breaker
    let cartRes;
    try {
      cartRes = await fetchWithCircuit(
        'cart-service',
        `${CART_SERVICE_URL}/cart/${encodeURIComponent(user_id)}`,
        { headers: reqHeaders }
      );
    } catch {
      throw httpError(503, 'CART_SERVICE_UNAVAILABLE');
    }
    if (!cartRes.ok) {
      throw httpError(502, 'CART_SERVICE_ERROR');
    }

    const cart = await cartRes.json();
    if (!cart.items || !cart.items.length) {
      throw httpError(400, 'EMPTY_CART');
    }

    const orderId = `ord_${crypto.randomUUID().slice(0, 8)}`;

    // 2. Reserve stock in product-service via Circuit Breaker
    let reserveRes;
    try {
      reserveRes = await fetchWithCircuit(
        'product-service',
        `${PRODUCT_SERVICE_URL}/products/reserve`,
        {
          method: 'POST',
          headers: reqHeaders,
          body: JSON.stringify({
            order_id: orderId,
            items: cart.items.map((i) => ({ product_id: i.product_id, qty: i.qty })),
          }),
        }
      );
    } catch {
      throw httpError(503, 'PRODUCT_SERVICE_UNAVAILABLE');
    }

    if (!reserveRes.ok) {
      const errBody = await reserveRes.json().catch(() => ({}));
      throw httpError(reserveRes.status, errBody.error || 'STOCK_RESERVATION_FAILED', errBody);
    }

    // Level 5: Payment simulation & compensating release
    if (req.headers['x-simulate-payment'] === 'fail') {
      await fetchWithCircuit(
        'product-service',
        `${PRODUCT_SERVICE_URL}/products/release`,
        {
          method: 'POST',
          headers: reqHeaders,
          body: JSON.stringify({ order_id: orderId }),
        }
      ).catch(() => {});

      await pool.query(
        'INSERT INTO orders (id, user_id, total, status) VALUES (?, ?, ?, ?)',
        [orderId, user_id, cart.total, 'FAILED']
      ).catch(() => {});

      return res.status(402).json({
        id: orderId,
        user_id,
        status: 'FAILED',
        error: 'PAYMENT_FAILED',
      });
    }

    // 3. Persist order + order_items in order_db (release stock if DB write fails)
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query(
        'INSERT INTO orders (id, user_id, total, status) VALUES (?, ?, ?, ?)',
        [orderId, user_id, cart.total, 'CONFIRMED']
      );
      for (const item of cart.items) {
        await conn.query(
          'INSERT INTO order_items (order_id, product_id, product_name, unit_price, qty) VALUES (?, ?, ?, ?, ?)',
          [orderId, item.product_id, item.product_name, item.unit_price, item.qty]
        );
      }
      await conn.commit();
    } catch (dbErr) {
      await conn.rollback();
      await fetchWithCircuit(
        'product-service',
        `${PRODUCT_SERVICE_URL}/products/release`,
        {
          method: 'POST',
          headers: reqHeaders,
          body: JSON.stringify({ order_id: orderId }),
        }
      ).catch(() => {});
      throw dbErr;
    } finally {
      conn.release();
    }

    // 4. Clear user's cart in cart-service
    await fetchWithCircuit(
      'cart-service',
      `${CART_SERVICE_URL}/cart/${encodeURIComponent(user_id)}`,
      { method: 'DELETE', headers: reqHeaders }
    ).catch(() => {});

    const orderPayload = {
      id: orderId,
      user_id,
      status: 'CONFIRMED',
      items: cart.items,
      total: cart.total,
    };

    if (cacheKey) {
      idempotencyStore.set(cacheKey, orderPayload);
    }

    res.status(201).json(orderPayload);
  } catch (err) {
    next(err);
  }
});

// --- List Orders ---
app.get('/orders', async (req, res, next) => {
  try {
    const user_id = req.headers['x-user-id'] || req.query.user_id;
    const [orders] = user_id
      ? await pool.query('SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC', [user_id])
      : await pool.query('SELECT * FROM orders ORDER BY created_at DESC');
    res.json({ data: orders });
  } catch (err) {
    next(err);
  }
});

// --- Get Order Details (Enforce ownership if x-user-id is present) ---
app.get('/orders/:id', async (req, res, next) => {
  try {
    const [orders] = await pool.query('SELECT * FROM orders WHERE id = ?', [req.params.id]);
    if (!orders.length) throw httpError(404, 'ORDER_NOT_FOUND');

    const requesterId = req.headers['x-user-id'];
    if (requesterId && requesterId !== 'admin' && orders[0].user_id !== requesterId) {
      throw httpError(404, 'ORDER_NOT_FOUND');
    }

    const [items] = await pool.query(
      'SELECT product_id, product_name, unit_price, qty FROM order_items WHERE order_id = ?',
      [req.params.id]
    );
    res.json({ ...orders[0], items });
  } catch (err) {
    next(err);
  }
});

// --- Cancel Order & Release Stock ---
app.post('/orders/:id/cancel', async (req, res, next) => {
  try {
    const [orders] = await pool.query('SELECT * FROM orders WHERE id = ?', [req.params.id]);
    if (!orders.length) throw httpError(404, 'ORDER_NOT_FOUND');

    const requesterId = req.headers['x-user-id'];
    if (requesterId && requesterId !== 'admin' && orders[0].user_id !== requesterId) {
      throw httpError(404, 'ORDER_NOT_FOUND');
    }

    if (orders[0].status === 'CANCELLED') {
      return res.json({ ...orders[0], idempotent: true });
    }

    const reqHeaders = {
      'Content-Type': 'application/json',
      ...(req.headers['x-request-id'] && { 'x-request-id': req.headers['x-request-id'] }),
    };

    let releaseRes;
    try {
      releaseRes = await fetchWithCircuit(
        'product-service',
        `${PRODUCT_SERVICE_URL}/products/release`,
        {
          method: 'POST',
          headers: reqHeaders,
          body: JSON.stringify({ order_id: req.params.id }),
        }
      );
    } catch {
      throw httpError(503, 'PRODUCT_SERVICE_UNAVAILABLE');
    }

    if (!releaseRes.ok) {
      throw httpError(502, 'STOCK_RELEASE_FAILED');
    }

    await pool.query("UPDATE orders SET status = 'CANCELLED' WHERE id = ?", [req.params.id]);
    const [updated] = await pool.query('SELECT * FROM orders WHERE id = ?', [req.params.id]);
    res.json(updated[0]);
  } catch (err) {
    next(err);
  }
});

// --- 404 & Error Handlers ---
app.use((req, res) => res.status(404).json({ error: 'NOT_FOUND' }));

app.use((err, req, res, next) => {
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  res.status(status).json({
    error: err.code || (status < 500 ? 'BAD_REQUEST' : 'INTERNAL_ERROR'),
    ...(err.details && { details: err.details }),
  });
});

(async () => {
  await waitForDb();
  await migrate();
  app.listen(PORT, () => console.log(`order-service listening on :${PORT}`));
})();