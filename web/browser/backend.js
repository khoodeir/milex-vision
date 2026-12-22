/** Stands in for the Python server: same routes, same state, no server at all. */
import { DEFAULTS, Engine, homography, signature } from './engine.js'
import { buildDemo } from './demo.js'
import * as sim from './sim.js'

const seconds = () => Date.now() / 1000
const fail = text => { throw new Error(text) }
let mode, engine, demo, start, timer, footage, listeners = [], worker, waiting = new Map(), ai = { state: 'idle' }, turn = 0
const attached = new Map()

function history(e, now) {      // simulated past, so the demo's reports have something to show
  let s = 42; const rnd = () => (s = s * 16807 % 2147483647) / 2147483647, past = []
  for (let day = 30; day >= 0; day--) for (const t of e.tables) for (let h = 12 + rnd() * 2; h < 23;) {
    const d = new Date(now * 1000); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - day)
    const at = d / 1000 + h * 3600, wait = 90 + rnd() * 300, stay = 1800 + rnd() * 3000, busy = h > 13 && h < 16 || h > 19 ? .85 : .45
    if (rnd() < busy && at + stay < now - 600) past.push({ table_id: t.id, table_name: t.name, seated_at: at, order_at: at + wait, order_source: 'camera', served_at: at + wait + 600, left_at: at + stay, guests_max: 1 + Math.floor(rnd() * 4), late: +(wait > 300), corrected: +(rnd() < .06) })
    h += (stay + 900) / 3600
  }
  e.sessions.unshift(...past.sort((a, b) => a.seated_at - b.seated_at))
}
function startDemo() {
  stopMine(); mode = 'demo'
  const now = seconds(); start = now - 96
  demo = buildDemo(start); engine = demo.engine
  for (let t = start; t < now; t += .4) demo.step(t)       // open in the middle of a busy evening
  history(engine, now)
  clearInterval(timer); timer = setInterval(() => { demo.step(seconds()); emit() }, 125)
}
function startMine() {
  mode = 'mine'; clearInterval(timer); demo = null
  engine = new Engine(); engine.settings.floor_size = [12, 8]
  timer = setInterval(() => { engine.tick(seconds()); for (const c of engine.cams) c.hints = quality(c); emit() }, 400)
  pump()
}
function stopMine() { for (const c of engine?.cams || []) release(c) }
function release(c) { if (!c.video) return; c.video.pause(); c.video.srcObject?.getTracks().forEach(t => t.stop()); if (c.video.src) URL.revokeObjectURL(c.video.src); c.video = null }
const emit = () => { const s = engine.state(); listeners.forEach(f => f(s)) }

