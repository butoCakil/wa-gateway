# Menghubungkan Aplikasi

Tiga pola, dipilih menurut kemampuan aplikasinya.

| Pola | Untuk | Perlu SSH? |
|---|---|---|
| **wa-api** | Aplikasi apa pun yang bisa memanggil HTTP | Tidak (kecuali punya webhook) |
| ~~Bridge khusus~~ | *Tidak dipakai lagi sejak 18 Agu 2026 — semua lewat wa-api* | — |
| **MQTT langsung** | Aplikasi yang bisa menjalankan proses long-running | Ya |

**Pakai wa-api.** Sejak 18 Agu 2026 semua aplikasi memakainya, termasuk kitaCatat dan
AdaptLearn yang sebelumnya punya bridge sendiri. Pola bridge khusus disimpan di bagian
bawah hanya sebagai rujukan sejarah.

### Cara wa-api menjangkau aplikasi Anda

| Mesin aplikasi | URL yang dipanggil aplikasi |
|---|---|
| Punya Tailscale (VPS, mesin sendiri) | `http://100.73.93.74:8093/send` |
| Shared hosting / tanpa Tailscale | `https://waapi.simbiot.id/send` |

Shared hosting **tidak bisa** menjangkau IP Tailscale — gunakan alamat tunnel.

---

## Pola 1: wa-api

### Untuk aplikasi yang hanya mengirim notifikasi

1. **Pasang Tailscale** di mesin aplikasi:
   ```bash
   curl -fsSL https://tailscale.com/install.sh | sh
   sudo tailscale up
   ```
   Buka URL yang muncul, setujui dengan akun yang sama.

2. **Uji jangkauan:**
   ```bash
   curl -s http://100.73.93.74:8093/health
   ```
   Harus menjawab `{"ok":true,...}`.

3. **Buat aplikasi di panel** → Integrasi → isi id, nama tampilan, nomor penerima.
   Kosongkan Webhook URL. Salin token yang muncul — **hanya tampil sekali**.

