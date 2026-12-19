const { createSessionStore } = require('./routing/sessionStore');
const { createLimiter } = require('./rateLimit/limiter');
const { createOutboundQueue } = require('./outbound/queue');
const { createHoldQueue } = require('./routing/holdQueue');
const { createRouter } = require('./routing/autoDetect');
const { startBaileys } = require('./baileys/connection');
const { isValidId } = require('./media/store');
const { logMessage } = require('./db/messageLog');

/**
 * Satu "unit akun" = satu nomor WhatsApp beserta semua komponen yang
 * melekat padanya: soket Baileys, antrean kirim, pembatas (rate limit &
 * batas harian), sesi routing, dan pesan tertahan.
 *
 * Multi-nomor (Des 2026): unit akun bawaan (ACCOUNT_ID, AUTH_DIR) selalu
 * berjalan; unit lain dibuat dari accounts.json (lihat accounts.js).
 * Setiap unit hanya melihat app miliknya (`ownsApp`), jadi menu /app,
 * route query, dan penerusan pesan masuk dibatasi pada app nomor itu.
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
 * @param {(name:string) => boolean} [p.ownsApp]   - app milik akun ini (bawaan: semua)
 * @param {(msg:object) => boolean} [p.isOwnNumber] - pesan dari nomor gateway sendiri?
 * @param {(id:{jid:string|null, lid:string|null}) => void} [p.onIdentity] - identitas soket saat tersambung
 * @param {boolean} [p.failWhenLoggedOut] - logout => pesan gagal `account_offline` (akun mitra)
 * @param {(msg:object) => boolean} [p.preRoute] - dipanggil sebelum filter nomor sendiri & routing;
 *        true = pesan sudah ditangani (mis. perintah pendaftaran nomor), tidak di-route lagi
 */
function createAccountUnit({
  config: sharedConfig, accountId, authDir, publishers, mediaStore, log: baseLog,
  onStatus, onQr, ownsApp = () => true, isOwnNumber = () => false, onIdentity = () => {},
  failWhenLoggedOut = false, preRoute = null
}) {
  // Salinan config dengan identitas akun ini. Fungsi di config (appLabel,
  // isHiddenFromMenu, matchRoutePattern) tidak memakai `this`, jadi aman disalin.
  // `apps` dihitung setiap kali dibaca: daftar app bisa dimuat ulang tanpa restart.
  const config = { ...sharedConfig, accountId, authDir };
  Object.defineProperty(config, 'apps', {
    get: () => sharedConfig.apps.filter((a) => ownsApp(a)),
    enumerable: true
  });
  const log = baseLog;
  let state = 'offline';
  let baileys = null;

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
    if (outbound.isOffline()) {
      // Nomor logout/dinonaktifkan: gagal segera, tidak ditahan, tidak dialihkan.
      publishers.outboundAck(appName, { request_id: payload.request_id, status: 'failed', reason: 'account_offline' });
      logMessage({
        direction: 'outbound', phone: String(payload.to), app: appName,
        status: 'failed:account_offline', clientId: payload.client_id, account: accountId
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

  function setState(status, extra) {
    state = status;
    if (failWhenLoggedOut && status === 'offline' && extra && extra.reason === 'logged-out') {
      outbound.setOffline('account_offline');
    }
    onStatus(status, extra);
  }

  /** Identitas soket sendiri: "628xx:12@s.whatsapp.net" -> "628xx@s.whatsapp.net", sama untuk @lid. */
  function bareJid(j) {
    if (!j) return null;
    const [user, server] = String(j).split('@');
    return server ? `${user.split(':')[0]}@${server}` : null;
  }

  function start() {
    baileys = startBaileys({
      config,
      log,
      onStatus: setState,
      onQr,
      onSocketReady: (sock) => {
        const u = sock.user || {};
        onIdentity({ jid: bareJid(u.id), lid: bareJid(u.lid) });
        outbound.setSocket(sock);
      },
      onSocketDown: () => outbound.clearSocket(),
      mediaStore,
      onMessage: (msg) => {
        if (preRoute && preRoute(msg)) {
          // Dicatat sebagai pesan masuk: aturan no_inbound_history mengandalkan riwayat ini
          // (pendaftar/admin harus bisa dibalas gateway).
          logMessage({ direction: 'inbound', phone: msg.from, app: null, status: 'registration', account: accountId });
          return;
        }
        // Pesan dari nomor gateway lain (akun sendiri) diabaikan supaya tidak berputar.
        if (isOwnNumber(msg)) {
          log.debug({ from: msg.from }, 'Pesan dari nomor gateway sendiri — diabaikan');
          return;
        }
        router.handleInbound(msg).catch((err) =>
          log.error({ err: err.message }, 'handleInbound error')
        );
      }
    });
  }

  /** Hentikan unit (akun dinonaktifkan/dihapus). Sesi tetap tersimpan; pesan berikutnya gagal. */
  function stop(reason = 'account_offline') {
    if (baileys) baileys.stop();
    baileys = null;
    hold.stop();
    outbound.setOffline(reason);
    state = 'stopped';
  }

  return {
    accountId,
    start,
    stop,
    handleOutbound,
    handleRouteReply,
    getState: () => state,
    /** Kode tautan untuk menautkan nomor akun ini (lihat connection.js). */
    requestPairingCode: (phone) => {
      if (!baileys) return Promise.reject(new Error('unit_stopped'));
      return baileys.requestPairingCode(phone);
    },
    /** Kirim pesan sistem lewat antrean akun ini (onDone dipanggil dengan 'sent' | 'failed:<alasan>'). */
    sendSystem: (to, text, onDone) => outbound.enqueue({ to, text, system: true, onDone }),
    resolveJid: (to) => outbound.resolveJid(to)
  };
}

module.exports = { createAccountUnit };
