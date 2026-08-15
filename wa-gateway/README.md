# WA Gateway Internal

WhatsApp gateway non-komersial untuk aplikasi internal (Adaptif E-Learning, kitaCatat, dst).
1 nomor WA untuk semua aplikasi, komunikasi antar-komponen via MQTT broker existing di X200MA.

Implementasi **Fase 1 + Fase 2** dari `wa-gateway-design-roadmap.md`.

## Prasyarat (di X200MA / Zorin OS)

- **Node.js >= 20** (disarankan LTS 22). Cek: `node --version`.
  Kalau belum ada/terlalu lama, install via [NodeSource](https://github.com/nodesource/distributions) atau `nvm`.
- MQTT broker sudah berjalan (sudah ada di X200MA).
- Nomor WA **dedicated** (bukan nomor pribadi utama) yang siap dipasangkan.

## Setup

```bash
npm install

cp .env.example .env
nano .env        # WAJIB: isi MQTT_URL (+ username/password broker Anda)

# amankan folder credential WA (aturan desain bagian 2 poin 6)
chmod 700 auth_session
```

## Pairing pertama kali (QR)

Jalankan manual dulu (JANGAN langsung via PM2, supaya QR terlihat di terminal):

```bash
npm start
```

Scan QR yang muncul: WhatsApp di HP -> **Perangkat Tertaut** -> **Tautkan perangkat**.
Setelah muncul log `WhatsApp terhubung` dan status `online` terpublish ke `wa/gateway/status`,
hentikan (Ctrl+C) lalu jalankan permanen via PM2:

```bash
npm install -g pm2
pm2 start ecosystem.config.js
pm2 save && pm2 startup   # ikuti instruksi agar auto-start saat boot
chmod 600 auth_session/*  # kunci permission file creds setelah terbentuk
```

## Uji end-to-end tanpa aplikasi nyata (Fase 2)

Terminal 1 — gateway sudah jalan (PM2 atau `npm start`).

Terminal 2 — mock app yang mengaku mengenali semua nomor:

```bash
node test/mock-app.js kitacatat --all
```

Lalu dari HP lain, kirim pesan WA apa pun ke nomor gateway. Alur yang harus terjadi:

1. Gateway publish pesan ke `wa/inbound/raw`.
2. Gateway kirim `wa/route/query/kitacatat` -> mock jawab `is_user: true`.
3. Gateway route ke `wa/inbound/kitacatat` -> mock echo balik via `wa/outbound/kitacatat`.
4. HP menerima balasan `[kitacatat] menerima: "..."` + ack `sent` tampil di console mock.

Uji skenario ambigu: jalankan 2 mock sekaligus (`kitacatat --all` dan `adaptif-elearning --all`)
-> gateway harus mengirim **menu pilihan** ke HP, dan angka balasan Anda menentukan routing.

Uji skenario tak dikenali: jalankan mock **tanpa** `--all` (dan `MOCK_KNOWN` kosong)
-> gateway juga mengirim menu pilihan (0 app mengenali).

## Kontrak untuk aplikasi (Fase 3 nanti)

- Payload & topic: lihat tabel bagian 4 di `wa-gateway-design-roadmap.md`.
- **Penting:** field `from` yang diterima app berisi JID lengkap (mis. `628xx@s.whatsapp.net`).
  Saat membalas, app WAJIB memakai nilai `from` itu apa adanya sebagai `to` —
  jangan mengubah format, supaya rate-limit & validasi inbound-history konsisten.
- Gateway hanya mengirim ke nomor yang pernah chat duluan (`no_inbound_history` kalau dilanggar).
- Ack kirim: `sent` | `failed` (dengan `reason`) | `queued` (kena rate limit, di-retry otomatis).

## Keputusan versi library

- `@whiskeysockets/baileys` dipatok **^6.7.24** — versi stable terakhir (dist-tag `legacy`).
  Versi `latest` di npm saat build (Agu 2026) adalah `7.0.0-rc14` (masih release candidate),
  sengaja tidak dipakai demi stabilitas. Kalau nanti 7.0 stable rilis, upgrade perlu diuji ulang.

## Catatan operasional

- Status gateway (retained) di topic `wa/gateway/status`: `online | offline | qr-needed`
  + heartbeat tiap 5 menit. Alert kalau tidak ada heartbeat > 10 menit (Fase 4).
- Kalau log menampilkan **"Session logout/banned"**: hapus isi `auth_session/`, jalankan
  `npm start` manual, scan QR ulang.
- Warm-up: default max 50 pesan terkirim/hari (total semua app). Naikkan bertahap lewat
  `WARMUP_DAILY_LIMIT` di `.env` setelah minggu-minggu awal berjalan mulus (Fase 4).
- Perhitungan "hari" untuk warm-up memakai hari UTC (mengikuti timestamp SQLite).
