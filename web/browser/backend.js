/** Stands in for the Python server: same routes, same state, no server at all. Everything stays in this browser. */
import { DEFAULTS, Engine, homography, iou, signature, usePrompts } from './engine.js'

const fail = text => { throw new Error(text) }
const listeners = [], waiting = new Map(), engine = new Engine()
const ai = { state: 'idle', eyes: 0, mind: 0, device: '' }       // eyes: detector, mind: the closer look
let eyes, mind, mindFree = true, turn = 0, started = Date.now() / 1000
const emit = () => { const s = state(); listeners.forEach(f => f(s)) }

// Real restaurant footage, streamed from mixkit.co: the order is taken, then coffee and a sandwich arrive.
const SAMPLE = [24405, 24400].map(n => `https://assets.mixkit.co/videos/${n}/${n}-720.mp4`)
const SAMPLE_TABLE = [[.42, .45], [.97, .45], [.97, 1], [.42, 1]]

// ------------------------------------------------------------------ time
// Recordings play as fast as this computer can really watch them; live pictures always run at real speed.
let rate = 1, clock = started, wall = performance.now()
function now() { const t = performance.now(); clock += (t - wall) / 1000 * rate; wall = t; return clock }
function pace() {
  now()
  const live = engine.cams.some(c => c.live && c.enabled), tapes = engine.cams.filter(c => c.enabled && c.video && !c.live), slow = tapes.filter(c => c.kind !== 'sample')
  const speed = slow.length ? Math.min(...slow.map(c => c.fpsReal || 1.8)) : 9
  const want = live ? 1 : Math.min(1, Math.max(.2, speed / 1.8))
  rate = Math.abs(want - rate) > .06 ? .8 * rate + .2 * want : rate
  if (rate > .97) rate = 1
  for (const c of tapes) if (Math.abs(c.video.playbackRate - rate) > .04) c.video.playbackRate = rate
}

// ------------------------------------------------------------------ models
const url = f => new URL(f, import.meta.url)
function hire(file, key) {
  const w = new Worker(url(file), { type: 'module' })
  w.onmessage = ({ data }) => {
    if ('progress' in data) ai[key] = data.progress
    else if (data.ready) { ai[key] = 100; if (key === 'eyes') ai.device = data.ready; else engine.looking = true }
    else if (data.failed) { ai.state = 'failed'; console.error(data.failed) }
    else { waiting.get(data.id)?.(data); waiting.delete(data.id) }
  }
  w.onerror = () => { ai.state = 'failed' }
  return w
}
async function think() {
  if (ai.state === 'loading' || ai.state === 'ready') return
  Object.assign(ai, { state: 'loading', eyes: 0, mind: 0 })
  try { usePrompts(await (await fetch(url('../models/prompts.bin'))).arrayBuffer()) } catch { ai.state = 'failed'; return }
  eyes = hire('./ai-worker.js', 'eyes'); mind = hire('./look-worker.js', 'mind')
}
const ask = (worker, bitmap) => new Promise(done => { const id = Math.random(); waiting.set(id, done); worker.postMessage({ id, bitmap }, [bitmap]) })

