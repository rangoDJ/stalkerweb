// lib/downloadDir.js — keeps the runtime-configurable download folder inside
// locations the person running the server has approved.

'use strict';

const path = require('path');

// DOWNLOAD_DIR (or <data>/downloads) plus anything listed in DOWNLOAD_ROOTS.
function downloadRoots(config) {
  const extra = (process.env.DOWNLOAD_ROOTS || '').split(',').map(s => s.trim()).filter(Boolean);
  return [config.downloadDir, path.join(config.dataDir, 'downloads'), ...extra].map(p => path.resolve(p));
}

function isAllowedDownloadDir(dir, config) {
  if (!path.isAbsolute(dir)) return false;
  const d = path.resolve(dir);
  return downloadRoots(config).some(root => {
    const rel = path.relative(root, d);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  });
}

// Falls back to the default when a previously saved folder is no longer allowed.
function resolveDownloadDir(saved, config) {
  return saved && isAllowedDownloadDir(saved, config) ? saved : config.downloadDir;
}

module.exports = { downloadRoots, isAllowedDownloadDir, resolveDownloadDir };
