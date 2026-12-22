/** The Python engine's rules (milex/*.py), running inside the browser. Pure logic, no DOM. */

// ------------------------------------------------------------------ geometry
export const inside = ([x, y], poly) => {
  let hit = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j]
    if (yi > y !== yj > y && x < (xj - xi) * (y - yi) / (yj - yi) + xi) hit = !hit
  }
  return hit
}
const FIVE = [.1, .3, .5, .7, .9]
/** Share of the lower body inside the zone; feet alone are usually hidden by the table. */
export function overlap([x1, y1, x2, y2], poly) {
  const y0 = y1 + (y2 - y1) * .4
  let n = 0
  for (const fx of FIVE) for (const fy of FIVE) n += inside([x1 + (x2 - x1) * fx, y0 + (y2 - y0) * fy], poly)
  return n / 25
}
const mean = p => [p.reduce((a, v) => a + v[0], 0) / p.length, p.reduce((a, v) => a + v[1], 0) / p.length]
const scale = (p, k) => { const [cx, cy] = mean(p); return p.map(([x, y]) => [cx + (x - cx) * k, cy + (y - cy) * k]) }
const anchor = p => { const [x, y] = mean(p), ys = p.map(v => v[1]); return [x, y + .15 * (Math.max(...ys) - Math.min(...ys))] }
export function hull(points) {
  const p = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
  const half = list => { const h = []; for (const q of list) { while (h.length > 1 && cross(h.at(-2), h.at(-1), q) <= 0) h.pop(); h.push(q) } h.pop(); return h }
  return [...half(p), ...half(p.reverse())]
}
function sharedArea(a, b) {   // sampled intersection over the smaller polygon
  let both = 0, na = 0, nb = 0
  const xs = [...a, ...b].map(p => p[0]), ys = [...a, ...b].map(p => p[1])
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)]
  for (let i = .5; i < 30; i++) for (let j = .5; j < 30; j++) {
    const p = [x0 + (x1 - x0) * i / 30, y0 + (y1 - y0) * j / 30], ia = inside(p, a), ib = inside(p, b)
    na += ia; nb += ib; both += ia && ib
  }
  return both / Math.max(1, Math.min(na, nb))
}
/** Least-squares homography, image [0..1] to floor metres. */
export function homography(cal) {
  if (!cal || cal.image.length < 4 || cal.image.length !== cal.floor.length) return null
  const A = Array.from({ length: 8 }, () => Array(9).fill(0))
  cal.image.forEach(([x, y], i) => {
    const [u, v] = cal.floor[i]
    for (const [r, t] of [[[x, y, 1, 0, 0, 0, -u * x, -u * y], u], [[0, 0, 0, x, y, 1, -v * x, -v * y], v]])
      for (let a = 0; a < 8; a++) { for (let b = 0; b < 8; b++) A[a][b] += r[a] * r[b]; A[a][8] += r[a] * t }
  })
  for (let c = 0; c < 8; c++) {
    let p = c
    for (let r = c + 1; r < 8; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r
    if (Math.abs(A[p][c]) < 1e-9) return null
    ;[A[c], A[p]] = [A[p], A[c]]
    for (let r = 0; r < 8; r++) if (r !== c) { const k = A[r][c] / A[c][c]; for (let j = c; j < 9; j++) A[r][j] -= k * A[c][j] }
  }
  return A.map((r, i) => r[8] / r[i])
}
const toFloor = (h, [x, y]) => { const w = h[6] * x + h[7] * y + 1; return [(h[0] * x + h[1] * y + h[2]) / w, (h[3] * x + h[4] * y + h[5]) / w] }
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1])
const medianLow = list => [...list].sort((a, b) => a - b)[(list.length - 1) >> 1]

