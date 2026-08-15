// ============================================================
// elearning-bridge
// Jembatan antara WA Gateway (MQTT, X200MA) dan AdaptLearn PRE (PHP, VPS).
//
// Pola sama dengan kitacatat-bridge yang sudah terbukti, dengan tiga perbedaan:
//  1. Komunikasi ke aplikasi lewat TAILSCALE, bukan Cloudflare Tunnel — VPS bisa
//     memasang Tailscale, jadi tidak ada endpoint yang perlu terbuka ke internet.
//  2. Timeout webhook lebih longgar (45 dtk): api/wa_webhook.php memanggil AI
//     (Groq) untuk fitur "tanya AI", yang bisa memakan belasan detik.
//  3. Payload TIDAK memuat field `from`. Ini penting: wa_webhook.php memakai
//     `isset($data['from'])` untuk mendeteksi Whacenter. Dengan mengirim `sender`
//     dan `device` saja, payload otomatis masuk cabang Fonnte yang sudah ada,
//     sehingga logika penanganan pesan tidak perlu diubah sama sekali.
//
// Tiga tugas:
//  1. wa/route/query/elearning -> HTTP POST route_check.php -> wa/route/reply/elearning
//  2. wa/inbound/elearning     -> HTTP POST api/wa_webhook.php (payload ala-Fonnte)
//  3. HTTP POST /send (dari kirim_wa() di VPS) -> wa/outbound/elearning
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
  appName: process.env.APP_NAME || 'elearning',
  deviceNumber: required('BOT_DEVICE_NUMBER'),
  webhookUrl: required('ELEARNING_WEBHOOK_URL'),
  routeCheckUrl: required('ELEARNING_ROUTE_CHECK_URL'),
  appToken: required('ELEARNING_TOKEN'),
  httpPort: intEnv('HTTP_PORT', 8092),
  httpHost: process.env.HTTP_BIND_HOST || '127.0.0.1',
  sendToken: required('SEND_TOKEN'),
  routeCheckTimeout: intEnv('ROUTE_CHECK_TIMEOUT_MS', 2500),
  webhookTimeout: intEnv('WEBHOOK_FORWARD_TIMEOUT_MS', 45000),
  ackTimeout: intEnv('ACK_TIMEOUT_MS', 12000),
  cacheTrueMs: intEnv('ROUTE_CACHE_TRUE_MIN', 360) * 60000,
  cacheFalseMs: intEnv('ROUTE_CACHE_FALSE_MIN', 5) * 60000
};

if (CFG.httpHost === '0.0.0.0') {
  log.error('HTTP_BIND_HOST=0.0.0.0 tidak diizinkan. Pakai IP Tailscale X200MA.');
  process.exit(1);
}
if (CFG.webhookUrl.includes('<TAILSCALE_IP_VPS>') || CFG.routeCheckUrl.includes('<TAILSCALE_IP_VPS>')) {
  log.error('URL e-learning masih memuat placeholder. Ganti dengan IP Tailscale VPS di .env.');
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

// ---------- Util fetch dengan timeout ----------
async function postJson(url, body, timeoutMs) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs)
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* biarkan null */ }
  return { httpStatus: res.status, json, text };
}

// URL sudah memuat token sebagai query string; tambahkan bila belum ada
function withToken(url) {
  return url.includes('token=') ? url : `${url}${url.includes('?') ? '&' : '?'}token=${encodeURIComponent(CFG.appToken)}`;
}

