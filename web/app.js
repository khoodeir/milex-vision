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
  if (web && state.ai?.state === 'failed') out.push('<div class="banner bad">الذكاء الاصطناعي ماحمّلش. راجع الإنترنت وحدّث الصفحة.</div>')
  if (state.model.error) out.push(`<div class="banner bad">${esc(state.model.error)}</div>`)
  for (const [k, v] of Object.entries(state.delivery || {}))
    if (v) out.push(`<div class="banner bad">آخر تنبيه ماوصلش على ${esc(k)} (${esc(v)})</div>`)
  paint($('#banner'), out.join(''))
}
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
// ---------------------------------------------------------------- what was seen
const HOW = { writing: 'شوفناه بيكتب الطلب', visit: 'وقف عند الترابيزة', food: 'اتأكد من الأكل اللي نزل', manual: 'اتسجل يدوي', answer: 'انت أكدته' }
const SAW = {
  seated: () => 'ناس قعدت', left: () => 'مشيوا', drinks: () => 'المشروبات نزلت',
  ordered: m => m.how === 'writing' ? 'الويتر كتب الطلب' : 'الطلب اتاخد', served: () => 'الأكل نزل على الترابيزة',
  ask_order: () => 'الويتر وقف عندهم ومشوفناهوش بيكتب. أخد الطلب؟', ask_food: () => 'الويتر راح لهم ومشوفناش أكل. الأكل نزل؟',
}
const photoOf = m => web ? m.src : `/api/moments/${m.id}.jpg`
/** One line of evidence: the picture, what we concluded from it, and a way to say it is wrong. */
function moment(m) {
  const ask = m.type.startsWith('ask'), open = m.verdict == null, sure = ['ordered', 'served'].includes(m.type) && !['manual', 'answer'].includes(m.how)
  return `<li class="${ask && open ? 'ask' : ''}">${m.photo ? `<button class="shot" data-shot="${m.id}" aria-label="كبّر الصورة"><img src="${photoOf(m)}" alt="" loading="lazy"></button>` : '<span class="shot"></span>'}
    <div><b>${SAW[m.type](m)}</b><span class="muted">ترابيزة ${esc(m.table_name)}، ${time(m.ts)}${m.type === 'ordered' && m.how !== 'writing' && HOW[m.how] ? `، ${HOW[m.how]}` : ''}</span>
    ${ask && open ? `<span class="row"><button class="btn" data-judge="yes" data-id="${m.id}">أيوه</button><button class="btn" data-judge="no" data-id="${m.id}">لأ</button></span>`
      : sure ? open ? `<span class="row judge"><button data-judge="yes" data-id="${m.id}">صح</button><button data-judge="no" data-id="${m.id}">غلط</button></span>` : `<span class="muted">${m.verdict ? 'أكدتها' : 'صححتها'}</span>` : ''}</div></li>`
}
function showShot(id) {
  const m = state.moments.find(m => m.id === id), d = $('#dialog')
  if (!m) return
  d.oncancel = null
  d.innerHTML = `<div class="form"><h2>${SAW[m.type](m)}</h2><img class="proof" src="${photoOf(m)}" alt="صورة اللحظة"><p class="muted">ترابيزة ${esc(m.table_name)}، ${time(m.ts)}. ${HOW[m.how] || ''}</p><div><button class="btn" data-x>قفل</button></div></div>`
  $('[data-x]', d).onclick = () => d.close()
  d.showModal()
}
async function judge(b) { await api(`moments/${b.dataset.id}/${b.dataset.judge}`, 'POST'); if (b.dataset.judge === 'no') toast('اتصلحت، والقراءة رجعت') }

const FILTERS = [['all', 'الكل', () => true], ['waiting', 'مستنية طلب', t => t.phase === 'waiting'],
  ['busy', 'مشغولة', t => t.phase !== 'empty'], ['free', 'فاضية', t => t.phase === 'empty']]
