/** The second model (SigLIP): one closer look at a person or a dish. Same weights as the installed program. */
const ORT = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/'
const MODEL = 'https://huggingface.co/Xenova/siglip-base-patch16-224/resolve/4649052661e53c7000355844105f8a1792088239/onnx/vision_model_quantized.onnx'
const SIZE = 99499129
const canvas = new OffscreenCanvas(224, 224), pen = canvas.getContext('2d', { willReadFrequently: true })
let ort, session

async function weights() {
  const store = await caches.open('milex-models').catch(() => null)
  const saved = await store?.match(MODEL)
  if (saved) return new Uint8Array(await saved.arrayBuffer())
  const r = await fetch(MODEL)
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  const reader = r.body.getReader(), data = new Uint8Array(SIZE)
  let got = 0
  for (;;) { const { done, value } = await reader.read(); if (done) break; data.set(value, got); got += value.length; postMessage({ progress: Math.min(99, Math.round(got / SIZE * 100)) }) }
  if (got !== SIZE) throw new Error('incomplete download')
  await store?.put(MODEL, new Response(data)).catch(() => {})
  return data
}
const ready = (async () => {
  ort = await import(ORT + 'ort.wasm.bundle.min.mjs')
  ort.env.wasm.wasmPaths = ORT; ort.env.logLevel = 'error'
  ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.max(1, Math.min(4, navigator.hardwareConcurrency >> 1)) : 1
  session = await ort.InferenceSession.create(await weights(), { executionProviders: ['wasm'] })
})()
ready.then(() => postMessage({ ready: 1 }), e => postMessage({ failed: String(e.message || e) }))

onmessage = async ({ data: { id, bitmap } }) => {
  try {
    await ready
    const t = performance.now()
    pen.imageSmoothingQuality = 'high'
    pen.drawImage(bitmap, 0, 0, 224, 224)
    const px = pen.getImageData(0, 0, 224, 224).data, n = 224 * 224, x = new Float32Array(3 * n)
    for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) x[c * n + i] = px[i * 4 + c] / 127.5 - 1
    const out = (await session.run({ pixel_values: new ort.Tensor('float32', x, [1, 3, 224, 224]) })).pooler_output.data
    const len = Math.hypot(...out)
    postMessage({ id, emb: Float32Array.from(out, v => v / len), ms: performance.now() - t })
  } catch (e) { postMessage({ id, error: String(e.message || e) }) } finally { bitmap.close() }
}
