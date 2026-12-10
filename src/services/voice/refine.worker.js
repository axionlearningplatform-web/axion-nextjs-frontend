// A second, more accurate transcript of each finished turn, for the screen only: NVIDIA
// Parakeet TDT 0.6B v2 (English; best open model on the Open ASR leaderboard for its size,
// ~6% average WER; properly punctuated and capitalised; CC-BY-4.0) via parakeet.js, in its
// own Web Worker, on the device. Moonshine's live transcript is what the tutor gets; once the
// turn is over, this replaces the words the student sees with a cleaner version.
//
// int8 weights (~660 MB, downloaded once in the background and kept, see modelStore.js).
// Measured in Chrome (WASM, M-series Mac, 4 threads): a 6 s turn ~1 s, a 20 s turn ~3-4 s;
// ~850 MB of memory while loaded.
//
// Messages in:  {type: "load"} | {type: "refine", id, audio: Float32Array (16 kHz mono)}
// Messages out: {type: "ready"} | {type: "refined", id, text, ms} | {type: "error", id?, message}

import { fromUrls } from "parakeet.js"

import { modelBytes } from "./modelStore"

const REVISION = "db4a768f5795e0f508187a34241fbeeef6ebb0d3" // pinned
const BASE = `https://huggingface.co/ysdede/parakeet-tdt-0.6b-v2-onnx/resolve/${REVISION}/`
const CACHE = "axion-parakeet-tdt-0.6b-v2"
// parakeet.js's own onnxruntime-web (it needs 1.24.1, not the app's build)
const WASM_PATHS = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.24.1/dist/"

let modelPromise = null

async function createModel() {
  const encoder = await modelBytes(`${BASE}encoder-model.int8.onnx`, { cacheName: CACHE })
  const decoder = await modelBytes(`${BASE}decoder_joint-model.int8.onnx`, { cacheName: CACHE })
  const vocab = await modelBytes(`${BASE}vocab.txt`, { cacheName: CACHE })
  const tokenizerUrl = URL.createObjectURL(new Blob([vocab], { type: "text/plain" }))
  // Leave cores for the live transcript and the end-of-turn model.
  const cores = self.navigator?.hardwareConcurrency || 4
  const threads = self.crossOriginIsolated ? Math.max(1, Math.min(4, cores - 2)) : 1
  try {
    const model = await fromUrls({
      encoderUrl: encoder, // onnxruntime takes the bytes as well as a URL
      decoderUrl: decoder,
      tokenizerUrl,
      backend: "wasm",
      wasmPaths: WASM_PATHS,
      cpuThreads: threads,
      preprocessorBackend: "js",
    })
    await model.transcribe(new Float32Array(16000), 16000)
    return model
  } finally {
    URL.revokeObjectURL(tokenizerUrl)
  }
}

function loadModel() {
  if (!modelPromise) {
    modelPromise = createModel().catch((error) => {
      modelPromise = null
      throw error
    })
  }
  return modelPromise
}

let queue = Promise.resolve()

self.onmessage = ({ data }) => {
  const { type, id } = data || {}
  if (type === "load") {
    loadModel()
      .then(() => self.postMessage({ type: "ready" }))
      .catch((error) => self.postMessage({ type: "error", message: error?.message || String(error) }))
    return
  }
  if (type !== "refine") return
  queue = queue.then(async () => {
    try {
      const model = await loadModel()
      const started = performance.now()
      const result = await model.transcribe(data.audio, 16000)
      const text = String(result?.utterance_text || "").replace(/\s+/g, " ").trim()
      self.postMessage({ type: "refined", id, text, ms: Math.round(performance.now() - started) })
    } catch (error) {
      self.postMessage({ type: "error", id, message: error?.message || String(error) })
    }
  })
}
