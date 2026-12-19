const crypto = require('crypto');
const { logMessage } = require('../db/messageLog');
const { rememberIdentity, lookupPhone } = require('../db/identityMap');

/**
 * Auto-detect flow — implementasi desain bagian 5, dengan penyesuaian hasil
 * pengujian nyata (Agu 2026) dan revisi routing multi-layanan (Nov 2026).
 *
 * A. PENANGANAN LID
 *    WhatsApp mengirim `key.remoteJid` berformat LID yang menyembunyikan nomor.
 *    Setiap payload ke app menyertakan DUA identifier:
 *      - `from`         : LID/JID — identifier teknis, WAJIB dipakai app saat membalas
 *      - `phone_number` : nomor telepon asli (digit) atau null
 *
 * B. MENU PILIHAN TIDAK BOLEH MENJEBAK USER
 *    Menu punya TTL sendiri dan dibatalkan setelah N jawaban tidak valid.
 *
 * C. [REVISI NOV 2026] SESI MENETAP
 *    Sesi tidak kedaluwarsa (SESSION_TTL_MINUTES=0). Sesi berpindah bila:
 *      1. pengguna mengetik /app,
 *      2. pesan pengguna cocok pola klaim (ROUTE_PATTERNS_JSON, mis. kode
 *         registrasi superApp `TE-123456`) -> langsung ke app itu, atau
 *      3. app lain mengirim pesan dan sesi sekarang sudah tidak aktif
 *         (lihat holdQueue.js — pesan ditahan, tidak pernah dibuang).
 *
 * D. [REVISI NOV 2026] PESAN TANPA BALASAN
 *    Pesan yang diteruskan ke app ditahan di `awaitingReply`. Bila tidak ada
 *    pesan keluar dari app terkait dalam REPLY_WAIT_SECONDS, menu /app dikirim.
 *    Pesan yang ditahan diteruskan otomatis setelah pengguna memilih app.
 *
 * E. [REVISI NOV 2026] NOMOR BARU (tidak dikenali app mana pun)
 *    Pesan diteruskan ke SEMUA app yang bisa menerima. App pertama yang
 *    mengirim balasan dalam BROADCAST_CLAIM_SECONDS menjadi sesinya.
 *
 * Catatan: state menu / awaitingReply / broadcasts in-memory — kalau gateway
 * restart, pengguna cukup mengirim pesan lagi.
 */
