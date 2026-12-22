import { Engine, hull } from '../../web/browser/engine.js'
import { CAMERAS, detect, Lens, TABLES } from './sim.js'

/** Six tables, two overlapping cameras. `start` is the clock value of simulation second 0. */
export function buildDemo(start, rnd) {
  const engine = new Engine({ seat_confirm: 5, empty_confirm: 8, order_visit: 5, trust_visits: true, serve_gap: 20, order_late: 40, food_late: 0 })
  const ids = TABLES.map(() => engine.addTable())
  const cams = Object.entries(CAMERAS).map(([key, c], i) => {
    const lens = new Lens(c), n = p => [p[0] / 960, p[1] / 540], floor = [[3, 2], [9, 2], [9, 6], [3, 6]]
    const cam = engine.addCamera({ name: ['كاميرا المدخل', 'كاميرا الصالة'][i], area: 'الصالة', kind: 'demo', url: key, calibration: { image: floor.map(p => n(lens.project(...p))), floor } })
    for (const t of c.tables) {
      const [x, y] = TABLES[t], pts = []
      for (const dx of [-1.25, 1.25]) for (const dy of [-1.25, 1.25]) for (const z of [0, .7]) pts.push(n(lens.project(x + dx, y + dy, z)))
      engine.setZone(cam.id, ids[t], hull(pts).map(p => p.map(v => Math.min(1, Math.max(0, v)))))
    }
    return [cam, lens]
  })
  return { engine, step(now) { for (const [cam, lens] of cams) engine.ingest(cam, now, [960, 540], detect(lens, now - start, rnd)); engine.tick(now) } }
}
