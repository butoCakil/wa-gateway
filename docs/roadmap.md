# Status & Roadmap

Diperbarui: 18 Agustus 2026

## Yang sudah berjalan

| Fase | Isi | Status |
|---|---|---|
| 1 | Gateway inti — Baileys, SQLite, MQTT, PM2 | ✅ |
| 2 | Routing auto-detect, rate limit, menu pilihan | ✅ |
| 3a | Integrasi kitaCatat (shared hosting, Cloudflare Tunnel) | ✅ live 10 Agu |
| 3b | Integrasi AdaptLearn PRE (VPS, Tailscale + HTTPS) | ✅ live 11 Agu |
| 4 | Watchdog 5 lapis, panel operator, ketahanan reboot | ✅ |
| 5 | wa-api + halaman Integrasi, nama aplikasi asli di menu | ✅ 15 Agu |
| 6 | **Menyamaratakan semua aplikasi** — kitaCatat & AdaptLearn pindah ke wa-api | ✅ 18 Agu |

**Empat proses PM2** (`wa-gateway`, `wa-api`, `wa-ui`, `wa-watchdog`), semuanya auto-start
saat boot. Dua bridge khusus sudah dipensiunkan — foldernya masih di disk sebagai jalur
rollback, tapi tidak dijalankan.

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

### Fitur "Ubah" klien di panel Integrasi

Saat ini klien API hanya bisa **ditambah, dihapus, dinonaktifkan, atau dibuatkan token
baru** — tidak ada cara menyunting URL atau nomor tanpa menghapus dan membuat ulang.
Selama migrasi 18 Agu, itu memaksa hapus-buat-ulang berkali-kali dan menjadi sumber
kesalahan salin-tempel.

Tabel klien juga belum menampilkan **Route Check URL** (hanya Webhook), sehingga tidak
bisa diperiksa dari antarmuka.

### Alert lebih dini untuk kuota

Sudah ada alert di 70% dan saat habis. Bisa ditambah: perkiraan kapan batas akan
tersentuh berdasarkan laju hari itu.

Prioritas rendah selama volume masih jauh di bawah batas.

### Override systemd untuk urutan boot

Menghilangkan `EADDRNOTAVAIL` saat boot dan potensi alarm palsu dari watchdog lapis 3B.
Perintahnya ada di [`operasional.md`](operasional.md).

Opsional — sistem sudah terbukti pulih sendiri.

### Kartu "Route Check URL" di App Settings aplikasi

kitaCatat sudah punya kartu "Webhook URL" yang menampilkan URL lengkap dengan tombol
salin. Route Check URL belum. Karena keduanya memakai token yang sama, rumusnya hanya
mengganti nama berkas — tapi kartu tersendiri akan mengurangi salah ketik.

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
