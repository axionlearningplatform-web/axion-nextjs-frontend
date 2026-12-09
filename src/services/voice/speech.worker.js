// Free, on-device speech for the Voice tab (chat mode). Runs in a Web Worker
// so the page never freezes while the models think.
//
//   speech-to-text  Whisper (OpenAI's open model) via transformers.js
//   text-to-speech  Kokoro-82M via kokoro-js
//
// Both models download once from the Hugging Face CDN (then the browser caches
// them) and run entirely in the student's browser: no audio leaves the device
// and nothing is billed.
//
// Messages in:  {type: "load-stt", model} | {type: "load-tts"}
//               {type: "transcribe", id, audio: Float32Array (16 kHz mono)}
//               {type: "speak", id, text, voice} | {type: "cancel-speak", id}
// Messages out: {type: "progress", kind, loaded, total} | {type: "ready", kind} | {type: "error", kind?, id?, message}
//               {type: "transcript", id, text, ms}
//               {type: "audio", id, audio: Float32Array, sampleRate} ... {type: "speak-done", id}

import { env, pipeline } from "@huggingface/transformers"
import { KokoroTTS } from "kokoro-js"

env.allowLocalModels = false
env.useBrowserCache = true

const WHISPER_MODELS = {
  base: "onnx-community/whisper-base.en",
  small: "onnx-community/whisper-small.en",
}
const KOKORO_MODEL = "onnx-community/Kokoro-82M-v1.0-ONNX"

let sttModel = ""
let sttPromise = null
let ttsPromise = null
const cancelled = new Set()

function progressReporter(kind) {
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
    self.postMessage({ type: "progress", kind, loaded, total })
  }
}

// Speech-to-text choice (measured on noisy, fast, subject-heavy answers):
//   GPU (WebGPU): whisper-small.en, ~7% word errors, ~2.2 s per 12 s answer
//   CPU only:     whisper-base.en,  ~18% word errors, ~1.8 s (small is ~15 s on CPU)
// "small" is used whenever the device has a usable GPU; VOICE_WHISPER_MODEL=base
// forces the small/fast model everywhere.
async function gpuInfo() {
  try {
    const adapter = self.navigator?.gpu ? await self.navigator.gpu.requestAdapter() : null
    return adapter ? { f16: adapter.features.has("shader-f16") } : null
  } catch {
    return null
  }
}

async function createStt(size) {
  const gpu = size === "base" ? null : await gpuInfo()
  if (gpu) {
    try {
      const asr = await pipeline("automatic-speech-recognition", WHISPER_MODELS.small, {
        device: "webgpu",
        // fp16 encoder where the GPU supports it (half the download); q4 decoder (tested accurate).
        dtype: { encoder_model: gpu.f16 ? "fp16" : "fp32", decoder_model_merged: "q4" },
        progress_callback: progressReporter("stt"),
      })
      // First run compiles the GPU programs: do it now, not on the first answer.
      await asr(new Float32Array(16000), { chunk_length_s: 30, stride_length_s: 5 })
      sttDeviceUsed = "webgpu/small"
      return asr
    } catch {
      // GPU present but unusable for Whisper: fall back to the CPU model below.
    }
  }
  const asr = await pipeline("automatic-speech-recognition", WHISPER_MODELS.base, {
    // 8-bit weights on WebAssembly: the smallest download that keeps Whisper's accuracy.
    dtype: { encoder_model: "q8", decoder_model_merged: "q8" },
    device: "wasm",
    progress_callback: progressReporter("stt"),
  })
  sttDeviceUsed = "wasm/base"
  return asr
}

let sttDeviceUsed = ""

function loadStt(size) {
  const key = size === "base" ? "base" : "auto"
  if (sttPromise && sttModel === key) return sttPromise
  sttModel = key
  sttPromise = createStt(key).catch((error) => {
    sttPromise = null
    throw error
  })
  return sttPromise
}

// Kokoro on the GPU (WebGPU) is many times faster than on the CPU, which is
// what makes replies start speaking almost immediately. kokoro-js recommends
// fp32 weights on WebGPU; without a GPU we fall back to 8-bit weights on the CPU.
async function ttsDevice() {
  try {
    if (self.navigator?.gpu && (await self.navigator.gpu.requestAdapter())) return "webgpu"
  } catch {
    // no usable GPU
  }
  return "wasm"
}

