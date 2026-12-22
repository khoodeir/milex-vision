<div dir="rtl">

<picture><source media="(prefers-color-scheme: dark)" srcset="web/logo-dark.svg"><img src="web/logo.svg" alt="MilEx" width="220"></picture>

# MilEx Vision

برنامج بيتركب على كاميرات المطعم الموجودة عندك، وبيقولك لحظة بلحظة:

- كل ترابيزة فاضية ولا مشغولة، واللي قاعدين بقالهم قد إيه وعددهم كام.
- الويتر جه وأخد الطلب ولا لسه، والأكل وصل ولا لسه.
- **تنبيه** لو ترابيزة استنت أكتر من الوقت اللي تحدده: على الشاشة بصوت، وعلى Telegram، أو Webhook لأي نظام تاني.
- تقارير: متوسط الانتظار، مدة القعدة، ساعات الزحمة، وملف Excel.

## [افتح البرنامج دلوقتي](https://khoodeir.github.io/milex-vision/)

شغال من المتصفح على طول، من غير تثبيت: مطعم تجريبي حي، أو جرّبه على فيديو من جهازك. الفيديو بيتحلل عندك ومابيترفعش لأي مكان.

[![الصالة](docs/hall.png)](https://khoodeir.github.io/milex-vision/)

كاميرات المطعم نفسها (IP و DVR) ويوتيوب والتنبيهات على Telegram محتاجين البرنامج المتسطب، لأن المتصفح مابيقدرش يوصل للكاميرات مباشرة.

## التشغيل على ويندوز

1. نزّل [Python 3.12](https://www.python.org/downloads/) وعلّم على *Add to PATH* وانت بتثبته.
2. من الصفحة دي: **Code ← Download ZIP**، وفك الضغط في مسار قصير زي `C:\milex`. المسار الطويل بيوقف التثبيت على ويندوز.
3. دوس مرتين على:
   - **`demo.bat`** عشان تشوف مطعم تجريبي شغال من غير أي كاميرا.
   - **`start.bat`** للتشغيل الحقيقي. بيفتح على <http://localhost:8088>

أول مرة بتاخد كام دقيقة عشان يحمّل المكتبات والموديل (حوالي 100 ميجا). بعد كده بيشتغل من غير إنترنت، إلا لو بتستخدم يوتيوب أو Telegram.

## الإعداد في 3 خطوات

1. **ضيف كاميرا.** Hikvision و Dahua و Tapo و Reolink و Uniview بتكتبلهم الـ IP واسم المستخدم والباسورد بس. أي ماركة تانية برابط RTSP. وكمان كاميرا USB أو ملف فيديو أو لينك يوتيوب.
2. **حدد الترابيزات.** اضغط "اكتشف لوحدك"، أو ارسم حوالين كل ترابيزة وكراسيها. ده مرة واحدة بس.
3. **عرّفه بالويتر.** اضغط على كام ويتر في الصورة، والبرنامج هيتعلم لون اليونيفورم.

## كذا كاميرا على نفس المكان

![الكاميرات](docs/cameras.png)

الترابيزة الواحدة ممكن تشوفها أكتر من كاميرا، و**بتتحسب مرة واحدة**:

- وانت بترسمها في الكاميرا التانية، اختار "نفس ترابيزة 5".
- أو علّم 4 نقط على الأرض من تبويب "أبعاد المكان" في كل كاميرا، والبرنامج هيعرف لوحده.
- لو كاميرا فصلت أو حد حجب الرؤية، التانية بتكمّل. ولو كلهم فصلوا، حالة الترابيزة بتفضل زي ما هي ومكتوب عليها "مفيش إشارة".

## إزاي تاخد أدق قراءات

| الحاجة | المطلوب |
|---|---|
| مكان الكاميرا | عالية ومايلة لتحت، والترابيزة وكراسيها باينين كلهم |
| حجم الناس | طول الشخص 10% أو أكتر من ارتفاع الصورة |
| اليونيفورم | لون مختلف عن لبس الزباين المعتاد |
| الموديل | "أعلى دقة" لكاميرا أو اتنين، و"متوازن" لحد 4، و"سريع" لأكتر من كده |
| مكان وقوف الويترز | مايكونش جوه حدود أي ترابيزة |

البرنامج بيقولك في صفحة الكاميرات لو الصورة ضلمة أو مش واضحة أو الناس بعيدة. وفي التقارير بيوضحلك نسبة القراءات اللي ماحتاجتش تصحيح يدوي، فتعرف دقته الفعلية عندك.

### حدوده

- **"الطلب اتاخد" و"الأكل وصل" استنتاج**، مبني على وقفة الويتر جنب الترابيزة وظهور أطباق وكوبايات. الكاميرا مش بتسمع الطلب. لو غلط، اضغط على الترابيزة وصححها.
- لو يونيفورم الويتر مش متحدد، تمييزه بيبقى تخمين.
- مجموعة مشيت وغيرها قعد مكانها في أقل من 45 ثانية ممكن يتحسبوا مجموعة واحدة.
- جرّبه كام يوم جنب الشغل العادي واظبط المواعيد قبل ما تعتمد عليه.

## الخصوصية والأمان

- مفيش تعرّف على وشوش، ومفيش فيديو بيتسجل أو بيتبعت بره الجهاز.
- باسوردات الكاميرات متخزنة على جهازك في `data/milex.db` من غير تشفير، ومابتظهرش في الواجهة. احمي الملف ده.
- البرنامج مقفول على جهازه بس. عشان تفتحه من موبايل على نفس الشبكة:

</div>

```powershell
$env:MILEX_PASSWORD="باسورد-طويل"; .\start.bat --host 0.0.0.0
```

<div dir="rtl">

متفتحوش على الإنترنت مباشرة، استخدم VPN. واتأكد من قوانين المراقبة عندك وحط لافتة للزباين.

## للمطورين

</div>

```
milex/sources.py    camera / file / YouTube readers with reconnect
milex/detector.py   YOLOX on ONNX Runtime
milex/tracker.py    ByteTrack-style tracking for low frame rates
milex/staff.py      waiter recognition by uniform colour
milex/tables.py     table state machine (pure logic)
milex/fusion.py     multi-camera merging
milex/engine.py     wires it all together
milex/app.py        API and WebSocket
milex/demo.py       two-camera restaurant simulator
web/                dashboard and 3D hall, no build step
web/browser/        the same engine in JavaScript, for the hosted page
index.html          hosted page (GitHub Pages)
```

```powershell
pip install -r requirements-dev.txt; python -m pytest; node --test tests/browser/
```

Faster on a GPU: replace `onnxruntime` with `onnxruntime-directml` (Windows, AMD/Intel/NVIDIA) or `onnxruntime-gpu` (CUDA).

Third party: [YOLOX](https://github.com/Megvii-BaseDetection/YOLOX) (Apache-2.0), [three.js](https://threejs.org) (MIT), [ONNX Runtime Web](https://onnxruntime.ai) (MIT), IBM Plex Sans Arabic (OFL-1.1).
