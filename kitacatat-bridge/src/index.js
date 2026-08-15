// ============================================================
// kitacatat-bridge
// Jembatan antara WA Gateway (MQTT) dan kitaCatat (PHP, shared hosting).
//
// Tiga tugas:
//  1. wa/route/query/kitacatat  -> HTTP POST route_check.php -> wa/route/reply/kitacatat
//  2. wa/inbound/kitacatat      -> HTTP POST webhook/receive.php (payload ALA-FONNTE,
//                                  sehingga CommandHandler kitaCatat berjalan tanpa diubah)
//  3. HTTP POST /send (dari WASender via Cloudflare Tunnel)
//                               -> wa/outbound/kitacatat, tunggu ack, balas format ala-Fonnte
//
// Prinsip: bridge TIDAK memuat logika bisnis kitaCatat. Ia hanya menerjemahkan.
// ============================================================
require('dotenv').config({ override: true });
const http = require('http');
const crypto = require('crypto');
const mqtt = require('mqtt');
const pino = require('pino');

const log = pino({
  level: process.env.LOG_LEVEL || 'info',
  transport: process.stdout.isTTY
    ? { target: 'pino-pretty', options: { translateTime: 'SYS:HH:MM:ss' } }
    : undefined
});

// ---------- Konfigurasi (fail-fast) ----------
function required(name) {
  const v = process.env[name];
  if (v === undefined || v.trim() === '') {
    log.error(`Variabel .env wajib belum diisi: ${name}`);
    process.exit(1);
  }
  return v.trim();
}

const CFG = {
  mqttUrl: required('MQTT_URL'),
  mqttUser: required('MQTT_USERNAME'),
  mqttPass: required('MQTT_PASSWORD'),
  appName: process.env.APP_NAME || 'kitacatat',
  deviceNumber: required('BOT_DEVICE_NUMBER'),
  webhookUrl: required('KITACATAT_WEBHOOK_URL'),
  routeCheckUrl: required('KITACATAT_ROUTE_CHECK_URL'),
  httpPort: parseInt(process.env.HTTP_PORT || '8090', 10),
  sendToken: required('SEND_TOKEN'),
  routeCheckTimeout: parseInt(process.env.ROUTE_CHECK_TIMEOUT_MS || '2500', 10),
  // Cache hasil route check. Alasan: 85% waktu route check habis di TLS handshake
  // ke hosting (~0,6 dtk, kadang lebih saat WiFi X200MA drop), bukan di PHP-nya
  // (~0,1 dtk). Menyimpan hasil membuat kontak berulang dijawab seketika.
  cacheTrueMs: parseInt(process.env.ROUTE_CACHE_TRUE_MIN || '360', 10) * 60000,
  cacheFalseMs: parseInt(process.env.ROUTE_CACHE_FALSE_MIN || '5', 10) * 60000,
  webhookTimeout: parseInt(process.env.WEBHOOK_FORWARD_TIMEOUT_MS || '20000', 10),
  ackTimeout: parseInt(process.env.ACK_TIMEOUT_MS || '12000', 10)
};

const T = {
  routeQuery: `wa/route/query/${CFG.appName}`,
  routeReply: `wa/route/reply/${CFG.appName}`,
  inbound: `wa/inbound/${CFG.appName}`,
  outbound: `wa/outbound/${CFG.appName}`,
  outboundAck: `wa/outbound/${CFG.appName}/ack`,
  gatewayStatus: 'wa/gateway/status'
};

// ---------- Util fetch dengan timeout ----------
async function fetchJson(url, body, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* biarkan null */ }
    return { httpStatus: res.status, json, text };
  } finally {
    clearTimeout(timer);
  }
}

// ---------- MQTT ----------
const client = mqtt.connect(CFG.mqttUrl, {
  clientId: `kitacatat-bridge-${process.pid}-${Math.random().toString(16).slice(2, 8)}`,
  username: CFG.mqttUser,
  password: CFG.mqttPass,
  reconnectPeriod: 5000
});

