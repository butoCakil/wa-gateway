const { downloadMediaMessage, extractMessageContent } = require('@whiskeysockets/baileys');

/**
 * Ekstraksi pesan masuk dari event Baileys -> payload standar desain bagian 4:
 * { from, phone_number, timestamp, text, message_id, push_name, media? }
 *
 * Des 2026: foto (imageMessage) dan dokumen (documentMessage) diunduh ke
 * MEDIA_DIR/inbound/ dan dikirim ke app sebagai `media` (lihat extractMedia).
 * `text` berisi caption, atau null bila media tanpa caption.
 *
 * PENTING soal identifier (hasil temuan riil di X200MA, Agu 2026):
 * WhatsApp kini mengirim `key.remoteJid` berformat LID (mis. 100055...@lid),
 * yang menyembunyikan nomor telepon. Nomor asli tersedia di `key.senderPn`
 * (mis. 6282241863393@s.whatsapp.net) — tapi keberadaannya TIDAK dijamin
 * ke depan, karena LID justru dirancang untuk menyembunyikan nomor.
 *
 * Maka pembagian perannya:
 *  - `from`         = LID/JID apa adanya. Identifier TEKNIS: tujuan balasan,
 *                     key rate-limit, key session. Selalu ada & stabil.
 *  - `phone_number` = nomor bersih hasil ekstraksi senderPn (digit saja),
 *                     atau null kalau tidak tersedia. Untuk app mencocokkan
 *                     dengan database user-nya.
 *
 * Aplikasi WAJIB membalas memakai `from` apa adanya (bukan phone_number).
 */
function extractText(message) {
  if (!message) return null;
  if (message.ephemeralMessage) return extractText(message.ephemeralMessage.message);
  if (message.viewOnceMessageV2) return extractText(message.viewOnceMessageV2.message);
  return (
    message.conversation ||
    (message.extendedTextMessage && message.extendedTextMessage.text) ||
    (message.imageMessage && message.imageMessage.caption) ||
    (message.videoMessage && message.videoMessage.caption) ||
    null
  );
}

/**
 * Ambil nomor telepon (digit saja) dari key.senderPn bila tersedia.
 * Mengembalikan null kalau tidak ada — pemanggil harus siap menerima null.
 */
function extractPhoneNumber(key) {
  if (!key) return null;
  const candidate = key.senderPn || key.participantPn || null;
  if (!candidate) return null;
  const digits = String(candidate).split('@')[0].split(':')[0].replace(/\D/g, '');
  return digits || null;
}

/**
 * Temukan media yang didukung (foto / dokumen) di dalam pesan.
 * Pembungkus (ephemeral, documentWithCaption, dll) dibuka oleh
 * extractMessageContent milik Baileys.
 *
 * Pesan sekali-lihat (view once) SENGAJA tidak diunduh: pengirim memilihnya
 * supaya tidak tersimpan, jadi gateway tidak menyimpannya ke disk.
 *
 * @returns {{type:'image'|'document', mimetype:string|null, filename:string|null,
 *            size:number|null, caption:string|null}|null}
 */
function extractMedia(message) {
  if (!message) return null;
  if (message.viewOnceMessage || message.viewOnceMessageV2 || message.viewOnceMessageV2Extension) {
    return null;
  }
  const content = extractMessageContent(message);
  if (!content) return null;

  const img = content.imageMessage;
  if (img) {
    return {
      type: 'image',
      mimetype: img.mimetype || 'image/jpeg',
      filename: null,
      size: img.fileLength != null ? Number(img.fileLength) : null,
      caption: img.caption || null
    };
  }
  const doc = content.documentMessage;
  if (doc) {
    return {
      type: 'document',
      mimetype: doc.mimetype || 'application/octet-stream',
      filename: doc.fileName || doc.title || null,
      size: doc.fileLength != null ? Number(doc.fileLength) : null,
      caption: doc.caption || null
    };
  }
  return null;
}

