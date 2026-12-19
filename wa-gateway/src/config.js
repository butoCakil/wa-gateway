// override: true -> nilai di .env menang atas env lama yang tersangkut di PM2
require('dotenv').config({ override: true });

function required(name) {
  const v = process.env[name];
  if (v === undefined || v.trim() === '') {
    console.error(`[config] Variabel .env wajib belum diisi: ${name}`);
    console.error('[config] Salin .env.example ke .env lalu isi kredensial MQTT broker Anda.');
    process.exit(1);
  }
  return v.trim();
}

function intEnv(name, def) {
  const v = parseInt(process.env[name] || '', 10);
  return Number.isFinite(v) ? v : def;
}

const apps = (process.env.REGISTERED_APPS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

if (apps.length === 0) {
  console.error('[config] REGISTERED_APPS kosong — minimal 1 aplikasi harus terdaftar.');
  process.exit(1);
}

const menuHiddenApps = (process.env.MENU_HIDDEN_APPS || '')
  .split(',').map((x) => x.trim()).filter(Boolean);

// Pola pesan yang MENGKLAIM sebuah app, apa pun sesi aktifnya (mis. kode registrasi).
// Contoh: ROUTE_PATTERNS_JSON={"api/superapp":"^\\s*TE-\\d{6}"}
let routePatterns = [];
try {
  const raw = JSON.parse(process.env.ROUTE_PATTERNS_JSON || '{}');
  routePatterns = Object.entries(raw).map(([app, src]) => ({ app, re: new RegExp(src, 'i') }));
} catch (err) {
  console.warn(`[config] ROUTE_PATTERNS_JSON tidak valid (${err.message}) — pola klaim dinonaktifkan.`);
}

const appLabels = {};
try {
  Object.assign(appLabels, JSON.parse(process.env.APP_LABELS_JSON || '{}'));
} catch {
  console.warn('[config] APP_LABELS_JSON bukan JSON valid — label menu memakai nama app apa adanya.');
}

/** Ganti isi array/objek tanpa mengganti referensinya (dipakai bersama modul lain). */
function replaceArray(arr, next) {
  arr.splice(0, arr.length, ...next);
}
function replaceObject(obj, next) {
  for (const k of Object.keys(obj)) delete obj[k];
  Object.assign(obj, next);
}

/**
 * Muat ulang daftar app dari .env TANPA restart (REGISTERED_APPS,
 * APP_LABELS_JSON, MENU_HIDDEN_APPS). Panel mengubah REGISTERED_APPS saat
 * klien wa-api ber-webhook ditambah; dulu itu menuntut restart wa-gateway,
 * yang kini akan memutus SEMUA nomor. Pengaturan lain tetap butuh restart.
 * @returns {boolean} true bila ada yang berubah
 */
function reloadApps(envFile) {
  let parsed;
  try {
    parsed = require('dotenv').parse(require('fs').readFileSync(envFile));
  } catch {
    return false;
  }
  const nextApps = String(parsed.REGISTERED_APPS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (nextApps.length === 0) return false; // jangan pernah mengosongkan daftar app
  const nextHidden = String(parsed.MENU_HIDDEN_APPS || '').split(',').map((x) => x.trim()).filter(Boolean);
  let nextLabels = appLabels;
  try {
    nextLabels = JSON.parse(parsed.APP_LABELS_JSON || '{}');
  } catch { /* label lama tetap dipakai */ }
  const before = JSON.stringify([apps, menuHiddenApps, appLabels]);
  replaceArray(apps, nextApps);
  replaceArray(menuHiddenApps, nextHidden);
  if (nextLabels !== appLabels) replaceObject(appLabels, nextLabels);
  return JSON.stringify([apps, menuHiddenApps, appLabels]) !== before;
}

module.exports = {
  reloadApps,
  mqtt: {
    url: required('MQTT_URL'),
    username: process.env.MQTT_USERNAME || undefined,
    password: process.env.MQTT_PASSWORD || undefined,
    clientId: process.env.MQTT_CLIENT_ID || 'wa-gateway'
  },
  apps,
  appLabels,
  rateLimitPerMinute: intEnv('RATE_LIMIT_PER_MINUTE', 5),
  warmupDailyLimit: intEnv('WARMUP_DAILY_LIMIT', 50),
  sendDelayMinMs: intEnv('SEND_DELAY_MIN_MS', 1000),
  sendDelayMaxMs: intEnv('SEND_DELAY_MAX_MS', 3000),
  // 0 = sesi menetap (tidak kedaluwarsa). Berpindah hanya lewat /app, pola klaim,
  // atau antrean pesan tertahan dari app lain setelah sesi dianggap tidak aktif.
  sessionTtlMinutes: intEnv('SESSION_TTL_MINUTES', 0),
  // Sesi dianggap tidak aktif bila tidak ada pesan user ke app aktif dan
  // tidak ada pesan dari app aktif ke user selama sekian menit.
  sessionIdleMinutes: intEnv('SESSION_IDLE_MINUTES', 10),
  // Pesan dari app non-aktif ditahan selama user masih aktif. Setelah sekian
  // menit tertahan, user diberi pilihan 1 (buka sekarang) / 2 (tunda).
  holdNoticeMinutes: intEnv('HOLD_NOTICE_MINUTES', 5),
  // Pengaman: tertahan lebih lama dari ini dikirim juga (berlabel app, tanpa pindah sesi).
  holdMaxMinutes: intEnv('HOLD_MAX_MINUTES', 1440),
  holdTickSeconds: intEnv('HOLD_TICK_SECONDS', 30),
  // Pesan user tanpa balasan app dalam sekian detik -> menu /app (0 = nonaktif).
  replyWaitSeconds: intEnv('REPLY_WAIT_SECONDS', 15),
  // Nomor baru: pembalas pertama dalam jendela ini menjadi sesi.
  broadcastClaimSeconds: intEnv('BROADCAST_CLAIM_SECONDS', 45),
  // Balasan app dalam jendela ini sejak pesan user diteruskan dianggap BALASAN
  // (bukan push) sehingga tidak ditahan.
  replyWindowMinutes: intEnv('REPLY_WINDOW_MINUTES', 10),
  routePatterns,
  accountId: process.env.ACCOUNT_ID || 'default',
  // Selisih jam zona waktu operator dari UTC, untuk menentukan pergantian "hari"
  // pada batas kirim harian (bawaan 7 = WIB). Samakan dengan wa-ui dan wa-watchdog.
  dayUtcOffsetHours: (() => {
    const n = intEnv('DAY_UTC_OFFSET_HOURS', 7);
    return n >= -12 && n <= 14 ? n : 7;
  })(),
  // TTL menu pilihan aplikasi — sengaja LEBIH PENDEK dari session TTL,
  // supaya user tidak terjebak lama di prompt yang mungkin tidak ia pahami.
  menuTtlMinutes: intEnv('MENU_TTL_MINUTES', 10),
  // Setelah N jawaban tidak valid, menu dibatalkan dan pesan diproses sebagai pesan baru.
  menuMaxInvalidAttempts: intEnv('MENU_MAX_INVALID_ATTEMPTS', 3),
  routeQueryTimeoutMs: intEnv('ROUTE_QUERY_TIMEOUT_MS', 2000),
  heartbeatMs: 5 * 60 * 1000,
  // Tandai pesan sebagai "dibaca" (centang biru) segera setelah diterima,
  // sebelum diproses. Meniru urutan manusia (baca dulu, baru balas) —
  // selaras dengan jeda kirim acak yang sudah ada. Bisa dimatikan lewat
  // MARK_AS_READ=0 tanpa ubah kode, kalau suatu saat perlu dinonaktifkan.
  markAsRead: (process.env.MARK_AS_READ || '1') === '1',
  // Tampilkan status "mengetik..." SELAMA jeda kirim yang sudah ada —
  // bukan jeda tambahan, hanya memindahkan jeda itu ke sebelum kirim
  // (semula setelah kirim, untuk spasi antar pesan) sekaligus menampilkannya.
  showTyping: (process.env.SHOW_TYPING || '1') === '1',
  dbPath: process.env.DB_PATH || 'data/gateway.db',
  authDir: process.env.AUTH_DIR || 'auth_session',
  // Multi-nomor: daftar akun tambahan dan folder sesi masing-masing
  // (<AUTH_ACCOUNTS_DIR>/<id akun>/). Akun bawaan tetap memakai AUTH_DIR.
  accountsFile: process.env.ACCOUNTS_FILE || 'accounts.json',
  authAccountsDir: process.env.AUTH_ACCOUNTS_DIR || 'auth_akun',
  // Pendaftaran nomor mitra lewat chat (DAFTAR NOMOR GATEWAY). Bawaan MATI:
  // aktifkan dengan REGISTRATION_ENABLED=1 setelah nomor admin diatur di panel.
  registration: {
    enabled: process.env.REGISTRATION_ENABLED === '1',
    // clients.json milik wa-api (path yang sama dengan CLIENTS_FILE di panel/wa-api)
    clientsFile: process.env.CLIENTS_FILE || '',
    // Keputusan (setujui/tolak/sunting) dari panel; ditulis panel, dibaca gateway.
    decisionsFile: process.env.REG_DECISIONS_FILE || 'registrations-keputusan.json',
    panelUrl: process.env.PANEL_URL || '',          // tautan panel di pesan ke admin (mis. http://100.x.y.z:8090)
    apiUrl: process.env.PUBLIC_API_URL || '',       // alamat wa-api untuk mitra (mis. https://waapi.simbiot.id)
    maxPending: intEnv('REG_MAX_PENDING', 10),
    interviewMinutes: intEnv('REG_INTERVIEW_MINUTES', 30),
    downNoticeMinutes: intEnv('REG_DOWN_NOTICE_MINUTES', 10),
    // Anti banjir: balasan wawancara per pengirim/hari dan total/jam (memakan kuota harian nomor default).
    maxRepliesPerSender: intEnv('REG_MAX_REPLIES_PER_SENDER', 60),
    maxRepliesPerHour: intEnv('REG_MAX_REPLIES_PER_HOUR', 300)
  },
  // Folder media bersama dengan wa-api (inbound/ dan outbound/ di dalamnya).
  mediaDir: process.env.MEDIA_DIR || '/home/ben/wa-media',
  // Media masuk lebih besar dari ini tidak diunduh; app tetap diberi tahu
  // (media.error = 'too_large') supaya bisa membalas pengguna.
  mediaMaxBytes: intEnv('MEDIA_MAX_MB', 10) * 1024 * 1024,
  /**
   * App yang TIDAK ditampilkan di menu pilihan, tapi tetap terdaftar sehingga
   * bisa mengirim pesan keluar. Dipakai untuk jalur notifikasi satu arah
   * (`api`), yang tidak masuk akal dipilih pengguna karena tidak bisa membalas.
   */
  isHiddenFromMenu(app) {
    return menuHiddenApps.includes(app);
  },

  /** App yang pola klaimnya cocok dengan teks (null bila tidak ada). */
  matchRoutePattern(text) {
    const t = String(text || '');
    const hit = routePatterns.find((p) => p.re.test(t));
    return hit ? hit.app : null;
  },

  appLabel(app) {
    return appLabels[app] || app;
  }
};
