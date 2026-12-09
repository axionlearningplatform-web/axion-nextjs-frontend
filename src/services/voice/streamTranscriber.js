// Streaming, on-device speech-to-text for the Voice tab, chat mode. Free: nothing
// leaves the student's device.
//
//   mic -> AudioWorklet -> 16 kHz -> voice activity -> pieces of speech -> Moonshine (worker)
//
// Instead of transcribing the whole answer after the student stops, the answer is
// cut at every natural pause (a breath, a comma) and each piece is transcribed in
// the background while they keep talking (~0.2-0.3 s per piece). When they say
// their last word, everything before it is already written; only the last piece
// is left, and that is done before the pause that ends the turn is over.
//
// Events:
//   onPause({ text })   the student paused and everything so far is transcribed:
//                       the tutor can start drafting a reply (they may carry on)
//   onSpeech()          they started talking again after a pause
//   onTurnEnd({ text, reason })  the turn is over (a long enough pause, a tap, or the time limit)
//   onResume()          after the turn ended, they started talking again (before the
//                       tutor's voice): the turn can be continued with resumeTurn()
//   onUpdate({ text, level, speaking, heard, remainingMs })   for the screen
//
// The pause that ends a turn depends on what was said: a sentence that trails off
// ("...and", "so the", "equals", "um") gets longer to carry on. All timing is
// measured in audio time (samples), not timers, so it cannot drift.

import { getLocalSpeech } from "./localSpeech"

const RATE = 16000
const FRAME = 320 // 20 ms
const FRAME_MS = (FRAME / RATE) * 1000
const CALIBRATION_MS = 400
const MAX_NOISE_FLOOR = 0.008 // speech is ~0.02-0.2; a floor above this is someone talking
const PRE_PAD_MS = 300 // audio kept before a piece starts (the first consonant is quiet)
const CLOSE_SILENCE_MS = 250 // a pause this long closes a piece and transcribes it
const TAIL_MS = 600 // each piece ends with this much quiet after the last sound (Moonshine drops the last word without it)
const MIN_VOICED_MS = 100 // shorter pieces are clicks or breaths: not transcribed
const MAX_PIECE_MS = 15000 // a piece is cut at the next dip after this (Moonshine works best on short pieces)
const HARD_PIECE_MS = 20000
const MIN_SPEECH_MS = 240 // total voice before a pause can end the turn
const END_SILENCE_MS = 700
const END_SILENCE_UNFINISHED_MS = 1500
const RESUMED_EXTRA_MS = 250 // after carrying on once, they get a little longer (a false end only costs an "mm-hm")
const RESUME_ONSET_MS = 240 // after the turn: this much voice in a row = carrying on (not a cough)
// Live captions: while a piece is still being spoken, what has been said of it so far is
// transcribed now and then (only when Moonshine is idle, so finished pieces never wait
// long). These guesses are only shown; the tutor only ever gets finished pieces.
const INTERIM_MIN_MS = 500
const INTERIM_EVERY_MS = 600
const INTERIM_MAX_MS = 10000 // longer pieces get no more guesses (each would be slow)
const INTERIM_TAIL_MS = 300

// A turn that ends on one of these words has not finished.
const CONTINUES = new Set(
  (
    "and so but or because cause then than which that who where when while if as the a an of to for with by from " +
    "into onto is are was were be been equals equal plus minus times over divided multiplied um uh er erm like " +
    "means gives get gets got it its i we you they this these those my your our their what how why also therefore " +
    "thus hence since until unless whereas although though at in on per let lets let's would will can could should"
  ).split(" ")
)

const CAPTURE_WORKLET = `
class MicCapture extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0] && inputs[0][0]
    if (channel) this.port.postMessage(channel.slice(0))
    return true
  }
}
registerProcessor("axion-stream-transcriber", MicCapture)
`

export function streamTranscriberSupport() {
  if (typeof window === "undefined") return { supported: false, insecure: false }
  const insecure = window.isSecureContext === false
  const AudioContextClass = window.AudioContext || window.webkitAudioContext
  const supported = Boolean(
    window.Worker &&
      window.WebAssembly &&
      AudioContextClass?.prototype &&
      "audioWorklet" in AudioContextClass.prototype &&
      navigator.mediaDevices?.getUserMedia
  )
  return { supported: supported && !insecure, insecure }
}

