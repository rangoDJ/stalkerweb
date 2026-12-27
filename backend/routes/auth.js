// routes/auth.js
// POST   /api/auth/connect          — initialise portal connection
// GET    /api/auth/status           — check session state
// GET    /api/auth/config           — return saved config for WebUI pre-fill
// DELETE /api/auth/disconnect       — tear down session
// POST   /api/auth/reconnect        — re-connect using saved config

'use strict';

const express = require('express');
const { StalkerClient } = require('../stalker/StalkerClient');
const SessionManager = require('../stalker/SessionManager');
const ChannelManager = require('../stalker/ChannelManager');
const GuideManager   = require('../stalker/GuideManager');
const VodManager     = require('../stalker/VodManager');
const { createIdentity } = require('../stalker/identity');
const { DEVICE_PROFILE } = require('../stalker/deviceProfile');
const CacheManager = require('../cache/CacheManager');
const { setPortal } = require('../lib/outbound');
const { mediaKey } = require('../middleware/access');
const log = require('../logger');
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const { connectRules } = require('../middleware/validate');
const TAG = 'auth';

// Rate limiters. Keyed on the socket address because X-Forwarded-For can be
// forged; behind a reverse proxy all clients therefore share one allowance.
const keyGenerator = (req) => ipKeyGenerator(req.socket.remoteAddress || '');
const connectLimiter = rateLimit({
  windowMs: 60_000,
  max: 5,
  keyGenerator,
  message: { error: 'Too many connect attempts. Try again in 1 minute.' },
  standardHeaders: true,
  legacyHeaders: false,
});

