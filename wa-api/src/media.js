// ============================================================
// Media (foto & dokumen) untuk wa-api.
//
// Folder bersama dengan wa-gateway (MEDIA_DIR, nilainya harus sama di kedua .env):
//   inbound/   ditulis gateway (media dari pengguna)  -> disajikan GET /media/:id
//   outbound/  ditulis wa-api (POST /send-media)      -> dibaca gateway saat mengirim
//
// MQTT hanya membawa ID berkas (32 heks acak + ekstensi), tidak pernah path.
// Berkas yang lebih tua dari MEDIA_RETENTION_DAYS dihapus otomatis.
// ============================================================
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dns = require('dns').promises;
const net = require('net');
const Busboy = require('busboy');

const ID_RE = /^[a-f0-9]{32}\.[a-z0-9]{1,5}$/;

/** Ekstensi gambar yang dikirim sebagai foto (selain ini dikirim sebagai dokumen). */
const IMAGE_MIME = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

/** Dokumen yang boleh dikirim. Executable/skrip sengaja tidak ada di daftar. */
const DOC_MIME = {
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  txt: 'text/plain',
  csv: 'text/csv',
  zip: 'application/zip',
  rar: 'application/vnd.rar'
};

const MIME_TO_EXT = {};
for (const [ext, mime] of Object.entries({ ...DOC_MIME, ...IMAGE_MIME })) MIME_TO_EXT[mime] = ext;
MIME_TO_EXT['image/jpg'] = 'jpg';
MIME_TO_EXT['application/x-zip-compressed'] = 'zip';
MIME_TO_EXT['application/x-rar-compressed'] = 'rar';

/** Kenali gambar dari isi berkas (bukan dari nama/header yang bisa salah). */
function sniffImage(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.length >= 8 && buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.length >= 12 && buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') return 'webp';
  return null;
}

function extFromName(name) {
  const e = path.extname(String(name || '')).slice(1).toLowerCase();
  return e === 'jpeg' ? 'jpg' : e;
}