// How long a pause ends the turn, given what has been said so far (ms).
export function endSilenceMs(text, { resumed = false } = {}) {
  const trimmed = String(text || "").trim()
  const words = trimmed.toLowerCase().replace(/[’]/g, "'").match(/[a-z0-9']+/g) || []
  const last = words[words.length - 1] || ""
  // Moonshine often puts a full stop at the end of every piece, so a full stop
  // means little; a trailing word or comma clearly means "not finished".
  const unfinished = CONTINUES.has(last) || /[,:;\-–—]$/.test(trimmed)
  return (unfinished ? END_SILENCE_UNFINISHED_MS : END_SILENCE_MS) + (resumed ? RESUMED_EXTRA_MS : 0)
}

function joinText(parts) {
  return parts
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim()
}

// Very quiet noise (silence that still sounds like a room) to pad the end of a piece.
function quietTail(samples) {
  const tail = new Float32Array(samples)
  for (let i = 0; i < tail.length; i += 1) tail[i] = (Math.random() - 0.5) * 2e-4
  return tail
}

export class StreamTranscriber {
  constructor({ maxTurnSeconds = 60, speech = getLocalSpeech(), onUpdate, onPause, onSpeech, onTurnEnd, onResume, onError }) {
    this.speech = speech
    this.maxTurnMs = Math.max(5, Number(maxTurnSeconds) || 60) * 1000
    this.onUpdate = onUpdate || (() => {})
    this.onPause = onPause || (() => {})
    this.onSpeech = onSpeech || (() => {})
    this.onTurnEnd = onTurnEnd || (() => {})
    this.onResume = onResume || (() => {})
    this.onError = onError || (() => {})

    this.mode = "off" // off | listening | watching
    this.closed = false
    this.ready = false
    this.noiseFloor = null
    this.calibration = []
    this.frame = new Float32Array(FRAME)
    this.frameFill = 0
    this.resamplePosition = 0
    this.preroll = []
    this.suppressFrames = 0
    this.turnId = 0
    this.busy = 0 // transcriptions in flight (finished pieces and live guesses)
    this.resetTurn()
  }

  resetTurn() {
    this.turnId += 1
    this.pieces = [] // { text, done } in spoken order
    this.piece = null // the piece being recorded: { frames, voicedMs, silentMs, ms, interim, interimAt }
    this.speechMs = 0
    this.silenceMs = 0
    this.turnMs = 0
    this.resumed = false
    this.voicedRunMs = 0
    this.lastPauseText = null
    this.ending = null
  }

  // ── set-up ─────────────────────────────────────────────────────────────────

  // First call from a tap (microphone permission + audio). The speech model loads meanwhile.
  async open() {
    if (this.closed) return false
    if (this.ready) return true
    this.speech.loadStt()
    if (!this.opening) this.opening = this.openOnce()
    try {
      await this.opening
      this.ready = true
      return true
    } finally {
      this.opening = null
    }
  }

  async openOnce() {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext
    this.audioContext = new AudioContextClass()
    this.audioContext.resume?.().catch(() => {})
    const microphone = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    })
    if (this.closed) {
      microphone.getTracks().forEach((track) => track.stop())
      throw new Error("closed")
    }
    this.microphone = microphone
    const url = URL.createObjectURL(new Blob([CAPTURE_WORKLET], { type: "application/javascript" }))
    try {
      await this.audioContext.audioWorklet.addModule(url)
    } finally {
      URL.revokeObjectURL(url)
    }
    const source = this.audioContext.createMediaStreamSource(microphone)
    this.capture = new AudioWorkletNode(this.audioContext, "axion-stream-transcriber")
    this.capture.port.onmessage = ({ data }) => this.onMicSamples(data)
    source.connect(this.capture) // never to the speakers
    this.inputRate = this.audioContext.sampleRate
  }

  // ── turns ──────────────────────────────────────────────────────────────────

  startTurn() {
    if (this.closed) return
    this.resetTurn()
    this.mode = "listening"
    this.emitUpdate(0)
  }

  // Carry on the same turn (the student kept talking after it ended).
  resumeTurn() {
    if (this.closed) return
    this.mode = "listening"
    this.resumed = true
    this.ending = null
    this.silenceMs = 0
    this.lastPauseText = null
    this.emitUpdate(0)
  }

  // The student taps to finish: transcribe what is left now.
  finishTurn(reason = "done") {
    if (this.mode !== "listening") return
    if (this.piece) this.closePiece()
    this.endTurn(reason, { force: true })
  }

  // Stop listening (the tutor is speaking, the student is typing, or the conversation ended).
  pause() {
    this.mode = "off"
    this.piece = null
    this.ending = null
  }

  // Ignore the microphone for a moment (the tutor's short acknowledgement is playing).
  suppress(ms) {
    this.suppressFrames = Math.max(this.suppressFrames, Math.ceil(ms / FRAME_MS))
  }

  text() {
    return joinText(this.pieces.map((piece) => piece.text))
  }

  // For the screen: finished text, plus live guesses for what is still being said.
  liveText() {
    return joinText([
      ...this.pieces.map((piece) => (piece.done ? piece.text : piece.interim)),
      this.piece?.interim,
    ])
  }

  pendingPieces() {
    return this.pieces.filter((piece) => !piece.done).length
  }

  close() {
    this.closed = true
    this.mode = "off"
    this.microphone?.getTracks().forEach((track) => track.stop())
    this.microphone = null
    if (this.capture) this.capture.port.onmessage = null
    this.audioContext?.close?.().catch(() => {})
    this.audioContext = null
  }

  // ── audio ──────────────────────────────────────────────────────────────────

  onMicSamples(samples) {
    if (this.closed || !this.inputRate) return
    // Resample to 16 kHz: averaging when shrinking (acts as a low-pass), linear when growing.
    const ratio = this.inputRate / RATE
    let position = this.resamplePosition
    const push = (value) => {
      this.frame[this.frameFill] = value
      this.frameFill += 1
      if (this.frameFill === FRAME) {
        const frame = this.frame
        this.frame = new Float32Array(FRAME)
        this.frameFill = 0
        this.onFrame(frame)
      }
    }
    if (ratio >= 1) {
      while (position + ratio <= samples.length) {
        const start = Math.max(0, Math.floor(position))
        const end = Math.max(start + 1, Math.floor(position + ratio))
        let sum = 0
        for (let i = start; i < end; i += 1) sum += samples[i]
        push(sum / (end - start))
        position += ratio
      }
    } else {
      while (position < samples.length - 1) {
        const index = Math.floor(position)
        const fraction = position - index
        const before = index < 0 ? this.lastInputSample ?? samples[0] : samples[index]
        push(before * (1 - fraction) + samples[index + 1] * fraction)
        position += ratio
      }
    }
    this.resamplePosition = position - samples.length
    this.lastInputSample = samples[samples.length - 1]
  }

  onFrame(frame) {
    let sum = 0
    for (let i = 0; i < frame.length; i += 1) sum += frame[i] * frame[i]
    const rms = Math.sqrt(sum / frame.length)

    // Learn the room's background level, then follow it down (and up only slowly: speech would raise it).
    if (this.noiseFloor === null) {
      this.calibration.push(rms)
      if (this.calibration.length * FRAME_MS >= CALIBRATION_MS) {
        // A low percentile with a ceiling: correct even if the student is already talking.
        const sorted = [...this.calibration].sort((a, b) => a - b)
        this.noiseFloor = Math.min(sorted[Math.floor(sorted.length * 0.2)] || 0.002, MAX_NOISE_FLOOR)
      }
      this.keepPreroll(frame)
      return
    }
    if (rms < this.noiseFloor) this.noiseFloor = rms
    else this.noiseFloor = Math.min(MAX_NOISE_FLOOR, this.noiseFloor + (rms - this.noiseFloor) * 0.0005)

    // While the tutor's acknowledgement plays, no new piece starts (its echo is not the
    // student). The audio is still kept, so a student who starts talking over it keeps
    // their first syllables (the piece starts with the last PRE_PAD_MS).
    const suppressed = this.suppressFrames > 0
    if (suppressed) this.suppressFrames -= 1
    const on = Math.max(0.004, this.noiseFloor * 3)
    const off = Math.max(0.002, this.noiseFloor * 1.6)

    if (this.mode === "off") {
      this.keepPreroll(frame)
      return
    }

    // Pieces of speech: open on a clear sound, close after a short pause.
    if (this.piece) {
      const piece = this.piece
      piece.frames.push(frame)
      piece.ms += FRAME_MS
      if (rms > off) {
        piece.voicedMs += FRAME_MS
        piece.silentMs = 0
      } else {
        piece.silentMs += FRAME_MS
      }
      const long = piece.ms >= MAX_PIECE_MS && rms <= on
      if (piece.silentMs >= CLOSE_SILENCE_MS || long || piece.ms >= HARD_PIECE_MS) this.closePiece()
      else this.maybeGuess(piece)
    } else if (rms > on && !suppressed) {
      this.piece = { frames: [...this.preroll, frame], voicedMs: FRAME_MS, silentMs: 0, ms: FRAME_MS, interim: "", interimAt: 0 }
      this.preroll = []
      if (this.mode === "listening" && this.pieces.length) this.onSpeech()
    } else {
      this.keepPreroll(frame)
    }

    const voiced = this.piece ? this.piece.silentMs === 0 : false
    this.voicedRunMs = voiced && rms > on ? this.voicedRunMs + FRAME_MS : voiced ? this.voicedRunMs : 0

    if (this.mode === "watching") {
      if (this.voicedRunMs >= RESUME_ONSET_MS) {
        this.voicedRunMs = 0
        this.onResume()
      }
      return
    }

    // listening
    if (this.speechMs > 0 || voiced) this.turnMs += FRAME_MS
    if (voiced) {
      this.speechMs += FRAME_MS
      this.silenceMs = 0
    } else {
      this.silenceMs += FRAME_MS
    }
    this.emitUpdate(rms, voiced)

    if (this.turnMs >= this.maxTurnMs) {
      this.finishTurn("time")
      return
    }
    this.maybeEndTurn()
  }

  keepPreroll(frame) {
    this.preroll.push(frame)
    while (this.preroll.length * FRAME_MS > PRE_PAD_MS) this.preroll.shift()
  }

  closePiece() {
    const piece = this.piece
    this.piece = null
    if (!piece || piece.voicedMs < MIN_VOICED_MS) return
    // Keep at most TAIL_MS of the real pause, then pad with quiet to TAIL_MS.
    let frames = piece.frames
    const silentFrames = Math.round(piece.silentMs / FRAME_MS)
    const tailFrames = Math.round(TAIL_MS / FRAME_MS)
    const keep = Math.min(silentFrames, tailFrames)
    frames = frames.slice(0, frames.length - silentFrames + keep)
    const padSamples = (tailFrames - keep) * FRAME
    const audio = new Float32Array(frames.length * FRAME + padSamples)
    frames.forEach((f, i) => audio.set(f, i * FRAME))
    if (padSamples) audio.set(quietTail(padSamples), frames.length * FRAME)

    const entry = { text: "", done: false, interim: piece.interim, guessOf: piece }
    this.pieces.push(entry)
    const turnId = this.turnId
    this.busy += 1
    this.speech
      .transcribe(audio)
      .then(({ text }) => {
        entry.text = text
      })
      .catch((error) => {
        this.onError(error?.message || "Speech recognition failed.")
      })
      .finally(() => {
        this.busy -= 1
        entry.done = true
        entry.guessOf = null
        if (turnId !== this.turnId || this.closed) return
        if (this.mode === "listening") this.emitUpdate(0)
        this.afterTranscript()
      })
  }

  // A live caption for the piece being spoken, when Moonshine has nothing else to do.
  maybeGuess(piece) {
    if (this.mode !== "listening" || this.busy || this.guessing) return
    if (piece.ms < INTERIM_MIN_MS || piece.ms > INTERIM_MAX_MS) return
    if (piece.ms - piece.interimAt < Math.max(INTERIM_EVERY_MS, this.guessCostMs || 0)) return
    if (piece.voicedMs < MIN_VOICED_MS) return
    piece.interimAt = piece.ms
    const padSamples = Math.round((INTERIM_TAIL_MS / 1000) * RATE)
    const audio = new Float32Array(piece.frames.length * FRAME + padSamples)
    piece.frames.forEach((f, i) => audio.set(f, i * FRAME))
    audio.set(quietTail(padSamples), piece.frames.length * FRAME)
    const startedAt = performance.now()
    this.guessing = true
    this.busy += 1
    this.speech
      .transcribe(audio)
      .then(({ text }) => {
        // A slow device guesses less often (at most ~1/3 of Moonshine's time on guesses).
        const cost = performance.now() - startedAt
        this.guessCostMs = cost * 2
        if (this.closed || !text) return
        piece.interim = text
        const entry = this.pieces.find((item) => item.guessOf === piece)
        if (entry) entry.interim = text
        if (this.mode === "listening") this.emitUpdate(0)
      })
      .catch(() => {})
      .finally(() => {
        this.busy -= 1
        this.guessing = false
      })
  }

  afterTranscript() {
    if (this.pendingPieces()) return
    if (this.ending) {
      const { reason } = this.ending
      this.ending = null
      this.mode = "watching"
      this.voicedRunMs = 0
      this.onTurnEnd({ text: this.text(), reason })
      return
    }
    if (this.mode !== "listening") return
    if (this.piece) return // already talking again
    const text = this.text()
    if (text && text !== this.lastPauseText) {
      this.lastPauseText = text
      this.onPause({ text })
    }
    this.maybeEndTurn()
  }

  maybeEndTurn() {
    if (this.mode !== "listening" || this.piece || this.ending) return
    if (this.speechMs < MIN_SPEECH_MS || this.pendingPieces()) return
    const text = this.text()
    if (!text) return // only noise so far: keep listening
    if (this.silenceMs >= endSilenceMs(text, { resumed: this.resumed })) this.endTurn("silence")
  }

  endTurn(reason, { force = false } = {}) {
    if (this.mode !== "listening") return
    if (!force && this.pendingPieces()) return
    this.ending = { reason }
    if (!this.pendingPieces()) this.afterTranscript()
  }

  emitUpdate(rms, voiced = false) {
    this.updateTick = (this.updateTick || 0) + 1
    if (rms && this.updateTick % 2) return
    this.onUpdate({
      text: this.liveText(),
      level: Math.min(1, rms * 10),
      speaking: voiced,
      heard: this.speechMs >= MIN_SPEECH_MS,
      transcribing: this.pendingPieces() > 0,
      remainingMs: Math.max(0, this.maxTurnMs - this.turnMs),
    })
  }
}
