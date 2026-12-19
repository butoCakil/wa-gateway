const pino = require('pino');
const config = require('./config');
const { initDb } = require('./db/connection');
const { setDefaultAccount } = require('./db/messageLog');
const { createMqttClient } = require('./mqtt/client');
const { createPublishers } = require('./mqtt/publishers');
const { createSessionStore } = require('./routing/sessionStore');
const { createLimiter } = require('./rateLimit/limiter');
const { createOutboundQueue } = require('./outbound/queue');
const { createHoldQueue } = require('./routing/holdQueue');
const { createRouter } = require('./routing/autoDetect');
const { startBaileys } = require('./baileys/connection');
const { createMediaStore, isValidId } = require('./media/store');

const log = pino({
  level: process.env.LOG_LEVEL || 'info',
  transport: process.stdout.isTTY
    ? { target: 'pino-pretty', options: { translateTime: 'SYS:HH:MM:ss' } }
    : undefined
});

function main() {
  // 1. Database
  initDb(config.dbPath, { accountId: config.accountId });
  setDefaultAccount(config.accountId);
  log.info({ dbPath: config.dbPath, accountId: config.accountId }, 'SQLite siap');

  // 1b. Folder media bersama (dipakai juga oleh wa-api)
  const mediaStore = createMediaStore(config.mediaDir);
  log.info({ mediaDir: config.mediaDir }, 'Folder media siap');

  // 2. MQTT (broker existing di X200MA)
  const mqttClient = createMqttClient(config, log);
  const publishers = createPublishers(mqttClient);

  // 3. Komponen inti
  const sessionStore = createSessionStore({ ttlMinutes: config.sessionTtlMinutes, accountId: config.accountId });
  const limiter = createLimiter({
    perMinute: config.rateLimitPerMinute,
    warmupDailyLimit: config.warmupDailyLimit,
    dayUtcOffsetHours: config.dayUtcOffsetHours,
    accountId: config.accountId
  });
  const outbound = createOutboundQueue({ config, publishers, limiter, log, mediaStore });
  // router <-> holdQueue saling memanggil; dirakit dengan closure.
  let hold = null;
  const router = createRouter({
    config,
    publishers,
    sessionStore,
    sendSystemMessage: (to, text) => outbound.sendSystem(to, text),
    getHold: () => hold,
    log
  });
  hold = createHoldQueue({
    config,
    sessionStore,
    outbound,
    publishers,
    isRecentlyForwarded: (jid, app) => router.recentlyForwarded(jid, app),
    log
  });
  hold.start();

  /**
   * Identitas sesi pengirim. Semua klien wa-api memakai topik `api`, jadi wa-api
   * menyertakan `client_id`; klien ber-webhook terdaftar sebagai `api/<id>`.
   * Mengembalikan null bila tidak bisa dipetakan ke app yang bisa dituju
   * (pesan lalu dikirim langsung, tanpa penahanan).
   */
  function resolveSessionApp(appName, clientId) {
    const nama = clientId ? `${appName}/${clientId}` : appName;
    return config.apps.includes(nama) && !config.isHiddenFromMenu(nama) ? nama : null;
  }

  /**
   * Validasi field `media` pada pesan keluar. Hanya ID berkas yang diterima
   * (bukan path / URL): berkasnya harus sudah ada di MEDIA_DIR/outbound/.
   * @returns {{type:string,id:string,mimetype:string|null,filename:string|null}|null}
   */
  function normalizeMedia(m) {
    if (!m || typeof m !== 'object') return null;
    if (m.type !== 'image' && m.type !== 'document') return null;
    if (!isValidId(m.id)) return null;
    return {
      type: m.type,
      id: m.id,
      mimetype: typeof m.mimetype === 'string' ? m.mimetype : null,
      filename: typeof m.filename === 'string' ? m.filename.slice(0, 200) : null
    };
  }

  // 4. Wiring MQTT -> gateway
  mqttClient.setHandlers({
    onOutbound(appName, payload) {
      if (!config.apps.includes(appName)) {
        log.warn({ appName }, 'Outbound dari app tak terdaftar — diabaikan');
        return;
      }
      const media = payload ? normalizeMedia(payload.media) : null;
      const mediaInvalid = payload && payload.media != null && !media;
      if (!payload || !payload.to || (!payload.text && !media) || mediaInvalid) {
        publishers.outboundAck(appName, {
          request_id: payload && payload.request_id,
          status: 'failed',
          reason: mediaInvalid ? 'invalid_media' : 'invalid_payload'
        });
        return;
      }
      const sessionApp = resolveSessionApp(appName, payload.client_id);
      const jid = outbound.resolveJid(payload.to);
      // Nomor baru: pembalas pertama mengklaim sesi (sebelum keputusan tahan).
      if (jid && sessionApp) router.claimBroadcast(jid, sessionApp);

      const hasil = hold.handlePush({
        app: appName,
        sessionApp,
        clientId: typeof payload.client_id === 'string' ? payload.client_id : undefined,
        to: payload.to,
        text: payload.text || '',
        media: media || undefined,
        request_id: payload.request_id,
        urgent: payload.urgent === true
      });
      // Pesan yang benar-benar dikirim = app sudah menjawab; batalkan pengawas "tanpa balasan".
      if (jid && hasil === 'direct') router.noteAppResponded(jid);
    },
    onRouteReply(appName, payload) {
      router.handleRouteReply(appName, payload);
    }
  });

  // 5. Status & heartbeat (aturan monitoring bagian 7)
  let currentStatus = 'offline';
  const setStatus = (status, extra) => {
    currentStatus = status;
    publishers.status(status, extra);
  };
  setInterval(() => publishers.status(currentStatus, { heartbeat: true }), config.heartbeatMs);

  // 6. WhatsApp (Baileys)
  startBaileys({
    config,
    log,
    onStatus: setStatus,
    onQr: (qr) => publishers.qr(qr),
    onSocketReady: (sock) => outbound.setSocket(sock),
    onSocketDown: () => outbound.clearSocket(),
    mediaStore,
    onMessage: (msg) => {
      router.handleInbound(msg).catch((err) =>
        log.error({ err: err.message }, 'handleInbound error')
      );
    }
  });

  process.on('SIGINT', async () => {
    log.info('Shutdown...');
    publishers.status('offline', { reason: 'shutdown' });
    await mqttClient.end();
    process.exit(0);
  });
}

main();
