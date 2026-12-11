// The tutor's voice in chat mode: gpt-realtime-2.1-mini used as a reader.
//
//   POST /api/questions/[id]/voice/speech/session -> short-lived client secret (Django; the
//   session is locked there: model, voice, read-aloud instructions, no reasoning)
//   browser <== one WebSocket for the whole conversation ==> OpenAI Realtime
//
// Each sentence is its own out-of-band response (conversation "none"), so sentences
// never build up context, several can be generated at once, and one can be
// cancelled without touching the others. Measured: first audio 0.45-0.8 s after a
// sentence is sent on an open connection.
//
// say(text) -> an utterance: { chunks: Float32Array[] (24 kHz), done, failed, cancel(), onChange }
//
// Pipeline "realtime-mini" (VOICE_CHAT_PIPELINE): the session is the tutor itself (its
// instructions hold the rules and this question's reference answer), and
// respond(input) asks it for the whole reply: its voice arrives in chunks and its words
// in utterance.transcript. Still out-of-band, so a candidate reply made during a pause
// can be thrown away without touching anything else.
//
// Audio already made in this conversation is reused: a sentence that was voiced for a
// draft and comes up again (the student said a little more, the reply did not change)
// plays at once, and is not paid for twice.

import { pcm16Base64ToFloat32 } from "./localSpeech"

export const VOICE_RATE = 24000
const CONNECT_TIMEOUT_MS = 10000
const AUDIO_CACHE_SIZE = 40 // sentences

let nextTag = 0

export class ChatVoice {
  constructor({ questionId, onError }) {
    this.questionId = questionId
    this.onError = onError || (() => {})
    this.socket = null
    this.closed = false
    this.byTag = new Map() // tag -> utterance
    this.byResponse = new Map() // response id -> utterance
    this.usage = { responses: 0, spoken: 0, text_in: 0, cached_in: 0, text_out: 0, audio_out: 0 }
    this.reported = { ...this.usage }
    this.audioCache = new Map() // spoken text -> Float32Array[] (finished sentences)
    this.model = ""
    this.pipeline = ""
  }

  // ── connection ─────────────────────────────────────────────────────────────

  open() {
    if (this.closed) return Promise.reject(new Error("closed"))
    if (this.socket?.readyState === 1) return Promise.resolve()
    if (!this.opening) {
      this.opening = this.connect().finally(() => {
        this.opening = null
      })
    }
    return this.opening
  }

  async connect() {
    const response = await fetch(`/api/questions/${this.questionId}/voice/speech/session`, {
      method: "POST",
      credentials: "include",
      headers: { Accept: "application/json" },
      cache: "no-store",
    })
    const data = await response.json().catch(() => ({}))
    if (!response.ok || !data.client_secret || !data.url) {
      throw new Error(data.detail || `The tutor's voice could not start (HTTP ${response.status}).`)
    }
    if (this.closed) throw new Error("closed")
    this.model = data.model || ""
    this.pipeline = data.pipeline || "luna"
    await new Promise((resolve, reject) => {
      const socket = new WebSocket(data.url, ["realtime", `openai-insecure-api-key.${data.client_secret}`])
      this.socket = socket
      let settled = false
      const settle = (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (error) reject(error)
        else resolve()
      }
      const timer = setTimeout(() => {
        socket.close()
        settle(new Error("The tutor's voice took too long to connect."))
      }, CONNECT_TIMEOUT_MS)
      socket.onopen = () => {
        settle()
        this.warmUp()
      }
      socket.onerror = () => settle(new Error("The tutor's voice could not connect."))
      socket.onmessage = (event) => {
        try {
          this.handleEvent(JSON.parse(event.data))
        } catch {
          // ignore malformed messages
        }
      }
      socket.onclose = () => {
        settle(new Error("The tutor's voice connection closed."))
        if (this.socket !== socket) return
        this.socket = null
        // Sentences still being made on that connection are lost: report them as failed.
        this.byTag.forEach((utterance) => utterance.finish(true))
        this.byTag.clear()
        this.byResponse.clear()
      }
    })
  }

  // The first response on a new session is ~0.1 s slower than the rest (measured); a
  // tiny text-only response right after connecting takes that hit long before the first
  // reply (no audio). realtime-mini: it reads the session's own instructions (the rules and
  // this question's reference), so that prefix is in the prompt cache while the student is
  // still talking and every reply after it reads it at the cached rate. (Without this the
  // first replies, often started a moment apart, each paid the full rate.)
  warmUp() {
    const tutor = this.pipeline === "realtime-mini"
    this.send({
      type: "response.create",
      response: {
        conversation: "none",
        metadata: { tag: "warm-up" },
        output_modalities: ["text"],
        max_output_tokens: tutor ? 1 : 16,
        input: [],
        ...(tutor ? {} : { instructions: "Reply with the single word: ok" }),
      },
    })
  }

  send(message) {
    if (this.socket?.readyState !== 1) return false
    this.socket.send(JSON.stringify(message))
    return true
  }

  close() {
    this.closed = true
    this.byTag.forEach((utterance) => utterance.cancel())
    try {
      this.socket?.close()
    } catch {
      // already closed
    }
    this.socket = null
  }

  // ── speaking ───────────────────────────────────────────────────────────────

