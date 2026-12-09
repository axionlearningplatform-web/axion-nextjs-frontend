// Main-thread side of the free on-device speech (see speech.worker.js).
//
// One shared instance for the whole app: once Whisper/Kokoro are loaded they
// stay loaded when the student moves to the next question.

const TARGET_RATE = 16000 // Whisper expects 16 kHz mono

let shared = null

export function getLocalSpeech() {
  if (!shared) shared = new LocalSpeech()
  return shared
}

export function localSpeechSupport() {
  if (typeof window === "undefined") return false
  return Boolean(window.Worker && window.WebAssembly && (window.AudioContext || window.webkitAudioContext))
}

let nextRequestId = 0

class LocalSpeech {
  constructor() {
    this.worker = null
    this.pending = new Map() // id -> { resolve, reject, onAudio? }
    this.listeners = new Set()
    this.state = {
      stt: { status: "idle", loaded: 0, total: 0, error: "" },
      tts: { status: "idle", loaded: 0, total: 0, error: "" },
    }
    this.sttModel = "base"
    this.playback = null // { id, sources:Set, done, resolve }
  }

  // ── worker plumbing ────────────────────────────────────────────────────────

  ensureWorker() {
    if (this.worker) return this.worker
    this.worker = new Worker(new URL("./speech.worker.js", import.meta.url), { type: "module" })
    this.worker.onmessage = ({ data }) => this.handle(data)
    this.worker.onerror = (event) => {
      const message = event?.message || "The speech engine crashed."
      ;["stt", "tts"].forEach((kind) => {
        if (this.state[kind].status === "loading") this.update(kind, { status: "error", error: message })
      })
      this.pending.forEach(({ reject }) => reject(new Error(message)))
      this.pending.clear()
      this.worker = null
    }
    return this.worker
  }

  handle(data) {
    if (data.type === "progress") {
      this.update(data.kind, { loaded: data.loaded, total: data.total })
    } else if (data.type === "ready") {
      this.update(data.kind, { status: "ready", device: data.device || "" })
    } else if (data.type === "error") {
      if (data.id !== undefined && this.pending.has(data.id)) {
        this.pending.get(data.id).reject(new Error(data.message))
        this.pending.delete(data.id)
      } else if (data.kind) {
        this.update(data.kind, { status: "error", error: data.message })
      }
    } else if (data.type === "transcript") {
      this.pending.get(data.id)?.resolve({ text: data.text, ms: data.ms })
      this.pending.delete(data.id)
    } else if (data.type === "audio") {
      this.timings?.push({ piece: data.piece, ms: data.ms, audioS: data.audio.length / data.sampleRate })
      this.pending.get(data.id)?.onAudio?.(data.audio, data.sampleRate)
    } else if (data.type === "speak-done") {
      this.pending.get(data.id)?.resolve()
      this.pending.delete(data.id)
    }
  }

  update(kind, patch) {
    this.state = { ...this.state, [kind]: { ...this.state[kind], ...patch } }
    this.listeners.forEach((listener) => listener(this.state))
  }

  subscribe(listener) {
    this.listeners.add(listener)
    listener(this.state)
    return () => this.listeners.delete(listener)
  }

  // ── loading ────────────────────────────────────────────────────────────────

  loadStt(model = "base") {
    if (this.sttModel !== model && this.state.stt.status !== "idle") {
      this.update("stt", { status: "idle", loaded: 0, total: 0 })
    }
    this.sttModel = model
    if (this.state.stt.status === "loading" || this.state.stt.status === "ready") return
    this.update("stt", { status: "loading", error: "" })
    this.ensureWorker().postMessage({ type: "load-stt", model })
  }

  loadTts() {
    if (this.state.tts.status === "loading" || this.state.tts.status === "ready") return
    this.update("tts", { status: "loading", error: "" })
    this.ensureWorker().postMessage({ type: "load-tts" })
  }

  request(message, extra = {}) {
    const id = ++nextRequestId
    return {
      id,
      promise: new Promise((resolve, reject) => {
        this.pending.set(id, { resolve, reject, ...extra })
        this.ensureWorker().postMessage({ ...message, id }, message.audio ? [message.audio.buffer] : [])
      }),
    }
  }

  // ── speech-to-text ─────────────────────────────────────────────────────────

  async transcribe(blob) {
    const audio = await blobToPcm16k(blob)
    if (!audio.length) return { text: "", ms: 0 }
    return this.request({ type: "transcribe", audio, model: this.sttModel }).promise
  }

  // ── text-to-speech ─────────────────────────────────────────────────────────

  // Call from a tap: browsers (iPad especially) only allow sound after a gesture.
  unlockAudio() {
    if (!this.audioContext) {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext
      this.audioContext = new AudioContextClass()
    }
    this.audioContext.resume?.().catch(() => {})
  }

  // Speaks `text`; resolves when playback has finished (or was stopped).
  speak(text, options = {}) {
    const session = this.startSpeech(options)
    session.add(text)
    session.end()
    return session.done
  }

