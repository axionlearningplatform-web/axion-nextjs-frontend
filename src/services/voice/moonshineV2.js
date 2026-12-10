// Moonshine v2 Medium (moonshine-ai "streaming" medium, 245M parameters, MIT) for the live
// transcript. transformers.js does not run Moonshine v2 yet, so this drives its five ONNX
// graphs directly (community export Masterx/moonshine-streaming-medium-ONNX, int8):
//
//   audio (16 kHz) -> frontend -> features -> encoder -> adapter -> memory -> cross K/V
//   -> decoder, one token at a time with its own K/V cache (greedy), until end of text
//
// Each piece of speech (a few seconds, see streamTranscriber.js) is transcribed whole.
// Published average English WER 6.65% (Open ASR datasets) against ~10% for Moonshine v1 base.
// Measured in Chrome (WASM, 4 threads, M-series Mac): ~0.15 s per second of speech.

const LAYERS = 14
const HEADS = 10
const HEAD_DIM = 64
const BOS = 1
const EOS = 2
const CHUNK = 640 // the frontend takes multiples of 40 ms

export const MOONSHINE_V2_FILES = [
  "frontend.onnx", // fp32 (the convolution state should stay exact)
  "encoder_int8.onnx",
  "adapter_int8.onnx",
  "cross_kv_int8.onnx",
  "decoder_kv_int8.onnx",
]

export class MoonshineV2 {
  // ort: onnxruntime-web; files: { [name]: Uint8Array } (MOONSHINE_V2_FILES); tokenizer: tokenizer.json text
  static async create(ort, files, tokenizer, sessionOptions = {}) {
    const model = new MoonshineV2()
    model.ort = ort
    // One at a time: building a session briefly needs extra memory (iPad).
    const sessions = []
    for (const name of MOONSHINE_V2_FILES) sessions.push(await ort.InferenceSession.create(files[name], sessionOptions))
    ;[model.frontend, model.encoder, model.adapter, model.crossKv, model.decoder] = sessions
    model.vocab = vocabFrom(tokenizer)
    return model
  }

  async release() {
    for (const session of [this.frontend, this.encoder, this.adapter, this.crossKv, this.decoder]) {
      await session?.release?.().catch?.(() => {})
    }
  }

  tensor(type, data, dims) {
    return new this.ort.Tensor(type, data, dims)
  }

  // 16 kHz mono Float32Array -> text (punctuated, capitalised).
  async transcribe(audio, { maxTokensPerSecond = 6.5 } = {}) {
    const T = (type, data, dims) => this.tensor(type, data, dims)
    const zero = () => T("int64", BigInt64Array.from([0n]), [1])
    const n = Math.max(CHUNK, Math.ceil(audio.length / CHUNK) * CHUNK)
    const padded = new Float32Array(n)
    padded.set(audio)
    const front = await this.frontend.run({
      audio_chunk: T("float32", padded, [1, n]),
      sample_buffer: T("float32", new Float32Array(79), [1, 79]),
      sample_len: zero(),
      conv1_buffer: T("float32", new Float32Array(768 * 4), [1, 768, 4]),
      conv2_buffer: T("float32", new Float32Array(1536 * 4), [1, 1536, 4]),
      frame_count: zero(),
    })
    const { encoded } = await this.encoder.run({ features: front.features })
    const { memory } = await this.adapter.run({ encoded, pos_offset: zero() })
    const cross = await this.crossKv.run({ memory })
    let kSelf = T("float32", new Float32Array(0), [LAYERS, 1, HEADS, 0, HEAD_DIM])
    let vSelf = T("float32", new Float32Array(0), [LAYERS, 1, HEADS, 0, HEAD_DIM])
    const maxTokens = Math.max(8, Math.ceil((audio.length / 16000) * maxTokensPerSecond))
    const ids = []
    let token = BOS
    for (let i = 0; i < maxTokens; i += 1) {
      const out = await this.decoder.run({
        token: T("int64", BigInt64Array.from([BigInt(token)]), [1, 1]),
        k_self: kSelf,
        v_self: vSelf,
        out_k_cross: cross.k_cross,
        out_v_cross: cross.v_cross,
      })
      kSelf = out.out_k_self
      vSelf = out.out_v_self
      const logits = out.logits.data
      let best = 0
      for (let j = 1; j < logits.length; j += 1) if (logits[j] > logits[best]) best = j
      if (best === EOS) break
      ids.push(best)
      token = best
    }
    return this.decode(ids)
  }

  // SentencePiece-style BPE with byte fallback ("▁" = space, "<0xNN>" = raw UTF-8 bytes).
  decode(ids) {
    const bytes = []
    let text = ""
    const flush = () => {
      if (bytes.length) text += new TextDecoder().decode(Uint8Array.from(bytes.splice(0)))
    }
    for (const id of ids) {
      const piece = this.vocab[id]
      if (piece === undefined || id <= EOS) continue
      const byte = /^<0x([0-9A-Fa-f]{2})>$/.exec(piece)
      if (byte) {
        bytes.push(parseInt(byte[1], 16))
        continue
      }
      flush()
      if (/^<<ST_\d+>>$/.test(piece)) continue // special tokens
      text += piece.replace(/▁/g, " ")
    }
    flush()
    return text.replace(/\s+/g, " ").trim()
  }
}

function vocabFrom(tokenizer) {
  const json = typeof tokenizer === "string" ? JSON.parse(tokenizer) : tokenizer
  const vocab = []
  for (const [piece, id] of Object.entries(json.model.vocab)) vocab[id] = piece
  for (const added of json.added_tokens || []) vocab[added.id] = added.content
  return vocab
}
