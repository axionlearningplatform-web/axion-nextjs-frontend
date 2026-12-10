// On-device end-of-turn detection for the Voice tab (chat mode): Smart Turn v3.2 by
// pipecat-ai (BSD-2-Clause, https://github.com/pipecat-ai/smart-turn). Given the last
// 8 s of the student's turn, it returns the probability that they have finished,
// judging intonation and rhythm, not just silence (~8M parameters, a Whisper-tiny
// encoder with a classifier head). Runs in its own worker so it never waits behind
// speech-to-text. Free: nothing leaves the device.
//
// The fp32 model is used, not the 8-bit one: the 8-bit model's answers differ by up
// to 0.1 between onnxruntime builds (checked against the reference Python code),
// the fp32 model's match exactly. 32 MB, downloaded once and cached.
//
// Messages in:  {type: "load"} | {type: "predict", id, audio: Float32Array (16 kHz mono)}
// Messages out: {type: "ready"} | {type: "turn", id, probability, ms} | {type: "error", id?, message}

import { WhisperFeatureExtractor, env } from "@huggingface/transformers"
import * as ort from "onnxruntime-web"

const REVISION = "f766f81d3cfdf7737ac64aad813d91bbfd56bf93" // pinned: v3.2
const MODEL_URL = `https://huggingface.co/pipecat-ai/smart-turn-v3/resolve/${REVISION}/smart-turn-v3.2-gpu.onnx`
const CACHE = "axion-smart-turn-v3.2"
const SAMPLES = 8 * 16000

// The same onnxruntime build transformers.js uses (one cached copy of its WASM).
if (!ort.env.wasm.wasmPaths) ort.env.wasm.wasmPaths = `https://cdn.jsdelivr.net/npm/@huggingface/transformers@${env.version}/dist/`

// pipecat's inference.py: WhisperFeatureExtractor(chunk_length=8), i.e. 80 mel bins x 800 frames.
const extractor = new WhisperFeatureExtractor({
  feature_size: 80,
  sampling_rate: 16000,
  hop_length: 160,
  chunk_length: 8,
  n_fft: 400,
  n_samples: SAMPLES,
  nb_max_frames: 800,
  padding_value: 0,
})

let sessionPromise = null

async function modelBytes() {
  let cache = null
  try {
    cache = await caches.open(CACHE)
    const hit = await cache.match(MODEL_URL)
    if (hit) return new Uint8Array(await hit.arrayBuffer())
  } catch {
    cache = null // no Cache API (e.g. not a secure context): download each time
  }
  const response = await fetch(MODEL_URL)
  if (!response.ok) throw new Error(`The end-of-turn model could not download (HTTP ${response.status}).`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (cache) cache.put(MODEL_URL, new Response(bytes.slice())).catch(() => {})
  return bytes
}

async function createSession() {
  const session = await ort.InferenceSession.create(await modelBytes(), {
    executionProviders: ["wasm"],
    graphOptimizationLevel: "all",
  })
  await predict(session, new Float32Array(16000)) // first run allocates everything
  return session
}

function loadSession() {
  if (!sessionPromise) {
    sessionPromise = createSession().catch((error) => {
      sessionPromise = null
      throw error
    })
  }
  return sessionPromise
}

// pipecat's inference.py: keep the last 8 s (zeros in front if shorter), normalise to
// zero mean and unit variance (do_normalize=True), log-mel features, sigmoid output.
async function predict(session, audio) {
  const window = new Float32Array(SAMPLES)
  if (audio.length >= SAMPLES) window.set(audio.subarray(audio.length - SAMPLES))
  else window.set(audio, SAMPLES - audio.length)
  let mean = 0
  for (let i = 0; i < SAMPLES; i += 1) mean += window[i]
  mean /= SAMPLES
  let variance = 0
  for (let i = 0; i < SAMPLES; i += 1) variance += (window[i] - mean) ** 2
  variance /= SAMPLES
  const scale = 1 / Math.sqrt(variance + 1e-7)
  for (let i = 0; i < SAMPLES; i += 1) window[i] = (window[i] - mean) * scale
  const { input_features: features } = await extractor(window)
  const output = await session.run({ input_features: new ort.Tensor("float32", features.data, [1, 80, 800]) })
  return Number(output.logits.data[0])
}

// One at a time; a check that is already out of date (a newer one is waiting) is skipped.
let queue = Promise.resolve()
let latest = 0

self.onmessage = ({ data }) => {
  const { type, id } = data || {}
  if (type === "load") {
    loadSession()
      .then(() => self.postMessage({ type: "ready" }))
      .catch((error) => self.postMessage({ type: "error", message: error?.message || String(error) }))
    return
  }
  if (type !== "predict") return
  latest = id
  queue = queue.then(async () => {
    if (id !== latest) {
      self.postMessage({ type: "turn", id, probability: null, ms: 0 })
      return
    }
    try {
      const session = await loadSession()
      const started = performance.now()
      const probability = await predict(session, data.audio)
      self.postMessage({ type: "turn", id, probability, ms: Math.round(performance.now() - started) })
    } catch (error) {
      self.postMessage({ type: "error", id, message: error?.message || String(error) })
    }
  })
}
