class CircuitBreaker {
  constructor({ failureThreshold = 3, resetTimeoutMs = 10000 } = {}) {
    this.failureThreshold = failureThreshold;
    this.resetTimeoutMs = resetTimeoutMs;
    this.state = 'CLOSED'; // CLOSED | OPEN | HALF_OPEN
    this.failures = 0;
    this.nextAttempt = 0;
  }

  canRequest() {
    if (this.state === 'CLOSED') return true;
    if (this.state === 'OPEN') {
      if (Date.now() >= this.nextAttempt) {
        this.state = 'HALF_OPEN';
        return true;
      }
      return false;
    }
    return true; // HALF_OPEN
  }

  recordSuccess() {
    this.failures = 0;
    this.state = 'CLOSED';
  }

  recordFailure() {
    this.failures += 1;
    if (this.failures >= this.failureThreshold || this.state === 'HALF_OPEN') {
      this.state = 'OPEN';
      this.nextAttempt = Date.now() + this.resetTimeoutMs;
    }
  }

  getState() {
    if (this.state === 'OPEN' && Date.now() >= this.nextAttempt) {
      this.state = 'HALF_OPEN';
    }
    return this.state;
  }
}

const breakers = new Map();

function getBreaker(name) {
  if (!breakers.has(name)) {
    breakers.set(name, new CircuitBreaker({ failureThreshold: 3, resetTimeoutMs: 10000 }));
  }
  return breakers.get(name);
}

async function fetchWithCircuit(serviceName, url, options = {}, timeoutMs = 3000) {
  const breaker = getBreaker(serviceName);

  if (!breaker.canRequest()) {
    const err = new Error('CIRCUIT_OPEN');
    err.code = 'CIRCUIT_OPEN';
    err.status = 503;
    throw err;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    if (res.status >= 500) {
      breaker.recordFailure();
    } else {
      breaker.recordSuccess();
    }
    return res;
  } catch (err) {
    breaker.recordFailure();
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function getAllCircuitStates() {
  const result = {};
  for (const [name, b] of breakers.entries()) {
    result[name] = b.getState();
  }
  return result;
}

module.exports = { fetchWithCircuit, getAllCircuitStates };