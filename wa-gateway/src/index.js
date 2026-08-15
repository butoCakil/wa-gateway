const pino = require('pino');
const config = require('./config');
const { initDb } = require('./db/connection');
const { createMqttClient } = require('./mqtt/client');
const { createPublishers } = require('./mqtt/publishers');
const { createSessionStore } = require('./routing/sessionStore');
const { createLimiter } = require('./rateLimit/limiter');
const { createOutboundQueue } = require('./outbound/queue');
const { createRouter } = require('./routing/autoDetect');
const { startBaileys } = require('./baileys/connection');

const log = pino({
  level: process.env.LOG_LEVEL || 'info',
  transport: process.stdout.isTTY
    ? { target: 'pino-pretty', options: { translateTime: 'SYS:HH:MM:ss' } }
    : undefined
});

function main() {
  // 1. Database
  initDb(config.dbPath);
  log.info({ dbPath: config.dbPath }, 'SQLite siap');

  // 2. MQTT (broker existing di X200MA)
  const mqttClient = createMqttClient(config, log);
  const publishers = createPublishers(mqttClient);

  // 3. Komponen inti
  const sessionStore = createSessionStore({ ttlMinutes: config.sessionTtlMinutes });
  const limiter = createLimiter({
    perMinute: config.rateLimitPerMinute,
    warmupDailyLimit: config.warmupDailyLimit
  });
  const outbound = createOutboundQueue({ config, publishers, limiter, log });
  const router = createRouter({
    config,
    publishers,
    sessionStore,
    sendSystemMessage: (to, text) => outbound.sendSystem(to, text),
    log
  });

  // 4. Wiring MQTT -> gateway
  mqttClient.setHandlers({
    onOutbound(appName, payload) {
      if (!config.apps.includes(appName)) {
        log.warn({ appName }, 'Outbound dari app tak terdaftar — diabaikan');
        return;
      }
      if (!payload || !payload.to || !payload.text) {
        publishers.outboundAck(appName, {
          request_id: payload && payload.request_id,
          status: 'failed',
          reason: 'invalid_payload'
        });
        return;
      }
      outbound.enqueue({
        app: appName,
        to: payload.to,
        text: payload.text,
        request_id: payload.request_id
      });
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
