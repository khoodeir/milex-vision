/** The 3D hall. Every table has a pendant lamp whose colour IS the table's state. */
import * as T from './vendor/three.min.js'
import { Lens, CAMERAS } from './browser/sim.js'

export const LIGHT = { empty: 0x3A4E78, waiting: 0xFFB637, ordered: 0x5C9BFF, eating: 0x3FD596, late: 0xFF4B3E }
const SHIRTS = [0xC94B4B, 0x4FA565, 0xE0B23C, 0xD9DCE3, 0xA05AA8, 0x4C8FB8]
const calm = matchMedia('(prefers-reduced-motion: reduce)').matches
const mats = new Map()
const mat = c => mats.get(c) || mats.set(c, new T.MeshLambertMaterial({ color: c })).get(c)
const G = {
  body: new T.CapsuleGeometry(.17, .38, 4, 12), head: new T.SphereGeometry(.125, 16, 12), hair: new T.SphereGeometry(.135, 16, 10, 0, Math.PI * 2, 0, 1.5),
  leg: new T.CapsuleGeometry(.065, .5, 3, 8), thigh: new T.CapsuleGeometry(.075, .28, 3, 8), arm: new T.CapsuleGeometry(.05, .34, 3, 8),
  tray: new T.CylinderGeometry(.19, .19, .02, 20), apron: new T.CylinderGeometry(.186, .2, .3, 14, 1, true, -1.1, 2.2),
  top: new T.CylinderGeometry(.58, .58, .05, 40), rim: new T.CylinderGeometry(.6, .56, .03, 40), post: new T.CylinderGeometry(.045, .06, .72, 12), foot: new T.CylinderGeometry(.3, .34, .03, 24),
  seat: new T.BoxGeometry(.4, .05, .4), back: new T.BoxGeometry(.4, .42, .04), stick: new T.CylinderGeometry(.018, .018, .44, 6),
  shade: new T.ConeGeometry(.3, .24, 32, 1, true), bulb: new T.SphereGeometry(.075, 16, 12), cord: new T.CylinderGeometry(.008, .008, 1.4, 4),
  plate: new T.CylinderGeometry(.13, .1, .02, 20), food: new T.SphereGeometry(.07, 12, 8, 0, Math.PI * 2, 0, 1.4), cup: new T.CylinderGeometry(.035, .028, .1, 10),
  beam: new T.CylinderGeometry(.24, 1.15, 2.1, 40, 1, true), pool: new T.CircleGeometry(1.7, 48),
}
const mesh = (g, m, x = 0, y = 0, z = 0) => { const o = new T.Mesh(g, m); o.position.set(x, y, z); return o }
function canvasTexture(w, h, draw) {
  const c = document.createElement('canvas'); c.width = w; c.height = h
  draw(c.getContext('2d'), w, h)
  const t = new T.CanvasTexture(c); t.colorSpace = T.SRGBColorSpace
  return t
}
const glow = canvasTexture(128, 128, (g, w) => { const r = g.createRadialGradient(64, 64, 0, 64, 64, 64); r.addColorStop(0, '#fff'); r.addColorStop(.35, '#777'); r.addColorStop(1, '#000'); g.fillStyle = r; g.fillRect(0, 0, w, w) })
const fade = canvasTexture(4, 128, (g, w, h) => { const l = g.createLinearGradient(0, 0, 0, h); l.addColorStop(0, '#bbb'); l.addColorStop(1, '#000'); g.fillStyle = l; g.fillRect(0, 0, w, h) })
const planks = canvasTexture(512, 512, (g, w) => {
  let s = 7; const rnd = () => (s = s * 16807 % 2147483647) / 2147483647
  for (let y = 0; y < 8; y++) for (let x = -1; x < 3; x++) {
    const l = 30 + rnd() * 9; g.fillStyle = `hsl(${22 + rnd() * 6} 34% ${l}%)`
    const px = x * 256 + (y % 2) * 128; g.fillRect(px, y * 64, 254, 62)
    g.strokeStyle = 'rgba(0,0,0,.09)'; for (let i = 0; i < 5; i++) { const gy = y * 64 + rnd() * 62; g.beginPath(); g.moveTo(px, gy); g.lineTo(px + 254, gy + rnd() * 6 - 3); g.stroke() }
  }
})
planks.wrapS = planks.wrapT = T.RepeatWrapping

