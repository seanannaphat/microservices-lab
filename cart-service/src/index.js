const express = require('express');
const { pool, waitForDb, migrate } = require('./db');
const { fetchWithCircuit, getAllCircuitStates } = require('./lib/http');

const app = express();
app.use(express.json());

const PORT = Number(process.env.PORT || 3002);
const PRODUCT_SERVICE_URL = process.env.PRODUCT_SERVICE_URL || 'http://localhost:3001';

const httpError = (status, code, extra = {}) =>
  Object.assign(new Error(code), { status, code, ...extra });

// --- Health (includes circuit breaker states for Step 5.6) ---
app.get('/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({
      service: 'cart-service',
      status: 'UP',
      db: 'UP',
      circuits: getAllCircuitStates(),
    });
  } catch {
    res.status(503).json({
      service: 'cart-service',
      status: 'DOWN',
      db: 'DOWN',
      circuits: getAllCircuitStates(),
    });
  }
});

// --- Get User Cart ---
app.get('/cart/:userId', async (req, res, next) => {
  try {
    const [items] = await pool.query(
      'SELECT product_id, product_name, unit_price, qty FROM cart_items WHERE user_id = ? ORDER BY id',
      [req.params.userId]
    );

    // Enrich / verify product availability via Circuit Breaker (Step 5.6)
    const enriched = [];
    for (const item of items) {
      let productRes;
      try {
        productRes = await fetchWithCircuit(
          'product-service',
          `${PRODUCT_SERVICE_URL}/products/${item.product_id}`,
          { headers: { 'x-request-id': req.headers['x-request-id'] || '' } }
        );
      } catch (err) {
        if (err.code === 'CIRCUIT_OPEN') {
          throw httpError(503, 'PRODUCT_SERVICE_CIRCUIT_OPEN');
        }
        throw httpError(503, 'PRODUCT_SERVICE_UNAVAILABLE');
      }

      if (productRes.ok) {
        const p = await productRes.json();
        enriched.push({
          ...item,
          product_name: p.name,
          unit_price: p.price,
        });
      } else {
        enriched.push(item);
      }
    }

    const total = enriched.reduce((sum, item) => sum + Number(item.unit_price) * item.qty, 0);
    res.json({
      userId: req.params.userId,
      user_id: req.params.userId,
      items: enriched,
      total: Number(total.toFixed(2)),
    });
  } catch (err) {
    next(err);
  }
});

// --- Add or Increment Item in Cart ---
app.post('/cart/:userId/items', async (req, res, next) => {
  try {
    const body = req.body || {};
    const product_id = body.product_id ?? body.productId;
    const qty = body.qty;
    if (!Number.isInteger(product_id) || product_id <= 0 || !Number.isInteger(qty) || qty <= 0) {
      throw httpError(400, 'VALIDATION_ERROR', {
        details: ['product_id and qty must be positive integers'],
      });
    }

    let productRes;
    try {
      productRes = await fetchWithCircuit(
        'product-service',
        `${PRODUCT_SERVICE_URL}/products/${product_id}`,
        { headers: { 'x-request-id': req.headers['x-request-id'] || '' } }
      );
    } catch (err) {
      if (err.code === 'CIRCUIT_OPEN') {
        throw httpError(503, 'PRODUCT_SERVICE_CIRCUIT_OPEN');
      }
      throw httpError(503, 'PRODUCT_SERVICE_UNAVAILABLE');
    }

    if (productRes.status === 404) {
      throw httpError(404, 'PRODUCT_NOT_FOUND');
    }
    if (!productRes.ok) {
      throw httpError(502, 'PRODUCT_SERVICE_ERROR');
    }

    const product = await productRes.json();

    const [existing] = await pool.query(
      'SELECT qty FROM cart_items WHERE user_id = ? AND product_id = ?',
      [req.params.userId, product_id]
    );
    const newQty = (existing.length ? existing[0].qty : 0) + qty;

    if (product.stock < newQty) {
      throw httpError(409, 'INSUFFICIENT_STOCK', {
        available: product.stock,
        requested: newQty,
      });
    }

    await pool.query(
      `INSERT INTO cart_items (user_id, product_id, product_name, unit_price, qty)
       VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         product_name = VALUES(product_name),
         unit_price = VALUES(unit_price),
         qty = qty + VALUES(qty)`,
      [req.params.userId, product_id, product.name, product.price, qty]
    );

    const [items] = await pool.query(
      'SELECT product_id, product_name, unit_price, qty FROM cart_items WHERE user_id = ? ORDER BY id',
      [req.params.userId]
    );
    const total = items.reduce((sum, item) => sum + Number(item.unit_price) * item.qty, 0);
    res.status(201).json({
      userId: req.params.userId,
      user_id: req.params.userId,
      items,
      total: Number(total.toFixed(2)),
    });
  } catch (err) {
    next(err);
  }
});

// --- Update Item Quantity ---
app.put('/cart/:userId/items/:productId', async (req, res, next) => {
  try {
    const { qty } = req.body || {};
    if (!Number.isInteger(qty) || qty < 0) {
      throw httpError(400, 'VALIDATION_ERROR', { details: ['qty must be an integer >= 0'] });
    }

    if (qty === 0) {
      await pool.query('DELETE FROM cart_items WHERE user_id = ? AND product_id = ?', [
        req.params.userId,
        req.params.productId,
      ]);
    } else {
      const [r] = await pool.query(
        'UPDATE cart_items SET qty = ? WHERE user_id = ? AND product_id = ?',
        [qty, req.params.userId, req.params.productId]
      );
      if (!r.affectedRows) throw httpError(404, 'CART_ITEM_NOT_FOUND');
    }

    const [items] = await pool.query(
      'SELECT product_id, product_name, unit_price, qty FROM cart_items WHERE user_id = ? ORDER BY id',
      [req.params.userId]
    );
    const total = items.reduce((sum, item) => sum + Number(item.unit_price) * item.qty, 0);
    res.json({
      userId: req.params.userId,
      user_id: req.params.userId,
      items,
      total: Number(total.toFixed(2)),
    });
  } catch (err) {
    next(err);
  }
});

// --- Remove Single Item ---
app.delete('/cart/:userId/items/:productId', async (req, res, next) => {
  try {
    const [r] = await pool.query(
      'DELETE FROM cart_items WHERE user_id = ? AND product_id = ?',
      [req.params.userId, req.params.productId]
    );
    if (!r.affectedRows) throw httpError(404, 'CART_ITEM_NOT_FOUND');
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

// --- Clear Entire Cart ---
app.delete('/cart/:userId', async (req, res, next) => {
  try {
    await pool.query('DELETE FROM cart_items WHERE user_id = ?', [req.params.userId]);
    res.status(204).end();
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
  app.listen(PORT, () => console.log(`cart-service listening on :${PORT}`));
})();