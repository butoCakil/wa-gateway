# Status & Roadmap

Diperbarui: 15 Agustus 2026

## Yang sudah berjalan

| Fase | Isi | Status |
|---|---|---|
| 1 | Gateway inti — Baileys, SQLite, MQTT, PM2 | ✅ |
| 2 | Routing auto-detect, rate limit, menu pilihan | ✅ |
| 3a | Integrasi kitaCatat (shared hosting, Cloudflare Tunnel) | ✅ live 10 Agu |
| 3b | Integrasi AdaptLearn PRE (VPS, Tailscale + HTTPS) | ✅ live 11 Agu |
| 4 | Watchdog 5 lapis, panel operator, ketahanan reboot | ✅ |
| 5 | wa-api + halaman Integrasi, nama aplikasi asli di menu | ✅ 15 Agu |

**Enam proses PM2**, semuanya auto-start saat boot dan terbukti lulus uji reboot penuh.

Volume nyata (7 hari pertama): puncak **59 pesan keluar/hari** dengan dua pengguna uji.
Batas 500/hari masih sangat lapang.

---

## Menunggu kondisi tertentu

### OTP registrasi kitaCatat — **saat ini tidak berfungsi**

Pengguna baru mendaftar lewat web, belum pernah chat gateway, sehingga OTP ditolak
`no_inbound_history`. **Pendaftaran pengguna baru kitaCatat tidak bisa diselesaikan.**

Bukan potensi masalah — ini status aktifnya. Belum mendesak karena belum ada pengguna
baru, tapi perlu diketahui.

Solusi yang direncanakan: ubah alur registrasi agar pengguna diarahkan mengirim pesan ke
bot lebih dulu (tautan `wa.me` dengan teks otomatis), baru OTP dikirim.

*Menunggu: nomor baru untuk pengujian.*

### Notifikasi anggota grup data kitaCatat

`notifyGroupMembers` mengirim pesan WA personal ke tiap anggota grup data (misal keuangan
keluarga). Anggota yang belum pernah chat gateway tidak akan menerimanya.

*Menunggu: pengujian dengan anggota nyata.*

### Memberi tahu siswa nomor bot baru

Nomor berubah dari `6287754446580` (WhaCenter, sudah nonaktif) menjadi `6285111308087`.
Panduan e-learning masih menyebut nomor lama — siswa akan mengirim ke nomor mati dan
mengira sistemnya rusak.

**Tidak butuh perubahan kode.** Ini yang paling mendesak dari tiga hal di atas.

---

## Rencana pengembangan

### Menyamaratakan perlakuan semua aplikasi

kitaCatat dan AdaptLearn saat ini "istimewa": punya bridge sendiri, terdaftar langsung di
`REGISTERED_APPS`, dan dikelola terpisah dari klien API.

Idealnya semua aplikasi diperlakukan sama — satu registri, satu cara mendaftar, satu
tempat pengaturan.

Fondasinya sudah ada: pola `api/<id>` membuktikan gateway bisa menangani app bersarang
tanpa perubahan routing, dan `MENU_HIDDEN_APPS` membuktikan visibilitas bisa dipisahkan
dari pendaftaran.

Pekerjaan yang diperlukan: memindahkan registri aplikasi dari `.env` ke penyimpanan
bersama, dan membuat gateway membacanya. **Menyentuh jalur kritis** — sebaiknya dikerjakan
saat tidak ada tekanan waktu.

### Disclaimer AI di bot e-learning

Satu baris di `wa_webhook.php`:

```php
kirim_wa($nomor, "🤖 *Jawaban AI:*\n\n{$jawaban}\n\n_⚠️ Jawaban AI bisa keliru — pastikan dengan guru atau buku._\n\n_Punya pertanyaan lain? Ketik *batal* untuk kembali._ 😊");
```

Sudah terbukti perlu: AI pernah menyebut "1906 oleh Marconi" (seharusnya 1904 oleh
Fleming) dan mengarang nama yang tidak ada kaitannya. Setelah prompt diperbaiki, kualitas
naik jauh — tapi masih keliru pada detail seperti afiliasi.

Siswa SMK cenderung menganggap jawaban rapi sebagai pasti benar. Disclaimer melatih
kebiasaan memverifikasi.

### Alert lebih dini untuk kuota

Sudah ada alert di 70% dan saat habis. Bisa ditambah: perkiraan kapan batas akan
tersentuh berdasarkan laju hari itu.

Prioritas rendah selama volume masih jauh di bawah batas.

### Override systemd untuk urutan boot

Menghilangkan `EADDRNOTAVAIL` saat boot dan potensi alarm palsu dari watchdog lapis 3B.
Perintahnya ada di [`operasional.md`](operasional.md).

Opsional — sistem sudah terbukti pulih sendiri.

### Upgrade Baileys 7.x

Saat ini dipatok `6.7.24` (dist-tag `legacy`). Versi `latest` masih release candidate.
Tunggu rilis stabil.

---

## Yang sengaja tidak dikerjakan

**Fitur kirim pesan manual di panel.** Akan mengubah gateway menjadi alat siaran dan
melemahkan seluruh aturan anti-blokir.

**Melonggarkan `no_inbound_history`.** Aturan ini yang paling membedakan sistem ini dari
pengirim spam. Kalaupun OTP perlu jalan, solusinya mengubah alur registrasi — bukan
melemahkan aturannya.

**Membatasi listener MQTT ke interface Tailscale.** Berisiko memutus perangkat LAN yang
sudah aktif memakai broker untuk keperluan lain.

---

## Pemantauan yang perlu diperhatikan seiring waktu

**Volume mendekati batas harian.** Watchdog memberi alert di 70%. Kalau sering tersentuh
dan pemakaiannya wajar, naikkan batasnya — bukan mematikan pemeriksaannya.

**Ketersediaan `senderPn`.** Sejauh ini WhatsApp konsisten mengirimkannya (0 dari 2
kontak tanpa nomor). Kalau berubah, `identity_map` menjadi satu-satunya sumber pemetaan
dan kontak baru bisa tidak dikenali aplikasi.

**Error 408 `init queries`.** Muncul konsisten. Belum terbukti berbahaya, tapi layak
dicurigai kalau gejala throttling terulang.

**Memori proses.** Naik-turun wajar (heap V8). Yang perlu dicurigai adalah kenaikan terus
tanpa pernah turun.

**Kualitas jawaban AI e-learning.** Prompt sudah membedakan penjelasan konsep (percaya
diri) dari fakta spesifik (hati-hati). Halusinasi turun jauh tapi tidak hilang — periksa
sesekali dengan pertanyaan yang jawabannya Anda ketahui.