// ------------------------------------------------------------------ watching
const small = document.createElement('canvas'), pen = small.getContext('2d', { willReadFrequently: true })
function torso(img, [x1, y1, x2, y2]) {
  const w = x2 - x1, h = y2 - y1
  small.width = 24; small.height = 24
  pen.drawImage(img, x1 + w * .25, y1 + h * .2, w * .5, h * .3, 0, 0, 24, 24)
  return pen.getImageData(0, 0, 24, 24).data
}
const cut = (img, [x1, y1, x2, y2]) => { const x = Math.max(0, x1 | 0), y = Math.max(0, y1 | 0); return createImageBitmap(img, x, y, Math.max(8, Math.min(img.width, x2 | 0) - x), Math.max(8, Math.min(img.height, y2 | 0) - y)) }
/** The sample footage was analysed beforehand by the same two models; the engine reads that record in step with the video. */
let record
async function openRecord() {
  const get = async f => { const r = await fetch(url(f)); if (!r.ok) throw new Error('التحليل المحفوظ ماحمّلش. حدّث الصفحة'); return r }
  usePrompts(await (await get('../models/prompts.bin')).arrayBuffer())
  record ??= (await (await get('../models/sample.json')).json()).map(clip => clip.map(([t, dets]) => ({ t, dets: dets.map(([kind, score, box, emb]) => ({ kind, score, box, emb })) })))
}
function unpack(text) { const raw = atob(text), e = Float32Array.from(raw, c => (c.charCodeAt(0) << 24 >> 24)), n = Math.hypot(...e); return e.map(v => v / n) }
function replay(c) {
  const frames = record[c.part % record.length], at = c.video.currentTime, f = frames.findLast(f => f.t <= at + .1)
  if (!f || f === c.lastFrame) return
  c.lastFrame = f
  c.snap = () => { const i = frames.indexOf(f); return frames[i - i % 2] }      // every other picture had its closer look
  const w = 1280, h = 720, shot = c.frame ||= Object.assign(document.createElement('canvas'), { width: w, height: h })
  shot.getContext('2d', { willReadFrequently: true }).drawImage(c.video, 0, 0, w, h)
  engine.looking = true
  if (engine.settings.staff_colors.some(x => !x.guest)) for (const d of f.dets) if (d.kind === 'person') d.sig = signature(torso(shot, d.box))
  engine.ingest(c, now(), [w, h], f.dets)
  for (let i = 0; i < 2; i++) {
    const job = engine.closerLook(c)
    if (!job) break
    const seen = (job.from || f).dets.find(d => d.emb && (job.from ? d.kind === 'ware' && iou(d.box, job.of) > .3 : d.box === job.of))
    if (seen || job.from) job.apply(seen && unpack(seen.emb))
    if (!job.dish) break
  }
  emit()
}
async function watch() {
  for (;;) {
    const all = engine.cams.filter(c => c.enabled && c.video && c.video.readyState >= 2 && !c.video.paused && !c.video.seeking), cams = all.filter(c => c.kind !== 'sample')
    for (const c of all) if (c.kind === 'sample') replay(c)
    const c = cams[turn++ % (cams.length || 1)]
    // Wait for both models: judging people with half the eyes would be guessing.
    if (!c || !ai.device || ai.mind < 100) { await new Promise(r => setTimeout(r, 60)); continue }
    if (ai.state === 'loading') ai.state = 'ready'
    const t0 = performance.now(), v = c.video, k = Math.min(1, 1280 / v.videoWidth), at = now()
    try {
      const f = c.frame ||= document.createElement('canvas'), w = Math.round(v.videoWidth * k), h = Math.round(v.videoHeight * k)
      if (f.width !== w || f.height !== h) { f.width = w; f.height = h }
      f.getContext('2d', { willReadFrequently: true }).drawImage(v, 0, 0, w, h)
      const r = await ask(eyes, await createImageBitmap(f))
      if (r.error) throw new Error(r.error)
      if (!c.video) continue
      c.snap = () => { const s = document.createElement('canvas'); s.width = w; s.height = h; s.getContext('2d').drawImage(f, 0, 0); return s }
      if (engine.settings.staff_colors.some(x => !x.guest)) for (const d of r.dets) if (d.kind === 'person' && d.score >= .4) d.sig = signature(torso(f, d.box))
      engine.ingest(c, at, [w, h], r.dets); c.ms = r.ms; c.error = ''
      const job = mindFree && engine.closerLook(c)
      if (job) {
        mindFree = false
        ask(mind, await cut(job.from || f, job.box)).then(a => { if (a.emb) job.apply(a.emb); c.lookMs = a.ms }).finally(() => { mindFree = true })
      }
      // The closer look sets the pace too: it needs about one glance a second.
      const busy = Math.max((performance.now() - t0) * cams.length, (c.lookMs || 500) * .75 * cams.length)
      c.fpsReal = c.fpsReal ? .85 * c.fpsReal + .15 * 1000 / busy : 1000 / busy
    } catch (e) { c.error = 'التحليل وقف لحظة'; console.warn(e) }
    await new Promise(r => setTimeout(r, Math.max(0, 160 - (performance.now() - t0))))
  }
}
/** The table at this very moment, with the waiter or the new dish outlined. */
engine.photo = (table, kind) => {
  const c = engine.cams.filter(c => c.frame && c.observed.has(table)).sort((a, b) => b.ts - a.ts)[0]
  if (!c) return null
  const { width: w, height: h } = c.frame, zone = engine.zones.find(z => z.camera_id === c.id && z.table_id === table)
  const px = b => [b[0] * w, b[1] * h, b[2] * w, b[3] * h], here = c.tracks.filter(t => t.table === table)
  const dish = kind === 'served' ? 'food' : kind === 'drinks' ? 'drink' : '', found = dish && c.dishes.get(table)?.arrived(dish)
  const marks = found ? [found.box] : ['ordered', 'ask_order', 'ask_food'].includes(kind) ? here.filter(t => t.staff).map(t => px(t.box)) : []
  const xs = [...zone.polygon.map(p => p[0] * w), ...here.flatMap(t => [t.box[0] * w, t.box[2] * w]), ...marks.flatMap(b => [b[0], b[2]])]
  const ys = [...zone.polygon.map(p => p[1] * h), ...here.flatMap(t => [t.box[1] * h, t.box[3] * h]), ...marks.flatMap(b => [b[1], b[3]])]
  const x = Math.max(0, Math.min(...xs) - .03 * w), y = Math.max(0, Math.min(...ys) - .03 * w), W = Math.min(w, Math.max(...xs) + .03 * w) - x, H = Math.min(h, Math.max(...ys) + .03 * w) - y
  const out = document.createElement('canvas'), k = Math.min(1, 640 / W), g = out.getContext('2d')
  out.width = W * k; out.height = H * k
  g.drawImage(c.frame, x, y, W, H, 0, 0, out.width, out.height)
  g.strokeStyle = '#B5D92A'; g.lineWidth = 3
  for (const [a, b, d, e] of marks) g.strokeRect((a - x) * k, (b - y) * k, (d - a) * k, (e - b) * k)
  return out.toDataURL('image/jpeg', .8)
}
function quality(c) {
  const sizes = c.tracks.map(t => t.box[3] - t.box[1]).sort((a, b) => a - b), out = []
  if (sizes.length > 2 && sizes[sizes.length >> 1] < .09) out.push('الناس باينة صغيرة. قرّب الكاميرا أو استخدم فيديو أوضح')
  if (c.frames > 20 && c.live && c.fps < .8) out.push('المتصفح بطيء في التحليل المباشر. البرنامج المتسطب أسرع')
  return out
}
function state() {
  const s = engine.state()
  return { ...s, now: now(), ai: { state: ai.state, progress: Math.round((ai.eyes * 36 + ai.mind * 99) / 135), rate: +rate.toFixed(2) } }
}
setInterval(() => { pace(); if (engine.looking) engine.tick(now()); for (const c of engine.cams) c.hints = quality(c); emit() }, 400)
watch()

