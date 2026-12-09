// Free, on-device/browser dictation for the Voice tab ("chat" mode).
//
// Wraps the Web Speech API (SpeechRecognition / webkitSpeechRecognition):
// Chrome, Edge and Safari (macOS + iPad/iPhone) support it; Firefox does not.
// No API key, no cost to us.
//
// One Dictation.start() = one student turn. The turn ends by itself when the
// student stops talking for `silenceMs`, when `maxSeconds` is reached, or when
// finish() is called (the "Done" button). Browsers end recognition sessions on
// their own (pauses, ~60 s caps, network blips); those are restarted silently
// and the text so far is kept, so the student just keeps talking.

export const DEFAULT_SILENCE_MS = 2500

const FATAL_ERRORS = {
  "not-allowed": "Microphone access was blocked. Allow the microphone for this site, or type instead.",
  "service-not-allowed":
    "Dictation is not available here. On iPad, turn on Dictation (Settings > General > Keyboard), or type instead.",
  "audio-capture": "No microphone was found. Connect one, or type instead.",
  network: "Dictation needs an internet connection. Check your connection, or type instead.",
  "language-not-supported": "Dictation does not support this language. Type instead.",
  "bad-grammar": "Dictation failed to start. Type instead.",
}

export function dictationSupport() {
  if (typeof window === "undefined") return { supported: false, insecure: false }
  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition
  return {
    supported: Boolean(Recognition),
    // Microphone access needs https (or localhost). Over plain http on the LAN
    // most browsers refuse; we still try and explain if it fails.
    insecure: window.isSecureContext === false,
    Recognition,
  }
}

function joinText(...parts) {
  return parts
    .map((part) => String(part || "").trim())
    .filter(Boolean)
    .join(" ")
}

export class Dictation {
  constructor({ lang, maxSeconds = 60, silenceMs = DEFAULT_SILENCE_MS, onUpdate, onEnd, onError }) {
    this.lang = lang || (typeof navigator !== "undefined" && navigator.language) || "en-AU"
    this.maxMs = Math.max(5, Number(maxSeconds) || 60) * 1000
    this.silenceMs = silenceMs
    this.onUpdate = onUpdate || (() => {})
    this.onEnd = onEnd || (() => {})
    this.onError = onError || (() => {})
    this.state = "idle" // idle | listening | finishing
    this.recognition = null
    this.ticker = null
    this.finishTimer = null
    this.restartTimer = null
  }

  get listening() {
    return this.state === "listening"
  }

  // Returns false if dictation could not start (unsupported browser).
  start() {
    const { supported, Recognition } = dictationSupport()
    if (!supported) {
      this.onError({ code: "unsupported", message: "This browser has no dictation. Type instead.", fatal: true })
      return false
    }
    this.abort()
    this.state = "listening"
    this.committed = ""
    this.sessionFinal = ""
    this.sessionInterim = ""
    this.lastText = ""
    this.restarts = 0
    this.startedAt = Date.now()
    this.lastActivity = this.startedAt
    this.heardSpeech = false
    this.Recognition = Recognition
    this.ticker = setInterval(() => this.tick(), 200)
    this.openRecognition()
    return true
  }

  openRecognition() {
    if (this.state !== "listening") return
    const recognition = new this.Recognition()
    recognition.lang = this.lang
    recognition.continuous = true
    recognition.interimResults = true
    recognition.maxAlternatives = 1
    recognition.onresult = (event) => this.handleResult(recognition, event)
    recognition.onerror = (event) => this.handleError(recognition, event)
    recognition.onend = () => this.handleEnd(recognition)
    this.recognition = recognition
    this.sessionFinal = ""
    this.sessionInterim = ""
    try {
      recognition.start()
    } catch (error) {
      // InvalidStateError if a previous session is still closing: retry shortly.
      this.recognition = null
      if (this.restarts++ < 20) {
        this.restartTimer = setTimeout(() => this.openRecognition(), 250)
      } else {
        this.fail("start-failed", error?.message || "Dictation could not start. Type instead.")
      }
    }
  }

