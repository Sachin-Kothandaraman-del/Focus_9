/**
 * Small in-memory rate limiter for the public auth routes (login, sign-up,
 * Employee Master lookup). Fixed window per key.
 *
 * Limits are counted per server instance. On Vercel several instances can run
 * at once, so a determined attacker gets a few times the limit — still far
 * below "unlimited", and Supabase Auth applies its own limits behind this.
 * Moving the counters into the database would make them global.
 */
const buckets = new Map();   // key → { count, resetAt }

function clientIp(req) {
  // On Vercel the platform sets x-forwarded-for itself, so it can be trusted.
  // Elsewhere it can be forged by the caller, so use the socket address.
  if (process.env.VERCEL) {
    const xff = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
    if (xff) return xff;
  }
  return req.socket && req.socket.remoteAddress || "unknown";
}

/** Returns seconds to wait if the key is over its limit, otherwise 0 (and counts the hit). */
function hit(key, max, windowMs) {
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || b.resetAt <= now) { b = { count: 0, resetAt: now + windowMs }; buckets.set(key, b); }
  b.count += 1;
  if (buckets.size > 20000) {           // keep memory bounded
    for (const [k, v] of buckets) if (v.resetAt <= now) buckets.delete(k);
  }
  return b.count > max ? Math.ceil((b.resetAt - now) / 1000) : 0;
}

/**
 * rules: [{ name, max, windowMs, key: req => string|null }]
 * A rule whose key function returns null is skipped for that request.
 */
function rateLimit(rules) {
  return (req, res, next) => {
    for (const r of rules) {
      const k = r.key(req);
      if (k == null) continue;
      const wait = hit(`${r.name}:${k}`, r.max, r.windowMs);
      if (wait) {
        res.set("Retry-After", String(wait));
        return res.status(429).json({
          error: `Too many attempts — please wait ${wait >= 60 ? Math.ceil(wait / 60) + " minute(s)" : wait + " seconds"} and try again.`,
          retryAfter: wait
        });
      }
    }
    next();
  };
}

const MIN = 60 * 1000;
const ident = req => {
  const b = req.body || {};
  const v = String(b.email || b.username || "").trim().toLowerCase();
  return v || null;
};

/* Generous per-IP limits, because many EGA employees may share one office
   internet address; tight per-account limits stop password guessing. */
const loginLimiter = rateLimit([
  { name: "login-acct", max: 10, windowMs: 15 * MIN, key: req => { const i = ident(req); return i ? `${clientIp(req)}|${i}` : null; } },
  { name: "login-acct-any", max: 30, windowMs: 15 * MIN, key: ident },
  { name: "login-ip", max: 100, windowMs: 15 * MIN, key: clientIp }
]);
const signupLimiter = rateLimit([
  { name: "signup-ip", max: 20, windowMs: 60 * MIN, key: clientIp }
]);
const lookupLimiter = rateLimit([
  { name: "lookup-ip", max: 30, windowMs: 15 * MIN, key: clientIp }
]);

module.exports = { rateLimit, loginLimiter, signupLimiter, lookupLimiter, clientIp, _buckets: buckets };
