// Voice tab speech, chat mode:
//   - Moonshine speech-to-text, free and on-device (see speech.worker.js)
//   - gap-free playback of the tutor's voice (audio streamed from gpt-realtime, see chatVoice.js)
//
// One shared instance for the whole app: once the speech model is loaded it
// stays loaded when the student moves to the next question.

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
    this.pending = new Map() // id -> { resolve, reject }
    this.listeners = new Set()
    this.state = { stt: { status: "idle", loaded: 0, total: 0, error: "", device: "" } }
    this.playback = null // the reply currently playing
  }

  // ── worker plumbing ────────────────────────────────────────────────────────

  ensureWorker() {
    if (this.worker) return this.worker
    this.worker = new Worker(new URL("./speech.worker.js", import.meta.url), { type: "module" })
    this.worker.onmessage = ({ data }) => this.handle(data)
    this.worker.onerror = (event) => {
      const message = event?.message || "The speech engine crashed."
      this.update({ status: "error", error: message })
      this.pending.forEach(({ reject }) => reject(new Error(message)))
      this.pending.clear()
      this.worker = null
    }
    return this.worker
  }

  handle(data) {
    if (data.type === "progress") {
      this.update({ loaded: data.loaded, total: data.total })
    } else if (data.type === "ready") {
      this.update({ status: "ready", device: data.device || "" })
    } else if (data.type === "error") {
      if (data.id !== undefined && this.pending.has(data.id)) {
        this.pending.get(data.id).reject(new Error(data.message))
        this.pending.delete(data.id)
      } else {
        this.update({ status: "error", error: data.message })
      }
    } else if (data.type === "transcript") {
      this.pending.get(data.id)?.resolve({ text: data.text, ms: data.ms })
      this.pending.delete(data.id)
    }
  }

  update(patch) {
    this.state = { ...this.state, stt: { ...this.state.stt, ...patch } }
    this.listeners.forEach((listener) => listener(this.state))
  }

  subscribe(listener) {
    this.listeners.add(listener)
    listener(this.state)
    return () => this.listeners.delete(listener)
  }

  // ── speech-to-text ─────────────────────────────────────────────────────────

  loadStt() {
    if (this.state.stt.status === "loading" || this.state.stt.status === "ready") return
    this.update({ status: "loading", error: "" })
    this.ensureWorker().postMessage({ type: "load" })
  }

  // 16 kHz mono Float32Array -> { text, ms }. Pieces are transcribed in the order sent.
  transcribe(audio) {
    if (!audio?.length) return Promise.resolve({ text: "", ms: 0 })
    const id = ++nextRequestId
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ensureWorker().postMessage({ type: "transcribe", id, audio }, [audio.buffer])
    })
  }

  // ── playing the tutor's voice ──────────────────────────────────────────────

  // Call from a tap: browsers (iPad especially) only allow sound after a gesture.
  unlockAudio() {
    if (!this.audioContext) {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext
      this.audioContext = new AudioContextClass()
    }
    this.audioContext.resume?.().catch(() => {})
  }

  // Plays audio that streams in piece by piece, gap-free and in order:
  //   const s = speech.startSpeech({ onStart }); s.addAudio(samples, 24000); ...; s.end(); await s.done
  // `lead` = seconds of buffer before the first sound (absorbs network jitter).
  // s.endsInMs() = how long until everything added so far has played.
  startSpeech({ onStart, lead = 0.12 } = {}) {
    this.stopSpeaking()
    this.unlockAudio()
    const context = this.audioContext
    const playback = {
      sources: new Set(),
      playHead: 0,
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
      const allPlayed = playback.ended && playback.sources.size === 0
      if (playback.stopped || allPlayed) {
        resolved = true
        clearTimeout(playback.watchdog)
        if (this.playback === playback) this.playback = null
        resolveDone()
        return
      }
      if (playback.ended && !playback.watchdog) {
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
      addAudio: (samples, sampleRate) => {
        if (playback.stopped || playback.ended) return
        onAudio(samples, sampleRate)
      },
      end: () => {
        playback.ended = true
        finishIfDone()
      },
      endsInMs: () => Math.max(0, (playback.playHead - context.currentTime) * 1000),
      done,
    }
  }

  stopSpeaking() {
    const playback = this.playback
    if (!playback) return
    playback.stopped = true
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

// Base64 16-bit little-endian PCM (gpt-realtime, 24 kHz) -> Float32 samples for Web Audio.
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
