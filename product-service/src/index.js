const express = require('express');
const { pool, waitForDb, migrate } = require('./db');

const app = express();
app.use(express.json());
const PORT = Number(process.env.PORT || 3001);

// --- Helpers ---
const httpError = (status, code, extra = {}) =>
  Object.assign(new Error(code), { status, code, ...extra });

function validateProduct(body, { partial = false } = {}) {
  const errors = [];
  const { name, description, price, stock } = body || {};

  if (!partial || name !== undefined) {
    if (typeof name !== 'string' || name.trim() === '') {
      errors.push('name is required');
    }
  }
  if (!partial || price !== undefined) {
    if (typeof price !== 'number' || price < 0) {
      errors.push('price must be a number >= 0');
    }
  }
  if (stock !== undefined && (!Number.isInteger(stock) || stock < 0)) {
    errors.push('stock must be an integer >= 0');
  }
  if (description !== undefined && typeof description !== 'string') {
    errors.push('description must be a string');
  }

  if (errors.length) {
    throw httpError(400, 'VALIDATION_ERROR', { details: errors });
  }
}

// --- Health ---
app.get('/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ service: 'product-service', status: 'UP', db: 'UP' });
  } catch {
    res.status(503).json({ service: 'product-service', status: 'DOWN', db: 'DOWN' });
  }
});

// --- Level 1: CRUD ---
app.get('/products', async (req, res, next) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 20, 100);
    const offset = Number(req.query.offset) || 0;
    const q = req.query.q ? `%${req.query.q}%` : '%';
    const [rows] = await pool.query(
      'SELECT * FROM products WHERE name LIKE ? ORDER BY id LIMIT ? OFFSET ?',
      [q, limit, offset]
    );
    res.json({ data: rows, limit, offset });
  } catch (err) {
    next(err);
  }
});

app.get('/products/:id', async (req, res, next) => {
  try {
    const [rows] = await pool.query('SELECT * FROM products WHERE id = ?', [req.params.id]);
    if (!rows.length) throw httpError(404, 'PRODUCT_NOT_FOUND');
    res.json(rows[0]);
  } catch (err) {
    next(err);
  }
});

app.post('/products', async (req, res, next) => {
  try {
    validateProduct(req.body);
    const { name, description = null, price, stock = 0 } = req.body;
    const [r] = await pool.query(
      'INSERT INTO products (name, description, price, stock) VALUES (?, ?, ?, ?)',
      [name.trim(), description, price, stock]
    );
    const [rows] = await pool.query('SELECT * FROM products WHERE id = ?', [r.insertId]);
    res.status(201).json(rows[0]);
  } catch (err) {
    next(err);
  }
});

app.put('/products/:id', async (req, res, next) => {
  try {
    validateProduct(req.body, { partial: true });
    const fields = ['name', 'description', 'price', 'stock'].filter(
      (f) => req.body[f] !== undefined
    );
    if (!fields.length) throw httpError(400, 'NO_FIELDS_TO_UPDATE');
    const sql = `UPDATE products SET ${fields.map((f) => `${f} = ?`).join(', ')} WHERE id = ?`;
    const [r] = await pool.query(sql, [...fields.map((f) => req.body[f]), req.params.id]);
    if (!r.affectedRows) throw httpError(404, 'PRODUCT_NOT_FOUND');
    const [rows] = await pool.query('SELECT * FROM products WHERE id = ?', [req.params.id]);
    res.json(rows[0]);
  } catch (err) {
    next(err);
  }
});

app.delete('/products/:id', async (req, res, next) => {
  try {
    const [r] = await pool.query('DELETE FROM products WHERE id = ?', [req.params.id]);
    if (!r.affectedRows) throw httpError(404, 'PRODUCT_NOT_FOUND');
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

// --- Level 2: Stock Reservation & Release ---
app.post('/products/reserve', async (req, res, next) => {
  const { order_id, items } = req.body || {};
  if (!order_id || !Array.isArray(items) || !items.length) {
    return next(httpError(400, 'INVALID_RESERVATION_PAYLOAD'));
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    // Idempotency check: if order_id already reserved, return existing record
    const [existing] = await conn.query(
      'SELECT * FROM stock_reservations WHERE order_id = ?',
      [order_id]
    );
    if (existing.length) {
      await conn.commit();
      return res.json({ order_id, status: existing[0].status, idempotent: true });
    }

    for (const item of items) {
      const [rows] = await conn.query(
        'SELECT id, stock FROM products WHERE id = ? FOR UPDATE',
        [item.product_id]
      );
      if (!rows.length) {
        throw httpError(404, 'PRODUCT_NOT_FOUND', { product_id: item.product_id });
      }
      if (rows[0].stock < item.qty) {
        throw httpError(409, 'INSUFFICIENT_STOCK', {
          product_id: item.product_id,
          available: rows[0].stock,
          requested: item.qty,
        });
      }
      await conn.query('UPDATE products SET stock = stock - ? WHERE id = ?', [
        item.qty,
        item.product_id,
      ]);
    }

    await conn.query(
      'INSERT INTO stock_reservations (order_id, items, status) VALUES (?, ?, ?)',
      [order_id, JSON.stringify(items), 'RESERVED']
    );

    await conn.commit();
    res.status(201).json({ order_id, status: 'RESERVED' });
  } catch (err) {
    await conn.rollback();
    next(err);
  } finally {
    conn.release();
  }
});

app.post('/products/release', async (req, res, next) => {
  const { order_id } = req.body || {};
  if (!order_id) return next(httpError(400, 'ORDER_ID_REQUIRED'));

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [rows] = await conn.query(
      'SELECT * FROM stock_reservations WHERE order_id = ? FOR UPDATE',
      [order_id]
    );
    if (!rows.length) {
      await conn.commit();
      return res.json({ order_id, status: 'NOT_FOUND_NOOP' });
    }
    if (rows[0].status === 'RELEASED') {
      await conn.commit();
      return res.json({ order_id, status: 'RELEASED', idempotent: true });
    }

    const items =
      typeof rows[0].items === 'string' ? JSON.parse(rows[0].items) : rows[0].items;
    for (const item of items) {
      await conn.query('UPDATE products SET stock = stock + ? WHERE id = ?', [
        item.qty,
        item.product_id,
      ]);
    }

    await conn.query(
      "UPDATE stock_reservations SET status = 'RELEASED' WHERE order_id = ?",
      [order_id]
    );

    await conn.commit();
    res.json({ order_id, status: 'RELEASED' });
  } catch (err) {
    await conn.rollback();
    next(err);
  } finally {
    conn.release();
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
  app.listen(PORT, () => console.log(`product-service listening on :${PORT}`));
})();