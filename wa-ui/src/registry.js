/**
 * Daftar SEMUA pengaturan yang dibaca kode, per proses. Disusun dari kode
 * (config.js gateway, CFG di wa-api / wa-watchdog / wa-ui), bukan dari tebakan.
 * Bila menambah variabel .env baru di salah satu proses, tambahkan di sini
 * supaya muncul di halaman Konfigurasi.
 *
 * Bidang tiap kunci:
 *   key, label, def (bawaan di kode; null = tidak ada bawaan), help
 *   type   : int | bool | text | url | path | json | secret
 *   min/max: batas untuk int
 *   edit   : true bila boleh diubah dari panel (hanya int/bool bukan rahasia/lokasi)
 *   required: true bila proses gagal start tanpa nilai ini
 *   note   : alasan kunci tidak bisa diubah (ditampilkan pada baris baca-saja)
 *
 * Prinsip keamanan: rahasia (kata sandi, token) TIDAK pernah dikirim ke browser —
 * hanya status "terisi" dan panjangnya. Lokasi berkas, alamat bind, port, dan
 * kredensial tidak bisa diubah dari panel karena salah nilai bisa mematikan
 * layanan atau mengunci operator di luar panel.
 */

const GATEWAY = [
  // --- Perilaku kirim ---
  { key: 'WARMUP_DAILY_LIMIT', label: 'Batas kirim harian', type: 'int', def: '50', min: 0, max: 100000, edit: true,
    help: 'Total pesan terkirim per hari untuk semua aplikasi. 0 = tanpa batas. Pengaman terhadap bug (mis. loop pengiriman), bukan aturan anti-blokir. Jangan disetel 0.' },
  { key: 'RATE_LIMIT_PER_MINUTE', label: 'Batas pesan per nomor / menit', type: 'int', def: '5', min: 1, max: 60, edit: true,
    help: 'Maksimal pesan ke SATU nomor dalam 60 detik.' },
  { key: 'SEND_DELAY_MIN_MS', label: 'Jeda antar pesan, minimum (ms)', type: 'int', def: '1000', min: 0, max: 60000, edit: true,
    help: 'Jeda acak sebelum tiap pengiriman, meniru pola waktu manusia.' },
  { key: 'SEND_DELAY_MAX_MS', label: 'Jeda antar pesan, maksimum (ms)', type: 'int', def: '3000', min: 0, max: 60000, edit: true,
    help: 'Harus lebih besar atau sama dengan minimum.' },
  { key: 'MARK_AS_READ', label: 'Tandai pesan dibaca', type: 'bool', def: '1', edit: true,
    help: '1 = pesan masuk ditandai dibaca (centang biru) sebelum diproses. 0 = nonaktif.' },
  { key: 'SHOW_TYPING', label: 'Tampilkan "mengetik..."', type: 'bool', def: '1', edit: true,
    help: '1 = status mengetik tampil selama jeda kirim. 0 = nonaktif.' },
  { key: 'DAY_UTC_OFFSET_HOURS', label: 'Selisih zona waktu dari UTC (jam)', type: 'int', def: '7', min: -12, max: 14, edit: true,
    help: 'Menentukan kapan "hari" berganti untuk batas kirim harian (7 = WIB). Panel dan watchdog ikut membaca nilai ini.' },
  // --- Routing & sesi ---
  { key: 'SESSION_TTL_MINUTES', label: 'Masa aktif sesi aplikasi (menit)', type: 'int', def: '0', min: 0, max: 1440, edit: true,
    help: '0 = sesi menetap, tidak kedaluwarsa. Pengguna berpindah dengan /app.' },
  { key: 'SESSION_IDLE_MINUTES', label: 'Sesi dianggap tidak aktif setelah (menit)', type: 'int', def: '10', min: 1, max: 1440, edit: true,
    help: 'Tanpa pesan pengguna ke app aktif dan tanpa pesan app aktif ke pengguna selama sekian menit.' },
  { key: 'HOLD_NOTICE_MINUTES', label: 'Pemberitahuan pesan tertahan setelah (menit)', type: 'int', def: '5', min: 1, max: 1440, edit: true,
    help: 'Pesan dari app lain ditahan selama pengguna aktif; setelah ini pengguna diberi pilihan 1 (buka) / 2 (tunda).' },
  { key: 'HOLD_MAX_MINUTES', label: 'Batas maksimal pesan tertahan (menit)', type: 'int', def: '1440', min: 1, max: 10080, edit: true,
    help: 'Pengaman: tertahan lebih lama dari ini dikirim juga (berlabel app, tanpa pindah sesi).' },
  { key: 'HOLD_TICK_SECONDS', label: 'Interval cek pesan tertahan (detik)', type: 'int', def: '30', min: 5, max: 3600, edit: true,
    help: 'Seberapa sering antrean pesan tertahan diperiksa.' },
  { key: 'REPLY_WAIT_SECONDS', label: 'Tunggu balasan app sebelum menu /app (detik)', type: 'int', def: '15', min: 0, max: 600, edit: true,
    help: 'Pesan pengguna tanpa balasan app dalam waktu ini memicu menu pilihan. 0 = nonaktif.' },
  { key: 'BROADCAST_CLAIM_SECONDS', label: 'Jendela klaim nomor baru (detik)', type: 'int', def: '45', min: 5, max: 600, edit: true,
    help: 'Nomor baru: pembalas pertama dalam jendela ini menjadi sesi.' },
  { key: 'REPLY_WINDOW_MINUTES', label: 'Jendela balasan (menit)', type: 'int', def: '10', min: 1, max: 1440, edit: true,
    help: 'Balasan app dalam jendela ini sejak pesan pengguna diteruskan dianggap balasan, bukan push.' },
  { key: 'MENU_TTL_MINUTES', label: 'Masa berlaku menu pilihan (menit)', type: 'int', def: '10', min: 1, max: 120, edit: true,
    help: 'Batas waktu menjawab menu pilihan aplikasi sebelum dibatalkan.' },
  { key: 'MENU_MAX_INVALID_ATTEMPTS', label: 'Jawaban menu tidak valid maksimal', type: 'int', def: '3', min: 1, max: 20, edit: true,
    help: 'Setelah sekian jawaban salah, menu dibatalkan dan pesan diproses sebagai pesan baru.' },
  { key: 'ROUTE_QUERY_TIMEOUT_MS', label: 'Batas tunggu jawaban aplikasi (ms)', type: 'int', def: '2000', min: 500, max: 15000, edit: true,
    help: 'Berapa lama gateway menunggu aplikasi menjawab "nomor ini milik kami?".' },
  { key: 'MEDIA_MAX_MB', label: 'Batas ukuran media masuk (MB)', type: 'int', def: '10', min: 1, max: 100, edit: true,
    help: 'Media masuk lebih besar tidak diunduh. Samakan dengan wa-api.' },
  // --- Dikelola halaman lain / tidak boleh diubah dari panel ---
  { key: 'REGISTERED_APPS', label: 'Aplikasi terdaftar', type: 'text', def: null, required: true,
    note: 'Dikelola halaman Aplikasi dan Integrasi.' },
  { key: 'APP_LABELS_JSON', label: 'Label tampilan aplikasi', type: 'json', def: '{}',
    note: 'Dikelola halaman Aplikasi dan Integrasi.' },
  { key: 'MENU_HIDDEN_APPS', label: 'Aplikasi disembunyikan dari menu', type: 'text', def: '',
    note: 'Mengatur jalur notifikasi satu arah (mis. api). Ubah lewat SSH.' },
  { key: 'ROUTE_PATTERNS_JSON', label: 'Pola pesan yang mengklaim aplikasi', type: 'json', def: '{}',
    note: 'Regex; salah pola bisa membelokkan pesan. Ubah lewat SSH.' },
  { key: 'ACCOUNT_ID', label: 'ID akun WhatsApp', type: 'text', def: 'default',
    note: 'Disiapkan untuk multi-nomor; jangan diubah setelah ada data.' },
  { key: 'MQTT_URL', label: 'Alamat broker MQTT', type: 'url', def: null, required: true, note: 'Lokasi/koneksi: ubah lewat SSH.' },
  { key: 'MQTT_USERNAME', label: 'Pengguna MQTT', type: 'text', def: null, note: 'Kredensial: ubah lewat SSH.' },
  { key: 'MQTT_PASSWORD', label: 'Kata sandi MQTT', type: 'secret', def: null, note: 'Rahasia: ubah lewat SSH.' },
  { key: 'MQTT_CLIENT_ID', label: 'Client ID MQTT', type: 'text', def: 'wa-gateway', note: 'Ubah lewat SSH.' },
  { key: 'DB_PATH', label: 'Lokasi database', type: 'path', def: 'data/gateway.db',
    note: 'Salah nilai membuat gateway memulai database kosong. Ubah lewat SSH.' },
  { key: 'AUTH_DIR', label: 'Folder sesi WhatsApp', type: 'path', def: 'auth_session',
    note: 'Salah nilai membuat sesi WhatsApp hilang (perlu scan QR). Ubah lewat SSH.' },
  { key: 'MEDIA_DIR', label: 'Folder media', type: 'path', def: '/home/ben/wa-media',
    note: 'Harus sama dengan wa-api. Ubah lewat SSH.' },
  { key: 'LOG_LEVEL', label: 'Tingkat log', type: 'text', def: 'info', note: 'Ubah lewat SSH.' }
];

