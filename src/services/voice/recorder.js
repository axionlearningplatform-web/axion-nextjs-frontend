// Records one spoken answer for accurate server-side transcription
// (Voice tab, chat mode, VOICE_STT=openai).
//
// One start() = one student turn. The turn ends by itself after `silenceMs`
// of quiet once the student has spoken, at `maxSeconds`, or on finish().
// Speech/silence is detected locally from the microphone level (no cost).
// The microphone stays open between turns of the same conversation (so the
// next turn can start without another tap or permission prompt); close()
// releases it.

export const DEFAULT_SILENCE_MS = 2000
const TICK_MS = 50
const MIN_SPEECH_MS = 200 // this much voiced audio counts as "the student spoke"
const CALIBRATION_MS = 300

const MIME_CANDIDATES = ["audio/webm;codecs=opus", "audio/mp4", "audio/webm", "audio/ogg;codecs=opus"]

export function recorderSupport() {
  if (typeof window === "undefined") return { supported: false, insecure: false }
  const insecure = window.isSecureContext === false
  const supported = Boolean(navigator.mediaDevices?.getUserMedia && window.MediaRecorder)
  return { supported: supported && !insecure, insecure }
}

function pickMimeType() {
  if (typeof MediaRecorder.isTypeSupported !== "function") return ""
  return MIME_CANDIDATES.find((type) => MediaRecorder.isTypeSupported(type)) || ""
}

export class VoiceRecorder {
  constructor({ maxSeconds = 60, silenceMs = DEFAULT_SILENCE_MS, onUpdate, onEnd, onError }) {
    this.maxMs = Math.max(5, Number(maxSeconds) || 60) * 1000
    this.silenceMs = silenceMs
    this.onUpdate = onUpdate || (() => {})
    this.onEnd = onEnd || (() => {})
    this.onError = onError || (() => {})
    this.state = "idle" // idle | starting | recording | stopping
    this.turn = 0
  }

  get active() {
    return this.state !== "idle"
  }

