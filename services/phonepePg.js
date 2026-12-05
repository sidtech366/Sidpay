/**
 * PhonePe Payment Gateway (Standard Checkout, API v2) client.
 *
 * Optional: it turns on only when PHONEPE_CLIENT_ID and PHONEPE_CLIENT_SECRET
 * are set. Without them SidPay behaves exactly as before (UPI QR + notifications).
 *
 * Flow used:
 *   1. POST /v1/oauth/token            -> access token (cached until it expires)
 *   2. POST /checkout/v2/pay           -> redirectUrl of PhonePe's hosted page
 *   3. GET  /checkout/v2/order/{id}/status  (and the webhook) -> COMPLETED / FAILED / PENDING
 *
 * The root-level "state" of the order status is the only thing trusted.
 * A webhook is never trusted by itself: it only triggers a status re-check.
 */
const crypto = require('crypto');

const URLS = {
  sandbox: {
    auth: 'https://api-preprod.phonepe.com/apis/pg-sandbox/v1/oauth/token',
    base: 'https://api-preprod.phonepe.com/apis/pg-sandbox'
  },
  production: {
    auth: 'https://api.phonepe.com/apis/identity-manager/v1/oauth/token',
    base: 'https://api.phonepe.com/apis/pg'
  }
};

const REQUEST_TIMEOUT_MS = 15000;

function config() {
  const env = String(process.env.PHONEPE_ENV || 'sandbox').trim().toLowerCase() === 'production'
    ? 'production' : 'sandbox';
  return {
    env,
    clientId: String(process.env.PHONEPE_CLIENT_ID || '').trim(),
    clientSecret: String(process.env.PHONEPE_CLIENT_SECRET || '').trim(),
    clientVersion: String(process.env.PHONEPE_CLIENT_VERSION || '1').trim(),
    webhookUser: String(process.env.PHONEPE_WEBHOOK_USER || '').trim(),
    webhookPass: String(process.env.PHONEPE_WEBHOOK_PASS || '').trim()
  };
}

function isEnabled() {
  const c = config();
  return !!(c.clientId && c.clientSecret);
}

function describe() {
  const c = config();
  return {
    enabled: isEnabled(),
    env: c.env,
    webhookConfigured: !!(c.webhookUser && c.webhookPass)
  };
}

async function http(url, options = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...options, signal: ctrl.signal });
    const text = await res.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch (e) { body = { raw: text.slice(0, 300) }; }
    return { status: res.status, ok: res.ok, body };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------- access token (cached) ----------------
let tokenCache = { token: null, expiresAtMs: 0 };
let tokenInflight = null;

async function fetchToken() {
  const c = config();
  const form = new URLSearchParams({
    client_id: c.clientId,
    client_version: c.clientVersion,
    client_secret: c.clientSecret,
    grant_type: 'client_credentials'
  });
  const r = await http(URLS[c.env].auth, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString()
  });
  if (!r.ok || !r.body || !r.body.access_token) {
    const why = r.body && (r.body.message || r.body.code || r.body.error) || `HTTP ${r.status}`;
    throw new Error(`PhonePe auth failed: ${why}`);
  }
  // expires_at is an epoch timestamp in seconds
  let exp = Number(r.body.expires_at);
  exp = exp > 1e11 ? exp : exp * 1000;
  if (!exp || exp < Date.now() + 120000) exp = Date.now() + 10 * 60 * 1000;
  tokenCache = { token: r.body.access_token, expiresAtMs: exp };
  return tokenCache.token;
}

async function getToken() {
  // Reuse until 60 s before expiry; never fetch a new token for every request.
  if (tokenCache.token && Date.now() < tokenCache.expiresAtMs - 60000) return tokenCache.token;
  if (!tokenInflight) tokenInflight = fetchToken().finally(() => { tokenInflight = null; });
  return tokenInflight;
}

