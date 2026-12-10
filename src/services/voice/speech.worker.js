// Free, on-device speech-to-text for the Voice tab (chat mode): Moonshine (an open
// model built for live speech), in a Web Worker so the page never freezes while it
// thinks. The model downloads once from Hugging Face (then the browser keeps it) and
// runs entirely in the student's browser: the audio never leaves the device and
// nothing is billed.
//
//   Moonshine v2 Medium (moonshineV2.js, ~360 MB once): the most accurate Moonshine,
//     ~1/3 fewer errors than v1 base; ~0.15 s per second of speech (Chrome, M-series)
//   Moonshine v1 base (transformers.js): the fallback if v2 cannot load here
//
// The page sends each stretch of speech as soon as the student pauses (see
// streamTranscriber.js), so by the time they finish, everything they said is
// already written down.
//
// Messages in:  {type: "load"} | {type: "transcribe", id, audio: Float32Array (16 kHz mono)}
// Messages out: {type: "progress", loaded, total} | {type: "ready", device}
//               {type: "transcript", id, text, ms} | {type: "error", id?, message}

import { env, pipeline } from "@huggingface/transformers"
import * as ort from "onnxruntime-web"

import { MOONSHINE_V2_FILES, MoonshineV2 } from "./moonshineV2"
import { modelBytes } from "./modelStore"

env.allowLocalModels = false
env.useBrowserCache = true

const MODEL = "onnx-community/moonshine-base-ONNX" // v1 fallback
const V2_REVISION = "3c59ebafc67091803df529732365a259b0cc7b8a" // pinned
const V2_URL = `https://huggingface.co/Masterx/moonshine-streaming-medium-ONNX/resolve/${V2_REVISION}/`
const V2_CACHE = "axion-moonshine-v2-medium"
// Download sizes, for the progress bar before each file's own size is known.
const V2_SIZES = {
  "frontend.onnx": 47_449_716,
  "encoder_int8.onnx": 95_312_315,
  "adapter_int8.onnx": 13_085_194,
  "cross_kv_int8.onnx": 11_641_579,
  "decoder_kv_int8.onnx": 189_083_385,
  "tokenizer.json": 1_676_069,
}

// The same onnxruntime build transformers.js uses (one cached copy of its WASM).
if (!ort.env.wasm.wasmPaths) ort.env.wasm.wasmPaths = `https://cdn.jsdelivr.net/npm/@huggingface/transformers@${env.version}/dist/`
// v2 must keep up with live speech: its speed check (2 s of audio) takes ~0.35-0.42 s on an
// M-series Mac in Chrome; a device ~2.5x slower than that gets v1 (live pieces would lag).
const V2_MAX_PROBE_MS = 1000
// Threads need a cross-origin isolated page (next.config.mjs sends the headers).
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, self.navigator?.hardwareConcurrency || 4) : 1

let asrPromise = null
let device = ""

function progressReporter() {
  const files = new Map()
  return (info) => {
    if (info.status !== "progress" && info.status !== "done") return
    const previous = files.get(info.file) || { loaded: 0, total: 0 }
    files.set(info.file, {
      loaded: info.status === "done" ? previous.total || info.loaded || 0 : info.loaded || 0,
      total: info.total || previous.total || 0,
    })
    let loaded = 0
    let total = 0
    files.forEach((file) => {
      loaded += file.loaded
      total += file.total
    })
    self.postMessage({ type: "progress", loaded, total })
  }
}

async function hasGpu() {
  try {
    return Boolean(self.navigator?.gpu && (await self.navigator.gpu.requestAdapter()))
  } catch {
    return false
  }
}