  // A speech session that sentences can be added to while earlier ones are
  // still being generated or played (used to speak a reply while it streams in).
  // Sentence N+1 is generated while sentence N plays, so there are no gaps.
  //   const s = speech.startSpeech({ voice, onStart }); s.add("First."); ...; s.end(); await s.done
  // addAudio(samples, rate) plays audio generated elsewhere (OpenAI speech
  // streamed from the server) through the same ordered, gap-free playback.
  // `lead` = seconds of buffer before the first sound (absorbs network jitter).
  startSpeech({ voice = "af_heart", onStart, lead = 0.03 } = {}) {
    this.stopSpeaking()
    this.unlockAudio()
    const context = this.audioContext
    const playback = {
      sources: new Set(),
      ids: new Set(),
      playHead: 0,
      pending: 0,
      chain: Promise.resolve(),
      started: false,
      ended: false,
      stopped: false,
      watchdog: null,
    }
    this.playback = playback

    let resolveDone
    const done = new Promise((resolve) => {
      resolveDone = resolve
    })
    let resolved = false
    const finishIfDone = () => {
      if (resolved) return
      const allPlayed = playback.ended && playback.pending === 0 && playback.sources.size === 0
      if (playback.stopped || allPlayed) {
        resolved = true
        clearTimeout(playback.watchdog)
        if (this.playback === playback) this.playback = null
        resolveDone()
        return
      }
      if (playback.ended && playback.pending === 0 && !playback.watchdog) {
        // Never hang the conversation: if the browser never reports the end of
        // playback (audio suspended in the background, etc.), finish when the
        // audio should have ended anyway.
        const remainingMs =
          context.state === "running" ? Math.max(0, playback.playHead - context.currentTime) * 1000 + 1500 : 0
        playback.watchdog = setTimeout(() => {
          playback.stopped = true
          playback.sources.forEach((source) => {
            try {
              source.stop()
            } catch {
              // already ended
            }
          })
          finishIfDone()
        }, remainingMs)
      }
    }
    playback.finish = finishIfDone

    const onAudio = (samples, sampleRate) => {
      if (playback.stopped || !samples.length) return
      const buffer = context.createBuffer(1, samples.length, sampleRate)
      buffer.copyToChannel(samples, 0)
      const source = context.createBufferSource()
      source.buffer = buffer
      source.connect(context.destination)
      const startAt = Math.max(context.currentTime + lead, playback.playHead)
      source.start(startAt)
      playback.playHead = startAt + buffer.duration
      playback.sources.add(source)
      source.onended = () => {
        playback.sources.delete(source)
        finishIfDone()
      }
      if (!playback.started) {
        playback.started = true
        onStart?.()
      }
    }

    return {
      add: (text) => {
        const clean = String(text || "").trim()
        if (!clean || playback.stopped || playback.ended) return
        playback.pending += 1
        // One generation at a time, in order; each starts as soon as the
        // previous one has finished generating (not playing).
        playback.chain = playback.chain
          .then(() => {
            if (playback.stopped) return undefined
            const { id, promise } = this.request({ type: "speak", text: clean, voice }, { onAudio })
            playback.ids.add(id)
            return promise.catch(() => {})
          })
          .finally(() => {
            playback.pending -= 1
            finishIfDone()
          })
      },
      addAudio: (samples, sampleRate) => {
        if (playback.stopped || playback.ended) return
        onAudio(samples, sampleRate)
      },
      end: () => {
        playback.ended = true
        finishIfDone()
      },
      done,
    }
  }

  stopSpeaking() {
    const playback = this.playback
    if (!playback) return
    playback.stopped = true
    playback.ids.forEach((id) => this.worker?.postMessage({ type: "cancel-speak", id }))
    playback.sources.forEach((source) => {
      try {
        source.stop()
      } catch {
        // already ended
      }
    })
    playback.sources.clear()
    this.playback = null
    playback.finish?.()
  }

}

// Recorded answer (webm/opus or mp4/aac) -> 16 kHz mono Float32Array for Whisper.
export async function blobToPcm16k(blob) {
  const bytes = await blob.arrayBuffer()
  const AudioContextClass = window.AudioContext || window.webkitAudioContext
  let context
  try {
    context = new AudioContextClass({ sampleRate: TARGET_RATE }) // decodes straight to 16 kHz
  } catch {
    context = new AudioContextClass()
  }
  let decoded
  try {
    decoded = await context.decodeAudioData(bytes)
  } finally {
    context.close?.().catch(() => {})
  }
  let samples = decoded.getChannelData(0)
  if (decoded.numberOfChannels > 1) {
    const mixed = new Float32Array(decoded.length)
    for (let channel = 0; channel < decoded.numberOfChannels; channel += 1) {
      const data = decoded.getChannelData(channel)
      for (let i = 0; i < data.length; i += 1) mixed[i] += data[i] / decoded.numberOfChannels
    }
    samples = mixed
  }
  return decoded.sampleRate === TARGET_RATE ? new Float32Array(samples) : resample(samples, decoded.sampleRate, TARGET_RATE)
}

// Averaging resampler (acts as a low-pass when shrinking, e.g. 48 kHz -> 16 kHz).
function resample(input, fromRate, toRate) {
  const ratio = fromRate / toRate
  const output = new Float32Array(Math.floor(input.length / ratio))
  for (let i = 0; i < output.length; i += 1) {
    const start = Math.floor(i * ratio)
    const end = Math.min(input.length, Math.max(start + 1, Math.floor((i + 1) * ratio)))
    let sum = 0
    for (let j = start; j < end; j += 1) sum += input[j]
    output[i] = sum / (end - start)
  }
  return output
}

// Base64 16-bit little-endian PCM (OpenAI speech) -> Float32 samples for Web Audio.
export function pcm16Base64ToFloat32(base64) {
  const binary = atob(base64)
  const samples = new Float32Array(binary.length >> 1)
  for (let i = 0; i < samples.length; i += 1) {
    let value = binary.charCodeAt(2 * i) | (binary.charCodeAt(2 * i + 1) << 8)
    if (value >= 0x8000) value -= 0x10000
    samples[i] = value / 32768
  }
  return samples
}