// ------------------------------------------------------------------ tracking
export function iou(a, b) {
  const w = Math.min(a[2], b[2]) - Math.max(a[0], b[0]), h = Math.min(a[3], b[3]) - Math.max(a[1], b[1])
  if (w <= 0 || h <= 0) return 0
  return w * h / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - w * h)
}
const mid = b => [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2]
class Track {
  constructor(id, det, ts) {
    Object.assign(this, { id, box: det.box, ts, hits: 1, v: [0, 0], past: [[ts, mid(det.box)]], uniform: 0, seen: 0, guest: {}, stand: {}, table: null, staff: false, roamer: false, first: ts, score: det.score, looks: 0, looked: 0, odds: 0, acts: [], emb: null, at: null, since: ts })
  }
  get height() { return this.box[3] - this.box[1] }
  speed() {
    const old = this.past.find(p => this.ts - p[0] <= 2)
    return !old || this.ts - old[0] < .2 ? 0 : dist(mid(this.box), old[1]) / Math.max(this.height, 1) / (this.ts - old[0])
  }
}
export class Tracker {
  tracks = []; next = 1
  update(dets, ts) {
    this.tracks = this.tracks.filter(t => ts - t.ts <= 5)
    let [free, strong] = this.match(this.tracks, dets.filter(d => d.score >= .4), ts, .9)
    this.match(free, dets.filter(d => d.score >= .15 && d.score < .4), ts, .35)   // weak boxes only keep tracks alive
    for (const d of strong) if (d.score >= .5) this.tracks.push(new Track(this.next++, d, ts))
    return this.tracks.filter(t => t.ts === ts && t.hits >= 3)
  }
  match(tracks, dets, ts, reach) {
    const pairs = []
    for (const t of tracks) {
      const k = Math.min(ts - t.ts, 1), p = t.box.map((v, i) => v + t.v[i % 2] * k)
      for (const d of dets) {
        const h = Math.max(p[3] - p[1], 1), dh = Math.max(d.box[3] - d.box[1], 1)
        const i = iou(p, d.box), far = dist(mid(p), mid(d.box)) / h, ratio = Math.min(h / dh, dh / h)
        if (i > .15 || far < reach && ratio > .6) pairs.push([i + .5 * Math.max(0, 1 - far / reach) * ratio, t, d])
      }
    }
    const used = new Set()
    for (const [, t, d] of pairs.sort((a, b) => b[0] - a[0])) {
      if (used.has(t) || used.has(d)) continue
      used.add(t).add(d)
      const dt = Math.max(ts - t.ts, 1e-3), a = mid(t.box), b = mid(d.box)
      t.v = t.v.map((v, i) => .6 * v + .4 * (b[i] - a[i]) / dt)
      if (iou(t.box, d.box) < .4) t.looked = 0                       // a jump: check it is still the same person
      t.box = d.box; t.ts = ts; t.score = d.score; t.hits++; t.isStaff = d.staff
      t.past.push([ts, b]); if (t.past.length > 60) t.past.shift()
    }
    return [tracks.filter(t => !used.has(t)), dets.filter(d => !used.has(d))]
  }
}

// ------------------------------------------------------------------ uniform colour
/** 28-bin clothing histogram from RGBA pixels: 4 greys + 12 hues x 2 brightnesses. */
export function signature(px) {
  const grey = Array(4).fill(0), hue = Array.from({ length: 12 }, () => [0, 0])
  for (let i = 0; i < px.length; i += 4) {
    const r = px[i], g = px[i + 1], b = px[i + 2], v = Math.max(r, g, b), d = v - Math.min(r, g, b)
    if (v < 45 || d / v * 255 < 50) { grey[Math.min(v >> 6, 3)]++; continue }
    const h = v === r ? (g - b) / d : v === g ? 2 + (b - r) / d : 4 + (r - g) / d
    hue[Math.floor(((h + 6) % 6) * 2) % 12][+(v > 140)]++
  }
  const soft = hue.flatMap((_, i) => [0, 1].map(k => .7 * hue[i][k] + .15 * hue[(i + 11) % 12][k] + .15 * hue[(i + 1) % 12][k]))
  const all = [...grey, ...soft], sum = all.reduce((a, b) => a + b, 0) || 1
  return all.map(v => v / sum)
}
export const similarity = (a, b) => a.reduce((s, v, i) => s + Math.sqrt(v * b[i]), 0)

// ------------------------------------------------------------------ a closer look (milex/look.py)
let prompts = null
export const usePrompts = buffer => { const a = new Float32Array(buffer); prompts = Array.from({ length: a.length / 768 }, (_, i) => a.subarray(i * 768, i * 768 + 768)) }
const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s }
const best = (emb, from, to) => { let m = -1; for (let i = from; i < to; i++) m = Math.max(m, dot(prompts[i], emb)); return m }
const clip = (v, a, b) => Math.min(b, Math.max(a, v))
export const WRITING = .03
export const staffOdds = e => clip((best(e, 0, 6) - best(e, 6, 13)) / .012, -3, 3)
export const writingMargin = e => best(e, 13, 17) - best(e, 17, 25)
export function dishKind(e) {
  const [a, b] = [['food', best(e, 25, 29)], ['drink', best(e, 29, 33)], ['', best(e, 33, 41)]].sort((p, q) => q[1] - p[1])
  return a[1] - b[1] >= .012 ? a[0] : ''
}
export function taughtOdds(e, examples) {
  const like = guest => Math.max(-1, ...examples.filter(x => x.look && !!x.guest === guest).map(x => dot(x.look, e))), mine = like(false), theirs = like(true)
  if (mine > -1 && theirs > -1) return clip((mine - theirs) / .03, -3, 3)
  return mine > -1 ? clip((mine - .77) / .03, -1.5, 3) : theirs > -1 ? clip((.83 - theirs) / .03, -3, 0) : 0
}

