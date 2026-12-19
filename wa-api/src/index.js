// ============================================================
// wa-api — pintu masuk HTTP tetap untuk semua aplikasi internal.
//
// Tujuan: menambah aplikasi baru cukup dengan membuat token di panel, lalu
// aplikasi memanggil satu URL yang sama. Tidak perlu bridge baru, port baru,
// entri ACL baru, atau menjalankan ulang gateway.
//
// Caranya: SELURUH klien berbagi satu identitas di gateway (APP_NAME=api).
// Gateway cukup mengenal satu app; wa-api yang memilah klien mana pemilik
// sebuah nomor, dan ke webhook mana pesan masuk diteruskan.
//
//   Aplikasi mana pun  --HTTP /send-->  wa-api  --MQTT wa/outbound/api-->  gateway
//   Aplikasi mana pun  <--webhook-----  wa-api  <--MQTT wa/inbound/api---  gateway
//
// Batasan yang diwarisi dari gateway (tidak bisa dilewati dari sini):
//   - Penerima HARUS pernah mengirim pesan ke nomor gateway minimal sekali.
//     Kalau belum, pengiriman ditolak dengan alasan `no_inbound_history`.
//   - Batas per nomor per menit, jeda acak antar pesan, dan batas harian.
// ============================================================
require('dotenv').config({ override: true });
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mqtt = require('mqtt');
const pino = require('pino');
const { createStore, normalisasiNomor } = require('./store');
const { createMedia, MediaError } = require('./media');
const safeHttp = require('./safeHttp');
const { createAkunLookup } = require('./akun');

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
  appName: process.env.APP_NAME || 'api',
  host: process.env.HTTP_BIND_HOST || '127.0.0.1',
  port: intEnv('HTTP_PORT', 8093),
  clientsFile: required('CLIENTS_FILE'),
  ackTimeout: intEnv('ACK_TIMEOUT_MS', 20000),
  webhookTimeout: intEnv('WEBHOOK_TIMEOUT_MS', 15000),
  routeCheckTimeout: intEnv('ROUTE_CHECK_TIMEOUT_MS', 2500),
  // Nomor gateway sendiri. Hanya dipakai untuk mengisi field `device` saat
  // payload_format='fonnte_like' — aplikasi lama memakainya sebagai pengaman
  // anti-loop (menolak pesan yang seolah dikirim oleh nomor bot sendiri).
  deviceNumber: (process.env.BOT_DEVICE_NUMBER || '').trim(),
  // accounts.json wa-gateway (multi-nomor). Opsional: tanpa ini semua klien memakai
  // BOT_DEVICE_NUMBER. Klien yang app-nya dipetakan ke nomor lain memakai nomor itu.
  accountsFile: (process.env.ACCOUNTS_FILE || '').trim(),
  // Cache route check per klien. Diukur langsung pada kitacatat-bridge:
  // 85% waktu route check habis di TLS handshake ke hosting (~0,6 detik),
  // bukan di query database (~0,1 detik). Tanpa cache, memindahkan klien
  // berbasis-pengguna-besar ke wa-api adalah regresi performa yang nyata.
  routeCacheTrueMs: intEnv('ROUTE_CACHE_TRUE_MIN', 360) * 60000,
  routeCacheFalseMs: intEnv('ROUTE_CACHE_FALSE_MIN', 5) * 60000,
  // ---- Media (foto & dokumen) ----
  // Folder bersama dengan wa-gateway; nilai MEDIA_DIR di kedua .env HARUS sama.
  mediaDir: process.env.MEDIA_DIR || '/home/ben/wa-media',
  mediaMaxBytes: intEnv('MEDIA_MAX_MB', 10) * 1024 * 1024,
  mediaRetentionDays: intEnv('MEDIA_RETENTION_DAYS', 7),
  mediaDownloadTimeout: intEnv('MEDIA_DOWNLOAD_TIMEOUT_MS', 30000),
  // Alamat dasar untuk media_url di webhook. Klien boleh menimpanya lewat
  // `media_base_url` di clients.json (mis. klien Tailscale memakai IP langsung).
  mediaPublicBase: (process.env.MEDIA_PUBLIC_BASE_URL || 'https://waapi.simbiot.id').replace(/\/+$/, '')
};

if (CFG.host === '0.0.0.0') {
  log.error('HTTP_BIND_HOST=0.0.0.0 tidak diizinkan. Pakai IP Tailscale X200MA.');
  process.exit(1);
}