const WA_API = [
  { key: 'ACK_TIMEOUT_MS', label: 'Batas tunggu konfirmasi gateway (ms)', type: 'int', def: '20000', min: 1000, max: 120000, edit: true,
    help: 'Lewat batas ini, /send menjawab "queued" (bukan gagal).' },
  { key: 'WEBHOOK_TIMEOUT_MS', label: 'Batas tunggu webhook klien (ms)', type: 'int', def: '15000', min: 1000, max: 120000, edit: true,
    help: 'Berapa lama wa-api menunggu webhook klien menjawab.' },
  { key: 'ROUTE_CHECK_TIMEOUT_MS', label: 'Batas tunggu route check klien (ms)', type: 'int', def: '2500', min: 500, max: 15000, edit: true,
    help: 'Harus lebih kecil dari ROUTE_QUERY_TIMEOUT_MS gateway.' },
  { key: 'ROUTE_CACHE_TRUE_MIN', label: 'Cache route check "ya" (menit)', type: 'int', def: '360', min: 0, max: 10080, edit: true,
    help: 'Hasil "nomor ini milik klien" disimpan selama ini.' },
  { key: 'ROUTE_CACHE_FALSE_MIN', label: 'Cache route check "bukan" (menit)', type: 'int', def: '5', min: 0, max: 1440, edit: true,
    help: 'Dibuat pendek agar pengguna baru cepat dikenali.' },
  { key: 'MEDIA_MAX_MB', label: 'Batas ukuran media (MB)', type: 'int', def: '10', min: 1, max: 100, edit: true,
    help: 'Berlaku untuk kirim dan terima. Samakan dengan gateway.' },
  { key: 'MEDIA_RETENTION_DAYS', label: 'Lama simpan media (hari)', type: 'int', def: '7', min: 1, max: 365, edit: true,
    help: 'Berkas media lebih tua dihapus otomatis.' },
  { key: 'MEDIA_DOWNLOAD_TIMEOUT_MS', label: 'Batas unduh media_url (ms)', type: 'int', def: '30000', min: 1000, max: 300000, edit: true,
    help: 'Untuk POST /send-media dengan media_url.' },
  { key: 'MEDIA_PUBLIC_BASE_URL', label: 'Alamat dasar media_url di webhook', type: 'url', def: 'https://waapi.simbiot.id',
    note: 'Dipakai klien untuk mengunduh media. Ubah lewat SSH.' },
  { key: 'BOT_DEVICE_NUMBER', label: 'Nomor gateway (payload fonnte_like)', type: 'text', def: '',
    note: 'Ubah lewat SSH.' },
  { key: 'APP_NAME', label: 'Nama app di gateway', type: 'text', def: 'api',
    note: 'Jangan diubah setelah didaftarkan ke REGISTERED_APPS.' },
  { key: 'HTTP_BIND_HOST', label: 'Alamat bind HTTP', type: 'text', def: '127.0.0.1', note: 'Salah nilai mengunci akses. Ubah lewat SSH.' },
  { key: 'HTTP_PORT', label: 'Port HTTP', type: 'text', def: '8093', note: 'Ubah lewat SSH.' },
  { key: 'CLIENTS_FILE', label: 'Berkas daftar klien', type: 'path', def: null, required: true, note: 'Dipakai bersama panel. Ubah lewat SSH.' },
  { key: 'MEDIA_DIR', label: 'Folder media', type: 'path', def: '/home/ben/wa-media', note: 'Harus sama dengan gateway. Ubah lewat SSH.' },
  { key: 'MQTT_URL', label: 'Alamat broker MQTT', type: 'url', def: null, required: true, note: 'Ubah lewat SSH.' },
  { key: 'MQTT_USERNAME', label: 'Pengguna MQTT', type: 'text', def: null, required: true, note: 'Ubah lewat SSH.' },
  { key: 'MQTT_PASSWORD', label: 'Kata sandi MQTT', type: 'secret', def: null, required: true, note: 'Rahasia: ubah lewat SSH.' },
  { key: 'LOG_LEVEL', label: 'Tingkat log', type: 'text', def: 'info', note: 'Ubah lewat SSH.' }
];

