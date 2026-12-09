// GPT-Live voice conversation for the Voice tab ("live" mode).
//
//   browser --SDP offer--> /api/questions/[id]/voice/live/session --> Django --> OpenAI /v1/live/sessions
//   browser <== WebRTC: mic up, GPT-Live speech down, JSON events on "oai-events" ==> GPT-Live
//
// Judge "live" (default): GPT-Live has the answer key and asks its own probing
// questions instantly; it delegates (session.delegation.created) only when it
// thinks the student is right. Judge "backend": it delegates every turn.
// Either way, on a delegation we send the transcript to the tutor endpoint
// (/voice/turn, mode "live") and hand its reply back with
// session.commentary.append. "resolved" / "wrap_up" -> GPT-Live says the
// closing line, we wait for the audio to finish and close the session.
// GPT-Live's automatic "let me check that" acknowledgement is cancelled.
//
// Events follow https://developers.openai.com/api/docs/guides/live-conversations

const BUBBLE_GAP_MS = 1200 // same speaker, new bubble after this much silence on the session timeline
const DELEGATION_SETTLE_MS = 450 // let the last transcript fragments arrive before snapshotting
const FALLBACK_EVAL_MS = 8000 // student finished, GPT-Live never delegated: ask the tutor ourselves
const FALLBACK_MIN_WORDS = 10
const CLOSE_QUIET_MS = 1600 // after the closing line: transcript quiet this long...
const CLOSE_SILENT_MS = 900 // ...and the speaker silent this long -> close
const CLOSE_MAX_WAIT_MS = 20000 // never wait longer than this for the closing line
const FINALIZE_TIMEOUT_MS = 8000 // wait for session.closed after session.close
const SPEAKING_LEVEL = 0.02

function wordCount(text) {
  return String(text || "").trim().split(/\s+/).filter(Boolean).length
}

