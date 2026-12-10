// Chat mode, pipeline "gemini-live" (VOICE_CHAT_PIPELINE=gemini-3.8-live): Gemini Live is the
// tutor. Same job as ChatVoice.respond in the realtime-mini pipeline: the student's words
// (transcribed on the device) go in as text, the reply comes back as speech + its words.
//
//   POST /api/questions/[id]/voice/speech/session -> one ephemeral token for the conversation
//   (Django locks the model, voice and the tutor instructions with this question's reference
//   into it; it allows several sessions)
//   browser <== one WebSocket session per reply ==> Gemini Live
//
// A Gemini Live session remembers everything said in it, and a candidate reply drafted during
// a pause may be thrown away. So each reply gets a fresh session (the conversation so far is
// in the request itself), and one spare session is kept connected and set up so a reply never
// waits for a connection. A reply that is no longer wanted is cut off by closing its session.
//
// respond(input) -> an utterance: { chunks: Float32Array[] (24 kHz), transcript, done, failed,
// cancelled, cancel(), onChange }   (the same shape as ChatVoice's)

import { pcm16Base64ToFloat32 } from "./localSpeech"

const CONNECT_TIMEOUT_MS = 10000
const TOKEN_MARGIN_MS = 60000 // fetch a new token this long before the current one expires

export class GeminiChatVoice {
  constructor({ questionId, onError }) {
    this.questionId = questionId
    this.onError = onError || (() => {})
    this.closed = false
    this.token = null // { token, wsUrl, model, expiresAt, uses }
    this.spare = null // Promise<LiveSocket>, connected and set up
    this.sockets = new Set()
    this.usage = { responses: 0, spoken: 0, text_in: 0, audio_in: 0, cached_in: 0, text_out: 0, audio_out: 0 }
    this.reported = { ...this.usage }
    this.model = ""
    this.pipeline = "gemini-live"
  }

  // Ready when a spare session is connected (the conversation's first reply then starts at once).
  open() {
    if (this.closed) return Promise.reject(new Error("closed"))
    if (!this.spare) this.spare = this.connect()
    const spare = this.spare
    return spare.then(
      () => undefined,
      (error) => {
        if (this.spare === spare) this.spare = null
        throw error
      }
    )
  }

  async fetchToken() {
    const response = await fetch(`/api/questions/${this.questionId}/voice/speech/session`, {
      method: "POST",
      credentials: "include",
      headers: { Accept: "application/json" },
      cache: "no-store",
    })
    const data = await response.json().catch(() => ({}))
    if (!response.ok || !data.token || !data.ws_url || !data.model) {
      throw new Error(data.detail || `The tutor could not start (HTTP ${response.status}).`)
    }
    this.model = data.model || ""
    this.token = {
      token: data.token,
      wsUrl: data.ws_url,
      model: data.model,
      expiresAt: Number(data.expires_at) * 1000 || Date.now() + 10 * 60000,
      uses: Number(data.sessions) || 1,
    }
  }

  async connect(retried = false) {
    if (this.closed) throw new Error("closed")
    const stale = !this.token || this.token.uses < 1 || Date.now() > this.token.expiresAt - TOKEN_MARGIN_MS
    if (stale) await this.fetchToken()
    if (this.closed) throw new Error("closed")
    this.token.uses -= 1
    const socket = new LiveSocket(this, this.token)
    try {
      await socket.ready
    } catch (error) {
      if (retried || this.closed) throw error
      this.token = null // refused (used up or expired early): one retry with a new token
      return this.connect(true)
    }
    return socket
  }

  // The tutor's reply to `input` (a JSON string). Gemini Live only speaks (textOnly: the
  // caller just does not play it).
  respond(input) {
    const utterance = new GeminiUtterance()
    const spare = this.spare || this.connect()
    this.spare = null
    spare
      .then((socket) => (socket.closed ? this.connect() : socket)) // the spare timed out while idle
      .then((socket) => {
        if (utterance.cancelled || this.closed) {
          socket.close()
          return
        }
        socket.run(input, utterance)
      })
      .catch((error) => {
        this.onError(error?.message || "Gemini Live could not connect.")
        utterance.finish(true)
      })
    // Ready the next one in the background (a reply after this one, or a newer candidate).
    if (!this.closed) {
      this.spare = this.connect()
      this.spare.catch(() => {
        this.spare = null
      })
    }
    return utterance
  }

