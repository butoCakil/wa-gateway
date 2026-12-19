// ============================================================
// wa-ui — Panel operator WA Gateway
//
// Prinsip keamanan (session WhatsApp terlalu berharga untuk diumbar):
//  - Bind HANYA ke IP Tailscale, bukan 0.0.0.0. Tidak ada pintu dari internet.
//  - Kata sandi + cookie sesi bertanda tangan HMAC (httpOnly, SameSite=Strict).
//  - Database gateway dibuka READ-ONLY. Panel tidak pernah mengubah data operasional.
//  - TIDAK ADA fitur "kirim pesan manual" — itu akan mengubah gateway dari sistem
//    transaksional menjadi alat siaran, menabrak aturan anti-blokir.
//  - Tulis terbatas pada dua hal: jalankan ulang proses, dan ubah batas kirim harian.
// ============================================================
// override: true membuat .env selalu menang atas environment yang diwariskan PM2.
// Tanpa ini, nilai basi di environment PM2 diam-diam mengalahkan .env (insiden 12 Agu 2026).
require('dotenv').config({ override: true });
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');
const mqtt = require('mqtt');
const pino = require('pino');
const QRCode = require('qrcode');

const state = require('./state');
const db = require('./db');
const ops = require('./ops');
const pages = require('./pages');
const registry = require('./registry');
const confmodel = require('./confmodel');
const { createNotes } = require('./notes');
const { loginPage, esc } = require('./view');

const log = pino({
  level: process.env.LOG_LEVEL || 'info',
  transport: process.stdout.isTTY
    ? { target: 'pino-pretty', options: { translateTime: 'SYS:HH:MM:ss' } }
    : undefined
});

function required(name) {
  const v = process.env[name];
  if (v === undefined || v.trim() === '') {
    log.error(`Variabel .env wajib belum diisi: ${name}`);
    process.exit(1);
  }
  return v.trim();
}

const CFG = {
  password: required('UI_PASSWORD'),
  secret: required('UI_SESSION_SECRET'),
  host: process.env.UI_BIND_HOST || '127.0.0.1',
  port: parseInt(process.env.UI_PORT || '8091', 10),
  mqttUrl: required('MQTT_URL'),
  mqttUser: required('MQTT_USERNAME'),
  mqttPass: required('MQTT_PASSWORD'),
  gatewayDb: required('GATEWAY_DB'),
  gatewayEnv: required('GATEWAY_ENV'),
  pm2Apps: (process.env.PM2_APPS || 'wa-gateway').split(',').map((s) => s.trim()).filter(Boolean),
  // Integrasi API
  clientsFile: (process.env.CLIENTS_FILE || '').trim(),
  apiBase: (process.env.API_BASE_URL || 'http://100.73.93.74:8093').trim(),
  botNumber: (process.env.BOT_NUMBER || '-').trim(),
  // Berkas .env proses lain (opsional) untuk halaman Konfigurasi
  waApiEnv: (process.env.WA_API_ENV || '').trim(),
  watchdogEnv: (process.env.WATCHDOG_ENV || '').trim(),
  contactNotesFile: (process.env.CONTACT_NOTES_FILE || path.join(__dirname, '..', 'contact-notes.json')).trim()
};

// Zona waktu "hari ini": satu sumber kebenaran = .env gateway (kecuali ditimpa di .env panel).
if (!process.env.DAY_UTC_OFFSET_HOURS) {
  const v = ops.readEnvValue(CFG.gatewayEnv, 'DAY_UTC_OFFSET_HOURS');
  if (v) process.env.DAY_UTC_OFFSET_HOURS = v;
}

if (CFG.host === '0.0.0.0') {
  log.error('UI_BIND_HOST=0.0.0.0 tidak diizinkan. Gunakan IP Tailscale agar panel tidak terbuka ke jaringan lain.');
  process.exit(1);
}

// ---------- Database gateway (read-only) ----------
try {
  db.open(CFG.gatewayDb);
  log.info({ path: CFG.gatewayDb }, 'Database gateway terbuka (baca-saja)');
} catch (err) {
  log.error({ err: err.message }, 'Gagal membuka database gateway');
  process.exit(1);
}