const T = {
  routeQuery: `wa/route/query/${CFG.appName}`,
  routeReply: `wa/route/reply/${CFG.appName}`,
  inbound: `wa/inbound/${CFG.appName}`,
  outbound: `wa/outbound/${CFG.appName}`,
  outboundAck: `wa/outbound/${CFG.appName}/ack`,
  gatewayStatus: 'wa/gateway/status'
};

const store = createStore(CFG.clientsFile, log);
const akun = createAkunLookup(CFG.accountsFile, log);

/** Nomor WA gateway yang melayani klien ini (nomor akunnya, atau nomor bawaan). */
const nomorGateway = (klien) => akun.phoneOfClient(klien.id) || CFG.deviceNumber || null;

/**
 * POST JSON ke webhook/route check klien. Klien dari pendaftaran chat
 * (origin = "registrasi") hanya boleh menuju https publik, diperiksa saat
 * koneksi dibuat (lihat safeHttp.js); klien buatan panel memakai fetch biasa.
 */
async function panggil(klien, url, { headers, body, timeoutMs }) {
  if (klien.origin === 'registrasi') return safeHttp.postJson(url, { headers, body, timeoutMs });
  return fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(timeoutMs) });
}

const media = createMedia({
  dir: CFG.mediaDir,
  maxBytes: CFG.mediaMaxBytes,
  retentionDays: CFG.mediaRetentionDays,
  downloadTimeoutMs: CFG.mediaDownloadTimeout,
  log
});
// Bersihkan media lama saat start lalu tiap jam.
try { media.cleanup(); } catch (err) { log.error({ err: err.message }, 'Pembersihan media gagal'); }
setInterval(() => {
  try { media.cleanup(); } catch (err) { log.error({ err: err.message }, 'Pembersihan media gagal'); }
}, 60 * 60 * 1000);

// ---------- MQTT ----------
const client = mqtt.connect(CFG.mqttUrl, {
  clientId: `wa-api-${process.pid}-${Math.random().toString(16).slice(2, 8)}`,
  username: CFG.mqttUser,
  password: CFG.mqttPass,
  reconnectPeriod: 5000
});

let gatewayOnline = null;

/**
 * Langganan topik.
 *
 * Topik dasar (`wa/outbound/api` + ack) dipakai SEMUA klien untuk mengirim —
 * termasuk klien notifikasi-saja, yang di gateway didaftarkan sebagai app
 * tersembunyi sehingga tidak muncul di menu pilihan pengguna.
 *
 * Klien ber-webhook punya topik sendiri (`wa/inbound/api/<id>`), karena di
 * gateway mereka terdaftar sebagai app terpisah dengan nama asli — itulah yang
 * membuat menu menampilkan "Presensi Sekolah", bukan "api".
 */
let langgananKlien = new Set();

function topikKlien(id) {
  return [`wa/route/query/${CFG.appName}/${id}`, `wa/inbound/${CFG.appName}/${id}`];
}

function segarkanLangganan() {
  if (!client.connected) return;
  const perlu = new Set();
  for (const c of store.aktif()) {
    if (c.webhook_url) for (const t of topikKlien(c.id)) perlu.add(t);
  }
  for (const t of perlu) {
    if (!langgananKlien.has(t)) {
      client.subscribe(t, { qos: 1 }, (err) => {
        if (err) log.error({ topic: t, err: err.message }, 'Gagal subscribe topik klien');
        else log.info({ topic: t }, 'Berlangganan topik klien');
      });
    }
  }
  for (const t of langgananKlien) {
    if (!perlu.has(t)) client.unsubscribe(t, () => log.info({ topic: t }, 'Berhenti berlangganan'));
  }
  langgananKlien = perlu;
}

client.on('connect', () => {
  log.info('MQTT terhubung');
  langgananKlien = new Set(); // koneksi baru: langganan lama tidak berlaku lagi
  client.subscribe([T.routeQuery, T.inbound, T.outboundAck, T.gatewayStatus], { qos: 1 }, (err) => {
    if (err) log.error({ err: err.message }, 'Gagal subscribe');
    else segarkanLangganan();
  });
});

// Panel menyunting clients.json; periksa berkala agar klien baru langsung aktif.
setInterval(() => { try { segarkanLangganan(); } catch { /* abaikan */ } }, 15000);
client.on('error', (err) => log.error({ err: err.message }, 'MQTT error'));
client.on('offline', () => log.warn('MQTT offline — reconnect...'));

