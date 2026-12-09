// Chat mode conversation engine: on-device transcription -> VOICE_MODEL tutor -> gpt-realtime voice,
// arranged so the student hears a reply as soon as possible after their last word.
//
//   while the student talks   each piece of speech is transcribed at every pause (streamTranscriber)
//   at every pause            the tutor starts drafting a reply to what was said so far
//                             (a fraction of a cent; thrown away if they carry on)
//   draft's first sentence    its voice is made straight away if they are still quiet
//   end of turn (~0.7 s quiet) a short acknowledgement ("Mm-hm.") plays at once unless
//                             the real reply's voice is already there; the draft for exactly
//                             what was said is used, so the reply is usually already on its way
//   reply voice starts        the turn is final: the student's words and the reply appear
//   student carries on        anything before the reply's voice: everything is cancelled and
//                             their turn continues (with a little longer to finish next time)
//
// The UI gets plain state through onState / onMessages; nothing here touches React.

import { ChatVoice, VOICE_RATE } from "./chatVoice"
import { getLocalSpeech } from "./localSpeech"
import { StreamTranscriber, streamTranscriberSupport } from "./streamTranscriber"

const LEAD_IN_SUPPRESS_TAIL_MS = 100 // no new speech starts during the acknowledgement (or its echo)
const VOICE_WAIT_MAX_MS = 6000 // no voice by then: show the reply as text
const AFTER_SPEECH_SUPPRESS_MS = 150 // the tail of the tutor's voice in the room

let idCounter = 0
function nextId() {
  idCounter += 1
  return `c${Date.now().toString(36)}${idCounter}`
}

export function chatVoiceSupport() {
  return streamTranscriberSupport()
}

// The tutor's reply streamed as NDJSON: {"type":"sentence"} ... {"type":"final"} | {"type":"error"}.
async function streamTutorTurn(questionId, history, { speculative, signal, onSentence, onFinal }) {
  const response = await fetch(`/api/questions/${questionId}/voice/turn/stream`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json", Accept: "application/x-ndjson" },
    body: JSON.stringify({ mode: "chat", history, speculative }),
    signal,
  })
  const type = response.headers.get("content-type") || ""
  if (!response.ok || !type.includes("ndjson") || !response.body) {
    const data = await response.json().catch(() => ({}))
    throw new Error(data.detail || `The tutor could not reply (HTTP ${response.status}).`)
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  let final = null
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let newline
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (!line) continue
      const event = JSON.parse(line)
      if (event.type === "sentence") onSentence(event.text)
      else if (event.type === "final") {
        final = event
        onFinal(event)
      } else if (event.type === "error") throw new Error(event.detail || "The tutor could not reply.")
    }
  }
  if (!final) throw new Error("The tutor's reply was cut off. Try again.")
  return final
}

// One tutor reply being written (and, when allowed, voiced sentence by sentence).
class Draft {
  constructor({ questionId, history, text, speculative, voice, onChange }) {
    this.text = text // the student's words it answers
    this.voice = voice
    this.onChange = onChange
    this.sentences = []
    this.utterances = []
    this.voiceLimit = 0 // how many sentences may be voiced
    this.final = null
    this.error = null
    this.cancelled = false
    this.controller = new AbortController()
    streamTutorTurn(questionId, history, {
      speculative,
      signal: this.controller.signal,
      onSentence: (sentence) => {
        if (this.cancelled) return
        this.sentences.push(sentence)
        this.voiceSentences()
        this.onChange(this)
      },
      onFinal: (final) => {
        if (this.cancelled) return
        this.final = final
        this.onChange(this)
      },
    }).catch((error) => {
      if (this.cancelled) return
      this.error = error
      this.onChange(this)
    })
  }

  get finished() {
    return Boolean(this.final || this.error)
  }

  // Allow the first n sentences to be voiced (Infinity once the reply is certain).
  allowVoice(n) {
    this.voiceLimit = Math.max(this.voiceLimit, n)
    this.voiceSentences()
  }

