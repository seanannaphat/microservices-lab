const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');

const app = express();
app.use(helmet());
app.use(cors());
app.use(express.json());

const PORT = Number(process.env.PORT || 8080);
const JWT_SECRET = process.env.JWT_SECRET || 'super-secret-lab-key';
const PRODUCT_SERVICE_URL = process.env.PRODUCT_SERVICE_URL || 'http://product-service:3001';
const CART_SERVICE_URL = process.env.CART_SERVICE_URL || 'http://cart-service:3002';
const ORDER_SERVICE_URL = process.env.ORDER_SERVICE_URL || 'http://order-service:3003';

// Rate limit
app.use(rateLimit({ windowMs: 60 * 1000, max: 300 }));

// Request ID + JSON access log middleware
app.use((req, res, next) => {
  const reqId = req.headers['x-request-id'] || crypto.randomUUID();
  req.requestId = reqId;
  res.setHeader('X-Request-Id', reqId);
  const start = Date.now();
  res.on('finish', () => {
    console.log(JSON.stringify({
      requestId: reqId,
      method: req.method,
      path: req.originalUrl,
      status: res.statusCode,
      durationMs: Date.now() - start,
    }));
  });
  next();
});

// Block path traversal & /internal
app.use((req, res, next) => {
  if (req.originalUrl.includes('..') || req.originalUrl.includes('/internal')) {
    return res.status(403).json({ error: 'FORBIDDEN_PATH' });
  }
  next();
});

// Liveness & Aggregated Health
app.get('/healthz', (req, res) => res.json({ status: 'UP' }));

app.get('/health', async (req, res) => {
  const checkService = async (url) => {
    try {
      const r = await fetch(`${url}/health`);
      return r.ok ? 'UP' : 'DOWN';
    } catch {
      return 'DOWN';
    }
  };
  const [product, cart, order] = await Promise.all([
    checkService(PRODUCT_SERVICE_URL),
    checkService(CART_SERVICE_URL),
    checkService(ORDER_SERVICE_URL),
  ]);
  const allUp = product === 'UP' && cart === 'UP' && order === 'UP';
  res.status(allUp ? 200 : 503).json({
    status: allUp ? 'UP' : 'DEGRADED',
    services: {
      'product-service': product,
      'cart-service': cart,
      'order-service': order,
    },
  });
});

// Level 4: Auth Login
const USERS = {
  alice: { password: 'alice123', userId: 'u1', role: 'user' },
  bob: { password: 'bob123', userId: 'u2', role: 'user' },
  admin: { password: 'admin123', userId: 'admin', role: 'admin' },
};

app.post('/auth/login', (req, res) => {
  const { username, password } = req.body || {};
  const user = USERS[username];
  if (!user || user.password !== password) {
    return res.status(401).json({ error: 'INVALID_CREDENTIALS' });
  }
  const accessToken = jwt.sign(
    { sub: user.userId, userId: user.userId, username, role: user.role },
    JWT_SECRET,
    { expiresIn: '2h' }
  );
  res.json({ accessToken });
});

// Auth & RBAC Middleware
function authenticate(req, res, next) {
  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'UNAUTHORIZED' });
  }
  try {
    const token = authHeader.slice(7);
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({ error: 'INVALID_TOKEN' });
  }
}

function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'admin') {
    return res.status(403).json({ error: 'FORBIDDEN' });
  }
  next();
}

// Helper: Forward HTTP request to target microservice
async function forward(req, res, targetBaseUrl, targetPath) {
  try {
    const url = `${targetBaseUrl}${targetPath}`;
    const headers = {
      'content-type': 'application/json',
      'x-request-id': req.requestId,
    };
    if (req.headers['idempotency-key']) {
      headers['idempotency-key'] = req.headers['idempotency-key'];
    }
    if (req.headers['x-simulate-payment']) {
      headers['x-simulate-payment'] = req.headers['x-simulate-payment'];
    }
    // Always overwrite x-user-id from verified JWT (prevent spoofing)
    if (req.user) {
      headers['x-user-id'] = req.user.userId;
    } else {
      delete headers['x-user-id'];
    }

    const hasBody = !['GET', 'HEAD', 'DELETE'].includes(req.method) && req.body && Object.keys(req.body).length > 0;
    const upstream = await fetch(url, {
      method: req.method,
      headers,
      body: hasBody ? JSON.stringify(req.body) : undefined,
    });

    const text = await upstream.text();
    res.status(upstream.status);
    if (text) {
      try {
        return res.json(JSON.parse(text));
      } catch {
        return res.send(text);
      }
    }
    return res.end();
  } catch (err) {
    console.error('Proxy error:', err);
    return res.status(502).json({ error: 'BAD_GATEWAY' });
  }
}

// --- Routes: Products ---
app.get('/api/products', (req, res) => {
  const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
  forward(req, res, PRODUCT_SERVICE_URL, `/products${qs}`);
});
app.get('/api/products/:id', (req, res) => {
  forward(req, res, PRODUCT_SERVICE_URL, `/products/${encodeURIComponent(req.params.id)}`);
});
app.post('/api/products', authenticate, requireAdmin, (req, res) => {
  forward(req, res, PRODUCT_SERVICE_URL, '/products');
});
app.put('/api/products/:id', authenticate, requireAdmin, (req, res) => {
  forward(req, res, PRODUCT_SERVICE_URL, `/products/${encodeURIComponent(req.params.id)}`);
});
app.delete('/api/products/:id', authenticate, requireAdmin, (req, res) => {
  forward(req, res, PRODUCT_SERVICE_URL, `/products/${encodeURIComponent(req.params.id)}`);
});

// --- Routes: Cart (maps /api/cart -> /cart/:userId on cart-service) ---
app.all('/api/cart', authenticate, (req, res) => {
  forward(req, res, CART_SERVICE_URL, `/cart/${encodeURIComponent(req.user.userId)}`);
});
app.all('/api/cart/*', authenticate, (req, res) => {
  const subPath = req.originalUrl.replace(/^\/api\/cart/, '');
  forward(req, res, CART_SERVICE_URL, `/cart/${encodeURIComponent(req.user.userId)}${subPath}`);
});

// --- Routes: Orders ---
app.all('/api/orders', authenticate, (req, res) => {
  const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
  forward(req, res, ORDER_SERVICE_URL, `/orders${qs}`);
});
app.all('/api/orders/*', authenticate, (req, res) => {
  const subPath = req.originalUrl.replace(/^\/api\/orders/, '');
  forward(req, res, ORDER_SERVICE_URL, `/orders${subPath}`);
});

// 404 fallback
app.use((req, res) => res.status(404).json({ error: 'ROUTE_NOT_FOUND' }));

app.listen(PORT, () => console.log(`gateway listening on http://localhost:${PORT}`)); 