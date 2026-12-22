/** The simulated restaurant (same script as tests/simulator.py). */
export const TABLES = [[2.2, 2.2], [6, 2], [9.8, 2.2], [2.2, 5.8], [6, 6], [9.8, 5.8]]
export const STARTS = [2, 18, 36, 52, 68, 112]
export const GUESTS = [2, 3, 4, 2, 4, 2]
export const ORDER = [28, 28, 28, 28, 92, 28]      // table 5 is neglected on purpose
const CYCLE = 210, STAY = 170, SERVE = 45, DOOR = [6, 7.7]
export const SEATS = [[-.85, 0], [.85, 0], [0, -.85], [0, .85]]
export const SHIRTS = [0xC94B4B, 0x4FA565, 0xE0B23C, 0xD9DCE3, 0xA05AA8]
export const CAMERAS = {
  a: { pos: [.2, 9.6, 4.4], look: [4.6, 3.6, .4], tables: [0, 1, 3, 4] },
  b: { pos: [11.8, 9.6, 4.4], look: [7.4, 3.6, .4], tables: [1, 2, 4, 5] },
}
const lerp = (a, b, k) => { k = Math.min(Math.max(k, 0), 1); return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k] }
const local = (i, t) => t >= STARTS[i] ? (t - STARTS[i]) % CYCLE : -1

export function people(t) {
  const out = []
  TABLES.forEach(([tx, ty], i) => {
    const l = local(i, t)
    if (l < 0 || l > STAY + 6) return
    for (let g = 0; g < GUESTS[i]; g++) {
      const seat = [tx + SEATS[g][0], ty + SEATS[g][1]], seated = l >= 6 && l <= STAY
      const [x, y] = l < 6 ? lerp(DOOR, seat, l / 6) : l > STAY ? lerp(seat, DOOR, (l - STAY) / 6) : seat
      out.push({ key: `g${i}-${g}`, x, y, seated, staff: false, shirt: SHIRTS[(i + g) % 5], face: seated ? [tx, ty] : null })
    }
  })
  for (const w of [0, 1]) {
    const home = [4.1 + 3.8 * w, .4], stops = [[-100, -99, home]]
    for (let i = w; i < 6; i += 2) for (const [s, len] of [[STARTS[i] + ORDER[i], 9], [STARTS[i] + ORDER[i] + SERVE, 6]])
      for (let n = Math.max(0, Math.floor(t / CYCLE) - 1); n <= Math.floor(t / CYCLE) + 1; n++) stops.push([s + n * CYCLE, s + n * CYCLE + len, [TABLES[i][0] + .8, TABLES[i][1] + .8], i])
    stops.sort((a, b) => a[0] - b[0])
    let at = home, face = null
    for (let k = 0; k + 1 < stops.length; k++) {
      const [, e0, p0] = stops[k], [s1, e1, p1, i] = stops[k + 1]
      if (t >= s1 && t <= e1) { at = p1; face = TABLES[i] }
      else if (t > e0 && t < s1) at = s1 - e0 > 12 ? t < s1 - 4 ? lerp(p0, home, (t - e0) / 4) : lerp(home, p1, (t - s1 + 4) / 4) : lerp(p0, p1, (t - e0) / (s1 - e0))
    }
    if (!face && at === home) face = [home[0], 6]
    out.push({ key: `w${w}`, x: at[0], y: at[1], seated: false, staff: true, face })
  }
  return out
}
export const hasFood = (i, t) => { const l = local(i, t); return l > ORDER[i] + SERVE + 5 && l < STAY }

/** Pinhole camera matching a 960x540 lens. World: x right, y towards the door, z up. */
export class Lens {
  constructor({ pos, look }) {
    const sub = (a, b) => a.map((v, i) => v - b[i]), len = v => Math.hypot(...v), cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
    this.pos = pos
    this.f = sub(look, pos); const n = len(this.f); this.f = this.f.map(v => v / n)
    const r = cross([0, 0, 1], this.f), m = len(r); this.r = r.map(v => v / m)
    this.d = cross(this.r, this.f)
  }
  project(x, y, z = 0) {
    const v = [x - this.pos[0], y - this.pos[1], z - this.pos[2]], dot = a => a[0] * v[0] + a[1] * v[1] + a[2] * v[2], depth = dot(this.f)
    return [480 + 560 * dot(this.r) / depth, 270 + 560 * dot(this.d) / depth]
  }
}
export function detect(lens, t, rnd = Math.random) {
  const dets = [], jitter = () => (rnd() + rnd() - 1) * 2.4
  for (const p of people(t)) {
    const foot = lens.project(p.x, p.y), head = lens.project(p.x, p.y, p.seated ? 1.48 : 1.72), h = foot[1] - head[1]
    const w = h * (p.seated ? .52 : .36), cx = (foot[0] + head[0]) / 2
    if (cx < 0 || cx > 960 || head[1] < 0 || foot[1] > 600 || rnd() < .03) continue      // detectors do miss people
    dets.push({ kind: 'person', score: .9, staff: p.staff, box: [cx - w / 2 + jitter(), head[1] + jitter(), cx + w / 2 + jitter(), foot[1] + jitter()] })
  }
  TABLES.forEach(([x, y], i) => {
    if (hasFood(i, t)) for (const [dx, dy] of [[-.3, 0], [.3, 0], [0, .3]]) { const c = lens.project(x + dx, y + dy, .78); dets.push({ kind: 'ware', score: .7, box: [c[0] - 11, c[1] - 6, c[0] + 11, c[1] + 6] }) }
  })
  return dets
}
