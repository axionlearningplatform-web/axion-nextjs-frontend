// Chat mode conversation engine: on-device transcription -> MARKING_MODEL tutor -> gpt-realtime voice,
// arranged so the student hears the real reply as soon as possible after their last word.
// Nothing is ever said that was not written for exactly what the student said, and there
// is no filler ("Mm-hm", "Okay"): the first sound is the reply itself.
//
//   while the student talks   speech is transcribed piece by piece (streamTranscriber)
//   ~0.1 s into a pause       the last piece is transcribed and an on-device model judges
//                             whether they have finished (Smart Turn)
//   a pause that may be the end
//                             the tutor starts drafting a reply to exactly what was said so far
//                             (a fraction of a cent; thrown away if they carry on). A draft
//                             whose first words are slow (rare) is raced by a second request.
//   draft's first sentence    its voice is made straight away if they are still quiet
//   end of turn (0.5-2.5 s quiet, by the model's confidence and the words)
//                             the draft for exactly what was said becomes the reply, so it is
//                             usually already written, often already voiced; it plays at once
//   the tutor's own judgement the reply's first field says whether the student seems to be
//                             mid-explanation (e.g. one step done, the next obviously coming);
//                             if so its voice waits until they have been quiet SEMANTIC_HOLD_MS;
//                             and no reply ever starts while the microphone hears them
//   reply voice starts        the turn is final: the student's words and the reply appear
//   student carries on        anything before the reply's voice: everything is cancelled and
//                             their turn continues (with a little longer to finish next time)
//
// That is pipeline "luna" (VOICE_CHAT_PIPELINE). Pipeline "realtime-mini" keeps everything
// above except the middle: gpt-realtime-2.1-mini (already holding the rules and this
// question's reference) hears the student's words as text and speaks its reply in one step
// (RealtimeDraft): no MARKING_MODEL call at all. Each candidate there also makes audio, so
// candidates start only on more confident pauses (REALTIME_DRAFT_POLICY), and one is cut
// off the moment the student carries on. Its status is read from the reply itself
// (inferStatus): a reply that asks something means "continue". Pipeline "gemini-live" is the
// same with Gemini Live in that place (GeminiChatVoice: a fresh session per candidate).
//
// What the student sees of their own words: Moonshine's live transcript while they talk (that
// is also exactly what the tutor gets). Once the turn is final, the whole turn's audio is
// transcribed again in the background by a bigger model (Parakeet, refine.worker.js) and
// their message on screen quietly becomes that cleaner version (message.shown); the tutor's
// copy (message.text, and the history of later turns) never changes.
//
// The UI gets plain state through onState / onMessages; nothing here touches React.

import { ChatVoice, VOICE_RATE } from "./chatVoice"
import { GeminiChatVoice } from "./geminiChatVoice"
import { getLocalSpeech } from "./localSpeech"
import { StreamTranscriber, streamTranscriberSupport } from "./streamTranscriber"

