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
const akunfile = require('./accountsfile');
const regfile = require('./regfile');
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

// Multi-nomor: lokasi accounts.json dan folder sesi nomor tambahan mengikuti .env gateway
// (relatif terhadap folder gateway), kecuali ditimpa ACCOUNTS_FILE di .env panel.
{
  const gwDir = path.dirname(CFG.gatewayEnv);
  CFG.accountsFile = (process.env.ACCOUNTS_FILE || '').trim() ||
    path.resolve(gwDir, ops.readEnvValue(CFG.gatewayEnv, 'ACCOUNTS_FILE') || 'accounts.json');
  CFG.authAccountsDir = path.resolve(gwDir, ops.readEnvValue(CFG.gatewayEnv, 'AUTH_ACCOUNTS_DIR') || 'auth_akun');
  CFG.defaultAccountId = ops.readEnvValue(CFG.gatewayEnv, 'ACCOUNT_ID') || 'default';
  CFG.regDecisionsFile = (process.env.REG_DECISIONS_FILE || '').trim() ||
    path.resolve(gwDir, ops.readEnvValue(CFG.gatewayEnv, 'REG_DECISIONS_FILE') || 'registrations-keputusan.json');
}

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
  client.subscribe(['wa/gateway/status', 'wa/gateway/qr', 'wa/account/+/status', 'wa/account/+/qr'], { qos: 1 }, (err) => {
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
  } else {
    const m = topic.match(/^wa\/account\/([^/]+)\/(status|qr)$/);
    if (!m) return;
    if (m[2] === 'status') state.recordAccount(m[1], p.status, p.reason);
    else state.setAccountQr(m[1], p.qr || null);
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
 * wa-gateway memuat ulang REGISTERED_APPS / APP_LABELS_JSON / MENU_HIDDEN_APPS
 * sendiri tanpa restart. Agar banner tidak meminta restart hanya karena daftar
 * app berubah, panel mencatat isi .env gateway (tanpa kunci itu) saat pertama
 * melihat proses gateway yang sedang berjalan, lalu membandingkannya.
 */
const GW_RELOADABLE = new Set(['REGISTERED_APPS', 'APP_LABELS_JSON', 'MENU_HIDDEN_APPS']);
let gwBaseline = { startedAt: 0, sig: null };
function gwEnvSig() {
  try {
    return fs.readFileSync(CFG.gatewayEnv, 'utf8').split('\n')
      .filter((l) => !GW_RELOADABLE.has(l.split('=')[0].trim())).join('\n');
  } catch { return null; }
}
/** true = .env gateway berubah pada kunci yang butuh restart (atau tidak bisa dipastikan). */
function gatewayEnvChangedSince(startedAt) {
  const sig = gwEnvSig();
  if (Math.abs(gwBaseline.startedAt - startedAt) > 5000) {
    // Proses gateway baru terlihat: jadikan patokan hanya bila .env belum diubah sejak ia mulai.
    let mtime = 0;
    try { mtime = fs.statSync(CFG.gatewayEnv).mtimeMs; } catch { /* abaikan */ }
    if (mtime > startedAt + 2000) return true; // tidak bisa dipastikan: pakai aturan lama
    gwBaseline = { startedAt, sig };
    return false;
  }
  return sig !== gwBaseline.sig;
}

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
    if (svc.id === 'gateway' && !gatewayEnvChangedSince(startedAt)) continue;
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

    // ---- Multi-nomor ----
    const akunData = () => akunfile.baca(CFG.accountsFile);
    const numberList = () => akunData().accounts.map((a) => ({ id: a.id, label: a.label, phone: a.phone, status: a.status }));
    const accountOfFn = () => { const d = akunData(); return (app) => akunfile.akunApp(d, app); };
    const appLabelFn = () => {
      const reg = ops.readApps(CFG.gatewayEnv);
      const klien = CFG.clientsFile ? ops.bacaKlien(CFG.clientsFile) : [];
      return (name) => {
        const r = reg.find((a) => a.name === name);
        if (r) return r.label;
        const k = name.startsWith('api/') && klien.find((c) => c.id === name.slice(4));
        return k ? k.label : name;
      };
    };
    const simpanAkun = (data, okMsg) => {
      const r = akunfile.simpan(CFG.accountsFile, data);
      flash = r.ok ? { ok: true, msg: okMsg } : { ok: false, msg: `Gagal menyimpan ${CFG.accountsFile}: ${r.msg}` };
      return r.ok;
    };

    if (p === '/numbers' && req.method === 'GET') {
      const f = flash; flash = null;
      const d = akunData();
      return html(pages.numbersPage({
        def: { phone: CFG.botNumber !== '-' ? CFG.botNumber : '', live: current },
        accounts: d.accounts, live: (id) => state.getAccount(id), usage: db.accountStatsToday(),
        admin: d.admin, appLabel: appLabelFn(), authDir: CFG.authAccountsDir,
        defaultAccountId: CFG.defaultAccountId, flash: f, gatewayLabel
      }));
    }

    if (p === '/registrations' && req.method === 'GET') {
      const f = flash; flash = null;
      return html(pages.registrationsPage({
        regs: db.registrations(), flash: f, gatewayLabel,
        enabled: ops.readEnvValue(CFG.gatewayEnv, 'REGISTRATION_ENABLED') === '1'
      }));
    }

    // Keputusan atas pendaftaran: panel hanya mencatatnya; gateway yang menjalankan.
    if (p === '/registrations/decide' && req.method === 'POST') {
      const form = parseForm(await readBody(req));
      const code = String(form.code || '').trim().toUpperCase();
      const action = String(form.action || '');
      if (!/^[A-Z0-9]{3,8}$/.test(code) || !['edit', 'setuju', 'tolak', 'batal'].includes(action)) {
        flash = { ok: false, msg: 'Permintaan tidak valid' };
        return redirect('/registrations');
      }
      const edits = {};
      for (const k of ['phone', 'nama', 'id', 'webhook_url', 'route_check_url', 'numbers', 'admins']) {
        if (form[k] != null) edits[k] = String(form[k]).trim();
      }
      const r = regfile.tambah(CFG.regDecisionsFile, {
        code, action, edits, ...(action === 'tolak' && form.reason ? { reason: String(form.reason).trim().slice(0, 200) } : {})
      });
      flash = r.ok
        ? { ok: true, msg: `Keputusan "${action}" untuk ${code} dicatat. Gateway menjalankannya dalam beberapa detik — muat ulang halaman untuk melihat hasilnya.` }
        : { ok: false, msg: `Gagal mencatat keputusan: ${r.msg}` };
      log.warn({ code, action, ok: r.ok }, 'Keputusan pendaftaran dari panel');
      return redirect('/registrations');
    }

    if (p === '/numbers/admin' && req.method === 'POST') {
      const form = parseForm(await readBody(req));
      const phone = ops.normalisasiNomor(form.phone);
      const enabled = form.enabled === '1';
      if (enabled && !phone) { flash = { ok: false, msg: 'Isi nomor WA Anda untuk menerima pemberitahuan' }; return redirect('/numbers'); }
      const d = akunData();
      d.admin = { enabled, phone };
      simpanAkun(d, enabled ? `Pemberitahuan dikirim ke ${phone}` : 'Pemberitahuan ke nomor Anda dimatikan');
      log.warn({ enabled }, 'Ubah nomor pemberitahuan admin');
      return redirect('/numbers');
    }

    if (p === '/numbers/add' && req.method === 'POST') {
      const form = parseForm(await readBody(req));
      const id = String(form.id || '').trim().toLowerCase();
      const label = String(form.label || '').trim().slice(0, 60);
      const phone = ops.normalisasiNomor(form.phone);
      const d = akunData();
      const adm = akunfile.parseAdmins(form.admins);
      if (!akunfile.ID_RE.test(id)) flash = { ok: false, msg: 'ID nomor: huruf kecil, angka, - atau _ (2–32 karakter)' };
      else if (id === CFG.defaultAccountId) flash = { ok: false, msg: `"${id}" dipakai nomor default` };
      else if (d.accounts.some((a) => a.id === id)) flash = { ok: false, msg: `Nomor "${id}" sudah ada` };
      else if (!label || !phone) flash = { ok: false, msg: 'Nama tampilan dan nomor WA wajib diisi' };
      else if (d.accounts.some((a) => a.phone === phone) || phone === ops.normalisasiNomor(CFG.botNumber)) flash = { ok: false, msg: `Nomor ${phone} sudah terdaftar` };
      else if (!adm.ok) flash = { ok: false, msg: adm.msg };
      else {
        d.accounts.push({ id, label, phone, status: 'active', apps: [], admins: adm.admins, created_at: new Date().toISOString() });
        if (simpanAkun(d, `Nomor "${label}" ditambahkan. Kode QR muncul dalam beberapa detik.`)) {
          log.warn({ id }, 'Tambah nomor WA dari panel');
          return redirect(`/pairing?akun=${encodeURIComponent(id)}`);
        }
      }
      return redirect('/numbers');
    }

    if (p === '/numbers/edit' && req.method === 'POST') {
      const form = parseForm(await readBody(req));
      const d = akunData();
      const a = d.accounts.find((x) => x.id === String(form.id || ''));
      const phone = ops.normalisasiNomor(form.phone);
      const label = String(form.label || '').trim().slice(0, 60);
      const adm = akunfile.parseAdmins(form.admins, a ? a.admins : []);
      if (!a) flash = { ok: false, msg: 'Nomor tidak ditemukan' };
      else if (!label || !phone) flash = { ok: false, msg: 'Nama tampilan dan nomor WA wajib diisi' };
      else if (d.accounts.some((x) => x !== a && x.phone === phone)) flash = { ok: false, msg: `Nomor ${phone} sudah dipakai` };
      else if (!adm.ok) flash = { ok: false, msg: adm.msg };
      else {
        Object.assign(a, { label, phone, admins: adm.admins });
        simpanAkun(d, `Nomor "${label}" diperbarui`);
        log.warn({ id: a.id }, 'Ubah nomor WA dari panel');
      }
      return redirect('/numbers');
    }

    if (p === '/numbers/toggle' && req.method === 'POST') {
      const form = parseForm(await readBody(req));
      const d = akunData();
      const a = d.accounts.find((x) => x.id === String(form.id || ''));
      if (a) {
        a.status = a.status === 'disabled' ? 'active' : 'disabled';
        simpanAkun(d, `${a.label} ${a.status === 'disabled' ? 'dinonaktifkan' : 'diaktifkan'}`);
        log.warn({ id: a.id, status: a.status }, 'Ubah status nomor WA');
      }
      return redirect('/numbers');
    }

    if (p === '/numbers/remove' && req.method === 'POST') {
      const form = parseForm(await readBody(req));
      const d = akunData();
      const a = d.accounts.find((x) => x.id === String(form.id || ''));
      if (!a) flash = { ok: false, msg: 'Nomor tidak ditemukan' };
      else if (a.apps.length) flash = { ok: false, msg: 'Pindahkan dulu aplikasinya ke nomor lain' };
      else {
        d.accounts = d.accounts.filter((x) => x !== a);
        simpanAkun(d, `Nomor "${a.label}" dihapus dari gateway. Data sesinya masih tersimpan; hapus bila tidak dipakai lagi: rm -rf ${path.join(CFG.authAccountsDir, a.id)}`);
        log.warn({ id: a.id }, 'Hapus nomor WA dari panel');
      }
      return redirect('/numbers');
    }

    if (p === '/numbers/assign' && req.method === 'POST') {
      const form = parseForm(await readBody(req));
      const app = String(form.app || '').trim();
      const id = String(form.account || '').trim();
      const back = ['/apps', '/integrations', '/numbers'].includes(form.back) ? form.back : '/numbers';
      const d = akunData();
      if (!app) { flash = { ok: false, msg: 'Aplikasi tidak dikenal' }; return redirect(back); }
      if (!akunfile.setAkunApp(d, app, id || null)) { flash = { ok: false, msg: 'Nomor tidak ditemukan' }; return redirect(back); }
      const nama = id ? (d.accounts.find((x) => x.id === id) || {}).label : 'nomor default';
      simpanAkun(d, `${appLabelFn()(app)} kini memakai ${nama}. Berlaku dalam beberapa detik.`);
      log.warn({ app, account: id || CFG.defaultAccountId }, 'Ubah nomor aplikasi');
      return redirect(back);
    }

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
      const account = (url.searchParams.get('akun') || '').trim().slice(0, 32);
      const PAGE = 100;
      const page = Math.max(1, Math.min(1000, parseInt(url.searchParams.get('page') || '1', 10) || 1));
      const fetched = arr(db.messages(PAGE + 1, { filter: f, client, q: qtext, account, offset: (page - 1) * PAGE }));
      return html(pages.messages({
        rows: fetched.slice(0, PAGE), hasNext: fetched.length > PAGE, page,
        filter: f, client, q: qtext, account,
        accounts: [{ id: CFG.defaultAccountId, label: 'Nomor default' }, ...numberList()],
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
      const akun = (url.searchParams.get('akun') || '').trim();
      const numbers = numberList();
      if (akun && numbers.some((n) => n.id === akun)) {
        const st = state.getAccount(akun);
        let svgA = null;
        if (st.qr) {
          try { svgA = await QRCode.toString(st.qr, { type: 'svg', margin: 0, width: 260 }); }
          catch (err) { log.error({ err: err.message }, 'Gagal membuat gambar QR'); }
        }
        const dir = path.join(CFG.authAccountsDir, akun);
        return html(pages.pairing({
          current: st, qrSvg: svgA, qrAt: st.qrAt, numbers, akun, gatewayLabel,
          authCmd: `rm -rf ${dir}/*`,
          restartCmd: `rm -rf ${dir}/*\n# lalu di panel: Nomor WA -> Nonaktifkan, kemudian Aktifkan lagi`
        }));
      }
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
      return html(pages.pairing({ current, qrSvg: svg, qrAt, authCmd: `rm -rf ${authAbs}/*`, gatewayLabel, numbers }));
    }

    if (p === '/apps' && req.method === 'GET') {
      const f = flash; flash = null;
      const t = lastToken; lastToken = null; // tampil sekali saja
      return html(pages.apps({ apps: ops.readApps(CFG.gatewayEnv), flash: f, newToken: t, gatewayLabel, numbers: numberList(), accountOf: accountOfFn() }));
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
        if (r.ok) r.msg = `Aplikasi "${nama}" ditambahkan — gateway memuatnya otomatis dalam beberapa detik.`;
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
      if (r.ok) r.msg = `Aplikasi "${nama}" dihapus — gateway memuatnya otomatis dalam beberapa detik.`;
      if (r.ok) {
        const d = akunData();
        if (akunfile.akunApp(d, nama)) { akunfile.buangApp(d, nama); akunfile.simpan(CFG.accountsFile, d); }
      }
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
        apiBase: CFG.apiBase, botNumber: CFG.botNumber, gatewayLabel, numbers: numberList(), accountOf: accountOfFn()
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
            ? `Aplikasi "${id}" ditambahkan. Token di bawah — salin sekarang. Gateway memuatnya otomatis dalam beberapa detik.`
            : `Aplikasi "${id}" ditambahkan. Token di bawah — salin sekarang. Siap dipakai, tanpa perlu restart.`
        };
      } else {
        flash = { ok: false, msg: r.msg };
      }
      const akunPilih = String(form.account || '').trim();
      if (r.ok && akunPilih) {
        const d = akunData();
        if (akunfile.setAkunApp(d, `api/${id}`, akunPilih)) {
          const ra = akunfile.simpan(CFG.accountsFile, d);
          if (!ra.ok) flash = { ok: false, msg: `Aplikasi ditambahkan, tetapi pilihan nomor gagal disimpan: ${ra.msg}` };
        }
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
            (daftarApp ? ' Daftar aplikasi gateway ikut berubah dan dimuat otomatis.' : '')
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
      if (r.ok) {
        const d = akunData();
        if (akunfile.akunApp(d, `api/${id}`)) { akunfile.buangApp(d, `api/${id}`); akunfile.simpan(CFG.accountsFile, d); }
      }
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
