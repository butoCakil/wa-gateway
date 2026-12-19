const https = require('https');
const dns = require('dns');
const net = require('net');

/**
 * Pemanggilan webhook / route check klien YANG BERASAL DARI PENDAFTARAN CHAT
 * (clients.json: origin = "registrasi"), dengan pengaman SSRF yang diperiksa
 * SAAT MEMANGGIL, bukan hanya saat mendaftar.
 *
 * Kenapa perlu: nama host yang lolos saat pendaftaran bisa dialihkan ke
 * 127.0.0.1 / jaringan Tailscale sesudahnya (DNS rebinding), padahal server
 * ini punya layanan lain di sana. Karena itu alamat diperiksa di dalam
 * `lookup` koneksi itu sendiri — alamat yang diperiksa adalah alamat yang
 * benar-benar disambungi. Redirect tidak diikuti.
 *
 * Klien buatan Benny sendiri (panel; boleh http / Tailscale) tidak lewat sini.
 * Aturan alamat sama dengan wa-gateway/src/registration/urlGuard.js.
 */

const V4_BLOCKS = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 3]
];
const v4ToInt = (ip) => ip.split('.').reduce((a, o) => a * 256 + Number(o), 0);
const inBlock = (ip, [base, bits]) => {
  const start = v4ToInt(base);
  const n = v4ToInt(ip);
  return n >= start && n < start + 2 ** (32 - bits);
};

function isPrivateIp(ip) {
  const family = net.isIP(ip);
  if (family === 4) return V4_BLOCKS.some((b) => inBlock(ip, b));
  if (family === 6) {
    const s = ip.toLowerCase();
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
    if (mapped) return isPrivateIp(mapped[1]);
    if (s === '::' || s === '::1') return true;
    const first = parseInt(s.split(':')[0] || '0', 16);
    if ((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00) return true;
    if (s.startsWith('64:ff9b:') || s.startsWith('2001:db8:')) return true;
    return false;
  }
  return true;
}

const NAMA_INTERNAL = /(^|\.)(localhost|local|internal|lan|home|home\.arpa|intranet|corp|ts\.net)$/;

/** Lookup untuk https.request: menolak bila ADA alamat non-publik. */
function guardedLookup(hostname, options, cb) {
  dns.lookup(hostname, { all: true, family: options && options.family }, (err, addrs) => {
    if (err) return cb(err);
    if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) {
      return cb(Object.assign(new Error('alamat non-publik ditolak'), { code: 'EBLOCKED' }));
    }
    if (options && options.all) return cb(null, addrs);
    return cb(null, addrs[0].address, addrs[0].family);
  });
}

/**
 * POST JSON ke URL https publik. Mengembalikan { status, json() } seperti fetch.
 * Menolak (reject) bila URL bukan https, memuat kredensial, host internal,
 * atau host menunjuk alamat non-publik saat koneksi dibuat.
 */
function postJson(urlStr, { headers = {}, body = '', timeoutMs = 15000, maxBytes = 65536, lookup = guardedLookup } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch { return reject(new Error('URL tidak valid')); }
    if (u.protocol !== 'https:') return reject(new Error('URL harus https'));
    if (u.username || u.password) return reject(new Error('URL memuat kredensial'));
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
    if (net.isIP(host) ? isPrivateIp(host) : (NAMA_INTERNAL.test(host) || !host.includes('.'))) {
      return reject(new Error('alamat non-publik ditolak'));
    }
    const data = Buffer.from(String(body));
    const req = https.request({
      method: 'POST', hostname: host, port: u.port || 443, path: `${u.pathname}${u.search}`,
      headers: { ...headers, 'Content-Length': data.length }, lookup, servername: net.isIP(host) ? undefined : host
    }, (res) => {
      const chunks = []; let size = 0;
      res.on('data', (c) => { size += c.length; if (size <= maxBytes) chunks.push(c); });
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, text, json: async () => JSON.parse(text) });
      });
      res.on('error', reject);
    });
    const timer = setTimeout(() => req.destroy(new Error('timeout')), timeoutMs);
    req.on('error', (e) => { clearTimeout(timer); reject(e); });
    req.on('close', () => clearTimeout(timer));
    req.end(data);
  });
}

module.exports = { postJson, isPrivateIp, guardedLookup };