  async open() {
    if (this.stream?.getAudioTracks().some((track) => track.readyState === "live")) return
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    })
    const AudioContextClass = window.AudioContext || window.webkitAudioContext
    if (AudioContextClass) {
      this.audioContext?.close?.().catch(() => {})
      this.audioContext = new AudioContextClass()
      const source = this.audioContext.createMediaStreamSource(this.stream)
      this.analyser = this.audioContext.createAnalyser()
      this.analyser.fftSize = 1024
      source.connect(this.analyser)
      this.buffer = new Float32Array(this.analyser.fftSize)
    }
  }

  // Call from a tap the first time (microphone permission + audio unlock).
  async start() {
    if (this.state !== "idle") return false
    this.state = "starting"
    const turn = ++this.turn
    try {
      await this.open()
    } catch (error) {
      this.state = "idle"
      const name = error?.name || ""
      this.onError({
        code: name === "NotAllowedError" ? "not-allowed" : name === "NotFoundError" ? "no-mic" : "start-failed",
        message:
          name === "NotAllowedError"
            ? "Microphone access was blocked. Allow the microphone for this site, or type instead."
            : name === "NotFoundError"
              ? "No microphone was found. Connect one, or type instead."
              : "The microphone could not start. Type instead.",
      })
      return false
    }
    if (turn !== this.turn || this.state !== "starting") return false // cancelled while opening
    this.audioContext?.resume?.().catch(() => {})

    this.mimeType = pickMimeType()
    try {
      this.mediaRecorder = this.mimeType
        ? new MediaRecorder(this.stream, { mimeType: this.mimeType, audioBitsPerSecond: 32000 })
        : new MediaRecorder(this.stream)
    } catch {
      this.mediaRecorder = new MediaRecorder(this.stream)
    }
    this.mimeType = this.mediaRecorder.mimeType || this.mimeType || "audio/webm"
    this.chunks = []
    this.mediaRecorder.ondataavailable = (event) => {
      if (event.data?.size) this.chunks.push(event.data)
    }
    this.mediaRecorder.onstop = () => this.deliver(turn)
    this.mediaRecorder.start(250)

    this.state = "recording"
    this.startedAt = Date.now()
    this.lastVoiceAt = this.startedAt
    this.speechMs = 0
    this.noiseFloor = null
    this.calibration = []
    this.ticker = setInterval(() => this.tick(), TICK_MS)
    return true
  }

  level() {
    if (!this.analyser) return 0
    this.analyser.getFloatTimeDomainData(this.buffer)
    let sum = 0
    for (let i = 0; i < this.buffer.length; i += 1) sum += this.buffer[i] * this.buffer[i]
    return Math.sqrt(sum / this.buffer.length)
  }

  tick() {
    if (this.state !== "recording") return
    const now = Date.now()
    const elapsed = now - this.startedAt
    const rms = this.level()

    // Learn the room's background level first, then follow it downwards.
    if (elapsed < CALIBRATION_MS) {
      this.calibration.push(rms)
    } else if (this.noiseFloor === null) {
      const sorted = [...this.calibration].sort((a, b) => a - b)
      this.noiseFloor = sorted[Math.floor(sorted.length / 2)] || 0.002
    } else if (rms < this.noiseFloor) {
      this.noiseFloor = rms
    }
    const threshold = Math.max(0.006, (this.noiseFloor ?? 0.002) * 2.5)
    const speaking = this.noiseFloor !== null && rms > threshold
    if (speaking) {
      this.speechMs += TICK_MS
      this.lastVoiceAt = now
    }
    const heardSpeech = this.speechMs >= MIN_SPEECH_MS

    this.onUpdate({
      level: Math.min(1, rms * 10),
      speaking,
      heardSpeech,
      elapsedMs: elapsed,
      remainingMs: Math.max(0, this.maxMs - elapsed),
    })

    if (elapsed >= this.maxMs) this.finish("time")
    else if (heardSpeech && now - this.lastVoiceAt >= this.silenceMs) this.finish("silence")
  }

  // End the turn and deliver the recording.
  finish(reason = "done") {
    if (this.state !== "recording") return
    this.state = "stopping"
    this.reason = reason
    clearInterval(this.ticker)
    try {
      this.mediaRecorder.stop() // -> onstop -> deliver
    } catch {
      this.deliver(this.turn)
    }
  }

  deliver(turn) {
    if (turn !== this.turn || this.state !== "stopping") return
    this.state = "idle"
    const blob = new Blob(this.chunks || [], { type: (this.mimeType || "audio/webm").split(";")[0] })
    this.chunks = []
    this.onEnd({
      blob,
      mimeType: blob.type,
      reason: this.reason || "done",
      heardSpeech: this.speechMs >= MIN_SPEECH_MS,
      durationMs: Date.now() - this.startedAt,
    })
  }

  // Stop without a recording; onEnd fires asynchronously with reason "cancelled".
  cancel() {
    if (this.state === "idle") return
    this.discard()
    setTimeout(() => this.onEnd({ blob: null, reason: "cancelled", heardSpeech: false, durationMs: 0 }), 0)
  }

  discard() {
    this.turn += 1 // invalidates any pending onstop / open
    this.state = "idle"
    clearInterval(this.ticker)
    if (this.mediaRecorder && this.mediaRecorder.state !== "inactive") {
      this.mediaRecorder.onstop = null
      try {
        this.mediaRecorder.stop()
      } catch {
        // already stopped
      }
    }
    this.chunks = []
  }

  // Release the microphone (conversation over, tab hidden, unmount).
  close() {
    this.discard()
    this.stream?.getTracks().forEach((track) => track.stop())
    this.stream = null
    this.audioContext?.close?.().catch(() => {})
    this.audioContext = null
    this.analyser = null
  }
}

export function recordingFileName(mimeType) {
  const type = String(mimeType || "").split(";")[0]
  if (type.includes("mp4") || type.includes("aac")) return "answer.mp4"
  if (type.includes("ogg")) return "answer.ogg"
  if (type.includes("wav")) return "answer.wav"
  return "answer.webm"
}
