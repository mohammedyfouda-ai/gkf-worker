# جاي في كام — relay على Cloudflare Workers

سيرفر الأونلاين للعبة. الهوست بيلعب اللعبة كلها على تليفونه؛ الـWorker بينقل الرسايل
بس بين سوكيت الهوست وسوكيت كل ضيف، فاتنين على شبكتين مختلفتين يقدروا يلعبوا.

نفس البروتوكول بالحرف زي نسخة Dart في `../gkf-relay/relay.dart`، فالعميل مش محتاج
أي تعديل.

## Endpoints

| | |
|---|---|
| `GET /healthz` | `ok` |
| `POST /room` | `{"code":"RAB12C"}` — كود `R` + 5 حروف |
| `WS /ws?room=CODE&role=host\|guest` | السوكيت |

## Frames

| | |
|---|---|
| guest → host | `{"f":"<peer>","d":<json>}` |
| host → guest | `{"t":"<peer>","d":<json>}` |
| host → relay | `{"k":"<peer>"}` (طرد ضيف) |
| relay → host | `{"sys":"peer","id":"<peer>"}` / `{"sys":"gone","id":"<peer>"}` |
| relay → guest | `{"sys":"ok"}` / `{"sys":"wait"}` / `{"sys":"no_room"}` / `{"sys":"host_gone"}` |

## تشغيل محلي

```bash
npm install
npx wrangler dev --port 8787
RELAY_URL=http://127.0.0.1:8787 dart run test/sim_relay_live.dart   # من روت المشروع
```

## نشر

```bash
npx wrangler deploy        # محتاج CLOUDFLARE_API_TOKEN
```

غرفة واحدة = Durable Object واحد (`Room`)، مساحة تخزين SQLite (دي اللي الخطة
المجانية بتسمح بيها). الكود اللي بيتحفظ: إن الغرفة محجوزة، وبيتمسح بعد 6 ساعات
من خروج الهوست. مفيش أي حاجة مدفوعة.