function createRouter({ config, publishers, sessionStore, sendSystemMessage, getHold, log }) {
  const pendingQueries = new Map(); // request_id -> { phone, message, yes:[], queried:Set, answered:Set, timer }
  const pendingChoices = new Map(); // from(LID) -> { apps:[], messages:[], expiresAt, invalidCount, noRearm }
  const awaitingReply = new Map();  // from(LID) -> { messages:[], timer }
  const broadcasts = new Map();     // from(LID) -> { until, claimed }
  const forwardedAt = new Map();    // from(LID) -> Map(app -> epoch ms terakhir diteruskan)

  const replyWaitMs = Math.round((config.replyWaitSeconds || 0) * 1000);
  const broadcastClaimMs = Math.round((config.broadcastClaimSeconds || 0) * 1000);
  const MAX_HELD_MESSAGES = 5;
  const replyWindowMs = config.replyWindowMinutes * 60 * 1000;

  const hold = () => (getHold ? getHold() : null);

  function markForwarded(from, app) {
    let m = forwardedAt.get(from);
    if (!m) {
      m = new Map();
      forwardedAt.set(from, m);
    }
    m.set(app, Date.now());
  }

  /** Apakah pesan dari `app` ke `from` kemungkinan BALASAN (pesan pengguna baru diteruskan ke app itu)? */
  function recentlyForwarded(from, app) {
    const m = forwardedAt.get(from);
    const t = m && m.get(app);
    return !!t && Date.now() - t < replyWindowMs;
  }

  /** Teruskan pesan pengguna ke sebuah app, catat sebagai kandidat balasan, dan pasang pengawas balasan. */
  function forward(app, msg, { arm = true } = {}) {
    publishers.inboundApp(app, msg);
    // Catat tujuan pesan masuk untuk statistik per aplikasi di panel. Memakai direction
    // 'forward' (bukan 'inbound') supaya hitungan pesan masuk dan aturan "nomor pernah
    // mengirim pesan" tidak berubah. Gagal mencatat tidak boleh menghalangi penerusan.
    try { logMessage({ direction: 'forward', phone: msg.from, app, status: 'forwarded', account: config.accountId }); } catch (e) { log.warn({ err: e.message }, 'Gagal mencatat penerusan'); }
    markForwarded(msg.from, app);
    if (arm) armReply(msg.from, msg);
  }

  function menuText(apps, judul) {
    const lines = apps.map((a, i) => `${i + 1}) ${config.appLabel(a)}`).join('\n');
    const head = judul || 'Pesan ini untuk aplikasi apa?';
    return `${head}\n${lines}\nBalas dengan angka pilihannya.`;
  }

  /**
   * Perintah untuk berpindah aplikasi. Awalan garis miring dipilih karena tidak
   * dipakai aplikasi mana pun (kitaCatat: teks natural; AdaptLearn: "menu", "batal").
   */
  const SWITCH_COMMANDS = ['/app', '/aplikasi', '/ganti'];

  /** Daftar app yang layak ditawarkan / dituju (tidak termasuk yang disembunyikan, mis. `api`). */
  function appsTampil(daftar) {
    return daftar.filter((a) => !config.isHiddenFromMenu(a));
  }

  const routable = () => appsTampil(config.apps);

  function isSwitchCommand(text) {
    return SWITCH_COMMANDS.includes(String(text || '').trim().toLowerCase());
  }

  /** Lengkapi phone_number dari identity_map bila pesan tidak membawanya. */
  function enrich(msg) {
    let phone = msg.phone_number || null;
    if (phone) {
      rememberIdentity(msg.from, phone, msg.push_name);
    } else {
      phone = lookupPhone(msg.from);
      if (msg.push_name) rememberIdentity(msg.from, null, msg.push_name);
    }
    return { ...msg, phone_number: phone };
  }

  // ---------- D. Pesan tanpa balasan ----------

  /** Tahan pesan sampai ada balasan dari app; kalau tidak, kirim menu setelah jeda. */
  function armReply(from, msg) {
    if (replyWaitMs <= 0) return;
    // Pesan media (foto/dokumen) tidak diawasi: banyak app belum menangani media
    // dan sengaja tidak membalas, sehingga menu "belum mendapat balasan" hanya
    // membingungkan pengguna.
    if (msg && msg.media) return;
    const existing = awaitingReply.get(from);
    if (existing) {
      if (existing.messages.length < MAX_HELD_MESSAGES) existing.messages.push(msg);
      return;
    }
    const entry = { messages: [msg], timer: null };
    entry.timer = setTimeout(() => {
      onNoReply(from).catch((err) => log.error({ err: err.message }, 'onNoReply error'));
    }, replyWaitMs);
    awaitingReply.set(from, entry);
  }

  function clearAwaiting(from) {
    const e = awaitingReply.get(from);
    if (e) {
      clearTimeout(e.timer);
      awaitingReply.delete(from);
    }
  }

  /** Dipanggil index.js saat sebuah app menjawab pengguna ini (pesan keluar masuk antrian). */
  function noteAppResponded(from) {
    clearAwaiting(from);
  }

  async function onNoReply(from) {
    const e = awaitingReply.get(from);
    if (!e) return;
    awaitingReply.delete(from);
    if (pendingChoices.has(from)) return; // sudah ada menu yang menunggu jawaban

    const apps = routable();
    if (apps.length < 2) return; // tidak ada pilihan lain untuk ditawarkan

    pendingChoices.set(from, {
      apps,
      messages: e.messages,
      expiresAt: Date.now() + config.menuTtlMinutes * 60 * 1000,
      invalidCount: 0,
      noRearm: true // pesan yang diteruskan setelah menu ini tidak memicu menu lagi
    });
    log.info({ from, held: e.messages.length }, 'Tidak ada balasan — kirim menu pilihan aplikasi');
    await sendSystemMessage(
      from,
      menuText(apps, 'Pesan Anda belum mendapat balasan. Pesan ini untuk aplikasi apa?')
    );
  }

  // ---------- E. Klaim sesi oleh pembalas pertama (nomor baru) ----------

  /**
   * Dipanggil index.js SEBELUM pesan keluar dari sebuah app diproses holdQueue.
   * Selama jendela nomor baru, app pertama yang membalas menjadi sesi.
   * @returns {boolean} true bila app ini baru saja mengklaim sesi
   */
  function claimBroadcast(jid, app) {
    const b = broadcasts.get(jid);
    if (!b) return false;
    if (Date.now() > b.until) {
      broadcasts.delete(jid);
      return false;
    }
    if (b.claimed) return false;
    b.claimed = app;
    sessionStore.setActiveApp(jid, app);
    log.info({ jid, app }, 'Sesi diklaim pembalas pertama (nomor baru)');
    return true;
  }

  // ---------- Menu pilihan ----------

  /**
   * Tangani pesan saat ada menu yang menunggu jawaban.
   * @returns {Promise<boolean>} true = sudah tertangani; false = menu batal/kedaluwarsa,
   *          pemanggil lanjut memproses pesan ini sebagai pesan baru.
   */
  async function handlePendingChoice(msg, choice) {
    if (Date.now() > choice.expiresAt) {
      pendingChoices.delete(msg.from);
      log.debug({ from: msg.from }, 'Menu kedaluwarsa — pesan diproses sebagai pesan baru');
      return false;
    }

    const n = parseInt((msg.text || '').trim(), 10);
    const valid = Number.isInteger(n) && n >= 1 && n <= choice.apps.length;

    if (valid) {
      const app = choice.apps[n - 1];
      pendingChoices.delete(msg.from);
      sessionStore.setActiveApp(msg.from, app);
      // Teruskan SEMUA pesan asli yang tertahan (bisa kosong bila pengguna memanggil /app).
      for (const held of choice.messages) {
        forward(app, held, { arm: !choice.noRearm });
      }
      log.info(
        { from: msg.from, app, forwarded: choice.messages.length },
        'Routing via pilihan user'
      );
      await sendSystemMessage(
        msg.from,
        choice.messages.length
          ? `Baik, Anda terhubung ke ${config.appLabel(app)}.`
          : `Baik, Anda terhubung ke ${config.appLabel(app)}. Silakan kirim pesan Anda.`
      );
      // Pesan tertahan dari app yang baru dipilih dikirim setelah konfirmasi di atas.
      if (hold()) hold().onSwitched(msg.from, app);
      return true;
    }

    choice.invalidCount = (choice.invalidCount || 0) + 1;

    if (choice.invalidCount >= config.menuMaxInvalidAttempts) {
      pendingChoices.delete(msg.from);
      log.info(
        { from: msg.from, attempts: choice.invalidCount },
        'Menu dibatalkan setelah jawaban tidak valid berulang — pesan diproses sebagai pesan baru'
      );
      return false;
    }

    const sisa = config.menuMaxInvalidAttempts - choice.invalidCount;
    await sendSystemMessage(
      msg.from,
      `Mohon balas dengan angka saja (${sisa}x lagi sebelum pilihan dibatalkan).\n${menuText(choice.apps)}`
    );
    return true;
  }

  // ---------- Alur utama ----------

  async function handleInbound(rawMsg) {
    const msg = enrich(rawMsg);

    publishers.inboundRaw(msg);
    logMessage({ direction: 'inbound', phone: msg.from, app: null, status: 'received', account: config.accountId });

    if (!msg.phone_number) {
      log.warn(
        { from: msg.from },
        'Nomor telepon tidak tersedia (senderPn kosong & belum tercatat) — app hanya menerima LID'
      );
    }

    // Perintah berpindah aplikasi — diperiksa PALING AWAL.
    if (isSwitchCommand(msg.text)) {
      pendingChoices.delete(msg.from);
      clearAwaiting(msg.from);
      broadcasts.delete(msg.from);
      // Sesi lama DIPERTAHANKAN selama menu terbuka (menetap): bila pengguna
      // meninggalkan menu, ia tetap di app sebelumnya. Memilih = aktivitas.
      sessionStore.touch(msg.from);

      const pilihan = routable();
      if (pilihan.length === 0) {
        await sendSystemMessage(msg.from, 'Belum ada aplikasi yang bisa dipilih.');
        return;
      }
      if (pilihan.length === 1) {
        await sendSystemMessage(
          msg.from,
          `Saat ini hanya ada satu aplikasi: ${config.appLabel(pilihan[0])}. Tidak ada yang perlu dipilih.`
        );
        return;
      }

      pendingChoices.set(msg.from, {
        apps: pilihan,
        messages: [],
        expiresAt: Date.now() + config.menuTtlMinutes * 60 * 1000,
        invalidCount: 0,
        noRearm: false
      });
      log.info({ from: msg.from }, 'Pengguna meminta pindah aplikasi');
      await sendSystemMessage(msg.from, menuText(pilihan, 'Mau pakai aplikasi yang mana?'));
      return;
    }

    // Pola klaim (mis. kode registrasi superApp TE-123456): pesan ini PASTI untuk
    // app tertentu, apa pun sesi aktifnya. Diperiksa sebelum menu/sesi supaya
    // pengguna yang baru mendaftar langsung masuk tanpa memilih.
    const claimedApp = config.matchRoutePattern(msg.text);
    if (claimedApp && routable().includes(claimedApp)) {
      pendingChoices.delete(msg.from);
      clearAwaiting(msg.from);
      broadcasts.delete(msg.from);
      const before = sessionStore.getActiveApp(msg.from);
      sessionStore.setActiveApp(msg.from, claimedApp);
      forward(claimedApp, msg);
      log.info({ from: msg.from, app: claimedApp, before }, 'Routing via pola klaim');
      if (hold() && before !== claimedApp) hold().onSwitched(msg.from, claimedApp);
      return;
    }

    // Sedang menunggu pilihan menu dari nomor ini?
    const choice = pendingChoices.get(msg.from);
    if (choice) {
      const handled = await handlePendingChoice(msg, choice);
      if (handled) return;
    }

    // Jawaban "1"/"2" atas pemberitahuan pesan tertunda dari app lain?
    if (hold() && hold().handleNoticeReply(msg.from, msg.text)) return;

    // Sesi aktif (menetap). Sesi ke app yang sudah tidak bisa dituju (mis. `api`
    // yang disembunyikan, atau app yang dihapus dari REGISTERED_APPS) dibuang.
    let active = sessionStore.getActiveApp(msg.from);
    if (active && !routable().includes(active)) {
      log.warn({ from: msg.from, app: active }, 'Sesi menunjuk app yang tidak bisa dituju — dibuang');
      sessionStore.clear(msg.from);
      active = null;
    }
    if (active) {
      sessionStore.touch(msg.from); // pesan pengguna ke app aktif = aktivitas
      forward(active, msg);
      log.debug({ from: msg.from, app: active }, 'Routing via session aktif');
      return;
    }

    // Tidak ada sesi -> tanya semua app yang bisa dituju
    const targets = routable();
    if (targets.length === 0) {
      log.error({ from: msg.from }, 'Tidak ada app yang bisa dituju — cek REGISTERED_APPS/MENU_HIDDEN_APPS');
      return;
    }

    const requestId = crypto.randomUUID();
    const entry = {
      phone: msg.from,
      message: msg,
      yes: [],
      queried: new Set(targets),
      answered: new Set(),
      timer: null
    };
    pendingQueries.set(requestId, entry);
    for (const app of targets) {
      publishers.routeQuery(app, {
        from: msg.from,
        phone_number: msg.phone_number,
        request_id: requestId
      });
    }
    entry.timer = setTimeout(() => resolveQuery(requestId), config.routeQueryTimeoutMs);
    log.debug({ from: msg.from, requestId, targets }, 'Routing query dikirim');
  }

  function handleRouteReply(app, payload) {
    if (!payload || !payload.request_id) return;
    const entry = pendingQueries.get(payload.request_id);
    // Hanya hitung jawaban dari app yang memang ditanya.
    if (!entry || !entry.queried.has(app) || entry.answered.has(app)) return;
    entry.answered.add(app);
    if (payload.is_user === true) entry.yes.push(app);
    if (entry.answered.size >= entry.queried.size) {
      clearTimeout(entry.timer);
      resolveQuery(payload.request_id);
    }
  }

  async function resolveQuery(requestId) {
    const entry = pendingQueries.get(requestId);
    if (!entry) return;
    pendingQueries.delete(requestId);

    // Tepat 1 app mengenali -> routing langsung.
    if (entry.yes.length === 1) {
      const app = entry.yes[0];
      sessionStore.setActiveApp(entry.phone, app);
      forward(app, entry.message);
      log.info({ from: entry.phone, app }, 'Routing via auto-detect (1 app mengenali)');
      return;
    }

    // Tidak ada yang mengenali -> nomor baru: teruskan ke SEMUA app (bisa jadi pendaftaran).
    if (entry.yes.length === 0) {
      const targets = routable();
      broadcasts.set(entry.phone, { until: Date.now() + broadcastClaimMs, claimed: null });
      for (const app of targets) forward(app, entry.message, { arm: false });
      armReply(entry.phone, entry.message);
      log.info(
        { from: entry.phone, targets },
        'Nomor belum dikenali app mana pun — diteruskan ke semua app'
      );
      return;
    }

    // >1 app mengenali -> menu pilihan, hanya berisi app yang menjawab ya.
    const appsForMenu = appsTampil(entry.yes);
    if (appsForMenu.length === 1) {
      const app = appsForMenu[0];
      sessionStore.setActiveApp(entry.phone, app);
      forward(app, entry.message);
      return;
    }

    pendingChoices.set(entry.phone, {
      apps: appsForMenu,
      messages: [entry.message],
      expiresAt: Date.now() + config.menuTtlMinutes * 60 * 1000,
      invalidCount: 0,
      noRearm: false
    });
    log.info(
      { from: entry.phone, candidates: appsForMenu, yesCount: entry.yes.length },
      'Routing ambigu — kirim menu pilihan ke user'
    );
    await sendSystemMessage(entry.phone, menuText(appsForMenu));
  }

  return { handleInbound, handleRouteReply, noteAppResponded, claimBroadcast, recentlyForwarded };
}

module.exports = { createRouter };