// ------------------------------------------------------------------ dishes (milex/dishes.py)
export class Dishes {
  items = []
  update(ts, boxes, visit) {
    this.items = this.items.filter(d => ts - d.last < (d.placed ? 120 : 3))
    const used = new Set()
    for (const box of boxes) {
      const c = mid(box), size = Math.hypot(box[2] - box[0], box[3] - box[1])
      const d = this.items.filter(d => !used.has(d)).sort((a, b) => dist(a.at, c) - dist(b.at, c))[0]
      if (d && dist(d.at, c) < .45 * Math.max(size, d.size)) {
        Object.assign(d, { at: d.at.map((v, i) => .85 * v + .15 * c[i]), size: .8 * d.size + .2 * size, box, last: ts, hits: d.hits + 1 })
        d.placed = d.hits >= 3 && ts - d.first >= 2
        used.add(d)
      } else {
        const n = { at: c, size, box, first: ts, last: ts, hits: 1, looks: 0, looked: 0, votes: [], kind: '', placed: false, old: true, checked: false }
        this.items.push(n); used.add(n)
      }
    }
    // No waiter around: a guest moved it. The waiter may be recognised only after the plate is down.
    if (visit) for (const d of this.items) if (d.old && !d.checked && visit[0] - 1 <= d.first && d.first <= visit[1] + 6) d.old = false
  }
  unsure(ts) { return this.items.filter(d => d.placed && !d.old && !d.checked && (d.kind || d.looks < 4 && d.last === ts && ts - d.looked >= .6)).sort((a, b) => a.looks - b.looks)[0] }
  arrived(kind) { return this.items.filter(d => d.kind === kind && d.checked && !d.old).sort((a, b) => b.first - a.first)[0] }
}
export function vote(d, kind, ts) {
  d.looks++; d.looked = ts
  if (kind) d.votes.push(kind)
  for (const k of ['food', 'drink']) if (d.votes.filter(v => v === k).length >= 2) d.kind = k
}
/** The same spot before the waiter came. Food that was there already did not arrive now. */
export function compare(d, before) { d.checked = true; if (before === d.kind) d.old = true }

// ------------------------------------------------------------------ one table
export class Table {
  constructor(id) { this.id = id; this.ts = null; this.reset() }
  reset() {
    Object.assign(this, { phase: 'empty', seated_at: null, order_at: null, served_at: null, order_source: null, guests: 0, guests_max: 0,
      last_seen: null, late: 0, foodLate: false, counts: [], candidate: null, absent: 0, visit: 0, gap: 0, used: false, wrote: 0, drinkAt: null, denied: 0 })
  }
  update(ts, seen, r) {
    const step = this.ts == null ? 0 : Math.min(Math.max(ts - this.ts, 0), 2)
    this.ts = ts
    if (this.phase === 'empty') return this.whileEmpty(ts, seen, r, step)
    const events = []
    if (seen.guests) { this.last_seen = ts; this.absent = 0; this.count(ts, seen.guests) }
    else if ((this.absent += step) >= r.empty_confirm) return [this.close()]
    let ended = 0                                  // length of a visit that just ended unexplained
    if (seen.staff) { this.visit += step; this.wrote += seen.writing ? step : 0; this.gap = 0 }
    else if ((this.gap += step) > 5) { ended = this.used ? 0 : this.visit; this.visit = this.wrote = 0; this.used = false }
    if (this.phase === 'waiting') {
      if (this.wrote >= 2.5 && !this.used) events.push(this.ordered(ts, 'writing'))
      else if (this.visit >= r.order_visit && !this.used && r.trust_visits) events.push(this.ordered(ts, 'visit'))
      else if (ended >= r.order_visit) events.push({ type: 'ask_order', table: this.id, at: ts })
    }
    if (seen.food && (this.phase === 'waiting' || this.phase === 'ordered') && seen.food > Math.max(this.order_at ?? this.seated_at, this.denied)) {
      if (this.phase === 'waiting') events.push(this.ordered(seen.food, 'food'))      // food proves an order we did not see
      events.push(this.served(seen.food, 'food'))
    } else if (this.phase === 'ordered' && ts - this.order_at >= r.serve_gap) {
      if (this.visit >= r.serve_visit && !this.used && r.trust_visits) events.push(this.served(ts, 'visit'))
      else if (ended >= r.serve_visit) events.push({ type: 'ask_food', table: this.id, at: ts })
    }
    if (seen.drink && seen.drink > Math.max(this.seated_at, (this.drinkAt ?? -60) + 60)) { this.drinkAt = seen.drink; events.push({ type: 'drinks', table: this.id, at: seen.drink, how: 'drink' }) }
    if (this.phase === 'waiting' && r.order_late) {
      const waited = ts - this.seated_at, level = Math.min(Math.floor(waited / r.order_late), 2)
      if (level > this.late) { this.late = level; events.push({ type: 'order_late', table: this.id, waited, level }) }
    }
    if (this.phase === 'ordered' && r.food_late && !this.foodLate && ts - this.order_at >= r.food_late) {
      this.foodLate = true
      events.push({ type: 'food_late', table: this.id, waited: ts - this.order_at, level: 1 })
    }
    return events
  }
  whileEmpty(ts, seen, r, step) {
    if (!seen.guests) { if ((this.absent += step) > 5) this.candidate = null; return [] }
    this.absent = 0
    this.candidate ??= ts
    this.last_seen = ts
    this.count(ts, seen.guests)
    if (ts - this.candidate < r.seat_confirm) return []
    Object.assign(this, { phase: 'waiting', seated_at: this.candidate, visit: 0, used: false, wrote: 0 })
    this.guests_max = Math.max(this.guests_max, this.guests)
    return [{ type: 'seated', table: this.id, at: this.seated_at }]
  }
  count(ts, n) {
    this.counts.push([ts, n])
    while (ts - this.counts[0][0] > 6) this.counts.shift()
    this.guests = medianLow(this.counts.map(c => c[1]))
    if (ts - this.counts[0][0] >= 4) this.guests_max = Math.max(this.guests_max, this.guests)
  }
  ordered(ts, source = 'manual') { Object.assign(this, { phase: 'ordered', order_at: ts, order_source: source, used: true }); return { type: 'ordered', table: this.id, at: ts, how: source } }
  served(ts, source = 'manual') { Object.assign(this, { phase: 'eating', served_at: ts, used: true }); return { type: 'served', table: this.id, at: ts, how: source } }
  undo() { Object.assign(this, { phase: 'waiting', order_at: null, served_at: null, order_source: null, used: true, foodLate: false, denied: this.ts || 0 }); return { type: 'reopened', table: this.id } }
  unserve() { Object.assign(this, { phase: 'ordered', served_at: null, used: true, denied: this.ts || 0 }); return { type: 'unserved', table: this.id } }
  close() { const e = { type: 'left', table: this.id, at: this.last_seen, guests_max: this.guests_max }; this.reset(); return e }
}

