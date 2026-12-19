const makeWASocket = require('@whiskeysockets/baileys').default;
const {
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason
} = require('@whiskeysockets/baileys');
const qrcode = require('qrcode-terminal');
const pino = require('pino');
const { registerMessageHandler } = require('./handlers');

/**
 * Koneksi Baileys + reconnect logic (Fase 1).
 * - QR pairing pertama kali: QR dicetak ke terminal (jalankan `npm start` manual dulu, bukan via PM2)
 * - Reconnect otomatis dengan backoff, KECUALI saat loggedOut (harus scan ulang)
 * - Setiap perubahan state dipublish ke wa/gateway/status via onStatus()
 */
function startBaileys({ config, log, onStatus, onSocketReady, onSocketDown, onMessage, onQr, mediaStore }) {
  let reconnectDelay = 5000;
  const MAX_RECONNECT_DELAY = 60000;
  let stopped = false;
  let current = null; // soket aktif, untuk ditutup saat stop()
  let handshakeDone = false; // soket sudah bisa dipakai meminta kode tautan (QR pertama sudah keluar)

  async function connect() {
    if (stopped) return;

    const { state, saveCreds } = await useMultiFileAuthState(config.authDir);
    const { version } = await fetchLatestBaileysVersion();
    log.info({ waVersion: version.join('.') }, 'Memulai koneksi WhatsApp');

    if (stopped) return;
    const sock = makeWASocket({
      version,
      keepAliveIntervalMs: Number(process.env.WA_KEEPALIVE_MS) || 30_000,
      auth: state,
      logger: pino({ level: 'warn' }), // logger internal Baileys — jangan terlalu berisik
      markOnlineOnConnect: false,      // jangan tampil "online" terus-menerus
      syncFullHistory: false
    });

    current = sock;
    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        handshakeDone = true;
        log.warn('Scan QR berikut dengan WhatsApp di HP (Perangkat Tertaut):');
        qrcode.generate(qr, { small: true });
        onStatus('qr-needed');
        if (onQr) onQr(qr); // agar panel dapat menampilkannya di browser
      }

      if (connection === 'open') {
        reconnectDelay = 5000; // reset backoff
        log.info('WhatsApp terhubung');
        onStatus('online');
        if (onQr) onQr(null); // bersihkan QR retained yang sudah tidak berlaku
        onSocketReady(sock);
      }

      if (connection === 'close') {
        handshakeDone = false;
        onSocketDown();
        if (stopped) return; // dihentikan sengaja (akun dinonaktifkan/dihapus)
        const statusCode =
          lastDisconnect && lastDisconnect.error && lastDisconnect.error.output
            ? lastDisconnect.error.output.statusCode
            : undefined;

        if (statusCode === DisconnectReason.loggedOut) {
          onStatus('offline', { reason: 'logged-out' });
          log.error(
            `Session logout/banned dari sisi WhatsApp. Hapus isi folder ${config.authDir} lalu jalankan ulang untuk scan QR baru.`
          );
          return; // JANGAN auto-reconnect — percuma, creds sudah tidak valid
        }

        onStatus('offline', { reason: `disconnect-${statusCode || 'unknown'}` });
        log.warn({ statusCode, retryInMs: reconnectDelay }, 'Koneksi terputus — reconnect...');
        setTimeout(() => {
          reconnectDelay = Math.min(reconnectDelay * 2, MAX_RECONNECT_DELAY);
          connect().catch((err) => log.error({ err: err.message }, 'Reconnect gagal'));
        }, reconnectDelay);
      }
    });

    registerMessageHandler(sock, {
      onMessage,
      log,
      markAsRead: config.markAsRead,
      mediaStore,
      mediaMaxBytes: config.mediaMaxBytes
    });
    return sock;
  }

  connect().catch((err) => log.error({ err: err.message }, 'Koneksi awal gagal'));

  /**
   * Minta kode tautan 8 karakter untuk menautkan nomor TANPA memindai QR
   * (WhatsApp → Perangkat tertaut → Tautkan dengan nomor telepon).
   * Hanya untuk sesi yang belum terdaftar; menunggu soket siap sampai ~30 detik.
   * @param {string} phone nomor WhatsApp yang ditautkan (digit, format 62xxx)
   * @returns {Promise<string>} kode, mis. "ABCD1234"
   */
  async function requestPairingCode(phone) {
    const deadline = Date.now() + 30_000;
    while (!(handshakeDone && current) && Date.now() < deadline) {
      if (stopped) throw new Error('unit_stopped');
      await new Promise((r) => setTimeout(r, 500));
    }
    if (!(handshakeDone && current)) throw new Error('socket_not_ready');
    if (current.authState && current.authState.creds && current.authState.creds.registered) {
      throw new Error('already_registered');
    }
    return current.requestPairingCode(String(phone).replace(/\D/g, ''));
  }

  return {
    requestPairingCode,
    /** Hentikan akun: tutup soket TANPA logout (sesi tetap tersimpan di authDir). */
    stop() {
      stopped = true;
      if (current) {
        try { current.end(undefined); } catch { /* sudah tertutup */ }
      }
    }
  };
}

module.exports = { startBaileys };
