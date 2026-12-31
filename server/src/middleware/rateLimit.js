import net from 'net';
import { rateLimit, MemoryStore, ipKeyGenerator } from 'express-rate-limit';

export const INVALID_REAL_IP_FALLBACK_KEY = 'invalid-x-real-ip';

/**
 * Parse and strictly validate CLIENT_IP_SOURCE configuration.
 * - "express" (default): use Express req.ip (preserves local dev and existing behavior).
 * - "x-real-ip": opt-in Railway public HTTP edge mode using validated X-Real-IP only.
 */
export const parseClientIpSource = (rawValue = process.env.CLIENT_IP_SOURCE) => {
  if (rawValue === undefined || rawValue === null) {
    return 'express';
  }
  const trimmed = String(rawValue).trim().toLowerCase();
  if (trimmed === '' || trimmed === 'express') {
    return 'express';
  }
  if (trimmed === 'x-real-ip') {
    return 'x-real-ip';
  }
  throw new Error(
    'Invalid CLIENT_IP_SOURCE value. Expected "express" or "x-real-ip".'
  );
};

/**
 * Extract a header strictly via rawHeaders so duplicate header instances
 * (even with identical values) are detected rather than silently joined.
 */
const extractSingleRawHeader = (req, headerName) => {
  const target = headerName.toLowerCase();
  if (Array.isArray(req?.rawHeaders)) {
    let found = null;
    let count = 0;
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i];
      if (typeof name === 'string' && name.toLowerCase() === target) {
        count += 1;
        if (count > 1) {
          return { status: 'duplicate', value: null };
        }
        found = req.rawHeaders[i + 1];
      }
    }
    if (count === 0) {
      return { status: 'missing', value: null };
    }
    return { status: 'single', value: found };
  }

  const raw = req?.headers?.[target];
  if (raw === undefined) {
    return { status: 'missing', value: null };
  }
  if (Array.isArray(raw)) {
    return { status: 'duplicate', value: null };
  }
  return { status: 'single', value: raw };
};

/**
 * Resolve the rate-limit key for an incoming request without ever logging raw IPs.
 *
 * In "x-real-ip" mode (strictly opt-in, production-only, positive TRUST_PROXY):
 * - Trusts X-Real-IP ONLY when present exactly once and valid per net.isIP().
 * - Normalizes IPv4, IPv6 (/56 subnet), and IPv4-mapped IPv6 via ipKeyGenerator().
 * - If X-Real-IP is missing, duplicated, or malformed, does NOT fall back to req.ip
 *   or X-Forwarded-For; instead uses the shared conservative INVALID_REAL_IP_FALLBACK_KEY.
 *   Availability trade-off: if the edge stops sending a valid X-Real-IP, affected
 *   requests share one bucket (failing closed against spoofing/bypass).
 *
 * In default "express" mode:
 * - Preserves standard Express req.ip behavior wrapped in ipKeyGenerator().
 */
export const resolveRateLimitKey = (req, ipSourceOverride) => {
  let effectiveSource = 'express';
  if (ipSourceOverride !== undefined) {
    effectiveSource = ipSourceOverride;
  } else {
    try {
      effectiveSource = parseClientIpSource(process.env.CLIENT_IP_SOURCE);
    } catch {
      effectiveSource = 'express';
    }
  }

  const trustProxy = req?.app?.get?.('trust proxy');
  const hasPositiveTrustProxy = Number.isInteger(trustProxy) && trustProxy > 0;

  if (
    effectiveSource === 'x-real-ip' &&
    process.env.NODE_ENV === 'production' &&
    hasPositiveTrustProxy
  ) {
    const header = extractSingleRawHeader(req, 'x-real-ip');
    if (header.status !== 'single' || typeof header.value !== 'string') {
      return INVALID_REAL_IP_FALLBACK_KEY;
    }
    const candidate = header.value.trim();
    if (candidate.length === 0 || net.isIP(candidate) === 0) {
      return INVALID_REAL_IP_FALLBACK_KEY;
    }
    return ipKeyGenerator(candidate);
  }

  const fallbackIp = req?.ip || req?.socket?.remoteAddress || '';
  if (typeof fallbackIp === 'string' && net.isIP(fallbackIp) !== 0) {
    return ipKeyGenerator(fallbackIp);
  }
  return 'unknown';
};