// ------------------------------------------------------------------ everything together
export const DEFAULTS = {
  model: 'auto', seat_confirm: 10, empty_confirm: 45, order_visit: 8, serve_visit: 3, serve_gap: 90, order_late: 300, food_late: 1500,
  staff_colors: [], staff_threshold: .8, staff_behaviour: true, trust_visits: false, photo_days: 14, blur_heads: false, floor_size: [12, 8],
  telegram_token: false, telegram_chat: '', webhook_url: false,
}
const minutes = s => { const n = Math.floor(s / 60); return n < 1 ? `${Math.floor(s)} ثانية` : n === 1 ? 'دقيقة' : n === 2 ? 'دقيقتين' : n <= 10 ? `${n} دقايق` : `${n} دقيقة` }

export class Engine {
  constructor(settings = {}) {
    this.settings = { ...DEFAULTS, ...settings }
    Object.assign(this, { cams: [], tables: [], zones: [], fsm: new Map(), sessions: [], alerts: [], open: new Map(), people: [], recent: [], moments: [], visits: new Map(), looking: false, ids: 1, now: 0, blind: new Set() })
  }
  id() { return this.ids++ }
  addCamera(cfg) {
    const cam = { id: this.id(), enabled: true, calibration: null, ...cfg, tracker: new Tracker(), ts: 0, fps: 0, ms: 0, observed: new Map(), dishes: new Map(), plates: [], loose: [], tracks: [], hits: [], frames: 0, status: 'connecting', error: '' }
    cam.matrix = homography(cam.calibration)
    this.cams.push(cam)
    return cam
  }
  addTable(name, seats = 4) {
    if (!name) { let i = 1; while (this.tables.some(t => t.name === String(i))) i++; name = String(i) }
    const t = { id: this.id(), name, seats }
    this.tables.push(t); this.fsm.set(t.id, new Table(t.id))
    return t.id
  }
  setZone(camera_id, table_id, polygon) { this.zones = this.zones.filter(z => z.camera_id !== camera_id || z.table_id !== table_id).concat({ camera_id, table_id, polygon }) }
  dropOrphans() {
    for (const t of this.tables.filter(t => !this.zones.some(z => z.table_id === t.id))) {
      if (this.fsm.get(t.id).phase !== 'empty') this.handle(this.fsm.get(t.id).close())
      this.fsm.delete(t.id)
      this.tables = this.tables.filter(x => x !== t)
    }
  }
  zonesOf(cam) { return this.zones.filter(z => z.camera_id === cam.id) }

