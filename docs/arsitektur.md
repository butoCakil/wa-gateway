# Arsitektur

## Masalah yang dipecahkan

Beberapa aplikasi internal butuh berkomunikasi lewat WhatsApp. Menyediakan satu nomor
untuk tiap aplikasi berarti mengelola banyak perangkat dan banyak akun. Sistem ini
memakai **satu nomor untuk semuanya**, dengan pemilahan di tingkat perangkat lunak.

Konsekuensinya: routing menjadi tanggung jawab kita. Ketika sebuah pesan masuk, sistem
harus menentukan aplikasi mana yang berhak menanganinya — dan itu tidak selalu bisa
ditebak.

## Komponen

| Proses | Peran | Port |
|---|---|---|
| `wa-gateway` | Koneksi WhatsApp (Baileys), routing, aturan anti-blokir, SQLite | — |
| `wa-api` | Pintu masuk HTTP untuk aplikasi mana pun | 8093 |
| `wa-ui` | Panel operator web | 8091 |
| `wa-watchdog` | Lima lapis deteksi + alert Telegram | — |

> **Sejarah:** sampai 18 Agu 2026 ada dua proses tambahan, `kitacatat-bridge` (8090) dan
> `elearning-bridge` (8092) — satu bridge khusus per aplikasi. Keduanya sudah dipensiunkan;
> kitaCatat dan AdaptLearn kini memakai wa-api seperti aplikasi lain. Foldernya masih ada
> di disk sebagai jalur rollback, tapi tidak dijalankan.

Semuanya berkomunikasi lewat **Mosquitto** di mesin yang sama. MQTT dipilih karena
sudah ada untuk keperluan lain, dan karena pola publish/subscribe cocok untuk sistem
yang komponennya bisa hidup-mati sendiri-sendiri.

## Topik MQTT

| Topik | Arah | Isi |
|---|---|---|
| `wa/gateway/status` | gateway → semua | `{status, timestamp, reason?, heartbeat?}` — retained + LWT |
| `wa/gateway/qr` | gateway → panel | `{qr, timestamp}` — retained, dikosongkan saat tersambung |
| `wa/inbound/raw` | gateway → — | seluruh pesan masuk (pemantauan) |
| `wa/route/query/{app}` | gateway → app | `{from, phone_number, request_id}` |
| `wa/route/reply/{app}` | app → gateway | `{request_id, is_user}` |
| `wa/inbound/{app}` | gateway → app | pesan yang sudah diroute |
| `wa/outbound/{app}` | app → gateway | `{to, text, request_id}` |
| `wa/outbound/{app}/ack` | gateway → app | `{request_id, status, reason?}` |

## Dua identifier: `from` dan `phone_number`

**Ini temuan paling penting dalam proyek ini.**

WhatsApp kini mengirim `key.remoteJid` dalam format **LID** (`100055591735530@lid`),
bukan nomor telepon. Nomor aslinya ada di `key.senderPn` — dan tidak selalu ada.

Karena itu gateway memakai dua identifier:

| Field | Isi | Sifat | Dipakai untuk |
|---|---|---|---|
| `from` | LID | **selalu ada** | kunci teknis: membalas, rate limit, session |
| `phone_number` | `62xxx` bersih | **bisa null** | dicocokkan aplikasi dengan basis penggunanya |

**Aturan bagi aplikasi:** balas ke nilai `from` **apa adanya**. Jangan menggantinya
dengan nomor telepon — riwayat percakapan tersimpan di bawah LID, dan mengirim ke
`<nomor>@s.whatsapp.net` bisa gagal pemeriksaan `no_inbound_history`.

Tabel `identity_map` menyimpan pasangan LID↔nomor saat keduanya terlihat, sehingga
nomor tetap dikenali walau WhatsApp berhenti mengirimkannya. Gateway juga
menerjemahkan nomor → LID saat aplikasi mengirim ke nomor (`toJid`).

## Routing: bagaimana pesan menemukan aplikasinya

```
Pesan masuk
   │
   ├─ Perintah pindah aplikasi (/app, /aplikasi, /ganti)? ──→ tampilkan pilihan
   │
   ├─ Sedang menunggu jawaban menu?  ──→ proses angka pilihan
   │
   ├─ Punya session aktif (30 menit)? ──→ langsung ke aplikasi itu
   │
   └─ Tanya SEMUA aplikasi: "nomor ini milik Anda?"  (batas 5 detik)
          │
          ├─ 1 menjawab ya   ──→ route ke situ, buat session
          ├─ >1 menjawab ya  ──→ menu pilihan berisi yang menjawab ya
          └─ 0 menjawab ya   ──→ menu pilihan berisi semua aplikasi
                                  (kalau hanya 1 aplikasi: langsung route)
```