/** Nama berkas aman untuk ditampilkan di WhatsApp (tanpa path, tanpa karakter kontrol). */
function cleanFilename(name, fallbackExt) {
  let n = path.basename(String(name || '')).replace(/[\x00-\x1f"\\/]/g, '').trim();
  if (!n) n = `dokumen.${fallbackExt}`;
  return n.slice(0, 120);
}

class MediaError extends Error {
  constructor(code, message, httpStatus = 400) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

/** Alamat IP privat / lokal — tidak boleh dituju lewat media_url (cegah SSRF). */
function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return (
      a === 10 || a === 127 || a === 0 ||
      (a === 100 && b >= 64 && b <= 127) || // CGNAT, termasuk Tailscale
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    );
  }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:')) return isPrivateIp(v.slice(7));
  return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80');
}

function createMedia({ dir, maxBytes, retentionDays, downloadTimeoutMs, log }) {
  const inboundDir = path.join(dir, 'inbound');
  const outboundDir = path.join(dir, 'outbound');
  fs.mkdirSync(inboundDir, { recursive: true });
  fs.mkdirSync(outboundDir, { recursive: true });

  /**
   * Tentukan tipe kirim dan ekstensi dari isi + nama + mimetype yang dilaporkan.
   * @param {Buffer} buf
   * @param {{filename?:string, mimetype?:string, asDocument?:boolean}} hint
   */
  function classify(buf, { filename, mimetype, asDocument }) {
    const img = sniffImage(buf);
    if (img && !asDocument) {
      return { type: 'image', ext: img, mimetype: IMAGE_MIME[img], filename: null };
    }
    let ext = extFromName(filename);
    if (!DOC_MIME[ext] && !IMAGE_MIME[ext]) {
      ext = MIME_TO_EXT[String(mimetype || '').split(';')[0].trim().toLowerCase()] || ext;
    }
    if (img) ext = img; // gambar yang sengaja dikirim sebagai dokumen
    const mime = DOC_MIME[ext] || IMAGE_MIME[ext];
    if (!mime) {
      throw new MediaError(
        'tipe_tidak_didukung',
        `Tipe berkas tidak didukung. Foto: jpg, png, webp. Dokumen: ${Object.keys(DOC_MIME).join(', ')}.`
      );
    }
    return { type: 'document', ext, mimetype: mime, filename: cleanFilename(filename, ext) };
  }

  /** Simpan buffer ke outbound/. @returns {{type,id,mimetype,filename,size}} */
  function saveOutbound(buf, hint) {
    if (!buf.length) throw new MediaError('file_kosong', 'Berkas kosong');
    if (buf.length > maxBytes) {
      throw new MediaError('file_terlalu_besar', `Maksimal ${Math.round(maxBytes / 1048576)} MB`, 413);
    }
    const c = classify(buf, hint);
    const id = `${crypto.randomBytes(16).toString('hex')}.${c.ext}`;
    fs.writeFileSync(path.join(outboundDir, id), buf, { mode: 0o640 });
    return { type: c.type, id, mimetype: c.mimetype, filename: c.filename, size: buf.length };
  }

  /**
   * Baca multipart/form-data: field teks + SATU berkas (field `file`).
   * @returns {Promise<{fields:Object, file:{buffer:Buffer, filename:string, mimetype:string}|null}>}
   */
  function readMultipart(req) {
    return new Promise((resolve, reject) => {
      let bb;
      try {
        bb = Busboy({ headers: req.headers, limits: { files: 1, fileSize: maxBytes + 1, fields: 20, fieldSize: 16 * 1024 } });
      } catch (err) {
        return reject(new MediaError('multipart_tidak_valid', err.message));
      }
      const fields = {};
      let file = null;
      let tooBig = false;
      bb.on('field', (name, val) => { fields[name] = val; });
      bb.on('file', (name, stream, info) => {
        if (name !== 'file') { stream.resume(); return; }
        const chunks = [];
        stream.on('data', (c) => chunks.push(c));
        stream.on('limit', () => { tooBig = true; });
        stream.on('end', () => {
          file = { buffer: Buffer.concat(chunks), filename: info.filename, mimetype: info.mimeType };
        });
      });
      bb.on('error', (err) => reject(new MediaError('multipart_tidak_valid', err.message)));
      bb.on('close', () => {
        if (tooBig) {
          return reject(new MediaError('file_terlalu_besar', `Maksimal ${Math.round(maxBytes / 1048576)} MB`, 413));
        }
        resolve({ fields, file });
      });
      req.pipe(bb);
    });
  }

  /** Pastikan host URL tidak menunjuk ke jaringan lokal/privat. */
  async function assertPublicHost(u) {
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true });
    if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) {
      throw new MediaError('media_url_ditolak', 'media_url menunjuk ke alamat lokal/privat');
    }
  }

  /**
   * Unduh media dari URL publik (http/https), maks. 3 redirect, dibatasi ukuran & waktu.
   * @returns {Promise<{buffer:Buffer, filename:string, mimetype:string}>}
   */
  async function download(urlStr) {
    let u;
    try { u = new URL(String(urlStr)); } catch { throw new MediaError('media_url_tidak_valid', 'media_url bukan URL yang valid'); }
    const deadline = AbortSignal.timeout(downloadTimeoutMs);

    for (let hop = 0; hop <= 3; hop++) {
      if (u.protocol !== 'https:' && u.protocol !== 'http:') {
        throw new MediaError('media_url_tidak_valid', 'media_url harus http atau https');
      }
      await assertPublicHost(u);
      let res;
      try {
        res = await fetch(u, { redirect: 'manual', signal: deadline });
      } catch (err) {
        throw new MediaError('media_url_gagal', `Gagal mengunduh media_url: ${err.message}`, 422);
      }
      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        u = new URL(res.headers.get('location'), u);
        continue;
      }
      if (!res.ok) throw new MediaError('media_url_gagal', `media_url menjawab HTTP ${res.status}`, 422);
      const len = Number(res.headers.get('content-length') || 0);
      if (len > maxBytes) {
        throw new MediaError('file_terlalu_besar', `Maksimal ${Math.round(maxBytes / 1048576)} MB`, 413);
      }
      const chunks = [];
      let size = 0;
      for await (const c of res.body) {
        size += c.length;
        if (size > maxBytes) {
          throw new MediaError('file_terlalu_besar', `Maksimal ${Math.round(maxBytes / 1048576)} MB`, 413);
        }
        chunks.push(c);
      }
      const cd = res.headers.get('content-disposition') || '';
      const m = cd.match(/filename\*?=(?:UTF-8'')?"?([^";]+)"?/i);
      let filename = m ? decodeURIComponent(m[1]) : path.basename(u.pathname);
      return { buffer: Buffer.concat(chunks.map((c) => Buffer.from(c))), filename, mimetype: res.headers.get('content-type') || '' };
    }
    throw new MediaError('media_url_gagal', 'Terlalu banyak redirect', 422);
  }

  /** Path berkas inbound untuk disajikan, atau null. */
  function inboundPath(id) {
    if (typeof id !== 'string' || !ID_RE.test(id)) return null;
    const p = path.join(inboundDir, id);
    return fs.existsSync(p) ? p : null;
  }

  function contentTypeOf(id) {
    const ext = extFromName(id);
    return IMAGE_MIME[ext] || DOC_MIME[ext] || 'application/octet-stream';
  }

  /** Hapus berkas inbound/outbound yang lebih tua dari masa simpan. */
  function cleanup() {
    const batas = Date.now() - retentionDays * 86400000;
    let n = 0;
    for (const d of [inboundDir, outboundDir]) {
      for (const f of fs.readdirSync(d)) {
        const p = path.join(d, f);
        try {
          const st = fs.statSync(p);
          if (st.isFile() && st.mtimeMs < batas) { fs.unlinkSync(p); n++; }
        } catch { /* berkas bisa saja sudah dihapus proses lain */ }
      }
    }
    if (n) log.info({ dihapus: n, retentionDays }, 'Pembersihan media lama');
  }

  return { saveOutbound, readMultipart, download, inboundPath, contentTypeOf, cleanup, MediaError };
}

module.exports = { createMedia, MediaError, isPrivateIp, sniffImage };
