const $ = (s, r = document) => r.querySelector(s)
const $$ = (s, r = document) => [...r.querySelectorAll(s)]
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
const page = $('#page')
// On GitHub Pages the whole program runs in the browser; on the restaurant PC a server feeds it.
const web = 'web' in document.documentElement.dataset ? await import('./browser/backend.js').catch(() => import('./browser/backend.js?again')) : null
const ZIP = 'https://github.com/khoodeir/milex-vision/archive/refs/heads/main.zip'
const PHASE = { empty: 'فاضية', waiting: 'مستنية حد ياخد الطلب', ordered: 'الطلب اتاخد', eating: 'بياكلوا' }
const STATUS = { live: 'شغالة', connecting: 'بتبدأ', offline: 'مقطوعة' }

let config, state, skew = 0, view = {}, leave = () => {}
let soundOn = localStorage.sound === '1', audio
let known = null

// ---------------------------------------------------------------- helpers
async function api(path, method = 'GET', body) {
  if (web) return web.api(path, method, body)
  const r = await fetch('/api/' + path, {
    method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body && JSON.stringify(body),
  })
  if (r.status === 401 && path !== 'login') { login(); throw new Error('محتاج تسجل دخول') }
  const data = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(typeof data.detail === 'string' ? data.detail : 'راجع البيانات اللي كتبتها')
  return data
}
function toast(text, bad = false) {
  const el = document.createElement('div')
  el.className = 'toast' + (bad ? ' bad' : '')
  el.textContent = text
  $('#toasts').append(el)
  setTimeout(() => el.remove(), bad ? 12000 : 4000)
}
const run = fn => async e => { e?.preventDefault?.(); try { await fn(e) } catch (err) { toast(err.message, true) } }
const refresh = async () => { config = await api('config') }
const two = n => String(n).padStart(2, '0')
function clock(sec) {
  sec = Math.max(0, Math.floor(sec))
  const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60
  return h ? `${h}:${two(m)}:${two(sec % 60)}` : `${two(m)}:${two(sec % 60)}`
}
const time = ts => new Date(ts * 1000).toLocaleTimeString('ar-EG-u-nu-latn', { hour: 'numeric', minute: '2-digit' })
const mins = s => s == null ? '–' : s < 60 ? `${Math.round(s)} ث` : `${Math.round(s / 60)} د`
const since = ts => `<span class="num" data-since="${ts}"></span>`
function tickClocks() {
  const now = Date.now() / 1000 + skew
  for (const el of $$('[data-since]')) el.textContent = clock(now - el.dataset.since)
}
setInterval(tickClocks, 500)
/** Replace markup only when it really changed, so buttons never vanish under a click. */
function paint(el, html) {
  if (!el || el._html === html) return
  el._html = html
  el.innerHTML = html
  tickClocks()
}