function createId() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`
}

export function liveSupport() {
  if (typeof window === "undefined") return { supported: false, insecure: false }
  const insecure = window.isSecureContext === false
  const supported = Boolean(window.RTCPeerConnection && navigator.mediaDevices?.getUserMedia)
  return { supported: supported && !insecure, insecure }
}

export class LiveConversation {
  /**
   * @param {object} options
   * @param {string|number} options.questionId
   * @param {(history: {role: string, text: string}[]) => Promise<{status: string, reply: string}>} options.evaluate
   * @param {(messages: object[]) => void} options.onMessages   transcript bubbles changed
   * @param {(status: string) => void} options.onStatus         connecting | listening | standby | thinking | speaking | ending | ended | error
   * @param {(levels: {mic: number, speaker: number}) => void} options.onLevels
   * @param {(info: object) => void} options.onEnded            { reason, outcome, usage, confirmed }
   * @param {(message: string) => void} options.onError
   */
  constructor({ questionId, evaluate, onMessages, onStatus, onLevels, onEnded, onError, onDebug }) {
    this.debug = onDebug || (() => {})
    this.questionId = questionId
    this.evaluate = evaluate
    this.onMessages = onMessages || (() => {})
    this.onStatus = onStatus || (() => {})
    this.onLevels = onLevels || (() => {})
    this.onEnded = onEnded || (() => {})
    this.onError = onError || (() => {})

    this.messages = []
    this.current = { student: null, tutor: null } // bubble currently growing per speaker
    this.lastEndMs = { student: -Infinity, tutor: -Infinity }
    this.status = "idle"
    this.sessionId = ""
    this.usage = null
    this.outcome = null // resolved | wrap_up | limit | user | error
    this.evaluating = false
    this.pendingDelegation = undefined
    this.evaluatedStudentChars = 0
    this.lastStudentDeltaAt = 0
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
      if (AudioContextClass) {
        this.audioContext = new AudioContextClass()
        this.audioContext.resume?.().catch(() => {})
      }
      this.audio = document.createElement("audio")
      this.audio.autoplay = true
      this.audio.setAttribute("playsinline", "")
      this.audio.style.display = "none"
      document.body.appendChild(this.audio)

      const peer = new RTCPeerConnection()
      this.peer = peer
      peer.addEventListener("track", (event) => {
        const stream = event.streams?.[0] || new MediaStream([event.track])
        this.audio.srcObject = stream
        this.audio.play().catch(() => {})
        this.speakerAnalyser = this.makeAnalyser(stream)
      })
      peer.addEventListener("connectionstatechange", () => {
        if (peer.connectionState === "failed" && !this.finished) {
          this.fail("The voice connection dropped. Start the conversation again.")
        }
      })

      const microphone = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      })
      if (this.finished) {
        // Ended while the permission prompt was open: release the mic at once.
        microphone.getTracks().forEach((track) => track.stop())
        return
      }
      this.microphone = microphone
      for (const track of this.microphone.getAudioTracks()) peer.addTrack(track, this.microphone)
      this.micAnalyser = this.makeAnalyser(this.microphone)

      // The event channel must exist before the offer is created.
      const channel = peer.createDataChannel("oai-events")
      this.channel = channel
      channel.addEventListener("message", (event) => {
        let data
        try {
          data = JSON.parse(event.data)
        } catch {
          return
        }
        this.debug("event", data)
        this.handleEvent(data)
      })
      channel.addEventListener("close", () => {
        if (!this.finished) this.finalize({ confirmed: false, reason: this.closing ? "close_requested" : "connection_lost" })
      })

      this.debug("audio-context", this.audioContext?.state)
      const offer = await peer.createOffer()
      await peer.setLocalDescription(offer)
      const iceStarted = Date.now()
      await this.waitForIce(peer)
      this.debug("ice-ms", Date.now() - iceStarted)
      if (this.finished) return

      const response = await fetch(`/api/questions/${this.questionId}/voice/live/session`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ sdp: peer.localDescription?.sdp || "" }),
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(data.detail || `Could not start the voice session (HTTP ${response.status}).`)
      if (this.finished) return
      this.sessionId = data.session_id
      this.maxSeconds = Number(data.max_seconds) || 240
      // "live": GPT-Live asks its own questions and only delegates to finish.
      // "backend": every turn is delegated to the tutor.
      this.judge = data.judge === "backend" ? "backend" : "live"
      // false: GPT-Live's own "they've got it" ends the call (no tutor call at all)
      this.confirm = data.confirm !== false
      await peer.setRemoteDescription({ type: "answer", sdp: data.sdp })
      this.debug("connected", { session: this.sessionId, audioContext: this.audioContext?.state })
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

  waitForIce(peer) {
    if (peer.iceGatheringState === "complete") return Promise.resolve()
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        peer.removeEventListener("icegatheringstatechange", onState)
        // Partial candidates usually still connect; only fail if we have none.
        if (peer.localDescription?.sdp?.includes("a=candidate")) resolve()
        else reject(new Error("Could not set up the audio connection (network)."))
      }, 6000)
      function onState() {
        if (peer.iceGatheringState !== "complete") return
        clearTimeout(timeout)
        peer.removeEventListener("icegatheringstatechange", onState)
        resolve()
      }
      peer.addEventListener("icegatheringstatechange", onState)
    })
  }

  // The student pressed "End" (or the tab was hidden / the page left).
  end(outcome = "user") {
    if (this.finished || this.closing) return
    this.outcome = this.outcome || outcome
    this.requestClose()
  }

  requestClose() {
    if (this.finished || this.closing) return
    this.closing = true
    this.setStatus("ending")
    this.clearTimers()
    if (this.channel?.readyState === "open" && this.sessionId) {
      this.send({ type: "session.close", event_id: `close_${createId()}` })
      this.later(() => this.finalize({ confirmed: false, reason: "close_timeout" }), FINALIZE_TIMEOUT_MS)
    } else {
      this.finalize({ confirmed: false, reason: "not_connected" })
    }
  }

  finalize({ confirmed, reason, usage }) {
    if (this.finished) return
    this.finished = true
    this.clearTimers()
    clearInterval(this.levelTimer)
    const finalUsage = usage || this.usage
    if (this.sessionId) {
      // Billed seconds go to the Django terminal next to the tutor's tokens.
      fetch(`/api/questions/${this.questionId}/voice/live/usage`, {
        method: "POST",
        credentials: "include",
        keepalive: true,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          session_id: this.sessionId,
          seconds: Number(finalUsage?.seconds) || 0,
          active_seconds: finalUsage?.active_seconds ?? null,
          paused_seconds: finalUsage?.paused_seconds ?? null,
          reason: String(reason || ""),
          confirmed: Boolean(confirmed),
        }),
      }).catch(() => {})
    }
    this.releaseMedia()
    this.setStatus(this.outcome === "error" ? "error" : "ended")
    this.onEnded({ reason, outcome: this.outcome || "user", usage: finalUsage, confirmed })
  }

  fail(message) {
    if (this.finished) return
    this.outcome = "error"
    this.onError(message)
    if (this.channel?.readyState === "open" && this.sessionId && !this.closing) {
      this.closing = true
      this.send({ type: "session.close", event_id: `close_${createId()}` })
      this.later(() => this.finalize({ confirmed: false, reason: "error" }), FINALIZE_TIMEOUT_MS)
    } else {
      this.finalize({ confirmed: false, reason: "error" })
    }
  }

  releaseMedia() {
    this.microphone?.getTracks().forEach((track) => track.stop())
    try {
      this.channel?.close()
    } catch {
      // ignore
    }
    try {
      this.peer?.close()
    } catch {
      // ignore
    }
    if (this.audio) {
      this.audio.pause?.()
      this.audio.srcObject = null
      this.audio.remove()
    }
    this.audioContext?.close?.().catch(() => {})
    this.onLevels({ mic: 0, speaker: 0 })
  }

  // ── events ─────────────────────────────────────────────────────────────────

  send(event) {
    if (this.channel?.readyState !== "open") return false
    try {
      this.channel.send(JSON.stringify(event))
      return true
    } catch {
      return false
    }
  }

  handleEvent(event) {
    switch (event.type) {
      case "session.started":
        this.startedAt = Date.now()
        this.setStatus("listening")
        // Hard client-side cap (the server also hangs up shortly after this).
        this.later(() => {
          this.outcome = this.outcome || "limit"
          this.requestClose()
        }, this.maxSeconds * 1000)
        break
      case "session.resumed":
        if (!this.closing && !this.evaluating) this.setStatus("listening")
        break
      case "session.paused":
        if (!this.closing && !this.evaluating) this.setStatus("standby")
        break
      case "session.input_transcript.delta":
        this.addDelta("student", event)
        break
      case "session.output_transcript.delta":
        this.addDelta("tutor", event)
        break
      case "session.delegation.created":
        // Cancel GPT-Live's automatic spoken acknowledgement ("let me check
        // that"): an empty thinking append inside acknowledgement_delay_ms.
        if (event.delegation?.id) {
          this.send({
            type: "session.thinking.append",
            event_id: `quiet_${createId()}`,
            delegation_id: event.delegation.id,
            content: "",
          })
        }
        this.handleDelegation(event.delegation?.id || null)
        break
      case "session.usage.updated":
        this.usage = event.usage || this.usage
        break
      case "session.closed":
        this.usage = event.usage || this.usage
        this.finalize({ confirmed: true, reason: event.reason, usage: event.usage })
        break
      case "error":
        // Rejected commands are non-fatal; log for debugging only.
        console.warn("[GPT-Live]", event.error?.code, event.error?.message)
        break
      default:
        break
    }
  }

  addDelta(role, event) {
    const delta = String(event.delta || "")
    if (!delta) return
    const startMs = Number(event.start_ms) || 0
    const endMs = Number(event.end_ms) || startMs
    let bubble = this.current[role]
    const last = this.messages[this.messages.length - 1]
    const gap = startMs - this.lastEndMs[role]
    if (!bubble || (last !== bubble && gap > BUBBLE_GAP_MS)) {
      bubble = { id: createId(), role, text: "" }
      this.messages = [...this.messages, bubble]
      this.current[role] = bubble
    }
    bubble.text += delta
    this.lastEndMs[role] = Math.max(this.lastEndMs[role], endMs)
    this.messages = this.messages.map((m) => (m.id === bubble.id ? { ...bubble } : m))
    this.current[role] = this.messages.find((m) => m.id === bubble.id)
    this.onMessages(this.messages)

    if (role === "student") {
      this.lastStudentDeltaAt = Date.now()
      this.scheduleFallbackEvaluation()
    } else {
      this.lastTutorDeltaAt = Date.now()
    }
  }

  studentText() {
    return this.messages
      .filter((m) => m.role === "student")
      .map((m) => m.text.trim())
      .filter(Boolean)
      .join(" ")
  }

  studentChars() {
    return this.studentText().length
  }

  // History for the tutor: oldest first, ending with the student's latest words
  // (GPT-Live's "hmm, let me think" after the student is dropped).
  history() {
    const items = this.messages.map((m) => ({ role: m.role, text: m.text.trim() })).filter((m) => m.text)
    while (items.length && items[items.length - 1].role !== "student") items.pop()
    return items
  }

  scheduleFallbackEvaluation() {
    // Only needed when GPT-Live relies on the backend for every turn; in "live"
    // judge mode it talks to the student itself and delegates only to finish.
    if (this.judge !== "backend") return
    clearTimeout(this.fallbackTimer)
    this.timers.delete(this.fallbackTimer)
    this.fallbackTimer = this.later(() => {
      if (this.closing || this.evaluating) return
      const newText = this.studentText().slice(this.evaluatedStudentChars)
      if (wordCount(newText) >= FALLBACK_MIN_WORDS) this.handleDelegation(null)
    }, FALLBACK_EVAL_MS)
  }

  async handleDelegation(delegationId) {
    if (this.closing || this.finished) return
    if (this.judge === "live" && this.confirm === false) {
      // VOICE_LIVE_CONFIRM=False: GPT-Live only delegates to finish, and its
      // own judgement is final. It says the closing line, then the call ends.
      this.outcome = "finished"
      this.sendCommentary(
        delegationId,
        "End of the exercise. Say your closing remark now in one or two short sentences: if the student got it " +
          "right, confirm the key idea they explained; if not, plainly state the key idea they missed. Then stop talking."
      )
      this.closeAfterClosingLine()
      return
    }
    if (this.evaluating) {
      // Newer request while the tutor is thinking: answer the latest one with
      // the fuller transcript once the current call returns.
      this.pendingDelegation = delegationId
      return
    }
    this.evaluating = true
    this.setStatus("thinking")
    clearTimeout(this.fallbackTimer)
    await new Promise((resolve) => this.later(resolve, DELEGATION_SETTLE_MS))
    if (this.closing || this.finished) return

    const history = this.history()
    const snapshotChars = this.studentChars()
    let result = null
    let errorMessage = ""
    if (history.length) {
      try {
        result = await this.evaluate(history)
      } catch (error) {
        errorMessage = error?.message || "The tutor could not reply."
      }
    }
    this.evaluating = false
    if (this.closing || this.finished) return

    const pending = this.pendingDelegation
    this.pendingDelegation = undefined
    if (pending !== undefined && this.studentChars() > snapshotChars) {
      // The student kept talking: this reply is stale, evaluate again.
      this.handleDelegation(pending)
      return
    }

    this.evaluatedStudentChars = snapshotChars
    if (!history.length) {
      this.sendCommentary(delegationId, "The student has not explained anything yet. Invite them to talk you through how they would start.")
    } else if (!result) {
      this.sendCommentary(delegationId, "Your backend is unavailable for a moment. Ask the student to say their last point once more.")
      this.onError(errorMessage)
    } else if (result.status === "resolved" || result.status === "wrap_up") {
      this.outcome = result.status
      const why = result.status === "resolved" ? "the student's explanation is correct" : "the conversation is over"
      this.sendCommentary(delegationId, `Closing remark (${why}). Say this, then stop talking: ${result.reply}`)
      this.closeAfterClosingLine()
      return
    } else {
      this.sendCommentary(delegationId, `The tutor's question for the student. Ask it, then listen: ${result.reply}`)
    }
    this.setStatus("listening")
  }

  sendCommentary(delegationId, content) {
    this.commentarySentAt = Date.now()
    this.send({
      type: "session.commentary.append",
      event_id: `tutor_${createId()}`,
      delegation_id: delegationId,
      content,
    })
  }

  // Let GPT-Live finish saying the closing line, then close. Mic is muted so
  // nothing the student says now can start another turn.
  closeAfterClosingLine() {
    this.setStatus("speaking")
    this.microphone?.getAudioTracks().forEach((track) => {
      track.enabled = false
    })
    const sentAt = this.commentarySentAt
    const deadline = sentAt + CLOSE_MAX_WAIT_MS
    const check = () => {
      if (this.finished || this.closing) return
      const now = Date.now()
      const spoke = this.lastTutorDeltaAt > sentAt
      const transcriptQuiet = now - this.lastTutorDeltaAt >= CLOSE_QUIET_MS
      // If the speaker level can't be measured (no Web Audio), wait a fixed tail instead.
      const speakerSilent = this.speakerEverHeard
        ? now - this.lastSpeakerSoundAt >= CLOSE_SILENT_MS
        : now - this.lastTutorDeltaAt >= CLOSE_QUIET_MS + 2500
      if ((spoke && transcriptQuiet && speakerSilent) || now >= deadline) {
        this.requestClose()
        return
      }
      this.later(check, 200)
    }
    this.later(check, 600)
  }

  // ── audio levels (orb animation + "finished speaking" detection) ──────────

  makeAnalyser(stream) {
    if (!this.audioContext) return null
    try {
      const source = this.audioContext.createMediaStreamSource(stream)
      const analyser = this.audioContext.createAnalyser()
      analyser.fftSize = 512
      source.connect(analyser) // not connected to the speakers: no echo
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