class Person {
  constructor({ staff, shirt = SHIRTS[0] }) {
    this.staff = staff
    const skin = mat(0xD9A47E), cloth = mat(staff ? 0x2C66D0 : shirt), dark = mat(staff ? 0x111A2E : 0x2C3448), o = this.o = new T.Group()
    this.torso = new T.Group(); o.add(this.torso)
    this.torso.add(mesh(G.body, cloth, 0, 0, 0), mesh(G.head, skin, 0, .5, 0), mesh(G.hair, mat(staff ? 0x1A1412 : [0x2A1C14, 0x4A3020, 0x15110F][shirt % 3]), 0, .515, -.012))
    this.arms = [-1, 1].map(s => { const a = mesh(G.arm, cloth, s * .215, .02, .04); this.torso.add(a); return a })
    if (staff) {
      this.torso.add(mesh(G.apron, new T.MeshLambertMaterial({ color: 0xB5D92A, side: T.DoubleSide }), 0, -.16, .012), mesh(G.tray, mat(0xDCE3EE), .26, .2, .24))
      this.arms[1].rotation.x = -1.2; this.arms[1].position.set(.22, .1, .14)
    }
    this.legs = [-1, 1].map(s => { const l = mesh(G.leg, dark, s * .085, .33, 0); o.add(l); return l })
    this.thighs = [-1, 1].map(s => { const l = mesh(G.thigh, dark, s * .09, .5, .16); l.rotation.x = Math.PI / 2; o.add(l); return l })
    o.traverse(m => { m.castShadow = true })
    o.scale.setScalar(.01); this.grow = 0; this.phase = Math.random() * 6
  }
  aim(p, snap) { this.to = p; if (snap || !this.placed) { this.o.position.set(p.x, 0, p.y); this.placed = true; if (p.face) this.o.rotation.y = Math.atan2(p.face[0] - p.x, p.face[1] - p.y) } }
  step(dt, now) {
    this.grow += ((this.gone ? 0 : 1) - this.grow) * Math.min(1, dt * 7)
    this.o.scale.setScalar(Math.max(this.grow, .001))
    const p = this.o.position, dx = this.to.x - p.x, dz = this.to.y - p.z, k = Math.min(1, dt * 5), moving = Math.hypot(dx, dz) > .05 && !this.to.seated
    p.x += dx * k; p.z += dz * k
    const want = moving ? Math.atan2(dx, dz) : this.to.face ? Math.atan2(this.to.face[0] - p.x, this.to.face[1] - p.z) : this.o.rotation.y
    let turn = want - this.o.rotation.y; turn = Math.atan2(Math.sin(turn), Math.cos(turn)); this.o.rotation.y += turn * Math.min(1, dt * 8)
    const sit = !!this.to.seated, swing = moving ? Math.sin(now * 9 + this.phase) * .55 : 0
    this.torso.position.y = sit ? .84 + Math.sin(now * 1.4 + this.phase) * .006 : 1.02 + Math.abs(swing) * .03
    this.torso.rotation.x = sit ? .08 : 0
    this.legs.forEach((l, i) => { l.rotation.x = sit ? 0 : swing * (i ? -1 : 1); l.position.set(l.position.x, sit ? .24 : .33, sit ? .34 : 0); l.scale.y = sit ? .75 : 1 })
    this.thighs.forEach(l => { l.visible = sit })
    if (!this.staff) this.arms.forEach((a, i) => { a.rotation.x = sit ? -.95 : swing * (i ? .8 : -.8); a.position.z = sit ? .16 : .02 })
  }
}