  /** dets: [{kind:'person'|'ware'|'table', score, box (pixels), staff?, sig?}] */
  ingest(cam, ts, [w, h], dets) {
    const step = cam.ts ? Math.min(ts - cam.ts, 2) : 0
    if (cam.ts) cam.fps = .8 * cam.fps + .2 / Math.max(ts - cam.ts, 1e-3)
    cam.ts = ts; cam.status = 'live'
    const zones = this.zonesOf(cam).map(z => [z.table_id, z.polygon.map(([x, y]) => [x * w, y * h]), z.polygon])
    const tracks = cam.tracker.update(dets.filter(d => d.kind === 'person'), ts)
    for (const t of tracks) {
      const sig = dets.find(d => d.box === t.box)?.sig
      const hit = t.isStaff ?? (sig && this.settings.staff_colors.some(c => !c.guest && similarity(sig, c.hist) >= this.settings.staff_threshold))
      if (hit != null) { t.uniform = t.seen++ ? .8 * t.uniform + .2 * hit : +hit }
      t.table = this.bestZone(cam, t, zones, [w, h])
    }
    const seated = {}
    for (const [id] of zones) { const hs = tracks.filter(t => t.table === id && (t.guest[id] || 0) > 5).map(t => t.height); if (hs.length) seated[id] = medianLow(hs) }
    for (const t of tracks) {
      t.staff = this.isStaff(cam, t, seated, ts)
      if (t.table == null || t.speed() >= (t.staff ? .25 : .3)) { t.table = null; continue }   // strolling past is not a visit
      const book = t.staff ? t.stand : t.guest
      book[t.table] = (book[t.table] || 0) + step
    }
    for (const t of tracks) if (t.at !== t.table) { t.at = t.table; t.since = ts }
    if (!cam.past?.length || ts - cam.past.at(-1)[0] >= 2) cam.past = [...cam.past || [], [ts, cam.snap?.()]].slice(-4)      // to look back before a visit
    cam.observed = new Map(zones.map(([id]) => [id, { guests: 0, staff: false, writing: false, food: null, drink: null }]))
    for (const t of tracks) if (t.table != null) {
      const o = cam.observed.get(t.table)
      if (!t.staff) { if (!this.looking || t.looks >= 2 || ts - t.first > 8) o.guests++; continue }     // do not count a stranger yet
      o.staff = true
      const v = this.visits.get(t.table), fresh = !v || ts - v[1] >= 15
      this.visits.set(t.table, [fresh ? Math.max(t.since, ts - 10) : v[0], ts])
      if (fresh) for (const c of this.cams) if (this.zonesOf(c).some(z => z.table_id === t.table)) (c.before ||= new Map()).set(t.table, c.past?.[0]?.[1])
      const acts = t.acts.filter(a => ts - a[0] < 4.5)
      if (acts.length >= 2 && acts.reduce((n, a) => n + a[1], 0) / acts.length >= WRITING) o.writing = true
    }
    const ware = dets.filter(d => d.kind === 'ware' && d.score >= .3).map(d => d.box)
    for (const [id, poly] of zones) {
      if (!cam.dishes.has(id)) cam.dishes.set(id, new Dishes())
      const dishes = cam.dishes.get(id), o = cam.observed.get(id)
      dishes.update(ts, ware.filter(b => inside(mid(b), poly)), this.visits.get(id))
      o.food = dishes.arrived('food')?.first ?? null; o.drink = dishes.arrived('drink')?.first ?? null
    }
    cam.size = [w, h]
    cam.plates = [...cam.dishes.values()].flatMap(d => d.items).filter(d => d.kind && ts - d.last < 2).map(d => ({ kind: d.kind, box: [d.box[0] / w, d.box[1] / h, d.box[2] / w, d.box[3] / h] }))
    cam.loose = tracks.filter(t => t.table == null || t.staff).map(t => ({ staff: t.staff, at: cam.matrix && toFloor(cam.matrix, [(t.box[0] + t.box[2]) / 2 / w, t.box[3] / h]) }))
    cam.tracks = tracks.map(t => ({ box: [t.box[0] / w, t.box[1] / h, t.box[2] / w, t.box[3] / h], staff: t.staff, known: t.looks >= 2 || !this.looking, table: t.table, writing: t.staff && t.table != null && cam.observed.get(t.table).writing }))
    cam.frames++
    for (const d of dets) if (d.kind === 'table') {
      const box = d.box.map((v, i) => v / (i % 2 ? h : w)), old = cam.hits.find(x => iou(x.box, box) > .5)
      if (old) { old.n++; old.box = old.box.map((v, i) => .9 * v + .1 * box[i]) } else cam.hits.push({ box, n: 1 })
    }
  }
  bestZone(cam, t, zones, [w, h]) {
    const likely = t.roamer || t.uniform > .6 || t.looks >= 2 && t.odds > .3
    const good = zones.map(z => [overlap(t.box, likely ? scale(z[1], 1.25) : z[1]), z]).filter(([s]) => s >= (likely ? .2 : .35))
    if (!good.length) return null
    if (likely && cam.matrix) {
      const foot = toFloor(cam.matrix, [(t.box[0] + t.box[2]) / 2 / w, t.box[3] / h])
      const [d, z] = good.map(([, z]) => [dist(toFloor(cam.matrix, anchor(z[2])), foot), z]).sort((a, b) => a[0] - b[0])[0]
      return d <= 2.2 ? z[0] : null
    }
    return good.sort((a, b) => b[0] - a[0])[0][1][0]
  }
  /** The one person or dish worth a closer look now: { box, dish, apply }. */
  closerLook(cam) {
    const ts = cam.ts, tracks = cam.tracker.tracks.filter(t => t.ts === ts && (t.hits >= 3 || t.score > .6))
    for (const [id, dishes] of cam.dishes) {
      const d = dishes.unsure(ts)
      if (d?.kind && !cam.before?.get(id)) { compare(d, d.kind); continue }      // nothing to compare with: do not claim it was served
      if (d) { const [x, y] = mid(d.box), r = Math.max(d.box[2] - d.box[0], d.box[3] - d.box[1]) * .8 + 8; return { box: [x - r, y - r, x + r, y + r], of: d.box, dish: true, ...d.kind ? { compare: true, from: cam.before?.get(id), apply: e => compare(d, e ? dishKind(e) : '') } : { apply: e => vote(d, dishKind(e), ts) } } }
    }
    const urgency = t => {
      if (!t.looks || !t.looked) return 100
      let every = t.looks >= 4 && Math.abs(t.odds) > 1.2 ? 15 : .6
      if (t.staff && t.table != null) every = this.fsm.get(t.table)?.phase === 'waiting' ? .4 : 1.5
      return (ts - t.looked) / every
    }
    const area = b => (b[2] - b[0]) * (b[3] - b[1])
    const hidden = t => tracks.some(o => {      // somebody in front: we would describe the wrong person
      const w = Math.min(t.box[2], o.box[2]) - Math.max(t.box[0], o.box[0]), h = Math.min(t.box[3], o.box[3]) - Math.max(t.box[1], o.box[1])
      return o !== t && o.box[3] > t.box[3] && w > 0 && h > 0 && w * h > .5 * area(t.box)
    })
    const t = tracks.filter(t => urgency(t) >= 1 && !hidden(t) && Math.min(t.box[2] - t.box[0], t.box[3] - t.box[1]) >= 12).sort((a, b) => urgency(b) - urgency(a))[0]
    return t && { box: t.box, of: t.box, apply: e => {
      if (t.emb && dot(t.emb, e) < .78) Object.assign(t, { looks: 0, odds: 0, staff: false, guest: {}, stand: {}, acts: [] })     // slid onto somebody else
      t.emb = e
      const writing = writingMargin(e), odds = staffOdds(e) + taughtOdds(e, this.settings.staff_colors) + (writing >= WRITING)
      t.looks++; t.looked = ts
      t.odds += (clip(odds, -4, 4) - t.odds) / Math.min(t.looks, 4)
      t.acts = [...t.acts, [ts, writing]].slice(-4)
    } }
  }
  /** A recording began again: its guests are not the same visit any more. */
  startOver(cam) {
    cam.tracker = new Tracker(); cam.dishes = new Map(); cam.past = []; cam.before = new Map()
    for (const z of this.zonesOf(cam)) { this.visits.delete(z.table_id); const f = this.fsm.get(z.table_id); if (f.phase !== 'empty') this.handle(f.close()) }
  }
  isStaff(cam, t, seated, ts) {
    const id = t.table
    if (id != null && (t.stand[id] || 0) + (t.guest[id] || 0) > 180) return false
    const f = this.fsm.get(id), taught = this.settings.staff_colors.some(c => !c.guest)
    const upright = !!f && f.phase !== 'empty' && ts - f.seated_at > 5 && (t.guest[id] || 0) < 10 && seated[id] > 0 &&
      t.height >= 1.2 * seated[id] && t.height >= 1.9 * (t.box[2] - t.box[0])
    if (t.isStaff == null && this.looking) return t.looks >= 2 && t.odds + .7 * upright + (taught && t.seen >= 3 ? 1.5 * (2 * t.uniform - 1) : 0) > (t.staff ? 0 : .4)
    if (t.isStaff != null || taught) return t.seen >= 3 && t.uniform > .6
    if (!this.settings.staff_behaviour) return false
    if (t.roamer) return true
    if (upright && Object.values(t.stand).filter(v => v >= 3).length >= 3) t.roamer = true
    return upright
  }

