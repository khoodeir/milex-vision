/** People and table detection (YOLOX) off the main thread, on the GPU when the browser has WebGPU. */
const ORT = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/'
const WARE = new Set(Array.from({ length: 17 }, (_, i) => 39 + i))
let ort, session, size, device, input, canvas, slow = 0, busy = false

async function load(name, provider) {
  const r = await fetch(new URL(`../models/${name}.onnx`, import.meta.url))
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  const total = +r.headers.get('content-length') || (name === 'yolox_s' ? 35858002 : 20219662), parts = [], reader = r.body.getReader()
  for (let got = 0; ;) { const { done, value } = await reader.read(); if (done) break; parts.push(value); got += value.length; postMessage({ progress: Math.min(99, Math.round(got / total * 100)) }) }
  const next = await ort.InferenceSession.create(new Uint8Array(await new Blob(parts).arrayBuffer()), { executionProviders: [provider] })
  size = name === 'yolox_s' ? 640 : 416
  canvas = new OffscreenCanvas(size, size); input = new Float32Array(3 * size * size)
  session = next; device = provider === 'webgpu' ? 'GPU' : 'CPU'
}
const ready = (async () => {
  ort = await import(ORT + 'ort.webgpu.bundle.min.mjs')
  ort.env.wasm.wasmPaths = ORT; ort.env.wasm.numThreads = self.crossOriginIsolated ? 4 : 1; ort.env.logLevel = 'error'
  const gpu = await navigator.gpu?.requestAdapter().catch(() => null)
  if (gpu) try { await load('yolox_s', 'webgpu'); await detect(new OffscreenCanvas(64, 64)); return } catch (e) { console.warn('WebGPU unavailable', e) }
  await load('yolox_tiny', 'wasm')
})()
ready.then(() => postMessage({ ready: device }), e => postMessage({ failed: String(e.message || e) }))

async function detect(img) {
  const g = canvas.getContext('2d', { willReadFrequently: true }), r = Math.min(size / img.width, size / img.height), n = size * size
  g.fillStyle = 'rgb(114,114,114)'; g.fillRect(0, 0, size, size); g.drawImage(img, 0, 0, Math.round(img.width * r), Math.round(img.height * r))
  const px = g.getImageData(0, 0, size, size).data
  for (let i = 0; i < n; i++) { input[i] = px[i * 4 + 2]; input[n + i] = px[i * 4 + 1]; input[2 * n + i] = px[i * 4] }
  const feeds = { [session.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, size, size]) }
  const out = (await session.run(feeds))[session.outputNames[0]].data, found = []
  let k = 0
  for (const s of [8, 16, 32]) for (let y = 0; y < size / s; y++) for (let x = 0; x < size / s; x++, k += 85) {
    if (out[k + 4] < .15) continue
    let cls = 0, best = out[k + 5]
    for (let c = 39; c < 56; c++) if (out[k + 5 + c] > best) { best = out[k + 5 + c]; cls = c }
    if (out[k + 65] > best) { best = out[k + 65]; cls = 60 }
    const score = best * out[k + 4]
    if (score < (cls ? .25 : .15)) continue
    const cx = (out[k] + x) * s / r, cy = (out[k + 1] + y) * s / r, w = Math.exp(out[k + 2]) * s / r / 2, h = Math.exp(out[k + 3]) * s / r / 2
    found.push({ cls, kind: cls === 0 ? 'person' : cls === 60 ? 'table' : 'ware', score, box: [Math.max(0, cx - w), Math.max(0, cy - h), Math.min(img.width, cx + w), Math.min(img.height, cy + h)] })
  }
  found.sort((a, b) => b.score - a.score)
  const keep = []
  for (const d of found) if (!keep.some(o => o.cls === d.cls && iou(o.box, d.box) > .5)) keep.push(d)
  return keep
}
function iou(a, b) {
  const w = Math.min(a[2], b[2]) - Math.max(a[0], b[0]), h = Math.min(a[3], b[3]) - Math.max(a[1], b[1])
  return w <= 0 || h <= 0 ? 0 : w * h / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - w * h)
}
onmessage = async ({ data: { id, bitmap } }) => {
  try {
    await ready
    const t = performance.now(), dets = await detect(bitmap), ms = performance.now() - t
    postMessage({ id, dets, ms, device })
    slow = ms > 900 ? slow + 1 : 0
    if (device === 'GPU' && slow === 5 && !busy) { busy = true; await load('yolox_tiny', 'webgpu') }     // weak GPU: lighter model
  } catch (e) { postMessage({ id, error: String(e.message || e) }) } finally { bitmap.close() }
}