// ---------- MQTT: status + QR ----------
const client = mqtt.connect(CFG.mqttUrl, {
  clientId: `wa-ui-${process.pid}-${Math.random().toString(16).slice(2, 8)}`,
  username: CFG.mqttUser,
  password: CFG.mqttPass,
  reconnectPeriod: 10000
});

client.on('connect', () => {
  log.info('MQTT terhubung');
  client.subscribe(['wa/gateway/status', 'wa/gateway/qr'], { qos: 1 }, (err) => {
    if (err) log.error({ err: err.message }, 'Gagal subscribe');
  });
});
client.on('error', (err) => log.error({ err: err.message }, 'MQTT error'));

client.on('message', (topic, buf) => {
  let p;
  try { p = JSON.parse(buf.toString('utf8')); } catch { return; }
  if (topic === 'wa/gateway/status') {
    state.record(p.status, p.reason);
    if (p.status === 'online') state.setQr(null); // QR tidak relevan lagi
  } else if (topic === 'wa/gateway/qr') {
    state.setQr(p.qr || null);
  }
});

// ---------- Sesi ----------
function sign(value) {
  return crypto.createHmac('sha256', CFG.secret).update(value).digest('base64url');
}
function makeToken() {
  const exp = Date.now() + 7 * 24 * 3600 * 1000;
  const payload = `${exp}`;
  return `${payload}.${sign(payload)}`;
}
function validToken(token) {
  if (!token || !token.includes('.')) return false;
  const [payload, sig] = token.split('.');
  const expected = sign(payload);
  if (sig.length !== expected.length) return false;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return false;
  return Date.now() < parseInt(payload, 10);
}
function cookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach((c) => {
    const i = c.indexOf('=');
    if (i > 0) out[c.slice(0, i).trim()] = decodeURIComponent(c.slice(i + 1).trim());
  });
  return out;
}

// Perlambat percobaan kata sandi berulang
let failCount = 0;
let failUntil = 0;