4. **Minta nomor penerima mengirim satu pesan** ke `6285111308087`.
   Lihat [syarat wajib](#syarat-yang-paling-sering-terlewat) di bawah.

5. **Kirim:**
   ```bash
   curl -X POST http://100.73.93.74:8093/send \
     -H "Content-Type: application/json" \
     -H "Authorization: Bearer TOKEN_ANDA" \
     -d '{"target":"081234567890","message":"Device Lab-1 OFFLINE sejak 14:20"}'
   ```

**Tidak perlu SSH, tidak perlu restart apa pun.**

### Untuk aplikasi yang juga menerima perintah

Sama seperti di atas, tapi isi **Webhook URL** saat membuat aplikasi. Lalu:

```bash
pm2 restart wa-gateway --update-env
```

Restart ini diperlukan karena klien ber-webhook didaftarkan sebagai app tersendiri
(`api/<id>`) agar namanya muncul di menu pilihan. Hanya sekali per aplikasi baru.

Webhook menerima POST JSON:

```json
{
  "from": "100055591735530@lid",
  "phone_number": "6281234567890",
  "name": "Nama Pengirim",
  "message": "status",
  "message_id": "ABC...",
  "timestamp": "2026-08-15T04:12:00.000Z"
}
```

Untuk membalas, panggil `/send` dengan `target` berisi `phone_number`. Webhook harus
menjawab di bawah 15 detik — kerjakan proses panjang **setelah** menjawab.

### Jawaban `/send`

| Kode | Arti |
|---|---|
| 200 `{"ok":true,"status":"sent"}` | Terkirim |
| 200 `{"ok":true,"status":"queued"}` | Menunggu giliran (jeda/rate limit). **Jangan kirim ulang** |
| 401 | Token salah atau aplikasi dinonaktifkan |
| 400 | `target` atau `message` kosong |
| 422 | Ditolak gateway — lihat `error` dan `message` |

### Contoh kode

**PHP**
```php
function kirimWA($target, $pesan) {
    $ch = curl_init('http://100.73.93.74:8093/send');
    curl_setopt_array($ch, [
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_POST           => true,
        CURLOPT_POSTFIELDS     => json_encode(['target' => $target, 'message' => $pesan]),
        CURLOPT_HTTPHEADER     => [
            'Content-Type: application/json',
            'Authorization: Bearer ' . WA_API_TOKEN,
        ],
        CURLOPT_TIMEOUT        => 25,
    ]);
    $resp = curl_exec($ch);
    curl_close($ch);
    return json_decode($resp, true);
}
```

**Python**
```python
import requests

def kirim_wa(target, pesan):
    r = requests.post("http://100.73.93.74:8093/send",
        headers={"Authorization": f"Bearer {WA_API_TOKEN}"},
        json={"target": target, "message": pesan}, timeout=25)
    return r.json()
```

**Node.js**
```js
async function kirimWA(target, message) {
  const r = await fetch('http://100.73.93.74:8093/send', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + WA_API_TOKEN
    },
    body: JSON.stringify({ target, message })
  });
  return r.json();
}
```

> Panduan yang sama — dengan URL dan token asli sudah terisi — juga ada di halaman
> **Integrasi** pada panel.

---

## Pola 2: Bridge khusus

Diperlukan kalau aplikasi punya **basis pengguna sendiri** yang harus dicocokkan dari
database (bukan daftar nomor tetap), atau kalau formatnya harus meniru gateway lama.

Contoh yang sudah ada: `kitacatat-bridge`, `elearning-bridge`. Salin salah satunya.

Tiga tugas bridge:

| Arah | Alur |
|---|---|
| Route check | `wa/route/query/{app}` → HTTP ke aplikasi → `wa/route/reply/{app}` |
| Inbound | `wa/inbound/{app}` → HTTP webhook aplikasi |
| Outbound | HTTP `/send` dari aplikasi → `wa/outbound/{app}` → tunggu ack |

Langkah pemasangan:

1. **User MQTT + ACL** (ganti `NAMA`):
   ```bash
   PASS=$(openssl rand -base64 24)
   mosquitto_passwd -b /etc/mosquitto/mqtt-creds/passwd NAMA_bridge "$PASS"
   echo "$PASS"   # catat untuk .env bridge

   cat >> /etc/mosquitto/acl << 'EOF'

   user NAMA_bridge
   topic read wa/inbound/NAMA
   topic read wa/route/query/NAMA
   topic write wa/route/reply/NAMA
   topic write wa/outbound/NAMA
   topic read wa/outbound/NAMA/ack
   topic read wa/gateway/status
   EOF
   sudo systemctl reload mosquitto
   ```

2. **Salin folder bridge**, sesuaikan `.env` dan `ecosystem.config.js`

3. **Daftarkan di panel** → Aplikasi → Tambah

4. **Restart gateway**, tambahkan ke `PM2_APPS` watchdog

### Pelajaran dari dua bridge yang sudah ada

**Tiru gateway lama aplikasinya.** kitaCatat dan AdaptLearn sudah mendukung Fonnte, jadi
bridge mengirim payload berformat Fonnte — logika penanganan pesan di aplikasi tidak
perlu diubah sama sekali.

**Perhatikan cara aplikasi mendeteksi gateway.** AdaptLearn memakai
`isset($data['from'])` untuk membedakan WhaCenter dari Fonnte, jadi bridge sengaja
**tidak** mengirim field `from`.

**Pakai cache route check.** 85% waktu route check habis di TLS handshake, bukan query
database. Cache `true` 6 jam, `false` 5 menit. Kegagalan jaringan **jangan** di-cache —
gangguan sesaat tidak boleh membuat pengguna dianggap bukan pemilik selama berjam-jam.

**Laporkan ack `queued` sebagai sukses.** Kalau dilaporkan gagal, aplikasi akan mengirim
ulang dan pengguna menerima pesan ganda.

---

## Pola 3: MQTT langsung

Aplikasi berlangganan sendiri ke broker. Kontraknya:

**Menjawab pertanyaan pemilik kontak** — berlangganan `wa/route/query/{app}`, jawab ke
`wa/route/reply/{app}` dengan `{request_id, is_user}` dalam **kurang dari 2 detik**.

**Menerima dan membalas** — berlangganan `wa/inbound/{app}`, kirim balasan lewat
`wa/outbound/{app}` dengan `{to, text, request_id}`.

**Isi `to` dengan nilai `from` apa adanya** — jangan diganti nomor telepon.

---

## Syarat yang paling sering terlewat

**Nomor penerima harus pernah mengirim pesan ke bot minimal sekali.**

Gateway hanya membalas orang yang memulai kontak. Itu aturan utama yang membedakannya
dari pengirim spam, dan **tidak bisa dilewati lewat jalur mana pun** — termasuk API.

Cukup **sekali seumur hidup**, bukan tiap sesi: pemeriksaannya tanpa batas waktu selama
baris inbound-nya masih ada di `message_log`.

Praktisnya: minta setiap nomor penerima mengirim satu pesan apa pun (misal "halo") ke
`6285111308087`. Selama belum, pengiriman ditolak dengan `no_inbound_history`.

Ini yang membuat **OTP registrasi dan notifikasi ke pengguna baru tidak berfungsi** —
mereka belum pernah chat. Solusi yang direncanakan: arahkan pengguna baru mengirim pesan
lewat tautan `wa.me` sebelum OTP dikirim.

## Batasan lain

**Semua pesan tunduk aturan yang sama:** rate limit per nomor, jeda acak 2–5 detik, dan
batas harian. API bukan jalur pintas.

**Menu pilihan aplikasi** muncul untuk nomor yang terdaftar di lebih dari satu aplikasi.
Pengguna cukup memilih sekali; session bertahan 30 menit, dan `/app` bisa dipakai kapan
saja untuk berpindah.

**Nomor yang sama di dua klien API:** pesan masuk hanya diteruskan ke klien pertama yang
cocok. Perlu disadari saat mendaftarkan nomor yang sama di beberapa klien.

**Id aplikasi sebaiknya deskriptif** (`presensi`, `inventaris`) — id itu muncul di topik
MQTT dan `message_log`, dan tidak bisa diubah setelah dibuat.