client.on('connect', () => {
  log.info('MQTT terhubung');
  client.subscribe([T.routeQuery, T.inbound, T.outboundAck, T.gatewayStatus], { qos: 1 }, (err) => {
    if (err) log.error({ err: err.message }, 'Gagal subscribe');
  });
});
client.on('error', (err) => log.error({ err: err.message }, 'MQTT error'));
client.on('offline', () => log.warn('MQTT offline — reconnect...'));

// Ack yang sedang ditunggu oleh permintaan /send
const pendingAcks = new Map(); // request_id -> { resolve, timer }

client.on('message', (topic, buf) => {
  let p;
  try { p = JSON.parse(buf.toString('utf8')); } catch { return; }

  if (topic === T.routeQuery) return handleRouteQuery(p);
  if (topic === T.inbound) return handleInbound(p);
  if (topic === T.outboundAck) return handleAck(p);
  if (topic === T.gatewayStatus) {
    if (p.status !== 'online' && !p.heartbeat) log.warn({ status: p.status }, 'Status gateway berubah');
  }
});

// ---------- Cache route check ----------
// "true" disimpan lama (keanggotaan jarang dicabut), "false" sebentar saja
// supaya user yang baru mendaftar cepat dikenali.
const routeCache = new Map(); // phone -> { isUser, until }

function cacheGet(phone) {
  const hit = routeCache.get(phone);
  if (!hit) return null;
  if (Date.now() > hit.until) { routeCache.delete(phone); return null; }
  return hit.isUser;
}
function cacheSet(phone, isUser) {
  routeCache.set(phone, {
    isUser,
    until: Date.now() + (isUser ? CFG.cacheTrueMs : CFG.cacheFalseMs)
  });
  // Jaga ukuran tetap wajar tanpa perlu penjadwal terpisah
  if (routeCache.size > 5000) {
    const now = Date.now();
    for (const [k, v] of routeCache) if (now > v.until) routeCache.delete(k);
  }
}

// ---------- 1. Route query: "nomor ini user kitaCatat?" ----------
async function handleRouteQuery(p) {
  const reply = (isUser) =>
    client.publish(T.routeReply, JSON.stringify({ request_id: p.request_id, is_user: isUser }), { qos: 1 });

  // Tanpa nomor telepon, kitaCatat tidak bisa mengenali (identitas = wa_number)
  if (!p.phone_number) {
    log.warn({ from: p.from }, 'Route query tanpa phone_number -> is_user=false');
    return reply(false);
  }

  const cached = cacheGet(p.phone_number);
  if (cached !== null) {
    log.debug({ phone: p.phone_number, isUser: cached }, 'Route check dari cache');
    return reply(cached);
  }

  try {
    const { json } = await fetchJson(
      CFG.routeCheckUrl,
      { phone_number: p.phone_number },
      CFG.routeCheckTimeout
    );
    const isUser = !!(json && json.is_user === true);
    cacheSet(p.phone_number, isUser);
    log.info({ phone: p.phone_number, isUser }, 'Route check selesai');
    reply(isUser);
  } catch (err) {
    // Timeout/jaringan gagal. JANGAN di-cache — kegagalan sementara tidak boleh
    // membuat user dianggap bukan pemilik selama berjam-jam.
    log.error({ err: err.message }, 'Route check gagal -> is_user=false');
    reply(false);
  }
}