/**
 * Unduh media lalu simpan. Mengembalikan objek `media` untuk payload app.
 * Gagal unduh / terlalu besar TIDAK membuang pesan: app tetap menerima
 * `media` dengan `id: null` dan `error`, supaya bisa membalas pengguna.
 */
async function fetchMedia(sock, m, info, { mediaStore, mediaMaxBytes, log }) {
  const media = {
    type: info.type,
    id: null,
    mimetype: info.mimetype,
    filename: info.filename,
    size: info.size
  };
  if (info.size != null && info.size > mediaMaxBytes) {
    media.error = 'too_large';
    log.warn({ size: info.size, max: mediaMaxBytes }, 'Media masuk melebihi batas — tidak diunduh');
    return media;
  }
  try {
    const buffer = await downloadMediaMessage(
      m,
      'buffer',
      {},
      { logger: log, reuploadRequest: sock.updateMediaMessage }
    );
    if (buffer.length > mediaMaxBytes) {
      media.error = 'too_large';
      media.size = buffer.length;
      return media;
    }
    media.id = mediaStore.saveInbound(buffer, info.mimetype, info.filename);
    media.size = buffer.length;
  } catch (err) {
    media.error = 'download_failed';
    log.error({ err: err.message, type: info.type }, 'Gagal mengunduh media masuk');
  }
  return media;
}

function registerMessageHandler(sock, { onMessage, log, markAsRead = true, mediaStore, mediaMaxBytes }) {
  async function processOne(m) {
    if (!m.key || m.key.fromMe) return;
    const jid = m.key.remoteJid || '';
    // hanya chat personal — abaikan grup, status, newsletter
    if (!jid || jid.endsWith('@g.us') || jid === 'status@broadcast' || jid.endsWith('@newsletter')) {
      return;
    }

    // Tandai dibaca SEBELUM diproses — meniru urutan manusia (baca dulu,
    // baru balas beberapa saat kemudian via jeda kirim acak yang sudah
    // ada di queue.js). Berlaku untuk semua pesan personal, termasuk
    // yang belum ditangani isinya (stiker/audio), karena manusia tetap
    // "melihat" pesan semacam itu sebelum memutuskan tidak membalasnya.
    //
    // SENGAJA tidak di-await: kegagalan menandai dibaca (mis. jaringan
    // sempat putus) TIDAK BOLEH menghentikan atau menunda pemrosesan
    // pesan. Ini kosmetik di sisi WhatsApp, bukan bagian dari alur inti.
    if (markAsRead) {
      sock.readMessages([m.key]).catch((err) =>
        log.warn({ err: err.message, from: jid }, 'Gagal menandai pesan dibaca')
      );
    }

    const info = mediaStore ? extractMedia(m.message) : null;
    const text = extractText(m.message) || (info && info.caption) || null;
    // Stiker, audio, video, lokasi, dll belum ditangani di fase ini.
    if (!text && !info) return;

    const media = info ? await fetchMedia(sock, m, info, { mediaStore, mediaMaxBytes, log }) : null;

    const tsSec = Number(m.messageTimestamp) || Math.floor(Date.now() / 1000);
    const msg = {
      from: jid,
      phone_number: extractPhoneNumber(m.key),
      text,
      timestamp: new Date(tsSec * 1000).toISOString(),
      message_id: m.key.id,
      push_name: m.pushName || null
    };
    if (media) msg.media = media;
    onMessage(msg);
  }

  sock.ev.on('messages.upsert', ({ messages, type }) => {
    if (type !== 'notify') return;
    // Diproses berurutan (await per pesan) supaya urutan pesan ke app tetap
    // terjaga walau sebagian perlu mengunduh media lebih dulu.
    (async () => {
      for (const m of messages) {
        try {
          await processOne(m);
        } catch (err) {
          log.error({ err: err.message }, 'Gagal memproses pesan masuk');
        }
      }
    })();
  });
}

module.exports = { registerMessageHandler, extractText, extractPhoneNumber, extractMedia };