const WATCHDOG = [
  { key: 'HEALTHCHECK_INTERVAL_SEC', label: 'Interval ping healthchecks.io (detik)', type: 'int', def: '240', min: 30, max: 3600, edit: true,
    help: 'Harus lebih rapat dari "Period" di healthchecks.io.' },
  { key: 'HEARTBEAT_TIMEOUT_SEC', label: 'Gateway dianggap hilang setelah (detik)', type: 'int', def: '700', min: 60, max: 7200, edit: true,
    help: 'Gateway mengirim heartbeat tiap 5 menit (300 detik).' },
  { key: 'ALERT_COOLDOWN_SEC', label: 'Jeda antar alert yang sama (detik)', type: 'int', def: '1800', min: 60, max: 86400, edit: true,
    help: 'Anti-spam notifikasi Telegram.' },
  { key: 'CHECK_PM2', label: 'Pantau proses PM2', type: 'bool', def: '1', edit: true,
    help: '1 = aktif, 0 = nonaktif.' },
  { key: 'RESTART_SPIKE_THRESHOLD', label: 'Ambang lonjakan restart', type: 'int', def: '3', min: 1, max: 100, edit: true,
    help: 'Jumlah restart dalam jendela waktu sebelum dianggap tidak wajar.' },
  { key: 'RESTART_SPIKE_WINDOW_MIN', label: 'Jendela lonjakan restart (menit)', type: 'int', def: '15', min: 1, max: 1440, edit: true,
    help: 'Jendela waktu untuk ambang di atas.' },
  { key: 'QUOTA_WARN_PERCENT', label: 'Peringatan kuota harian (%)', type: 'int', def: '70', min: 1, max: 100, edit: true,
    help: 'Telegram memberi peringatan saat pemakaian mencapai persen ini.' },
  { key: 'QUOTA_CHECK_MIN', label: 'Interval cek kuota (menit)', type: 'int', def: '10', min: 1, max: 1440, edit: true,
    help: 'Seberapa sering kuota harian diperiksa.' },
  { key: 'TELEGRAM_BOT_TOKEN', label: 'Token bot Telegram', type: 'secret', def: null, required: true, note: 'Rahasia: ubah lewat SSH.' },
  { key: 'TELEGRAM_CHAT_ID', label: 'Chat ID Telegram', type: 'secret', def: null, required: true, note: 'Ubah lewat SSH.' },
  { key: 'HEALTHCHECK_PING_URL', label: 'URL ping healthchecks.io', type: 'secret', def: '', note: 'Mengandung kode unik check: diperlakukan rahasia. Ubah lewat SSH.' },
  { key: 'PM2_APPS', label: 'Proses PM2 yang dipantau', type: 'text', def: 'wa-gateway,kitacatat-bridge',
    note: 'Harus selaras dengan proses yang benar-benar ada; salah nilai memicu alert palsu. Ubah lewat SSH.' },
  { key: 'GATEWAY_DB', label: 'Lokasi database gateway', type: 'path', def: '', note: 'Ubah lewat SSH.' },
  { key: 'GATEWAY_ENV', label: 'Lokasi .env gateway', type: 'path', def: '', note: 'Ubah lewat SSH.' },
  { key: 'MQTT_URL', label: 'Alamat broker MQTT', type: 'url', def: null, required: true, note: 'Ubah lewat SSH.' },
  { key: 'MQTT_USERNAME', label: 'Pengguna MQTT', type: 'text', def: null, required: true, note: 'Ubah lewat SSH.' },
  { key: 'MQTT_PASSWORD', label: 'Kata sandi MQTT', type: 'secret', def: null, required: true, note: 'Rahasia: ubah lewat SSH.' },
  { key: 'LOG_LEVEL', label: 'Tingkat log', type: 'text', def: 'info', note: 'Ubah lewat SSH.' }
];