  voiceSentences() {
    if (!this.voice || this.cancelled) return
    for (let i = 0; i < Math.min(this.sentences.length, this.voiceLimit); i += 1) {
      if (this.utterances[i] && !this.utterances[i].cancelled) continue
      const utterance = this.voice.say(this.sentences[i])
      utterance.onChange(() => this.onChange(this))
      this.utterances[i] = utterance
    }
  }

  // Stop making voice (the student is talking again) but keep the text coming.
  // Finished sentences are kept (they can still be used); unfinished ones are dropped.
  holdVoice() {
    this.voiceLimit = 0
    this.utterances.forEach((utterance, i) => {
      if (!utterance || utterance.done) return
      utterance.cancel()
      this.utterances[i] = null
    })
  }

  cancel() {
    if (this.cancelled) return
    this.cancelled = true
    this.controller.abort()
    this.utterances.forEach((utterance) => utterance?.cancel())
  }
}

export class ChatConversation {
  constructor({
    questionId,
    maxTurnSeconds = 60,
    speak = true,
    speech = getLocalSpeech(), // speech-to-text + speakers (replaceable for tests)
    onState,
    onMessages,
    onTurn,
    onDone,
    onError,
    onNotice,
  }) {
    this.questionId = questionId
    this.maxTurnSeconds = maxTurnSeconds
    this.speakWanted = speak
    this.onState = onState || (() => {})
    this.onMessages = onMessages || (() => {})
    this.onTurn = onTurn || (() => {})
    this.onDone = onDone || (() => {})
    this.onError = onError || (() => {})
    this.onNotice = onNotice || (() => {})
    this.speech = speech
    this.messages = []
    this.phase = "idle" // idle | connecting | listening | thinking | speaking | ready | done
    this.live = { text: "", level: 0, speaking: false, heard: false, transcribing: false, remainingMs: null }
    this.transcriber = null
    this.voice = null
    this.voiceReady = false
    this.spec = null // draft made at a pause while the student may still be talking
    this.reply = null // the reply to a finished turn
    this.closed = false
    this.retryHistory = null
    this.typingMode = false
  }

  // ── state for the screen ───────────────────────────────────────────────────

  setPhase(phase) {
    this.phase = phase
    this.emit()
  }

  emit() {
    // What the student just said stays on screen until the reply commits it to the chat.
    const pending = this.reply && !this.reply.committed ? this.reply.said : ""
    this.onState({ phase: this.phase, ...this.live, pending, retry: Boolean(this.retryHistory) })
  }

  setMessages(messages) {
    this.messages = messages
    this.onMessages(messages)
  }

  history(extraText) {
    const items = this.messages.map(({ role, text }) => ({ role, text }))
    if (extraText) items.push({ role: "student", text: extraText })
    return items
  }

  get speaking() {
    return this.speakWanted && this.voiceReady && Boolean(this.voice)
  }

  // ── start / stop ───────────────────────────────────────────────────────────

  // From a tap: microphone, model and voice all start together.
  async start() {
    if (this.closed) return
    this.speech.unlockAudio()
    if (this.speakWanted) this.openVoice()
    if (!this.transcriber) this.transcriber = this.createTranscriber()
    if (!this.transcriber.ready) {
      this.setPhase("connecting")
      try {
        await this.transcriber.open()
      } catch (error) {
        if (this.closed) return
        this.transcriber.close()
        this.transcriber = null
        this.setPhase(this.messages.length ? "ready" : "idle")
        const name = error?.name || ""
        this.onError(
          name === "NotAllowedError"
            ? "Microphone access was blocked. Allow the microphone for this site, or type instead."
            : name === "NotFoundError"
              ? "No microphone was found. Connect one, or type instead."
              : error?.message || "The microphone could not start.",
          { typeInstead: true }
        )
        return
      }
      if (this.closed) return
    }
    this.listen()
  }

  openVoice() {
    if (this.voice || this.closed) return
    const voice = new ChatVoice({
      questionId: this.questionId,
      onError: (message) => console.warn("Tutor voice:", message),
    })
    this.voice = voice
    voice
      .open()
      .then(() => {
        if (this.voice !== voice) return
        this.voiceReady = true
        voice.prepareLeadIns()
      })
      .catch((error) => {
        if (this.voice !== voice || this.closed) return
        this.voice = null
        voice.close()
        this.onNotice(`The tutor's voice is unavailable (${error?.message || "error"}); replies are shown as text.`)
      })
  }