// ------------------------------------------------------------------ real video
const aiMessage = () => ai.state === 'loading' ? `بنحمّل الذكاء الاصطناعي ${ai.progress || 0}%` : ai.state === 'failed' ? 'الذكاء الاصطناعي ماحمّلش. راجع الإنترنت وحدّث الصفحة' : ''
function brain() {
  if (worker) return
  ai = { state: 'loading', progress: 0 }
  worker = new Worker(new URL('./ai-worker.js', import.meta.url), { type: 'module' })
  worker.onmessage = ({ data }) => {
    if ('progress' in data) ai.progress = data.progress
    else if (data.ready) ai = { state: 'ready', device: data.ready }
    else if (data.failed) { ai = { state: 'failed' }; console.error(data.failed) }
    else { waiting.get(data.id)?.(data); waiting.delete(data.id) }
  }
  worker.onerror = () => { ai = { state: 'failed' } }
}
const shot = document.createElement('canvas'), pen = shot.getContext('2d', { willReadFrequently: true })
function torso(video, [x1, y1, x2, y2]) {
  const w = x2 - x1, h = y2 - y1
  shot.width = 24; shot.height = 24
  pen.drawImage(video, x1 + w * .25, y1 + h * .2, w * .5, h * .3, 0, 0, 24, 24)
  return pen.getImageData(0, 0, 24, 24).data
}
async function pump() {
  const mine = engine
  while (engine === mine) {
    const cams = mine.cams.filter(c => c.enabled && c.video && c.video.readyState >= 2 && !c.video.paused && !c.video.seeking), c = cams[turn++ % (cams.length || 1)]
    if (!c || ai.state !== 'ready') { await new Promise(r => setTimeout(r, 120)); continue }
    const t0 = performance.now(), at = seconds(), v = c.video, size = [v.videoWidth, v.videoHeight]
    try {
      const bitmap = await createImageBitmap(v), id = ++turn + Math.random()
      const r = await new Promise(done => { waiting.set(id, done); worker.postMessage({ id, bitmap }, [bitmap]) })
      if (r.error) throw new Error(r.error)
      if (engine !== mine || !c.video) continue
      if (mine.settings.staff_colors.length) for (const d of r.dets) if (d.kind === 'person' && d.score >= .4) d.sig = signature(torso(v, d.box))
      mine.ingest(c, at, size, r.dets); c.ms = r.ms; c.error = ''
    } catch (e) { c.error = 'التحليل وقف لحظة'; console.warn(e) }
    await new Promise(r => setTimeout(r, Math.max(0, 110 - (performance.now() - t0))))
  }
}
function quality(c) {
  if (c.enabled && c.status !== 'live') c.error = aiMessage()
  const sizes = c.tracks.map(t => t.box[3] - t.box[1]).sort((a, b) => a - b), out = []
  if (sizes.length > 2 && sizes[sizes.length >> 1] < .09) out.push('الناس باينة صغيرة. قرّب الكاميرا أو استخدم فيديو أوضح')
  if (c.frames > 20 && c.fps < .7) out.push('المتصفح بطيء في التحليل. البرنامج المتسطب أسرع')
  return out
}
async function openVideo(body) {
  const v = document.createElement('video'); Object.assign(v, { muted: true, loop: true, playsInline: true, autoplay: true })
  if (body.kind === 'webcam') {
    try { v.srcObject = await navigator.mediaDevices.getUserMedia({ video: { width: 1280, height: 720 } }) } catch { fail('المتصفح ماسمحش بالكاميرا. وافق على الإذن وجرب تاني') }
  } else { if (!body.blob) fail('اختار ملف فيديو'); v.src = URL.createObjectURL(body.blob) }
  await new Promise((ok, no) => { v.onloadeddata = ok; v.onerror = () => no(new Error('المتصفح مش قادر يفتح الفيديو ده. جرب ملف MP4')); setTimeout(() => no(new Error('الفيديو أخد وقت طويل')), 15000) })
  await v.play().catch(() => {})
  return v
}

