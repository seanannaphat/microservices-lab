// End-to-end test, through the API Gateway only
// Run: node tests/e2e.mjs   (set GATEWAY_URL to override; default http://localhost:8080)
const GW = process.env.GATEWAY_URL || 'http://localhost:8080';
let pass = 0, fail = 0;

async function call(method, path, { token, body, headers = {} } = {}) {
  const res = await fetch(GW + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token && { authorization: `Bearer ${token}` }),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, headers: res.headers };
}

function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name} ${extra}`); }
}

const login = async (u, p) => (await call('POST', '/auth/login', { body: { username: u, password: p } })).data.accessToken;

console.log(`E2E against ${GW}\n`);

console.log('Level 3 · Gateway routing');
const health = await call('GET', '/health');
check('GET /health -> 200, all services UP', health.status === 200, JSON.stringify(health.data));
const list = await call('GET', '/api/products');
check('GET /api/products (public) -> 200', list.status === 200 && list.data.data.length > 0);
check('response has X-Request-Id', !!list.headers.get('x-request-id'));
check('unknown route -> 404', (await call('GET', '/api/unknown')).status === 404);
check('/internal is not reachable through the gateway', (await call('POST', '/api/products/../internal/stock/reserve')).status !== 201);

console.log('\nLevel 4 · Auth & access control');
check('GET /api/cart without token -> 401', (await call('GET', '/api/cart')).status === 401);
check('wrong login -> 401', (await call('POST', '/auth/login', { body: { username: 'alice', password: 'x' } })).status === 401);
const alice = await login('alice', 'alice123');
const bob = await login('bob', 'bob123');
const admin = await login('admin', 'admin123');
check('alice logs in and gets a token', !!alice);
check('user creates product -> 403', (await call('POST', '/api/products', { token: alice, body: { name: 'x', price: 1 } })).status === 403);
const created = await call('POST', '/api/products', { token: admin, body: { name: 'LAB Test Item', price: 100, stock: 3 } });
check('admin creates product -> 201', created.status === 201, JSON.stringify(created.data));
const pid = created.data.id;
check('validation: negative price -> 400', (await call('POST', '/api/products', { token: admin, body: { name: 'bad', price: -1 } })).status === 400);
const spoof = await call('GET', '/api/cart', { token: alice, headers: { 'x-user-id': 'u2' } });
check('X-User-Id cannot be forged (gateway uses the JWT)', spoof.data.userId === 'u1', JSON.stringify(spoof.data));

console.log('\nLevel 2 · Cart');
await call('DELETE', '/api/cart', { token: alice });
check('add item to cart -> 201', (await call('POST', '/api/cart/items', { token: alice, body: { productId: pid, qty: 2 } })).status === 201);
check('add more than stock -> 409', (await call('POST', '/api/cart/items', { token: alice, body: { productId: pid, qty: 5 } })).status === 409);
check('non-existent product -> 404', (await call('POST', '/api/cart/items', { token: alice, body: { productId: 999999, qty: 1 } })).status === 404);
const cart = await call('GET', '/api/cart', { token: alice });
check('cart has name/price from Product Service, total = 200', cart.data.total === 200, JSON.stringify(cart.data));

console.log('\nLevel 5 · Saga & idempotency');
const failPay = await call('POST', '/api/orders', { token: alice, headers: { 'x-simulate-payment': 'fail' } });
check('payment fails -> 402, order FAILED', failPay.status === 402 && failPay.data.status === 'FAILED', JSON.stringify(failPay.data));
let p = await call('GET', `/api/products/${pid}`);
check('compensation restores stock (stock = 3)', p.data.stock === 3, `stock=${p.data.stock}`);

const key = `lab-${pid}`;
const o1 = await call('POST', '/api/orders', { token: alice, headers: { 'idempotency-key': key } });
check('order succeeds -> 201 CONFIRMED', o1.status === 201 && o1.data.status === 'CONFIRMED', JSON.stringify(o1.data));
p = await call('GET', `/api/products/${pid}`);
check('stock drops to 1', p.data.stock === 1, `stock=${p.data.stock}`);
check('cart is cleared after ordering', (await call('GET', '/api/cart', { token: alice })).data.items.length === 0);
const o2 = await call('POST', '/api/orders', { token: alice, headers: { 'idempotency-key': key } });
check('repeated Idempotency-Key -> same order (200)', o2.status === 200 && o2.data.id === o1.data.id);
check('bob cannot see the order of alice -> 404', (await call('GET', `/api/orders/${o1.data.id}`, { token: bob })).status === 404);

await call('POST', '/api/cart/items', { token: bob, body: { productId: pid, qty: 1 } });
await call('PUT', `/api/products/${pid}`, { token: admin, body: { stock: 0 } });
const oos = await call('POST', '/api/orders', { token: bob });
check('stock runs out meanwhile -> 409 INSUFFICIENT_STOCK', oos.status === 409, JSON.stringify(oos.data));
await call('PUT', `/api/products/${pid}`, { token: admin, body: { stock: 1 } });

const cancel = await call('POST', `/api/orders/${o1.data.id}/cancel`, { token: alice });
check('cancel order -> CANCELLED', cancel.data.status === 'CANCELLED', JSON.stringify(cancel.data));
p = await call('GET', `/api/products/${pid}`);
check('cancel releases stock (1 + 2 = 3)', p.data.stock === 3, `stock=${p.data.stock}`);

await call('DELETE', `/api/products/${pid}`, { token: admin });
await call('DELETE', '/api/cart', { token: bob });

console.log(`\nResult: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
