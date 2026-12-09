// Gemini Live voice conversation for the Voice tab ("live" mode with
// VOICE_LIVE_MODEL=gemini-3.8-live). Same interface as LiveConversation (GPT-Live).
//
//   browser --POST--> /api/questions/[id]/voice/live/session --> Django mints a ONE-USE token
//            with the model and the whole config (instructions + answer key, voice, tool) locked in
//   browser <== WebSocket (BidiGenerateContentConstrained?access_token=...) ==> Gemini Live
//            mic: 16 kHz 16-bit PCM up;  speech: 24 kHz 16-bit PCM down;  JSON messages
//
// Gemini asks its own probing questions and calls end_exercise when the student
// has got it (or is out of questions); the tool's result tells it to say the
// closing line, then the call ends. Google closes the session when the token
// expires (VOICE_LIVE_MAX_SECONDS): the hard time limit.
// https://ai.google.dev/gemini-api/docs/live

const MIC_RATE = 16000
const SPEECH_RATE = 24000
const MIC_CHUNK_SAMPLES = 640 // 40 ms per message
const CLOSE_QUIET_MS = 1600 // after the closing line: transcript quiet this long...
const CLOSE_SILENT_MS = 900 // ...and the speaker silent this long -> close
const CLOSE_MAX_WAIT_MS = 20000
const SPEAKING_LEVEL = 0.02
const END_TOOL = "end_exercise"

const CLOSING_LINE = {
  resolved:
    "The exercise has ended: the student has got it. Now, in one or two short sentences, confirm that and name the " +
    "key idea they explained well. No question. Then stop talking.",
  wrap_up:
    "The exercise has ended. Now, in two short sentences, acknowledge what the student got right, then plainly " +
    "state the key idea they were missing. No question. Then stop talking.",
}

// Runs in the audio thread: hands each block of microphone samples to the page.
const CAPTURE_WORKLET = `
class MicCapture extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0] && inputs[0][0]
    if (channel) this.port.postMessage(channel.slice(0))
    return true
  }
}
registerProcessor("mic-capture", MicCapture)
`

