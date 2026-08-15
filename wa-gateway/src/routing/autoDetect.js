const crypto = require('crypto');
const { logMessage } = require('../db/messageLog');
const { rememberIdentity, lookupPhone } = require('../db/identityMap');

/**
 * Auto-detect flow — implementasi desain bagian 5, dengan dua penyesuaian
 * hasil pengujian nyata di X200MA (Agu 2026):
 *
 * A. PENANGANAN LID
 *    WhatsApp mengirim `key.remoteJid` berformat LID yang menyembunyikan nomor.
 *    Setiap payload ke app menyertakan DUA identifier:
 *      - `from`         : LID/JID — identifier teknis, WAJIB dipakai app saat membalas
 *      - `phone_number` : nomor telepon asli (digit) atau null — untuk app
 *                         mencocokkan dengan database user-nya
 *    Kalau `senderPn` tidak ada di pesan saat ini, nomor diambil dari identity_map
 *    (hasil pencatatan pesan sebelumnya dari LID yang sama).
 *
 * B. MENU PILIHAN TIDAK BOLEH MENJEBAK USER
 *    Menu punya TTL sendiri (default 10 menit, lebih pendek dari session TTL)
 *    dan dibatalkan otomatis setelah N jawaban tidak valid (default 3).
 *    Saat menu batal/kedaluwarsa, pesan user diproses sebagai pesan baru —
 *    bukan terus-menerus dijawab "Pilihan tidak dikenali".
 *
 * Alur:
 *  1. Publish raw ke wa/inbound/raw
 *  2. Cek session aktif (TTL 30 menit) -> route langsung
 *  3. Query semua app terdaftar via wa/route/query/{app}
 *  4. Timeout 2 detik: 1 app "iya" -> route; 0 atau >1 -> menu pilihan ke user
 *  5. Pilihan user disimpan sebagai session aktif
 *
 * Catatan: state menu (pendingChoices) in-memory — kalau gateway restart saat
 * user belum memilih, user cukup kirim pesan lagi.
 */