  tick(now) {
    this.now = now
    const fresh = this.cams.filter(c => c.enabled && now - c.ts < 8), merged = new Map()
    for (const c of fresh) for (const [id, o] of c.observed) {      // same table, many cameras: best view, never the sum
      const m = merged.get(id) || { guests: 0, staff: false, writing: false, food: 0, drink: 0 }
      merged.set(id, { guests: Math.max(m.guests, o.guests), staff: m.staff || o.staff, writing: m.writing || o.writing, food: Math.max(m.food, o.food || 0), drink: Math.max(m.drink, o.drink || 0) })
    }
    this.blind = new Set(this.tables.map(t => t.id).filter(id => !merged.has(id)))
    for (const [id, o] of merged) for (const e of this.fsm.get(id)?.update(now, o, this.settings) || []) this.handle(e, now)
    const [people, guests, staff] = this.countPeople(fresh)
    this.recent.push([guests, staff]); if (this.recent.length > 11) this.recent.shift()
    this.people = people
  }
  spots(skip) {
    const all = new Map()
    for (const c of this.cams) if (c.matrix && c.id !== skip) for (const z of this.zonesOf(c)) all.set(z.table_id, [...(all.get(z.table_id) || []), toFloor(c.matrix, anchor(z.polygon))])
    return new Map([...all].map(([id, p]) => [id, mean(p)]))
  }
  countPeople(cams) {
    const spots = this.spots(), dots = []
    let guests = 0, staff = 0
    for (const area of new Set(cams.map(c => c.area))) {
      const here = cams.filter(c => c.area === area), known = new Set(here.flatMap(c => this.zonesOf(c).map(z => z.table_id)))
      const busy = [...this.fsm.values()].filter(t => known.has(t.id) && t.phase !== 'empty'), taken = busy.map(t => spots.get(t.id)).filter(Boolean)
      const groups = []
      for (const c of here) if (c.matrix) for (const p of c.loose) {
        if (!p.staff && taken.some(s => dist(s, p.at) < 1.6)) continue       // guest of a table another camera covers
        const g = groups.filter(g => !g.cams.has(c.id) && dist(g.at, p.at) < .9).sort((a, b) => dist(a.at, p.at) - dist(b.at, p.at))[0]
        if (g) { g.at = mean([g.at, p.at]); g.staff ||= p.staff; g.cams.add(c.id) } else groups.push({ at: p.at, staff: p.staff, cams: new Set([c.id]) })
      }
      const flat = here.filter(c => !c.matrix), seated = busy.reduce((a, t) => a + t.guests, 0)
      guests += Math.max(seated + groups.filter(g => !g.staff).length, ...flat.map(c => [...c.observed.values()].reduce((a, o) => a + o.guests, 0) + c.loose.filter(p => !p.staff).length))
      staff += Math.max(groups.filter(g => g.staff).length, ...flat.map(c => c.loose.filter(p => p.staff).length))
      dots.push(...groups.map(g => ({ x: g.at[0], y: g.at[1], staff: g.staff })))
    }
    return [dots, guests, staff]
  }

