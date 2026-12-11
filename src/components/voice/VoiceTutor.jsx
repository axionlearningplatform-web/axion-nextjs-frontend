"use client"

// Voice tab — "teach it back".
//
// The student explains out loud how to answer the question; a tutor model
// listens and, like a curious classmate / critical teacher, asks ONE probing
// question when the logic slips, or confirms briefly and ends the conversation
// when it is right. Nothing here is marked or saved.
//
// Two modes, chosen by VOICE_MODE in the Django .env (GET /api/questions/voice/config):
//   chat  the cheap option: the student's words are transcribed on their own device
//         (Moonshine, free) while they talk; the tutor (MARKING_MODEL) starts drafting a
//         reply at every pause, and gpt-realtime speaks it the moment the turn ends.
//         If the student carries on talking before the voice starts, the reply is
//         cancelled and their turn continues. See services/voice/chatConversation.js.
//   live  continuous spoken conversation with VOICE_LIVE_MODEL (GPT-Live or
//         gemini-3.8-live), which asks its own questions and decides when
//         the student has got it.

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
import { ChatConversation, chatVoiceSupport } from "@/services/voice/chatConversation"
import { GeminiLiveConversation, geminiLiveSupport } from "@/services/voice/geminiLiveSession"
import { LiveConversation, liveSupport } from "@/services/voice/liveSession"
import { getLocalSpeech } from "@/services/voice/localSpeech"

const CONFIG_URL = "/api/questions/voice/config"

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