  // Starts making the audio for one sentence at once (reconnecting if needed).
  say(text) {
    const tag = `s${(nextTag += 1)}`
    const utterance = new Utterance(this, tag, text)
    const cached = this.audioCache.get(cacheKey(text))
    if (cached) {
      utterance.chunks = [...cached]
      utterance.done = true
      return utterance
    }
    utterance.onChange(() => {
      if (utterance.done && !utterance.failed && !utterance.cancelled && utterance.chunks.length) this.remember(text, utterance.chunks)
    })
    this.byTag.set(tag, utterance)
    const request = {
      type: "response.create",
      response: {
        conversation: "none",
        metadata: { tag },
        output_modalities: ["audio"],
        input: [],
        instructions: `Say exactly the following, and nothing else:\n${text}`,
      },
    }
    if (!this.send(request)) {
      this.open()
        .then(() => {
          if (!utterance.cancelled && !this.send(request)) utterance.finish(true)
        })
        .catch(() => utterance.finish(true))
    }
    return utterance
  }

  // realtime-mini: the tutor's reply to `input` (a JSON string), voiced unless textOnly.
  respond(input, { textOnly = false } = {}) {
    const tag = `r${(nextTag += 1)}`
    const utterance = new Utterance(this, tag, "")
    this.byTag.set(tag, utterance)
    const request = {
      type: "response.create",
      response: {
        conversation: "none",
        metadata: { tag },
        output_modalities: textOnly ? ["text"] : ["audio"],
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: input }] }],
      },
    }
    if (!this.send(request)) {
      this.open()
        .then(() => {
          if (!utterance.cancelled && !this.send(request)) utterance.finish(true)
        })
        .catch(() => utterance.finish(true))
    }
    return utterance
  }

  handleEvent(event) {
    const type = event?.type || ""
    if (type === "response.created") {
      const utterance = this.byTag.get(event.response?.metadata?.tag)
      if (!utterance) return
      utterance.responseId = event.response.id
      this.byResponse.set(event.response.id, utterance)
      if (utterance.cancelled) this.send({ type: "response.cancel", response_id: utterance.responseId })
    } else if (type === "response.output_audio.delta") {
      const utterance = this.byResponse.get(event.response_id)
      if (utterance && !utterance.cancelled && event.delta) utterance.addChunk(pcm16Base64ToFloat32(event.delta))
    } else if (type === "response.output_audio_transcript.delta" || type === "response.output_text.delta") {
      const utterance = this.byResponse.get(event.response_id)
      if (utterance && !utterance.cancelled && event.delta) utterance.addText(event.delta)
    } else if (type === "response.done") {
      const response = event.response || {}
      const utterance = this.byResponse.get(response.id) || this.byTag.get(response.metadata?.tag)
      this.countUsage(response, utterance)
      if (!utterance) return
      this.byResponse.delete(response.id)
      this.byTag.delete(utterance.tag)
      utterance.finish(response.status === "failed" || (response.status !== "completed" && !utterance.chunks.length))
    } else if (type === "error") {
      const message = event.error?.message || "Voice error."
      if (/cancel/i.test(event.error?.code || "") || /no active response|cancel/i.test(message)) return
      // A sentence that was never started (refused request): fail the oldest waiting one.
      const waiting = [...this.byTag.values()].find((utterance) => !utterance.responseId && !utterance.done)
      if (waiting) {
        this.byTag.delete(waiting.tag)
        waiting.finish(true)
      }
      this.onError(message)
    }
  }

  countUsage(response, utterance) {
    const usage = response.usage
    if (!usage) return
    this.usage.responses += 1
    if (utterance && !utterance.cancelled) this.usage.spoken += 1
    this.usage.text_in += usage.input_token_details?.text_tokens ?? usage.input_tokens ?? 0
    this.usage.cached_in += usage.input_token_details?.cached_tokens_details?.text_tokens ?? usage.input_token_details?.cached_tokens ?? 0
    this.usage.text_out += usage.output_token_details?.text_tokens ?? 0
    this.usage.audio_out += usage.output_token_details?.audio_tokens ?? 0
  }

  remember(text, chunks) {
    const key = cacheKey(text)
    this.audioCache.delete(key)
    this.audioCache.set(key, chunks)
    while (this.audioCache.size > AUDIO_CACHE_SIZE) this.audioCache.delete(this.audioCache.keys().next().value)
  }

  // ── cost log ───────────────────────────────────────────────────────────────

  reportUsage() {
    const delta = {}
    let any = false
    Object.keys(this.usage).forEach((key) => {
      delta[key] = this.usage[key] - this.reported[key]
      if (delta[key]) any = true
    })
    if (!any) return
    this.reported = { ...this.usage }
    fetch(`/api/questions/${this.questionId}/voice/speech/usage`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(delta),
      keepalive: true,
    }).catch(() => {})
  }
}

class Utterance {
  constructor(voice, tag, text) {
    this.voice = voice
    this.tag = tag
    this.text = text
    this.chunks = []
    this.transcript = "" // respond(): the words of the reply, as they arrive
    this.responseId = null
    this.done = false
    this.failed = false
    this.cancelled = false
    this.listeners = new Set()
  }

  onChange(listener) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  notify() {
    this.listeners.forEach((listener) => listener(this))
  }

  addChunk(samples) {
    this.chunks.push(samples)
    this.notify()
  }

  addText(delta) {
    this.transcript += delta
    this.notify()
  }

  finish(failed = false) {
    if (this.done) return
    this.done = true
    this.failed = failed
    this.notify()
  }

  cancel() {
    if (this.cancelled || this.done) return
    this.cancelled = true
    if (this.responseId) this.voice.send({ type: "response.cancel", response_id: this.responseId })
    this.finish(true)
  }
}

// The same words always sound the same: exact text, ignoring spacing.
function cacheKey(text) {
  return String(text || "").replace(/\s+/g, " ").trim()
}
