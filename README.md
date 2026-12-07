# Antikor.uz Telegram bot

Bitta til (o‘zbek kirill), bitta post, bitta **🚀 Nashr etish** tugmasi: bot postni saytga yuboradi va u darhol `PUBLISHED` holatida ko‘rinadi. Admin panelda qo‘shimcha tasdiqlash yo‘q, admin saytga kirishi shart emas.

## Ishlash tartibi
1. `/new` (yoki menyudagi ➕): **sarlavha → matn → kategoriya** (`GET /api/bot/categories`) **→ rasm** (bittadan yoki albom; yo‘q bo‘lsa «Rasmsiz davom etish») **→ 📋 ko‘rib chiqish**.
2. Ko‘rib chiqishda: 🚀 Nashr etish / ✏️ Kategoriya / 🛠 Tahrirlash (sarlavha, matn, muqova, rasmni olib tashlash) / ❌ Bekor qilish.
3. **🚀 Nashr etish** → multipart so‘rov `POST /api/bot/posts` + `Idempotency-Key` + `X-Telegram-User-Id`. Muvaffaqiyatda bot post nomi va jamoat havolasini ko‘rsatadi; xatoda sayt bergan haqiqiy sababni.
4. Kanalga post tushsa (ixtiyoriy) bot adminga xabar beradi va u ham xuddi shu tartibda (kategoriya → ko‘rib chiqish → nashr) saytga chiqariladi.

Bot "nashr etildi" deb faqat sayt javobida `status: "PUBLISHED"` bo‘lsa aytadi. Muvaffaqiyatsizlikda post bazada saqlanadi, 🔁 qayta yuborish dublikat yaratmaydi.

**Ruxsat:** botdagi `ADMIN_ID` ro‘yxati bilan bir qatorda sayt serveri ham `X-Telegram-User-Id` ni o‘zining `TELEGRAM_ADMIN_IDS` ro‘yxati bilan tekshiradi (ro‘yxat bo‘sh bo‘lsa hech kim nashr qila olmaydi). Ikkala joyga bir xil ID yozing. Eslatma: `API_SECRET`ni biladigan kishi ID ni o‘zi yozishi mumkin, shuning uchun maxfiy kalitni faqat botda saqlang.

Buyruqlar: `/new /start /help /pending /failed /stats /cancel`.

## O‘rnatish va yangilash
```bash
cd forjob_bot
python -m venv .venv && source .venv/bin/activate        # Windows: .venv\Scripts\activate
pip install -r requirements.txt                          # yangi kutubxona kerak emas
cp .env.example .env                                     # va qiymatlarni to‘ldiring
python -m unittest discover -s tests -v                  # testlar
python main.py                                           # ishga tushirish
```
Eski `bot_data.sqlite3` o‘z joyida qoladi: birinchi ishga tushishda avtomatik migratsiya qilinadi va `bot_data.sqlite3.bak-v0-<vaqt>` zaxira nusxasi olinadi.
**Bir vaqtda faqat bitta bot nusxasi ishlasin** (aks holda Telegram `Conflict` xatosi).

## Cheklovlar
- Rasm: JPEG/PNG/WebP (fayl imzosi bo‘yicha), har biri ≤ 5 MB, bir postda ≤ 10 ta. Jami so‘rov ≤ 4.2 MB (Vercel 4.5 MB chegarasi): kattaroq bo‘lsa bot kichikroq Telegram o‘lchamini tanlaydi, bo‘lmasa rasmni olib tashlashni so‘raydi.
- Video, GIF, audio, hujjat, stiker yuborilmaydi (adminga tushuntiriladi).
- Matnsiz (faqat rasm) post: tasdiqlashdan oldin matn kiritish shart (sayt `text` talab qiladi).
- Telegram Bot API fayl yuklab olish chegarasi 20 MB (rasmlar uchun muammo emas).