// Panel sendiri membaca .env-nya lewat proses (dotenv) dan tidak mengubah dirinya.
const UI = [
  { key: 'UI_PASSWORD', label: 'Kata sandi panel', type: 'secret', def: null, required: true, note: 'Rahasia: ubah lewat SSH.' },
  { key: 'UI_SESSION_SECRET', label: 'Rahasia cookie sesi', type: 'secret', def: null, required: true, note: 'Rahasia: ubah lewat SSH.' },
  { key: 'UI_BIND_HOST', label: 'Alamat bind panel', type: 'text', def: '127.0.0.1', note: 'Harus IP Tailscale, bukan 0.0.0.0. Ubah lewat SSH.' },
  { key: 'UI_PORT', label: 'Port panel', type: 'text', def: '8091', note: 'Ubah lewat SSH.' },
  { key: 'MQTT_URL', label: 'Alamat broker MQTT', type: 'url', def: null, required: true, note: 'Ubah lewat SSH.' },
  { key: 'MQTT_USERNAME', label: 'Pengguna MQTT', type: 'text', def: null, required: true, note: 'Ubah lewat SSH.' },
  { key: 'MQTT_PASSWORD', label: 'Kata sandi MQTT', type: 'secret', def: null, required: true, note: 'Rahasia: ubah lewat SSH.' },
  { key: 'GATEWAY_DB', label: 'Lokasi database gateway', type: 'path', def: null, required: true, note: 'Ubah lewat SSH.' },
  { key: 'GATEWAY_ENV', label: 'Lokasi .env gateway', type: 'path', def: null, required: true, note: 'Ubah lewat SSH.' },
  { key: 'WA_API_ENV', label: 'Lokasi .env wa-api', type: 'path', def: '', note: 'Isi agar halaman ini menampilkan dan mengubah pengaturan wa-api.' },
  { key: 'WATCHDOG_ENV', label: 'Lokasi .env wa-watchdog', type: 'path', def: '', note: 'Isi agar halaman ini menampilkan dan mengubah pengaturan watchdog.' },
  { key: 'CLIENTS_FILE', label: 'Berkas daftar klien API', type: 'path', def: '', note: 'Ubah lewat SSH.' },
  { key: 'PM2_APPS', label: 'Proses yang boleh di-restart dari panel', type: 'text', def: 'wa-gateway', note: 'Ubah lewat SSH.' },
  { key: 'API_BASE_URL', label: 'Alamat wa-api untuk contoh di Integrasi', type: 'url', def: 'http://100.73.93.74:8093', note: 'Ubah lewat SSH.' },
  { key: 'BOT_NUMBER', label: 'Nomor gateway untuk petunjuk di Integrasi', type: 'text', def: '-', note: 'Ubah lewat SSH.' },
  { key: 'GATEWAY_LABEL', label: 'Keterangan tambahan di bawah nama panel', type: 'text', def: '', note: 'Kosongkan bila tidak perlu. Ubah lewat SSH.' },
  { key: 'DAY_UTC_OFFSET_HOURS', label: 'Zona waktu "hari ini" (menimpa .env gateway)', type: 'int', def: '', note: 'Kosong = ikut .env gateway. Ubah lewat SSH.' },
  { key: 'LOG_LEVEL', label: 'Tingkat log', type: 'text', def: 'info', note: 'Ubah lewat SSH.' }
];