function createId() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`
}

function int16ToBase64(samples) {
  const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength)
  let binary = ""
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000))
  }
  return btoa(binary)
}

function base64ToFloat32(base64) {
  const binary = atob(base64)
  const samples = new Float32Array(binary.length >> 1)
  for (let i = 0; i < samples.length; i += 1) {
    let value = binary.charCodeAt(2 * i) | (binary.charCodeAt(2 * i + 1) << 8)
    if (value >= 0x8000) value -= 0x10000
    samples[i] = value / 32768
  }
  return samples
}

export function geminiLiveSupport() {
  if (typeof window === "undefined") return { supported: false, insecure: false }
  const insecure = window.isSecureContext === false
  const AudioContextClass = window.AudioContext || window.webkitAudioContext
  const supported = Boolean(
    window.WebSocket && AudioContextClass?.prototype && "audioWorklet" in AudioContextClass.prototype && navigator.mediaDevices?.getUserMedia
  )
  return { supported: supported && !insecure, insecure }
}

export class GeminiLiveConversation {
  /** Same options and callbacks as LiveConversation (liveSession.js). */
  constructor({ questionId, onMessages, onStatus, onLevels, onEnded, onError, onDebug }) {
    this.debug = onDebug || (() => {})
    this.questionId = questionId
    this.onMessages = onMessages || (() => {})
    this.onStatus = onStatus || (() => {})
    this.onLevels = onLevels || (() => {})
    this.onEnded = onEnded || (() => {})
    this.onError = onError || (() => {})

    this.engine = "gemini"
    this.messages = []
    this.status = "idle"
    this.sessionId = ""
    this.tokens = { text_in: 0, audio_in: 0, text_out: 0, audio_out: 0 }
    this.outcome = null // resolved | wrap_up | limit | user | error
    this.ending = false
    this.micOpen = false
    this.micBuffer = []
    this.micBuffered = 0
    this.sources = new Set()
    this.playHead = 0
    this.lastTutorDeltaAt = 0
    this.lastSpeakerSoundAt = 0
    this.speakerEverHeard = false
    this.timers = new Set()
    this.closing = false
    this.finished = false
  }

  // ── lifecycle ──────────────────────────────────────────────────────────────

  // Call from a click handler (microphone + audio playback need a user gesture).
  async start() {
    this.setStatus("connecting")
    try {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext
      this.audioContext = new AudioContextClass()
      this.audioContext.resume?.().catch(() => {})
      // The tutor's voice: output -> speakers, and -> an analyser for the orb.
      this.output = this.audioContext.createGain()
      this.output.connect(this.audioContext.destination)
      this.speakerAnalyser = this.makeAnalyser(this.output)

      const microphone = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      })
      if (this.finished) {
        microphone.getTracks().forEach((track) => track.stop())
        return
      }
      this.microphone = microphone
      const workletUrl = URL.createObjectURL(new Blob([CAPTURE_WORKLET], { type: "application/javascript" }))
      try {
        await this.audioContext.audioWorklet.addModule(workletUrl)
      } finally {
        URL.revokeObjectURL(workletUrl)
      }
      const source = this.audioContext.createMediaStreamSource(microphone)
      this.micAnalyser = this.makeAnalyser(source)
      this.capture = new AudioWorkletNode(this.audioContext, "mic-capture")
      this.capture.port.onmessage = ({ data }) => this.onMicSamples(data)
      source.connect(this.capture) // not connected to the speakers: no echo

      const response = await fetch(`/api/questions/${this.questionId}/voice/live/session`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({}),
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(data.detail || `Could not start the voice session (HTTP ${response.status}).`)
      if (this.finished) return
      if (!data.token || !data.ws_url) throw new Error("This server is not set up for Gemini Live.")
      this.sessionId = data.session_id || ""
      this.model = data.model
      this.maxSeconds = Number(data.max_seconds) || 240

      const socket = new WebSocket(`${data.ws_url}?access_token=${encodeURIComponent(data.token)}`)
      socket.binaryType = "arraybuffer"
      this.socket = socket
      socket.onopen = () => {
        // Everything else (instructions, voice, tool) is locked into the token.
        this.send({ setup: { model: `models/${this.model}` } })
      }
      socket.onmessage = (event) => {
        let message
        try {
          const text = typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data)
          message = JSON.parse(text)
        } catch {
          return
        }
        this.debug("event", message)
        this.handleMessage(message)
      }
      socket.onclose = (event) => {
        if (this.finished) return
        if (/expired/i.test(event.reason || "")) {
          this.outcome = this.outcome || "limit" // Google closed it at the time limit
          this.finalize({ reason: "limit" })
          return
        }
        if (!this.closing && !this.ending && !this.startedAt) {
          this.fail(event.reason ? `The voice session could not start: ${event.reason}` : "The voice session could not start.")
          return
        }
        this.finalize({ reason: this.closing || this.ending ? "close_requested" : "connection_lost" })
      }
      this.levelTimer = setInterval(() => this.sampleLevels(), 100)
    } catch (error) {
      const name = error?.name || ""
      const message =
        name === "NotAllowedError"
          ? "Microphone access was blocked. Allow the microphone for this site and try again."
          : name === "NotFoundError"
            ? "No microphone was found."
            : error?.message || "Could not start the voice session."
      this.fail(message)
    }
  }

  started() {
    if (this.startedAt) return
    this.startedAt = Date.now()
    this.micOpen = true
    this.setStatus("listening")
    // Client-side cap (Google also closes the session when the token expires).
    this.later(() => {
      this.outcome = this.outcome || "limit"
      this.requestClose()
    }, this.maxSeconds * 1000)
  }

  end(outcome = "user") {
    if (this.finished || this.closing) return
    this.outcome = this.outcome || outcome
    this.requestClose()
  }

  requestClose() {
    if (this.finished || this.closing) return
    this.closing = true
    this.setStatus("ending")
    this.finalize({ reason: this.outcome === "user" ? "user" : "close_requested" })
  }

  finalize({ reason }) {
    if (this.finished) return
    this.finished = true
    this.clearTimers()
    clearInterval(this.levelTimer)
    const seconds = this.startedAt ? (Date.now() - this.startedAt) / 1000 : 0
    if (this.sessionId) {
      fetch(`/api/questions/${this.questionId}/voice/live/usage`, {
        method: "POST",
        credentials: "include",
        keepalive: true,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session_id: this.sessionId, seconds, reason: String(reason || ""), tokens: this.tokens }),
      }).catch(() => {})
    }
    this.releaseMedia()
    this.setStatus(this.outcome === "error" ? "error" : "ended")
    this.onEnded({ reason, outcome: this.outcome || "user", usage: { seconds } })
  }

  fail(message) {
    if (this.finished) return
    this.outcome = "error"
    this.onError(message)
    this.finalize({ reason: "error" })
  }

  releaseMedia() {
    this.micOpen = false
    this.microphone?.getTracks().forEach((track) => track.stop())
    try {
      this.capture?.port && (this.capture.port.onmessage = null)
      this.capture?.disconnect()
    } catch {
      // ignore
    }
    try {
      if (this.socket && this.socket.readyState <= 1) this.socket.close(1000, "done")
    } catch {
      // ignore
    }
    this.stopPlayback()
    this.audioContext?.close?.().catch(() => {})
    this.onLevels({ mic: 0, speaker: 0 })
  }

  send(message) {
    if (this.socket?.readyState !== 1) return false
    try {
      this.socket.send(JSON.stringify(message))
      return true
    } catch {
      return false
    }
  }

  // ── microphone → Gemini (16 kHz 16-bit PCM) ───────────────────────────────

  onMicSamples(samples) {
    if (!this.micOpen || this.ending || this.closing) return
    const ratio = this.audioContext.sampleRate / MIC_RATE
    // Averaging downsampler (e.g. 48 kHz -> 16 kHz); keeps the fractional position between blocks.
    let position = this.micPosition || 0
    while (position + ratio <= samples.length) {
      const start = Math.floor(position)
      const end = Math.max(start + 1, Math.floor(position + ratio))
      let sum = 0
      for (let i = start; i < end; i += 1) sum += samples[i]
      this.micBuffer.push(sum / (end - start))
      position += ratio
    }
    this.micPosition = position - samples.length
    if (this.micBuffer.length < MIC_CHUNK_SAMPLES) return
    const pcm = new Int16Array(this.micBuffer.length)
    for (let i = 0; i < pcm.length; i += 1) {
      const value = Math.max(-1, Math.min(1, this.micBuffer[i]))
      pcm[i] = value < 0 ? value * 0x8000 : value * 0x7fff
    }
    this.micBuffer = []
    this.send({ realtimeInput: { audio: { data: int16ToBase64(pcm), mimeType: `audio/pcm;rate=${MIC_RATE}` } } })
  }

  // ── Gemini → page ──────────────────────────────────────────────────────────

  handleMessage(message) {
    if (message.setupComplete) {
      this.started()
      return
    }
    if (message.usageMetadata) this.addUsage(message.usageMetadata)
    if (message.toolCall) this.handleToolCall(message.toolCall)
    const content = message.serverContent
    if (!content) return
    if (content.interrupted) {
      // The student talked over the tutor: stop its voice at once.
      this.stopPlayback()
      if (!this.ending && !this.closing) this.setStatus("listening")
    }
    if (content.inputTranscription?.text) this.addText("student", content.inputTranscription.text)
    if (content.outputTranscription?.text) {
      this.addText("tutor", content.outputTranscription.text)
      this.lastTutorDeltaAt = Date.now()
    }
    for (const part of content.modelTurn?.parts || []) {
      if (part.inlineData?.data) this.play(part.inlineData.data)
    }
  }

  // The tutor's words since the student last spoke.
  tutorTurnText() {
    const last = this.messages[this.messages.length - 1]
    return last?.role === "tutor" ? last.text : ""
  }

  handleToolCall(toolCall) {
    for (const call of toolCall.functionCalls || []) {
      if (call.name !== END_TOOL) continue
      const outcome = call.args?.outcome === "wrap_up" ? "wrap_up" : "resolved"
      if (outcome === "resolved" && this.tutorTurnText().includes("?")) {
        // It has just asked the student a question: never end before they can answer.
        this.send({
          toolResponse: {
            functionResponses: [
              {
                id: call.id,
                name: call.name,
                response: { result: "Not ended: you just asked the student a question. Say nothing more and wait for their answer." },
              },
            ],
          },
        })
        continue
      }
      // The tool's result tells Gemini to say the closing line now.
      this.send({
        toolResponse: { functionResponses: [{ id: call.id, name: call.name, response: { result: CLOSING_LINE[outcome] } }] },
      })
      if (this.ending || this.closing || this.finished) continue
      this.ending = true
      this.outcome = outcome
      this.closingSentAt = Date.now()
      this.micOpen = false // nothing the student says now can start another turn
      this.closeAfterClosingLine()
    }
  }

  addUsage(usage) {
    const add = (key, value) => {
      this.tokens[key] += Number(value) || 0
    }
    for (const detail of usage.promptTokensDetails || []) add(detail.modality === "AUDIO" ? "audio_in" : "text_in", detail.tokenCount)
    for (const detail of usage.responseTokensDetails || []) add(detail.modality === "AUDIO" ? "audio_out" : "text_out", detail.tokenCount)
    add("text_out", usage.thoughtsTokenCount) // thinking is billed as output
  }

  addText(role, text) {
    const last = this.messages[this.messages.length - 1]
    if (last && last.role === role) {
      this.messages = [...this.messages.slice(0, -1), { ...last, text: last.text + text }]
    } else {
      this.messages = [...this.messages, { id: createId(), role, text }]
    }
    this.onMessages(this.messages.filter((m) => m.text.trim()).map((m) => ({ ...m, text: m.text.trim() })))
  }

  // Gap-free playback of the streamed 24 kHz speech.
  play(base64) {
    if (this.finished || !this.audioContext) return
    const samples = base64ToFloat32(base64)
    if (!samples.length) return
    const context = this.audioContext
    const buffer = context.createBuffer(1, samples.length, SPEECH_RATE)
    buffer.copyToChannel(samples, 0)
    const source = context.createBufferSource()
    source.buffer = buffer
    source.connect(this.output)
    const startAt = Math.max(context.currentTime + 0.05, this.playHead)
    source.start(startAt)
    this.playHead = startAt + buffer.duration
    this.sources.add(source)
    source.onended = () => {
      this.sources.delete(source)
      if (!this.sources.size && !this.ending && !this.closing && !this.finished) this.setStatus("listening")
    }
    if (!this.closing) this.setStatus("speaking")
  }

  stopPlayback() {
    this.sources.forEach((source) => {
      try {
        source.stop()
      } catch {
        // already ended
      }
    })
    this.sources.clear()
    this.playHead = 0
  }

  // Let Gemini finish the closing line, then close.
  closeAfterClosingLine() {
    this.setStatus("speaking")
    const sentAt = this.closingSentAt
    const deadline = sentAt + CLOSE_MAX_WAIT_MS
    const check = () => {
      if (this.finished || this.closing) return
      const now = Date.now()
      const spoke = this.lastTutorDeltaAt > sentAt || this.lastSpeakerSoundAt > sentAt
      const transcriptQuiet = now - this.lastTutorDeltaAt >= CLOSE_QUIET_MS
      const playing = this.sources.size > 0
      const speakerSilent = now - this.lastSpeakerSoundAt >= CLOSE_SILENT_MS
      if ((spoke && transcriptQuiet && !playing && speakerSilent) || now >= deadline) {
        this.requestClose()
        return
      }
      this.later(check, 200)
    }
    this.later(check, 600)
  }

  // ── levels ─────────────────────────────────────────────────────────────────

  makeAnalyser(node) {
    try {
      const analyser = this.audioContext.createAnalyser()
      analyser.fftSize = 512
      node.connect(analyser)
      return { analyser, buffer: new Float32Array(analyser.fftSize) }
    } catch {
      return null
    }
  }

  level(entry) {
    if (!entry) return 0
    entry.analyser.getFloatTimeDomainData(entry.buffer)
    let sum = 0
    for (let i = 0; i < entry.buffer.length; i += 1) sum += entry.buffer[i] * entry.buffer[i]
    return Math.sqrt(sum / entry.buffer.length)
  }

  sampleLevels() {
    const mic = this.level(this.micAnalyser)
    const speaker = this.level(this.speakerAnalyser)
    if (speaker > SPEAKING_LEVEL) {
      this.lastSpeakerSoundAt = Date.now()
      this.speakerEverHeard = true
    }
    this.onLevels({ mic: Math.min(1, mic * 6), speaker: Math.min(1, speaker * 6) })
  }

  // ── helpers ────────────────────────────────────────────────────────────────

  elapsedSeconds() {
    return this.startedAt ? Math.floor((Date.now() - this.startedAt) / 1000) : 0
  }

  setStatus(status) {
    if (this.status === status) return
    this.status = status
    this.onStatus(status)
  }

  later(fn, ms) {
    const id = setTimeout(() => {
      this.timers.delete(id)
      fn()
    }, ms)
    this.timers.add(id)
    return id
  }

  clearTimers() {
    this.timers.forEach((id) => clearTimeout(id))
    this.timers.clear()
  }
}