const pendingAcks = new Map();

client.on('message', (topic, buf) => {
  let p;
  try { p = JSON.parse(buf.toString('utf8')); } catch { return; }
  // Topik per-klien: wa/route/query/api/<id> dan wa/inbound/api/<id>
  const mQuery = topic.match(new RegExp(`^wa/route/query/${CFG.appName}/(.+)$`));
  if (mQuery) return handleRouteQueryKlien(mQuery[1], p);
  const mIn = topic.match(new RegExp(`^wa/inbound/${CFG.appName}/(.+)$`));
  if (mIn) return handleInbound(p, mIn[1]);

  if (topic === T.routeQuery) return handleRouteQuery(p);
  if (topic === T.inbound) return handleInbound(p);
  if (topic === T.outboundAck) return handleAck(p);
  if (topic === T.gatewayStatus) {
    gatewayOnline = p.status === 'online';
    if (!gatewayOnline && !p.heartbeat) log.warn({ status: p.status }, 'Status gateway berubah');
  }
});

// ---------- Cache route check (per klien) ----------
// Kunci disusun `${clientId}:${phone}` karena satu proses wa-api melayani
// banyak klien sekaligus — beda dari kitacatat-bridge yang hanya punya 1 klien.
const routeCache = new Map();

function cacheGet(clientId, phone) {
  const key = `${clientId}:${phone}`;
  const hit = routeCache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.until) { routeCache.delete(key); return null; }
  return hit.isUser;
}
function cacheSet(clientId, phone, isUser) {
  const key = `${clientId}:${phone}`;
  routeCache.set(key, {
    isUser,
    until: Date.now() + (isUser ? CFG.routeCacheTrueMs : CFG.routeCacheFalseMs)
  });
  if (routeCache.size > 5000) {
    const now = Date.now();
    for (const [k, v] of routeCache) if (now > v.until) routeCache.delete(k);
  }
}

// ---------- Route query: nomor ini milik salah satu klien? ----------
async function handleRouteQuery(p) {
  const reply = (isUser) =>
    client.publish(T.routeReply, JSON.stringify({ request_id: p.request_id, is_user: isUser }), { qos: 1 });

  if (!p.phone_number) return reply(false);

  // 1. Daftar nomor tetap — dijawab seketika, tanpa panggilan jaringan.
  if (store.cariDenganNomor(p.phone_number)) {
    log.debug({ phone: p.phone_number }, 'Route query: cocok daftar nomor');
    return reply(true);
  }

  // 2. Klien yang punya route_check_url sendiri (untuk basis pengguna besar).
  const kandidat = store.aktif().filter((c) => c.route_check_url);
  for (const c of kandidat) {
    const cached = cacheGet(c.id, p.phone_number);
    if (cached !== null) {
      log.debug({ phone: p.phone_number, klien: c.id, isUser: cached }, 'Route query dari cache');
      if (cached) return reply(true);
      continue; // false dari cache -> coba klien lain, jangan langsung reply(false)
    }
    try {
      const res = await panggil(c, c.route_check_url, {
        headers: {
          'Content-Type': 'application/json',
          ...(c.webhook_token ? { Authorization: `Bearer ${c.webhook_token}` } : {})
        },
        body: JSON.stringify({ phone_number: p.phone_number }),
        timeoutMs: CFG.routeCheckTimeout
      });
      const j = await res.json().catch(() => null);
      const isUser = !!(j && j.is_user === true);
      cacheSet(c.id, p.phone_number, isUser);
      if (isUser) {
        log.info({ phone: p.phone_number, klien: c.id }, 'Route query: cocok route_check');
        return reply(true);
      }
    } catch (err) {
      // Kegagalan jaringan TIDAK di-cache — gangguan sesaat tidak boleh
      // membuat seseorang dianggap bukan pemilik selama berjam-jam.
      log.warn({ klien: c.id, err: err.message }, 'route_check klien gagal');
    }
  }
  reply(false);
}