  handle(e, now = this.now) {
    const f = this.fsm.get(e.table), info = this.tables.find(t => t.id === e.table), s = this.open.get(e.table)
    const over = () => { this.moments = this.moments.filter(m => m.visit !== s || !m.type.startsWith('ask') || m.verdict != null) }     // answered by now
    const settle = type => this.alerts.forEach(a => { if (!a.ack_at && a.table_id === e.table && (!type || a.type === type)) a.ack_at = now })
    if (e.type === 'seated') {
      const row = { table_id: e.table, table_name: info.name, seated_at: f.seated_at, order_at: null, order_source: null, served_at: null, left_at: null, guests_max: f.guests_max, late: 0, corrected: 0 }
      this.sessions.push(row); this.open.set(e.table, row)
    } else if (e.type === 'ordered') { over(); Object.assign(s, { order_at: f.order_at, order_source: f.order_source }); settle('order_late') }
    else if (e.type === 'served') { over(); s.served_at = f.served_at; settle('food_late') }
    else if (e.type === 'unserved') s.served_at = null
    else if (e.type === 'reopened') Object.assign(s, { order_at: null, order_source: null, served_at: null })
    else if (e.type === 'left') { over(); Object.assign(s, { left_at: e.at, guests_max: e.guests_max }); this.open.delete(e.table); settle() }
    else if (e.type.endsWith('_late')) {
      s.late = 1; settle(e.type)
      const waited = minutes(e.waited)
      this.alerts.unshift({ id: this.id(), ts: now, type: e.type, table_id: e.table, level: e.level, ack_at: null,
        text: e.type === 'order_late' ? `ترابيزة ${info.name} مستنية حد ياخد طلبها من ${waited}` : `ترابيزة ${info.name} طلبت من ${waited} والأكل لسه ماوصلش` })
    }
    if (['seated', 'ordered', 'served', 'drinks', 'left', 'ask_order', 'ask_food'].includes(e.type)) {
      const m = { id: this.id(), ts: e.at || now, type: e.type, how: e.how || null, table_id: e.table, table_name: info?.name, verdict: null, visit: this.open.get(e.table) || s }
      m.src = this.settings.photo_days ? this.photo?.(e.table, e.type) : null
      m.photo = !!m.src
      this.moments = [m, ...this.moments].slice(0, 120)
    }
  }
  /** Someone confirms or rejects what we saw. A rejected reading is undone. */
  answer(id, right) {
    const m = this.moments.find(m => m.id === id)
    if (!m) return false
    m.verdict = +right
    const f = this.fsm.get(m.table_id)
    if (!f || this.open.get(m.table_id) !== m.visit) return true
    const p = f.phase, e = m.type === 'ask_order' && right && p === 'waiting' ? f.ordered(m.ts) : m.type === 'ask_food' && right && p === 'ordered' ? f.served(m.ts)
      : m.type === 'ordered' && !right && (p === 'ordered' || p === 'eating') ? f.undo() : m.type === 'served' && !right && p === 'eating' ? f.unserve() : null
    if (e) { if (!m.type.startsWith('ask')) m.visit.corrected = 1; this.handle({ ...e, how: 'answer' }) }
    return true
  }
  act(id, action) {
    const f = this.fsm.get(id), p = f?.phase
    const e = action === 'ordered' && p === 'waiting' ? f.ordered(this.now) : action === 'served' && p === 'ordered' ? f.served(this.now)
      : action === 'undo' && (p === 'ordered' || p === 'eating') ? f.undo() : action === 'clear' && p && p !== 'empty' ? f.close() : null
    if (!e) return false
    if (this.open.has(id)) this.open.get(id).corrected = 1
    this.handle(e)
    return true
  }

