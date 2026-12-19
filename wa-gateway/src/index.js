const fs = require('fs');
const path = require('path');
const pino = require('pino');
const config = require('./config');
const { initDb } = require('./db/connection');
const { setDefaultAccount, logMessage } = require('./db/messageLog');
const { createMqttClient } = require('./mqtt/client');
const { createPublishers } = require('./mqtt/publishers');
const { createMediaStore } = require('./media/store');
const { createAccountUnit } = require('./account');
const { createAccountRegistry, digits } = require('./accounts');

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

  // 3. Unit akun WhatsApp. Akun bawaan (ACCOUNT_ID, AUTH_DIR) selalu berjalan
  //    dan tetap memakai topik lama wa/gateway/status & wa/gateway/qr. Akun
  //    tambahan dari accounts.json (multi-nomor), dimuat ulang tanpa restart.
  const registry = createAccountRegistry({ file: config.accountsFile, defaultAccountId: config.accountId, log });
  const units = new Map(); // accountId -> unit
  const statusOf = new Map(); // accountId -> { status, extra }
  const ownIds = new Map(); // accountId -> { jid, lid } soket yang tersambung

  function isOwnNumber(msg) {
    for (const id of ownIds.values()) {
      if (msg.from && (msg.from === id.jid || msg.from === id.lid)) return true;
    }
    const d = digits(msg.phone_number);
    if (!d) return false;
    if (registry.phones().includes(d)) return true;
    for (const id of ownIds.values()) if (id.jid && digits(id.jid.split('@')[0]) === d) return true;
    return false;
  }

  function makeUnit(accountId, authDir, { isDefault }) {
    const ulog = isDefault ? log : log.child({ account: accountId });
    const unit = createAccountUnit({
      config,
      accountId,
      authDir,
      publishers,
      mediaStore,
      log: ulog,
      ownsApp: (name) => registry.accountOfApp(name) === accountId,
      isOwnNumber,
      onIdentity: (id) => ownIds.set(accountId, id),
      failWhenLoggedOut: !isDefault,
      onStatus: (status, extra) => {
        statusOf.set(accountId, { status, extra });
        if (isDefault) publishers.status(status, extra);
        publishers.accountStatus(accountId, status, extra);
      },
      onQr: (qr) => {
        if (isDefault) publishers.qr(qr);
        publishers.accountQr(accountId, qr);
      }
    });
    units.set(accountId, unit);
    return unit;
  }

  makeUnit(config.accountId, config.authDir, { isDefault: true });

  /** Samakan unit yang berjalan dengan accounts.json: jalankan yang baru, hentikan yang hilang/nonaktif. */
  function syncUnits() {
    const want = new Set(registry.runnable().map((a) => a.id));
    for (const [id, unit] of units) {
      if (id === config.accountId || want.has(id)) continue;
      log.info({ account: id }, 'Akun dihentikan (dihapus atau tidak aktif di accounts.json)');
      unit.stop('account_offline');
      units.delete(id);
      ownIds.delete(id);
      statusOf.set(id, { status: 'stopped' });
      publishers.accountStatus(id, 'stopped');
    }
    for (const id of want) {
      if (units.has(id)) continue;
      log.info({ account: id }, 'Akun dijalankan');
      makeUnit(id, path.join(config.authAccountsDir, id), { isDefault: false }).start();
    }
  }

  // 4. Wiring MQTT -> gateway
  mqttClient.setHandlers({
    onOutbound(appName, payload) {
      if (!config.apps.includes(appName)) {
        log.warn({ appName }, 'Outbound dari app tak terdaftar — diabaikan');
        return;
      }
      const accountId = registry.accountForOutbound(appName, payload && payload.client_id);
      const unit = units.get(accountId);
      if (!unit) {
        // Nomor app ini tercatat tapi tidak berjalan (pending/disabled/logged_out):
        // gagal, TIDAK dialihkan ke nomor bawaan.
        log.warn({ appName, account: accountId }, 'Nomor app tidak aktif — pesan gagal');
        logMessage({
          direction: 'outbound', phone: String((payload && payload.to) || ''), app: appName,
          status: 'failed:account_offline', clientId: payload && payload.client_id, account: accountId
        });
        publishers.outboundAck(appName, {
          request_id: payload && payload.request_id, status: 'failed', reason: 'account_offline'
        });
        return;
      }
      unit.handleOutbound(appName, payload);
    },
    onRouteReply(appName, payload) {
      // request_id unik per unit; unit yang tidak mengenalinya mengabaikan.
      for (const u of units.values()) u.handleRouteReply(appName, payload);
    }
  });

  // 5. Status & heartbeat (aturan monitoring bagian 7)
  setInterval(() => {
    const def = statusOf.get(config.accountId) || { status: 'offline' };
    publishers.status(def.status, { heartbeat: true });
    for (const id of units.keys()) {
      const st = statusOf.get(id) || { status: 'offline' };
      publishers.accountStatus(id, st.status, { heartbeat: true });
    }
  }, config.heartbeatMs);

  // 6. WhatsApp (Baileys): akun bawaan dulu, lalu akun dari accounts.json
  units.get(config.accountId).start();
  syncUnits();
  registry.watch(syncUnits);

  // 7. Daftar app (REGISTERED_APPS dll.) dimuat ulang saat .env berubah,
  //    supaya menambah app tidak perlu restart yang memutus semua nomor.
  const envFile = path.resolve('.env');
  fs.watchFile(envFile, { interval: 2000 }, (cur, prev) => {
    if (cur.mtimeMs === prev.mtimeMs) return;
    if (config.reloadApps(envFile)) log.info({ apps: config.apps }, 'Daftar app dimuat ulang dari .env');
  });

  process.on('SIGINT', async () => {
    log.info('Shutdown...');
    publishers.status('offline', { reason: 'shutdown' });
    for (const id of units.keys()) publishers.accountStatus(id, 'offline', { reason: 'shutdown' });
    await mqttClient.end();
    process.exit(0);
  });
}

main();