const SERVICES = [
  { id: 'gateway', title: 'wa-gateway', proc: 'wa-gateway', envKey: 'GATEWAY_ENV', keys: GATEWAY,
    desc: 'Inti WhatsApp: routing, batas kirim, sesi, tahan pesan.' },
  { id: 'api', title: 'wa-api', proc: 'wa-api', envKey: 'WA_API_ENV', keys: WA_API,
    desc: 'HTTP untuk aplikasi: /send, /send-media, webhook, route check.' },
  { id: 'watchdog', title: 'wa-watchdog', proc: 'wa-watchdog', envKey: 'WATCHDOG_ENV', keys: WATCHDOG,
    desc: 'Pemantau dan notifikasi Telegram.' },
  { id: 'ui', title: 'wa-ui (panel ini)', proc: 'wa-ui', envKey: null, keys: UI,
    desc: 'Panel operator. Nilai dibaca dari lingkungan proses; tidak diubah dari panel.' }
];

/**
 * Nilai yang tertanam di kode (tidak bisa diubah tanpa mengubah kode).
 * Ditampilkan agar jelas mana yang masih hardcode.
 */
const HARDCODED = [
  ['wa-gateway', 'Heartbeat status ke MQTT', 'tiap 5 menit', 'src/config.js (heartbeatMs)'],
  ['wa-gateway', 'Percobaan ulang pesan kena rate limit', 'maks 5 kali', 'src/outbound/queue.js'],
  ['wa-gateway', 'Jendela rate limit per nomor', '60 detik', 'src/rateLimit/limiter.js'],
  ['wa-gateway', 'Pesan tertahan per menu', 'maks 5', 'src/routing/autoDetect.js'],
  ['wa-gateway', 'Perintah pindah aplikasi', '/app, /aplikasi, /ganti', 'src/routing/autoDetect.js'],
  ['wa-gateway', 'Percobaan ulang pesan tertahan', 'maks 5 kali', 'src/routing/holdQueue.js'],
  ['wa-gateway', 'Jeda sambung ulang WhatsApp', '5 detik naik sampai 60 detik', 'src/baileys/connection.js'],
  ['wa-gateway', 'Teks menu dan pemberitahuan ke pengguna', 'bahasa Indonesia tetap', 'src/routing/*.js'],
  ['wa-api', 'Pembersihan media', 'tiap 1 jam', 'src/index.js'],
  ['wa-api', 'Batas body JSON', '256 KB', 'src/index.js'],
  ['wa-api', 'Panjang pesan maksimal', '4000 karakter', 'src/index.js'],
  ['wa-watchdog', 'Cek proses PM2', 'tiap 5 menit', 'src/index.js'],
  ['wa-ui', 'Masa login', '7 hari', 'src/index.js'],
  ['wa-ui', 'Kunci setelah salah sandi', '60 detik setelah 5 kali', 'src/index.js'],
  ['wa-ui', 'Entri strip denyut', '48', 'src/state.js'],
  ['wa-ui', 'Baris pesan/kontak per halaman', '150', 'src/index.js'],
  ['wa-ui', 'Ambang "sesi aktif" di Ringkasan', '30 menit', 'src/db.js'],
  ['wa-ui', 'Perintah hapus sesi di halaman QR', '~/wa-gateway/auth_session', 'src/pages.js']
];

/** Definisi yang boleh diubah dari panel untuk satu proses: { KEY: def }. */
function editableFor(serviceId) {
  const svc = SERVICES.find((s) => s.id === serviceId);
  const out = {};
  if (svc) for (const k of svc.keys) if (k.edit) out[k.key] = k;
  return out;
}

module.exports = { SERVICES, HARDCODED, editableFor };