function seats(n) {
  if (n <= 4) return [[-.85, 0], [.85, 0], [0, -.85], [0, .85]].slice(0, Math.max(2, n))
  return Array.from({ length: Math.min(n, 10) }, (_, i) => { const a = i / Math.min(n, 10) * Math.PI * 2; return [Math.cos(a) * .92, Math.sin(a) * .92] })
}
class TableSet {
  constructor(x, y, count) {
    const o = this.o = new T.Group(); o.position.set(x, 0, y)
    this.at = [x, y]; this.seats = seats(count); this.color = new T.Color(LIGHT.empty); this.target = new T.Color(LIGHT.empty); this.power = 0
    const wood = mat(0x8C5B38), iron = mat(0x222A3C)
    o.add(mesh(G.top, wood, 0, .75, 0), mesh(G.rim, mat(0x6B4328), 0, .72, 0), mesh(G.post, iron, 0, .36, 0), mesh(G.foot, iron, 0, .015, 0))
    for (const [sx, sy] of this.seats) {
      const c = new T.Group(); c.position.set(sx, 0, sy); c.rotation.y = Math.atan2(-sx, -sy)
      c.add(mesh(G.seat, mat(0x27457F), 0, .46, 0), mesh(G.back, mat(0x27457F), 0, .76, -.2))
      for (const [a, b] of [[-.17, -.17], [.17, -.17], [-.17, .17], [.17, .17]]) c.add(mesh(G.stick, iron, a, .22, b))
      o.add(c)
    }
    this.food = new T.Group()
    for (const [sx, sy] of this.seats.slice(0, 4)) this.food.add(mesh(G.plate, mat(0xF2F4F8), sx * .42, .79, sy * .42), mesh(G.food, mat(0xD07A3A), sx * .42, .8, sy * .42), mesh(G.cup, mat(0xBFD8F5), sx * .3 + sy * .2, .83, sy * .3 + sx * .2))
    this.food.visible = false; o.add(this.food)
    o.traverse(m => { m.castShadow = m.receiveShadow = true })
    const add = c => new T.MeshBasicMaterial({ color: c, transparent: true, blending: T.AdditiveBlending, depthWrite: false })
    this.shade = mesh(G.shade, new T.MeshLambertMaterial({ color: 0x1B2A4A, side: T.DoubleSide, emissive: 0x000000 }), 0, 2.24, 0)
    this.bulb = mesh(G.bulb, new T.MeshBasicMaterial(), 0, 2.13, 0)
    this.beam = mesh(G.beam, Object.assign(add(0), { map: fade, side: T.DoubleSide }), 0, 1.08, 0)
    this.pool = mesh(G.pool, Object.assign(add(0), { map: glow }), 0, .012, 0); this.pool.rotation.x = -Math.PI / 2
    this.lamp = new T.PointLight(0xffffff, 0, 3.6, 1.6); this.lamp.position.set(0, 1.95, 0)
    o.add(this.shade, this.bulb, this.beam, this.pool, this.lamp, mesh(G.cord, iron, 0, 3.05, 0))
  }
  set(t) { this.target.setHex(LIGHT[t.late ? 'late' : t.phase]); this.on = t.phase !== 'empty'; this.late = t.late; this.food.visible = t.phase === 'eating' }
  step(dt, now) {
    const k = Math.min(1, dt * 4), pulse = this.late && !calm ? .72 + .28 * Math.sin(now * 5) : 1
    this.color.lerp(this.target, k); this.power += ((this.on ? 1 : .1) - this.power) * k
    const p = this.power * pulse
    this.bulb.material.color.copy(this.color).multiplyScalar(.35 + p * 1.3)
    this.shade.material.emissive.copy(this.color).multiplyScalar(p * .28)
    this.beam.material.color.copy(this.color).multiplyScalar(p * .2)
    this.pool.material.color.copy(this.color).multiplyScalar(p * .5)
    this.lamp.color.copy(this.color); this.lamp.intensity = p * 7
  }
}