// ---------- MQTT ----------
const client = mqtt.connect(CFG.mqttUrl, {
  clientId: `elearning-bridge-${process.pid}-${Math.random().toString(16).slice(2, 8)}`,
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
// Alasan sama seperti kitacatat-bridge: sebagian besar waktu route check habis
// di membangun koneksi, bukan di query database. Menyimpan hasil membuat kontak
// berulang dijawab seketika.
const routeCache = new Map();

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
  if (routeCache.size > 5000) {
    const now = Date.now();
    for (const [k, v] of routeCache) if (now > v.until) routeCache.delete(k);
  }
}

// ---------- 1. Route query: "nomor ini siswa/guru kami?" ----------
async function handleRouteQuery(p) {
  const reply = (isUser) =>
    client.publish(T.routeReply, JSON.stringify({ request_id: p.request_id, is_user: isUser }), { qos: 1 });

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
    const { json } = await postJson(
      withToken(CFG.routeCheckUrl),
      { phone_number: p.phone_number },
      CFG.routeCheckTimeout
    );
    const isUser = !!(json && json.is_user === true);
    cacheSet(p.phone_number, isUser);
    log.info({ phone: p.phone_number, isUser }, 'Route check selesai');
    reply(isUser);
  } catch (err) {
    // Kegagalan sementara JANGAN di-cache — jaringan bermasalah tidak boleh
    // membuat seorang siswa dianggap bukan pemilik selama berjam-jam.
    log.error({ err: err.message }, 'Route check gagal -> is_user=false');
    reply(false);
  }
}

// ---------- 2. Inbound: teruskan ke webhook e-learning (payload ala-Fonnte) ----------
async function handleInbound(msg) {
  if (!msg.phone_number) {
    log.warn({ from: msg.from }, 'Inbound tanpa phone_number — TIDAK diteruskan');
    client.publish(T.outbound, JSON.stringify({
      to: msg.from,
      text: 'Maaf, nomor WhatsApp Anda tidak terdeteksi sistem sehingga pesan belum bisa diproses. Silakan coba lagi nanti.',
      request_id: `bridge-nophone-${Date.now()}`
    }), { qos: 1 });
    return;
  }

  // PENTING: tanpa field `from`. wa_webhook.php memakai isset($data['from'])
  // untuk mendeteksi Whacenter; tanpa field itu, payload masuk cabang Fonnte.
  const payload = {
    device: CFG.deviceNumber,
    sender: msg.phone_number,
    pengirim: msg.phone_number,
    message: msg.text,
    pesan: msg.text,
    name: msg.push_name || 'Siswa',
    pushname: msg.push_name || 'Siswa',
    type: 'text',
    isgroup: false
  };

  try {
    const { httpStatus, text } = await postJson(withToken(CFG.webhookUrl), payload, CFG.webhookTimeout);
    // Webhook menerima pesannya = nomor ini memang dilayani e-learning.
    if (httpStatus === 200) cacheSet(msg.phone_number, true);
    log.info(
      { phone: msg.phone_number, httpStatus, resp: (text || '').slice(0, 120) },
      'Inbound diteruskan ke webhook e-learning'
    );
  } catch (err) {
    log.error({ err: err.message, phone: msg.phone_number }, 'Gagal meneruskan inbound');
  }
}

// ---------- 3. HTTP /send: dipanggil kirim_wa() di VPS ----------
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
    const requestId = `el-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const timer = setTimeout(() => {
      pendingAcks.delete(requestId);
      // Tidak ada ack dalam batas waktu — anggap masih diproses (antrean gateway
      // bisa menunda karena delay/rate-limit). Laporkan sukses agar aplikasi
      // tidak mengirim ulang dan menyebabkan pesan ganda.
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

const server = http.createServer(async (req, res) => {
  const respond = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };

  if (req.method === 'GET' && req.url === '/health') {
    return respond(200, { ok: true, mqtt: client.connected, cache: routeCache.size });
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
    // sent|queued = sukses. 'queued' berarti gateway menahan karena rate-limit
    // dan akan mengirim sendiri; melaporkannya gagal akan memicu pengiriman ganda.
    const ok = ack.status === 'sent' || ack.status === 'queued';
    log.info({ target, status: ack.status, reason: ack.reason }, '/send selesai');
    return respond(200, {
      status: ok,
      detail: `${ack.status}${ack.reason ? ':' + ack.reason : ''} via wa-gateway`
    });
  }

  respond(404, { status: false, detail: 'not found' });
});

server.listen(CFG.httpPort, CFG.httpHost, () => {
  log.info({ host: CFG.httpHost, port: CFG.httpPort }, 'HTTP server siap (hanya via Tailscale)');
});

process.on('SIGINT', () => {
  log.info('Shutdown...');
  server.close();
  client.end(false, {}, () => process.exit(0));
});