**Kenapa menu satu pilihan dihapus:** menu berisi satu opsi tidak masuk akal bagi
pengguna. Efek sampingnya berharga — saat hanya satu aplikasi terdaftar, gateway
menjadi tahan gangguan jaringan: walau route check gagal total, pesan tetap sampai.

**Perintah `/app`** memakai awalan garis miring, bukan kata biasa. Kata seperti "menu"
atau "ganti" bentrok dengan perintah aplikasi — AdaptLearn memakai `menu` dan `batal`,
kitaCatat memakai teks natural. Tidak ada aplikasi yang memakai awalan `/`.

## Aturan anti-blokir

Ditegakkan di **satu titik** (`outbound/queue.js`), sehingga tidak bisa dilangkahi oleh
aplikasi mana pun.

| Aturan | Lokasi | Cara kerja |
|---|---|---|
| Hanya balas yang chat duluan | `rateLimit/limiter.js` | `SELECT 1 FROM message_log WHERE direction='inbound' AND phone_number=?` |
| Rate limit per nomor | `rateLimit/limiter.js` | jendela 60 detik, maksimal `RATE_LIMIT_PER_MINUTE` |
| Jeda acak antar pesan | `outbound/queue.js` | `SEND_DELAY_MIN_MS` – `SEND_DELAY_MAX_MS` |
| Tanpa broadcast | seluruh kode | tidak ada fungsi kirim massal |
| Pesan grup diabaikan | `baileys/handlers.js` | `@g.us`, `status@broadcast`, `@newsletter` ditolak |

**Yang benar-benar melindungi adalah tiga aturan pertama** — terutama "hanya balas yang
memulai kontak".

**Batas kirim harian bukan aturan anti-blokir.** Tidak ada angka resmi dari WhatsApp;
semua batasan yang beredar bersifat anekdotal. Fungsi nyatanya adalah **pengaman
terhadap bug**: kalau ada kesalahan kode yang memicu loop pengiriman, batas ini memutus
sebelum ratusan pesan terkirim. Karena itu disetel jauh di atas pemakaian wajar (500),
bukan diperketat — dan tidak disetel `0`.

Kelemahannya: **kegagalannya senyap.** Saat batas tersentuh, pesan ditolak dan pengguna
tidak menerima apa pun. Watchdog lapis 5 menutup celah ini.

## Pola integrasi aplikasi

Ada tiga, dipilih menurut kemampuan aplikasinya.

### 1. Bridge khusus — *tidak dipakai lagi, disimpan sebagai rujukan*

Untuk aplikasi dengan basis pengguna sendiri yang tidak bisa menjalankan proses
long-running (PHP di shared hosting atau VPS).

Bridge adalah proses kecil di X200MA yang menerjemahkan MQTT ↔ HTTP. **Prinsipnya:
bridge meniru gateway lama yang dipakai aplikasi itu.** kitaCatat dan AdaptLearn
sama-sama sudah mendukung Fonnte, jadi bridge mengirim payload berformat Fonnte —
akibatnya logika penanganan pesan di aplikasi **tidak perlu diubah sama sekali**.

Detail penting: payload sengaja **tidak** memuat field `from`, karena `wa_webhook.php`
AdaptLearn memakai `isset($data['from'])` untuk membedakan WhaCenter dari Fonnte.

Bridge juga menyimpan **cache route check** — hasil "nomor ini user kami" disimpan 6 jam.
Alasannya terukur: 85% waktu route check habis di TLS handshake ke hosting (~0,6 detik,
kadang lebih), bukan di query database (~0,1 detik).

### 2. wa-api — **cara standar untuk SEMUA aplikasi**

Pintu masuk HTTP tetap. Aplikasi cukup memanggil satu URL dengan Bearer token.

Keputusan kuncinya: **seluruh klien API berbagi identitas `api` di gateway**, bukan satu
app per klien. Akibatnya `REGISTERED_APPS` cukup diubah sekali, ACL ditulis sekali, dan
menambah aplikasi menjadi murni operasi panel.