export class World {
  constructor([w, h]) {
    this.size = [w, h]; this.tables = new Map(); this.people = new Map()
    const s = this.scene = new T.Scene(); s.background = new T.Color(0x0A1530); s.fog = new T.Fog(0x0A1530, 18, 42)
    s.add(new T.HemisphereLight(0x9DB8F0, 0x2A2233, 1.15))
    const sun = this.sun = new T.DirectionalLight(0xFFE3C0, 1.5); sun.position.set(w * .15, 9, h * 1.1); sun.target.position.set(w / 2, 0, h / 2); sun.castShadow = true
    Object.assign(sun.shadow.camera, { left: -w * .8, right: w * .8, top: h, bottom: -h, near: 1, far: 30 }); sun.shadow.mapSize.set(1024, 1024); sun.shadow.bias = -.002; sun.shadow.radius = 3
    s.add(sun, sun.target)
    const wood = planks.clone(); wood.repeat.set(w / 4, h / 4); wood.needsUpdate = true
    const floor = mesh(new T.BoxGeometry(w, .2, h), [0, 0, 0, 0, 0, 0].map((_, i) => i === 2 ? new T.MeshLambertMaterial({ map: wood }) : mat(0x15264B)), w / 2, -.1, h / 2); floor.receiveShadow = true
    const wall = mat(0x34549A), trim = mat(0x1D3570)
    const back = mesh(new T.BoxGeometry(w + .3, 3.5, .15), wall, w / 2, 1.75, -.075); back.receiveShadow = true
    s.add(floor, back, mesh(new T.BoxGeometry(w + .3, .9, .04), trim, w / 2, .45, .02))
    for (const x of [-.075, w + .075]) { const side = mesh(new T.BoxGeometry(.15, 1, h), wall, x, .5, h / 2); side.receiveShadow = true; s.add(side) }
    // Night windows, shelf and sign on the back wall
    for (const x of [w * .14, w * .86]) {
      const win = mesh(new T.PlaneGeometry(1.7, 1.2), new T.MeshBasicMaterial({ map: canvasTexture(170, 120, (g, a, b) => {
        g.fillStyle = '#0c1d44'; g.fillRect(0, 0, a, b); for (let i = 0; i < 40; i++) { g.fillStyle = ['#ffd98a', '#8fb4ff', '#24407c'][i % 3]; g.globalAlpha = .75; g.fillRect(i * 53 % a, 40 + i * 37 % 80, 5, 7) }
        g.globalAlpha = 1; g.fillStyle = '#d9e2f2'; g.fillRect(a / 2 - 2, 0, 4, b); g.fillRect(0, b / 2 - 2, a, 4); g.strokeStyle = '#d9e2f2'; g.lineWidth = 8; g.strokeRect(0, 0, a, b) }) }), x, 2.1, .02)
      s.add(win)
    }
    const img = new Image(); img.onload = () => {
      const tex = canvasTexture(848, 216, (g, a, b) => g.drawImage(img, 0, 0, a, b))
      s.add(mesh(new T.PlaneGeometry(2.4, .61), new T.MeshBasicMaterial({ map: tex, transparent: true }), w / 2, 3.02, .03))
    }
    img.src = new URL('./logo-dark.svg', import.meta.url).href
    for (const [x, y] of [[.45, h - .5], [w - .45, h - .5], [.45, .5], [w - .45, .5]]) {
      s.add(mesh(new T.CylinderGeometry(.2, .15, .36, 16), mat(0xD9DEE8), x, .18, y))
      for (let i = 0; i < 6; i++) { const l = mesh(new T.ConeGeometry(.1, .75, 5), mat(0x3F8A55), x + Math.cos(i) * .08, .68, y + Math.sin(i) * .08); l.rotation.set(Math.sin(i) * .45, 0, -Math.cos(i) * .45); l.castShadow = true; s.add(l) }
    }
  }
  setTables(list) {
    for (const [id, t] of this.tables) if (!list.some(x => x.id === id && x.x === t.at[0] && x.y === t.at[1] && x.count === t.count)) { this.scene.remove(t.o); this.tables.delete(id) }
    for (const t of list) {
      if (!this.tables.has(t.id)) { const s = new TableSet(t.x, t.y, t.count); s.count = t.count; this.tables.set(t.id, s); this.scene.add(s.o) }
      this.tables.get(t.id).set(t)
    }
  }
  setPeople(list, snap) {
    const seen = new Set(list.map(p => p.key))
    for (const [k, p] of this.people) p.gone = !seen.has(k)
    for (const p of list) {
      if (!this.people.has(p.key)) { const x = new Person(p); this.people.set(p.key, x); this.scene.add(x.o); if (snap) x.grow = 1 }
      this.people.get(p.key).aim(p, snap)
    }
  }
  step(dt, now) {
    for (const t of this.tables.values()) t.step(dt, now)
    for (const [k, p] of this.people) { p.step(dt, now); if (p.gone && p.grow < .03) { this.scene.remove(p.o); this.people.delete(k) } }
  }
}
export function makeRenderer(canvas, opts = {}) {
  const r = new T.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance', ...opts })
  r.shadowMap.enabled = true; r.shadowMap.type = T.PCFShadowMap; r.toneMapping = T.ACESFilmicToneMapping; r.toneMappingExposure = 1.25
  return r
}