  matchTable(cam, polygon) {
    if (!cam.matrix) return null
    const here = toFloor(cam.matrix, anchor(polygon)), mine = new Set(this.zonesOf(cam).map(z => z.table_id))
    const near = [...this.spots(cam.id)].filter(([id]) => !mine.has(id)).map(([id, p]) => [dist(p, here), id]).sort((a, b) => a[0] - b[0])[0]
    return near && near[0] <= 1.2 ? near[1] : null
  }
  proposals(cam) {
    const taken = this.zonesOf(cam).map(z => z.polygon), out = [], c = v => Math.min(1, Math.max(0, v))
    for (const { box: [x1, y1, x2, y2], n } of [...cam.hits].sort((a, b) => b.n - a.n)) {
      if (n < Math.max(3, cam.frames * .2)) continue
      const w = (x2 - x1) * .2, h = (y2 - y1) * .3, up = Math.max(h, w)      // people sit behind a table seen from the side
      const polygon = [[x1 - w, y1 - up], [x2 + w, y1 - up], [x2 + w, y2 + h], [x1 - w, y2 + h]].map(p => p.map(c))
      if (taken.some(t => sharedArea(polygon, t) > .5)) continue
      taken.push(polygon); out.push({ polygon, table_id: this.matchTable(cam, polygon) })
    }
    return out
  }

  state() {
    const spots = this.spots(), tables = this.tables.map(t => {
      const f = this.fsm.get(t.id)
      return { ...t, phase: f.phase, guests: f.phase === 'empty' ? 0 : f.guests, seated_at: f.seated_at, order_at: f.order_at, served_at: f.served_at, order_source: f.order_source,
        late: f.phase === 'waiting' && f.late > 0 || f.phase === 'ordered' && f.foodLate, blind: this.blind.has(t.id), views: this.zones.filter(z => z.table_id === t.id).length, spot: spots.get(t.id) || null }
    })
    const busy = tables.filter(t => t.phase !== 'empty').length, r = this.recent.length ? this.recent : [[0, 0]]
    return {
      now: this.now, tables, people: this.people, delivery: {}, model: { error: this.modelError || '' },
      kpi: { tables: tables.length, busy, free: tables.length - busy, waiting: tables.filter(t => t.phase === 'waiting').length,
        guests: Math.max(medianLow(r.map(v => v[0])), tables.reduce((a, t) => a + t.guests, 0)), staff: medianLow(r.map(v => v[1])) },
      cameras: this.cams.filter(c => c.enabled).map(c => ({ id: c.id, name: c.name, area: c.area, status: c.status, error: c.error, fps: +c.fps.toFixed(1), ms: Math.round(c.ms), hints: c.hints || [], tracks: this.now - c.ts < 8 ? c.tracks : [], dishes: this.now - c.ts < 8 ? c.plates : [] })),
      moments: this.moments.slice(0, 30).map(({ visit, ...m }) => m),
      alerts: this.alerts.filter(a => !a.ack_at),
    }
  }
  report(start, end) {
    const rows = this.sessions.filter(s => s.seated_at >= start && s.seated_at < end), hours = Array(24).fill(0), by = new Map()
    const avg = v => v.length ? v.reduce((a, b) => a + b, 0) / v.length : null
    const wait = rs => avg(rs.filter(r => r.order_at && r.order_source !== 'food').map(r => r.order_at - r.seated_at)), stay = rs => avg(rs.filter(r => r.left_at).map(r => r.left_at - r.seated_at))
    for (const r of rows) { hours[new Date(r.seated_at * 1000).getHours()]++; by.set(r.table_name, [...(by.get(r.table_name) || []), r]) }
    const sum = (rs, k) => rs.reduce((a, r) => a + r[k], 0)
    const judged = this.moments.filter(m => m.ts >= start && m.ts < end && m.verdict != null && !m.type.startsWith('ask'))
    return { checked: judged.length, right: sum(judged, 'verdict'), sessions: rows.length, guests: sum(rows, 'guests_max'), late: sum(rows, 'late'), untouched: rows.length ? rows.filter(r => !r.corrected).length / rows.length : null, avg_wait: wait(rows), avg_stay: stay(rows), hours,
      tables: [...by].sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true })).map(([name, rs]) => ({ name, sessions: rs.length, avg_wait: wait(rs), avg_stay: stay(rs), late: sum(rs, 'late') })) }
  }
}