// ---------------------------------------------------------------- live link
function receive(s) {
  state = s
  skew = state.now - Date.now() / 1000
  watchAlerts()
  banner()
  view.update?.()
}
function connect() {
  if (web) return web.subscribe(receive)
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`)
  ws.onmessage = e => {
    $('#link').textContent = ''
    receive(JSON.parse(e.data))
  }
  ws.onclose = () => { $('#link').textContent = 'الاتصال بالبرنامج اتقطع'; setTimeout(connect, 2000) }
}
function banner() {
  const out = []
  const demo = 'مطعم تجريبي بمحاكاة وأوقات قصيرة، مش بيانات حقيقية.'
  if (config.demo) out.push(`<div class="note"><span>${demo}</span>${web ? '<button class="btn primary" data-try>جرّبه على فيديو بتاعك</button>' : ''}</div>`)
  else if (web) out.push('<div class="note"><span>الفيديو بيتحلل على جهازك ومابيترفعش. لو قفلت الصفحة هتبدأ من جديد.</span><button class="btn" data-demo>ارجع للمطعم التجريبي</button></div>')
  if (state.model.error) out.push(`<div class="banner bad">${esc(state.model.error)}</div>`)
  for (const [k, v] of Object.entries(state.delivery || {}))
    if (v) out.push(`<div class="banner bad">آخر تنبيه ماوصلش على ${esc(k)} (${esc(v)})</div>`)
  paint($('#banner'), out.join(''))
}
$('#banner').onclick = run(async e => {
  if (e.target.closest('[data-try]')) addCamera()
  if (e.target.closest('[data-demo]')) { await api('demo', 'POST'); await refresh(); known = null; location.hash = 'hall'; go() }
})
function watchAlerts() {
  const ids = new Set(state.alerts.map(a => a.id))
  if (known) for (const a of state.alerts) if (!known.has(a.id)) {
    if (document.body.dataset.page !== 'hall') toast(a.text, true)      // the hall shows it already
    if (soundOn) {
      chime(a.level)
      if (window.Notification?.permission === 'granted') new Notification('MilEx', { body: a.text, tag: 'a' + a.id })
    }
  }
  known = new Set([...(known || []), ...ids])
}
function chime(level) {
  audio ??= new AudioContext()
  audio.resume()
  for (let i = 0; i < level + 1; i++) for (const [f, d] of [[784, 0], [1047, .16]]) {
    const o = audio.createOscillator(), g = audio.createGain(), t = audio.currentTime + i * .55 + d
    o.frequency.value = f
    g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(.25, t + .02); g.gain.exponentialRampToValueAtTime(.001, t + .35)
    o.connect(g).connect(audio.destination); o.start(t); o.stop(t + .4)
  }
}
function soundButton() { $('#sound').textContent = soundOn ? 'الصوت شغال' : 'شغّل صوت التنبيهات'; $('#sound').setAttribute('aria-pressed', soundOn) }
$('#sound').onclick = async () => {
  soundOn = !soundOn
  localStorage.sound = soundOn ? '1' : '0'
  soundButton()
  if (soundOn) { chime(0); await window.Notification?.requestPermission?.() }
}

// ---------------------------------------------------------------- hall
const label = t => t.blind ? 'مفيش إشارة' : t.late ? 'اتأخرنا عليهم' : PHASE[t.phase]
const tone = t => t.late ? 'late' : t.phase
function card(t) {
  const from = { waiting: t.seated_at, ordered: t.order_at, eating: t.served_at }[t.phase]
  return `<button class="card ${tone(t)}" data-open="${t.id}" ${t.phase === 'empty' ? 'disabled' : ''}>
    <span class="name">${esc(t.name)}</span><span class="state">${label(t)}</span>
    <span class="big">${from ? since(from) : '–'}</span>
    <span class="muted">${from ? `${t.guests} أفراد` : `${t.seats} كراسي`}</span></button>`
}
/** Everything about one table, plus the manual corrections. */
async function openTable(id) {
  const d = $('#dialog'), t = state.tables.find(t => t.id === id)
  if (!t || t.phase === 'empty') return
  const past = await api(`tables/${id}/visits`)
  const step = (name, a, b, now) => `<li class="${b ? 'done' : now ? 'now' : ''}">${name}<span class="num">${b ? clock(b - a) : now ? since(a) : '–'}</span></li>`
  const acts = {
    waiting: '<button class="btn primary" data-act="ordered">الطلب اتاخد</button>',
    ordered: '<button class="btn primary" data-act="served">الأكل وصل</button><button class="btn" data-act="undo">لسه ماطلبوش</button>',
    eating: '<button class="btn" data-act="undo">لسه ماطلبوش</button>',
  }[t.phase]
  d.oncancel = null
  d.innerHTML = `<div class="form ${tone(t)}"><div class="head"><h2>ترابيزة ${esc(t.name)}</h2><span class="state">${label(t)}</span></div>
    <ol class="line">${step('لحد الطلب', t.seated_at, t.order_at, t.phase === 'waiting')}${step('لحد الأكل', t.order_at, t.served_at, t.phase === 'ordered')}${step('بياكلوا', t.served_at, null, t.phase === 'eating')}</ol>
    <p class="muted">${t.guests} أفراد، قعدوا الساعة ${time(t.seated_at)}. ${t.order_source === 'manual' ? 'الطلب اتسجل يدوي.' : ''} ${t.views > 1 ? `شايفاها ${t.views} كاميرات وبتتحسب مرة واحدة.` : ''}</p>
    <div class="panel"><p>القراءة مش مظبوطة؟ صححها من هنا:</p><div class="row">${acts}<button class="btn" data-act="clear">مشيوا</button></div></div>
    ${past.length ? `<div><p class="muted">آخر زيارات</p><ul class="list">${past.map(v => `<li><span>${time(v.seated_at)}</span><span class="muted">استنوا ${v.order_at ? mins(v.order_at - v.seated_at) : '–'}، قعدوا ${mins(v.left_at - v.seated_at)}</span></li>`).join('')}</ul></div>` : ''}
    <div><button class="btn text" data-x>قفل</button></div></div>`
  $('[data-x]', d).onclick = () => d.close()
  for (const b of $$('[data-act]', d)) b.onclick = run(async () => { d.close(); await api(`tables/${id}/${b.dataset.act}`, 'POST') })
  tickClocks()
  d.showModal()
}
const FILTERS = [['all', 'الكل', () => true], ['waiting', 'مستنية طلب', t => t.phase === 'waiting'],
  ['busy', 'مشغولة', t => t.phase !== 'empty'], ['free', 'فاضية', t => t.phase === 'empty']]
function hall() {
  let filter = 'all', scene = null, left = false
  page.innerHTML = `<section class="floor3d"><h1 class="sr">الصالة</h1><div class="world" id="world"></div>
      <ul class="alerts" id="alerts"></ul>
      <button class="btn glass" id="tv">شاشة كاملة</button>
      <div class="kpis glass" id="kpis"></div></section>
    <section class="panel" id="list"><div class="head"><div class="tabs" id="filters"></div>
      <ul class="key"><li class="waiting">مستنية طلب</li><li class="ordered">الطلب اتاخد</li><li class="eating">بياكلوا</li><li class="late">اتأخرنا</li></ul></div>
      <div class="cards" id="cards"></div></section>`
  import('./scene.js').then(m => { if (!left) { scene = new m.Hall($('#world'), id => run(() => openTable(id))()); if (state) view.update() } })
    .catch(e => { console.warn(e); $('.floor3d')?.classList.add('flat') })
  const slots = new Map(), cards = $('#cards')
  $('#tv').onclick = () => document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()
  const view = {
    update() {
      const k = state.kpi
      paint($('#kpis'), [[`${k.busy}<small> من ${k.tables}</small>`, 'ترابيزات مشغولة'], [k.free, 'فاضية'],
        [k.waiting, 'مستنية طلب'], [k.guests, 'زباين دلوقتي'], [k.staff, 'ويترز في الصالة']]
        .map(([v, l]) => `<div><b>${v}</b><span>${l}</span></div>`).join(''))
      paint($('#filters'), FILTERS.map(([id, name, f]) => `<button data-f="${id}" class="${filter === id ? 'on' : ''}">${name} <span class="muted">${state.tables.filter(f).length}</span></button>`).join(''))
      paint($('#alerts'), state.alerts.map(a => `<li><div class="t">${esc(a.text)} <span class="muted">${time(a.ts)}</span></div>
        <span>${a.table_id ? `<button class="btn" data-open="${a.table_id}">شوف الترابيزة</button>` : ''}<button class="btn text" data-ack="${a.id}">تمام</button></span></li>`).join(''))
      if (scene && state.tables.length) {
        scene.update(state, config.settings.floor_size)
        for (const t of state.tables) {
          const el = scene.tags.get(t.id), from = { waiting: t.seated_at, ordered: t.order_at, eating: t.served_at }[t.phase]
          el.className = `tag ${tone(t)}`
          paint(el, `<b>${esc(t.name)}</b>${from ? since(from) : ''}<span class="sr">${label(t)}</span>`)
        }
      }
      $('.floor3d').classList.toggle('blank', !state.tables.length)
      const show = state.tables.filter(FILTERS.find(f => f[0] === filter)[2])
      if (!show.length) {
        slots.clear()
        return paint(cards, state.tables.length ? '<p class="muted">مفيش ترابيزات هنا دلوقتي.</p>'
          : `<div class="nothing"><h2>ابدأ في 3 خطوات</h2><ol class="steps"><li>ضيف كاميرا من صفحة الكاميرات.</li><li>حدد مكان كل ترابيزة على الصورة، مرة واحدة بس.</li><li>اضغط على ويتر عشان البرنامج يتعلم اليونيفورم.</li></ol><a href="#cameras">روح للكاميرات</a></div>`)
      }
      if (cards._html != null) { cards._html = null; cards.innerHTML = '' }
      for (const [id, el] of slots) if (!show.some(t => t.id === id)) { el.remove(); slots.delete(id) }
      // Fixed order: staff learn where each table is, so cards never jump around.
      show.forEach((t, i) => {
        if (!slots.has(t.id)) { const d = document.createElement('div'); d.className = 'slot'; slots.set(t.id, d) }
        const el = slots.get(t.id)
        paint(el, card(t))
        if (cards.children[i] !== el) cards.insertBefore(el, cards.children[i] || null)
      })
    },
  }
  page.onclick = run(async e => {
    const open = e.target.closest('[data-open]'), ack = e.target.closest('[data-ack]'), f = e.target.closest('[data-f]')
    if (open) await openTable(+open.dataset.open)
    if (ack) await api(`alerts/${ack.dataset.ack}/ack`, 'POST')
    if (f) { filter = f.dataset.f; view.update() }
  })
  view.leave = () => { left = true; scene?.stop() }
  return view
}
document.addEventListener('fullscreenchange', () => document.body.classList.toggle('tv', !!document.fullscreenElement))

// ---------------------------------------------------------------- video stage
function stage(id, el, width = 960) {
  el.innerHTML = `${web ? '' : '<img alt="">'}<svg preserveAspectRatio="none"></svg><div class="msg">بنوصل بالكاميرا…</div>`
  const img = $('img', el), svg = $('svg', el)
  const fit = (w, h) => { s.seen = true; s.h = 1000 * h / w; el.style.aspectRatio = `${w}/${h}`; svg.setAttribute('viewBox', `0 0 1000 ${s.h}`) }
  let alive = true, timer
  const next = wait => { timer = setTimeout(() => { if (alive) img.src = `/api/cameras/${id}/frame.jpg?w=${width}&t=${Date.now()}` }, wait) }
  const s = {
    el, svg, w: 1000, h: 562, extra: '', seen: false,
    draw(tracks = true) {
      const cam = state?.cameras.find(c => c.id === id)
      if (!cam) return
      el.classList.toggle('live', (cam.status === 'live' || !!web && !cam.error) && s.seen)
      $('.msg', el).textContent = cam.error || STATUS[cam.status] + '…'
      const pts = poly => poly.map(([x, y]) => `${x * s.w},${y * s.h}`).join(' ')
      const zones = config.zones.filter(z => z.camera_id === id).map(z => {
        const t = state.tables.find(t => t.id === z.table_id)
        const cx = z.polygon.reduce((a, p) => a + p[0], 0) / z.polygon.length * s.w
        const top = Math.max(26, Math.min(...z.polygon.map(p => p[1])) * s.h - 8)
        return `<polygon class="zone ${t?.phase || ''} ${t?.late ? 'late' : ''}" points="${pts(z.polygon)}"/><text x="${cx}" y="${top}">${esc(t?.name)}</text>`
      }).join('')
      const who = tracks ? cam.tracks.map(({ box: [a, b, c, d], staff }) =>
        `<rect class="who ${staff ? 'staff' : ''}" x="${a * s.w}" y="${b * s.h}" width="${(c - a) * s.w}" height="${(d - b) * s.h}" rx="4"/>`).join('') : ''
      paint(svg, zones + who + s.extra)
    },
    at(e) { const r = el.getBoundingClientRect(); return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height].map(v => +Math.min(1, Math.max(0, v)).toFixed(4)) },
    pts: poly => poly.map(([x, y]) => `${x * s.w},${y * s.h}`).join(' '),
    stop() { alive = false; clearTimeout(timer); if (web) pic.stop(); else img.src = '' },
  }
  let pic
  if (web) { pic = web.picture(id, fit); el.prepend(pic.el); return s }
  img.onload = () => {
    if (!alive) return
    fit(img.naturalWidth, img.naturalHeight)
    next(document.hidden ? 2000 : 120)
  }
  img.onerror = () => { if (alive) next(1500) }
  next(0)
  return s
}

// ---------------------------------------------------------------- cameras
/** What to fix on this camera to get better readings. */
function hints(live, id) {
  const all = [...live.hints]
  if (live.status === 'live') {
    if (!config.zones.some(z => z.camera_id === id)) all.push('لسه مفيش ترابيزات متحددة في الكاميرا دي')
    if (!config.demo && !config.settings.staff_colors.length) all.push('لون يونيفورم الويتر مش متحدد، فتمييزه هيبقى تقريبي')
  }
  return all.map(h => `<li>${esc(h)}</li>`).join('')
}
function cameras() {
  page.innerHTML = `<div class="head"><h1>الكاميرات</h1><button class="btn primary" id="add">ضيف كاميرا</button></div><div class="cams" id="cams"></div>`
  $('#add').onclick = addCamera
  const stages = []
  if (!config.cameras.length) $('#cams').innerHTML = `<div class="nothing"><h2>لسه مفيش كاميرات</h2>
    <p class="muted">البرنامج بيشتغل مع كاميرات IP اللي عندك، أو كاميرا USB، أو ملف فيديو، أو لينك يوتيوب للتجربة.</p></div>`
  for (const c of config.cameras) {
    const d = document.createElement('article')
    d.className = 'cam'
    d.innerHTML = `<div class="stage"></div><div class="head"><div><h2>${esc(c.name)}</h2><p class="muted" data-info></p></div>
      <div class="row">${c.enabled ? `<a class="btn" style="display:grid;place-content:center;text-decoration:none" href="#camera/${c.id}">الترابيزات والإعداد</a>` : ''}
      <button class="btn text" data-toggle>${c.enabled ? 'وقّف' : 'شغّل'}</button><button class="btn text danger" data-del>امسح</button></div></div>`
    d.insertAdjacentHTML('beforeend', '<ul class="hints"></ul>')
    $('#cams').append(d)
    $('[data-toggle]', d).onclick = run(async () => { await api(`cameras/${c.id}`, 'PATCH', { enabled: !c.enabled }); await refresh(); go() })
    $('[data-del]', d).onclick = run(async () => {
      if (!confirm(`نمسح "${c.name}" والترابيزات اللي مش باينة غير فيها؟`)) return
      await api(`cameras/${c.id}`, 'DELETE'); await refresh(); go()
    })
    if (c.enabled) stages.push([stage(c.id, $('.stage', d), 640), c, $('[data-info]', d)])
    else { $('.stage', d).innerHTML = '<div class="msg">متوقفة</div>'; $('[data-info]', d).textContent = c.area }
  }
  return {
    update() {
      for (const [s, c, info] of stages) {
        s.draw()
        const live = state.cameras.find(x => x.id === c.id)
        if (live) paint($('.hints', info.closest('.cam')), hints(live, c.id))
        if (live) info.textContent = `${c.area}، ${STATUS[live.status]}${live.fps && !config.demo ? `، ${live.fps} تحليل في الثانية` : ''}`
      }
    },
    leave() { stages.forEach(([s]) => s.stop()) },
  }
}
function addCamera() {
  const d = $('#dialog')
  const areas = [...new Set(config.cameras.map(c => c.area).concat('الصالة'))]
  d.innerHTML = `<form><h2>كاميرا جديدة</h2>
    <label>النوع<select name="kind">${web ? '<option value="upload">فيديو من جهازك</option><option value="webcam">كاميرا الجهاز ده</option><option value="pc">كاميرات المطعم أو يوتيوب</option>' : ''}
      <option value="ip" data-pc>كاميرا مراقبة (IP / DVR / NVR)</option><option value="youtube" data-pc>لينك يوتيوب</option>
      <option value="file" data-pc>ملف فيديو على الجهاز</option><option value="usb" data-pc>كاميرا USB</option></select></label>
    <div class="form" id="fields"></div>
    <div class="two common"><label>اسم الكاميرا<input name="name" required maxlength="60" value="كاميرا ${config.demo && web ? 1 : config.cameras.length + 1}"></label>
    <label>المكان<input name="area" list="areas" value="${esc(areas[0])}" required><datalist id="areas">${areas.map(a => `<option value="${esc(a)}">`).join('')}</datalist></label></div>
    <p class="muted common">الكاميرات اللي شايفة نفس المكان اكتبلها نفس اسم المكان، عشان محدش يتحسب مرتين.</p>
    <p class="err" hidden></p>
    <div class="row"><button class="btn primary">ضيف الكاميرا</button><button type="button" class="btn text" data-x>إلغاء</button></div></form>`
  if (web) $$('[data-pc]', d).forEach(o => o.remove())
  const f = $('form', d), fields = $('#fields', d)
  const forms = {
    upload: '<label>ملف الفيديو (MP4 أو WebM)<input name="blob" type="file" accept="video/*" required></label><p class="muted">بيتحلل على جهازك ومابيترفعش لأي مكان. أول مرة بيحمّل موديل الذكاء الاصطناعي، من 20 لـ 60 ميجا.</p>',
    webcam: '<p class="muted">المتصفح هيطلب إذن الكاميرا. الصورة بتفضل على جهازك.</p>',
    pc: `<p>المتصفح مابيقدرش يوصل لكاميرات الشبكة ولا يوتيوب مباشرة. البرنامج المتسطب على جهاز المطعم بيشغّلهم.</p><p><a href="${ZIP}">نزّل البرنامج لويندوز</a>، فك الضغط في <span class="num">C:\\milex</span>، وشغّل <span class="num">start.bat</span>.</p>`,
    ip: `<label>ماركة الكاميرا<select name="brand"><option value="hikvision">Hikvision / HiLook</option><option value="dahua">Dahua / Imou</option>
        <option value="tapo">TP-Link Tapo</option><option value="reolink">Reolink</option><option value="uniview">Uniview</option><option value="">ماركة تانية: معايا رابط RTSP</option></select></label><div class="form" id="ip"></div>`,
    youtube: '<label>لينك الفيديو<input name="url" class="ltr" required placeholder="https://www.youtube.com/watch?v=…"></label>',
    file: '<label>مسار الملف على الجهاز<input name="url" class="ltr" required placeholder="C:\\Videos\\restaurant.mp4"></label>',
    usb: '<label>رقم الكاميرا (الأولى 0)<input name="url" class="ltr" required value="0" inputmode="numeric"></label>',
  }
  const ipFields = () => {
    $('#ip', d).innerHTML = f.brand.value ? `<div class="two"><label>عنوان IP<input name="host" class="ltr" required placeholder="192.168.1.64"></label>
        <label>رقم القناة في الـ DVR<input name="channel" type="number" min="1" max="256" value="1"></label>
        <label>اسم المستخدم<input name="user" class="ltr" autocomplete="off" value="admin"></label>
        <label>باسورد الكاميرا<input name="password" class="ltr" type="password" autocomplete="new-password"></label>
        <label>البورت<input name="port" type="number" value="554"></label>
        <label>الجودة<select name="sub"><option value="1">أخف (أنسب لكذا كاميرا)</option><option value="">أعلى جودة</option></select></label></div>`
      : '<label>الرابط<input name="url" class="ltr" required placeholder="rtsp://user:pass@192.168.1.64:554/stream"></label>'
  }
  const kindFields = () => { fields.innerHTML = forms[f.kind.value]; const pc = f.kind.value === 'pc'; $('.btn.primary', f).hidden = pc; $$('.common', f).forEach(e => { e.hidden = pc }); if (f.kind.value === 'ip') { f.brand.onchange = ipFields; ipFields() } }
  f.kind.onchange = kindFields
  kindFields()
  $('[data-x]', d).onclick = () => d.close()
  f.onsubmit = async e => {
    e.preventDefault()
    const v = Object.fromEntries(new FormData(f))
    if ('sub' in v) v.sub = !!v.sub
    for (const k of ['channel', 'port']) if (k in v) v[k] = +v[k]
    const go = $('.btn.primary', f); go.disabled = true
    try {
      const { id } = await api('cameras', 'POST', v)
      await refresh(); d.close(); location.hash = `camera/${id}`
    } catch (err) { const p = $('.err', d); p.hidden = false; p.textContent = err.message; go.disabled = false }
  }
  d.showModal()
}

// ---------------------------------------------------------------- one camera setup
function setup(id) {
  const cam = config.cameras.find(c => c.id === id)
  if (!cam) { location.hash = 'cameras'; return {} }
  page.innerHTML = `<div class="head"><h1>${esc(cam.name)}</h1><a href="#cameras">كل الكاميرات</a></div>
    <div class="setup"><div class="stage pick"></div><div class="panel"><div class="tabs">
      <button data-m="tables">الترابيزات</button><button data-m="staff">الويتر</button><button data-m="floor">أبعاد المكان</button></div>
      <div id="tool" class="panel"></div></div></div>`
  const s = stage(id, $('.stage'), 1280)
  const tool = $('#tool')
  let mode, points = [], ideas = [], floorPts = [], click = () => {}, extras = () => ''
  const redraw = () => { s.extra = extras(); s.draw(mode !== 'floor') }
  const dots = ps => ps.map(([x, y], i) => `<circle class="dot" cx="${x * s.w}" cy="${y * s.h}" r="7"/>${mode === 'floor' ? `<text x="${x * s.w}" y="${y * s.h - 14}">${i + 1}</text>` : ''}`).join('')

  const modes = {
    tables() {
      points = []; ideas = []
      extras = () => ideas.map(i => `<polygon class="zone idea" points="${s.pts(i.polygon)}"/>`).join('') +
        (points.length ? `<polyline class="zone" points="${s.pts(points)}"/>` + dots(points) : '')
      const list = () => {
        const mine = config.zones.filter(z => z.camera_id === id).map(z => config.tables.find(t => t.id === z.table_id))
        tool.innerHTML = `<p class="muted">اضغط على أركان الترابيزة ومعاها الكراسي في الصورة، وبعدين "خلصت الرسم".</p>
          <div class="row"><button class="btn primary" id="done" disabled>خلصت الرسم</button><button class="btn" id="auto">اكتشف لوحدك</button></div>
          <ul class="list">${mine.map(t => {
            const views = config.zones.filter(z => z.table_id === t.id).length
            return `<li><span>ترابيزة ${esc(t.name)} <span class="muted">${t.seats} كراسي${views > 1 ? `، في ${views} كاميرات` : ''}</span></span>
              <span><button class="btn text" data-edit="${t.id}">عدّل</button><button class="btn text danger" data-rm="${t.id}">شيل</button></span></li>`
          }).join('') || '<li class="muted">لسه مفيش ترابيزات في الكاميرا دي.</li>'}</ul>`
        $('#done').onclick = run(() => ask(points))
        $('#auto').onclick = run(async () => {
          ideas = await api(`cameras/${id}/proposals`)
          redraw()
          if (!ideas.length) return toast('مالقيناش ترابيزات واضحة. سيب الكاميرا شغالة نص دقيقة وجرب تاني، أو ارسمها بإيدك.')
          tool.innerHTML = `<p>لقينا ${ideas.length} ترابيزات (الخط المتقطع). راجعهم على الصورة.</p>
            <div class="row"><button class="btn primary" id="ok">اعتمدهم</button><button class="btn text" id="no">إلغاء</button></div>`
          $('#ok').onclick = run(async () => { for (const i of ideas) await api(`cameras/${id}/zones`, 'POST', i); await refresh(); modes.tables() })
          $('#no').onclick = () => modes.tables()
        })
        for (const b of $$('[data-rm]', tool)) b.onclick = run(async () => { await api(`cameras/${id}/zones/${b.dataset.rm}`, 'DELETE'); await refresh(); modes.tables() })
        for (const b of $$('[data-edit]', tool)) b.onclick = () => edit(config.tables.find(t => t.id == b.dataset.edit))
      }
      const edit = t => {
        tool.innerHTML = `<form><div class="two"><label>رقم أو اسم الترابيزة<input name="name" value="${esc(t.name)}" required maxlength="30"></label>
          <label>عدد الكراسي<input name="seats" type="number" min="1" max="50" value="${t.seats}"></label></div>
          <div class="row"><button class="btn primary">احفظ</button><button type="button" class="btn text">إلغاء</button></div></form>`
        const f = $('form', tool)
        f.onsubmit = run(async () => { await api(`tables/${t.id}`, 'PATCH', { name: f.name.value, seats: +f.seats.value }); await refresh(); modes.tables() })
        $('.text', f).onclick = () => modes.tables()
      }
      const ask = async polygon => {
        click = () => {}
        const here = new Set(config.zones.filter(z => z.camera_id === id).map(z => z.table_id))
        const others = config.tables.filter(t => !here.has(t.id))
        const { table_id: same } = await api(`cameras/${id}/match`, 'POST', { polygon })
        tool.innerHTML = `<form>
          ${others.length ? `<label>دي ترابيزة إيه؟<select name="table"><option value="">ترابيزة جديدة</option>
            ${others.map(t => `<option value="${t.id}" ${t.id === same ? 'selected' : ''}>نفس ترابيزة ${esc(t.name)} اللي في كاميرا تانية</option>`).join('')}</select></label>` : ''}
          ${same ? '<p class="muted">حسب مكانها على الأرض، دي نفس الترابيزة اللي شايفاها كاميرا تانية. هتتحسب مرة واحدة.</p>' : ''}
          <div class="two" id="fresh"><label>رقم أو اسم<input name="name" maxlength="30" placeholder="تلقائي"></label>
          <label>عدد الكراسي<input name="seats" type="number" min="1" max="50" value="4"></label></div>
          <div class="row"><button class="btn primary">احفظ الترابيزة</button><button type="button" class="btn text">إلغاء</button></div></form>`
        const f = $('form', tool), sel = f.elements.table
        const sync = () => { $('#fresh').hidden = !!sel?.value; $('#fresh').style.display = sel?.value ? 'none' : '' }
        if (sel) sel.onchange = sync
        sync()
        $('.text', f).onclick = () => modes.tables()
        f.onsubmit = run(async () => {
          await api(`cameras/${id}/zones`, 'POST', { polygon, table_id: sel?.value ? +sel.value : null, name: f.elements.name.value, seats: +f.elements.seats.value })
          await refresh(); modes.tables()
        })
      }
      list()
      click = p => { points.push(p); $('#done').disabled = points.length < 3; redraw() }
      redraw()
    },
    staff() {
      extras = () => ''
      tool.innerHTML = `<p class="muted">اضغط على أي ويتر في الصورة. البرنامج هيتعلم لون اليونيفورم ويميزه عن الزباين. كرر الضغط على كذا ويتر وفي إضاءات مختلفة لنتيجة أدق.</p>
        <ul class="list">${config.settings.staff_colors.map((c, i) => `<li><span class="swatch" style="background:${esc(c)}"></span><button class="btn text danger" data-i="${i}">شيل</button></li>`).join('')
        || '<li class="muted">لسه مفيش يونيفورم. لحد ما تحدده، هنخمن الويتر من وقفته جنب الترابيزة، وده أقل دقة.</li>'}</ul>`
      for (const b of $$('[data-i]', tool)) b.onclick = run(async () => { await api(`staff/${b.dataset.i}`, 'DELETE'); await refresh(); modes.staff() })
      click = async p => { try { await api('staff', 'POST', { camera_id: id, x: p[0], y: p[1] }); await refresh(); toast('اتعلمنا لون اليونيفورم'); modes.staff() } catch (e) { toast(e.message, true) } }
      redraw()
    },
    floor() {
      const cal = config.cameras.find(c => c.id === id).calibration
      points = cal ? cal.image.map(p => [...p]) : []
      floorPts = cal ? cal.floor.map(p => [...p]) : []
      extras = () => dots(points)
      const [w, h] = config.settings.floor_size
      tool.innerHTML = `<p class="muted">خطوة اختيارية بتخلي البرنامج يعرف لوحده إن ترابيزة ظاهرة في كاميرتين هي نفسها. علّم 4 نقط على الأرض في الصورة، ونفس النقط بالترتيب على الخريطة. استخدم نفس الخريطة مع كل الكاميرات.</p>
        <div class="two"><label>عرض المكان (متر)<input id="fw" type="number" min="2" max="200" step="0.5" value="${w}"></label>
        <label>طول المكان (متر)<input id="fh" type="number" min="2" max="200" step="0.5" value="${h}"></label></div>
        <svg class="floor" id="map" style="cursor:crosshair"></svg><p class="muted" id="hint"></p>
        <div class="row"><button class="btn primary" id="save">احفظ</button><button class="btn" id="reset">ابدأ من الأول</button></div>`
      const map = $('#map')
      const size = () => [+$('#fw').value || 12, +$('#fh').value || 8]
      const draw = () => {
        const [W, H] = size()
        map.setAttribute('viewBox', `0 0 ${W * 50} ${H * 50}`)
        const grid = [...Array(Math.ceil(W)).keys()].map(x => `<line x1="${x * 50}" x2="${x * 50}" y1="0" y2="${H * 50}" stroke="var(--border)"/>`)
          .concat([...Array(Math.ceil(H)).keys()].map(y => `<line y1="${y * 50}" y2="${y * 50}" x1="0" x2="${W * 50}" stroke="var(--border)"/>`)).join('')
        const marks = (state?.tables || []).filter(t => t.spot).map(t => `<text x="${t.spot[0] * 50}" y="${t.spot[1] * 50 + 9}" text-anchor="middle" font-size="26" fill="var(--text-muted)">${esc(t.name)}</text>`).join('')
        map.innerHTML = grid + marks + floorPts.map(([x, y], i) => `<circle cx="${x * 50}" cy="${y * 50}" r="10" fill="var(--accent)"/><text x="${x * 50}" y="${y * 50 - 16}" text-anchor="middle" font-size="24" fill="var(--text)">${i + 1}</text>`).join('')
        $('#hint').textContent = points.length < 4 ? `اضغط النقطة ${points.length + 1} على الصورة` : floorPts.length < points.length ? `اضغط النقطة ${floorPts.length + 1} على الخريطة` : 'جاهز للحفظ'
        $('#save').disabled = points.length < 4 || floorPts.length !== points.length
        redraw()
      }
      map.onclick = e => {
        if (floorPts.length >= points.length) return toast('علّم النقطة على الصورة الأول')
        const r = map.getBoundingClientRect(), [W, H] = size()
        floorPts.push([+((e.clientX - r.left) / r.width * W).toFixed(2), +((e.clientY - r.top) / r.height * H).toFixed(2)])
        draw()
      }
      $('#fw').onchange = $('#fh').onchange = draw
      $('#reset').onclick = () => { points = []; floorPts = []; draw() }
      $('#save').onclick = run(async () => {
        await api(`cameras/${id}/calibration`, 'PUT', { image: points, floor: floorPts })
        await api('settings', 'PUT', { floor_size: size() })
        await refresh(); toast('اتحفظت أبعاد المكان')
      })
      click = p => { if (points.length < 8) { points.push(p); draw() } }
      draw()
    },
  }
  const open = m => { mode = m; $$('.tabs button').forEach(b => b.classList.toggle('on', b.dataset.m === m)); click = () => {}; modes[m]() }
  $$('.tabs button').forEach(b => b.onclick = () => open(b.dataset.m))
  s.el.onclick = e => click(s.at(e))
  open('tables')
  return { update: redraw, leave: () => s.stop() }
}

// ---------------------------------------------------------------- reports
function reports() {
  const today = new Date(); today.setHours(0, 0, 0, 0)
  page.innerHTML = `<div class="head"><h1>التقارير</h1><div class="row"><a id="csv" download="milex-report.csv">نزّل ملف Excel (CSV)</a><label style="grid-auto-flow:column;align-items:center;gap:12px">الفترة<select id="range">
    <option value="1">النهارده</option><option value="2">من امبارح</option><option value="7">آخر 7 أيام</option><option value="30">آخر 30 يوم</option></select></label></div></div><div id="rep" class="stack"></div>`
  if (config.demo && web) $('#range').value = 7
  const load = run(async () => {
    const end = new Date(today); end.setDate(end.getDate() + 1)
    const start = new Date(end); start.setDate(start.getDate() - $('#range').value)
    $('#csv').href = web ? web.csv(start / 1000, end / 1000) : `/api/report.csv?start=${start / 1000}&end=${end / 1000}`
    const [r, alerts] = await Promise.all([api(`report?start=${start / 1000}&end=${end / 1000}`), api('alerts')])
    if (!$('#rep')) return
    $('#rep').innerHTML = `<div class="kpis">${[[r.sessions, 'مجموعات قعدت'], [r.guests, 'زباين'], [mins(r.avg_wait), 'متوسط انتظار الطلب'], [mins(r.avg_stay), 'متوسط القعدة'], [r.late, 'مرات اتأخرنا'],
      [r.untouched == null ? '–' : `${Math.round(r.untouched * 100)}%`, 'قراءات ماحتاجتش تصحيح']]
      .map(([v, l]) => `<div><b>${v}</b><span>${l}</span></div>`).join('')}</div>
      <section class="panel"><h2>عدد المجموعات حسب ساعة الوصول</h2>${r.sessions ? hours(r.hours) : '<p class="muted">مفيش بيانات في الفترة دي.</p>'}</section>
      <section class="panel"><h2>كل ترابيزة</h2><table><thead><tr><th>الترابيزة</th><th>مجموعات</th><th>انتظار الطلب</th><th>مدة القعدة</th><th>تأخير</th></tr></thead><tbody>
      ${r.tables.map(t => `<tr><td>${esc(t.name)}</td><td>${t.sessions}</td><td>${mins(t.avg_wait)}</td><td>${mins(t.avg_stay)}</td><td>${t.late}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">مفيش بيانات.</td></tr>'}</tbody></table></section>
      <section class="panel"><h2>آخر التنبيهات</h2><ul class="alerts">${alerts.slice(0, 20).map(a => `<li class="${a.ack_at ? 'done' : ''}"><div class="t">${esc(a.text)}<div class="muted">${new Date(a.ts * 1000).toLocaleString('ar-EG-u-nu-latn', { dateStyle: 'medium', timeStyle: 'short' })}</div></div></li>`).join('') || '<li class="muted">مفيش تنبيهات.</li>'}</ul></section>`
    chartTips()
  })
  $('#range').onchange = load
  load()
  return {}
}
function hours(values) {
  const W = 960, H = 220, B = 28, T = 20, L = 32
  const top = Math.max(...values, 4), unit = Math.ceil(top / 4), max = unit * 4, slot = (W - L) / 24, bw = Math.min(24, slot - 8)
  const y = v => T + (H - T - B) * (1 - v / max), best = values.indexOf(Math.max(...values))
  return `<div class="chart"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="عدد المجموعات لكل ساعة">
    ${[0, 1, 2, 3, 4].map(i => `<line x1="${L}" x2="${W}" y1="${y(i * unit)}" y2="${y(i * unit)}"/><text x="${L - 8}" y="${y(i * unit) + 4}" text-anchor="end">${i * unit}</text>`).join('')}
    ${values.map((v, h) => {
      const x = L + h * slot + (slot - bw) / 2, yy = y(v), r = Math.min(4, H - B - yy)
      return `<g tabindex="${v ? 0 : -1}" data-tip="${two(h)}:00 – ${v} مجموعة" aria-label="الساعة ${h}: ${v}"><rect class="hit" x="${L + h * slot}" y="${T}" width="${slot}" height="${H - T - B}"/>
        ${v ? `<path class="bar" d="M${x},${H - B}V${yy + r}q0,${-r} ${r},${-r}H${x + bw - r}q${r},0 ${r},${r}V${H - B}Z"/>` : ''}
        ${h === best ? `<text x="${x + bw / 2}" y="${yy - 6}" text-anchor="middle">${v}</text>` : ''}
        ${h % 3 === 0 ? `<text x="${x + bw / 2}" y="${H - 8}" text-anchor="middle">${two(h)}</text>` : ''}</g>`
    }).join('')}</svg><div class="tip" hidden></div></div>`
}
function chartTips() {
  const chart = $('.chart'); if (!chart) return
  const tip = $('.tip', chart)
  for (const g of $$('g', chart)) {
    const show = () => {
      const r = g.getBoundingClientRect(), c = chart.getBoundingClientRect()
      tip.hidden = false; tip.textContent = g.dataset.tip
      tip.style.left = `${Math.min(c.width - 60, Math.max(60, r.left - c.left + r.width / 2))}px`; tip.style.top = `${r.top - c.top}px`
    }
    g.onpointerenter = g.onfocus = show
    g.onpointerleave = g.onblur = () => { tip.hidden = true }
  }
}

