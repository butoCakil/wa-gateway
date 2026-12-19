# Pendaftaran nomor mitra lewat chat

Mitra memasang nomor WhatsApp-nya sendiri sebagai nomor bot aplikasinya, tanpa login ke panel.
Rancangan lengkap ada di dokumen spesifikasi multi-nomor; berkas ini hanya ringkasan operasional.

## Mengaktifkan (bawaan MATI)

Di `.env` gateway:

```
REGISTRATION_ENABLED=1
CLIENTS_FILE=/home/ben/wa-api/clients.json     # sama dengan CLIENTS_FILE wa-api
PUBLIC_API_URL=https://waapi.simbiot.id         # dicantumkan di pesan ke mitra
PANEL_URL=http://100.x.y.z:8090                 # tautan panel di pesan ke admin (opsional)
```

Lalu atur nomor admin di panel (menu **Nomor WA** → "Pemberitahuan ke nomor saya"), dan restart `wa-gateway`.
Nomor admin harus pernah chat ke nomor default. Tanpa nomor admin, permintaan tetap masuk dan bisa
disetujui lewat panel (menu **Pendaftaran**), tetapi tidak ada pemberitahuan chat.

## Alur

1. Mitra (dari HP calon nomor bot) mengirim `DAFTAR NOMOR GATEWAY` ke nomor default, lalu menjawab wawancara:
   nama aplikasi, ID teknis, webhook URL, route check URL, penerima notifikasi, admin aplikasi (maks 2).
   `BATAL` kapan saja; 30 menit tanpa jawaban membatalkan sendiri. Maks 5 percobaan/hari per pengirim, 10 permintaan menunggu.
2. Admin menerima ringkasan + kode (mis. `K7M2`) dan membalas `SETUJU K7M2` / `TOLAK K7M2` dari nomor admin,
   atau memeriksa/menyunting/memutuskan di panel (**Pendaftaran**).
3. Disetujui: akun dibuat di `accounts.json` (status `linking`), mitra menerima kode tautan 8 karakter
   (WhatsApp → Perangkat tertaut → Tautkan dengan nomor telepon). Admin aplikasi diminta membalas `ADMIN K7M2`.
4. Setelah tertaut: klien dibuat di `clients.json`, aplikasi webhook masuk `REGISTERED_APPS`, token API dikirim ke
   chat mitra (hanya sekali; yang tersimpan hanya hash).

Perintah mitra setelah aktif (ke nomor default, dari nomor bot): `STATUS NOMOR GATEWAY`, `KODE TAUTAN` (kode baru;
bila nomor logout, sesi lama dihapus dan ditautkan ulang).

Pemberitahuan: tertaut / logout (ke admin, nomor bot, admin aplikasi terkonfirmasi), terputus > 10 menit
(admin dan admin aplikasi). Telegram untuk logout/terputus tetap dikirim wa-watchdog.

## Keamanan

- Webhook/route check dari pendaftaran wajib `https` dan hostnya harus menunjuk alamat publik (ditolak:
  localhost, IP privat, 100.64.0.0/10 Tailscale, `*.local`, `*.ts.net`, dst.). Diperiksa saat mendaftar,
  dan diperiksa lagi SETIAP wa-api memanggil (klien bertanda `origin: "registrasi"` di clients.json): alamat
  diperiksa di dalam koneksi itu sendiri sehingga DNS rebinding tidak lolos, dan redirect tidak diikuti.
  Klien buatan panel (boleh http/Tailscale) tidak terkena aturan ini.
- Hanya nomor admin yang bisa `SETUJU`/`TOLAK` lewat chat; tidak ada yang terjadi tanpa persetujuan.
- Keputusan dari panel ditulis ke `registrations-keputusan.json` (panel tidak menulis DB gateway).

## wa-api: nomor per akun

Isi `ACCOUNTS_FILE=/home/ben/wa-gateway/accounts.json` di `.env` wa-api (lalu restart wa-api; `perbarui` melakukannya
untuk kode, tetapi `.env` tidak disentuh). Klien yang app-nya (`api/<id>`) dipetakan ke nomor lain menerima nomor itu di
payload webhook: `device` (format `fonnte_like`) dan `gateway_number` (format `generic`, field baru). Klien lain tetap
memakai `BOT_DEVICE_NUMBER`. Pesan ke nomor yang sedang logout/nonaktif dijawab HTTP 422 `account_offline` dengan
keterangan yang bisa ditindaklanjuti.

## Salah langkah dan penyalahgunaan (diuji di `test/pendaftaran-salah.js`)

- **Banjir pesan** dari pengirim tak dikenal: balasan dibatasi 60/hari per pengirim dan 300/jam total
  (`REG_MAX_REPLIES_PER_SENDER`, `REG_MAX_REPLIES_PER_HOUR`), supaya kuota harian nomor default tidak habis.
  Lewat batas, pesan tetap dianggap pendaftaran tetapi tidak dibalas.
- **Berkas rusak** (`accounts.json` / `clients.json`): tidak pernah ditimpa. Persetujuan gagal dengan pesan jelas
  dan permintaan tetap menunggu; bisa diulang setelah berkas diperbaiki.
- **Tautan terhenti di tengah jalan** (berkas/.env tak bisa ditulis): penyelesaian diulang otomatis (maks 5 kali,
  tiap menit), idempoten (klien tidak ganda, klien buatan Benny tidak pernah tertimpa), admin diberi tahu.
  Token yang gagal terkirim diberitahukan ke admin; buat token baru di panel (Integrasi → Token baru).
- **Akun dihapus manual** saat menunggu tautan: permintaannya dianggap batal, nomor/ID bebas lagi.
- **Salah setuju / berubah pikiran** sebelum tertaut: `BATALKAN <kode>` lewat chat, atau tombol Batalkan di panel
  (bagian "Menunggu nomor tertaut"). Akun dan sesinya dihapus, pendaftar diberi tahu. Nomor yang sudah AKTIF
  hanya bisa dinonaktifkan lewat panel (menu Nomor WA).
- `SETUJU`/`TOLAK` ganda, kode ngawur, atau dari nomor lain: tidak berbuat apa-apa (nomor lain tidak dibalas).
