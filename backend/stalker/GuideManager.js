// GuideManager.js
// Mirrors: GuideManager.cpp
//
// Fetches EPG data from the Stalker portal's itv/get_epg_info endpoint.
// Supports caching of raw EPG JSON to avoid repeated server hits.

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const log = require('../logger');
const TAG = 'GuideManager';

class GuideManager {
  constructor(client, cacheDir) {
    this.client = client;
    this.cacheDir = cacheDir;
    this._epgData = null;       // raw js.data from get_epg_info
    this._cacheExpiry = 0;      // unix timestamp when cache expires
    this._period = 0;           // hours covered by _epgData
    this._cacheHours = 4;       // default cache duration
    this._queue = null;         // serializes concurrent loadGuide() calls
  }

  // ── Load EPG ───────────────────────────────────────────────────────────────
  // Mirrors GuideManager::LoadGuide()
  //
  // Serialized behind `_queue` so concurrent callers with different periods
  // (e.g. /api/epg/now requesting 3h alongside /api/epg requesting 24h) can't
  // race — without this, whichever network response landed last would
  // unconditionally overwrite `_epgData`/`_cacheExpiry`, silently truncating
  // an already-cached larger window down to a smaller one. Once the first
  // call populates the cache, queued calls resolve from it immediately
  // instead of firing redundant requests.
  async loadGuide(periodHours = 24, { refresh = false } = {}) {
    const run = () => this._loadGuideOnce(periodHours, refresh);
    this._queue = (this._queue || Promise.resolve()).then(run, run);
    return this._queue;
  }

  // One cache file per portal: channel ids overlap between portals, so a shared
  // file would show one portal's guide against another's channels.
  _cacheFile() {
    if (!this.cacheDir) return null;
    const portal = this.client?.getBasePath?.() || '';
    const hash = crypto.createHash('sha1').update(portal).digest('hex').slice(0, 12);
    return path.join(this.cacheDir, `epg_${hash}.json`);
  }

  async _loadGuideOnce(periodHours, refresh) {
    const cacheFile = this._cacheFile();
    const now = Date.now();
    const ttl = this._cacheHours * 3600 * 1000;

    if (!refresh) {
      // A cached guide only counts if it spans at least the requested window.
      if (this._epgData && now < this._cacheExpiry && this._period >= periodHours) {
        log.info(TAG, 'using cached EPG');
        return this._epgData;
      }
      if (cacheFile) {
        try {
          const { fetchedAt, period, data } = JSON.parse(await fs.promises.readFile(cacheFile, 'utf8'));
          if (data && now - fetchedAt < ttl && period >= periodHours) {
            this._epgData     = data;
            this._period      = period;
            this._cacheExpiry = fetchedAt + ttl;
            log.info(TAG, 'loaded EPG from disk cache');
            return this._epgData;
          }
        } catch (_) {
          // Cache miss — fetch fresh
        }
      }
    }

    log.info(TAG, `fetching EPG (period=${periodHours}h)`);
    const resp = await this.client.itvGetEPGInfo(periodHours);
    if (!resp?.js?.data) throw new Error('get_epg_info returned no data');

    this._epgData     = resp.js.data;
    this._period      = periodHours;
    this._cacheExpiry = now + ttl;

    if (cacheFile) {
      try {
        await fs.promises.mkdir(path.dirname(cacheFile), { recursive: true });
        await fs.promises.writeFile(cacheFile,
          JSON.stringify({ fetchedAt: now, period: periodHours, data: this._epgData }), 'utf8');
      } catch (e) {
        log.warn(TAG, `failed to write EPG cache: ${e.message}`);
      }
    }
    return this._epgData;
  }

  // ── Get events for a specific channel ─────────────────────────────────────
  // Mirrors GuideManager::GetChannelEvents()
  getChannelEvents(channelId, startTs = 0, endTs = 0, epgTimeshiftSecs = 0) {
    if (!this._epgData) return [];

    const channelStr = String(channelId);
    const channelEPG = this._epgData[channelStr];
    if (!channelEPG) return [];

    const items = Array.isArray(channelEPG) ? channelEPG : Object.values(channelEPG);
    const events = [];

    for (const item of items) {
      try {
        const start = Number(item.start_timestamp) + epgTimeshiftSecs;
        const stop = Number(item.stop_timestamp) + epgTimeshiftSecs;

        if (startTs && endTs) {
          if (!(start >= startTs && stop <= endTs)) continue;
        }

        events.push({
          id: Number(item.id),
          title: item.name || '',
          startTime: start,
          endTime: stop,
          description: item.descr || '',
        });
      } catch (_) {
        // skip malformed entries
      }
    }

    return events;
  }
}

module.exports = GuideManager;
