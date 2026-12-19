const { createSessionStore } = require('./routing/sessionStore');
const { createLimiter } = require('./rateLimit/limiter');
const { createOutboundQueue } = require('./outbound/queue');
const { createHoldQueue } = require('./routing/holdQueue');
const { createRouter } = require('./routing/autoDetect');
const { startBaileys } = require('./baileys/connection');
const { isValidId } = require('./media/store');

/**
 * Satu "unit akun" = satu nomor WhatsApp beserta semua komponen yang
 * melekat padanya: soket Baileys, antrean kirim, pembatas (rate limit &
 * batas harian), sesi routing, dan pesan tertahan.
 *
 * Multi-nomor tahap 2 (Des 2026): seluruh isi main() lama dipindah ke sini
 * tanpa mengubah perilaku. Proses masih menjalankan SATU unit (ACCOUNT_ID,
 * folder AUTH_DIR). Tahap 3 menambah unit lain dari accounts.json.
 *
 * @param {object} p
 * @param {object} p.config      - config bersama
 * @param {string} p.accountId   - id akun (mis. 'default')
 * @param {string} p.authDir     - folder sesi Baileys akun ini
 * @param {object} p.publishers  - publisher MQTT bersama
 * @param {object} p.mediaStore
 * @param {object} p.log
 * @param {(status:string, extra?:object) => void} p.onStatus - status koneksi akun
 * @param {(qr:string|null) => void} [p.onQr]
 */
function createAccountUnit({ config: sharedConfig, accountId, authDir, publishers, mediaStore, log: baseLog, onStatus, onQr }) {
  // Salinan config dengan identitas akun ini. Fungsi di config (appLabel,
  // isHiddenFromMenu, matchRoutePattern) tidak memakai `this`, jadi aman disalin.
  const config = { ...sharedConfig, accountId, authDir };
  const log = baseLog;

  const sessionStore = createSessionStore({ ttlMinutes: config.sessionTtlMinutes, accountId });
  const limiter = createLimiter({
    perMinute: config.rateLimitPerMinute,
    warmupDailyLimit: config.warmupDailyLimit,
    dayUtcOffsetHours: config.dayUtcOffsetHours,
    accountId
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

  /** Pesan keluar dari app (topik wa/outbound/<app>) yang ditujukan ke akun ini. */
  function handleOutbound(appName, payload) {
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
  }

  function handleRouteReply(appName, payload) {
    router.handleRouteReply(appName, payload);
  }

  function start() {
    startBaileys({
      config,
      log,
      onStatus,
      onQr,
      onSocketReady: (sock) => outbound.setSocket(sock),
      onSocketDown: () => outbound.clearSocket(),
      mediaStore,
      onMessage: (msg) => {
        router.handleInbound(msg).catch((err) =>
          log.error({ err: err.message }, 'handleInbound error')
        );
      }
    });
  }

  return { accountId, start, handleOutbound, handleRouteReply };
}

module.exports = { createAccountUnit };
