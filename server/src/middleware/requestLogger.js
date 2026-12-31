import crypto from 'crypto';

const SAFE_ERROR_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,40}$/;
const SAFE_ERROR_CODE_PATTERN = /^[A-Z0-9_]{1,32}$/;
const NOTE_ACTION_PATTERN = /^\/api\/notes\/[^/]+\/(claim|stream|heartbeat|complete|destroy)$/i;
const NOTE_DETAIL_PATTERN = /^\/api\/notes\/[^/]+$/i;
const LISTEN_ROUTE_PATTERN = /^\/listen(\/|$)/i;
const ASSETS_ROUTE_PATTERN = /^\/assets(\/|$)/i;
const API_ROUTE_PATTERN = /^\/api(\/|$)/i;
const UPLOADS_ROUTE_PATTERN = /^\/uploads(\/|$)/i;

/**
 * Produce strictly controlled, non-sensitive error metadata suitable for logs.
 * Never returns raw error messages, stacks, filesystem paths, or arbitrary properties.
 */
export const sanitizeErrorMeta = (error) => {
  const rawName = error && typeof error.name === 'string' ? error.name : '';
  const name = SAFE_ERROR_NAME_PATTERN.test(rawName) ? rawName : 'Error';

  let code = 'UNKNOWN';
  if (error && typeof error.code === 'string' && SAFE_ERROR_CODE_PATTERN.test(error.code)) {
    code = error.code;
  } else if (
    error &&
    typeof error.code === 'number' &&
    Number.isSafeInteger(error.code) &&
    error.code >= 0
  ) {
    code = `CODE_${error.code}`;
  }

  return { name, code };
};

/**
 * Map a raw request URL path to a safe, redacted route template or generic
 * category. Never emits note IDs (API or /listen/:id), query strings, encoded
 * payloads, or arbitrary user-controlled paths.
 */
export const classifyLogRoute = (rawUrlPath) => {
  if (typeof rawUrlPath !== 'string' || rawUrlPath.length === 0) {
    return '/[invalid]';
  }

  const queryIndex = rawUrlPath.indexOf('?');
  let decoded = queryIndex === -1 ? rawUrlPath : rawUrlPath.slice(0, queryIndex);

  for (let i = 0; i < 5; i += 1) {
    let nextDecoded;
    try {
      nextDecoded = decodeURIComponent(decoded);
    } catch {
      return '/[invalid]';
    }
    if (nextDecoded === decoded) break;
    decoded = nextDecoded;
    if (i === 4) {
      return '/[invalid]';
    }
  }

  if (decoded.includes('\0')) {
    return '/[invalid]';
  }

  const normalizedSlashes = decoded.replace(/\\/g, '/');
  const rawSegments = normalizedSlashes.split('/');
  const cleanSegments = [];
  for (const segment of rawSegments) {
    if (segment.length === 0) continue;
    if (segment === '.' || segment === '..' || segment.startsWith('.')) {
      return '/[blocked]';
    }
    cleanSegments.push(segment);
  }

  const normalized = `/${cleanSegments.join('/')}`;
  const lower = normalized.toLowerCase();

  if (lower === '/api/health') {
    return '/api/health';
  }
  if (lower === '/api/notes') {
    return '/api/notes';
  }

  const actionMatch = NOTE_ACTION_PATTERN.exec(normalized);
  if (actionMatch) {
    return `/api/notes/[redacted]/${actionMatch[1].toLowerCase()}`;
  }

  if (NOTE_DETAIL_PATTERN.test(normalized)) {
    return '/api/notes/[redacted]';
  }

  if (API_ROUTE_PATTERN.test(normalized)) {
    return '/api/[other]';
  }

  if (UPLOADS_ROUTE_PATTERN.test(normalized)) {
    return '/uploads/[blocked]';
  }

  if (LISTEN_ROUTE_PATTERN.test(normalized)) {
    return '/listen/[redacted]';
  }

  if (ASSETS_ROUTE_PATTERN.test(normalized)) {
    return '/assets/[asset]';
  }

  if (lower === '/' || lower === '/index.html') {
    return '/';
  }

  return '/[other]';
};

const shouldSkipAccessLog = (routeCategory, statusCode) => {
  if (routeCategory === '/assets/[asset]' && statusCode < 400) {
    return true;
  }
  if (routeCategory === '/api/health' && statusCode < 400) {
    return true;
  }
  return false;
};

/**
 * Emit a single structured JSON access log entry with a server-generated
 * request ID and redacted route category. Never logs headers, cookies, tokens,
 * query strings, bodies, or raw paths.
 */
export const requestLogger = (req, res, next) => {
  const requestId = crypto.randomUUID();
  const startNs = process.hrtime.bigint();
  res.locals.requestId = requestId;

  res.once('finish', () => {
    const status = res.statusCode;
    const route = classifyLogRoute(req.originalUrl || req.path || '');
    if (shouldSkipAccessLog(route, status)) {
      return;
    }

    const durationMs =
      Math.round((Number(process.hrtime.bigint() - startNs) / 1e6) * 100) / 100;
    const level = status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info';

    console.log(
      JSON.stringify({
        level,
        event: 'http_request',
        requestId,
        method: typeof req.method === 'string' ? req.method.toUpperCase() : 'UNKNOWN',
        route,
        status,
        durationMs
      })
    );
  });

  next();
};