  handleResult(recognition, event) {
    if (recognition !== this.recognition) return
    // Rebuild from the full result list every time: Safari re-sends and
    // revises earlier results, so appending by resultIndex duplicates words.
    let finalText = ""
    let interimText = ""
    for (let i = 0; i < event.results.length; i += 1) {
      const result = event.results[i]
      const transcript = result[0]?.transcript || ""
      if (result.isFinal) finalText = joinText(finalText, transcript)
      else interimText = joinText(interimText, transcript)
    }
    this.sessionFinal = finalText
    this.sessionInterim = interimText
    const text = this.text()
    if (text !== this.lastText) {
      this.lastText = text
      this.lastActivity = Date.now()
      if (text) this.heardSpeech = true
    }
    this.emitUpdate()
  }

  handleError(recognition, event) {
    if (recognition !== this.recognition) return
    const code = event?.error || "unknown"
    if (code === "no-speech" || code === "aborted") return // onend follows and restarts
    if (FATAL_ERRORS[code]) {
      this.fail(code, FATAL_ERRORS[code])
    }
  }

  handleEnd(recognition) {
    if (recognition !== this.recognition) return
    // Keep what this recognition session heard before starting another.
    this.committed = joinText(this.committed, this.sessionFinal, this.sessionInterim)
    this.sessionFinal = ""
    this.sessionInterim = ""
    this.recognition = null
    if (this.state === "finishing") {
      this.deliver()
    } else if (this.state === "listening") {
      if (this.restarts++ < 40) {
        this.restartTimer = setTimeout(() => this.openRecognition(), 120)
      } else {
        this.finish("restart-limit")
      }
    }
  }

  tick() {
    if (this.state !== "listening") return
    const now = Date.now()
    if (now - this.startedAt >= this.maxMs) {
      this.finish("time")
      return
    }
    if (this.heardSpeech && this.text() && now - this.lastActivity >= this.silenceMs) {
      this.finish("silence")
      return
    }
    this.emitUpdate()
  }

  text() {
    return joinText(this.committed, this.sessionFinal, this.sessionInterim)
  }

  emitUpdate() {
    const elapsedMs = Math.min(this.maxMs, Date.now() - this.startedAt)
    this.onUpdate({
      text: this.text(),
      elapsedMs,
      remainingMs: this.maxMs - elapsedMs,
      sinceActivityMs: Date.now() - this.lastActivity,
    })
  }

  // End the turn and deliver the text (waits briefly for the final words).
  finish(reason = "done") {
    if (this.state !== "listening") return
    this.state = "finishing"
    this.reason = reason
    clearInterval(this.ticker)
    clearTimeout(this.restartTimer)
    if (!this.recognition) {
      this.deliver()
      return
    }
    try {
      this.recognition.stop()
    } catch {
      this.deliver()
      return
    }
    // Some browsers never fire onend after stop(); don't hang the turn.
    this.finishTimer = setTimeout(() => {
      if (this.state === "finishing") {
        this.committed = joinText(this.committed, this.sessionFinal, this.sessionInterim)
        this.deliver()
      }
    }, 1500)
  }

  deliver() {
    if (this.state !== "finishing") return
    const text = this.committed
    this.cleanup()
    this.onEnd({ text, reason: this.reason || "done" })
  }

  fail(code, message) {
    const hadText = this.text()
    this.cleanup(true)
    this.onError({ code, message, fatal: true, text: hadText })
  }

  // Stop without delivering anything (conversation reset, unmount).
  abort() {
    this.cleanup(true)
  }

  // Stop and report the turn as cancelled (tab hidden): onEnd fires
  // asynchronously with reason "cancelled" so the UI can reset itself.
  cancel() {
    if (this.state === "idle") return
    const text = this.text()
    this.cleanup(true)
    setTimeout(() => this.onEnd({ text, reason: "cancelled" }), 0)
  }

  cleanup(abortRecognition = false) {
    this.state = "idle"
    clearInterval(this.ticker)
    clearTimeout(this.finishTimer)
    clearTimeout(this.restartTimer)
    const recognition = this.recognition
    this.recognition = null
    if (recognition) {
      recognition.onresult = null
      recognition.onerror = null
      recognition.onend = null
      try {
        if (abortRecognition) recognition.abort()
        else recognition.stop()
      } catch {
        // already stopped
      }
    }
  }
}