function createRouter({ config, publishers, sessionStore, sendSystemMessage, log }) {
  const pendingQueries = new Map(); // request_id -> { phone, message, yes:[], answered:Set, timer }
  const pendingChoices = new Map(); // from(LID) -> { apps:[], message, expiresAt, invalidCount }

  function menuText(apps, judul) {
    const lines = apps.map((a, i) => `${i + 1}) ${config.appLabel(a)}`).join('\n');
    const head = judul || 'Pesan ini untuk aplikasi apa?';
    return `${head}\n${lines}\nBalas dengan angka pilihannya.`;
  }

  /**
   * Perintah untuk berpindah aplikasi.
   *
   * Memakai awalan garis miring, BUKAN kata biasa seperti "menu" atau "ganti",
   * karena kata biasa bisa bentrok dengan perintah aplikasi: kitaCatat memakai
   * teks natural ("Bensin 50rb", "NS", "rekap"), AdaptLearn memakai "menu" dan
   * "batal". Tidak ada aplikasi yang memakai awalan "/", jadi aman.
   */
  const SWITCH_COMMANDS = ['/app', '/aplikasi', '/ganti'];

  /** Daftar app yang layak ditawarkan ke pengguna (tidak termasuk yang disembunyikan). */
  function appsTampil(daftar) {
    return daftar.filter((a) => !config.isHiddenFromMenu(a));
  }

  function isSwitchCommand(text) {
    return SWITCH_COMMANDS.includes(String(text || '').trim().toLowerCase());
  }

  /**
   * Lengkapi phone_number: pakai dari pesan kalau ada, kalau tidak ambil dari
   * identity_map. Sekaligus catat pemetaan LID->nomor untuk kebutuhan nanti.
   */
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

  /**
   * Tangani pesan saat ada menu yang menunggu jawaban.
   * @returns {Promise<boolean>} true kalau pesan sudah tertangani (selesai),
   *          false kalau menu batal/kedaluwarsa dan pemanggil harus lanjut
   *          memproses pesan ini sebagai pesan baru.
   */
  async function handlePendingChoice(msg, choice) {
    // Kedaluwarsa -> buang menu, proses sebagai pesan baru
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
      // Teruskan pesan ASLI yang memicu menu. Bisa null bila menu muncul karena
      // pengguna sendiri meminta pindah aplikasi — tidak ada pesan yang tertunda.
      if (choice.message) publishers.inboundApp(app, choice.message);
      log.info({ from: msg.from, app, forwarded: !!choice.message }, 'Routing via pilihan user');
      await sendSystemMessage(
        msg.from,
        choice.message
          ? `Baik, Anda terhubung ke ${config.appLabel(app)}.`
          : `Baik, Anda terhubung ke ${config.appLabel(app)}. Silakan kirim pesan Anda.`
      );
      return true;
    }

    // Jawaban tidak valid
    choice.invalidCount = (choice.invalidCount || 0) + 1;

    if (choice.invalidCount >= config.menuMaxInvalidAttempts) {
      pendingChoices.delete(msg.from);
      log.info(
        { from: msg.from, attempts: choice.invalidCount },
        'Menu dibatalkan setelah jawaban tidak valid berulang — pesan diproses sebagai pesan baru'
      );
      // Tidak mengirim pesan error lagi; biarkan alur normal yang merespons,
      // supaya user tidak menerima dua pesan berurutan.
      return false;
    }

    const sisa = config.menuMaxInvalidAttempts - choice.invalidCount;
    await sendSystemMessage(
      msg.from,
      `Mohon balas dengan angka saja (${sisa}x lagi sebelum pilihan dibatalkan).\n${menuText(choice.apps)}`
    );
    return true;
  }

  async function handleInbound(rawMsg) {
    const msg = enrich(rawMsg);

    publishers.inboundRaw(msg);
    logMessage({ direction: 'inbound', phone: msg.from, app: null, status: 'received' });

    if (!msg.phone_number) {
      log.warn(
        { from: msg.from },
        'Nomor telepon tidak tersedia (senderPn kosong & belum tercatat) — app hanya menerima LID'
      );
    }

    // Perintah berpindah aplikasi — diperiksa PALING AWAL, sebelum session aktif,
    // supaya pengguna selalu bisa keluar dari aplikasi yang sedang melayaninya.
    if (isSwitchCommand(msg.text)) {
      pendingChoices.delete(msg.from);
      sessionStore.clear(msg.from);

      const pilihan = appsTampil(config.apps);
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

      // Pesan berikutnya dari pengguna dianggap sebagai jawaban pilihan.
      // `message` diisi null: tidak ada pesan asli yang perlu diteruskan,
      // karena pengguna memang sengaja meminta menu.
      pendingChoices.set(msg.from, {
        apps: pilihan,
        message: null,
        expiresAt: Date.now() + config.menuTtlMinutes * 60 * 1000,
        invalidCount: 0
      });
      log.info({ from: msg.from }, 'Pengguna meminta pindah aplikasi');
      await sendSystemMessage(msg.from, menuText(pilihan, 'Mau pakai aplikasi yang mana?'));
      return;
    }

    // Sedang menunggu pilihan menu dari nomor ini?
    const choice = pendingChoices.get(msg.from);
    if (choice) {
      const handled = await handlePendingChoice(msg, choice);
      if (handled) return;
      // menu batal/kedaluwarsa -> lanjut ke alur normal di bawah
    }

    // Session aktif masih valid?
    const active = sessionStore.getActiveApp(msg.from);
    if (active) {
      publishers.inboundApp(active, msg);
      log.debug({ from: msg.from, app: active }, 'Routing via session aktif');
      return;
    }

    // Tidak ada session -> query semua app terdaftar
    const requestId = crypto.randomUUID();
    const entry = {
      phone: msg.from,
      message: msg,
      yes: [],
      answered: new Set(),
      timer: null
    };
    pendingQueries.set(requestId, entry);
    for (const app of config.apps) {
      // app butuh phone_number di sini — inilah yang dicocokkan ke database user-nya
      publishers.routeQuery(app, {
        from: msg.from,
        phone_number: msg.phone_number,
        request_id: requestId
      });
    }
    entry.timer = setTimeout(() => resolveQuery(requestId), config.routeQueryTimeoutMs);
    log.debug({ from: msg.from, requestId }, 'Routing query dikirim ke semua app');
  }

  function handleRouteReply(app, payload) {
    if (!payload || !payload.request_id) return;
    const entry = pendingQueries.get(payload.request_id);
    if (!entry || entry.answered.has(app)) return;
    entry.answered.add(app);
    if (payload.is_user === true) entry.yes.push(app);
    // semua app sudah menjawab? tidak perlu tunggu timeout penuh
    if (entry.answered.size >= config.apps.length) {
      clearTimeout(entry.timer);
      resolveQuery(payload.request_id);
    }
  }

  async function resolveQuery(requestId) {
    const entry = pendingQueries.get(requestId);
    if (!entry) return;
    pendingQueries.delete(requestId);

    if (entry.yes.length === 1) {
      const app = entry.yes[0];
      sessionStore.setActiveApp(entry.phone, app);
      publishers.inboundApp(app, entry.message);
      log.info({ from: entry.phone, app }, 'Routing via auto-detect (1 app mengenali)');
      return;
    }

    // 0 app atau >1 app mengenali -> perlu pilihan
    const appsForMenu = appsTampil(entry.yes.length > 1 ? entry.yes : config.apps);

    // Menu berisi satu pilihan tidak masuk akal bagi pengguna: tidak ada yang
    // perlu dipilih. Langsung teruskan saja. Ini juga membuat sistem tahan
    // ketika route check gagal karena jaringan — pesan tetap sampai ke aplikasi,
    // dan aplikasi itu sendiri yang memutuskan cara menanggapi nomor tak dikenal.
    if (appsForMenu.length === 1) {
      const app = appsForMenu[0];
      sessionStore.setActiveApp(entry.phone, app);
      publishers.inboundApp(app, entry.message);
      log.info(
        { from: entry.phone, app, yesCount: entry.yes.length },
        'Hanya satu aplikasi terdaftar — diteruskan tanpa menu'
      );
      return;
    }

    pendingChoices.set(entry.phone, {
      apps: appsForMenu,
      message: entry.message,
      expiresAt: Date.now() + config.menuTtlMinutes * 60 * 1000,
      invalidCount: 0
    });
    log.info(
      { from: entry.phone, candidates: appsForMenu, yesCount: entry.yes.length },
      'Routing ambigu — kirim menu pilihan ke user'
    );
    await sendSystemMessage(entry.phone, menuText(appsForMenu));
  }

  return { handleInbound, handleRouteReply };
}

module.exports = { createRouter };
