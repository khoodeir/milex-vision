import assert from 'node:assert/strict'
import test from 'node:test'
import { compare, Dishes, Engine, homography, signature, similarity, Table, Tracker, vote, DEFAULTS } from '../../web/browser/engine.js'
import { buildDemo } from './demo.js'
import * as sim from './sim.js'

const random = seed => () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 }

for (const seed of [1, 2, 3, 4, 5]) test(`restaurant story, seed ${seed}`, () => {
  const { engine, step } = buildDemo(0, random(seed))
  for (let t = 0; t < 205; t += .4) {
    step(t)
    engine.tables.forEach((x, i) => assert.ok(engine.fsm.get(x.id).guests <= sim.GUESTS[i], 'guests counted twice'))
    if (Math.abs(t - 104) < .1) { const k = engine.state().kpi; assert.deepEqual([k.tables, k.busy, k.free, k.guests, k.staff], [6, 5, 1, 15, 2]) }
  }
  assert.equal(engine.sessions.length, 6)
  engine.sessions.forEach((s, n) => {
    const i = +s.table_name - 1
    assert.ok(Math.abs(s.seated_at - sim.STARTS[i] - 5) < 5, `seat time of ${s.table_name}`)
    assert.ok(Math.abs(s.order_at - s.seated_at - sim.ORDER[i]) < 9, `order time of ${s.table_name}: ${s.order_at - s.seated_at}`)
    assert.equal(s.guests_max, sim.GUESTS[i])
    assert.equal(s.late, +(i === 4))
  })
})

const rules = { ...DEFAULTS, trust_visits: true, serve_gap: 60, food_late: 600 }
function drive(table, from, seconds, seen) { const ev = []; for (let t = from; t < from + seconds; t += .5) ev.push(...table.update(t, { guests: 0, staff: false, writing: false, food: null, drink: null, ...seen }, rules)); return ev.map(e => e.type) }
test('table life cycle', () => {
  const t = new Table(1)
  drive(t, 0, 6, { guests: 1 }); drive(t, 6, 20, {}); assert.equal(t.phase, 'empty', 'passer-by')
  assert.deepEqual(drive(t, 30, 60, { guests: 2 }), ['seated'])
  drive(t, 90, 3, { guests: 2, staff: true }); assert.equal(t.phase, 'waiting', 'walking past')
  drive(t, 93, 20, { guests: 2 }); assert.deepEqual(drive(t, 113, 10, { guests: 2, staff: true }), ['ordered'])
  drive(t, 123, 100, { guests: 2 }); assert.deepEqual(drive(t, 223, 5, { guests: 2, staff: true }), ['served'])
  assert.deepEqual(drive(t, 228, 60, {}), ['left'])
})
test('late order alerts exactly twice', () => { const t = new Table(1); assert.equal(drive(t, 0, 1200, { guests: 2 }).filter(e => e === 'order_late').length, 2) })
test('tracker keeps ids at 2 frames per second', () => {
  const tr = new Tracker(), ids = new Set()
  for (let i = 0; i < 12; i++) for (const t of tr.update([[i * 30, 0, i * 30 + 40, 100], [600, 300, 660, 400]].map(box => ({ box, score: .9 })), i * .5)) ids.add(t.id)
  assert.equal(ids.size, 2)
})
test('a doubtful detection (flowers, coats) is never counted', () => {
  const tr = new Tracker()
  for (let i = 0; i < 10; i++) assert.equal(tr.update([{ box: [10, 10, 60, 160], score: .45 }], i * .5).length, 0)
})
test('homography and uniform', () => {
  const h = homography({ image: [[0, 0], [1, 0], [1, 1], [0, 1]], floor: [[0, 0], [10, 0], [10, 5], [0, 5]] })
  assert.ok(Math.abs(h[0] - 10) < 1e-6 && Math.abs(h[4] - 5) < 1e-6)
  assert.equal(homography({ image: [[0, 0], [.1, .1], [.2, .2], [.3, .3]], floor: [[0, 0], [1, 1], [2, 2], [3, 3]] }), null)
  const c = (...rgb) => signature(Array.from({ length: 50 }, () => [...rgb, 255]).flat())
  assert.ok(similarity(c(20, 60, 110), c(24, 66, 120)) > .9 && similarity(c(20, 60, 110), c(200, 40, 40)) < .3)
})
const seat = t => { drive(t, 0, 30, { guests: 2 }) }
const strict = { ...DEFAULTS }
function watch(table, from, seconds, seen) { const ev = []; for (let t = from; t < from + seconds; t += .5) ev.push(...table.update(t, { guests: 2, staff: false, writing: false, food: null, drink: null, ...seen }, strict)); return ev.map(e => e.type) }
test('writing proves an order, a visit alone only asks', () => {
  const a = new Table(1); seat(a)
  assert.deepEqual(watch(a, 30, 4, { staff: true, writing: true }), ['ordered']); assert.equal(a.order_source, 'writing')
  const b = new Table(2); seat(b)
  assert.deepEqual([...watch(b, 30, 12, { staff: true }), ...watch(b, 42, 10, {})], ['ask_order']); assert.equal(b.phase, 'waiting')
})
test('a new plate of food ends the wait, and stays rejected once rejected', () => {
  const t = new Table(1); seat(t)
  watch(t, 30, 5, { staff: true, writing: true })
  assert.deepEqual(watch(t, 35, 5, { food: 20 }), [], 'was there before the order')
  assert.deepEqual(watch(t, 40, 5, { food: 41 }), ['served'])
  t.unserve(); assert.deepEqual(watch(t, 45, 10, { food: 41 }), []); assert.equal(t.phase, 'ordered')
})
test('only dishes a waiter puts down count as brought', () => {
  const d = new Dishes(), cup = [100, 100, 130, 130], plate = [300, 100, 380, 140]
  for (let t = 0; t < 5; t++) d.update(t, [cup], null)
  for (let t = 5; t < 11; t++) { d.update(t, [cup, plate, [500 + t * 60, 50, 540 + t * 60, 90]], [5, t]); const u = d.unsure(t); if (u) u.kind ? compare(u, '') : vote(u, 'food', t) }
  assert.deepEqual(d.items.filter(i => i.kind).map(i => [Math.round(i.at[0]), i.first]), [[340, 5]], 'not the old cup, not the tray still moving')
})
test('answers correct the table', () => {
  const e = new Engine(), id = e.addTable()
  const see = (from, n, o) => { for (let t = from; t < from + n; t += .5) for (const ev of e.fsm.get(id).update(t, { guests: 2, staff: false, writing: false, ...o }, e.settings)) e.handle(ev, t) }
  see(0, 30, {}); see(30, 12, { staff: true }); see(42, 8, {})
  const q = e.state().moments[0]; assert.equal(q.type, 'ask_order')
  e.answer(q.id, true); assert.equal(e.state().tables[0].phase, 'ordered')
  const o = e.state().moments.find(m => m.type === 'ordered'); e.answer(o.id, false)
  assert.equal(e.state().tables[0].phase, 'waiting'); assert.equal(e.sessions[0].corrected, 1)
})
test('food from before the visit did not arrive now', () => {
  const d = new Dishes()
  for (let t = 0; t < 9; t++) { d.update(t, [[100, 100, 140, 140]], [0, t]); const u = d.unsure(t); if (u) u.kind ? compare(u, 'food') : vote(u, 'food', t) }
  assert.equal(d.items[0].kind, 'food'); assert.equal(d.arrived('food'), undefined)
})