// ---------- 2. Inbound: teruskan ke webhook kitaCatat (payload ala-Fonnte) ----------
async function handleInbound(msg) {
  if (!msg.phone_number) {
    // kitaCatat mengenali user lewat wa_number; tanpa nomor, webhook tidak bisa
    // mencocokkan siapa pun. Jangan diteruskan (hindari perilaku tak terduga).
    log.warn({ from: msg.from }, 'Inbound tanpa phone_number — TIDAK diteruskan ke webhook');
    client.publish(T.outbound, JSON.stringify({
      to: msg.from,
      text: 'Maaf, nomor WhatsApp Anda tidak dapat dideteksi oleh sistem sehingga pesan belum bisa diproses. Silakan coba lagi nanti.',
      request_id: `bridge-nophone-${Date.now()}`
    }), { qos: 1 });
    return;
  }

  // Payload meniru format Fonnte — field yang dibaca webhook/receive.php:
  // device, pengirim/sender, message/pesan, name, type, isgroup
  const payload = {
    device: CFG.deviceNumber,
    pengirim: msg.phone_number,
    sender: msg.phone_number,
    message: msg.text,
    pesan: msg.text,
    name: msg.push_name || '',
    type: 'text',
    isgroup: false,
    url: '',
    extension: ''
  };

  try {
    const { httpStatus, text } = await fetchJson(CFG.webhookUrl, payload, CFG.webhookTimeout);
    // Webhook menerima pesannya = nomor ini memang dilayani kitaCatat.
    // Menyegarkan cache di sini membuat route check berikutnya tidak perlu
    // menyentuh hosting sama sekali.
    if (httpStatus === 200) cacheSet(msg.phone_number, true);
    log.info(
      { phone: msg.phone_number, httpStatus, resp: (text || '').slice(0, 120) },
      'Inbound diteruskan ke webhook kitaCatat'
    );
  } catch (err) {
    log.error({ err: err.message, phone: msg.phone_number }, 'Gagal meneruskan inbound ke webhook');
  }
}

// ---------- 3. HTTP /send: dipanggil WASender (via Cloudflare Tunnel) ----------
function handleAck(p) {
  if (!p || !p.request_id) return;
  const waiter = pendingAcks.get(p.request_id);
  if (!waiter) return;
  pendingAcks.delete(p.request_id);
  clearTimeout(waiter.timer);
  waiter.resolve(p);
}

function sendViaGateway(target, message) {
  return new Promise((resolve) => {
    const requestId = `kc-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const timer = setTimeout(() => {
      pendingAcks.delete(requestId);
      // Tidak ada ack dalam batas waktu — anggap masih diproses (antrian gateway
      // bisa menunda karena delay/rate-limit). Laporkan sukses agar WASender
      // TIDAK fallback (menghindari pesan ganda).
      resolve({ request_id: requestId, status: 'queued', reason: 'ack_timeout' });
    }, CFG.ackTimeout);
    pendingAcks.set(requestId, { resolve, timer });

    client.publish(T.outbound, JSON.stringify({
      to: String(target),
      text: String(message),
      request_id: requestId
    }), { qos: 1 });
  });
}

function readBody(req, limit = 64 * 1024) {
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

const server = http.createServer(async (req, res) => {
  const respond = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };

  if (req.method === 'GET' && req.url === '/health') {
    return respond(200, { ok: true, mqtt: client.connected });
  }

  if (req.method === 'POST' && req.url === '/send') {
    const auth = req.headers['authorization'] || '';
    if (auth !== `Bearer ${CFG.sendToken}`) {
      log.warn({ ip: req.socket.remoteAddress }, '/send: token salah');
      return respond(401, { status: false, detail: 'unauthorized' });
    }

    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return respond(400, { status: false, detail: 'invalid json' });
    }

    const target = String(body.target || '').replace(/\D/g, '');
    const message = String(body.message || '');
    if (!target || !message) {
      return respond(400, { status: false, detail: 'target/message kosong' });
    }

    const ack = await sendViaGateway(target, message);
    // Format respons meniru Fonnte: {status: bool, detail: string}
    // sent|queued = sukses (queued akan di-retry gateway; jangan sampai WASender
    // fallback dan menyebabkan pesan ganda). failed = gagal -> WASender boleh fallback.
    const ok = ack.status === 'sent' || ack.status === 'queued';
    log.info({ target, status: ack.status, reason: ack.reason }, '/send selesai');
    return respond(200, {
      status: ok,
      detail: `${ack.status}${ack.reason ? ':' + ack.reason : ''} via wa-gateway`
    });
  }

  respond(404, { status: false, detail: 'not found' });
});

server.listen(CFG.httpPort, '127.0.0.1', () => {
  log.info({ port: CFG.httpPort }, 'HTTP server siap (hanya localhost — diakses via Cloudflare Tunnel)');
});

process.on('SIGINT', () => {
  log.info('Shutdown...');
  server.close();
  client.end(false, {}, () => process.exit(0));
});