/**
 * Centralized per-IP rate-limit policy constants (single-instance in-memory store).
 *
 * Limitations:
 * - Shared public IPs (NAT, campus/office Wi-Fi) share buckets.
 * - In-memory counters reset on server restart and are not shared across instances.
 * - IP-based limits do not fully prevent distributed abuse or guarantee total disk caps.
 * - Rate limiting complements, and never replaces, authentication or authorization.
 */
export const RATE_LIMIT_POLICIES = Object.freeze({
  upload: Object.freeze({
    windowMs: 15 * 60 * 1000, // 15 minutes
    limit: 10,
    message: 'Too many uploads from this IP. Please try again later.'
  }),
  metadata: Object.freeze({
    windowMs: 60 * 1000, // 1 minute
    limit: 60,
    message: 'Too many requests. Please wait a moment and try again.'
  }),
  claim: Object.freeze({
    windowMs: 60 * 1000, // 1 minute
    limit: 20,
    message: 'Too many playback attempts. Please wait a moment and try again.'
  }),
  stream: Object.freeze({
    windowMs: 60 * 1000, // 1 minute
    limit: 120,
    message: 'Too many stream requests. Please wait a moment and try again.'
  }),
  heartbeat: Object.freeze({
    windowMs: 60 * 1000, // 1 minute
    limit: 15,
    message: 'Too many heartbeat requests. Please wait a moment and try again.'
  }),
  complete: Object.freeze({
    windowMs: 60 * 1000, // 1 minute
    limit: 20,
    message: 'Too many completion requests. Please wait a moment and try again.'
  }),
  destroy: Object.freeze({
    windowMs: 60 * 1000, // 1 minute
    limit: 20,
    message: 'Too many destruction requests. Please wait a moment and try again.'
  })
});

const registeredStores = [];

/**
 * Reset all registered in-memory rate-limit stores (used by test cleanup
 * so unrelated tests never leak limiter counters while keeping production
 * defaults active).
 */
export const resetRateLimiters = async () => {
  await Promise.all(
    registeredStores.map((store) =>
      typeof store.resetAll === 'function' ? store.resetAll() : Promise.resolve()
    )
  );
};

/**
 * Reusable factory creating an independent express-rate-limit middleware
 * using standard RateLimit-* / Retry-After headers, no legacy X-RateLimit-*
 * headers, default IPv6-aware key generation, and consistent JSON 429 responses.
 */
export const createRateLimiter = ({
  windowMs,
  limit,
  message = 'Too many requests. Please try again shortly.',
  register = true,
  ipSource,
  ...options
}) => {
  const store = options.store || new MemoryStore();
  if (register && !options.store) {
    registeredStores.push(store);
  }

  return rateLimit({
    windowMs,
    limit,
    store,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => resolveRateLimitKey(req, ipSource),
    handler: (req, res, next, limiterOptions) => {
      res.status(limiterOptions.statusCode).json({
        error: message
      });
    },
    ...options
  });
};

export const uploadLimiter = createRateLimiter(RATE_LIMIT_POLICIES.upload);
export const metadataLimiter = createRateLimiter(RATE_LIMIT_POLICIES.metadata);
export const claimLimiter = createRateLimiter(RATE_LIMIT_POLICIES.claim);
export const streamLimiter = createRateLimiter(RATE_LIMIT_POLICIES.stream);
export const heartbeatLimiter = createRateLimiter(RATE_LIMIT_POLICIES.heartbeat);
export const completeLimiter = createRateLimiter(RATE_LIMIT_POLICIES.complete);
export const destroyLimiter = createRateLimiter(RATE_LIMIT_POLICIES.destroy);
