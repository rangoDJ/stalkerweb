// routes/epg.js
// GET /api/epg                              — full EPG data for all channels
// GET /api/epg/:channelId                   — EPG events for a single channel

'use strict';

const express = require('express');
const router = express.Router();
const sessionMiddleware = require('../middleware/session');

// Hours of guide data, clamped to a week.
const parsePeriod = (v) => Math.min(Math.max(parseInt(v, 10) || 24, 1), 168);

module.exports = function epgRoutes(appState) {
  const guard = sessionMiddleware(appState);

  // GET /api/epg/now — current + next programme for every channel (uses cached EPG)
  router.get('/now', guard, async (req, res) => {
    const { guideManager, channelManager } = appState;
    try {
      await guideManager.loadGuide(8); // now + next for the 4 h the guide stays cached
    } catch (_) {
      return res.json({}); // EPG unavailable
    }
    const nowSecs = Math.floor(Date.now() / 1000);
    const channels = channelManager.getChannels();
    const result = {};
    for (const ch of channels) {
      const events = guideManager.getChannelEvents(ch.channelId);
      const nowIdx = events.findIndex(e => e.startTime <= nowSecs && e.endTime > nowSecs);
      if (nowIdx === -1) continue;
      const cur  = events[nowIdx];
      const next = events[nowIdx + 1] ?? null;
      result[ch.uniqueId] = {
        now: { title: cur.title, startTime: cur.startTime, endTime: cur.endTime },
        ...(next ? { next: { title: next.title, startTime: next.startTime } } : {}),
      };
    }
    res.json(result);
  });

  // GET /api/epg?period=<hours>&refresh=1
  router.get('/', guard, async (req, res) => {
    const { guideManager, channelManager } = appState;
    const period = parsePeriod(req.query.period);
    const refresh = req.query.refresh === '1';

    try {
      await guideManager.loadGuide(period, { refresh });
    } catch (_) {
      return res.json({ period, channelCount: 0, epg: {} }); // EPG unavailable
    }

    // Build per-channel event list
    const channels = channelManager.getChannels();
    const result = {};
    for (const ch of channels) {
      const events = guideManager.getChannelEvents(ch.channelId);
      if (events.length > 0) result[ch.uniqueId] = events;
    }

    res.json({ period, channelCount: Object.keys(result).length, epg: result });
  });

  // GET /api/epg/:channelId?period=<hours>
  router.get('/:channelId', guard, async (req, res) => {
    const { guideManager, channelManager } = appState;
    const uniqueId = parseInt(req.params.channelId, 10);
    const period = parsePeriod(req.query.period);

    const channel = channelManager.getChannel(uniqueId);
    if (!channel) return res.status(404).json({ error: 'Channel not found' });

    try {
      await guideManager.loadGuide(period);
    } catch (_) {
      return res.json({ channelId: uniqueId, channelName: channel.name, events: [] }); // EPG unavailable
    }
    const events = guideManager.getChannelEvents(channel.channelId);

    res.json({ channelId: uniqueId, channelName: channel.name, events });
  });

  return router;
};