  setSpeak(value) {
    this.speakWanted = value
    if (value) {
      this.speech.unlockAudio()
      this.openVoice()
    } else if (this.reply?.playback) {
      this.skipSpeech()
    }
  }

  listen() {
    if (this.closed || !this.transcriber?.ready) return
    this.live = { ...this.live, text: "", level: 0, speaking: false, heard: false, transcribing: false, remainingMs: this.maxTurnSeconds * 1000 }
    this.transcriber.startTurn()
    this.transcriber.suppress(AFTER_SPEECH_SUPPRESS_MS)
    this.setPhase("listening")
  }

  // Tap while listening: the student has finished.
  finishTurn() {
    if (this.phase === "listening") this.transcriber?.finishTurn("done")
  }

  // Tap while the tutor speaks: skip to answering.
  skipSpeech() {
    const reply = this.reply
    if (!reply) return
    reply.skipped = true
    reply.draft.holdVoice()
    this.speech.stopSpeaking()
    this.pump()
  }

  // The student switched to typing (or back): after a reply, wait instead of listening.
  setTyping(value) {
    this.typingMode = Boolean(value)
    if (this.typingMode) this.stopListening()
  }

  // Typing instead of talking: stop listening (any half-said turn is dropped).
  stopListening() {
    this.cancelSpec()
    this.transcriber?.pause()
    if (this.phase === "listening") this.setPhase(this.messages.length ? "ready" : "idle")
  }

  sendTyped(text) {
    const said = String(text || "").trim()
    if (!said || this.closed || this.phase === "done") return
    this.speech.unlockAudio()
    if (this.speakWanted) this.openVoice()
    this.cancelSpec()
    this.cancelReply()
    this.transcriber?.pause()
    this.startReply(said, { typed: true })
  }

  retry() {
    const history = this.retryHistory
    if (!history || this.closed) return
    this.retryHistory = null
    this.onError("")
    const said = history[history.length - 1]?.text || ""
    this.setMessages(this.messages.slice(0, -1)) // the student's turn is added back by startReply
    this.startReply(said, { typed: true })
  }

  end() {
    this.finish("user")
  }

  // The Voice tab was hidden: release the microphone and stop talking (a reply
  // already given still appears as text). A tap carries on later.
  suspend() {
    if (this.closed) return
    this.cancelSpec()
    if (this.reply && !this.reply.committed) this.cancelReply()
    else if (this.reply) this.skipSpeech()
    this.speech.stopSpeaking()
    this.transcriber?.close()
    this.transcriber = null
    if (!this.reply && ["listening", "connecting", "thinking"].includes(this.phase)) {
      this.setPhase(this.messages.length ? "ready" : "idle")
    }
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.cancelSpec()
    this.cancelReply()
    this.transcriber?.close()
    this.transcriber = null
    this.speech.stopSpeaking()
    this.voice?.reportUsage()
    this.voice?.close()
    this.voice = null
  }

  finish(outcome) {
    this.cancelSpec()
    this.cancelReply()
    this.speech.stopSpeaking()
    this.transcriber?.close()
    this.transcriber = null
    this.voice?.reportUsage()
    this.setPhase("done")
    this.onDone(outcome)
  }

  // ── transcription events ───────────────────────────────────────────────────

  createTranscriber() {
    const transcriber = new StreamTranscriber({
      maxTurnSeconds: this.maxTurnSeconds,
      speech: this.speech,
      onUpdate: (update) => {
        if (transcriber !== this.transcriber || this.phase !== "listening") return
        this.live = { ...this.live, ...update }
        this.emit()
      },
      onPause: ({ text }) => transcriber === this.transcriber && this.onPause(text),
      onSpeech: () => transcriber === this.transcriber && this.spec?.holdVoice(),
      onTurnEnd: (turn) => transcriber === this.transcriber && this.onTurnEnd(turn),
      onResume: () => transcriber === this.transcriber && this.onResume(),
      onError: (message) => console.warn("Speech recognition:", message),
    })
    return transcriber
  }