/** Route query untuk satu klien tertentu — hanya nomor milik klien itu. */
async function handleRouteQueryKlien(id, p) {
  const balas = (isUser) =>
    client.publish(`wa/route/reply/${CFG.appName}/${id}`,
      JSON.stringify({ request_id: p.request_id, is_user: isUser }), { qos: 1 });

  const c = store.aktif().find((x) => x.id === id);
  if (!c || !p.phone_number) return balas(false);

  const n = normalisasiNomor(p.phone_number);
  if ((c.numbers || []).some((x) => normalisasiNomor(x) === n)) return balas(true);

  if (c.route_check_url) {
    const cached = cacheGet(id, p.phone_number);
    if (cached !== null) {
      log.debug({ klien: id, isUser: cached }, 'Route query dari cache');
      return balas(cached);
    }
    try {
      const res = await panggil(c, c.route_check_url, {
        headers: {
          'Content-Type': 'application/json',
          ...(c.webhook_token ? { Authorization: `Bearer ${c.webhook_token}` } : {})
        },
        body: JSON.stringify({ phone_number: p.phone_number }),
        timeoutMs: CFG.routeCheckTimeout
      });
      const j = await res.json().catch(() => null);
      const isUser = !!(j && j.is_user === true);
      cacheSet(id, p.phone_number, isUser);
      return balas(isUser);
    } catch (err) {
      log.warn({ klien: id, err: err.message }, 'route_check klien gagal');
    }
  }
  balas(false);
}

/**
 * Bentuk payload yang dikirim ke webhook klien.
 *
 * 'generic' (bawaan): kontrak wa-api sendiri, dipakai klien baru (presensi, dll).
 *
 * 'fonnte_like': meniru payload Fonnte APA ADANYA — dipakai klien yang
 * dipindahkan dari bridge khusus (kitaCatat, AdaptLearn) tanpa mengubah kode
 * PHP mereka. PENTING: field `from` SENGAJA tidak disertakan — kedua aplikasi
 * itu mendeteksi Whacenter lewat `isset($data['from'])`; menyertakannya akan
 * membuat pesan salah masuk ke cabang parsing Whacenter secara senyap.
 */
function buildPayload(msg, klien) {
  const m = msg.media || null;
  const tipe = m ? m.type : 'text';
  // URL unduh media. Pengambilan WAJIB memakai header Authorization: Bearer <token klien>.
  const base = String(klien.media_base_url || CFG.mediaPublicBase).replace(/\/+$/, '');
  const url = m && m.id ? `${base}/media/${m.id}` : null;
  const teks = msg.text || '';

  if (klien.payload_format === 'fonnte_like') {
    const p = {
      device: nomorGateway(klien) || '',
      sender: msg.phone_number,
      pengirim: msg.phone_number,
      message: teks,
      pesan: teks,
      name: msg.push_name || 'Pengguna',
      pushname: msg.push_name || 'Pengguna',
      // Aplikasi lama mengabaikan type selain 'text', jadi media tidak
      // mengubah perilakunya sampai aplikasi itu sengaja diubah.
      type: tipe,
      isgroup: false,
      // Tambahan di luar format Fonnte (Des 2026, untuk kitaCatat AI):
      // message_id = anti-duplikat, timestamp = waktu pesan (ISO 8601).
      // Aplikasi lama mengabaikan field yang tidak dikenalnya.
      message_id: msg.message_id || null,
      timestamp: msg.timestamp || null
    };
    if (m) {
      // Nama field mengikuti payload media Fonnte: url, filename, extension.
      p.url = url;
      p.filename = m.filename || (m.id || '');
      p.extension = m.id ? m.id.split('.').pop() : null;
      p.mimetype = m.mimetype || null;
      p.size = m.size ?? null; // byte; null bila gateway tidak tahu ukurannya
      if (m.error) p.media_error = m.error;
    }
    return p;
  }
  return {
    gateway_number: nomorGateway(klien), // nomor WA gateway yang menerima pesan ini (62xxx)
    from: msg.from,                 // LID — kirim balik apa adanya bila ingin membalas
    phone_number: msg.phone_number, // nomor bersih 62xxx
    name: msg.push_name || null,
    message: teks,
    message_id: msg.message_id,
    timestamp: msg.timestamp,
    type: tipe,                     // 'text' | 'image' | 'document'
    media: m
      ? {
          url,                      // null bila media gagal diunduh / terlalu besar
          mimetype: m.mimetype || null,
          filename: m.filename || null,
          size: m.size ?? null,
          error: m.error || null    // null | 'too_large' | 'download_failed'
        }
      : null
  };
}

/** Cari pemilik nomor: cek daftar nomor tetap dulu, lalu route_check_url tiap klien.
 *  Menutup celah lama: cariDenganNomor() di store.js cuma cek `numbers`, tidak
 *  pernah cek route_check_url -- padahal itu jalur yang dipakai klien seperti
 *  iot-platform yang sengaja `numbers`-nya kosong. */
