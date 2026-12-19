const dns = require('dns').promises;
const net = require('net');

/**
 * Pengaman URL webhook/route-check dari pendaftaran mitra (anti-SSRF).
 * URL harus https dan hostnya harus menunjuk ke alamat PUBLIK: server ini
 * punya layanan lain di 127.0.0.1 (mis. IoT) dan jaringan Tailscale
 * (100.64.0.0/10) yang tidak boleh bisa dijangkau lewat URL buatan mitra.
 * Tailscale khusus untuk Benny (diisi dari panel, bukan dari pendaftaran).
 */

function v4ToInt(ip) {
  return ip.split('.').reduce((a, o) => a * 256 + Number(o), 0);
}

const V4_BLOCKS = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 3] // multicast + dicadangkan + broadcast
];

function inV4Block(ip, [base, bits]) {
  const size = 2 ** (32 - bits);
  const start = v4ToInt(base);
  const n = v4ToInt(ip);
  return n >= start && n < start + size;
}

/** true bila alamat IP bukan alamat publik yang aman dituju. */
function isPrivateIp(ip) {
  const family = net.isIP(ip);
  if (family === 4) return V4_BLOCKS.some((b) => inV4Block(ip, b));
  if (family === 6) {
    const s = ip.toLowerCase();
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
    if (mapped) return isPrivateIp(mapped[1]);
    if (s === '::' || s === '::1') return true;
    const first = parseInt(s.split(':')[0] || '0', 16);
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((first & 0xff00) === 0xff00) return true; // multicast
    if (s.startsWith('64:ff9b:') || s.startsWith('2001:db8:')) return true;
    return false;
  }
  return true; // bukan IP valid: jangan dianggap aman
}

const NAMA_INTERNAL = /(^|\.)(localhost|local|internal|lan|home|home\.arpa|intranet|corp|ts\.net)$/;

/**
 * @param {string} raw
 * @param {{lookup?: (host:string) => Promise<Array<{address:string}>>}} [opts]
 * @returns {Promise<{ok:true, url:string} | {ok:false, msg:string}>}
 */
async function checkPublicHttpsUrl(raw, opts = {}) {
  const rawLookup = opts.lookup || ((h) => dns.lookup(h, { all: true }));
  // DNS yang menggantung tidak boleh menahan wawancara (satu pendaftar menunggu tanpa akhir).
  const lookup = (h) => Promise.race([
    rawLookup(h),
    new Promise((_, rej) => { const t = setTimeout(() => rej(new Error('dns timeout')), opts.timeoutMs || 5000); if (t.unref) t.unref(); })
  ]);
  const text = String(raw || '').trim();
  if (!text || text.length > 300) return { ok: false, msg: 'URL kosong atau terlalu panjang' };
  let u;
  try { u = new URL(text); } catch { return { ok: false, msg: 'URL tidak valid' }; }
  if (u.protocol !== 'https:') return { ok: false, msg: 'URL harus diawali https://' };
  if (u.username || u.password) return { ok: false, msg: 'URL tidak boleh memuat nama pengguna/kata sandi' };
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (!host) return { ok: false, msg: 'URL tidak punya nama host' };

  if (net.isIP(host)) {
    if (isPrivateIp(host)) return { ok: false, msg: 'Alamat IP itu bukan alamat publik' };
    return { ok: true, url: u.toString() };
  }
  if (NAMA_INTERNAL.test(host) || !host.includes('.')) {
    return { ok: false, msg: 'Nama host itu bukan alamat publik' };
  }
  let addrs;
  try {
    addrs = await lookup(host);
  } catch {
    return { ok: false, msg: 'Nama host tidak ditemukan (DNS)' };
  }
  if (!addrs || addrs.length === 0) return { ok: false, msg: 'Nama host tidak ditemukan (DNS)' };
  if (addrs.some((a) => isPrivateIp(a.address))) {
    return { ok: false, msg: 'Nama host itu mengarah ke alamat non-publik' };
  }
  return { ok: true, url: u.toString() };
}

module.exports = { checkPublicHttpsUrl, isPrivateIp };
