const pino = require('pino');
const config = require('./config');
const { initDb } = require('./db/connection');
const { setDefaultAccount } = require('./db/messageLog');
const { createMqttClient } = require('./mqtt/client');
const { createPublishers } = require('./mqtt/publishers');
const { createMediaStore } = require('./media/store');
const { createAccountUnit } = require('./account');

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

  // 3. Unit akun WhatsApp. Tahap 2 multi-nomor: masih satu unit (ACCOUNT_ID,
  //    folder AUTH_DIR) — perilaku sama persis dengan sebelumnya.
  let currentStatus = 'offline';
  const setStatus = (status, extra) => {
    currentStatus = status;
    publishers.status(status, extra);
  };
  const units = [
    createAccountUnit({
      config,
      accountId: config.accountId,
      authDir: config.authDir,
      publishers,
      mediaStore,
      log,
      onStatus: setStatus,
      onQr: (qr) => publishers.qr(qr)
    })
  ];
  const defaultUnit = units[0];

  /** Unit akun yang melayani sebuah app. Tahap 2: selalu akun bawaan. */
  function unitForApp(_appName, _clientId) {
    return defaultUnit;
  }

  // 4. Wiring MQTT -> gateway
  mqttClient.setHandlers({
    onOutbound(appName, payload) {
      if (!config.apps.includes(appName)) {
        log.warn({ appName }, 'Outbound dari app tak terdaftar — diabaikan');
        return;
      }
      unitForApp(appName, payload && payload.client_id).handleOutbound(appName, payload);
    },
    onRouteReply(appName, payload) {
      // request_id unik per unit; unit yang tidak mengenalinya mengabaikan.
      for (const u of units) u.handleRouteReply(appName, payload);
    }
  });

  // 5. Status & heartbeat (aturan monitoring bagian 7)
  setInterval(() => publishers.status(currentStatus, { heartbeat: true }), config.heartbeatMs);

  // 6. WhatsApp (Baileys)
  for (const u of units) u.start();

  process.on('SIGINT', async () => {
    log.info('Shutdown...');
    publishers.status('offline', { reason: 'shutdown' });
    await mqttClient.end();
    process.exit(0);
  });
}

main();