const VOICE_WAIT_MAX_MS = 6000 // no voice by then: show the reply as text
// Racing a slow request with an identical second one (0 = off). Off: it doubles the cost of
// the slow turns for a gain only in the rare tail. (A request that fails is retried once.)
const HEDGE_AFTER_MS = 0
// Words that add nothing to an explanation: a candidate reply written before them still stands.
const FILLER_WORDS = new Set(
  "um uh er erm hmm mm mhm yeah yep yes so okay ok right like basically anyway i think guess that's thats it all".split(" ")
)
const MAX_FILLER_TAIL = 6
const PLAYBACK_LEAD_S = 0.06 // buffer before the first sound while audio is still streaming in
const READY_LEAD_S = 0.03 // the first sentence's audio is already complete
// The tutor thinks the student is mid-explanation: speak only after this much quiet in all.
// A pause that ends a finished sentence sounds like the end of a turn, so only the meaning
// of what was said can tell "I differentiate to get 3x^2 - 12. [thinking] Then..." apart.
const SEMANTIC_HOLD_MS = 3000
const SOUND_RECHECK_MS = 40 // the student is making a sound: check again shortly
// Carrying on is recognised within ~0.3 s; a sound that goes on longer without being
// recognised is the room (noise), and the reply goes ahead.
const SOUND_WAIT_MAX_MS = 600
const AFTER_SPEECH_SUPPRESS_MS = 150 // the tail of the tutor's voice in the room
// realtime-mini: when a pause is worth a candidate (see streamTranscriber). Its replies take
// ~0.7 s to start, so it can wait for a surer pause than the luna pipeline (~1.1 s) does.
// Every candidate re-reads the whole prompt (~2,000+ input tokens) and starts making audio,
// and one thrown away because they carried on is still paid for: so a pause that only might
// be the end waits longer (the turn itself ends at 0.9 s / 1.6 s quiet for those), and words
// that trail off ("...and", a comma) wait for the late pause, which still comes before the
// turn ends for them (1.5 s+).
const REALTIME_DRAFT_POLICY = {
  nowCompletion: 0.7,
  soonCompletion: 0.3,
  soonSilenceMs: 600,
  lateSilenceMs: 1400,
  waitIfUnfinished: true,
}
// A final-turn reply that tells them what they missed is a wrap-up, not a confirmation.
// (Not "the key idea is": a confirmation names the key idea too.)
const WRAP_UP_WORDS = /\b(miss(ed|ing)|needed to|should have|forgot|not|recalculate|however|actually|instead|rather than)\b|[.,;]\s*but\b/i

// Timing readout for real devices (e.g. iPad Safari): in the browser console run
//   localStorage.axionVoiceTimeline = "1"   (then reload; delete it to switch off)
// and each reply logs, in ms after the student's last sound: turn end, the reply's first
// words, its first audio, and when that audio is scheduled to be heard.
function timelineOn() {
  try {
    return typeof window !== "undefined" && window.localStorage?.getItem("axionVoiceTimeline") === "1"
  } catch {
    return false
  }
}

let idCounter = 0
function nextId() {
  idCounter += 1
  return `c${Date.now().toString(36)}${idCounter}`
}

// Does a reply written for `basis` answer `text` just as well? Yes if they are the same
// words (ignoring case and punctuation), or `text` only adds a few filler words at the end
// ("...9.9 metres per second. Um, yeah, that's it."). Anything else (new words, a changed
// number, a "not") means it must be reasoned about again.
export function sameExplanation(basis, text) {
  const words = (value) =>
    String(value || "")
      .toLowerCase()
      .replace(/[’‘]/g, "'")
      .match(/[a-z0-9']+(?:\.[0-9]+)?/g) || []
  const a = words(basis)
  const b = words(text)
  if (b.length < a.length || b.length - a.length > MAX_FILLER_TAIL) return false
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false
  return b.slice(a.length).every((word) => FILLER_WORDS.has(word))
}

export function chatVoiceSupport() {
  return streamTranscriberSupport()
}

// The tutor's reply streamed as NDJSON: {"type":"meta"} {"type":"sentence"} ... {"type":"final"} | {"type":"error"}.
async function streamTutorTurn(questionId, history, { speculative, signal, onMeta, onSentence, onFinal }) {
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
    const error = new Error(data.detail || `The tutor could not reply (HTTP ${response.status}).`)
    error.status = response.status
    throw error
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
      if (event.type === "meta") onMeta?.(event)
      else if (event.type === "sentence") onSentence(event.text)
      else if (event.type === "final") {
        final = event
        onFinal(event)
      } else if (event.type === "error") throw new Error(event.detail || "The tutor could not reply.")
    }
  }
  if (!final) throw new Error("The tutor's reply was cut off. Try again.")
  return final
}

