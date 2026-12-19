// ============================================================
// wa-watchdog
// Proses INDEPENDEN yang memantau kesehatan WA Gateway + kitacatat-bridge.
//
// Kenapa proses terpisah: watchdog di dalam gateway akan mati bersama gateway,
// sehingga justru kegagalan terparah tidak terdeteksi.
//
// Empat lapis deteksi:
//  1. Status MQTT  -> logout / offline / qr-needed / conflict (cepat & spesifik)
//  2. Heartbeat    -> gateway diam > HEARTBEAT_TIMEOUT_SEC (crash tanpa LWT)
//  3. Proses PM2   -> gateway/bridge tidak "online" (mati walau MQTT hidup)
//  4. healthchecks.io (DI LUAR mesin ini) -> watchdog berhenti ping saat tidak
//     sehat atau saat X200MA mati; healthchecks.io yang mengabari.
//
// Jalur alert: Telegram — independen dari WhatsApp. Syarat mutlak, karena kalau
// WhatsApp yang bermasalah, alert lewat WhatsApp juga mati.
// ============================================================
require('dotenv').config({ override: true });
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const mqtt = require('mqtt');
const pino = require('pino');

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
const intEnv = (n, d) => {
  const v = parseInt(process.env[n] || '', 10);
  return Number.isFinite(v) ? v : d;
};

const CFG = {
  mqttUrl: required('MQTT_URL'),
  mqttUser: required('MQTT_USERNAME'),
  mqttPass: required('MQTT_PASSWORD'),
  tgToken: required('TELEGRAM_BOT_TOKEN'),
  tgChatId: required('TELEGRAM_CHAT_ID'),
  hcUrl: (process.env.HEALTHCHECK_PING_URL || '').trim(),
  hcIntervalSec: intEnv('HEALTHCHECK_INTERVAL_SEC', 240),
  heartbeatTimeoutSec: intEnv('HEARTBEAT_TIMEOUT_SEC', 700),
  alertCooldownSec: intEnv('ALERT_COOLDOWN_SEC', 1800),
  checkPm2: (process.env.CHECK_PM2 || '1') === '1',
  // Berapa banyak restart dalam satu jendela waktu sebelum dianggap tidak wajar.
  // Kejadian 12 Agu 2026: gateway restart puluhan kali karena max_memory_restart
  // usang di dump.pm2, dan baru ketahuan setelah 42 menit lewat lapis heartbeat.
  restartSpikeThreshold: intEnv('RESTART_SPIKE_THRESHOLD', 3),
  restartSpikeWindowMin: intEnv('RESTART_SPIKE_WINDOW_MIN', 15),
  // Pemantauan kuota kirim harian. Tanpa ini, saat batas tersentuh pesan ditolak
  // dan pengguna tidak menerima apa pun — kegagalan yang sepenuhnya senyap.
  gatewayDb: (process.env.GATEWAY_DB || '').trim(),
  gatewayEnv: (process.env.GATEWAY_ENV || '').trim(),
  quotaWarnPercent: intEnv('QUOTA_WARN_PERCENT', 70),
  quotaCheckMin: intEnv('QUOTA_CHECK_MIN', 10),
  pm2Apps: (process.env.PM2_APPS || 'wa-gateway,kitacatat-bridge')
    .split(',').map((s) => s.trim()).filter(Boolean)
};

const STATE_FILE = path.join(__dirname, '..', 'state.json');