// First visit: the free speech model downloads once (then the browser keeps it).
function SpeechModelStatus({ state }) {
  const parts = [state.stt]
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
        <span>Getting the free speech recognition ready (first time on this device only)…</span>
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
  const [canRetry, setCanRetry] = useState(false)
  const [levels, setLevels] = useState({ mic: 0, speaker: 0 })
  const [liveSeconds, setLiveSeconds] = useState(0)
  const [liveMax, setLiveMax] = useState(0)
  const [usageSeconds, setUsageSeconds] = useState(null)
  const [wave, setWave] = useState([])
  const [heard, setHeard] = useState(false)
  const [support] = useState(() => ({
    live: liveSupport(),
    geminiLive: geminiLiveSupport(),
    chat: chatVoiceSupport(),
  }))
  const speech = getLocalSpeech()
  const speechState = useSyncExternalStore(
    (listener) => speech.subscribe(listener),
    () => speech.state,
    () => speech.state
  )
  const [speakOverride, setSpeakOverride] = useState(null) // student's speaker toggle

  const messagesRef = useRef([])
  const liveRef = useRef(null)
  const chatRef = useRef(null) // the chat conversation engine (created on first use)
  const scrollRef = useRef(null)
  const conversationIdRef = useRef(0) // live mode: callbacks from a reset conversation are ignored
  const typingRef = useRef(false)

  // The replies are spoken by gpt-realtime when the backend has it switched on (VOICE_TTS + key).
  const ttsAvailable = Boolean(config?.tts) && mode === "chat"
  const speakReplies = ttsAvailable && (speakOverride ?? true)
  const canDictate = mode === "chat" && support.chat.supported
  const showTyping = typing || (mode === "chat" && !canDictate)
  const started = messages.length > 0 || phase !== "idle"

  function setTypingMode(value) {
    typingRef.current = value
    setTyping(value)
    chatRef.current?.setTyping(value)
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

  // Download (first time) and load the speech model as soon as the Voice tab is
  // opened in chat mode, so it is ready by the first answer; it stays loaded.
  useEffect(() => {
    if (!isVisible || !canDictate) return
    speech.loadStt()
  }, [isVisible, canDictate, speech])

  // Leaving the tab stops listening / ends a live call (no spend while hidden).
  useEffect(() => {
    if (isVisible) return
    chatRef.current?.suspend()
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
      chatRef.current?.close()
      chatRef.current = null
      getLocalSpeech().stopSpeaking()
      liveRef.current?.end("user")
    },
    []
  )

  // ── chat mode ──────────────────────────────────────────────────────────────

  // One engine per conversation; its callbacks are ignored once it is replaced ("Start over").
  function getChat() {
    if (chatRef.current) return chatRef.current
    const engine = new ChatConversation({
      questionId,
      maxTurnSeconds: maxSpeechSeconds,
      maxTurns,
      pipeline: config?.chat_pipeline || "luna",
      speak: speakReplies,
      onState: (state) => {
        if (chatRef.current !== engine) return
        setPhase(state.phase)
        setCanRetry(state.retry)
        if (state.phase === "listening") {
          setDraft(state.text)
          setSpeechActive(state.speaking)
          setHeard(state.heard)
          setRemainingMs(state.remainingMs)
          setWave((prev) => [...prev.slice(-27), state.level])
        } else {
          setDraft(state.pending || "")
          setSpeechActive(false)
          setRemainingMs(null)
          setWave([])
        }
      },
      onMessages: (items) => {
        if (chatRef.current === engine) commitMessages(items)
      },
      onTurn: (value) => {
        if (chatRef.current === engine) setTurn(value)
      },
      onDone: (value) => {
        if (chatRef.current === engine) setOutcome(value)
      },
      onError: (message, { typeInstead = false } = {}) => {
        if (chatRef.current !== engine) return
        setError(message)
        if (typeInstead) setTypingMode(true)
      },
      onNotice: (message) => {
        if (chatRef.current === engine) setNotice(message)
      },
    })
    engine.setTyping(typingRef.current)
    chatRef.current = engine
    return engine
  }

  function startListening() {
    if (!canDictate) {
      setTypingMode(true)
      return
    }
    setError("")
    setNotice("")
    setHeard(false)
    getChat().start()
  }

  function submitTyped() {
    const text = typed.trim()
    if (!text || phase === "thinking" || phase === "done") return
    setTyped("")
    setNotice("")
    setError("")
    getChat().sendTyped(text)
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
    // VOICE_LIVE_MODEL: GPT-Live (WebRTC) or Gemini Live (WebSocket), same interface.
    const Conversation = config?.live_engine === "gemini" ? GeminiLiveConversation : LiveConversation
    const conversation = new Conversation({
      questionId,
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
    chatRef.current?.end()
  }

  // ── shared ─────────────────────────────────────────────────────────────────

  function reset() {
    conversationIdRef.current += 1
    chatRef.current?.close()
    chatRef.current = null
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
    setCanRetry(false)
    setUsageSeconds(null)
    setLiveSeconds(0)
  }

  function onOrb() {
    if (mode === "live") {
      if (phase === "idle") startLive()
      return
    }
    speech.unlockAudio() // sound is only allowed after a tap (iPad)
    if (phase === "listening") chatRef.current?.finishTurn()
    else if (phase === "speaking") chatRef.current?.skipSpeech() // tap while it talks = skip to answering
    else if (phase === "idle" || phase === "ready") startListening()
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

  const liveSupportInfo = config?.live_engine === "gemini" ? support.geminiLive : support.live
  const liveUnavailable = mode === "live" && !liveSupportInfo.supported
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
          : phase === "connecting"
            ? "connecting"
            : phase === "thinking"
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
          : !heard
            ? "Start speaking…"
            : "Pause to send, or tap to finish"
        : phase === "speaking"
            ? "Speaking… tap to answer"
            : phase === "connecting"
              ? "Connecting…"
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
        : phase === "listening"
          ? wave[wave.length - 1] || 0
          : 0.05

  return (
    <div className="overflow-hidden rounded-[6px] border border-white/[0.06] bg-[#1a1714]">
      <div className="flex flex-wrap items-center gap-3 border-b border-white/[0.06] px-5 py-3">
        <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#dba476]">Teach it back</p>
        <span className="rounded-full border border-white/[0.08] px-2.5 py-0.5 text-[10px] tracking-[0.06em] text-[#8f8378]">
          {mode === "live"
            ? `Live voice · ${config.live_model || "GPT-Live"}`
            : `${canDictate ? "On-device transcription" : "Typed"} · ${ttsAvailable ? "GPT voice" : "text replies"}`}
        </span>
        {ttsAvailable && (
          <button
            type="button"
            onClick={() => {
              if (!speakReplies) speech.unlockAudio()
              chatRef.current?.setSpeak(!speakReplies)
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

      {canDictate && !showTyping && <SpeechModelStatus state={speechState} />}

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
                : `Up to ${maxSpeechSeconds} seconds per answer. ${
                    canDictate ? "Pause when you've finished and it replies." : ""
                  }${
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
              message.shown || message.text // the student's words: Parakeet's cleaner version once it is ready
            )}
          </Bubble>
        ))}

        {mode === "chat" && phase === "listening" && (
          <Bubble role="student" muted>
            {draft ? (
              <>
                {draft}
                <span className="ml-0.5 inline-block h-[1em] w-[2px] translate-y-[2px] animate-pulse bg-[#dba476]" />
              </>
            ) : (
              <span className="inline-flex items-center gap-3">
                <Waveform levels={wave} />
                <span className="text-[12px] italic text-[#8f8378]">{heard ? "Listening…" : "Speak now…"}</span>
              </span>
            )}
          </Bubble>
        )}
        {mode === "chat" && phase === "thinking" && draft && <Bubble role="student">{draft}</Bubble>}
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
          {error && canRetry && mode === "chat" && (
            <button
              type="button"
              onClick={() => chatRef.current?.retry()}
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
              {liveSupportInfo.insecure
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
                  disabled={
                    mode === "live" ? phase !== "idle" : phase === "thinking" || phase === "connecting"
                  }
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
                    disabled={phase === "thinking"}
                    placeholder={messages.length ? "Type your answer…" : "Type your explanation…"}
                    className="min-h-[52px] flex-1 resize-y rounded-[4px] border border-white/[0.08] bg-[#120f0d] px-3 py-2.5 text-[14px] leading-relaxed text-[#e8e4dc] outline-none placeholder:text-[#4f4a45] focus:border-[#c8864a]/50"
                  />
                  <button
                    type="button"
                    onClick={submitTyped}
                    disabled={!typed.trim() || phase === "thinking"}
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
                  onClick={() => setTypingMode(!typing)}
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

      {mode === "chat" && (
        // Attribution required by CC BY 4.0 (Parakeet); full list in THIRD_PARTY_NOTICES.md.
        <p className="border-t border-white/[0.04] px-5 py-2 text-[10px] leading-relaxed text-[#5f5953]">
          On-device transcription: NVIDIA{" "}
          <a
            href="https://huggingface.co/nvidia/parakeet-tdt-0.6b-v2"
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-2 hover:text-[#9b8f84]"
          >
            Parakeet TDT 0.6B v2
          </a>{" "}
          (
          <a
            href="https://creativecommons.org/licenses/by/4.0/"
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-2 hover:text-[#9b8f84]"
          >
            CC BY 4.0
          </a>
          , converted to ONNX) and Moonshine (MIT).
        </p>
      )}
    </div>
  )
}
