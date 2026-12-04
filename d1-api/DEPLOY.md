# HugeCloud v2 deploy

Bitta Cloudflare Worker: bot webhook (`/webhook`), Mini App (`public/`, `/app/*`), REST (`X-API-Key`),
yuklab olish (`/dl/*`) va D1. Sir qiymatlari ekranga ham, argv ga ham chiqmaydi.

## Worker
```bash
cd d1-api
npm run assets   # public/ o'zgargan bo'lsa: ?v= hash'larni yangilaydi
npm test
npx wrangler d1 execute hugecloud --remote --file=schema.sql   # faqat sxema o'zgarsa
npx wrangler deploy
```
Secret'lar: `API_KEY`, `LINK_SECRET`, `WEBHOOK_SECRET` (nusxasi `.env.deploy`, git'da yo'q), `BOT_TOKEN`.

## Botni ulash (jonli botni shu Worker'ga o'tkazadi)
`../.env` da joriy `BOT_TOKEN` bo'lsin, keyin:
```bash
node scripts/connect-telegram.js   # getMe → secret → setWebhook → menu → tavsif va buyruqlar → tekshiruv
```
Ortga qaytish: `deleteWebhook`, eski botni `RUN_MODE=all` bilan qayta ishga tushirish.

## Bridge (faqat 20 MB+ fayllarni Mini App'da ochish uchun, eski serverda)
```bash
# repo ildizida
git diff origin/main origin/feat/serverless-v2 -- api config.py services | ssh <vps> 'cd /root/big-cloud && git apply'
sed -n 's/^LINK_SECRET=//p' d1-api/.env.deploy | ssh <vps> 'cd /root/big-cloud && v=$(cat) && cp -p .env .env.bak-v2 && sed -i "/^BRIDGE_SECRET=/d;/^RUN_MODE=/d;/^MT_MEDIA_ENABLED=/d" .env && printf "\nBRIDGE_SECRET=%s\nRUN_MODE=api\nMT_MEDIA_ENABLED=true\n" "$v" >> .env && systemctl restart bigcloud'
```
`git apply` xato bersa, ikkinchi buyruq bajarilmaydi. Keyin `wrangler.toml` da
`BRIDGE_URL = "https://<host>/api/v1"` va qayta deploy. `RUN_MODE=api` eski botning polling'ini to'xtatadi.

## Fon
Vanta Cells (`public/cells.js`, `public/vendor/`, CSP sabab CDN emas, o‘zimizdan). Yorug‘da asl rang, qorong‘ida
`brightness(0.55)` (`style.css`). Ro‘yxat chizilgandan keyin yuklanadi; “harakatni kamaytirish” yoqilgan bo‘lsa o‘chiq.

## Liquid Glass
`style.css` oxiridagi blok: faqat sirtlar (joylashuv o'zgarmaydi), `blur(18px) saturate(180%)`. Telefonda
qotsa, `.card` ni o'sha `:is(...)` ro'yxatidan olib tashlash eng katta yukni kamaytiradi.

## Tezlik
- Mini App oxirgi ochiq (maxfiy bo'lmagan) ro'yxatni `localStorage` dan darhol chizadi, keyin yangilaydi.
- Birinchi ekran bitta so'rov va bitta `DB.batch` (profil, papkalar, 50 fayl).
- `getFile` yo'li isolate xotirasida va Cache API da 50 daqiqa; 5 MB gacha media va preview'lar Cache API da 1 kun.
- Vaqtlar `Server-Timing` header'ida (`auth`, `db`, `sql`, `getfile`, `fetch`, `media`).
- Preview (`/thumb/*`) faqat yangi saqlangan video/hujjatlarda; eski rasmlar 5 MB gacha o'zi preview bo'ladi.

## Cheklovlar
- Maxfiy papka — ekran qulfi (shifrlash emas); bot `/export` va chatdagi asl xabarlar ochiq.
- 20 MB+ fayl Mini App'da ochilmaydi (ko'prik ishga tushirilmagan, qaror: $0); “Chatga yuborish” ishlaydi.
- Eski SQLite ma'lumotlari D1 ga ko'chirilmaydi.
- Pro hozircha faqat bayroq (`is_pro`); narx `src/actions.js` da (100 Stars).
- Rate limit taxminiy: `[[ratelimits]]` binding + isolate ichidagi hisoblagich (`/app` 60/daq, `/dl` 30/daq,
  `/webhook` 1000/10 s). Cloudflare bir nechta isolate ishlatsa, chegaradan ko'proq o'tadi; aniq hisob kerak bo'lsa Durable Object.
- Foydalanuvchi boshiga fayl soni cheklanmagan; papkalar 500 tagacha.
- Eski bot har ishga tushganda menu tugmasi va buyruqlarni o'ziniki bilan yozadi: serverda `RUN_MODE=api` yoki to'xtatilgan bo'lsin.