// ---------- Telegram ----------
async function sendTelegram(text, attempts = 3) {
  // WiFi X200MA kadang drop; kegagalan jaringan sesaat jangan sampai
  // membuat notifikasi hilang. Retry dengan jeda bertambah.
  for (let i = 1; i <= attempts; i++) {
    try {
      const res = await fetch(`https://api.telegram.org/bot${CFG.tgToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: CFG.tgChatId,
          text,
          parse_mode: 'HTML',
          disable_web_page_preview: true
        }),
        signal: AbortSignal.timeout(15000)
      });
      const json = await res.json().catch(() => null);
      if (json && json.ok) return true;
      // Ditolak Telegram (token/chat salah) — retry tidak akan menolong
      log.error({ resp: json }, 'Telegram menolak pesan');
      return false;
    } catch (err) {
      log.warn({ err: err.message, attempt: i, of: attempts }, 'Kirim Telegram gagal (jaringan)');
      if (i < attempts) await new Promise((r) => setTimeout(r, i * 5000));
    }
  }
  log.error('Kirim Telegram gagal setelah semua percobaan');
  return false;
}

// ---------- Anti-spam alert (state persist ke disk) ----------
let alertState = {};
try {
  alertState = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
} catch { alertState = {}; }

function persistState() {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(alertState));
  } catch (err) {
    log.warn({ err: err.message }, 'Gagal menyimpan state.json');
  }
}

async function alert(key, title, body, opts = {}) {
  const now = Date.now();
  const last = alertState[key] || 0;
  if (!opts.force && now - last < CFG.alertCooldownSec * 1000) {
    log.debug({ key }, 'Alert ditahan (cooldown)');
    return;
  }
  const msg = `\u{1F6A8} <b>${title}</b>\n\n${body}\n\n<i>X200MA \u00B7 ${new Date().toLocaleString('id-ID')}</i>`;
  const ok = await sendTelegram(msg);
  if (ok) {
    alertState[key] = now;
    persistState();
    log.warn({ key, title }, 'ALERT terkirim');
  }
}

async function recovered(key, title, body) {
  if (!alertState[key]) return; // tidak pernah alert -> tidak perlu kabar pulih
  const ok = await sendTelegram(
    `\u2705 <b>${title}</b>\n\n${body}\n\n<i>X200MA \u00B7 ${new Date().toLocaleString('id-ID')}</i>`
  );
  if (!ok) {
    // JANGAN hapus state kalau gagal — biar dicoba lagi pada siklus berikutnya,
    // supaya notifikasi pulih tidak hilang diam-diam.
    log.warn({ key }, 'Notifikasi pulih gagal terkirim — state dipertahankan untuk dicoba ulang');
    return;
  }
  delete alertState[key];
  persistState();
  log.info({ key }, 'Notifikasi pulih terkirim');
}

// ---------- Lapis 1 & 2: status + heartbeat via MQTT ----------
let lastStatusAt = 0;
let lastStatus = null;
let mqttEverConnected = false;

const client = mqtt.connect(CFG.mqttUrl, {
  clientId: `wa-watchdog-${process.pid}-${Math.random().toString(16).slice(2, 8)}`,
  username: CFG.mqttUser,
  password: CFG.mqttPass,
  reconnectPeriod: 10000
});

client.on('connect', () => {
  mqttEverConnected = true;
  log.info('MQTT terhubung');
  client.subscribe('wa/gateway/status', { qos: 1 }, (err) => {
    if (err) log.error({ err: err.message }, 'Gagal subscribe status');
  });
  // Nomor tambahan (multi-nomor). Butuh ACL: topic read wa/account/+/status
  client.subscribe('wa/account/+/status', { qos: 1 }, (err) => {
    if (err) log.error({ err: err.message }, 'Gagal subscribe status nomor tambahan');
  });
});

client.on('error', (err) => log.error({ err: err.message }, 'MQTT error'));

client.on('offline', () => {
  log.warn('MQTT offline');
  if (mqttEverConnected) {
    alert(
      'mqtt_down',
      'MQTT broker tidak terjangkau',
      'Watchdog kehilangan koneksi ke Mosquitto di X200MA.\n' +
      'Dampak: WA Gateway &amp; kitaCatat tidak bisa berkomunikasi.\n\n' +
      'Cek: <code>systemctl status mosquitto</code>'
    );
  }
});

client.on('message', (topic, buf) => {
  let p;
  try { p = JSON.parse(buf.toString('utf8')); } catch { return; }

  if (topic.startsWith('wa/account/')) {
    statusNomorTambahan(topic.split('/')[2], p);
    return;
  }

  lastStatusAt = Date.now();
  recovered('heartbeat_lost', 'Gateway kembali terpantau', 'Status gateway kembali diterima.');
  recovered('mqtt_down', 'MQTT broker kembali normal', 'Koneksi ke Mosquitto pulih.');

  const status = p.status;
  const reason = p.reason || '';

  if (status === lastStatus && p.heartbeat) return; // heartbeat rutin, tidak berubah

  if (status === 'online') {
    recovered('gateway_offline', 'WA Gateway kembali online', 'Gateway terhubung ke WhatsApp.');
    recovered('gateway_logout', 'WA Gateway kembali online', 'Session WhatsApp aktif kembali.');
    recovered('gateway_qr', 'WA Gateway kembali online', 'Pairing selesai.');
    recovered('gateway_conflict', 'WA Gateway kembali online', 'Konflik koneksi teratasi.');
  } else if (status === 'qr-needed') {
    alert(
      'gateway_qr',
      'WA Gateway minta scan QR',
      'Gateway menunggu pairing WhatsApp.\n' +
      '<b>kitaCatat tidak bisa kirim/terima pesan sampai ini selesai.</b>\n\n' +
      'Di X200MA:\n<code>pm2 stop wa-gateway</code>\n<code>cd ~/wa-gateway &amp;&amp; npm start</code>\n' +
      'scan QR, Ctrl+C, lalu <code>pm2 start wa-gateway</code>'
    );
  } else if (status === 'offline') {
    if (reason === 'logged-out') {
      alert(
        'gateway_logout',
        'Session WhatsApp LOGOUT',
        'Session gateway dicabut/kadaluarsa. <b>Butuh scan QR baru.</b>\n' +
        '<b>kitaCatat MATI sampai diperbaiki.</b>\n\n' +
        '1. <code>pm2 stop wa-gateway</code>\n' +
        '2. <code>rm -rf ~/wa-gateway/auth_session/*</code>\n' +
        '3. <code>cd ~/wa-gateway &amp;&amp; npm start</code> lalu scan QR\n' +
        '4. Ctrl+C, lalu <code>pm2 start wa-gateway</code>'
      );
    } else if (reason === 'connection-replaced') {
      alert(
        'gateway_conflict',
        'Koneksi WhatsApp diambil alih',
        'Ada proses/perangkat lain memakai session yang sama (conflict).\n' +
        'Reconnect dihentikan agar tidak saling tendang.\n\n' +
        'Cek: <code>pm2 status</code> dan <code>ps aux | grep node</code>\n' +
        'Pastikan tidak ada 2 instance gateway, dan nomor tidak dipakai di WhatsApp Web.'
      );
    } else if (reason === 'shutdown' || reason === 'lwt') {
      log.info({ reason }, 'Offline terkendali/LWT — menunggu apakah pulih sendiri');
      // Tidak alert langsung: restart normal juga memicu ini.
      // Kalau benar-benar mati, lapis heartbeat & PM2 yang akan menangkap.
    } else {
      alert(
        'gateway_offline',
        'WA Gateway offline',
        `Gateway terputus dari WhatsApp (alasan: <code>${reason || 'tidak diketahui'}</code>).\n` +
        'Gateway mencoba reconnect otomatis.\n\n' +
        'Kalau berulang: cek koneksi jaringan X200MA.'
      );
    }
  }

  lastStatus = status;
  log.debug({ status, reason }, 'Status diterima');
});

// ---------- Nomor tambahan (wa/account/<id>/status) ----------
// Nomor default sudah dipantau lewat wa/gateway/status di atas, jadi dilewati
// agar tidak ada alert ganda. Nomor tambahan yang logout TIDAK pulih sendiri:
// pesan app yang memakainya gagal (account_offline) sampai QR dipindai ulang.
const defaultAccountId = () =>
  (CFG.gatewayEnv && readEnvValue(CFG.gatewayEnv, 'ACCOUNT_ID')) || 'default';
const lastAccountStatus = new Map();

function statusNomorTambahan(id, p) {
  if (!id || id === defaultAccountId()) return;
  const status = p.status;
  const reason = p.reason || '';
  if (p.heartbeat && lastAccountStatus.get(id) === status) return;
  lastAccountStatus.set(id, status);
  const k = (s) => `akun_${id}_${s}`;
  const nama = `Nomor <b>${id}</b>`;

  if (status === 'online') {
    recovered(k('logout'), `Nomor ${id} kembali online`, `${nama} tersambung lagi ke WhatsApp.`);
    recovered(k('offline'), `Nomor ${id} kembali online`, `${nama} tersambung lagi ke WhatsApp.`);
    recovered(k('conflict'), `Nomor ${id} kembali online`, 'Konflik koneksi teratasi.');
  } else if (status === 'stopped') {
    // Dinonaktifkan sendiri dari panel: bukan gangguan, hapus jejak alert tanpa kabar.
    for (const s of ['logout', 'offline', 'conflict']) delete alertState[k(s)];
    persistState();
  } else if (status === 'offline' && reason === 'logged-out') {
    alert(
      k('logout'),
      `Nomor ${id} LOGOUT`,
      `${nama} keluar dari WhatsApp. <b>Pesan aplikasi yang memakai nomor ini GAGAL</b> ` +
      '(<code>account_offline</code>), tidak dialihkan ke nomor default.\n\n' +
      'Buka panel \u2192 Nomor WA \u2192 QR, lalu pindai dari HP pemilik nomor.'
    );
  } else if (status === 'offline' && reason === 'connection-replaced') {
    alert(
      k('conflict'),
      `Nomor ${id}: koneksi diambil alih`,
      `${nama} dipakai proses/perangkat lain (conflict). Pastikan tidak ada gateway ganda.`
    );
  } else if (status === 'offline' && reason !== 'shutdown' && reason !== 'lwt') {
    alert(
      k('offline'),
      `Nomor ${id} offline`,
      `${nama} terputus dari WhatsApp (alasan: <code>${reason || 'tidak diketahui'}</code>). ` +
      'Gateway mencoba menyambung ulang otomatis.'
    );
  }
  log.debug({ account: id, status, reason }, 'Status nomor tambahan diterima');
}

// ---------- Lapis 2: heartbeat hilang ----------
setInterval(() => {
  if (!lastStatusAt) return; // belum pernah menerima apa pun -> jangan alert prematur
  const diamSec = Math.floor((Date.now() - lastStatusAt) / 1000);
  if (diamSec > CFG.heartbeatTimeoutSec) {
    alert(
      'heartbeat_lost',
      'WA Gateway tidak mengirim heartbeat',
      `Tidak ada kabar dari gateway selama <b>${Math.floor(diamSec / 60)} menit</b>.\n` +
      'Kemungkinan proses crash tanpa sempat melapor.\n\n' +
      'Cek: <code>pm2 status</code> lalu <code>pm2 logs wa-gateway --lines 30</code>'
    );
  }
}, 60 * 1000);

// ---------- Lapis 3: cek proses PM2 ----------
function pm2List() {
  return new Promise((resolve) => {
    execFile('pm2', ['jlist'], { timeout: 15000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve(null);
      try { resolve(JSON.parse(stdout)); } catch { resolve(null); }
    });
  });
}

/**
 * Deteksi lonjakan restart.
 *
 * PM2 tidak mencatat ALASAN restart, dan proses yang di-restart PM2 terlihat
 * seperti berhenti normal ("Shutdown...") tanpa error di log. Satu-satunya
 * petunjuk yang tersisa adalah counter restart yang naik cepat.
 *
 * Riwayat disimpan in-memory: kalau watchdog sendiri restart, deteksi mulai
 * dari nol lagi — dapat diterima, karena pola loop akan terulang.
 */
const restartHistory = new Map(); // appName -> [{count, at}]

function cekLonjakanRestart(appName, restarts) {
  const now = Date.now();
  const windowMs = CFG.restartSpikeWindowMin * 60000;
  let hist = restartHistory.get(appName) || [];

  // Counter mundur berarti proses baru dibuat ulang (`pm2 delete` + `start`).
  // Riwayat lama tidak lagi sebanding — buang, jangan sampai memicu alarm palsu.
  if (hist.length && restarts < hist[hist.length - 1].count) hist = [];

  hist.push({ count: restarts, at: now });
  hist = hist.filter((h) => now - h.at <= windowMs);
  restartHistory.set(appName, hist);

  if (hist.length < 2) return null; // butuh minimal dua sampel untuk membandingkan
  const delta = restarts - hist[0].count;
  if (delta < CFG.restartSpikeThreshold) return null;
  return { delta, menit: Math.max(1, Math.round((now - hist[0].at) / 60000)) };
}

async function checkPm2() {
  const list = await pm2List();
  if (!list) {
    log.warn('Tidak bisa membaca pm2 jlist — cek PM2 dilewati');
    return;
  }
  for (const appName of CFG.pm2Apps) {
    const proc = list.find((p) => p.name === appName);
    const key = `pm2_${appName}`;
    if (!proc) {
      await alert(
        key,
        `Proses ${appName} tidak ditemukan`,
        `PM2 tidak memuat proses <code>${appName}</code>.\n\nCek: <code>pm2 status</code>`
      );
      continue;
    }
    const status = proc.pm2_env && proc.pm2_env.status;
    const restarts = (proc.pm2_env && proc.pm2_env.restart_time) || 0;
    if (status !== 'online') {
      await alert(
        key,
        `Proses ${appName} tidak online`,
        `Status PM2: <code>${status}</code> (restart: ${restarts}).\n\n` +
        `Cek: <code>pm2 logs ${appName} --lines 30</code>`
      );
    } else {
      await recovered(key, `Proses ${appName} normal`, 'Status PM2 kembali <code>online</code>.');
    }

    // Status "online" saja tidak cukup: proses yang restart tiap 30 detik hampir
    // selalu tertangkap dalam keadaan online saat disampel.
    const spike = cekLonjakanRestart(appName, restarts);
    if (spike) {
      await alert(
        `spike_${appName}`,
        `${appName} restart berulang`,
        `Tercatat <b>${spike.delta} kali restart</b> dalam ${spike.menit} menit ` +
        `(total: ${restarts}). Ini tidak wajar.\n\n` +
        `Penyebab yang pernah terjadi: <code>max_memory_restart</code> di ` +
        `<code>dump.pm2</code> lebih rendah daripada di <code>ecosystem.config.js</code>, ` +
        `sehingga PM2 memutus proses tanpa pesan error.\n\n` +
        `Periksa:\n<code>pm2 describe ${appName} | grep -i "max memory"</code>\n` +
        `Bandingkan dengan nilai di <code>ecosystem.config.js</code>.\n\n` +
        `Perbaikan: <code>pm2 delete ${appName} && pm2 start ecosystem.config.js && pm2 save</code>\n` +
        `(<code>pm2 restart</code> TIDAK membaca ulang berkas config.)`
      );
    }
  }
}

if (CFG.checkPm2) {
  setInterval(() => { checkPm2().catch(() => {}); }, 5 * 60 * 1000);
  setTimeout(() => { checkPm2().catch(() => {}); }, 20 * 1000);
}

// ---------- Kuota kirim harian ----------
/**
 * Membaca database gateway secara BACA-SAJA lewat CLI `sqlite3`, bukan modul
 * better-sqlite3. Alasannya: menghindari compile native dan satu instance
 * memori lagi di RAM 1,8 GB yang sudah menjalankan lima proses Node.
 * Flag -readonly memastikan watchdog tidak mungkin mengubah data gateway.
 */
function sqliteQuery(dbPath, sql) {
  return new Promise((resolve) => {
    execFile('sqlite3', ['-readonly', dbPath, sql], { timeout: 10000 }, (err, stdout) => {
      if (err) return resolve(null);
      resolve(String(stdout).trim());
    });
  });
}

function readEnvValue(envPath, key) {
  try {
    const line = fs
      .readFileSync(envPath, 'utf8')
      .split('\n')
      .find((l) => l.trim().startsWith(`${key}=`));
    return line ? line.split('=').slice(1).join('=').trim() : null;
  } catch {
    return null;
  }
}

async function cekKuotaHarian() {
  if (!CFG.gatewayDb || !CFG.gatewayEnv) return;

  const limit = parseInt(readEnvValue(CFG.gatewayEnv, 'WARMUP_DAILY_LIMIT') || '', 10);
  if (!Number.isFinite(limit) || limit <= 0) return; // 0 = tanpa batas

  // Awal hari menurut DAY_UTC_OFFSET_HOURS di .env gateway (bawaan 7 = WIB),
  // sama dengan yang dipakai gateway saat menegakkan batas harian.
  let off = parseInt(readEnvValue(CFG.gatewayEnv, 'DAY_UTC_OFFSET_HOURS') || '', 10);
  if (!Number.isFinite(off) || off < -12 || off > 14) off = 7;
  const out = await sqliteQuery(
    CFG.gatewayDb,
    "SELECT COUNT(*) FROM message_log WHERE direction='outbound' AND status='sent' " +
      `AND created_at >= datetime('now','${off} hours','start of day','${-off} hours');`
  );
  const terkirim = parseInt(out, 10);
  if (!Number.isFinite(terkirim)) return;

  const persen = Math.round((terkirim / limit) * 100);
  const hari = new Date().toISOString().slice(0, 10);
  const kunciHabis = `kuota_habis_${hari}`;
  const kunciWarn = `kuota_warn_${hari}`;

  // Kunci bertanggal supaya alert muncul sekali per hari, bukan tiap cooldown.
  // Kunci dari hari lain dibuang agar state.json tidak menumpuk.
  let berubah = false;
  for (const k of Object.keys(alertState)) {
    if (/^kuota_(warn|habis)_/.test(k) && !k.endsWith(hari)) {
      delete alertState[k];
      berubah = true;
    }
  }
  if (berubah) persistState();

  if (terkirim >= limit) {
    if (!alertState[kunciHabis]) {
      await alert(
        kunciHabis,
        'Kuota kirim harian HABIS',
        `Terkirim <b>${terkirim}</b> dari batas <b>${limit}</b> pesan hari ini.\n\n` +
          '<b>Pesan keluar sekarang DITOLAK</b> — pengguna tidak menerima balasan apa pun ' +
          'sampai batas dinaikkan atau hari berganti.\n\n' +
          'Naikkan lewat panel (Kontrol → Batas kirim harian), lalu jalankan ulang gateway.\n\n' +
          'Kalau angka ini tidak wajar, kemungkinan ada loop pengiriman — periksa ' +
          '<code>pm2 logs</code> sebelum menaikkan batas.'
      );
    }
  } else if (persen >= CFG.quotaWarnPercent) {
    if (!alertState[kunciWarn] && !alertState[kunciHabis]) {
      await alert(
        kunciWarn,
        'Kuota kirim harian mendekati batas',
        `Terkirim <b>${terkirim}</b> dari <b>${limit}</b> pesan (<b>${persen}%</b>).\n\n` +
          'Kalau batas tersentuh, pesan keluar akan ditolak tanpa pemberitahuan ke pengguna.\n\n' +
          'Naikkan lewat panel (Kontrol → Batas kirim harian) bila pemakaian ini wajar.'
      );
    }
  }
  log.debug({ terkirim, limit, persen }, 'Kuota harian diperiksa');
}

setInterval(() => {
  cekKuotaHarian().catch((err) => log.warn({ err: err.message }, 'Cek kuota gagal'));
}, CFG.quotaCheckMin * 60 * 1000);
setTimeout(() => {
  cekKuotaHarian().catch(() => {});
}, 40 * 1000);

// ---------- Lapis 4: heartbeat ke healthchecks.io ----------
// Ping HANYA saat kondisi sehat. Kalau tidak sehat, ping sengaja dilewati ->
// healthchecks.io ikut memberi alert sebagai cadangan (berguna kalau Telegram
// dari sisi watchdog gagal terkirim).
async function pingHealthcheck() {
  if (!CFG.hcUrl) return;
  const sehat =
    client.connected &&
    lastStatus === 'online' &&
    lastStatusAt > 0 &&
    Date.now() - lastStatusAt < CFG.heartbeatTimeoutSec * 1000;

  if (!sehat) {
    log.warn({ lastStatus, mqtt: client.connected }, 'Tidak sehat — ping healthchecks dilewati');
    return;
  }
  try {
    await fetch(CFG.hcUrl, { method: 'GET' });
    log.debug('Ping healthchecks.io terkirim');
  } catch (err) {
    log.warn({ err: err.message }, 'Gagal ping healthchecks.io');
  }
}

if (CFG.hcUrl) {
  setInterval(() => { pingHealthcheck().catch(() => {}); }, CFG.hcIntervalSec * 1000);
  setTimeout(() => { pingHealthcheck().catch(() => {}); }, 30 * 1000);
  log.info({ intervalSec: CFG.hcIntervalSec }, 'Heartbeat healthchecks.io aktif');
} else {
  log.warn('HEALTHCHECK_PING_URL kosong — deteksi "X200MA mati total" TIDAK aktif');
}

// ---------- Mode uji ----------
if (process.argv.includes('--test')) {
  (async () => {
    log.info('Mode uji: mengirim pesan percobaan ke Telegram...');
    const ok = await sendTelegram(
      '\u{1F527} <b>Uji Watchdog</b>\n\nKalau Anda menerima pesan ini, jalur alert Telegram berfungsi.\n\n' +
      `<i>X200MA \u00B7 ${new Date().toLocaleString('id-ID')}</i>`
    );
    if (ok && CFG.hcUrl) {
      try { await fetch(CFG.hcUrl); log.info('Ping healthchecks.io percobaan terkirim'); }
      catch (e) { log.error({ err: e.message }, 'Ping healthchecks gagal'); }
    }
    log.info(ok ? 'BERHASIL — cek Telegram Anda' : 'GAGAL — cek token/chat ID');
    setTimeout(() => process.exit(ok ? 0 : 1), 500);
  })();
} else {
  log.info(
    {
      heartbeatTimeoutSec: CFG.heartbeatTimeoutSec,
      alertCooldownSec: CFG.alertCooldownSec,
      pm2Apps: CFG.checkPm2 ? CFG.pm2Apps.join(',') : 'nonaktif'
    },
    'Watchdog berjalan'
  );
}

process.on('SIGINT', () => {
  log.info('Shutdown...');
  client.end(false, {}, () => process.exit(0));
});