// ------------------------------------------------------------------ pictures
function release(c) { if (!c.video) return; c.video.onended = null; c.video.pause(); c.video.srcObject?.getTracks().forEach(t => t.stop()); if (c.video.src.startsWith('blob:')) URL.revokeObjectURL(c.video.src); c.video = null }
const loaded = v => new Promise((ok, no) => { v.onloadeddata = ok; v.onerror = () => no(new Error('المتصفح مش قادر يفتح الفيديو ده. جرب ملف MP4')); setTimeout(() => no(new Error('الفيديو أخد وقت طويل. راجع الإنترنت')), 30000) })
async function openVideo(body) {
  const v = document.createElement('video'); Object.assign(v, { muted: true, playsInline: true, autoplay: true, crossOrigin: 'anonymous', preservesPitch: false })
  let list = []
  if (body.kind === 'webcam') {
    try { v.srcObject = await navigator.mediaDevices.getUserMedia({ video: { width: 1280, height: 720 } }) } catch { fail('المتصفح ماسمحش بالكاميرا. وافق على الإذن وجرب تاني') }
  } else if (body.kind === 'screen') {
    if (!navigator.mediaDevices?.getDisplayMedia) fail('المتصفح ده مابيدعمش مشاركة الشاشة. افتح الصفحة من كروم على كمبيوتر')
    try { v.srcObject = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 15 }, audio: false }) } catch { fail('ماخترتش تبويب أو شاشة. جرب تاني واختار تبويب الفيديو') }
  } else if (body.kind === 'sample') { list = SAMPLE; v.src = list[0] }
  else { if (!body.blob?.size) fail('اختار ملف فيديو'); list = [URL.createObjectURL(body.blob)]; v.src = list[0] }
  await loaded(v); v.onerror = null
  await v.play().catch(() => {})
  return [v, list]
}
async function add(body) {
  const [video, list] = await openVideo(body)
  const c = engine.addCamera({ name: body.name, area: body.area, kind: body.kind })
  Object.assign(c, { video, live: !list.length, status: 'live', part: 0 })
  video.onended = () => {
    if (c.live) return
    if (++c.part % list.length === 0) engine.startOver(c)
    if (list.length > 1) video.src = list[c.part % list.length]; else video.currentTime = 0
    video.playbackRate = rate; video.play().catch(() => {})
  }
  if (c.live) video.srcObject.getVideoTracks()[0].onended = () => { c.status = 'offline'; c.error = 'البث وقف' }
  if (body.kind !== 'sample') think()
  return c
}