async function createTts() {
  const device = await ttsDevice()
  const load = (target) =>
    KokoroTTS.from_pretrained(KOKORO_MODEL, {
      dtype: target === "webgpu" ? "fp32" : "q8",
      device: target,
      progress_callback: progressReporter("tts"),
    })
  let tts
  let used = device
  try {
    tts = await load(device)
  } catch (error) {
    if (device !== "webgpu") throw error
    used = "wasm" // GPU present but unusable: CPU still works, just slower
    tts = await load("wasm")
  }
  // The first generation is several times slower (kernel/shader warm-up): pay
  // it now, silently, instead of on the tutor's first reply.
  // Warm a spread of sentence lengths (the GPU prepares its work per input
  // length), so even the first real reply starts speaking quickly.
  for (const sentence of [
    "Okay.",
    "What happens to the velocity?",
    "So what would bring the ball back down again?",
    "If the acceleration were zero, what would make the ball come back down?",
    "You said the velocity is zero at the top, so what is the acceleration at that exact moment?",
  ]) {
    await tts.generate(sentence, { voice: "af_heart" })
  }
  ttsDeviceUsed = used
  return tts
}

let ttsDeviceUsed = ""

function loadTts() {
  if (ttsPromise) return ttsPromise
  ttsPromise = createTts().catch((error) => {
    ttsPromise = null
    throw error
  })
  return ttsPromise
}

// Speech is generated one whole SENTENCE at a time: Kokoro gives each piece a
// complete intonation contour, so splitting inside a sentence sounds choppy.
// Sentence 1 plays as soon as it is ready; each next sentence is generated
// while the previous one plays, so there are no gaps between sentences.
function speechChunks(text) {
  const clean = String(text || "").replace(/\s+/g, " ").trim()
  if (!clean) return []
  // End of sentence = . ! ? (optionally followed by quotes/brackets) then a space
  // and the next sentence; "9.8" or "e.g." mid-sentence does not split.
  return clean
    .split(/(?<=[.!?]["')\]]?)\s+(?=["'(\[]?[A-Z0-9])/)
    .map((sentence) => sentence.trim())
    .filter(Boolean)
}

self.onmessage = async ({ data }) => {
  const { type, id } = data || {}
  try {
    if (type === "load-stt") {
      await loadStt(data.model)
      self.postMessage({ type: "ready", kind: "stt", device: sttDeviceUsed })
    } else if (type === "load-tts") {
      await loadTts()
      self.postMessage({ type: "ready", kind: "tts", device: ttsDeviceUsed })
    } else if (type === "transcribe") {
      const asr = await loadStt(data.model)
      const started = performance.now()
      const output = await asr(data.audio, {
        // Answers can be up to a minute; Whisper reads 30 s windows.
        chunk_length_s: 30,
        stride_length_s: 5,
      })
      const text = String(output?.text || "").replace(/\s+/g, " ").trim()
      self.postMessage({ type: "transcript", id, text, ms: Math.round(performance.now() - started) })
    } else if (type === "speak") {
      const tts = await loadTts()
      // Generate piece by piece; each piece plays while the next is generated.
      // (Not kokoro-js's stream(string): it never closes its sentence splitter,
      // so its loop waits forever after the last sentence.)
      for (const piece of speechChunks(data.text)) {
        if (cancelled.has(id)) break
        const started = performance.now()
        const result = await tts.generate(piece, { voice: data.voice || "af_heart" })
        if (cancelled.has(id)) break
        const audio = result.audio
        self.postMessage(
          { type: "audio", id, audio, sampleRate: result.sampling_rate, ms: Math.round(performance.now() - started), piece },
          [audio.buffer]
        )
      }
      cancelled.delete(id)
      self.postMessage({ type: "speak-done", id })
    } else if (type === "cancel-speak") {
      cancelled.add(id)
    }
  } catch (error) {
    const kind = type === "load-stt" || type === "transcribe" ? "stt" : type === "load-tts" || type === "speak" ? "tts" : undefined
    self.postMessage({ type: "error", kind, id, message: error?.message || String(error) })
  }
}