function readBody(req, limit = 16 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
const parseForm = (s) => Object.fromEntries(new URLSearchParams(s));

const arr = (x) => (Array.isArray(x) ? x : []);
const notes = createNotes(CFG.contactNotesFile);

const envPathOf = { gateway: CFG.gatewayEnv, api: CFG.waApiEnv, watchdog: CFG.watchdogEnv };

/**
 * Proses yang .env-nya diubah SETELAH proses itu mulai (nilai baru belum berlaku).
 * Dibandingkan: waktu ubah berkas .env vs waktu mulai proses menurut PM2.
 */
async function pendingRestarts() {
  const procs = await ops.pm2ListCached();
  if (!procs) return [];
  const out = [];
  for (const svc of registry.SERVICES) {
    const envPath = envPathOf[svc.id];
    if (!envPath) continue;
    let mtime;
    try { mtime = fs.statSync(envPath).mtimeMs; } catch { continue; }
    const proc = procs.find((x) => x.name === svc.proc);
    if (!proc || proc.status !== 'online' || !proc.uptimeMs) continue;
    const startedAt = Date.now() - proc.uptimeMs;
    if (mtime > startedAt + 2000) {
      out.push({ proc: svc.proc, envAt: mtime, startedAt, canRestart: CFG.pm2Apps.includes(svc.proc) });
    }
  }
  return out;
}

function pendingBanner(list) {
  if (!list.length) return '';
  const t = (ms) => new Date(ms).toLocaleString('id-ID');
  const items = list.map((x) => `<b>${esc(x.proc)}</b> (.env diubah ${esc(t(x.envAt))}, proses mulai ${esc(t(x.startedAt))}) ` +
    (x.canRestart ? '— <a href="/control">jalankan ulang di Kontrol</a>'
      : `— jalankan ulang lewat SSH: <code>pm2 restart ${esc(x.proc)}</code>`)).join('<br>');
  return `<div class="note" style="border-left-color:var(--warn)"><b>Perubahan belum berlaku.</b>
    Berkas .env diubah setelah proses berikut dijalankan, jadi proses masih memakai nilai lama:<br>${items}</div>`;
}

/** Kesehatan sistem untuk Ringkasan: MQTT panel, wa-api, database, disk, pesan tertahan. */
async function sysStatus() {
  const out = { mqtt: client.connected, api: null, dbSize: null, disk: null, held: db.heldStats() };
  try { out.dbSize = fs.statSync(CFG.gatewayDb).size; } catch { /* abaikan */ }
  try {
    const s = fs.statfsSync(path.dirname(CFG.gatewayDb));
    out.disk = { freeGb: (s.bavail * s.bsize) / 1e9, totalGb: (s.blocks * s.bsize) / 1e9 };
  } catch { /* statfs tidak tersedia */ }
  if (CFG.apiBase) {
    try {
      const r = await fetch(`${CFG.apiBase}/health`, { signal: AbortSignal.timeout(1500) });
      out.api = await r.json();
    } catch (err) {
      out.api = { error: err.message };
    }
  }
  return out;
}

// ---------- Server ----------
const gatewayLabel = (process.env.GATEWAY_LABEL || '').trim();
let flash = null;      // pesan hasil tindakan, ditampilkan sekali
let lastToken = null;     // token acak dari halaman Aplikasi; ditampilkan sekali
let lastApiToken = null;  // token klien API; ditampilkan sekali, hanya hash yang disimpan

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'x'}`);
  const p = url.pathname;

  let pendingHtml = ''; // banner "perubahan belum berlaku", diisi setelah login
  const html = (body, code = 200) => {
    body = String(body).replace('<!--PENDING-->', pendingHtml);
    res.writeHead(code, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer'
    });
    res.end(body);
  };
  const redirect = (to) => { res.writeHead(302, { Location: to }); res.end(); };

  try {
    // --- Masuk ---
    if (p === '/login' && req.method === 'POST') {
      if (Date.now() < failUntil) return html(loginPage('Terlalu banyak percobaan. Tunggu sebentar.'), 429);
      const form = parseForm(await readBody(req));
      const given = Buffer.from(String(form.password || ''));
      const want = Buffer.from(CFG.password);
      const ok = given.length === want.length && crypto.timingSafeEqual(given, want);
      if (!ok) {
        failCount += 1;
        if (failCount >= 5) { failUntil = Date.now() + 60000; failCount = 0; }
        log.warn({ ip: req.socket.remoteAddress }, 'Kata sandi panel salah');
        return html(loginPage('Kata sandi salah.'), 401);
      }
      failCount = 0;
      res.writeHead(302, {
        Location: '/',
        'Set-Cookie': `waui=${makeToken()}; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800`
      });
      return res.end();
    }
    if (p === '/logout') {
      res.writeHead(302, { Location: '/', 'Set-Cookie': 'waui=; HttpOnly; Path=/; Max-Age=0' });
      return res.end();
    }

    // --- Semua halaman lain wajib login ---
    if (!validToken(cookies(req).waui)) return html(loginPage(null), 200);

    const current = state.getCurrent();
    const pulse = state.getPulse();
    if (req.method === 'GET') {
      try { pendingHtml = pendingBanner(await pendingRestarts()); } catch { pendingHtml = ''; }
    }

    const appOptions = () => {
      const reg = ops.readApps(CFG.gatewayEnv).map((a) => ({ key: a.name, label: a.label, registered: true }));
      const known = new Set(reg.map((a) => a.key));
      const extra = arr(db.appsSeen()).filter((n) => !known.has(n))
        .map((n) => ({ key: n, label: n === 'gateway' ? 'Pesan sistem gateway' : n, registered: false }));
      return reg.concat(extra);
    };

    if (p === '/' ) {
      const procs = await ops.pm2ListCached();
      const range = url.searchParams.get('r') === '14h' ? '14h' : '24j';
      const sel = (url.searchParams.get('app') || '').slice(0, 64);
      return html(pages.overview({
        current, pulse, stats: db.stats(), procs,
        dailyLimit: ops.readEnvValue(CFG.gatewayEnv, 'WARMUP_DAILY_LIMIT') || registry.editableFor('gateway').WARMUP_DAILY_LIMIT.def,
        ser: db.series(range, sel), usage: db.usageByApp(range), apps: appOptions(), sel,
        repeated: arr(db.repeatedFailures()),
        sys: await sysStatus(), gatewayLabel
      }));
    }

    if (p === '/messages') {
      const f = ['all', 'in', 'out', 'fail', 'fwd'].includes(url.searchParams.get('f')) ? url.searchParams.get('f') : 'all';
      const client = (url.searchParams.get('client') || '').trim().slice(0, 64);
      const qtext = (url.searchParams.get('q') || '').trim().slice(0, 64);
      const PAGE = 100;
      const page = Math.max(1, Math.min(1000, parseInt(url.searchParams.get('page') || '1', 10) || 1));
      const fetched = arr(db.messages(PAGE + 1, { filter: f, client, q: qtext, offset: (page - 1) * PAGE }));
      return html(pages.messages({
        rows: fetched.slice(0, PAGE), hasNext: fetched.length > PAGE, page,
        filter: f, client, q: qtext,
        clients: arr(db.clientIds()),
        byTarget: arr(db.failuresByTarget()),
        fails: db.failureBreakdown(), gatewayLabel
      }));
    }

    if (p === '/contacts' && req.method === 'GET') {
      const f = flash; flash = null;
      const search = (url.searchParams.get('q') || '').trim().slice(0, 64);
      return html(pages.contacts({ rows: arr(db.contacts(150, search, search
        ? Object.entries(notes.all()).filter(([, t]) => String(t).toLowerCase().includes(search.toLowerCase())).map(([k]) => k) : [])), search, notes: notes.all(), flash: f, gatewayLabel }));
    }

    if (p === '/contacts/note' && req.method === 'POST') {
      const form = parseForm(await readBody(req));
      const lid = String(form.lid || '').trim();
      if (!/^[0-9A-Za-z.:_@-]{3,80}$/.test(lid) || !db.contactExists(lid)) {
        flash = { ok: false, msg: 'Kontak tidak dikenal' };
      } else {
        try {
          notes.set(lid, form.note);
          flash = { ok: true, msg: 'Catatan disimpan' };
        } catch (err) {
          flash = { ok: false, msg: `Catatan gagal disimpan: ${err.message}` };
        }
      }
      return redirect('/contacts');
    }

    if (p === '/pairing') {
      const { qr, qrAt } = state.getQr();
      let svg = null;
      if (qr) {
        try {
          svg = await QRCode.toString(qr, { type: 'svg', margin: 0, width: 260 });
        } catch (err) {
          log.error({ err: err.message }, 'Gagal membuat gambar QR');
        }
      }
      // Perintah hapus sesi mengikuti AUTH_DIR di .env gateway (relatif terhadap folder gateway)
      const authDir = ops.readEnvValue(CFG.gatewayEnv, 'AUTH_DIR') || registry.SERVICES[0].keys.find((k) => k.key === 'AUTH_DIR').def;
      const authAbs = path.resolve(path.dirname(CFG.gatewayEnv), authDir);
      return html(pages.pairing({ current, qrSvg: svg, qrAt, authCmd: `rm -rf ${authAbs}/*`, gatewayLabel }));
    }

    if (p === '/apps' && req.method === 'GET') {
      const f = flash; flash = null;
      const t = lastToken; lastToken = null; // tampil sekali saja
      return html(pages.apps({ apps: ops.readApps(CFG.gatewayEnv), flash: f, newToken: t, gatewayLabel }));
    }

    if (p === '/apps/add' && req.method === 'POST') {
      const form = parseForm(await readBody(req));
      const nama = String(form.name || '').trim().toLowerCase();
      const label = String(form.label || '').trim();
      const daftar = ops.readApps(CFG.gatewayEnv);
      if (daftar.some((a) => a.name === nama)) {
        flash = { ok: false, msg: `Aplikasi "${nama}" sudah terdaftar` };
      } else {
        daftar.push({ name: nama, label: label || nama });
        const r = ops.writeApps(CFG.gatewayEnv, daftar);
        if (r.ok) r.msg = `Aplikasi "${nama}" ditambahkan — jalankan ulang gateway agar berlaku.`;
        log.warn({ nama, ok: r.ok }, 'Tambah aplikasi dari panel');
        flash = r;
      }
      return redirect('/apps');
    }

    if (p === '/apps/remove' && req.method === 'POST') {
      const form = parseForm(await readBody(req));
      const nama = String(form.name || '').trim();
      const sisa = ops.readApps(CFG.gatewayEnv).filter((a) => a.name !== nama);
      const r = ops.writeApps(CFG.gatewayEnv, sisa);
      if (r.ok) r.msg = `Aplikasi "${nama}" dihapus — jalankan ulang gateway agar berlaku.`;
      log.warn({ nama, ok: r.ok }, 'Hapus aplikasi dari panel');
      flash = r;
      return redirect('/apps');
    }

    if (p === '/apps/token' && req.method === 'POST') {
      lastToken = ops.generateToken();
      return redirect('/apps');
    }

    // Menyelaraskan daftar app gateway dengan klien API ber-webhook.
    // Klien ber-webhook didaftarkan sebagai `api/<id>` dengan nama aslinya,
    // supaya menu pilihan menampilkan "Presensi Sekolah", bukan "api".
    // Klien notifikasi-saja TIDAK didaftarkan — mereka mengirim lewat app
    // tersembunyi `api` dan tidak perlu muncul sebagai pilihan.
    const sinkronGatewayApps = () => {
      const klien = ops.bacaKlien(CFG.clientsFile);
      const daftar = ops.readApps(CFG.gatewayEnv);
      const bukanApi = daftar.filter((a) => a.name !== 'api' && !a.name.startsWith('api/'));
      const baru = [
        ...bukanApi,
        { name: 'api', label: 'Notifikasi' }, // tersembunyi dari menu
        ...klien.filter((c) => c.webhook_url && c.enabled !== false)
                .map((c) => ({ name: `api/${c.id}`, label: c.label }))
      ];
      const hasil = ops.writeApps(CFG.gatewayEnv, baru);
      // Jangan gagal diam-diam: kalau daftar app gateway tidak tersinkron,
      // klien ber-webhook tidak akan pernah muncul di menu pilihan.
      if (!hasil.ok) log.error({ msg: hasil.msg }, 'Gagal menyelaraskan daftar app gateway');
      return hasil;
    };

    if (p === '/integrations' && req.method === 'GET') {
      if (!CFG.clientsFile) {
        return html(pages.integrations({
          clients: [], flash: { ok: false, msg: 'CLIENTS_FILE belum diatur di .env panel' },
          newToken: null, apiBase: CFG.apiBase, botNumber: CFG.botNumber, gatewayLabel
        }));
      }
      const f = flash; flash = null;
      const t = lastApiToken; lastApiToken = null; // tampil sekali saja
      return html(pages.integrations({
        clients: ops.bacaKlien(CFG.clientsFile), stats: db.clientStats(), flash: f, newToken: t,
        apiBase: CFG.apiBase, botNumber: CFG.botNumber, gatewayLabel
      }));
    }

    if (p === '/integrations/add' && req.method === 'POST') {
      const form = parseForm(await readBody(req));
      const id = String(form.id || '').trim().toLowerCase();
      const v = ops.validasiKlien({
        id, label: form.label, numbers: form.numbers,
        webhook_url: form.webhook_url, route_check_url: form.route_check_url,
        payload_format: form.payload_format
      });
      if (!v.ok) { flash = { ok: false, msg: v.msg }; return redirect('/integrations'); }

      const daftar = ops.bacaKlien(CFG.clientsFile);
      if (daftar.some((c) => c.id === id)) {
        flash = { ok: false, msg: `Aplikasi "${id}" sudah ada` };
        return redirect('/integrations');
      }

      const token = ops.newApiToken();
      daftar.push({
        id, label: String(form.label).trim(),
        token_hash: ops.hashToken(token), token_prefix: ops.tokenPrefix(token),
        webhook_url: String(form.webhook_url || '').trim() || null,
        webhook_token: ops.newApiToken().slice(0, 32), // token yang dikirim bridge ke webhook
        route_check_url: String(form.route_check_url || '').trim() || null,
        payload_format: v.payload_format, // 'generic' (bawaan) atau 'fonnte_like'
        numbers: v.numbers, enabled: true,
        created_at: new Date().toISOString()
      });

      const r = ops.simpanKlien(CFG.clientsFile, daftar);
      if (r.ok) {
        lastApiToken = { label: String(form.label).trim(), token };
        flash = {
          ok: true,
          msg: form.webhook_url
            ? `Aplikasi "${id}" ditambahkan. Token di bawah — salin sekarang. Jalankan ulang gateway agar muncul di menu pilihan.`
            : `Aplikasi "${id}" ditambahkan. Token di bawah — salin sekarang. Siap dipakai, tanpa perlu restart.`
        };
      } else {
        flash = { ok: false, msg: r.msg };
      }
      sinkronGatewayApps();
      log.warn({ id, ok: r.ok }, 'Tambah klien API dari panel');
      return redirect('/integrations');
    }

    if (p === '/integrations/token' && req.method === 'POST') {
      const form = parseForm(await readBody(req));
      const id = String(form.id || '').trim();
      const daftar = ops.bacaKlien(CFG.clientsFile);
      const c = daftar.find((x) => x.id === id);
      if (!c) { flash = { ok: false, msg: 'Aplikasi tidak ditemukan' }; return redirect('/integrations'); }

      const token = ops.newApiToken();
      c.token_hash = ops.hashToken(token);
      c.token_prefix = ops.tokenPrefix(token);
      const r = ops.simpanKlien(CFG.clientsFile, daftar);
      if (r.ok) {
        lastApiToken = { label: c.label, token };
        flash = { ok: true, msg: `Token baru dibuat. Token LAMA sudah tidak berlaku — perbarui di aplikasi.` };
      } else flash = { ok: false, msg: r.msg };
      log.warn({ id, ok: r.ok }, 'Buat ulang token klien API');
      return redirect('/integrations');
    }

    if (p === '/integrations/toggle' && req.method === 'POST') {
      const form = parseForm(await readBody(req));
      const daftar = ops.bacaKlien(CFG.clientsFile);
      const c = daftar.find((x) => x.id === String(form.id || '').trim());
      if (c) {
        c.enabled = c.enabled === false;
        const r = ops.simpanKlien(CFG.clientsFile, daftar);
        flash = r.ok
          ? { ok: true, msg: `${c.label} ${c.enabled ? 'diaktifkan' : 'dinonaktifkan'}` }
          : { ok: false, msg: r.msg };
        sinkronGatewayApps();
        log.warn({ id: c.id, enabled: c.enabled }, 'Ubah status klien API');
      }
      return redirect('/integrations');
    }

    if (p === '/integrations/edit' && req.method === 'POST') {
      const form = parseForm(await readBody(req));
      const id = String(form.id || '').trim();
      const daftar = ops.bacaKlien(CFG.clientsFile);
      const c = daftar.find((x) => x.id === id);
      if (!c) { flash = { ok: false, msg: 'Aplikasi tidak ditemukan' }; return redirect('/integrations'); }

      const v = ops.validasiKlien({
        id, label: form.label, numbers: form.numbers,
        webhook_url: String(form.webhook_url || '').trim(),
        route_check_url: String(form.route_check_url || '').trim(),
        payload_format: form.payload_format
      });
      const mediaBase = String(form.media_base_url || '').trim().replace(/\/+$/, '');
      if (!v.ok) { flash = { ok: false, msg: v.msg }; return redirect('/integrations'); }
      if (mediaBase && !/^https?:\/\//.test(mediaBase)) {
        flash = { ok: false, msg: 'Alamat dasar media harus diawali http:// atau https://' };
        return redirect('/integrations');
      }

      const hadWebhook = !!c.webhook_url;
      const oldLabel = c.label;
      c.label = String(form.label).trim();
      c.numbers = v.numbers;
      c.webhook_url = String(form.webhook_url || '').trim() || null;
      c.route_check_url = String(form.route_check_url || '').trim() || null;
      c.payload_format = v.payload_format;
      if (mediaBase) c.media_base_url = mediaBase; else delete c.media_base_url;

      const r = ops.simpanKlien(CFG.clientsFile, daftar);
      if (r.ok) {
        const daftarApp = !!c.webhook_url !== hadWebhook || c.label !== oldLabel;
        if (daftarApp) sinkronGatewayApps();
        flash = {
          ok: true,
          msg: `Aplikasi "${id}" diperbarui; wa-api langsung memakainya.` +
            (daftarApp ? ' Daftar aplikasi gateway ikut berubah — jalankan ulang wa-gateway agar menu pilihan mengikuti.' : '')
        };
      } else flash = { ok: false, msg: r.msg };
      log.warn({ id, ok: r.ok }, 'Ubah klien API dari panel');
      return redirect('/integrations');
    }

    if (p === '/integrations/remove' && req.method === 'POST') {
      const form = parseForm(await readBody(req));
      const id = String(form.id || '').trim();
      const sisa = ops.bacaKlien(CFG.clientsFile).filter((c) => c.id !== id);
      const r = ops.simpanKlien(CFG.clientsFile, sisa);
      flash = r.ok ? { ok: true, msg: `Aplikasi "${id}" dihapus` } : { ok: false, msg: r.msg };
      sinkronGatewayApps();
      log.warn({ id, ok: r.ok }, 'Hapus klien API');
      return redirect('/integrations');
    }

    if (p === '/settings') return redirect('/config'); // halaman lama digantikan Konfigurasi

    const envPaths = envPathOf;

    if (p === '/config' && req.method === 'GET') {
      const f = flash; flash = null;
      return html(pages.config({
        services: confmodel.build(envPaths, process.env),
        hardcoded: registry.HARDCODED, flash: f, gatewayLabel
      }));
    }

    if (p === '/config' && req.method === 'POST') {
      const form = parseForm(await readBody(req));
      const svc = registry.SERVICES.find((x) => x.id === form.service);
      const envPath = svc && envPaths[svc.id];
      if (!svc || !envPath) {
        flash = { ok: false, msg: 'Proses tidak dikenal atau berkas .env-nya belum diatur' };
        return redirect('/config');
      }
      const allowed = registry.editableFor(svc.id);
      const model = confmodel.build(envPaths, process.env).find((x) => x.id === svc.id);
      const efektif = Object.fromEntries(model.rows.map((r) => [r.def.key, r.effective]));
      const ubah = {};
      let galat = null;

      for (const key of Object.keys(allowed)) {
        if (!(key in form)) continue;
        const v = ops.validateValue(key, form[key], allowed);
        if (!v.ok) { galat = v.msg; break; }
        if (v.value !== String(efektif[key] ?? '')) ubah[key] = v.value;
      }

      // Pemeriksaan antar-nilai pada hasil akhirnya
      if (!galat) {
        const akhir = (k) => parseInt(ubah[k] ?? efektif[k] ?? '0', 10);
        if (svc.id === 'gateway') {
          if (akhir('SEND_DELAY_MIN_MS') > akhir('SEND_DELAY_MAX_MS')) galat = 'Jeda minimum tidak boleh lebih besar daripada jeda maksimum';
          else if (akhir('HOLD_NOTICE_MINUTES') > akhir('HOLD_MAX_MINUTES')) galat = 'Pemberitahuan tertahan tidak boleh lebih lama daripada batas maksimal tertahan';
        }
      }

      if (galat) {
        flash = { ok: false, msg: galat };
      } else if (!Object.keys(ubah).length) {
        flash = { ok: true, msg: 'Tidak ada perubahan' };
      } else {
        const r = ops.writeEnvValues(envPath, ubah, allowed);
        if (r.ok) r.msg += ` di ${svc.title} — jalankan ulang ${svc.proc} agar berlaku.`;
        log.warn({ service: svc.id, keys: Object.keys(ubah), ok: r.ok }, 'Ubah konfigurasi dari panel');
        flash = r;
      }
      return redirect(`/config#${svc.id}`);
    }

    if (p === '/control' && req.method === 'GET') {
      const procs = await ops.pm2ListCached(0);
      const f = flash; flash = null;
      return html(pages.control({
        procs, dailyLimit: ops.readEnvValue(CFG.gatewayEnv, 'WARMUP_DAILY_LIMIT') || registry.editableFor('gateway').WARMUP_DAILY_LIMIT.def,
        allowed: CFG.pm2Apps, flash: f, gatewayLabel
      }));
    }

    if (p === '/logs' && req.method === 'GET') {
      const procs = (await ops.pm2ListCached()) || [];
      const fsx = require('fs');
      const entries = [];
      for (const pr of procs) {
        for (const kind of ['err', 'out']) {
          const file = kind === 'err' ? pr.errLog : pr.outLog;
          let st = null;
          try { st = file ? fsx.statSync(file) : null; } catch { st = null; }
          entries.push({ name: pr.name, kind, file, size: st ? st.size : null, mtime: st ? st.mtimeMs : null });
        }
      }
      // error lebih dulu agar yang paling perlu dilihat ada di atas
      entries.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'err' ? -1 : 1));
      const n = [100, 200, 500, 1000].includes(parseInt(url.searchParams.get('n'), 10)) ? parseInt(url.searchParams.get('n'), 10) : 200;
      const wantName = String(url.searchParams.get('name') || '');
      const wantKind = url.searchParams.get('kind') === 'out' ? 'out' : 'err';
      // hanya log milik proses PM2 yang dikenal; nama bebas dari pengguna tidak pernah dipakai sebagai path
      const sel = entries.find((e) => e.name === wantName && e.kind === wantKind) || entries.find((e) => e.name === 'wa-gateway' && e.kind === 'err') || entries[0] || null;
      const result = sel ? ops.tailLog(sel.file, n) : null;
      return html(pages.logExplorer({ entries, sel, result, n, gatewayLabel }));
    }

    if (p === '/control/logs' && req.method === 'GET') {
      const name = String(url.searchParams.get('name') || '');
      const kind = url.searchParams.get('kind') === 'err' ? 'err' : 'out';
      const procs = (await ops.pm2ListCached()) || [];
      const proc = procs.find((x) => x.name === name); // hanya proses yang dikenal PM2
      if (!proc) return html('<p style="font-family:system-ui;padding:40px">Proses tidak dikenal. <a href="/control">Kembali</a>.</p>', 404);
      return html(pages.logs({
        name, kind, result: ops.tailLog(kind === 'err' ? proc.errLog : proc.outLog, 100), gatewayLabel
      }));
    }

    if (p === '/control/restart' && req.method === 'POST') {
      const form = parseForm(await readBody(req));
      const r = await ops.pm2Restart(String(form.name || ''), CFG.pm2Apps);
      log.warn({ name: form.name, ok: r.ok }, 'Jalankan ulang dari panel');
      flash = r;
      return redirect('/control');
    }

    // --- Data mentah untuk pemantauan luar (butuh login) ---
    if (p === '/api/status') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ current, stats: db.stats(), mqtt: client.connected }));
    }

    return html('<p style="font-family:system-ui;padding:40px">Halaman tidak ada. <a href="/">Kembali ke ringkasan</a>.</p>', 404);
  } catch (err) {
    log.error({ err: err.message, path: p }, 'Kesalahan saat memproses permintaan');
    return html('<p style="font-family:system-ui;padding:40px">Terjadi kesalahan saat memuat halaman. Cek log <code>wa-ui</code>.</p>', 500);
  }
});

server.listen(CFG.port, CFG.host, () => {
  log.info({ url: `http://${CFG.host}:${CFG.port}` }, 'Panel siap — hanya lewat Tailscale');
});

process.on('SIGINT', () => {
  log.info('Shutdown...');
  server.close();
  client.end(false, {}, () => process.exit(0));
});