/** Positions for tables whose cameras are not calibrated: a tidy grid. */
function layout(tables, [w, h]) {
  const loose = tables.filter(t => !t.spot), cols = Math.max(1, Math.ceil(Math.sqrt(loose.length * w / h))), rows = Math.ceil(loose.length / cols)
  return tables.map(t => {
    const i = loose.indexOf(t), [x, y] = t.spot || [w * (i % cols + .5) / cols, h * (Math.floor(i / cols) + .5) / rows]
    return { ...t, x: +x.toFixed(1), y: +y.toFixed(1), count: t.seats }
  })
}

export class Hall {
  constructor(box, onPick) {
    this.box = box; this.onPick = onPick
    box.innerHTML = '<canvas></canvas><div class="tags"></div>'
    this.canvas = box.firstChild; this.tagBox = box.lastChild; this.tags = new Map(); this.loose = []
    this.renderer = makeRenderer(this.canvas); this.camera = new T.PerspectiveCamera(38, 1, .1, 80)
    this.turn = 0; this.tilt = .74; this.intro = calm ? 1 : 0; this.ratio = Math.min(devicePixelRatio, 1.5); this.slow = 0; this.frames = 0; this.v = new T.Vector3()
    this.watch = new ResizeObserver(() => this.resize()); this.watch.observe(box)
    this.eye = new IntersectionObserver(([e]) => { this.visible = e.isIntersecting }); this.eye.observe(box); this.visible = true
    let from = null
    box.onpointerdown = e => { if (!e.target.closest('button')) { from = [e.clientX, e.clientY, this.turn, this.tilt]; box.setPointerCapture(e.pointerId) } }
    box.onpointermove = e => { if (from) { this.turn = Math.max(-1.1, Math.min(1.1, from[2] - (e.clientX - from[0]) * .005)); this.tilt = Math.max(.35, Math.min(1.3, from[3] + (e.clientY - from[1]) * .004)) } }
    box.onpointerup = box.onpointercancel = () => { from = null }
    this.last = performance.now()
    this.loop = this.loop.bind(this); this.raf = requestAnimationFrame(this.loop)
  }
  resize() {
    const { clientWidth: w, clientHeight: h } = this.box
    if (!w || !h) return
    this.renderer.setPixelRatio(this.ratio); this.renderer.setSize(w, h, false); this.camera.aspect = w / h; this.camera.updateProjectionMatrix()
  }
  update(state, size) {
    if (!this.world || this.world.size[0] !== size[0] || this.world.size[1] !== size[1]) this.world = new World(size)
    const tables = layout(state.tables, size), people = []
    this.world.setTables(tables)
    for (const t of tables) this.world.tables.get(t.id).seats.slice(0, t.guests).forEach(([dx, dy], i) => people.push({ key: `t${t.id}-${i}`, x: t.x + dx, y: t.y + dy, seated: true, face: [t.x, t.y], shirt: SHIRTS[(t.id * 7 + i) % 6] }))
    // Moving people carry no identity, so follow the nearest one from the last reading.
    const before = this.loose; this.loose = []
    for (const p of state.people) {
      const near = before.filter(b => !b.used && b.staff === p.staff).map(b => [Math.hypot(b.x - p.x, b.y - p.y), b]).sort((a, b) => a[0] - b[0])[0]
      if (near && near[0] < 2.5) near[1].used = true
      const key = near && near[0] < 2.5 ? near[1].key : `p${this.n = (this.n || 0) + 1}`
      this.loose.push({ ...p, key, shirt: SHIRTS[+key.slice(1) % 6] })
    }
    this.world.setPeople(people.concat(this.loose))
    this.info = tables
    for (const [id, el] of this.tags) if (!tables.some(t => t.id === id)) { el.remove(); this.tags.delete(id) }
    for (const t of tables) if (!this.tags.has(t.id)) { const b = document.createElement('button'); b.className = 'tag'; b.onclick = () => this.onPick(t.id); this.tagBox.append(b); this.tags.set(t.id, b) }
  }
  loop(ms) {
    this.raf = requestAnimationFrame(this.loop)
    const dt = Math.min((ms - this.last) / 1000, .1); this.last = ms
    if (!this.visible || !this.world || !this.camera.aspect) return
    this.adapt(dt)
    const [w, h] = this.world.size, a = this.camera.aspect
    this.intro = Math.min(1, this.intro + dt / 1.8); const e = 1 - (1 - this.intro) ** 3
    const far = Math.max(w / 12, h / 8) * (a > 1.9 ? 13.2 : a > 1.1 ? 25 / a : 21 / a ** .8) * (1.35 - .35 * e), tilt = this.tilt + (a > 1.1 ? 0 : .12) + (1 - e) * .5
    this.camera.position.set(w / 2 + Math.sin(this.turn) * Math.cos(tilt) * far, Math.sin(tilt) * far, h / 2 + Math.cos(this.turn) * Math.cos(tilt) * far)
    this.camera.lookAt(w / 2, a > 1.1 ? .75 : .5, h / 2 + .1)
    this.world.step(dt, ms / 1000)
    this.renderer.render(this.world.scene, this.camera)
    for (const t of this.info) {
      this.v.set(t.x, 2.5, t.y).project(this.camera)
      this.tags.get(t.id).style.transform = `translate(${((this.v.x + 1) / 2 * this.box.clientWidth).toFixed(1)}px,${((1 - this.v.y) / 2 * this.box.clientHeight).toFixed(1)}px) translate(-50%,-100%)`
    }
  }
  /** Drop resolution, then shadows, before ever dropping frames. */
  adapt(dt) {
    this.frames++
    this.slow = .95 * this.slow + .05 * dt
    if (this.frames < 50 || this.slow < .024) return
    this.frames = 0
    if (this.ratio > .8) { this.ratio = Math.max(.75, this.ratio - .25); this.resize() } else this.world.sun.castShadow = false
  }
  stop() { cancelAnimationFrame(this.raf); this.watch.disconnect(); this.eye.disconnect(); this.renderer.dispose(); this.renderer.forceContextLoss() }
}