async function findOwnerByPhone(phone) {
  const langsung = store.cariDenganNomor(phone);
  if (langsung) return langsung;

  const kandidat = store.aktif().filter((c) => c.route_check_url);
  for (const c of kandidat) {
    const cached = cacheGet(c.id, phone);
    if (cached !== null) {
      if (cached) return c;
      continue;
    }
    try {
      const res = await panggil(c, c.route_check_url, {
        headers: {
          'Content-Type': 'application/json',
          ...(c.webhook_token ? { Authorization: `Bearer ${c.webhook_token}` } : {})
        },
        body: JSON.stringify({ phone_number: phone }),
        timeoutMs: CFG.routeCheckTimeout
      });
      const j = await res.json().catch(() => null);
      const isUser = !!(j && j.is_user === true);
      cacheSet(c.id, phone, isUser);
      if (isUser) return c;
    } catch (err) {
      log.warn({ klien: c.id, err: err.message }, 'route_check klien gagal (findOwnerByPhone)');
    }
  }
  return null;
}

// ---------- Inbound: teruskan ke webhook klien pemilik nomor ----------
async function handleInbound(msg, klienId) {
  const klien = klienId
    ? store.aktif().find((c) => c.id === klienId)
    : (msg.phone_number ? await findOwnerByPhone(msg.phone_number) : null);
  if (!klien) {
    log.warn({ phone: msg.phone_number }, 'Inbound tanpa klien pemilik — diabaikan');
    return;
  }
  if (!klien.webhook_url) {
    log.warn({ klien: klien.id }, 'Klien belum punya webhook_url — pesan masuk tidak diteruskan');
    return;
  }

  const payload = buildPayload(msg, klien);

  try {
    const res = await panggil(klien, klien.webhook_url, {
      headers: {
        'Content-Type': 'application/json',
        ...(klien.webhook_token ? { Authorization: `Bearer ${klien.webhook_token}` } : {})
      },
      body: JSON.stringify(payload),
      timeoutMs: CFG.webhookTimeout
    });
    // Webhook menerima pesannya = nomor ini memang dilayani klien ini.
    // Menyegarkan cache di sini membuat route query berikutnya tidak perlu
    // menghubungi route_check_url sama sekali. Perilaku ini menyalin
    // kitacatat-bridge yang sudah terbukti bekerja di produksi.
    if (res.status === 200 && msg.phone_number) cacheSet(klien.id, msg.phone_number, true);
    log.info({ klien: klien.id, phone: msg.phone_number, httpStatus: res.status }, 'Inbound diteruskan ke webhook');
  } catch (err) {
    log.error({ klien: klien.id, err: err.message }, 'Gagal meneruskan ke webhook');
  }
}

// ---------- Outbound ----------
function handleAck(p) {
  if (!p || !p.request_id) return;
  const w = pendingAcks.get(p.request_id);
  if (!w) return;
  pendingAcks.delete(p.request_id);
  clearTimeout(w.timer);
  w.resolve(p);
}

