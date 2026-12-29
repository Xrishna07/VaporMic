import { rateLimit, MemoryStore } from 'express-rate-limit';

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
