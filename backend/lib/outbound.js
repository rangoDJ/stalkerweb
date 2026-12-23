// lib/outbound.js
// Guards server-side fetches of URLs we did not choose ourselves (streams,
// logos, downloads). Checks run on the address actually being connected to, so
// hostnames that resolve to private IPs, IPv6 literals and redirects are all
// covered — not just the text of the first URL.
//
// Policy:
//   • public addresses                    → allowed
//   • loopback / link-local / reserved    → blocked, except the portal's own host:port
//   • LAN ranges                          → allowed for the portal's own host, or
//                                           for anything when the portal is on the LAN
//   • hosts in ALLOWED_PRIVATE_HOSTS      → always allowed (comma-separated)

'use strict';

const net   = require('net');
const dns   = require('dns');
const http  = require('http');
const https = require('https');

const local = new net.BlockList();
local.addSubnet('0.0.0.0', 8, 'ipv4');
local.addSubnet('127.0.0.0', 8, 'ipv4');
local.addSubnet('169.254.0.0', 16, 'ipv4');
local.addSubnet('192.0.0.0', 24, 'ipv4');
local.addSubnet('224.0.0.0', 3, 'ipv4');       // multicast + reserved + broadcast
local.addSubnet('::', 127, 'ipv6');            // :: and ::1
local.addSubnet('fe80::', 10, 'ipv6');
local.addSubnet('ff00::', 8, 'ipv6');
local.addSubnet('64:ff9b::', 96, 'ipv6');      // NAT64 — can embed a private IPv4
local.addSubnet('64:ff9b:1::', 48, 'ipv6');
local.addSubnet('2002::', 16, 'ipv6');         // 6to4 — likewise

const lan = new net.BlockList();
lan.addSubnet('10.0.0.0', 8, 'ipv4');
lan.addSubnet('172.16.0.0', 12, 'ipv4');
lan.addSubnet('192.168.0.0', 16, 'ipv4');
lan.addSubnet('100.64.0.0', 10, 'ipv4');
lan.addSubnet('fc00::', 7, 'ipv6');

const norm = (h) => String(h || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');

function classify(ip) {
  const family = net.isIPv6(ip) ? 'ipv6' : 'ipv4';
  if (local.check(ip, family)) return 'local';
  if (lan.check(ip, family)) return 'lan';
  return 'public';
}

const allowedHosts = new Set(
  (process.env.ALLOWED_PRIVATE_HOSTS || '').split(',').map(s => norm(s.trim())).filter(Boolean));

let portal = { host: '', port: 0, isLan: false };

function portOf(u) { return Number(u.port) || (u.protocol === 'https:' ? 443 : 80); }

// Called once a portal session is established.
async function setPortal(url) {
  const u = new URL(url);
  const host = norm(u.hostname);
  let isLan = false;
  try {
    const addrs = await dns.promises.lookup(host, { all: true });
    isLan = addrs.some(a => classify(a.address) !== 'public');
  } catch { /* unresolvable — treat as public */ }
  portal = { host, port: portOf(u), isLan };
}

function isAllowed(ip, hostname, port) {
  const kind = classify(ip);
  if (kind === 'public') return true;
  const host = norm(hostname);
  if (allowedHosts.has(host) || allowedHosts.has(ip)) return true;
  if (kind === 'local') return host === portal.host && Number(port) === portal.port;
  return portal.isLan || host === portal.host;
}

function blocked(hostname) {
  const e = new Error(`Blocked request to private address (${hostname})`);
  e.code = 'EBLOCKED';
  return e;
}

function lookupFor(port) {
  return (hostname, options, cb) => {
    if (typeof options === 'function') { cb = options; options = {}; }
    dns.lookup(hostname, { ...options, all: true }, (err, addrs) => {
      if (err) return cb(err);
      const ok = addrs.filter(a => isAllowed(a.address, hostname, port));
      if (ok.length === 0) return cb(blocked(hostname));
      if (options.all) return cb(null, ok);
      cb(null, ok[0].address, ok[0].family);
    });
  };
}

const guard = (Base) => class extends Base {
  createConnection(options, cb) {
    const host = norm(options.host || options.hostname);
    if (net.isIP(host)) {
      // Literal IPs never reach a lookup function, so check them here.
      if (!isAllowed(host, host, options.port)) {
        process.nextTick(cb, blocked(host));
        return undefined;
      }
      return super.createConnection(options, cb);
    }
    return super.createConnection({ ...options, lookup: lookupFor(options.port) }, cb);
  }
};

const GuardedHttpAgent  = guard(http.Agent);
const GuardedHttpsAgent = guard(https.Agent);

// Up-front check for consumers that open their own connections (ffmpeg).
async function assertAllowedUrl(url) {
  const u = new URL(url);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw blocked(u.protocol);
  const host = norm(u.hostname);
  const addrs = net.isIP(host)
    ? [{ address: host }]
    : await dns.promises.lookup(host, { all: true });
  if (!addrs.every(a => isAllowed(a.address, host, portOf(u)))) throw blocked(host);
}

module.exports = { GuardedHttpAgent, GuardedHttpsAgent, assertAllowedUrl, setPortal, classify, isAllowed };