async function createV2() {
  const loaded = {}
  const report = () => {
    let done = 0
    let total = 0
    for (const [name, size] of Object.entries(V2_SIZES)) {
      done += loaded[name]?.loaded || 0
      total += loaded[name]?.total || size
    }
    self.postMessage({ type: "progress", loaded: done, total })
  }
  const fetchFile = (name) =>
    modelBytes(V2_URL + name, {
      cacheName: V2_CACHE,
      onProgress: (done, total) => {
        loaded[name] = { loaded: done, total: total || V2_SIZES[name] }
        report()
      },
    })
  const files = {}
  for (const name of MOONSHINE_V2_FILES) files[name] = await fetchFile(name) // one at a time: less memory at once
  const tokenizer = new TextDecoder().decode(await fetchFile("tokenizer.json"))
  const model = await MoonshineV2.create(ort, files, tokenizer, { executionProviders: ["wasm"], graphOptimizationLevel: "all" })
  await model.transcribe(new Float32Array(16000)) // first run sets everything up
  // Speed check on a short tone burst (noise-like input makes the decoder do real work).
  const probe = new Float32Array(16000 * 2)
  for (let i = 0; i < probe.length; i += 1) probe[i] = Math.sin(i * 0.07) * 0.2 * Math.sin(i * 0.0011) + (Math.random() - 0.5) * 0.02
  const started = performance.now()
  await model.transcribe(probe, { maxTokensPerSecond: 3 })
  const probeMs = performance.now() - started
  self.postMessage({ type: "speed", probeMs: Math.round(probeMs) })
  if (probeMs > V2_MAX_PROBE_MS) {
    await model.release()
    throw new Error(`too slow on this device (speed check ${Math.round(probeMs)} ms)`)
  }
  return { transcribe: (audio) => model.transcribe(audio) }
}

// Moonshine v1 base. Measured (Dec 2026, a ~3 s piece of speech): GPU full precision ~0.2 s
// (245 MB, once); CPU 8-bit ~0.3 s (61 MB). 8-bit weights give wrong words on the GPU, so
// the GPU always uses full precision.
async function createV1() {
  const progress_callback = progressReporter()
  if (await hasGpu()) {
    try {
      const asr = await pipeline("automatic-speech-recognition", MODEL, { device: "webgpu", dtype: "fp32", progress_callback })
      await asr(new Float32Array(16000)) // compile the GPU programs now, not on the first answer
      device = "webgpu"
      return { transcribe: async (audio) => String((await asr(audio))?.text || "") }
    } catch {
      // a GPU that cannot run it: the CPU model below
    }
  }
  const asr = await pipeline("automatic-speech-recognition", MODEL, { device: "wasm", dtype: "q8", progress_callback })
  await asr(new Float32Array(16000))
  device = "wasm"
  return { transcribe: async (audio) => String((await asr(audio))?.text || "") }
}

async function createAsr() {
  try {
    const asr = await createV2()
    device = "moonshine-v2-medium"
    return asr
  } catch (error) {
    // e.g. a device without enough memory, or a failed download: the smaller v1 model
    console.warn("Moonshine v2 could not start, using v1:", error?.message || error)
    return createV1()
  }
}

function loadAsr() {
  if (!asrPromise) {
    asrPromise = createAsr().catch((error) => {
      asrPromise = null
      throw error
    })
  }
  return asrPromise
}

// One piece at a time, in the order they were spoken.
let queue = Promise.resolve()

self.onmessage = ({ data }) => {
  const { type, id } = data || {}
  if (type === "load") {
    loadAsr()
      .then(() => self.postMessage({ type: "ready", device }))
      .catch((error) => self.postMessage({ type: "error", message: error?.message || String(error) }))
    return
  }
  if (type !== "transcribe") return
  queue = queue.then(async () => {
    try {
      const asr = await loadAsr()
      const started = performance.now()
      const text = String(await asr.transcribe(data.audio)).replace(/\s+/g, " ").trim()
      self.postMessage({ type: "transcript", id, text, ms: Math.round(performance.now() - started) })
    } catch (error) {
      self.postMessage({ type: "error", id, message: error?.message || String(error) })
    }
  })
}
