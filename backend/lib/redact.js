// lib/redact.js — strips credentials from log lines.

'use strict';

const PARAMS = 'token|play_token|password|signature|sig|k|mac|sn|device_id2?|prehash|adid|login|metrics|hw_version_2';
const QUERY  = new RegExp(`([?&; ](?:${PARAMS})=)[^&\\s"';]+`, 'gi');
const JSONKV = /("(?:token|play_token|password|signature|portal_signature|mac)"\s*:\s*")[^"]+/gi;
const MAC    = /\b((?:[0-9a-f]{2}(?::|%3A)){3})(?:[0-9a-f]{2}(?::|%3A)){2}[0-9a-f]{2}\b/gi;
// Proxy URLs carry the (tokenized) upstream URL base64-encoded.
const PROXY  = /(\/proxy\/hls(?:\?url=|\/seg\/))[\w%-]+/g;
const BEARER = /(Bearer\s+)\S+/gi;

module.exports = function redact(msg) {
  return String(msg)
    .replace(PROXY, '$1[redacted]')
    .replace(QUERY, '$1[redacted]')
    .replace(JSONKV, '$1[redacted]')
    .replace(BEARER, '$1[redacted]')
    .replace(MAC, '$1**:**:**');
};
