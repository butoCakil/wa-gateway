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
const crypto = require('crypto');
const { getDb } = require('./db/connection');
const { rememberIdentity, lookupPhone } = require('./db/identityMap');
const regFiles = require('./registration/files');
const { createRegistrationStore } = require('./registration/store');
const { createRegistration } = require('./registration/engine');
const { checkPublicHttpsUrl } = require('./registration/urlGuard');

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

  // Pendaftaran nomor mitra lewat chat. Dibuat sebelum unit supaya pesan masuk
  // di nomor default bisa diperiksa lebih dulu (preRoute). Semua yang butuh
  // unit diakses lewat closure karena unit dibuat sesudahnya.
  const envFilePath = path.resolve('.env');
  const regCfg = { ...config.registration, accountsFile: config.accountsFile, defaultAccountId: config.accountId, envFile: envFilePath };
  const defaultUnit = () => units.get(config.accountId);

  function usageToday(accountId) {
    const off = config.dayUtcOffsetHours * 3600e3;
    const start = Math.floor((Date.now() + off) / 86400e3) * 86400e3 - off;
    const since = new Date(start).toISOString().replace('T', ' ').slice(0, 19);
    const r = getDb().prepare(
      `SELECT SUM(direction='outbound' AND status='sent') terkirim,
              SUM(direction='outbound' AND status LIKE 'failed%') gagal,
              SUM(direction='inbound') masuk
         FROM message_log WHERE account_id = ? AND created_at >= ?`
    ).get(accountId, since);
    return { terkirim: r.terkirim || 0, gagal: r.gagal || 0, masuk: r.masuk || 0 };
  }

  const registration = createRegistration({
    store: createRegistrationStore(),
    files: regFiles,
    registry,
    cfg: regCfg,
    log: log.child({ modul: 'pendaftaran' }),
    send: (to, text, onDone) => defaultUnit().sendSystem(to, text, onDone),
    resolveJid: (to) => defaultUnit().resolveJid(to),
    phoneOf: (msg) => {
      let phone = msg.phone_number || null;
      if (phone) rememberIdentity(msg.from, phone, msg.push_name);
      else {
        phone = lookupPhone(msg.from);
        if (msg.push_name) rememberIdentity(msg.from, null, msg.push_name);
      }
      return phone ? regFiles.normalisasiNomor(phone) : null;
    },
    defaultNumber: () => {
      const id = ownIds.get(config.accountId);
      return id && id.jid ? digits(id.jid.split('@')[0]) : null;
    },
    urlCheck: (u) => checkPublicHttpsUrl(u),
    appExists: (name) => config.apps.includes(name),
    statusOf: (id) => statusOf.get(id),
    usageToday,
    applyAccounts: () => { registry.reload(); syncUnits(); },
    requestPairing: async (accountId, phone) => {
      const unit = units.get(accountId);
      if (!unit) throw new Error('unit_belum_berjalan');
      return unit.requestPairingCode(phone);
    },
    wipeAuth: (accountId) => {
      if (!/^[a-z0-9][a-z0-9_-]{1,31}$/.test(accountId) || accountId === config.accountId) return;
      fs.rmSync(path.join(config.authAccountsDir, accountId), { recursive: true, force: true });
    },
    reloadApps: () => config.reloadApps(envFilePath),
    retryMs: Number(process.env.REG_RETRY_MS) || 60 * 1000,
    random: (n) => crypto.randomInt(n),
    now: () => Date.now()
  });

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
      preRoute: isDefault ? (msg) => registration.handle(msg) : null,
      onStatus: (status, extra) => {
        statusOf.set(accountId, { status, extra });
        if (isDefault) publishers.status(status, extra);
        publishers.accountStatus(accountId, status, extra);
        if (!isDefault) registration.onAccountStatus(accountId, status, extra);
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

  // 8. Pendaftaran nomor mitra: keputusan dari panel + pembersihan wawancara menggantung.
  if (config.registration.enabled) {
    log.info({ admin: registry.admin().phone ? 'diatur' : 'BELUM diatur', clientsFile: config.registration.clientsFile || 'BELUM diatur' },
      'Pendaftaran nomor lewat chat AKTIF');
    let decisionBusy = Promise.resolve();
    const runDecisions = () => {
      decisionBusy = decisionBusy.then(async () => {
        for (const dec of regFiles.readDecisions(config.registration.decisionsFile)) await registration.applyDecision(dec);
      }).catch((err) => log.error({ err: err.message }, 'Keputusan pendaftaran dari panel gagal diproses'));
    };
    fs.watchFile(config.registration.decisionsFile, { interval: 2000 }, (cur, prev) => {
      if (cur.mtimeMs !== prev.mtimeMs) runDecisions();
    });
    runDecisions();
    setInterval(() => registration.sweep(), 60 * 1000).unref();
  }

  process.on('SIGINT', async () => {
    log.info('Shutdown...');
    publishers.status('offline', { reason: 'shutdown' });
    for (const id of units.keys()) publishers.accountStatus(id, 'offline', { reason: 'shutdown' });
    await mqttClient.end();
    process.exit(0);
  });
}

main();