// ------------------------------------------------------------------ routes
const cam = id => engine.cams.find(c => c.id === +id) || fail('الكاميرا مش موجودة')
const routes = [
  ['GET config', () => ({
    version: 'web', web: true, tables: engine.tables, zones: engine.zones,
    settings: { ...engine.settings, staff_colors: engine.settings.staff_colors.map(c => ({ color: c.color, guest: !!c.guest })) },
    cameras: engine.cams.map(({ id, name, area, kind, enabled, calibration }) => ({ id, name, area, kind, enabled, calibration })),
  })],
  ['POST ai', () => { think() }],
  ['POST sample', async () => {
    await openRecord()
    const c = await add({ kind: 'sample', name: 'فيديو حقيقي', area: 'الصالة' })
    engine.setZone(c.id, engine.addTable('', 2), SAMPLE_TABLE)
    return { id: c.id }
  }],
  ['POST cameras', async (_, b) => ({ id: (await add(b)).id })],
  ['GET moments\\?.*', () => engine.moments.map(({ visit, ...m }) => m)],
  ['POST moments/(\\d+)/(yes|no)', ([id, v]) => { engine.answer(+id, v === 'yes') || fail('الحدث مش موجود'); emit() }],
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
  ['POST staff', async (_, b) => {
    const c = cam(b.camera_id)
    if (!c.frame) fail('استنى لحد ما التحليل يشتغل')
    if (ai.mind < 100) { think(); fail(`بنحمّل الذكاء الاصطناعي (${ai.mind}%). جرب تاني لما يخلص`) }
    const hit = c.tracks.filter(({ box: [x1, y1, x2, y2] }) => b.x >= x1 && b.x <= x2 && b.y >= y1 && b.y <= y2).sort((p, q) => (p.box[2] - p.box[0]) - (q.box[2] - q.box[0]))[0] || fail('مفيش شخص واضح في المكان ده. اضغط على جسمه')
    const box = hit.box.map((v, i) => v * (i % 2 ? c.frame.height : c.frame.width)), px = torso(c.frame, box), avg = [0, 1, 2].map(k => { let s = 0; for (let i = k; i < px.length; i += 4) s += px[i]; return Math.round(s / (px.length / 4)) })
    const seen = await ask(mind, await cut(c.frame, box))
    engine.settings.staff_colors = [...engine.settings.staff_colors, { hist: signature(px), color: `rgb(${avg})`, look: seen.emb && [...seen.emb], guest: b.staff === false }].slice(-24)
  }],
  ['DELETE staff/(\\d+)', ([i]) => { engine.settings.staff_colors = engine.settings.staff_colors.filter((_, k) => k !== +i) }],
  ['GET alerts', () => engine.alerts],
  ['POST alerts/(\\d+)/ack', ([id]) => { const a = engine.alerts.find(a => a.id === +id); if (a) a.ack_at = now(); emit() }],
  ['GET report\\?start=([\\d.]+)&end=([\\d.]+)', ([a, b]) => engine.report(+a, +b)],
  ['PUT settings', (_, b) => { for (const k in b) if (k in DEFAULTS) engine.settings[k] = b[k] }],
].map(([k, f]) => [new RegExp(`^${k}$`), f])

export async function api(path, method = 'GET', body) {
  for (const [re, f] of routes) { const m = `${method} ${path}`.match(re); if (m) return JSON.parse(JSON.stringify(await f(m.slice(1), body) ?? { ok: true })) }
  fail('مش متاحة في نسخة الويب')
}
export function subscribe(f) { listeners.push(f); emit() }

/** Live picture of a camera: the video itself. */
export function picture(id, ready) {
  const c = cam(id), v = c.video
  v.play().catch(() => {}); ready(v.videoWidth, v.videoHeight)
  return { el: v, stop() { v.remove(); if (c.video) v.play().catch(() => {}) } }
}
export function csv(a, b) {
  const when = t => t ? new Date(t * 1000).toLocaleString('sv') : '', cell = v => { v = String(v); if (/^[=+\-@]/.test(v)) v = "'" + v; return `"${v.replace(/"/g, '""')}"` }
  const rows = [['الترابيزة', 'قعدوا', 'الطلب', 'الأكل', 'مشيوا', 'الأفراد', 'اتأخرنا', 'اتصححت يدوي'], ...engine.sessions.filter(s => s.seated_at >= a && s.seated_at < b).map(s => [s.table_name, when(s.seated_at), when(s.order_at), when(s.served_at), when(s.left_at), s.guests_max, s.late ? 'نعم' : '', s.corrected ? 'نعم' : ''])]
  return URL.createObjectURL(new Blob(['\ufeff' + rows.map(r => r.map(cell).join(',')).join('\r\n')], { type: 'text/csv' }))
}