// ---------------------------------------------------------------- settings
function settings() {
  const s = config.settings
  const num = (k, label, div) => `<label>${label}<input name="${k}" type="number" step="any" min="0" data-div="${div}" value="${+(s[k] / div).toFixed(2)}"></label>`
  page.innerHTML = `<h1>الإعدادات</h1><form id="form" class="stack">
    <section class="section"><h2>مواعيد التنبيه</h2><div class="two">${num('order_late', 'نبّهني لو محدش أخد الطلب بعد (دقايق)', 60)}${num('food_late', 'نبّهني لو الأكل اتأخر بعد (دقايق، 0 يوقفه)', 60)}</div></section>
    <section class="section"><h2>إزاي نفهم اللي بيحصل</h2><div class="two">
      ${num('seat_confirm', 'نعتبر الترابيزة مشغولة بعد (ثواني)', 1)}${num('empty_confirm', 'نعتبرها فضيت بعد (ثواني)', 1)}
      ${num('order_visit', 'وقفة الويتر اللي تبقى أخد طلب (ثواني)', 1)}${num('serve_visit', 'وقفة الويتر اللي تبقى نزّل أكل (ثواني)', 1)}
      ${num('serve_gap', 'أقل وقت بين الطلب والأكل (ثواني)', 1)}${num('staff_threshold', 'دقة مطابقة اليونيفورم (0.4 لـ 0.99)', 1)}</div>
      <label class="check"><input type="checkbox" name="staff_behaviour" ${s.staff_behaviour ? 'checked' : ''}>خمّن الويتر من حركته لو اليونيفورم مش متحدد</label></section>
    ${web ? `<section class="section"><h2>تنبيهات على الموبايل</h2><p class="muted">Telegram والـ Webhook وتشغيل كاميرات المطعم موجودين في البرنامج المتسطب. <a href="${ZIP}">نزّله لويندوز</a></p></section><!--` : ''}
    <section class="section"><h2>تنبيهات على الموبايل</h2>
      <p class="muted">اعمل بوت من BotFather على Telegram وحط الـ token والـ chat id. الـ Webhook بيوصلك بأي نظام تاني زي n8n أو واتساب.</p>
      <div class="two"><label>Telegram bot token<input name="telegram_token" class="ltr" type="password" autocomplete="new-password" placeholder="${s.telegram_token ? 'محفوظ' : ''}"></label>
      <label>Telegram chat id<input name="telegram_chat" class="ltr" value="${esc(s.telegram_chat)}"></label></div>
      <label>Webhook URL<input name="webhook_url" class="ltr" placeholder="${s.webhook_url ? 'محفوظ' : 'https://'}"></label>
      <div class="row"><button type="button" class="btn" id="test">ابعت رسالة تجربة</button>
      ${s.telegram_token || s.webhook_url ? '<button type="button" class="btn text danger" id="forget">امسح بيانات التنبيهات</button>' : ''}</div></section>
    <section class="section"><h2>الأداء والخصوصية</h2>
      <label>موديل الذكاء الاصطناعي<select name="model"><option value="yolox_m" ${s.model === 'yolox_m' ? 'selected' : ''}>أعلى دقة (كاميرا أو اتنين، أو جهاز بكارت شاشة)</option>
      <option value="yolox_s" ${s.model === 'yolox_s' ? 'selected' : ''}>متوازن (لحد 4 كاميرات تقريباً على جهاز عادي)</option>
      <option value="yolox_tiny" ${s.model === 'yolox_tiny' ? 'selected' : ''}>سريع (لكاميرات أكتر، وأقل دقة مع الناس البعيدة)</option></select></label>
      <label class="check"><input type="checkbox" name="blur_heads" ${s.blur_heads ? 'checked' : ''}>غطّي وشوش الناس في العرض</label>
      <p class="muted">البرنامج مابيتعرفش على الوشوش ومابيسجلش فيديو. كل حاجة بتفضل على الجهاز ده.</p></section>${web ? '-->' : ''}
    <div><button class="btn primary">احفظ الإعدادات</button></div></form>`
  const f = $('#form')
  const save = async () => {
    const out = {}
    for (const el of f.elements) {
      if (!el.name) continue
      if (el.type === 'checkbox') out[el.name] = el.checked
      else if (el.dataset.div) out[el.name] = el.value * el.dataset.div
      else if (el.value || el.name === 'telegram_chat') out[el.name] = el.value
    }
    await api('settings', 'PUT', out)
    await refresh()
  }
  f.onsubmit = run(async () => { await save(); toast('اتحفظت الإعدادات'); go() })
  if ($('#test')) $('#test').onclick = run(async () => {
    await save()
    const bad = Object.entries(await api('notify/test', 'POST')).filter(([, e]) => e)
    if (bad.length) throw new Error('ماوصلتش: ' + bad.map(([k, e]) => `${k} (${e})`).join('، '))
    toast('الرسالة اتبعتت')
  })
  if ($('#forget')) $('#forget').onclick = run(async () => { await api('settings', 'PUT', { telegram_token: '', telegram_chat: '', webhook_url: '' }); await refresh(); go() })
  return {}
}