// realtime-mini has no status field: a "continue" reply is one question, a "resolved" one
// confirms without asking anything, and "wrap_up" only happens on the final turn.
export function inferStatus(reply, finalTurn) {
  const text = String(reply || "")
  if (!finalTurn) return text.includes("?") ? "continue" : "resolved"
  return text.includes("?") || WRAP_UP_WORDS.test(text) ? "wrap_up" : "resolved"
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
    this.studentFinished = null // the tutor's view: true / false (mid-explanation) / null (not yet known)
    this.request = { questionId, history, speculative }
    this.attempts = [] // { controller } — normally one; two if the first is slow
    this.winner = null
    this.attempt()
    if (HEDGE_AFTER_MS > 0) {
      this.hedgeTimer = setTimeout(() => {
        if (!this.winner && !this.cancelled && !this.finished && this.attempts.length < 2) this.attempt()
      }, HEDGE_AFTER_MS)
    }
  }

  // One request for the reply. The first to produce a sentence wins; the other is dropped.
  attempt() {
    const controller = new AbortController()
    const mine = { controller, failed: false }
    this.attempts.push(mine)
    const win = () => {
      if (this.winner) return this.winner === mine
      this.winner = mine
      clearTimeout(this.hedgeTimer)
      this.attempts.forEach((other) => other !== mine && other.controller.abort())
      return true
    }
    const { questionId, history, speculative } = this.request
    streamTutorTurn(questionId, history, {
      speculative,
      signal: controller.signal,
      onMeta: (meta) => {
        if (this.cancelled || !win()) return
        this.studentFinished = meta.finished !== false
        this.onChange(this)
      },
      onSentence: (sentence) => {
        if (this.cancelled || !win()) return
        this.sentences.push(sentence)
        this.voiceSentences()
        this.onChange(this)
      },
      onFinal: (final) => {
        if (this.cancelled || !win()) return
        this.final = final
        if (this.studentFinished === null) this.studentFinished = final.finished !== false
        this.onChange(this)
      },
    }).catch((error) => {
      if (this.cancelled || (this.winner && this.winner !== mine)) return
      mine.failed = true
      if (!this.winner && this.attempts.some((other) => !other.failed)) return // the other may still answer
      const refused = error?.status >= 400 && error.status < 500 // asking again would not help
      if (!this.winner && this.attempts.length < 2 && !refused) {
        this.attempt() // one immediate retry (a dropped connection, a busy server)
        return
      }
      clearTimeout(this.hedgeTimer)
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

  // The student is talking again.
  studentSpoke() {
    this.holdVoice()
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
    clearTimeout(this.hedgeTimer)
    this.attempts.forEach((attempt) => attempt.controller.abort())
    this.utterances.forEach((utterance) => utterance?.cancel())
  }
}

// realtime-mini / gemini-live: the whole reply (its words and its voice) from one model in one
// response. Same shape as Draft for ChatConversation: one "sentence" (the transcript so far)
// and one utterance.
//
// Its stand-in for Luna's "finished" judgement: a student who seems to be mid-explanation gets
// just "Go on." (the rules in tutor.py). That is never played or shown: the reply waits like a
// Luna reply marked unfinished (SEMANTIC_HOLD_MS of quiet), and if they really have stopped, the
// real reply is asked for then (answerNow, "student_done"). If they carry on, nothing was lost.
const GO_ON = /^\W*go on\W*$/i

class RealtimeDraft {
  constructor({ history, text, voice, maxTurns, textOnly, onChange }) {
    this.text = text
    this.voice = voice
    this.onChange = onChange
    this.textOnly = textOnly
    this.sentences = []
    this.utterances = []
    this.final = null
    this.error = null
    this.cancelled = false
    this.studentFinished = null // false: it said "Go on." (see above)
    this.waiting = false // ... and the real reply has not been asked for yet
    this.history = history
    this.maxTurns = maxTurns
    this.turn = history.filter((item) => item.role === "student").length
    if (!voice) {
      this.error = new Error("The tutor could not start. Try again.")
      return
    }
    this.request(false)
  }

  request(studentDone) {
    const finalTurn = this.turn >= this.maxTurns
    const input = JSON.stringify({
      conversation: this.history.map((item) => (item.role === "student" ? { student: item.text } : { you: item.text })),
      turn: `${this.turn} of ${this.maxTurns}`,
      final_turn: finalTurn,
      ...(studentDone ? { student_done: true } : {}),
    })
    const utterance = this.voice.respond(input, { textOnly: this.textOnly })
    this.utterance = utterance
    this.sentences = []
    this.utterances = []
    utterance.onChange(() => {
      if (this.cancelled || utterance !== this.utterance) return
      const words = utterance.transcript.trim()
      if (utterance.done && !utterance.failed && !studentDone && GO_ON.test(words)) {
        this.studentFinished = false
        this.waiting = true
        this.onChange(this)
        return
      }
      // Held back until its first word shows it is not "Go on." (a real reply never starts with "go").
      const firstWord = (words.split(/\s+/)[0] || "").replace(/[^a-z]/gi, "").toLowerCase()
      const maybeGoOn = !studentDone && (!words || firstWord === "go")
      if (!maybeGoOn || utterance.done) {
        if (words) this.sentences = [words]
        if (!this.textOnly) this.utterances = [utterance]
        if (this.studentFinished === null) this.studentFinished = true
      }
      if (utterance.done && !this.final && !this.error) {
        if (utterance.failed || !words) {
          this.error = new Error(utterance.cancelled ? "The reply was stopped." : "The tutor could not reply. Try again.")
        } else {
          const status = inferStatus(words, finalTurn)
          this.final = { status, reply: words, speech: words, turn: this.turn, max_turns: this.maxTurns }
        }
      }
      this.onChange(this)
    })
  }

  // It said "Go on." and the student has now been quiet long enough: the real reply.
  answerNow() {
    if (!this.waiting || this.cancelled) return
    this.waiting = false
    this.studentFinished = true
    this.request(true)
    this.onChange(this)
  }

  get finished() {
    return Boolean(this.final || this.error)
  }

  // The voice is made with the words; nothing to allow or hold back.
  allowVoice() {}

  holdVoice() {}

  // The student carried on before this was finished: stop paying for it (it no longer applies).
  studentSpoke() {
    if (!this.utterance?.done) this.cancel()
  }

  cancel() {
    if (this.cancelled) return
    this.cancelled = true
    this.utterance?.cancel()
    if (!this.final) this.error = this.error || new Error("The reply was stopped.")
  }
}

export class ChatConversation {
  constructor({
    questionId,
    maxTurnSeconds = 60,
    maxTurns = 4,
    pipeline = "luna", // VOICE_CHAT_PIPELINE: "luna" | "realtime-mini" | "gemini-live"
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
    this.maxTurns = maxTurns
    this.pipeline = pipeline
    // one model hears the words and speaks the reply (gpt-realtime-2.1-mini or Gemini Live)
    this.realtime = pipeline === "realtime-mini" || pipeline === "gemini-live"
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
    this.timeline = timelineOn()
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
    // realtime-mini: the reply is voiced as it is made, even while the connection opens
    return this.speakWanted && Boolean(this.voice) && (this.voiceReady || this.realtime)
  }

  // ── start / stop ───────────────────────────────────────────────────────────

  // From a tap: microphone, model and voice all start together.
  async start() {
    if (this.closed) return
    this.speech.unlockAudio()
    if (this.speakWanted || this.realtime) this.openVoice() // realtime-mini: it is the tutor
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
    const Voice = this.pipeline === "gemini-live" ? GeminiChatVoice : ChatVoice
    const voice = new Voice({
      questionId: this.questionId,
      onError: (message) => console.warn("Tutor voice:", message),
    })
    this.voice = voice
    voice
      .open()
      .then(() => {
        if (this.voice !== voice) return
        this.voiceReady = true
      })
      .catch((error) => {
        if (this.voice !== voice || this.closed) return
        this.voice = null
        voice.close()
        if (this.realtime) {
          this.onError(`The tutor could not connect (${error?.message || "error"}). Try again.`)
          return
        }
        this.onNotice(`The tutor's voice is unavailable (${error?.message || "error"}); replies are shown as text.`)
      })
  }

  setSpeak(value) {
    this.speakWanted = value
    if (this.realtime) this.cancelSpec() // a candidate made with (or without) voice no longer fits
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
    // The cleaner-transcript model loads in the background once the live one is ready.
    if (this.speech.state?.stt?.status === "ready") this.speech.loadRefiner?.()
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
    if (this.speakWanted || this.realtime) this.openVoice()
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
      draftPolicy: this.realtime ? REALTIME_DRAFT_POLICY : undefined,
      onUpdate: (update) => {
        if (transcriber !== this.transcriber || this.phase !== "listening") return
        this.live = { ...this.live, ...update }
        this.emit()
      },
      onPause: ({ text }) => transcriber === this.transcriber && this.onPause(text),
      // (the transcriber already skips pauses its end-of-turn model says are mid-thought)
      onSpeech: () => transcriber === this.transcriber && this.spec?.studentSpoke(),
      onTurnEnd: (turn) => transcriber === this.transcriber && this.onTurnEnd(turn),
      onResume: () => transcriber === this.transcriber && this.onResume(),
      onError: (message) => console.warn("Speech recognition:", message),
    })
    return transcriber
  }

  // The student paused: start drafting a reply to exactly what they have said.
  // One candidate reply per turn: replaced only when what they said has materially changed.
  onPause(text) {
    if (this.phase !== "listening") return
    const spec = this.spec
    if (spec && !spec.error && sameExplanation(spec.text, text)) {
      if (spec.sentences.length && !this.transcriber?.talking) spec.allowVoice(1)
      return // nothing new to reason about: keep it (and any voice it has made)
    }
    this.cancelSpec()
    this.spec = this.newDraft(text, { speculative: true })
  }

  newDraft(text, { speculative }) {
    if (this.realtime) {
      if (!this.voice) this.openVoice() // e.g. after a lost connection
      return new RealtimeDraft({
        history: this.history(text),
        text,
        voice: this.voice,
        maxTurns: this.maxTurns,
        textOnly: !this.speakWanted,
        onChange: (changed) => this.onDraftChange(changed),
      })
    }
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

  // (timeline readout; see timelineOn)
  mark(reply, event) {
    if (!this.timeline || !reply || reply.marked?.has(event)) return
    ;(reply.marked ||= new Set()).add(event)
    const base = reply.quietSince ?? reply.startedAt
    console.info(`[voice ${this.pipeline}] +${Math.round(performance.now() - base)} ms ${event}`)
  }

  onDraftChange(draft) {
    if (draft === this.spec) {
      // While they are still quiet, make the first sentence's voice in advance.
      const transcriber = this.transcriber
      if (draft.sentences.length && transcriber && !transcriber.talking && this.phase === "listening") draft.allowVoice(1)
      return
    }
    if (this.reply?.draft === draft) {
      if (draft.sentences.length) this.mark(this.reply, "reply's first words")
      if (draft.utterances[0]?.chunks.length) this.mark(this.reply, "reply's first audio")
      this.pump()
    }
  }

  cancelSpec() {
    this.spec?.cancel()
    this.spec = null
  }

  onTurnEnd({ text, reason, silenceMs = 0 }) {
    if (this.phase !== "listening") return
    if (!text) {
      this.transcriber?.pause()
      this.cancelSpec()
      this.setPhase(this.messages.length ? "ready" : "idle")
      this.onNotice("I didn't catch anything. Tap the mic and try again.")
      return
    }
    if (reason === "time") this.onNotice(`That's the ${this.maxTurnSeconds}-second limit for one answer.`)
    // A tap or the time limit means they have finished, whatever the tutor thinks.
    this.startReply(text, { quietSince: reason === "silence" ? performance.now() - silenceMs : null })
  }

  // The student carried on talking before the reply's voice: take it all back.
  onResume() {
    const reply = this.reply
    if (!reply || reply.committed || this.closed) return
    // The reply goes back to being this turn's candidate: if all they add is "um, yeah,
    // that's it", it still answers them (and its finished voice is kept for reuse).
    const draft = this.cancelReply({ keepDraft: true })
    if (draft && !draft.error) {
      draft.studentSpoke()
      this.cancelSpec()
      this.spec = draft
    } else {
      draft?.cancel()
    }
    this.speech.stopSpeaking()
    this.live = { ...this.live, text: this.transcriber?.text() || "" }
    this.setPhase("listening")
    this.transcriber?.resumeTurn()
  }

  // ── the reply ──────────────────────────────────────────────────────────────

  startReply(said, { typed = false, quietSince = null } = {}) {
    let draft = null
    if (!typed && this.spec && !this.spec.error && sameExplanation(this.spec.text, said)) draft = this.spec
    else this.cancelSpec()
    this.spec = null
    const adopted = Boolean(draft)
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
      quietSince, // when the student went quiet (null: they tapped, typed or ran out of time)
      typed,
      soundSince: null, // the student started making a sound (before the reply's voice)
      startedAt: performance.now(),
      lead: 0,
    }
    this.reply = reply
    this.mark(reply, `turn end: ${!adopted ? "new reply requested" : draft.sentences.length ? "candidate reply already written" : "candidate reply on its way"}`)
    this.retryHistory = null
    this.onError("")
    this.live = { ...this.live, level: 0, speaking: false }
    this.setPhase("thinking")
    if (typed) this.commit(reply) // typed answers cannot be taken back

    if (this.speaking) {
      draft.voice = draft.voice || this.voice // drafted before the voice was connected
      draft.allowVoice(Infinity)
      const firstReady = draft.utterances[0]?.done && draft.utterances[0].chunks.length
      reply.lead = firstReady ? READY_LEAD_S : PLAYBACK_LEAD_S
      reply.playback = this.speech.startSpeech({ lead: reply.lead })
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

  // Returns the reply's draft when keepDraft (the caller then owns it), else cancels it.
  cancelReply({ keepDraft = false } = {}) {
    const reply = this.reply
    this.reply = null
    if (!reply) return null
    reply.ended = true
    clearTimeout(reply.voiceTimer)
    clearTimeout(reply.holdTimer)
    clearTimeout(reply.soundTimer)
    if (!keepDraft) reply.draft.cancel()
    if (reply.playback && this.speech.playback) this.speech.stopSpeaking()
    return keepDraft ? reply.draft : null
  }

  // The reply is final: the student's words and the tutor's reply appear; the mic stops.
  commit(reply) {
    if (reply.committed) return
    reply.committed = true
    this.transcriber?.pause()
    this.setMessages([...this.messages, { id: reply.messageId, role: "student", text: reply.said }])
    if (!reply.typed && this.transcriber) this.refineTurn(reply.messageId, this.transcriber.turnRecording())
    this.emit() // the pending bubble gives way to the message
  }

  // Screen only: the student's message becomes Parakeet's transcript of the same audio.
  refineTurn(messageId, audio) {
    if (!this.speech.refine || audio.length < 16000 * 0.3) return
    this.speech.refine(audio).then((text) => {
      if (!text || this.closed) return
      const message = this.messages.find((m) => m.id === messageId)
      if (!message || message.shown === text) return
      this.setMessages(this.messages.map((m) => (m.id === messageId ? { ...m, shown: text } : m)))
    })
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

  // The tutor thinks the student is mid-explanation: hold the reply (voice and text) until
  // they have been quiet SEMANTIC_HOLD_MS. If they carry on meanwhile, onResume takes it all back.
  holdForStudent(reply) {
    // Never start over the student: if they are making a sound right now, wait until it is
    // either them carrying on (onResume takes the reply back) or just a noise (it ends).
    if (!reply.typed && this.transcriber?.piece) reply.soundSince ??= performance.now()
    else reply.soundSince = null
    if (reply.soundSince !== null && performance.now() - reply.soundSince < SOUND_WAIT_MAX_MS) {
      if (!reply.soundTimer) {
        reply.soundTimer = setTimeout(() => {
          reply.soundTimer = null
          if (this.reply === reply) this.pump()
        }, SOUND_RECHECK_MS)
      }
      return true
    }
    if (reply.quietSince === null || reply.draft.studentFinished !== false) return false
    const waitMs = reply.quietSince + SEMANTIC_HOLD_MS - performance.now()
    if (waitMs <= 0) return false
    if (!reply.holdTimer) {
      reply.holdTimer = setTimeout(() => {
        reply.holdTimer = null
        reply.quietSince = null // held long enough
        if (this.reply === reply) this.pump()
      }, waitMs)
    }
    return true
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

    if (!reply.committed && this.holdForStudent(reply)) return
    if (draft.waiting) {
      draft.answerNow() // it judged them mid-explanation, and they have stayed quiet: answer now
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
            this.mark(reply, `voice starts (heard after a ${Math.round(reply.lead * 1000)} ms buffer)`)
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