/** What the simulated security cameras film: one renderer shared by both lenses. */
export class Footage {
  constructor(script) {
    this.script = script; this.world = new World([12, 8]); this.world.scene.fog = null; this.renderer = makeRenderer(document.createElement('canvas'), { preserveDrawingBuffer: true })
    this.renderer.setSize(960, 540, false); this.world.scene.background = new T.Color(0x0E1B3A)
    this.world.setTables(script.TABLES.map(([x, y], i) => ({ id: i, x, y, count: 4, phase: 'empty' })))
    for (const t of this.world.tables.values()) for (const o of [t.shade, t.beam, t.pool, t.bulb]) o.visible = false
    this.lens = {}
    for (const [k, { pos, look }] of Object.entries(CAMERAS)) { const c = this.lens[k] = new T.PerspectiveCamera(2 * Math.atan(270 / 560) * 180 / Math.PI, 16 / 9, .1, 60); c.position.set(pos[0], pos[2], pos[1]); c.lookAt(look[0], look[2], look[1]) }
    this.world.sun.intensity = 2.4
  }
  draw(t, targets) {
    const dt = Math.min(.1, Math.max(0, t - (this.t ?? t))); this.t = t
    this.world.setPeople(this.script.people(t), true)
    this.script.TABLES.forEach((_, i) => { this.world.tables.get(i).food.visible = this.script.hasFood(i, t) })
    this.world.step(dt, t)
    for (const [key, canvas] of targets) { this.renderer.render(this.world.scene, this.lens[key]); canvas.getContext('2d').drawImage(this.renderer.domElement, 0, 0) }
  }
}
export { Lens }