// ---------------------------------------------------------------- shell
function login() {
  const d = $('#dialog')
  if (d.open) return
  d.innerHTML = `<form><h2>دخول</h2><label>الباسورد<input name="password" type="password" autocomplete="current-password" required autofocus></label>
    <p class="err" hidden></p><div><button class="btn primary">ادخل</button></div></form>`
  d.oncancel = e => e.preventDefault()
  $('form', d).onsubmit = async e => {
    e.preventDefault()
    try { await api('login', 'POST', { password: e.target.password.value }); location.reload() } catch (err) { const p = $('.err', d); p.hidden = false; p.textContent = err.message }
  }
  d.showModal()
}
function go() {
  leave()
  page.onclick = null
  const [name, arg] = location.hash.slice(1).split('/')
  const pages = { hall, cameras, reports, settings, camera: () => setup(+arg) }
  view = (pages[name] || hall)()
  document.body.dataset.page = pages[name] ? name : 'hall'
  scrollTo(0, 0)
  leave = view.leave || (() => {})
  const active = { camera: 'cameras' }[name] || (pages[name] ? name : 'hall')
  $$('#nav a').forEach(a => a.classList.toggle('on', a.hash === '#' + active))
  if (state) view.update?.()
}
soundButton()
addEventListener('hashchange', go)
refresh().then(() => { go(); connect() }).catch(e => console.warn(e.message))