// ------------------------------------------------------------------ routes
const cam = id => engine.cams.find(c => c.id === +id) || fail('الكاميرا مش موجودة')
const routes = [
  ['GET config', () => ({
    version: 'web', demo: mode === 'demo', web: true, tables: engine.tables, zones: engine.zones,
    settings: { ...engine.settings, staff_colors: engine.settings.staff_colors.map(c => c.color) },
    cameras: engine.cams.map(({ id, name, area, kind, enabled, calibration }) => ({ id, name, area, kind, enabled, calibration })),
  })],
  ['POST demo', () => startDemo()],
  ['POST cameras', async (_, b) => {
    const video = await openVideo(b)
    if (mode === 'demo') startMine()
    brain()
    const c = engine.addCamera({ name: b.name, area: b.area, kind: b.kind }); c.video = video
    return { id: c.id }
  }],
  ['PATCH cameras/(\\d+)', ([id], b) => { const c = Object.assign(cam(id), b); if (c.video) c.enabled ? c.video.play() : c.video.pause() }],
  ['DELETE cameras/(\\d+)', ([id]) => { release(cam(id)); engine.cams = engine.cams.filter(c => c.id !== +id); engine.zones = engine.zones.filter(z => z.camera_id !== +id); engine.dropOrphans() }],
  ['PUT cameras/(\\d+)/calibration', ([id], b) => { const m = homography(b); if (!m || m.some(v => !isFinite(v))) fail('النقط مش كفاية أو على خط واحد. اختار 4 نقط متباعدين'); Object.assign(cam(id), { calibration: b, matrix: m }) }],
  ['GET cameras/(\\d+)/proposals', ([id]) => engine.proposals(cam(id))],
  ['POST cameras/(\\d+)/match', ([id], b) => ({ table_id: engine.matchTable(cam(id), b.polygon) })],
  ['POST cameras/(\\d+)/zones', ([id], b) => { cam(id); const t = b.table_id ?? engine.addTable((b.name || '').trim(), b.seats || 4); engine.setZone(+id, t, b.polygon); return { table_id: t } }],
  ['DELETE cameras/(\\d+)/zones/(\\d+)', ([c, t]) => { engine.zones = engine.zones.filter(z => z.camera_id !== +c || z.table_id !== +t); engine.dropOrphans() }],
  ['PATCH tables/(\\d+)', ([id], b) => Object.assign(engine.tables.find(t => t.id === +id) || fail('الترابيزة مش موجودة'), b)],
  ['GET tables/(\\d+)/visits', ([id]) => engine.sessions.filter(s => s.table_id === +id && s.left_at).slice(-5).reverse()],
  ['POST tables/(\\d+)/(ordered|served|undo|clear)', ([id, a]) => { engine.act(+id, a) || fail('حالة الترابيزة اتغيرت'); emit() }],
  ['POST staff', (_, b) => {
    const c = cam(b.camera_id)
    if (!c.video) fail('ده مطعم تجريبي والويتر متحدد فيه. جربها على فيديو بتاعك')
    const hit = c.tracks.filter(({ box: [x1, y1, x2, y2] }) => b.x >= x1 && b.x <= x2 && b.y >= y1 && b.y <= y2).sort((p, q) => (p.box[2] - p.box[0]) - (q.box[2] - q.box[0]))[0] || fail('مفيش شخص واضح في المكان ده. اضغط على جسم الويتر')
    const px = torso(c.video, hit.box.map((v, i) => v * (i % 2 ? c.video.videoHeight : c.video.videoWidth))), avg = [0, 1, 2].map(k => { let s = 0; for (let i = k; i < px.length; i += 4) s += px[i]; return Math.round(s / (px.length / 4)) })
    engine.settings.staff_colors = [...engine.settings.staff_colors, { hist: signature(px), color: `rgb(${avg})` }].slice(-12)
  }],
  ['DELETE staff/(\\d+)', ([i]) => { engine.settings.staff_colors = engine.settings.staff_colors.filter((_, k) => k !== +i) }],
  ['GET alerts', () => engine.alerts],
  ['POST alerts/(\\d+)/ack', ([id]) => { const a = engine.alerts.find(a => a.id === +id); if (a) a.ack_at = seconds(); emit() }],
  ['GET report\\?start=([\\d.]+)&end=([\\d.]+)', ([a, b]) => engine.report(+a, +b)],
  ['PUT settings', (_, b) => { for (const k in b) if (k in DEFAULTS) engine.settings[k] = b[k] }],
].map(([k, f]) => [new RegExp(`^${k}$`), f])

export async function api(path, method = 'GET', body) {
  for (const [re, f] of routes) { const m = `${method} ${path}`.match(re); if (m) return JSON.parse(JSON.stringify(await f(m.slice(1), body) ?? { ok: true })) }
  fail('مش متاحة في نسخة الويب')
}
export function subscribe(f) { listeners.push(f); emit() }

/** Live picture of a camera: the video itself, or the simulated footage. */
export function picture(id, ready) {
  const c = cam(id)
  if (c.video) { c.video.play().catch(() => {}); ready(c.video.videoWidth, c.video.videoHeight); return { el: c.video, stop() { c.video?.remove() } } }
  const el = document.createElement('canvas'); el.width = 960; el.height = 540
  attached.set(el, c.url)
  if (attached.size === 1) film()
  ready(960, 540)
  return { el, stop() { attached.delete(el) } }
}
let filming = false
async function film() {
  if (filming) return
  filming = true
  footage ??= new (await import('../scene.js')).Footage(sim)
  const frame = () => { if (!attached.size) { filming = false; return } footage.draw(seconds() - start, [...attached].map(([el, key]) => [key, el])); requestAnimationFrame(frame) }
  frame()
}
export function csv(a, b) {
  const when = t => t ? new Date(t * 1000).toLocaleString('sv') : '', cell = v => { v = String(v); if (/^[=+\-@]/.test(v)) v = "'" + v; return `"${v.replace(/"/g, '""')}"` }
  const rows = [['الترابيزة', 'قعدوا', 'الطلب', 'الأكل', 'مشيوا', 'الأفراد', 'اتأخرنا', 'اتصححت يدوي'], ...engine.sessions.filter(s => s.seated_at >= a && s.seated_at < b).map(s => [s.table_name, when(s.seated_at), when(s.order_at), when(s.served_at), when(s.left_at), s.guests_max, s.late ? 'نعم' : '', s.corrected ? 'نعم' : ''])]
  return URL.createObjectURL(new Blob(['\ufeff' + rows.map(r => r.map(cell).join(',')).join('\r\n')], { type: 'text/csv' }))
}
startDemo()