function kirimLewatGateway(target, message, klienId, urgent, mediaRef) {
  return new Promise((resolve) => {
    const requestId = `api-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const timer = setTimeout(() => {
      pendingAcks.delete(requestId);
      // Tidak ada ack dalam batas waktu: kemungkinan tertahan antrean gateway
      // (jeda acak + rate limit). Dilaporkan sebagai `queued`, BUKAN gagal,
      // supaya aplikasi tidak mengirim ulang dan pengguna menerima pesan ganda.
      resolve({ request_id: requestId, status: 'queued', reason: 'ack_timeout' });
    }, CFG.ackTimeout);
    pendingAcks.set(requestId, { resolve, timer });

    client.publish(T.outbound, JSON.stringify({
      to: String(target), text: String(message), request_id: requestId,
      // Semua klien berbagi topik `api`; client_id memberi tahu gateway sesi
      // mana yang mengirim (api/<id>) supaya push dari app non-aktif bisa ditahan.
      client_id: klienId || null,
      // urgent: true -> tidak ditahan gateway walau pengguna aktif di sesi lain
      urgent: urgent === true,
      // Media: hanya ID berkas di MEDIA_DIR/outbound/; `text` menjadi caption.
      ...(mediaRef ? { media: mediaRef } : {})
    }), { qos: 1 });
  });
}

// ---------- Hasil kirim (dipakai /send dan /send-media) ----------
function jawabHasilKirim(jawab, klien, target, ack, rute) {
  const terkirim = ack.status === 'sent' || ack.status === 'queued';

  if (!terkirim) {
    // Terjemahkan alasan teknis gateway menjadi keterangan yang bisa
    // ditindaklanjuti — ini kegagalan yang paling sering membingungkan.
    const penjelasan = {
      no_inbound_history:
        'Nomor tujuan belum pernah mengirim pesan ke bot. Minta pemilik nomor mengirim satu pesan apa pun ke nomor bot, lalu coba lagi.',
      rate_limited: 'Terlalu banyak pesan ke nomor ini dalam semenit terakhir. Coba lagi sebentar.',
      warmup_daily_limit: 'Batas kirim harian gateway sudah tercapai.',
      account_offline:
        'Nomor WhatsApp aplikasi ini sedang tidak tersambung (logout atau dinonaktifkan). Pesan TIDAK dialihkan ke nomor lain. Pemilik nomor perlu menautkan ulang (chat KODE TAUTAN ke nomor gateway).',
      media_missing: 'Berkas media tidak ditemukan di gateway. Cek MEDIA_DIR wa-api dan wa-gateway sama.',
      invalid_media: 'Data media tidak valid menurut gateway.'
    }[ack.reason] || null;

    log.warn({ klien: klien.id, target, reason: ack.reason }, `${rute} ditolak`);
    return jawab(422, {
      ok: false, error: ack.reason || 'gagal',
      message: penjelasan, request_id: ack.request_id,
      // Field 'detail' khusus untuk konsumen bergaya bridge lama
      // (WASender::sendViaGateway() membaca $json['detail']). Tanpa ini,
      // kegagalan tercatat sebagai `null` — bukan salah, tapi tidak
      // informatif saat dilihat lewat logs/outgoing.log aplikasi.
      detail: penjelasan || ack.reason || 'gagal'
    });
  }

  log.info({ klien: klien.id, target, status: ack.status }, `${rute} selesai`);
  return jawab(200, {
    ok: true, status: ack.status, request_id: ack.request_id,
    detail: `${ack.status} via wa-gateway`
  });
}

/**
 * POST /send-media — dua cara:
 *   1. multipart/form-data: target, caption?, as_document?, urgent?, file
 *   2. application/json:    {target, caption?, media_url, filename?, as_document?, urgent?}
 * Foto (jpg/png/webp, dikenali dari isi berkas) dikirim sebagai foto, kecuali
 * as_document=true. Berkas lain dikirim sebagai dokumen bila ekstensinya diizinkan.
 */
async function handleSendMedia(req, klien, jawab) {
  const ct = String(req.headers['content-type'] || '').toLowerCase();
  const benar = (v) => v === true || v === 'true' || v === '1';
  let fields;
  let sumber;
  try {
    if (ct.startsWith('multipart/form-data')) {
      const mp = await media.readMultipart(req);
      fields = mp.fields;
      if (!mp.file) return jawab(400, { ok: false, error: 'file_kosong', message: 'Sertakan berkas di field "file"' });
      sumber = mp.file;
    } else {
      try { fields = JSON.parse(await readBody(req)); }
      catch { return jawab(400, { ok: false, error: 'invalid_json' }); }
      if (!fields.media_url) {
        return jawab(400, { ok: false, error: 'media_kosong', message: 'Isi "media_url", atau kirim berkas lewat multipart/form-data' });
      }
      // Validasi target dulu supaya tidak mengunduh berkas untuk permintaan yang pasti ditolak.
      if (!normalisasiNomor(fields.target)) {
        return jawab(400, { ok: false, error: 'target_kosong', message: 'Isi "target" dengan nomor format 62xxx' });
      }
      sumber = await media.download(fields.media_url);
      if (fields.filename) sumber.filename = String(fields.filename);
    }

    const target = normalisasiNomor(fields.target);
    const caption = String(fields.caption ?? '').trim();
    if (!target) return jawab(400, { ok: false, error: 'target_kosong', message: 'Isi "target" dengan nomor format 62xxx' });
    if (caption.length > 4000) return jawab(400, { ok: false, error: 'caption_terlalu_panjang', message: 'Maksimal 4000 karakter' });

    const simpan = media.saveOutbound(sumber.buffer, {
      filename: sumber.filename,
      mimetype: sumber.mimetype,
      asDocument: benar(fields.as_document)
    });
    log.info({ klien: klien.id, target, type: simpan.type, size: simpan.size }, '/send-media diterima');

    const ack = await kirimLewatGateway(target, caption, klien.id, benar(fields.urgent), {
      type: simpan.type, id: simpan.id, mimetype: simpan.mimetype, filename: simpan.filename
    });
    return jawabHasilKirim(jawab, klien, target, ack, '/send-media');
  } catch (err) {
    if (err instanceof MediaError) {
      log.warn({ klien: klien.id, error: err.code, msg: err.message }, '/send-media ditolak');
      return jawab(err.httpStatus, { ok: false, error: err.code, message: err.message, detail: err.message });
    }
    throw err;
  }
}

// ---------- HTTP ----------
function readBody(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function bearer(req) {
  const h = req.headers['authorization'] || '';
  return h.startsWith('Bearer ') ? h.slice(7).trim() : '';
}

const server = http.createServer(async (req, res) => {
  const jawab = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(obj));
  };

  try {
    if (req.method === 'GET' && req.url === '/health') {
      return jawab(200, {
        ok: true, mqtt: client.connected, gateway_online: gatewayOnline,
        clients: store.aktif().length
      });
    }

    if (req.method === 'POST' && req.url === '/send') {
      const klien = store.cariDenganToken(bearer(req));
      if (!klien) {
        log.warn({ ip: req.socket.remoteAddress }, '/send: token tidak dikenal');
        return jawab(401, { ok: false, error: 'unauthorized', message: 'Token tidak dikenal atau klien dinonaktifkan' });
      }

      let body;
      try { body = JSON.parse(await readBody(req)); }
      catch { return jawab(400, { ok: false, error: 'invalid_json' }); }

      const target = normalisasiNomor(body.target);
      const message = String(body.message ?? '').trim();
      if (!target) return jawab(400, { ok: false, error: 'target_kosong', message: 'Isi "target" dengan nomor format 62xxx' });
      if (!message) return jawab(400, { ok: false, error: 'message_kosong' });
      if (message.length > 4000) return jawab(400, { ok: false, error: 'message_terlalu_panjang', message: 'Maksimal 4000 karakter' });

      const ack = await kirimLewatGateway(target, message, klien.id, body.urgent === true);
      return jawabHasilKirim(jawab, klien, target, ack, '/send');
    }

    if (req.method === 'POST' && req.url === '/send-media') {
      const klien = store.cariDenganToken(bearer(req));
      if (!klien) {
        log.warn({ ip: req.socket.remoteAddress }, '/send-media: token tidak dikenal');
        req.resume();
        return jawab(401, { ok: false, error: 'unauthorized', message: 'Token tidak dikenal atau klien dinonaktifkan' });
      }
      return handleSendMedia(req, klien, jawab);
    }

    const mMedia = req.method === 'GET' && req.url.match(/^\/media\/([^/?#]+)(?:[?#].*)?$/);
    if (mMedia) {
      // Wajib token klien (sama dengan /send): link yang bocor tidak bisa dibuka orang lain.
      const klien = store.cariDenganToken(bearer(req));
      if (!klien) return jawab(401, { ok: false, error: 'unauthorized' });
      const p = media.inboundPath(decodeURIComponent(mMedia[1]));
      if (!p) return jawab(404, { ok: false, error: 'media_tidak_ditemukan', message: 'ID salah atau berkas sudah dihapus (masa simpan habis)' });
      const st = fs.statSync(p);
      res.writeHead(200, {
        'Content-Type': media.contentTypeOf(p),
        'Content-Length': st.size,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': 'attachment'
      });
      log.info({ klien: klien.id, id: path.basename(p) }, 'Media diunduh');
      return fs.createReadStream(p).pipe(res);
    }

    jawab(404, { ok: false, error: 'not_found' });
  } catch (err) {
    log.error({ err: err.message, url: req.url }, 'Kesalahan saat memproses permintaan');
    jawab(500, { ok: false, error: 'internal' });
  }
});

server.listen(CFG.port, CFG.host, () => {
  log.info({ url: `http://${CFG.host}:${CFG.port}`, app: CFG.appName },
    'wa-api siap — hanya lewat Tailscale');
});

process.on('SIGINT', () => {
  log.info('Shutdown...');
  server.close();
  client.end(false, {}, () => process.exit(0));
});