function hall() {
  let filter = 'all', scene = null, left = false, live = null, shown = null, mode = 'live'
  page.innerHTML = `<h1 class="sr">الصالة</h1><ul class="alerts top" id="alerts"></ul>
    <section class="watch" id="watch"><div class="screen"><div class="head"><div class="tabs" id="views"></div><button class="btn text" id="tv">شاشة كاملة</button></div>
        <div class="stage" id="live"></div><div class="world" id="world" hidden></div><div id="under"></div></div>
      <aside class="feed"><h2>اللي حصل، بالصورة</h2><ul id="feed"></ul></aside></section>
    <div class="kpis" id="kpis"></div>
    <section class="panel" id="list"><div class="head"><div class="tabs" id="filters"></div>
      <ul class="key"><li class="waiting">مستنية طلب</li><li class="ordered">الطلب اتاخد</li><li class="eating">بياكلوا</li><li class="late">اتأخرنا</li></ul></div>
      <div class="cards" id="cards"></div></section>`
  const slots = new Map(), cards = $('#cards'), feed = new Map()
  $('#tv').onclick = () => document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()
  const open = (kind, id) => {
    mode = kind
    $('#world').hidden = kind !== 'map'; $('#live').hidden = kind === 'map'
    if (kind === 'map') {
      if (!scene) import('./scene.js').then(m => { if (!left && !scene) { scene = new m.Hall($('#world'), id => run(() => openTable(id))()); view.update() } }).catch(e => { console.warn(e); toast('الجهاز ده مش بيدعم الرسم المجسم', true) })
    } else if (shown !== id) { live?.stop(); shown = id; live = stage(id, $('#live'), 1280) }
    view.update()
  }
  const view = {
    update() {
      if (!state) return
      const k = state.kpi, cams = config.cameras.filter(c => c.enabled)
      $('#watch').hidden = !cams.length
      if (cams.length && mode === 'live' && !cams.some(c => c.id === shown)) return open('live', cams[0].id)
      paint($('#views'), cams.map(c => `<button data-cam="${c.id}" class="${mode === 'live' && shown === c.id ? 'on' : ''}">${esc(c.name)}</button>`).join('') + `<button data-map class="${mode === 'map' ? 'on' : ''}">خريطة الصالة</button>`)
      live?.draw()
      paint($('#under'), under())
      paint($('#kpis'), [[`${k.busy}<small> من ${k.tables}</small>`, 'ترابيزات مشغولة'], [k.free, 'فاضية'],
        [k.waiting, 'مستنية طلب'], [k.guests, 'زباين دلوقتي'], [k.staff, 'ويترز في الصالة']]
        .map(([v, l]) => `<div><b>${v}</b><span>${l}</span></div>`).join(''))
      paint($('#filters'), FILTERS.map(([id, name, f]) => `<button data-f="${id}" class="${filter === id ? 'on' : ''}">${name} <span class="muted">${state.tables.filter(f).length}</span></button>`).join(''))
      paint($('#alerts'), state.alerts.map(a => `<li><div class="t">${esc(a.text)} <span class="muted">${time(a.ts)}</span></div>
        <span>${a.table_id ? `<button class="btn" data-open="${a.table_id}">شوف الترابيزة</button>` : ''}<button class="btn text" data-ack="${a.id}">تمام</button></span></li>`).join(''))
      // Questions first, then the newest. Lines are kept, so pictures never flicker.
      const lines = [...state.moments].sort((a, b) => (b.type.startsWith('ask') && b.verdict == null) - (a.type.startsWith('ask') && a.verdict == null) || b.ts - a.ts).slice(0, 12), ul = $('#feed')
      if (!lines.length) paint(ul, '<li class="muted">أول ما حد يقعد أو الويتر يوصل، هتلاقي اللحظة هنا بصورتها.</li>')
      else {
        if (ul._html != null) { ul._html = null; ul.innerHTML = '' }
        for (const [id, el] of feed) if (!lines.some(m => m.id === id)) { el.remove(); feed.delete(id) }
        lines.forEach((m, i) => {
          if (!feed.has(m.id)) { const d = document.createElement('div'); d.className = 'slot'; feed.set(m.id, d) }
          const el = feed.get(m.id); paint(el, moment(m)); if (ul.children[i] !== el) ul.insertBefore(el, ul.children[i] || null)
        })
      }
      if (scene && mode === 'map' && state.tables.length) {
        scene.update(state, config.settings.floor_size)
        for (const t of state.tables) {
          const el = scene.tags.get(t.id), from = { waiting: t.seated_at, ordered: t.order_at, eating: t.served_at }[t.phase]
          el.className = `tag ${tone(t)}`
          paint(el, `<b>${esc(t.name)}</b>${from ? since(from) : ''}<span class="sr">${label(t)}</span>`)
        }
      }
      const show = state.tables.filter(FILTERS.find(f => f[0] === filter)[2])
      $('#list .head').hidden = $('#kpis').hidden = !state.tables.length
      if (!show.length) {
        slots.clear()
        return paint(cards, state.tables.length ? '<p class="muted">مفيش ترابيزات هنا دلوقتي.</p>' : cams.length
          ? `<div class="nothing"><h2>حدد الترابيزات</h2><p>الكاميرا شغالة. فاضل تعلّم على مكان كل ترابيزة في الصورة، مرة واحدة بس.</p><a class="btn primary" href="#camera/${cams[0].id}">حدد الترابيزات</a></div>`
          : `<div class="nothing"><h2>وصّل أول كاميرا</h2><p>وصّل كاميرات المطعم، أو ارفع فيديو، أو شوفه الأول شغال على فيديو حقيقي من مطعم.</p>
            <div class="row"><button class="btn primary" data-add>ضيف كاميرا أو فيديو</button><button class="btn" data-sample>شغّله على فيديو حقيقي</button></div></div>`)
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
  /** The line under the picture: what is playing, and whether the analysis is ready. */
  function under() {
    const a = state.ai, c = config.cameras.find(c => c.id === shown)
    if (!web || mode === 'map' || !c) return ''
    const text = a.state === 'idle' || c.kind === 'sample' ? '' : a.state !== 'ready' ? `<p>بنحمّل الذكاء الاصطناعي على جهازك: <b class="num">${a.progress}%</b>. ده بيحصل مرة واحدة بس.</p><progress max="100" value="${a.progress}"></progress>`
      : a.rate < 1 ? `<p class="muted">الفيديو ماشي بسرعة <span class="num">${a.rate}x</span> عشان جهازك يلحق يحلل كل لحظة. على كارت شاشة أقوى بيمشي بسرعته.</p>` : ''
    return `<div class="under">${text}
      ${c.kind === 'sample' ? '<p class="muted">ده فيديو حقيقي من مطعم. الموديل حلله قبل كده، عشان يفتحلك فوراً. فيديوهاتك انت بتتحلل على جهازك قدامك.</p>' : ''}<div class="row"><button class="btn primary" data-add>جرّب فيديو بتاعك أو يوتيوب</button></div></div>`
  }
  page.onclick = run(async e => {
    const at = q => e.target.closest(q)
    if (at('[data-open]')) await openTable(+at('[data-open]').dataset.open)
    if (at('[data-ack]')) await api(`alerts/${at('[data-ack]').dataset.ack}/ack`, 'POST')
    if (at('[data-f]')) { filter = at('[data-f]').dataset.f; view.update() }
    if (at('[data-cam]')) open('live', +at('[data-cam]').dataset.cam)
    if (at('[data-map]')) open('map')
    if (at('[data-shot]')) showShot(+at('[data-shot]').dataset.shot)
    if (at('[data-judge]')) await judge(at('[data-judge]'))
    if (at('[data-add]')) addCamera()
    if (at('[data-sample]')) { const b = at('[data-sample]'); b.disabled = true; b.textContent = 'بنجهّز الفيديو…'; try { await api('sample', 'POST'); await refresh(); go() } finally { b.disabled = false } }
  })
  view.leave = () => { left = true; live?.stop(); scene?.stop() }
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
      $('.msg', el).textContent = cam.error || (cam.status === 'live' ? 'بنحمّل الصورة' : STATUS[cam.status]) + '…'
      const pts = poly => poly.map(([x, y]) => `${x * s.w},${y * s.h}`).join(' ')
      const k = Math.min(2.6, Math.max(1, 640 / (el.clientWidth || 640)))      // the drawing shrinks with the screen, the words must not
      svg.style.setProperty('--k', k)
      const zones = config.zones.filter(z => z.camera_id === id).map(z => {
        const t = state.tables.find(t => t.id === z.table_id)
        const cx = z.polygon.reduce((a, p) => a + p[0], 0) / z.polygon.length * s.w
        const top = Math.max(26 * k, Math.min(...z.polygon.map(p => p[1])) * s.h - 8)
        return `<polygon class="zone ${t?.phase || ''} ${t?.late ? 'late' : ''}" points="${pts(z.polygon)}"/><text x="${cx}" y="${top}">ترابيزة ${esc(t?.name)}</text>`
      }).join('')
      const said = []
      const tag = (x, y, text, cls) => {
        x *= s.w; y = Math.min(s.h - 6, Math.max(20 * k, y * s.h - 7))
        if (!text || said.some(p => Math.abs(p[0] - x) < 60 * k && Math.abs(p[1] - y) < 20 * k)) return ''      // never print one word over another
        said.push([x, y])
        return `<text class="lab ${cls}" x="${x}" y="${y}">${text}</text>`
      }
      const who = tracks ? cam.tracks.map(({ box: [a, b, c, d], staff, known, writing }) =>
        `<rect class="who ${staff ? 'staff' : ''}" x="${a * s.w}" y="${b * s.h}" width="${(c - a) * s.w}" height="${(d - b) * s.h}" rx="4"/>${tag((a + c) / 2, b, writing ? 'ويتر بيكتب الطلب' : staff ? 'ويتر' : known ? 'زبون' : '', staff ? 'staff' : '')}`).join('')
        + (cam.dishes || []).map(({ box: [a, b, c, d], kind }) => `<rect class="who dish" x="${a * s.w}" y="${b * s.h}" width="${(c - a) * s.w}" height="${(d - b) * s.h}" rx="3"/>${tag((a + c) / 2, d + .02 + .035 * k, kind === 'food' ? 'أكل' : 'مشروب', 'dish')}`).join('') : ''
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
        if (live) info.textContent = `${c.area}، ${STATUS[live.status]}${live.fps ? `، ${live.fps} تحليل في الثانية` : ''}`
      }
    },
    leave() { stages.forEach(([s]) => s.stop()) },
  }
}
function addCamera() {
  const d = $('#dialog')
  const areas = [...new Set(config.cameras.map(c => c.area).concat('الصالة'))]
  const kinds = web ? [['upload', 'فيديو من جهازك'], ['screen', 'يوتيوب أو أي شاشة'], ['webcam', 'كاميرا الجهاز ده'], ['pc', 'كاميرات المطعم']]
    : [['ip', 'كاميرات المطعم'], ['upload', 'ملف فيديو'], ['youtube', 'لينك يوتيوب'], ['usb', 'كاميرا USB']]
  d.oncancel = null
  d.className = 'wide'
  d.innerHTML = `<div class="form"><h2>ضيف كاميرا أو فيديو</h2><div class="tabs">${kinds.map(([k, n]) => `<button type="button" data-k="${k}">${n}</button>`).join('')}</div><form id="add-form"></form></div>`
  d.onclose = () => { d.className = ''; d.onclose = null }
  const f = $('#add-form', d)
  const area = `<label>المكان<input name="area" list="areas" value="${esc(areas[0])}" required maxlength="60"><datalist id="areas">${areas.map(a => `<option value="${esc(a)}">`).join('')}</datalist></label>`
  const common = `<div class="two"><label>الاسم<input name="name" required maxlength="60" value="كاميرا ${config.cameras.length + 1}"></label>${area}</div>`
  const foot = text => `<p class="err" hidden></p><div class="row">${text ? `<button class="btn primary">${text}</button>` : ''}<button type="button" class="btn text" data-x>إلغاء</button></div>`
  const free = '<p class="muted">معندكش فيديو؟ نزّل واحد حقيقي مجاني: <a href="https://mixkit.co/free-stock-video/waiter-taking-customer-order-in-the-restaurant-24405/" target="_blank" rel="noopener">ويتر بياخد طلب</a>، <a href="https://mixkit.co/free-stock-video/we-are-serving-food-and-coffee-to-customer-24400/" target="_blank" rel="noopener">أكل وقهوة بينزلوا</a>، <a href="https://mixkit.co/free-stock-video/couple-in-the-cafe-talking-to-the-waiter-24406/" target="_blank" rel="noopener">اتنين بيطلبوا</a>.</p>'
  const forms = {
    upload: `<label>ملف الفيديو<input name="blob" type="file" accept="video/*,.mkv,.avi,.ts,.dav" required></label>${free}<p class="muted">${web ? 'بيتحلل على جهازك ومابيترفعش لأي مكان.' : 'بيتحفظ على جهاز البرنامج بس.'}</p>${common}${foot('شغّل الفيديو')}`,
    screen: `<ol class="steps"><li>افتح فيديو اليوتيوب (أو أي موقع كاميرات) في تبويب تاني وشغّله.</li><li>اضغط "اختار التبويب" واختار تبويب الفيديو.</li></ol>
      <label>لينك يوتيوب (لو عايز نفتحهولك)<input name="link" class="ltr" placeholder="https://www.youtube.com/watch?v=…"></label><div><button type="button" class="btn" data-youtube>افتح الفيديو في تبويب</button></div>${common}${foot('اختار التبويب')}`,
    webcam: `<p class="muted">المتصفح هيطلب إذن الكاميرا. الصورة بتفضل على جهازك.</p>${common}${foot('شغّل الكاميرا')}`,
    pc: `<p>المتصفح ممنوع يوصل لكاميرات الشبكة. البرنامج المتسطب على جهاز المطعم بيدوّر عليها لوحده، وبيوصّل كاميرات كتير و DVR مرة واحدة.</p>
      <ol class="steps"><li><a href="${ZIP}">نزّل البرنامج لويندوز</a> وفك الضغط في <span class="num">C:\\milex</span></li><li>شغّل <span class="num">start.bat</span></li><li>من هناك: ضيف كاميرا، وبعدين "دوّر على الكاميرات".</li></ol>${foot('')}`,
    ip: `<div class="row"><button type="button" class="btn" data-find>دوّر على الكاميرات في الشبكة</button><span class="muted" data-found></span></div><ul class="list found"></ul>
      <div class="two"><label>عنوان الكاميرا أو الـ DVR (IP)<input name="host" class="ltr" placeholder="192.168.1.64"></label>
        <label>الماركة<select name="brand"><option value="">اعرفها لوحدك</option><option value="hikvision">Hikvision / HiLook</option><option value="dahua">Dahua / Imou</option><option value="tapo">TP-Link Tapo</option><option value="reolink">Reolink</option><option value="uniview">Uniview</option></select></label>
        <label>اسم المستخدم<input name="user" class="ltr" autocomplete="off" value="admin"></label>
        <label>باسورد الكاميرا<input name="password" class="ltr" type="password" autocomplete="new-password"></label></div>
      <details><summary>إعدادات متقدمة</summary><div class="two"><label>البورت<input name="port" type="number" min="1" max="65535" value="554"></label>
        <label>الجودة<select name="sub"><option value="1">أخف (أنسب لكذا كاميرا)</option><option value="">أعلى جودة</option></select></label></div>
        <label>أو رابط RTSP كامل لأي ماركة تانية<input name="url" class="ltr" placeholder="rtsp://user:pass@192.168.1.64:554/stream"></label></details>
      <div class="channels"></div>${foot('اختبر الاتصال')}`,
    youtube: `<label>لينك الفيديو<input name="url" class="ltr" required placeholder="https://www.youtube.com/watch?v=…"></label>${common}${foot('شغّل الفيديو')}`,
    usb: `<label>رقم الكاميرا (الأولى 0)<input name="url" class="ltr" required value="0" inputmode="numeric"></label>${common}${foot('شغّل الكاميرا')}`,
  }
  let kind, found = null
  const say = text => { const p = $('.err', f); p.hidden = !text; p.textContent = text || '' }
  const pick = k => {
    kind = k; found = null
    $$('[data-k]', d).forEach(b => b.classList.toggle('on', b.dataset.k === k))
    f.innerHTML = forms[k]
    $('[data-x]', f).onclick = () => d.close()
    if (k === 'screen') $('[data-youtube]', f).onclick = () => { const u = f.link.value.trim(); if (/^https:\/\/(www\.|m\.)?(youtube\.com|youtu\.be)\//.test(u)) window.open(u, '_blank', 'noopener'); else say('الصق لينك يوتيوب الأول') }
    if (k === 'ip') {
      f.oninput = e => { if (!e.target.closest('.channels') && found) { found = null; $('.channels', f).innerHTML = ''; $('.btn.primary', f).textContent = 'اختبر الاتصال' } }
      $('[data-find]', f).onclick = async e => {
        const b = e.currentTarget, note = $('[data-found]', f); b.disabled = true; note.textContent = 'بندوّر، حوالي 5 ثواني…'
        try {
          const list = await api('discover')
          note.textContent = list.length ? `لقينا ${list.length}. اختار واحد:` : 'مالقيناش كاميرات. اتأكد إن الكمبيوتر على نفس الشبكة، أو اكتب العنوان بإيدك.'
          $('.found', f).innerHTML = list.map((c, i) => `<li><span><span class="num">${esc(c.host)}</span> <span class="muted">${esc(c.name || 'كاميرا أو جهاز تسجيل')}${c.rtsp ? '' : '، الـ RTSP مقفول فيه'}</span></span><button type="button" class="btn" data-i="${i}">اختار</button></li>`).join('')
          for (const x of $$('.found [data-i]', f)) x.onclick = () => { const c = list[x.dataset.i]; f.host.value = c.host; f.brand.value = c.brand; f.password.focus() }
        } catch (err) { note.textContent = err.message } finally { b.disabled = false }
      }
    }
  }
  const check = async v => {
    found = await api('check', 'POST', v)
    if (found.error) { const text = found.error; found = null; throw new Error(text) }
    $('.channels', f).innerHTML = `<p>الاتصال شغال. اختار اللي هتضيفه${found.channels.length > 1 ? ` من ${found.channels.length} كاميرات` : ''}:</p><ul>${found.channels.map(({ channel: c, photo }) => `<li><label class="pick-cam">${photo ? `<img src="${photo}" alt="">` : '<span class="nopic">من غير صورة</span>'}
      <span class="check"><input type="checkbox" data-ch="${c}" ${photo || found.channels.length > 16 ? 'checked' : ''}><input data-name="${c}" value="كاميرا ${config.cameras.length + c}" maxlength="60" aria-label="اسم الكاميرا"></span></label></li>`).join('')}</ul>
      ${area}<p class="muted">الكاميرات اللي شايفة نفس المكان سيبلها نفس اسم المكان، عشان محدش يتحسب مرتين.</p>`
    $('.btn.primary', f).textContent = 'ضيف الكاميرات'
  }
  f.onsubmit = async e => {
    e.preventDefault(); say('')
    const v = Object.fromEntries(new FormData(f)), b = $('.btn.primary', f), text = b.textContent
    b.disabled = true
    try {
      let id
      if (kind === 'ip') {
        const body = { ...v, port: +v.port, sub: !!v.sub, url: v.url.trim(), host: v.host.trim() }
        if (!body.host && !body.url) throw new Error('اكتب عنوان الكاميرا، أو دوّر عليها في الشبكة')
        if (!found) { b.textContent = 'بنجرّب الاتصال…'; await check(body); return }
        const channels = $$('[data-ch]:checked', f).map(c => ({ channel: +c.dataset.ch, name: $(`[data-name="${c.dataset.ch}"]`, f).value || `كاميرا ${c.dataset.ch}`, area: v.area }))
        if (!channels.length) throw new Error('اختار كاميرا واحدة على الأقل')
        id = body.url ? (await api('cameras', 'POST', { name: channels[0].name, area: v.area, kind: 'ip', url: body.url })).id
          : (await api('cameras/many', 'POST', { ...body, brand: found.brand, channels })).ids[0]
        if (channels.length > 1) { await refresh(); d.close(); location.hash = 'cameras'; return }
      } else if (kind === 'upload' && !web) {
        const { path } = await sendFile(v.blob, p => { b.textContent = `بيترفع ${p}%` })
        id = (await api('cameras', 'POST', { name: v.name, area: v.area, kind: 'file', url: path })).id
      } else id = (await api('cameras', 'POST', { ...v, kind })).id
      await refresh(); d.close(); location.hash = `camera/${id}`
    } catch (err) { say(err.message) } finally { b.disabled = false; if (/…$|%$/.test(b.textContent)) b.textContent = found ? 'ضيف الكاميرات' : text }
  }
  $$('[data-k]', d).forEach(b => { b.onclick = () => pick(b.dataset.k) })
  pick(kinds[0][0])
  d.showModal()
}
const sendFile = (file, progress) => new Promise((ok, no) => {
  const x = new XMLHttpRequest()
  x.open('POST', `/api/videos?name=${encodeURIComponent(file.name)}`)
  x.upload.onprogress = e => progress(Math.round(e.loaded / e.total * 100))
  x.onload = () => { let r = {}; try { r = JSON.parse(x.response) } catch {} ; x.status === 200 ? ok(r) : no(new Error(r.detail || 'الفيديو ماترفعش')) }
  x.onerror = () => no(new Error('الاتصال اتقطع والفيديو بيترفع'))
  x.send(file)
})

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
  let looking, quietly = true, mode, points = [], ideas = [], floorPts = [], teach = true, click = () => {}, extras = () => ''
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
        const suggest = async quiet => {
          ideas = await api(`cameras/${id}/proposals`)
          redraw()
          if (!ideas.length) return quiet || toast('مالقيناش ترابيزات واضحة. سيب الكاميرا شغالة نص دقيقة وجرب تاني، أو ارسمها بإيدك.')
          tool.innerHTML = `<p>${ideas.length === 1 ? 'لقينا ترابيزة واحدة (الخط المتقطع). راجعها' : `لقينا ترابيزات: ${ideas.length} (الخط المتقطع). راجعهم`} على الصورة.</p>
            <div class="row"><button class="btn primary" id="ok">اعتمدهم</button><button class="btn text" id="no">إلغاء</button></div>`
          $('#ok').onclick = run(async () => { for (const i of ideas) await api(`cameras/${id}/zones`, 'POST', i); await refresh(); modes.tables() })
          $('#no').onclick = () => { quietly = false; modes.tables() }
        }
        $('#auto').onclick = run(() => suggest(false))
        clearInterval(looking)
        // A new camera: find its tables without being asked.
        if (!mine.length && quietly) looking = setInterval(() => { if (mode !== 'tables' || points.length || ideas.length || !$('#auto')) clearInterval(looking); else suggest(true).catch(() => {}) }, 3000)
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
      const known = config.settings.staff_colors
      tool.innerHTML = `<p>البرنامج بيعرف الويتر من شكله ولبسه ووقفته، من غير إعداد. لو غلط في حد، علّمه:</p>
        <div class="row" role="radiogroup"><button class="btn ${teach ? 'primary' : ''}" data-teach="1">ده ويتر</button><button class="btn ${teach ? '' : 'primary'}" data-teach="">ده زبون</button></div>
        <p class="muted">اختار، وبعدين اضغط على الشخص في الصورة. كل ما تعلّمه أكتر من ويترز مطعمك، بيبقى أدق.</p>
        <ul class="list">${known.map((c, i) => `<li><span class="swatch" style="background:${esc(c.color)}"></span><span>${c.guest ? 'زبون' : 'ويتر'}</span><button class="btn text danger" data-i="${i}">شيل</button></li>`).join('')}</ul>`
      for (const b of $$('[data-teach]', tool)) b.onclick = () => { teach = !!b.dataset.teach; modes.staff() }
      for (const b of $$('[data-i]', tool)) b.onclick = run(async () => { await api(`staff/${b.dataset.i}`, 'DELETE'); await refresh(); modes.staff() })
      click = async p => { try { await api('staff', 'POST', { camera_id: id, x: p[0], y: p[1], staff: teach }); await refresh(); toast(teach ? 'عرفنا إن ده ويتر' : 'عرفنا إن ده زبون'); modes.staff() } catch (e) { toast(e.message, true) } }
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
  return { update: redraw, leave: () => { clearInterval(looking); s.stop() } }
}

// ---------------------------------------------------------------- reports
function reports() {
  const today = new Date(); today.setHours(0, 0, 0, 0)
  page.innerHTML = `<div class="head"><h1>التقارير</h1><div class="row"><a id="csv" download="milex-report.csv">نزّل ملف Excel (CSV)</a><label style="grid-auto-flow:column;align-items:center;gap:12px">الفترة<select id="range">
    <option value="1">النهارده</option><option value="2">من امبارح</option><option value="7">آخر 7 أيام</option><option value="30">آخر 30 يوم</option></select></label></div></div><div id="rep" class="stack"></div>`
  const load = run(async () => {
    const end = new Date(today); end.setDate(end.getDate() + 1)
    const start = new Date(end); start.setDate(start.getDate() - $('#range').value)
    $('#csv').href = web ? web.csv(start / 1000, end / 1000) : `/api/report.csv?start=${start / 1000}&end=${end / 1000}`
    const [r, alerts] = await Promise.all([api(`report?start=${start / 1000}&end=${end / 1000}`), api('alerts')])
    if (!$('#rep')) return
    $('#rep').innerHTML = `<div class="kpis">${[[r.sessions, 'مجموعات قعدت'], [r.guests, 'زباين'], [mins(r.avg_wait), 'متوسط انتظار الطلب'], [mins(r.avg_stay), 'متوسط القعدة'], [r.late, 'مرات اتأخرنا'],
      [r.checked ? `${r.right}<small> من ${r.checked}</small>` : '–', 'قراءات صح من اللي راجعتها']]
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
      ${num('order_visit', 'لو الويتر وقف المدة دي وماكتبش، اسألني عن الطلب (ثواني)', 1)}${num('serve_visit', 'لو وقف بعد الطلب ومشوفناش أكل، اسألني (ثواني)', 1)}
      ${num('serve_gap', 'أقل وقت بين الطلب والأكل (ثواني)', 1)}${num('photo_days', 'احتفظ بصور اللحظات (أيام، 0 يوقفها)', 1)}</div>
      <label class="check"><input type="checkbox" name="trust_visits" ${s.trust_visits ? 'checked' : ''}>الويترز عندي بيحفظوا الطلب من غير كتابة: احسب وقفة الويتر على إنها طلب من غير ما تسألني</label></section>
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
      <p class="muted">البرنامج مابيتعرفش على هوية حد ومابيسجلش فيديو. بيحفظ صورة لكل لحظة مهمة، على الجهاز ده بس.</p></section>${web ? '-->' : ''}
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
refresh().then(async () => {
  go(); connect()
  // The hosted page opens on real footage.
  if (web && !config.cameras.length) { try { await api('sample', 'POST'); await refresh(); go() } catch (e) { console.warn(e.message) } }
}).catch(e => console.warn(e.message))