async function authed(path, options = {}) {
  const c = config();
  const url = URLS[c.env].base + path;
  const doCall = async () => http(url, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `O-Bearer ${await getToken()}`,
      ...(options.headers || {})
    }
  });
  let r = await doCall();
  if (r.status === 401) {        // token was revoked or expired early: refresh once
    tokenCache = { token: null, expiresAtMs: 0 };
    r = await doCall();
  }
  return r;
}

// ---------------- create payment ----------------
/**
 * @param {{merchantOrderId:string, amountPaise:number, redirectUrl:string, expireAfter?:number, message?:string, udf1?:string}} p
 */
async function createPayment(p) {
  if (!isEnabled()) throw new Error('PhonePe PG is not configured');
  const body = {
    merchantOrderId: p.merchantOrderId,
    amount: p.amountPaise,
    expireAfter: p.expireAfter || 1200,
    paymentFlow: {
      type: 'PG_CHECKOUT',
      message: p.message || 'Payment',
      merchantUrls: { redirectUrl: p.redirectUrl }
    },
    metaInfo: { udf1: p.udf1 || p.merchantOrderId }
  };
  const r = await authed('/checkout/v2/pay', { method: 'POST', body: JSON.stringify(body) });
  if (!r.ok || !r.body || !r.body.redirectUrl) {
    const why = r.body && (r.body.message || r.body.code) || `HTTP ${r.status}`;
    throw new Error(`PhonePe could not create the payment: ${why}`);
  }
  return {
    redirectUrl: r.body.redirectUrl,
    phonepeOrderId: r.body.orderId,
    state: r.body.state || 'PENDING',
    expireAtMs: Number(r.body.expireAt || r.body.expiryAt) || (Date.now() + (body.expireAfter * 1000))
  };
}

// ---------------- order status ----------------
function pickAttempt(details) {
  if (!Array.isArray(details) || !details.length) return null;
  return details.find(d => d && d.state === 'COMPLETED') || details[details.length - 1];
}

async function getOrderStatus(merchantOrderId) {
  if (!isEnabled()) throw new Error('PhonePe PG is not configured');
  const id = encodeURIComponent(merchantOrderId);
  const q = '?details=false&errorContext=true';
  let r = await authed(`/checkout/v2/order/${id}/status${q}`, { method: 'GET' });
  if (r.status === 404) {
    // Some PhonePe accounts expose the same API under /payments/v2
    const r2 = await authed(`/payments/v2/order/${id}/status${q}`, { method: 'GET' });
    if (r2.ok) r = r2;
  }
  if (!r.ok || !r.body) {
    const why = r.body && (r.body.message || r.body.code) || `HTTP ${r.status}`;
    throw new Error(`PhonePe status check failed: ${why}`);
  }
  const b = r.body;
  const attempt = pickAttempt(b.paymentDetails);
  return {
    state: String(b.state || '').toUpperCase(),            // COMPLETED | FAILED | PENDING
    amountPaise: Number(b.amount),
    phonepeOrderId: b.orderId,
    transactionId: attempt && attempt.transactionId || '',
    paymentMode: attempt && attempt.paymentMode || '',
    utr: attempt && attempt.rail && attempt.rail.utr || '',
    errorCode: b.errorCode || (attempt && attempt.errorCode) || ''
  };
}

// ---------------- webhook authentication ----------------
// PhonePe sends Authorization = SHA256("username:password") set in the dashboard.
function webhookAuthValid(headerValue) {
  const c = config();
  if (!c.webhookUser || !c.webhookPass) return false;
  const expected = crypto.createHash('sha256').update(`${c.webhookUser}:${c.webhookPass}`).digest('hex');
  const got = String(headerValue || '').trim().replace(/^(sha-?256|bearer)\s+/i, '').toLowerCase();
  const a = Buffer.from(expected);
  const b = Buffer.from(got);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = { isEnabled, describe, createPayment, getOrderStatus, webhookAuthValid };
