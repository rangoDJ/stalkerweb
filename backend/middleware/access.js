// middleware/access.js
// Optional shared password (APP_PASSWORD) plus a cross-site write guard.
//
// Clients log in with HTTP Basic (any username) — browsers prompt natively, and
// fetch/EventSource/<video> then reuse it. Players and feed readers that can't
// send a header (ExoPlayer, Chromecast, Jellyfin, VLC) use a `k=` key derived
// from the password. That key only opens read-only media and feed URLs.

'use strict';

const crypto = require('crypto');

const PASSWORD = process.env.APP_PASSWORD || '';
const MAX_FAILURES = 20;       // per source address per minute
const WINDOW_MS    = 60_000;

const MEDIA_PATHS = /^\/(proxy\/(stream|vod\/stream)|api\/(logos\/render|m3u|xmltv))(?=[/.]|$)/;
// Reachable without the password because they check access themselves:
// /proxy/hls* only serves signed URLs; /api/logs has its own token/loopback gate.
const SELF_GUARDED = /^\/(proxy\/hls(\/seg\/[^/]+)?|api\/logs(\/stream)?|api\/health)\/?$/;

const digest = (s) => crypto.createHash('sha256').update(String(s)).digest();
const same   = (a, b) => crypto.timingSafeEqual(digest(a), digest(b));

const mediaKey = PASSWORD
  ? crypto.createHmac('sha256', PASSWORD).update('stalkerweb-media-v1').digest('base64url')
  : '';

// Appends the media key to one of our own relative URLs (no-op without a password).
function withKey(url) {
  if (!mediaKey) return url;
  return `${url}${url.includes('?') ? '&' : '?'}k=${mediaKey}`;
}

const failures = new Map(); // address → { count, resetAt }

function accessControl(req, res, next) {
  if (!PASSWORD || SELF_GUARDED.test(req.path)) return next();

  if ((req.method === 'GET' || req.method === 'HEAD') && MEDIA_PATHS.test(req.path) &&
      typeof req.query.k === 'string' && same(req.query.k, mediaKey)) return next();

  const deny = (status, error) => {
    if (status === 401) res.set('WWW-Authenticate', 'Basic realm="StalkerWeb", charset="UTF-8"');
    res.status(status).json({ error });
  };

  const m = /^Basic\s+(\S+)$/i.exec(req.get('authorization') || '');
  if (!m) return deny(401, 'Password required');

  // Raw socket address: X-Forwarded-For can be forged by the client.
  const addr = req.socket.remoteAddress || '';
  const now  = Date.now();
  let f = failures.get(addr);
  if (f && f.resetAt <= now) { failures.delete(addr); f = undefined; }
  if (f && f.count >= MAX_FAILURES) return deny(429, 'Too many wrong passwords. Try again in 1 minute.');

  const decoded  = Buffer.from(m[1], 'base64').toString('utf8');
  if (same(decoded.slice(decoded.indexOf(':') + 1), PASSWORD)) return next();

  if (failures.size > 1000) failures.clear();
  failures.set(addr, { count: (f?.count || 0) + 1, resetAt: f?.resetAt || now + WINDOW_MS });
  deny(401, 'Wrong password');
}

// Stops other websites from driving the API through a visitor's browser.
// Non-browser clients send no Origin header and are unaffected.
const extraOrigins = new Set(
  (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean));

function sameSiteWrites(req, res, next) {
  const origin = req.get('origin');
  if (!origin || ['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (extraOrigins.has(origin.toLowerCase())) return next();
  let from = null;
  try { from = new URL(origin).hostname; } catch { /* "null" or malformed */ }
  const hosts = [req.get('host'), req.get('x-forwarded-host')].filter(Boolean).map(h => {
    try { return new URL(`http://${h.split(',')[0].trim()}`).hostname; } catch { return ''; }
  });
  if (from && hosts.includes(from)) return next();
  res.status(403).json({ error: 'Cross-site request blocked' });
}

module.exports = { accessControl, sameSiteWrites, withKey, mediaKey, passwordEnabled: !!PASSWORD };
