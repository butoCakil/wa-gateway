require('dotenv').config();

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

let appLabels = {};
try {
  appLabels = JSON.parse(process.env.APP_LABELS_JSON || '{}');
} catch {
  console.warn('[config] APP_LABELS_JSON bukan JSON valid — label menu memakai nama app apa adanya.');
}

module.exports = {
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
  sessionTtlMinutes: intEnv('SESSION_TTL_MINUTES', 30),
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
  /**
   * App yang TIDAK ditampilkan di menu pilihan, tapi tetap terdaftar sehingga
   * bisa mengirim pesan keluar. Dipakai untuk jalur notifikasi satu arah
   * (`api`), yang tidak masuk akal dipilih pengguna karena tidak bisa membalas.
   */
  isHiddenFromMenu(app) {
    return menuHiddenApps.includes(app);
  },

  appLabel(app) {
    return appLabels[app] || app;
  }
};