  addUsage(usage, spoken) {
    this.usage.responses += 1
    if (spoken) this.usage.spoken += 1
    for (const detail of usage.promptTokensDetails || []) {
      this.usage[detail.modality === "AUDIO" ? "audio_in" : "text_in"] += Number(detail.tokenCount) || 0
    }
    for (const detail of usage.responseTokensDetails || []) {
      const key = detail.modality === "AUDIO" ? "audio_out" : "text_out"
      this.usage[key] += Number(detail.tokenCount) || 0
    }
    this.usage.text_out += Number(usage.thoughtsTokenCount) || 0 // thinking is billed as output
    this.usage.cached_in += Number(usage.cachedContentTokenCount) || 0
  }

  close() {
    this.closed = true
    this.sockets.forEach((socket) => socket.close())
    this.sockets.clear()
    this.spare?.then((socket) => socket.close()).catch(() => {})
    this.spare = null
  }

  // ── cost log (same endpoint as ChatVoice; the server prices it as Gemini Live) ──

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

// One Gemini Live session, used for exactly one reply.
class LiveSocket {
  constructor(owner, token) {
    this.owner = owner
    this.utterance = null
    this.usage = null
    this.closed = false
    owner.sockets.add(this)
    this.ready = new Promise((resolve, reject) => {
      const socket = new WebSocket(`${token.wsUrl}?access_token=${encodeURIComponent(token.token)}`)
      socket.binaryType = "arraybuffer"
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
        settle(new Error("Gemini Live took too long to connect."))
        this.close()
      }, CONNECT_TIMEOUT_MS)
      // Everything else (instructions, voice) is locked into the token.
      socket.onopen = () => this.send({ setup: { model: `models/${token.model}` } })
      socket.onerror = () => settle(new Error("Gemini Live could not connect."))
      socket.onmessage = (event) => {
        let message
        try {
          const text = typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data)
          message = JSON.parse(text)
        } catch {
          return
        }
        if (message.setupComplete) settle()
        else this.handle(message)
      }
      socket.onclose = (event) => {
        settle(new Error(event?.reason || "Gemini Live closed the connection."))
        this.closed = true
        owner.sockets.delete(this)
        this.report()
        // A reply still being made on this session is lost.
        if (this.utterance && !this.utterance.done) this.utterance.finish(true)
      }
    })
  }

  send(message) {
    if (this.socket?.readyState !== 1) return false
    this.socket.send(JSON.stringify(message))
    return true
  }

  run(input, utterance) {
    this.utterance = utterance
    utterance.socket = this
    const sent = this.send({ clientContent: { turns: [{ role: "user", parts: [{ text: input }] }], turnComplete: true } })
    if (!sent) utterance.finish(true)
  }

  handle(message) {
    // The session's total so far; Gemini sends it with turnComplete, which comes only once the
    // reply's audio would have finished playing (seconds after the last audio arrives).
    if (message.usageMetadata) this.usage = message.usageMetadata
    const utterance = this.utterance
    if (message.serverContent?.turnComplete) this.report()
    const content = message.serverContent
    if (!utterance || !content || utterance.cancelled) return
    for (const part of content.modelTurn?.parts || []) {
      if (part.inlineData?.data) utterance.addChunk(pcm16Base64ToFloat32(part.inlineData.data))
    }
    if (content.outputTranscription?.text) utterance.addText(content.outputTranscription.text)
    if (content.turnComplete) {
      utterance.finish(false)
      // usageMetadata may arrive with or just after turnComplete: close a moment later.
      setTimeout(() => this.close(), 300)
    }
  }

  report() {
    if (this.reported || !this.usage) return
    this.reported = true
    this.owner.addUsage(this.usage, Boolean(this.utterance && !this.utterance.cancelled))
  }

  close() {
    if (this.closed) return
    this.closed = true
    try {
      this.socket?.close()
    } catch {
      // already closed
    }
  }
}

class GeminiUtterance {
  constructor() {
    this.text = ""
    this.chunks = []
    this.transcript = ""
    this.done = false
    this.failed = false
    this.cancelled = false
    this.socket = null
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
    this.socket?.close() // stops the reply (and its cost) at once
    this.finish(true)
  }
}