Klien yang punya **webhook** didaftarkan tambahan sebagai `api/<id>` dengan nama aslinya,
supaya menu pilihan menampilkan "Presensi Sekolah", bukan "api". Topik jadi bersarang
(`wa/inbound/api/presensi`) — dan justru itu yang membuat satu aturan ACL
`wa/inbound/api/+` mencakup semua klien mendatang.

**`payload_format` per klien.** Aplikasi yang dipindahkan dari bridge lama memakai
`fonnte_like` — wa-api mengirim payload meniru Fonnte apa adanya, **tanpa field `from`**,
sehingga kode PHP aplikasi tidak perlu diubah sebaris pun. Aplikasi baru memakai
`generic` (payload wa-api sendiri, memuat `from` berupa LID).

Field `from` sengaja dihilangkan pada `fonnte_like` karena kitaCatat dan AdaptLearn
mendeteksi gateway lama lewat `isset($data['from'])` — menyertakannya membuat pesan
salah masuk ke cabang parsing yang keliru, secara senyap.

**Dua cara mengenali pemilik nomor:**

| Cara | Untuk | Bagaimana |
|---|---|---|
| Daftar nomor tetap | Klien kecil (notifikasi ke 1–2 admin) | Dicocokkan langsung, tanpa panggilan jaringan |
| **Route Check URL** | Klien dengan basis pengguna sendiri (kitaCatat, AdaptLearn) | wa-api bertanya ke server aplikasi: "nomor ini pengguna Anda?" |

Route Check URL adalah **inti** dari gateway satu-nomor-banyak-aplikasi. Fonnte dan
WhaCenter tidak memerlukannya karena satu nomor hanya melayani satu aplikasi — begitu
pesan masuk, tidak ada pertanyaan siapa pemiliknya. Di sini ada.

Hasilnya di-cache (true 6 jam, false 5 menit) supaya server aplikasi tidak dibebani
berulang. Kegagalan jaringan **tidak** di-cache — gangguan sesaat tidak boleh membuat
seseorang dianggap bukan pengguna selama berjam-jam.

Klien **notifikasi-saja** tidak didaftarkan sebagai app terpisah. Mereka mengirim lewat
app `api` yang **disembunyikan dari menu** (`MENU_HIDDEN_APPS`) — terdaftar agar bisa
mengirim, tapi tidak ditawarkan ke pengguna karena memang tidak bisa membalas.

### 3. MQTT langsung

Untuk aplikasi yang bisa menjalankan proses long-running dan berada di jaringan yang
menjangkau broker. Paling sedikit lapisannya, tapi aplikasi harus mengurus sendiri
kontrak route query dan format pesannya.

## Keamanan

**Jaringan.** Semua endpoint internal terikat ke IP Tailscale, bukan `0.0.0.0`. Panel
dan wa-api **menolak berjalan** kalau dikonfigurasi `0.0.0.0` — session WhatsApp terlalu
berharga untuk diumbar karena salah konfigurasi. Pengecualian: `kitacatat-bridge`
terikat ke `localhost` dan diakses lewat Cloudflare Tunnel, karena shared hosting tidak
bisa memasang Tailscale.

**MQTT.** `allow_anonymous false`, tiap komponen punya user sendiri dengan ACL sempit.
Hanya `wa_gateway` yang berhak `wa/#`.

**Panel.** Kata sandi + cookie bertanda tangan HMAC. Database gateway dibuka
**read-only**. Penyuntingan `.env` memakai **daftar izin** — `MQTT_PASSWORD`, `DB_PATH`,
`AUTH_DIR` ditolak di lapisan penulisan, bukan sekadar disembunyikan di antarmuka.

**Tidak ada fitur kirim pesan manual di panel.** Sengaja. Fitur itu mengubah gateway
dari sistem transaksional menjadi alat siaran, dan seluruh aturan anti-blokir jadi
mudah dilanggar tanpa sengaja.

**Token API** disimpan sebagai hash SHA-256, ditampilkan sekali saat dibuat. Token
memakai heksadesimal, bukan base64 — lihat [`operasional.md`](operasional.md) untuk
alasannya.

## Basis data

SQLite di `wa-gateway/data/gateway.db`, mode WAL sehingga panel dan watchdog bisa
membaca bersamaan tanpa mengganggu penulisan.

| Tabel | Isi |
|---|---|
| `message_log` | metadata pesan: arah, kontak, aplikasi, status, waktu. **Isi pesan tidak disimpan** |
| `identity_map` | pemetaan LID ↔ nomor telepon |
| `sessions` | aplikasi aktif per kontak, dengan TTL |
| `rate_limit` | jendela hitung per nomor |
