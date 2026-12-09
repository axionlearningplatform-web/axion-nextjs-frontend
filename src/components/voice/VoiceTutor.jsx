"use client"

// Voice tab — "teach it back".
//
// The student explains out loud how to answer the question; a tutor model
// listens and, like a curious classmate / critical teacher, asks ONE probing
// question when the logic slips, or confirms briefly and ends the conversation
// when it is right. Nothing here is marked or saved.
//
// Two modes, chosen by VOICE_MODE in the Django .env (GET /api/questions/voice/config):
//   chat  the cheap option: speech runs free in the browser (Whisper turns the
//         recorded answer into text, Kokoro reads the tutor's reply aloud);
//         only the tutor (VOICE_MODEL) is paid. Feels live: a turn ends when
//         the student pauses, and listening restarts after the reply is spoken.
//   live  spoken conversation with GPT-Live; the same tutor judges each turn.

import { useEffect, useRef, useState, useSyncExternalStore } from "react"
import useSWR from "swr"
import {
  AudioLines,
  CircleCheck,
  Keyboard,
  Lightbulb,
  Loader2,
  Mic,
  PhoneOff,
  RotateCcw,
  SendHorizontal,
  Square,
  TriangleAlert,
  Volume2,
  VolumeX,
} from "lucide-react"

import fetcher from "@/lib/fetcher"
import { cn } from "@/lib/utils"
import { Dictation, dictationSupport } from "@/services/voice/dictation"
import { LiveConversation, liveSupport } from "@/services/voice/liveSession"
import { getLocalSpeech, localSpeechSupport, pcm16Base64ToFloat32 } from "@/services/voice/localSpeech"
import { VoiceRecorder, recorderSupport } from "@/services/voice/recorder"

const CONFIG_URL = "/api/questions/voice/config"
const AUTO_LISTEN_DELAY_MS = 900
const AFTER_SPEECH_LISTEN_DELAY_MS = 350

let idCounter = 0
function nextId() {
  idCounter += 1
  return `v${Date.now().toString(36)}${idCounter}`
}

function Waveform({ levels }) {
  const bars = levels.length ? levels : [0]
  return (
    <span className="inline-flex h-5 items-center gap-[3px]" aria-hidden>
      {bars.map((level, i) => (
        <span
          key={i}
          className="w-[3px] rounded-full bg-[#dba476]"
          style={{ height: `${Math.max(3, Math.round(level * 20))}px`, opacity: 0.45 + level * 0.55 }}
        />
      ))}
    </span>
  )
}

// Chat mode: the tutor's reply streamed as NDJSON. Spoken sentences arrive first
// (onSentence) so the voice can start before the whole reply is written; the
// last line is the checked result. Throws { streamUnavailable } if the server
// can't stream, so the caller can fall back to the normal request.
// With speak=true and OpenAI speech switched on (VOICE_OPENAI_TTS), the same
// stream also carries the spoken audio: onAudio(base64 PCM) ... onAudioEnd().
async function streamTutorTurn(questionId, history, { speak = false, onSentence, onFinal, onAudio, onAudioEnd } = {}) {
  const response = await fetch(`/api/questions/${questionId}/voice/turn/stream`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json", Accept: "application/x-ndjson" },
    body: JSON.stringify({ mode: "chat", history, speak }),
  })
  const type = response.headers.get("content-type") || ""
  if (!response.ok || !type.includes("ndjson") || !response.body) {
    const data = await response.json().catch(() => ({}))
    const error = new Error(data.detail || `The tutor could not reply (HTTP ${response.status}).`)
    error.streamUnavailable = response.status === 404 || response.status === 405 || response.status >= 500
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
      if (event.type === "sentence") onSentence?.(event.text)
      else if (event.type === "audio") onAudio?.(event.pcm)
      else if (event.type === "audio_done" || event.type === "audio_error") onAudioEnd?.(event)
      else if (event.type === "final") {
        final = event
        onFinal?.(event) // show the text now, even while the voice is still streaming
      } else if (event.type === "error") throw new Error(event.detail || "The tutor could not reply.")
    }
  }
  if (!final) throw new Error("The tutor's reply was cut off. Try again.")
  return final
}

async function requestTutorTurn(questionId, history, mode) {
  const response = await fetch(`/api/questions/${questionId}/voice/turn`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ mode, history }),
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(data.detail || `The tutor could not reply (HTTP ${response.status}).`)
  return data
}