  // The student paused: start drafting a reply to exactly what they have said.
  onPause(text) {
    if (this.phase !== "listening") return
    if (this.spec && this.spec.text === text && !this.spec.error) return
    this.cancelSpec()
    this.spec = this.newDraft(text, { speculative: true })
  }

  newDraft(text, { speculative }) {
    const draft = new Draft({
      questionId: this.questionId,
      history: this.history(text),
      text,
      speculative,
      voice: this.speaking ? this.voice : null,
      onChange: (changed) => this.onDraftChange(changed),
    })
    return draft
  }

  onDraftChange(draft) {
    if (draft === this.spec) {
      // While they are still quiet, make the first sentence's voice in advance.
      const transcriber = this.transcriber
      if (draft.sentences.length && transcriber && !transcriber.piece && this.phase === "listening") draft.allowVoice(1)
      return
    }
    if (this.reply?.draft === draft) this.pump()
  }

  cancelSpec() {
    this.spec?.cancel()
    this.spec = null
  }

  onTurnEnd({ text, reason }) {
    if (this.phase !== "listening") return
    if (!text) {
      this.transcriber?.pause()
      this.cancelSpec()
      this.setPhase(this.messages.length ? "ready" : "idle")
      this.onNotice("I didn't catch anything. Tap the mic and try again.")
      return
    }
    if (reason === "time") this.onNotice(`That's the ${this.maxTurnSeconds}-second limit for one answer.`)
    this.startReply(text)
  }

  // The student carried on talking before the reply's voice: take it all back.
  onResume() {
    const reply = this.reply
    if (!reply || reply.committed || this.closed) return
    this.cancelReply()
    this.speech.stopSpeaking()
    this.live = { ...this.live, text: this.transcriber?.text() || "" }
    this.setPhase("listening")
    this.transcriber?.resumeTurn()
  }

  // ── the reply ──────────────────────────────────────────────────────────────

  startReply(said, { typed = false } = {}) {
    let draft = null
    if (!typed && this.spec && this.spec.text === said && !this.spec.error) draft = this.spec
    else this.cancelSpec()
    this.spec = null
    if (!draft) draft = this.newDraft(said, { speculative: false })

    const reply = {
      said,
      draft,
      committed: false,
      playback: null,
      fed: [], // chunks already played, per sentence
      next: 0, // the sentence playing now
      realAudio: false,
      shownText: false,
      skipped: false,
      ended: false,
      messageId: nextId(),
      tutorId: nextId(),
      voiceFailed: false,
    }
    this.reply = reply
    this.retryHistory = null
    this.onError("")
    this.live = { ...this.live, level: 0, speaking: false }
    this.setPhase("thinking")
    if (typed) this.commit(reply) // typed answers cannot be taken back

    if (this.speaking) {
      draft.voice = draft.voice || this.voice // drafted before the voice was connected
      draft.allowVoice(Infinity)
      const firstReady = draft.utterances[0]?.chunks.length
      // (also after carrying on: a second "mm-hm" while someone thinks aloud is natural)
      const clip = !typed && !firstReady ? this.voice.leadIn() : null
      reply.playback = this.speech.startSpeech({ lead: clip ? 0.02 : 0.12 })
      if (clip) {
        reply.playback.addAudio(clip, VOICE_RATE)
        this.transcriber?.suppress((clip.length / VOICE_RATE) * 1000 + LEAD_IN_SUPPRESS_TAIL_MS)
      }
      reply.voiceTimer = setTimeout(() => {
        if (reply.ended || reply.realAudio || this.reply !== reply) return
        reply.voiceFailed = true
        draft.holdVoice()
        this.onNotice("The tutor's voice is slow right now; the reply is shown as text.")
        this.pump()
      }, VOICE_WAIT_MAX_MS)
    }
    this.pump()
  }