const reconnectLimiter = rateLimit({
  windowMs: 60_000,
  max: 10,
  keyGenerator,
  message: { error: 'Too many reconnect attempts. Try again in 1 minute.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// Ensure portal URL always ends with /c/
function normalizePortal(url) {
  return String(url).trim().replace(/\/c\/?$/, '').replace(/\/?$/, '') + '/c/';
}

module.exports = function authModule(appState, config) {
  const router = express.Router();
  const cache = new CacheManager(config.dataDir);

  // ── Shared connect logic ───────────────────────────────────────────────────
  async function connectPortalOnce(body) {
    const {
      portal,
      mac,
      timezone,
      lang,
      login,
      password,
      token,
      serial_number,
      device_id,
      device_id2,
      send_device_id,
      send_device_id2,
      signature,
      portal_signature,
      connection_timeout,
    } = body;

    if (!portal) throw new Error('portal URL is required');
    if (!mac)    throw new Error('MAC address is required');

    const portalUrl = normalizePortal(portal);
    log.info(TAG, `connectPortal: portal=${portalUrl} mac=${mac} timezone=${timezone || 'Europe/London'}`);

    // Resolve token: prefer the stalker_HASH entry saved for this portal over
    // any token passed in the request body — the saved one is the most recent.
    const savedToken = cache.getToken(portalUrl);
    const resolvedToken = savedToken || token || '';
    log.info(TAG, `token: ${savedToken ? 'saved' : token ? 'from request' : 'none'}`);

    // Resolve portal_signature: user-entered value wins, then saved config value.
    const existing = cache.load() || {};
    const samePortal = !!existing.portal && normalizePortal(existing.portal) === portalUrl;
    const savedPortalSig = samePortal ? existing.portal_signature || '' : '';
    const resolvedPortalSig = (portal_signature || '').trim() || savedPortalSig;

    // The setup form isn't given the saved password back, so a blank one means
    // "unchanged" when it is the same account.
    const sameAccount = samePortal && existing.mac === mac && (existing.login || '') === (login || '');
    const resolvedPassword = password || (sameAccount ? existing.password : '') || '';

    const identity = createIdentity({
      mac,
      lang: lang || 'en',
      time_zone: timezone || 'Europe/London',
      token: resolvedToken,
      // Treat a saved/passed token as valid going in, so the first get_profile
      // sends not_valid_token=0 (handshake will correct this if the portal
      // disagrees). A fresh connect with no token stays not_valid=1.
      valid_token: !!resolvedToken,
      login: login || '',
      password: resolvedPassword,
      serial_number: serial_number || '0000000000000',
      device_id: device_id || '',
      device_id2: device_id2 || '',
      // STBEmu can carry a populated device_id/device_id2 that it never
      // actually sends to the portal (send_device_id: false in the backup) —
      // respect that so we don't send an ID the portal never associated with
      // this account. Default true when unset (manual profiles, old configs).
      send_device_id: send_device_id !== false,
      send_device_id2: send_device_id2 !== false,
      signature: signature || '',
      portal_signature: resolvedPortalSig,
    });

    const client = new StalkerClient();
    client.setIdentity(identity);
    client.setTimeout(connection_timeout || 10);

    log.info(TAG, `initialising client for ${portalUrl}`);
    await client.initialize(portalUrl);

    const sessionManager = new SessionManager(client);
    sessionManager.setIdentity(identity, !!resolvedToken);
    sessionManager.setStatusCallback((status) => {
      log.info(TAG, `session status → ${status}`);
    });
    // Persist any token the portal rotates mid-session (watchdog re-auth, the
    // 30s auth-checker, etc.) so a restart reconnects with the live token rather
    // than the stale one captured at first connect.
    sessionManager.setTokenPersistCallback((newToken) => {
      cache.saveToken(portalUrl, newToken);
    });

    const channelManager = new ChannelManager(client, config.dataDir);
    const guideManager   = new GuideManager(client, `${config.dataDir}/cache`);
    const vodManager     = new VodManager(client);

    const configToSave = {
      portal: portalUrl, mac,
      timezone: timezone || 'Europe/London',
      lang: lang || 'en',
      login: login || '',
      password: resolvedPassword,
      serial_number: serial_number || '0000000000000',
      device_id: device_id || '',
      device_id2: device_id2 || '',
      send_device_id: send_device_id !== false,
      send_device_id2: send_device_id2 !== false,
      signature: signature || '',
      portal_signature: resolvedPortalSig,
      connection_timeout: connection_timeout || 10,
      token: resolvedToken,
    };
    // Re-read on save: settings and rotated tokens live in the same file and may
    // have changed while we were connecting.
    const saveConfig = () => cache.save({ ...(cache.load() || {}), ...configToSave });

    // First-ever setup is kept even if it fails, so it can be corrected later.
    // After that, a failed attempt must not replace a config that works.
    if (!existing.portal) saveConfig();

    log.info(TAG, 'authenticating…');
    await sessionManager.authenticate();
    log.info(TAG, 'authenticated ✓');

    // Only now replace the previous session — a failed connect leaves it alone.
    appState.sessionManager?.destroy();
    configToSave.token = identity.token || resolvedToken;
    saveConfig();
    await setPortal(client.getBasePath());

    // Persist token under stalker_HASH (STBEmu-compatible) and legacy field.
    if (identity.token) {
      cache.saveToken(portalUrl, identity.token);
    }

    // Persist portal_signature if the portal returned one during auth.
    if (identity.portal_signature) {
      cache.savePortalSignature(identity.portal_signature);
    }

    appState.client = client;
    appState.sessionManager = sessionManager;
    appState.channelManager = channelManager;
    appState.guideManager   = guideManager;
    appState.vodManager     = vodManager;
    appState.identity = identity;

    log.info(TAG, 'starting background channel/group pre-load');
    Promise.all([
      channelManager.loadChannels(),
      channelManager.loadGroups(),
    ]).then(() => {
      log.info(TAG, 'background channel/group load complete');
    }).catch((e) => {
      log.error(TAG, `background channel/group load failed: ${e.message}`);
    });

    return {
      token: identity.token,
      profile: sessionManager.getProfile(),
    };
  }

  // Serializes every connectPortal() call — manual /connect, /reconnect, and
  // stream.js's auto-reconnect (via appState.connectPortal, the same function
  // reference returned below) all funnel through this queue. Without it, two
  // concurrent connects (e.g. a manual "Connect" click racing an idle-timeout
  // auto-reconnect) each build their own SessionManager/watchdog/auth-check
  // timers; whichever finishes last wins and the loser's session is never
  // destroyed — its timers keep pinging the portal forever.
  let connectQueue = Promise.resolve();
  function connectPortal(body) {
    const run = connectQueue.then(() => connectPortalOnce(body), () => connectPortalOnce(body));
    connectQueue = run.catch(() => {});
    return run;
  }

  // ── POST /api/auth/connect ─────────────────────────────────────────────────
  router.post('/connect', connectLimiter, connectRules, async (req, res) => {
    try {
      const result = await connectPortal(req.body);
      appState.touchActivity?.();
      res.json({ success: true, ...result });
    } catch (err) {
      log.error(TAG, `connect failed: ${err.message}`);
      res.status(401).json({ error: err.message });
    }
  });

  // ── GET /api/auth/status ───────────────────────────────────────────────────
  router.get('/status', (req, res) => {
    const connected = !!(appState.sessionManager?.isAuthenticated());
    const saved = cache.load();
    const watchdog = appState.sessionManager?._watchdog;
    res.json({
      connected,
      version: process.env.APP_VERSION || 'dev',
      portal: saved?.portal || null,
      mac: saved?.mac || null,
      profile: connected ? appState.sessionManager.getProfile() : null,
      token: connected ? appState.identity?.token : null,
      device: DEVICE_PROFILE,
      // Lets the web UI show M3U/XMLTV links that work when a password is set.
      mediaKey: mediaKey || null,
      watchdog: watchdog ? { lastPingAt: watchdog.lastPingAt, pingCount: watchdog.pingCount } : null,
      lastActivityAt: appState.lastActivityAt || null,
      idleTimeoutMs: appState.idleTimeoutMs || null,
    });
  });

  // ── PUT /api/auth/config ───────────────────────────────────────────────────
  // Persist portal config fields WITHOUT initiating a connection.
  router.put('/config', (req, res) => {
    const existing = cache.load() || {};
    const allowed = ['portal', 'mac', 'timezone', 'lang', 'login', 'password',
                     'serial_number', 'device_id', 'device_id2',
                     'send_device_id', 'send_device_id2',
                     'signature', 'connection_timeout'];
    for (const key of allowed) {
      if (req.body[key] !== undefined) {
        existing[key] = key === 'portal'
          ? normalizePortal(req.body[key])
          : req.body[key];
      }
    }
    cache.save(existing);
    res.json({ success: true });
  });

  // ── GET /api/auth/config ───────────────────────────────────────────────────
  // Returns saved portal config so the WebUI can pre-fill the Setup form.
  router.get('/config', (req, res) => {
    const saved = cache.load();
    if (!saved) return res.json({});

    // Return only the flat setup fields; exclude internal stalker_* keys.
    const { portal, mac, timezone, lang, login, serial_number,
            device_id, device_id2, send_device_id, send_device_id2,
            signature, portal_signature,
            connection_timeout, token } = saved;

    // Collect all stalker_HASH token entries
    const tokens = {};
    for (const [k, v] of Object.entries(saved)) {
      if (k.startsWith('stalker_')) tokens[k] = v;
    }

    res.json({ portal, mac, timezone, lang, login, serial_number,
               device_id, device_id2, send_device_id, send_device_id2,
               signature, portal_signature,
               connection_timeout, token, tokens });
  });

  // ── DELETE /api/auth/disconnect ────────────────────────────────────────────
  router.delete('/disconnect', (req, res) => {
    if (appState.sessionManager) {
      log.info(TAG, 'disconnecting session');
      appState.sessionManager.destroy();
      appState.sessionManager = null;
      appState.client = null;
      appState.channelManager = null;
      appState.guideManager = null;
      appState.vodManager = null;
      appState.identity = null;
    }
    clearTimeout(appState._idleTimer);
    appState._idleTimer = null;
    appState.lastActivityAt = null;
    res.json({ success: true });
  });

  // ── POST /api/auth/reconnect ───────────────────────────────────────────────
  router.post('/reconnect', reconnectLimiter, async (req, res) => {
    const saved = cache.load();
    if (!saved?.portal || !saved?.mac) {
      return res.status(400).json({ error: 'No saved portal config found' });
    }
    try {
      const result = await connectPortal(saved);
      appState.touchActivity?.();
      res.json({ success: true, ...result });
    } catch (err) {
      log.error(TAG, `reconnect failed: ${err.message}`);
      res.status(401).json({ error: err.message });
    }
  });

  return { authRoutes: router, connectPortal };
};