function formatClock(totalSeconds) {
  const seconds = Math.max(0, Math.round(totalSeconds))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`
}

function CountdownRing({ fraction, size = 92 }) {
  const radius = size / 2 - 3
  const circumference = 2 * Math.PI * radius
  return (
    <svg className="pointer-events-none absolute inset-0 -rotate-90" width={size} height={size} aria-hidden>
      <circle cx={size / 2} cy={size / 2} r={radius} fill="none" stroke="rgba(255,255,255,0.06)" strokeWidth="3" />
      <circle
        cx={size / 2}
        cy={size / 2}
        r={radius}
        fill="none"
        stroke={fraction < 0.2 ? "#d9774f" : "#dba476"}
        strokeWidth="3"
        strokeLinecap="round"
        strokeDasharray={circumference}
        strokeDashoffset={circumference * (1 - Math.max(0, Math.min(1, fraction)))}
        style={{ transition: "stroke-dashoffset 200ms linear" }}
      />
    </svg>
  )
}

function Orb({ state, level = 0, fraction = null, onClick, disabled, label }) {
  const active = state === "listening" || state === "speaking"
  const scale = 1 + Math.min(0.22, level * 0.35)
  return (
    <div className="flex flex-col items-center gap-2">
      <div className="relative flex size-[92px] items-center justify-center">
        {fraction !== null && <CountdownRing fraction={fraction} />}
        {active && (
          <span
            className="absolute inset-[10px] rounded-full bg-[#c8864a]/20"
            style={{ transform: `scale(${scale + 0.12})`, transition: "transform 120ms ease-out" }}
          />
        )}
        <button
          type="button"
          onClick={onClick}
          disabled={disabled}
          aria-label={label}
          className={cn(
            "relative flex size-[68px] items-center justify-center rounded-full border transition-colors",
            state === "listening"
              ? "border-[#e0a774] bg-[#c8864a] text-[#1a120b]"
              : state === "speaking"
                ? "border-[#c8864a]/70 bg-[#2a1f17] text-[#efbd94]"
                : "border-[#9b673d]/55 bg-[#c8864a]/12 text-[#dba476] hover:bg-[#c8864a]/20",
            disabled && "cursor-default opacity-70"
          )}
          style={active ? { transform: `scale(${scale})`, transition: "transform 120ms ease-out" } : undefined}
        >
          {state === "thinking" || state === "connecting" ? (
            <Loader2 className="size-6 animate-spin" />
          ) : state === "listening" ? (
            <Square className="size-5 fill-current" />
          ) : state === "speaking" ? (
            <AudioLines className="size-6" />
          ) : (
            <Mic className="size-6" />
          )}
        </button>
      </div>
      <p className="h-4 text-[11px] tracking-[0.04em] text-[#8f8378]">{label}</p>
    </div>
  )
}

function Bubble({ role, children, muted = false }) {
  const student = role === "student"
  return (
    <div className={cn("flex animate-in fade-in slide-in-from-bottom-1 duration-300", student ? "justify-end" : "justify-start")}>
      <div
        className={cn(
          "max-w-[85%] rounded-[10px] px-4 py-2.5 text-[14px] leading-relaxed",
          student
            ? "rounded-br-[3px] border border-[#c8864a]/25 bg-[#c8864a]/12 text-[#efe4da]"
            : "rounded-bl-[3px] border border-white/[0.06] bg-[#120f0d] text-[#d8cfc6]",
          muted && "opacity-70"
        )}
      >
        {children}
      </div>
    </div>
  )
}

// First visit: the free speech models download once (then the browser keeps them).
function SpeechModelStatus({ state, tts }) {
  const parts = tts ? [state.stt, state.tts] : [state.stt]
  const failed = parts.find((part) => part.status === "error")
  if (failed) {
    return (
      <p className="border-b border-white/[0.06] px-5 py-2 text-[11px] text-[#d99658]">
        On-device speech could not load ({failed.error || "unknown error"}). You can still type your answers.
      </p>
    )
  }
  if (!parts.some((part) => part.status === "loading")) return null
  const loaded = parts.reduce((sum, part) => sum + (part.loaded || 0), 0)
  const total = parts.reduce((sum, part) => sum + (part.total || 0), 0)
  const percent = total ? Math.min(100, Math.round((loaded / total) * 100)) : 0
  return (
    <div className="border-b border-white/[0.06] px-5 py-2.5">
      <div className="flex items-center justify-between text-[11px] text-[#8f8378]">
        <span>Getting the free voice models ready (first time on this device only)…</span>
        <span>{total ? `${Math.round(loaded / 1e6)} / ${Math.round(total / 1e6)} MB` : ""}</span>
      </div>
      <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-white/[0.06]">
        <div className="h-full rounded-full bg-[#c8864a] transition-[width] duration-300" style={{ width: `${percent}%` }} />
      </div>
    </div>
  )
}

function ThinkingDots() {
  return (
    <span className="inline-flex items-center gap-1 py-1" aria-label="Thinking">
      {[0, 1, 2].map((i) => (
        <span
          key={i}
          className="size-1.5 animate-bounce rounded-full bg-[#8f8378]"
          style={{ animationDelay: `${i * 140}ms` }}
        />
      ))}
    </span>
  )
}

export default function VoiceTutor({ questionId, isVisible = true, MathText, onFinishedChange }) {
  const { data: config, error: configError } = useSWR(CONFIG_URL, fetcher, { revalidateOnFocus: false })
  const mode = config?.mode === "live" ? "live" : "chat"
  const maxSpeechSeconds = config?.max_speech_seconds || 60
  const maxTurns = config?.max_turns || 4

  const [messages, setMessages] = useState([])
  // idle | listening | thinking | ready | done   (chat)
  // idle | connecting | listening | standby | thinking | speaking | ending | done   (live)
  const [phase, setPhase] = useState("idle")
  const [draft, setDraft] = useState("")
  const [remainingMs, setRemainingMs] = useState(null)
  const [speechActive, setSpeechActive] = useState(false)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const [outcome, setOutcome] = useState(null) // resolved | wrap_up | limit | user | error
  const [typing, setTyping] = useState(false)
  const [typed, setTyped] = useState("")
  const [turn, setTurn] = useState(0)
  const [retryHistory, setRetryHistory] = useState(null)
  const [levels, setLevels] = useState({ mic: 0, speaker: 0 })
  const [liveSeconds, setLiveSeconds] = useState(0)
  const [liveMax, setLiveMax] = useState(0)
  const [usageSeconds, setUsageSeconds] = useState(null)
  const [wave, setWave] = useState([])
  const [heard, setHeard] = useState(false)
  const [support] = useState(() => ({
    dictation: dictationSupport(),
    live: liveSupport(),
    recorder: recorderSupport(),
    local: localSpeechSupport(),
  }))
  const speech = getLocalSpeech()
  const speechState = useSyncExternalStore(
    (listener) => speech.subscribe(listener),
    () => speech.state,
    () => speech.state
  )
  const [speakOverride, setSpeakOverride] = useState(null) // student's speaker toggle

  const messagesRef = useRef([])
  const dictationRef = useRef(null)
  const recorderRef = useRef(null)
  const liveRef = useRef(null)
  const autoListenRef = useRef(null)
  const scrollRef = useRef(null)
  const conversationIdRef = useRef(0)
  const typingRef = useRef(false)
  const visibleRef = useRef(isVisible)

  // Free on-device Whisper when possible; the browser's own dictation otherwise.
  const useRecorder = mode === "chat" && support.local && support.recorder.supported
  const whisperModel = config?.whisper_model === "base" ? "base" : "small"
  // Who speaks the replies: OpenAI (streamed from the server, VOICE_OPENAI_TTS)
  // or free on-device Kokoro.
  const ttsEngine = config?.tts_engine === "openai" ? "openai" : "kokoro"
  const ttsAvailable = Boolean(config?.tts) && (ttsEngine === "openai" ? mode === "chat" : useRecorder)
  const speakReplies = ttsAvailable && (speakOverride ?? true)
  const canDictate = useRecorder || support.dictation.supported
  const showTyping = typing || (mode === "chat" && !canDictate)
  const started = messages.length > 0 || phase !== "idle"

  function setTypingMode(value) {
    typingRef.current = value
    setTyping(value)
  }

  function commitMessages(next) {
    messagesRef.current = next
    setMessages(next)
  }

  // Keep the newest message in view.
  useEffect(() => {
    const el = scrollRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [messages, draft, phase])

  // Download (first time) and load the on-device speech models once the Voice
  // tab is opened in chat mode; they stay loaded for the next questions.
  useEffect(() => {
    if (!isVisible || !useRecorder) return
    speech.loadStt(whisperModel)
    if (ttsAvailable && ttsEngine === "kokoro") speech.loadTts() // OpenAI voice needs no download
  }, [isVisible, useRecorder, whisperModel, ttsAvailable, ttsEngine, speech])

  // Leaving the tab stops listening / ends a live call (no spend while hidden).
  useEffect(() => {
    visibleRef.current = isVisible
    if (isVisible) return
    clearTimeout(autoListenRef.current)
    dictationRef.current?.cancel()
    recorderRef.current?.cancel()
    recorderRef.current?.close()
    getLocalSpeech().stopSpeaking()
    liveRef.current?.end("user")
  }, [isVisible])

  // Tell the page when the conversation is over (finished, ended or stopped),
  // so the student can move to the next question.
  useEffect(() => {
    onFinishedChange?.(phase === "done")
  }, [phase, onFinishedChange])

  // Live call clock.
  useEffect(() => {
    if (mode !== "live" || !["listening", "standby", "thinking", "speaking"].includes(phase)) return undefined
    const id = setInterval(() => setLiveSeconds(liveRef.current?.elapsedSeconds() || 0), 500)
    return () => clearInterval(id)
  }, [mode, phase])

  // Unmount (next question): release the microphone and close any session.
  useEffect(
    () => () => {
      clearTimeout(autoListenRef.current)
      dictationRef.current?.abort()
      recorderRef.current?.close()
      getLocalSpeech().stopSpeaking()
      liveRef.current?.end("user")
    },
    []
  )

  // ── chat mode ──────────────────────────────────────────────────────────────

  function startListening({ fromGesture }) {
    clearTimeout(autoListenRef.current)
    if (!canDictate) {
      setTypingMode(true)
      return
    }
    if (useRecorder) {
      startRecording({ fromGesture })
      return
    }
    setError("")
    setNotice("")
    setDraft("")
    setRemainingMs(maxSpeechSeconds * 1000)
    const conversation = conversationIdRef.current
    const dictation = new Dictation({
      maxSeconds: maxSpeechSeconds,
      onUpdate: ({ text, remainingMs: left, sinceActivityMs }) => {
        setDraft(text)
        setRemainingMs(left)
        setSpeechActive(sinceActivityMs < 700)
      },
      onEnd: ({ text, reason }) => {
        setSpeechActive(false)
        setRemainingMs(null)
        setDraft("")
        if (conversation !== conversationIdRef.current) return
        if (reason === "cancelled") {
          setPhase(messagesRef.current.length ? "ready" : "idle")
          return
        }
        if (text.trim()) {
          if (reason === "time") setNotice(`That's the ${maxSpeechSeconds}-second limit for one answer.`)
          sendStudentTurn(text.trim())
        } else {
          setNotice("I didn't catch anything. Tap the mic and try again.")
          setPhase(messagesRef.current.length ? "ready" : "idle")
        }
      },
      onError: ({ code, message, text }) => {
        setSpeechActive(false)
        setRemainingMs(null)
        setDraft("")
        if (conversation !== conversationIdRef.current) return
        setPhase(messagesRef.current.length ? "ready" : "idle")
        // Auto-listen without a tap can be refused on iPad: just wait for a tap.
        if (!fromGesture && code === "not-allowed") return
        setError(
          code === "not-allowed" && support.dictation.insecure
            ? "Dictation needs a secure connection (https or localhost), so it is blocked on this address. Type your explanation instead."
            : message
        )
        if (text) setTyped((value) => value || text)
        setTypingMode(true)
      },
    })
    dictationRef.current = dictation
    if (dictation.start()) setPhase("listening")
  }

  function startRecording({ fromGesture }) {
    setError("")
    setNotice("")
    setWave([])
    setHeard(false)
    setRemainingMs(maxSpeechSeconds * 1000)
    const conversation = conversationIdRef.current
    if (!recorderRef.current) {
      let tick = 0
      const recorder = new VoiceRecorder({
        maxSeconds: maxSpeechSeconds,
        onUpdate: ({ level, speaking, heardSpeech, remainingMs: left }) => {
          if (recorder !== recorderRef.current) return
          tick += 1
          setRemainingMs(left)
          setSpeechActive(speaking)
          setHeard(heardSpeech)
          if (tick % 2 === 0) setWave((prev) => [...prev.slice(-27), level])
        },
        onEnd: ({ blob, reason, heardSpeech, durationMs }) => {
          if (recorder !== recorderRef.current) return
          setSpeechActive(false)
          setRemainingMs(null)
          setWave([])
          if (reason === "cancelled") {
            setPhase(messagesRef.current.length ? "ready" : "idle")
            return
          }
          // Nothing said: don't pay to transcribe silence.
          if (!heardSpeech && (reason !== "done" || durationMs < 800)) {
            setNotice("I didn't catch anything. Tap the mic and try again.")
            setPhase(messagesRef.current.length ? "ready" : "idle")
            return
          }
          if (reason === "time") setNotice(`That's the ${maxSpeechSeconds}-second limit for one answer.`)
          transcribeAndSend(blob)
        },
        onError: ({ code, message }) => {
          if (recorder !== recorderRef.current) return
          setSpeechActive(false)
          setRemainingMs(null)
          setPhase(messagesRef.current.length ? "ready" : "idle")
          if (!fromGesture && code === "not-allowed") return
          setError(message)
          setTypingMode(true)
        },
      })
      recorderRef.current = recorder
    }
    setPhase("listening")
    recorderRef.current.start().then((ok) => {
      if (!ok && conversation === conversationIdRef.current && recorderRef.current?.active === false) {
        setPhase((value) => (value === "listening" ? (messagesRef.current.length ? "ready" : "idle") : value))
      }
    })
  }

  async function transcribeAndSend(blob) {
    const conversation = conversationIdRef.current
    setPhase("transcribing")
    try {
      const { text } = await speech.transcribe(blob)
      if (conversation !== conversationIdRef.current) return
      if (!text) {
        setNotice("I didn't catch anything. Tap the mic and try again.")
        setPhase(messagesRef.current.length ? "ready" : "idle")
        return
      }
      sendStudentTurn(text)
    } catch (transcribeError) {
      if (conversation !== conversationIdRef.current) return
      setError(transcribeError.message || "Could not transcribe your answer. Tap the mic and try again.")
      setPhase(messagesRef.current.length ? "ready" : "idle")
    }
  }

  function releaseMicrophone() {
    recorderRef.current?.close()
    recorderRef.current = null
  }

  function finishListening() {
    if (useRecorder) recorderRef.current?.finish("done")
    else dictationRef.current?.finish("done")
  }

  function sendStudentTurn(text) {
    const next = [...messagesRef.current, { id: nextId(), role: "student", text }]
    commitMessages(next)
    askTutor(next.map(({ role, text: t }) => ({ role, text: t })))
  }

  async function askTutor(history) {
    const conversation = conversationIdRef.current
    const current = () => conversation === conversationIdRef.current
    setPhase("thinking")
    setError("")
    setRetryHistory(null)
    // The voice starts while the reply is still streaming in: with Kokoro each
    // sentence is spoken as soon as it is written; with OpenAI speech the audio
    // itself streams from the server and plays as it arrives.
    const voice = config?.tts_voice || "af_heart"
    const useOpenAI = speakReplies && ttsEngine === "openai"
    const useKokoro = speakReplies && ttsEngine === "kokoro" && speech.state.tts.status === "ready"
    let session = null
    const ensureSession = () => {
      if (!session) {
        session = speech.startSpeech({
          voice,
          lead: useOpenAI ? 0.12 : 0.03,
          onStart: () => {
            if (current()) setPhase("speaking")
          },
        })
      }
      return session
    }
    const say = (sentence) => {
      if (useKokoro && current() && sentence) ensureSession().add(sentence)
    }
    let shown = null
    const showReply = (result) => {
      if (shown || !current()) return
      shown = result
      commitMessages([
        ...messagesRef.current,
        { id: nextId(), role: "tutor", text: result.reply, status: result.status },
      ])
      setTurn(result.turn || 0)
    }
    try {
      let result
      try {
        result = await streamTutorTurn(questionId, history, {
          speak: useOpenAI,
          onSentence: say,
          onFinal: showReply,
          onAudio: (pcm) => {
            if (useOpenAI && current()) ensureSession().addAudio(pcm16Base64ToFloat32(pcm), 24000)
          },
          onAudioEnd: (event) => {
            if (event.type === "audio_error" && current() && !session) {
              setNotice("The voice is unavailable right now; the reply is shown as text.")
            }
          },
        })
      } catch (streamError) {
        if (!streamError.streamUnavailable || session) throw streamError
        result = await requestTutorTurn(questionId, history, "chat") // older server: no streaming
      }
      if (!current()) return
      showReply(result)
      const finished = result.status === "resolved" || result.status === "wrap_up"
      if (finished) releaseMicrophone()
      // Kokoro and nothing streamed (fields in another order): speak it all now.
      if (!session && useKokoro && result.speech) say(result.speech)
      let spoke = false
      if (session) {
        session.end()
        setPhase("speaking")
        await session.done // never record while it speaks
        spoke = true
        if (!current()) return
      }
      if (finished) {
        setOutcome(result.status)
        setPhase("done")
        return
      }
      setPhase("ready")
      // Feels like a conversation: start listening again by itself.
      if (canDictate && !typingRef.current) {
        autoListenRef.current = setTimeout(
          () => {
            if (current() && !typingRef.current && visibleRef.current) {
              startListening({ fromGesture: false })
            }
          },
          spoke ? AFTER_SPEECH_LISTEN_DELAY_MS : AUTO_LISTEN_DELAY_MS
        )
      }
    } catch (requestError) {
      if (session) speech.stopSpeaking()
      if (!current()) return
      setError(requestError.message || "The tutor could not reply.")
      setRetryHistory(history)
      setPhase("ready")
    }
  }

  function submitTyped() {
    const text = typed.trim()
    if (!text || phase === "thinking" || phase === "transcribing" || phase === "done") return
    clearTimeout(autoListenRef.current)
    dictationRef.current?.abort()
    recorderRef.current?.discard()
    speech.stopSpeaking()
    if (speakReplies) speech.unlockAudio()
    setTyped("")
    setNotice("")
    sendStudentTurn(text)
  }

  // ── live mode ──────────────────────────────────────────────────────────────

  function startLive() {
    setError("")
    setNotice("")
    setUsageSeconds(null)
    setLiveSeconds(0)
    setLiveMax(config?.live_max_seconds || 0)
    // Callbacks from a conversation that was reset ("Start over") are ignored.
    const id = conversationIdRef.current
    const current = () => id === conversationIdRef.current
    const conversation = new LiveConversation({
      questionId,
      evaluate: async (history) => {
        const result = await requestTutorTurn(questionId, history, "live")
        if (current()) setTurn(result.turn || 0)
        return result
      },
      onMessages: (items) => {
        if (current()) commitMessages(items.map((m) => ({ ...m })))
      },
      onStatus: (status) => {
        if (!current() || status === "ended" || status === "error") return
        setPhase(status)
      },
      onLevels: (value) => {
        if (current()) setLevels(value)
      },
      onEnded: ({ outcome: endOutcome, usage }) => {
        if (!current()) return
        setOutcome(endOutcome)
        setUsageSeconds(usage?.seconds ?? null)
        setPhase("done")
        setLevels({ mic: 0, speaker: 0 })
      },
      onError: (message) => {
        if (current()) setError(message)
      },
    })
    liveRef.current = conversation
    setPhase("connecting")
    conversation.start()
  }

  function endLive() {
    liveRef.current?.end("user")
  }

  // Chat: the student stops the conversation themselves.
  function endChat() {
    conversationIdRef.current += 1 // ignore a reply still on its way
    clearTimeout(autoListenRef.current)
    dictationRef.current?.abort()
    recorderRef.current?.discard()
    releaseMicrophone()
    speech.stopSpeaking()
    setDraft("")
    setRetryHistory(null)
    setOutcome("user")
    setPhase("done")
  }

  // ── shared ─────────────────────────────────────────────────────────────────

  function reset() {
    conversationIdRef.current += 1
    clearTimeout(autoListenRef.current)
    dictationRef.current?.abort()
    releaseMicrophone()
    speech.stopSpeaking()
    liveRef.current?.end("user")
    liveRef.current = null
    commitMessages([])
    setPhase("idle")
    setDraft("")
    setError("")
    setNotice("")
    setOutcome(null)
    setTurn(0)
    setTyped("")
    setRetryHistory(null)
    setUsageSeconds(null)
    setLiveSeconds(0)
  }

  function onOrb() {
    if (mode === "live") {
      if (phase === "idle") startLive()
      return
    }
    if (speakReplies) speech.unlockAudio() // sound is only allowed after a tap (iPad)
    if (phase === "listening") finishListening()
    else if (phase === "speaking") {
      speech.stopSpeaking() // tap while it talks = skip to answering
    } else if (phase === "idle" || phase === "ready") startListening({ fromGesture: true })
  }

  // ── render ─────────────────────────────────────────────────────────────────

  if (configError) {
    return (
      <div className="rounded-[3px] border border-white/[0.06] bg-[#1a1714] p-5 text-[13px] text-[#d99658]">
        Could not load the voice tutor. Refresh the page to try again.
      </div>
    )
  }
  if (!config) {
    return (
      <div className="flex h-40 items-center justify-center rounded-[3px] border border-white/[0.06] bg-[#1a1714]">
        <Loader2 className="size-5 animate-spin text-[#8f8378]" />
      </div>
    )
  }
  if (config.enabled === false) {
    return (
      <div className="rounded-[3px] border border-white/[0.06] bg-[#1a1714] p-5 text-[13px] text-[#9b8f84]">
        The voice tutor is unavailable while AI marking is switched off.
      </div>
    )
  }

  const liveUnavailable = mode === "live" && !support.live.supported
  const liveOn = mode === "live" && ["connecting", "listening", "standby", "thinking", "speaking", "ending"].includes(phase)
  const orbState =
    mode === "live"
      ? phase === "connecting" || phase === "ending"
        ? "connecting"
        : levels.speaker > 0.04 || phase === "speaking"
          ? "speaking"
          : phase === "listening" || phase === "standby"
            ? "listening"
            : phase === "thinking"
              ? "thinking"
              : "idle"
      : phase === "listening"
        ? "listening"
        : phase === "speaking"
          ? "speaking"
          : phase === "thinking" || phase === "transcribing"
            ? "thinking"
            : "idle"
  const orbLabel =
    mode === "live"
      ? {
          idle: "Start talking",
          connecting: phase === "ending" ? "Ending…" : "Connecting…",
          listening: phase === "standby" ? "Listening (paused until you speak)" : "Listening…",
          speaking: "Speaking…",
          thinking: "Thinking…",
        }[orbState]
      : phase === "listening"
        ? speechActive
          ? "Listening… tap to finish"
          : useRecorder && !heard
            ? "Start speaking…"
            : "Pause to send, or tap to finish"
        : phase === "transcribing"
          ? speechState.stt.status === "loading"
            ? "Loading speech model…"
            : "Transcribing…"
          : phase === "speaking"
            ? "Speaking… tap to skip"
            : phase === "thinking"
              ? "Thinking…"
          : phase === "ready"
            ? "Tap to answer"
            : "Tap to explain"
  const orbFraction =
    mode === "chat" && phase === "listening" && remainingMs !== null
      ? remainingMs / (maxSpeechSeconds * 1000)
      : mode === "live" && liveOn && liveMax
        ? 1 - liveSeconds / liveMax
        : null
  const orbLevel =
    mode === "live"
      ? Math.max(levels.mic, levels.speaker)
      : phase === "speaking"
        ? 0.3
        : useRecorder
          ? wave[wave.length - 1] || 0
        : speechActive
          ? 0.35
          : 0.05

  return (
    <div className="overflow-hidden rounded-[6px] border border-white/[0.06] bg-[#1a1714]">
      <div className="flex flex-wrap items-center gap-3 border-b border-white/[0.06] px-5 py-3">
        <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#dba476]">Teach it back</p>
        <span className="rounded-full border border-white/[0.08] px-2.5 py-0.5 text-[10px] tracking-[0.06em] text-[#8f8378]">
          {mode === "live"
            ? `Live voice · ${config.live_model || "GPT-Live"}`
            : useRecorder
              ? ttsEngine === "openai" && ttsAvailable
                ? "Whisper + OpenAI voice"
                : "On-device voice · free"
              : "Dictation · text replies"}
        </span>
        {ttsAvailable && (
          <button
            type="button"
            onClick={() => {
              if (speakReplies) speech.stopSpeaking()
              else speech.unlockAudio()
              setSpeakOverride(!speakReplies)
            }}
            aria-label={speakReplies ? "Mute spoken replies" : "Read replies aloud"}
            title={speakReplies ? "Replies are read aloud (tap to mute)" : "Replies are muted (tap to read aloud)"}
            className="inline-flex items-center gap-1 rounded-full border border-white/[0.08] px-2 py-0.5 text-[10px] text-[#8f8378] transition-colors hover:text-[#dba476]"
          >
            {speakReplies ? <Volume2 className="size-3" /> : <VolumeX className="size-3" />}
            {speakReplies ? "Read aloud" : "Muted"}
          </button>
        )}
        <span className="ml-auto text-[11px] text-[#5f5953]">
          {mode === "live" && liveOn
            ? `${formatClock(liveSeconds)} / ${formatClock(liveMax)}`
            : turn
              ? `Turn ${turn} of ${maxTurns}`
              : `Up to ${maxTurns} turns`}
        </span>
      </div>

      {useRecorder && <SpeechModelStatus state={speechState} tts={ttsAvailable && ttsEngine === "kokoro"} />}

      <div ref={scrollRef} className="max-h-[440px] min-h-[200px] space-y-3 overflow-y-auto px-5 py-5">
        {!started && (
          <div className="mx-auto max-w-[520px] py-4 text-center">
            <p className="font-serif text-[19px] text-[#eee9e4]">Explain your answer out loud</p>
            <p className="mt-2 text-[13px] leading-relaxed text-[#9b8f84]">
              Talk through how you would solve this question, as if teaching a friend. If your logic slips, you will
              get a question back instead of the answer. When your reasoning holds up, the conversation ends.
            </p>
            <p className="mt-2 text-[12px] text-[#5f5953]">
              {mode === "live"
                ? "Speak naturally; it replies as soon as you finish. Use the notepad below to plan first."
                : `Up to ${maxSpeechSeconds} seconds per answer. Pausing for two seconds sends it.${
                    ttsAvailable ? " Replies are read aloud." : ""
                  } Plan on the notepad below first if it helps.`}
            </p>
          </div>
        )}

        {messages.map((message) => (
          <Bubble key={message.id} role={message.role}>
            {message.role === "tutor" && MathText ? (
              <MathText className="text-[14px] leading-relaxed text-[#d8cfc6] [&_.katex]:text-[#efe4da] [&_p]:my-0">
                {message.text}
              </MathText>
            ) : (
              message.text
            )}
          </Bubble>
        ))}

        {mode === "chat" && phase === "listening" && useRecorder && (
          <Bubble role="student" muted>
            <span className="inline-flex items-center gap-3">
              <Waveform levels={wave} />
              <span className="text-[12px] italic text-[#8f8378]">{heard ? "Listening…" : "Speak now…"}</span>
            </span>
          </Bubble>
        )}
        {mode === "chat" && phase === "listening" && !useRecorder && (
          <Bubble role="student" muted>
            {draft || <span className="italic text-[#8f8378]">Listening…</span>}
            <span className="ml-0.5 inline-block h-[1em] w-[2px] translate-y-[2px] animate-pulse bg-[#dba476]" />
          </Bubble>
        )}
        {phase === "transcribing" && (
          <Bubble role="student" muted>
            <span className="inline-flex items-center gap-2 text-[12px] italic text-[#8f8378]">
              <Loader2 className="size-3.5 animate-spin" />
              Transcribing…
            </span>
          </Bubble>
        )}
        {phase === "thinking" && (
          <Bubble role="tutor">
            <ThinkingDots />
          </Bubble>
        )}
      </div>

      {outcome && phase === "done" && (
        <div
          className={cn(
            "mx-5 mb-4 flex items-start gap-3 rounded-[4px] border px-4 py-3 text-[13px] leading-relaxed",
            outcome === "resolved"
              ? "border-emerald-500/25 bg-emerald-500/[0.07] text-emerald-100"
              : "border-[#c8864a]/25 bg-[#c8864a]/[0.07] text-[#e8d6c4]"
          )}
        >
          {outcome === "resolved" ? (
            <CircleCheck className="mt-0.5 size-4 shrink-0 text-emerald-400" />
          ) : (
            <Lightbulb className="mt-0.5 size-4 shrink-0 text-[#dba476]" />
          )}
          <p className="flex-1">
            {outcome === "resolved"
              ? "Your explanation holds up. Nice work."
              : outcome === "wrap_up"
                ? "That's the end of this conversation. Read the tutor's last point, then try explaining it again."
                : outcome === "finished"
                  ? "That's the end of this conversation. Read the last point above, then try explaining it again if needed."
                  : outcome === "limit"
                    ? "Time's up for this conversation."
                  : outcome === "error"
                    ? "The conversation stopped because of a problem."
                    : "Conversation ended."}
            {usageSeconds !== null && <span className="ml-2 text-[11px] opacity-60">({Math.round(usageSeconds)} s of voice)</span>}
          </p>
          <button
            type="button"
            onClick={reset}
            className="inline-flex shrink-0 items-center gap-1.5 text-[12px] font-medium text-[#dba476] underline-offset-2 hover:underline"
          >
            <RotateCcw className="size-3.5" />
            Start over
          </button>
        </div>
      )}

      {(error || notice) && (
        <div className="mx-5 mb-4 flex items-start gap-2 text-[12px] leading-relaxed">
          {error && <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-[#d99658]" />}
          <p className={cn("flex-1", error ? "text-[#d99658]" : "text-[#8f8378]")}>{error || notice}</p>
          {error && retryHistory && (
            <button
              type="button"
              onClick={() => askTutor(retryHistory)}
              className="shrink-0 font-medium text-[#dba476] underline underline-offset-2"
            >
              Try again
            </button>
          )}
        </div>
      )}

      {phase !== "done" && (
        <div className="border-t border-white/[0.06] px-5 py-5">
          {liveUnavailable ? (
            <p className="text-center text-[13px] leading-relaxed text-[#d99658]">
              {support.live.insecure
                ? "Live voice needs a secure connection (https or localhost). Open the app on https, or set VOICE_MODE=chat."
                : "This browser cannot run live voice. Try Chrome or Safari, or set VOICE_MODE=chat."}
            </p>
          ) : (
            <div className="flex flex-col items-center gap-4">
              {(mode === "live" || !showTyping) && (
                <Orb
                  state={orbState}
                  level={orbLevel}
                  fraction={orbFraction}
                  onClick={onOrb}
                  disabled={mode === "live" ? phase !== "idle" : phase === "thinking" || phase === "transcribing"}
                  label={orbLabel}
                />
              )}

              {mode === "live" && liveOn && phase !== "ending" && (
                <button
                  type="button"
                  onClick={endLive}
                  className="inline-flex items-center gap-2 rounded-[2px] border border-white/[0.08] px-4 py-2 text-[12px] text-[#9b8f84] transition-colors hover:border-[#d9774f]/50 hover:text-[#e8a07f]"
                >
                  <PhoneOff className="size-3.5" />
                  End conversation
                </button>
              )}

              {mode === "chat" && messages.length > 0 && (
                <button
                  type="button"
                  onClick={endChat}
                  className="inline-flex items-center gap-2 rounded-[2px] border border-white/[0.08] px-4 py-2 text-[12px] text-[#9b8f84] transition-colors hover:border-[#d9774f]/50 hover:text-[#e8a07f]"
                >
                  <PhoneOff className="size-3.5" />
                  End conversation
                </button>
              )}

              {mode === "chat" && showTyping && (
                <div className="flex w-full max-w-[640px] items-end gap-2">
                  <textarea
                    value={typed}
                    onChange={(event) => setTyped(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && !event.shiftKey) {
                        event.preventDefault()
                        submitTyped()
                      }
                    }}
                    rows={2}
                    disabled={phase === "thinking" || phase === "transcribing"}
                    placeholder={messages.length ? "Type your answer…" : "Type your explanation…"}
                    className="min-h-[52px] flex-1 resize-y rounded-[4px] border border-white/[0.08] bg-[#120f0d] px-3 py-2.5 text-[14px] leading-relaxed text-[#e8e4dc] outline-none placeholder:text-[#4f4a45] focus:border-[#c8864a]/50"
                  />
                  <button
                    type="button"
                    onClick={submitTyped}
                    disabled={!typed.trim() || phase === "thinking" || phase === "transcribing"}
                    aria-label="Send"
                    className="flex size-[52px] shrink-0 items-center justify-center rounded-[4px] border border-[#9b673d]/45 bg-[#c8864a]/12 text-[#dba476] transition-colors hover:bg-[#c8864a]/20 disabled:opacity-40"
                  >
                    {phase === "thinking" ? <Loader2 className="size-4 animate-spin" /> : <SendHorizontal className="size-4" />}
                  </button>
                </div>
              )}

              {mode === "chat" && canDictate && (
                <button
                  type="button"
                  onClick={() => {
                    clearTimeout(autoListenRef.current)
                    if (!typing) {
                      dictationRef.current?.cancel()
                      recorderRef.current?.cancel()
                    }
                    setTypingMode(!typing)
                  }}
                  className="inline-flex items-center gap-1.5 text-[11px] tracking-[0.04em] text-[#5f5953] transition-colors hover:text-[#9b8f84]"
                >
                  {typing ? <Mic className="size-3.5" /> : <Keyboard className="size-3.5" />}
                  {typing ? "Speak instead" : "Type instead"}
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
