// Free, on-device speech-to-text for the Voice tab (chat mode): Moonshine (an open
// model built for live speech) via transformers.js, in a Web Worker so the page
// never freezes while it thinks. The model downloads once from the Hugging Face
// CDN (then the browser caches it) and runs entirely in the student's browser:
// the audio never leaves the device and nothing is billed.
//
// The page sends each stretch of speech as soon as the student pauses (see
// streamTranscriber.js), so by the time they finish, everything they said is
// already written down. Short pieces are transcribed in ~0.2-0.3 s each.
//
// Messages in:  {type: "load"} | {type: "transcribe", id, audio: Float32Array (16 kHz mono)}
// Messages out: {type: "progress", loaded, total} | {type: "ready", device}
//               {type: "transcript", id, text, ms} | {type: "error", id?, message}

import { env, pipeline } from "@huggingface/transformers"

env.allowLocalModels = false
env.useBrowserCache = true

const MODEL = "onnx-community/moonshine-base-ONNX"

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

// Measured (Dec 2026, a ~3 s piece of speech): GPU full precision ~0.2 s (245 MB, once);
// CPU 8-bit ~0.3 s (61 MB). 8-bit weights give wrong words on the GPU, so the GPU
// always uses full precision.
async function createAsr() {
  const progress_callback = progressReporter()
  if (await hasGpu()) {
    try {
      const asr = await pipeline("automatic-speech-recognition", MODEL, { device: "webgpu", dtype: "fp32", progress_callback })
      await asr(new Float32Array(16000)) // compile the GPU programs now, not on the first answer
      device = "webgpu"
      return asr
    } catch {
      // a GPU that cannot run it: the CPU model below
    }
  }
  const asr = await pipeline("automatic-speech-recognition", MODEL, { device: "wasm", dtype: "q8", progress_callback })
  await asr(new Float32Array(16000))
  device = "wasm"
  return asr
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
      const output = await asr(data.audio)
      const text = String(output?.text || "").replace(/\s+/g, " ").trim()
      self.postMessage({ type: "transcript", id, text, ms: Math.round(performance.now() - started) })
    } catch (error) {
      self.postMessage({ type: "error", id, message: error?.message || String(error) })
    }
  })
}