  cancelReply() {
    const reply = this.reply
    this.reply = null
    if (!reply) return
    reply.ended = true
    clearTimeout(reply.voiceTimer)
    reply.draft.cancel()
    if (reply.playback && this.speech.playback) this.speech.stopSpeaking()
  }

  // The reply is final: the student's words and the tutor's reply appear; the mic stops.
  commit(reply) {
    if (reply.committed) return
    reply.committed = true
    this.transcriber?.pause()
    this.setMessages([...this.messages, { id: reply.messageId, role: "student", text: reply.said }])
    this.emit() // the pending bubble gives way to the message
  }

  showTutorText(reply) {
    const draft = reply.draft
    const text = draft.final?.reply || draft.sentences.join(" ")
    if (!text || (reply.shownText === text && reply.shownStatus === draft.final?.status)) return
    const message = { id: reply.tutorId, role: "tutor", text, status: draft.final?.status }
    const exists = this.messages.some((m) => m.id === reply.tutorId)
    this.setMessages(exists ? this.messages.map((m) => (m.id === reply.tutorId ? message : m)) : [...this.messages, message])
    reply.shownText = text
    reply.shownStatus = draft.final?.status
  }

  // Feeds the reply's voice to the speakers in order and moves the conversation on.
  pump() {
    const reply = this.reply
    if (!reply || reply.ended) return
    const draft = reply.draft

    if (draft.error) {
      this.failReply(reply, draft.error)
      return
    }

    const voiced = Boolean(reply.playback) && !reply.voiceFailed && !reply.skipped
    if (voiced) {
      while (reply.next < draft.utterances.length) {
        const utterance = draft.utterances[reply.next]
        if (!utterance) break
        const fed = reply.fed[reply.next] || 0
        for (let i = fed; i < utterance.chunks.length; i += 1) {
          reply.playback.addAudio(utterance.chunks[i], VOICE_RATE)
          if (!reply.realAudio) {
            reply.realAudio = true
            this.commit(reply)
            this.setPhase("speaking")
          }
        }
        reply.fed[reply.next] = utterance.chunks.length
        if (!utterance.done) break
        if (utterance.failed && !utterance.chunks.length) {
          // This sentence has no voice: carry on as text.
          reply.voiceFailed = true
          if (!reply.realAudio) this.onNotice("The tutor's voice is unavailable right now; the reply is shown as text.")
          break
        }
        reply.next += 1
      }
    }
    if (reply.realAudio || reply.voiceFailed || !reply.playback || reply.skipped) {
      if (draft.final || draft.sentences.length) {
        if (!reply.realAudio) this.commit(reply)
        this.showTutorText(reply)
      }
    }

    if (!draft.final) return
    const allVoiced =
      !(voiced && !reply.voiceFailed) || (reply.next >= draft.sentences.length && draft.utterances.length >= draft.sentences.length)
    if (!allVoiced) return
    this.afterReply(reply)
  }

  async afterReply(reply) {
    if (reply.ended) return
    reply.ended = true
    clearTimeout(reply.voiceTimer)
    const final = reply.draft.final
    if (!reply.committed) this.commit(reply)
    this.showTutorText(reply)
    if (reply.playback) {
      reply.playback.end()
      if (this.phase !== "speaking" && reply.realAudio) this.setPhase("speaking")
      await reply.playback.done // never listen while it speaks
    }
    if (this.reply !== reply || this.closed) return
    this.reply = null
    this.onTurn(final.turn || 0)
    if (final.status === "resolved" || final.status === "wrap_up") {
      this.finish(final.status)
      return
    }
    if (this.transcriber?.ready && !this.typingMode) this.listen()
    else this.setPhase("ready")
  }

  failReply(reply, error) {
    reply.ended = true
    clearTimeout(reply.voiceTimer)
    reply.draft.cancel()
    if (this.reply === reply) this.reply = null
    if (reply.playback && this.speech.playback) this.speech.stopSpeaking()
    if (!reply.committed) this.commit(reply)
    this.retryHistory = this.history()
    this.onError(error?.message || "The tutor could not reply.")
    this.setPhase("ready")
  }
}
