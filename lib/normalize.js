/**
 * Streaming-safe normalization of We-need reasoning text.
 *
 * The normalizer rewrites the openers that DeepSeek post-training tends to
 * fall back to ("Let me", "Let's", "I need to", "We should", ...) into
 * "We need", drops an infinitive "to" right after it, and can anchor the first
 * sentence of a block on "We need" when that is safe.
 *
 * It is pure and incremental: `push(text)` returns the text that is already
 * decidable, `flush()` resolves the held suffix at block end. Feeding one
 * string in any chunking and flushing must produce the same output as feeding
 * it whole; `test/normalize.test.mjs` checks that property exhaustively.
 */

const WORD_RE = /^[A-Za-z']+/

/** Discourse fillers that may precede a fallback opener. */
const FILLERS = new Set([
  'okay', 'ok', 'alright', 'hmm', 'now', 'first', 'next', 'then', 'so', 'well',
])

/**
 * Openers matched at a sentence start, in priority order. `words` must match
 * token by token; `optionalTo` also consumes a following infinitive "to";
 * `fallback` marks the openers that indicate the model left We-need style.
 */
const SEQUENCES = [
  { words: ['let', 'me'], fallback: true },
  { words: ['let', 'us'], fallback: true },
  { words: ["let's"], fallback: true },
  { words: ['i', 'need'], optionalTo: true, fallback: true },
  { words: ['i', 'should'], fallback: true },
  { words: ['i', 'will'], fallback: true },
  { words: ['i', 'can'], fallback: true },
  { words: ['i', 'must'], fallback: true },
  { words: ['i', 'have', 'to'], fallback: true },
  { words: ["i'll"], fallback: true },
  { words: ["i'm", 'going', 'to'], fallback: true },
  { words: ['we', 'should'], fallback: true },
  { words: ['we', 'will'], fallback: true },
  { words: ['we', 'can'], fallback: true },
  { words: ['we', 'must'], fallback: true },
  { words: ["we'll"], fallback: true },
  // Already We-need style; only the infinitive "to" is removed.
  { words: ['we', 'need'], optionalTo: true, fallback: false },
  // "To check X, ..." -> "We need check X, ..."
  { words: ['to'], fallback: false },
]

/** Common imperative verbs used only by the safe prefix heuristic. */
const VERBS = new Set([
  'analyze', 'answer', 'ask', 'begin', 'build', 'check', 'choose', 'compare',
  'compute', 'confirm', 'consider', 'create', 'decide', 'define', 'determine',
  'examine', 'explain', 'find', 'fix', 'follow', 'handle', 'implement',
  'inspect', 'keep', 'look', 'make', 'map', 'open', 'parse', 'plan', 'read',
  'reason', 'remove', 'review', 'rewrite', 'run', 'search', 'see', 'start',
  'test', 'think', 'trace', 'try', 'understand', 'update', 'use', 'verify',
  'write',
])

/**
 * Tokenize the head of a buffer into words with their character spans.
 * @param {string} buffer - pending text.
 * @param {boolean} final - treat the last token as complete at end of input.
 */
function scanTokens(buffer, final) {
  const tokens = []
  let i = 0
  while (i < buffer.length && /\s/.test(buffer[i])) i++
  while (tokens.length < 12) {
    const match = WORD_RE.exec(buffer.slice(i))
    if (!match) break
    const raw = match[0]
    const start = i
    const end = i + raw.length
    const complete = final || end < buffer.length
    tokens.push({ raw, lower: raw.toLowerCase(), start, end, complete })
    if (!complete) break
    i = end
    const punctuation = /^[.,!?;:]*\s*/.exec(buffer.slice(i))
    i += punctuation[0].length
  }
  return tokens
}

/**
 * Match one opener sequence against tokens.
 * @returns {{state: 'match', end: number, fallback: boolean} | {state: 'partial'} | {state: 'none'}}
 */
function matchSequence(tokens, sequence, final) {
  let index = 0
  for (const expected of sequence.words) {
    const token = tokens[index]
    if (!token) return final ? { state: 'none' } : { state: 'partial' }
    if (token.lower === expected) {
      if (!token.complete && !final) return { state: 'partial' }
      index += 1
      continue
    }
    if (!token.complete && !final && expected.startsWith(token.lower)) return { state: 'partial' }
    return { state: 'none' }
  }
  let end = tokens[index - 1].end
  if (sequence.optionalTo) {
    const next = tokens[index]
    if (next && next.lower === 'to') {
      if (!next.complete && !final) return { state: 'partial' }
      end = next.end
    } else if (next && !next.complete && !final && 'to'.startsWith(next.lower)) {
      return { state: 'partial' }
    } else if (!next && !final) {
      // Wait one token: the infinitive "to" may still arrive.
      return { state: 'partial' }
    }
  }
  return { state: 'match', end, fallback: sequence.fallback }
}

/**
 * Classify the pending buffer at a sentence start.
 * @param {string} buffer - pending text, beginning at a sentence start.
 * @param {boolean} final - no more text will arrive.
 */
function classify(buffer, final) {
  const tokens = scanTokens(buffer, final)
  let filler = 0
  while (filler < tokens.length) {
    const token = tokens[filler]
    if (FILLERS.has(token.lower)) {
      if (!token.complete && !final) return { state: 'partial' }
      filler += 1
      continue
    }
    if (!token.complete && !final) {
      // A partial word may still grow into a filler, e.g. "The" -> "Then".
      for (const candidate of FILLERS) {
        if (candidate.startsWith(token.lower)) return { state: 'partial' }
      }
    }
    break
  }
  let partial = false
  for (const sequence of SEQUENCES) {
    const result = matchSequence(tokens.slice(filler), sequence, final)
    if (result.state === 'match') {
      return { state: 'match', end: result.end, fallback: result.fallback }
    }
    if (result.state === 'partial') partial = true
  }
  if (partial && !final) return { state: 'partial' }
  return {
    state: 'none',
    pendingFirstWord: tokens.length > 0 && !tokens[0].complete,
  }
}

/** Lowercase only the first character, preserving the rest. */
function lowerFirst(text) {
  return text.length === 0 ? text : text[0].toLowerCase() + text.slice(1)
}

/**
 * Reusable incremental reasoning normalizer.
 */
export class ReasoningNormalizer {
  /**
   * @param {{ ensureStart?: 'off' | 'fallback' | 'best-effort' }} [options]
   */
  constructor(options = {}) {
    this.ensureStart = options.ensureStart ?? 'best-effort'
    this.buffer = ''
    this.sentenceStart = true
    this.started = false
    this.sawFallback = false
  }

  /** @param {string} text @returns {string} decidable output */
  push(text) {
    this.buffer += text
    let out = ''
    for (;;) {
      if (this.sentenceStart) {
        // Keep leading whitespace and list bullets outside the sentence head.
        for (;;) {
          const lead = /^(?:\s+|[-*+]\s+)/.exec(this.buffer)
          if (!lead) break
          out += lead[0]
          this.buffer = this.buffer.slice(lead[0].length)
        }
        if (!this.buffer) break
        const result = classify(this.buffer, false)
        if (result.state === 'partial') break
        if (result.state === 'match') {
          out += 'We need'
          if (result.fallback) this.sawFallback = true
          this.buffer = this.buffer.slice(result.end)
          this.sentenceStart = false
          this.started = true
          continue
        }
        if (!this.started && this.ensureStart === 'best-effort') {
          if (result.pendingFirstWord) break
          const prefixed = this.prefixIfVerb()
          if (prefixed !== undefined) {
            out += prefixed
            this.buffer = ''
            this.sentenceStart = false
            this.started = true
            continue
          }
        }
        out += this.buffer
        this.buffer = ''
        this.sentenceStart = false
        this.started = true
        continue
      }
      const boundary = /[.!?](?=\s)|\n/.exec(this.buffer)
      if (boundary) {
        let end = boundary.index + boundary[0].length
        if (boundary[0] !== '\n') {
          while (end < this.buffer.length && /\s/.test(this.buffer[end])) end += 1
        }
        out += this.buffer.slice(0, end)
        this.buffer = this.buffer.slice(end)
        this.sentenceStart = true
        continue
      }
      // Hold a trailing terminator until we know whether whitespace follows.
      const hold = /[.!?]$/.test(this.buffer)
      const cut = hold ? this.buffer.length - 1 : this.buffer.length
      out += this.buffer.slice(0, cut)
      this.buffer = this.buffer.slice(cut)
      break
    }
    return out
  }

  /** Resolve everything still held; call once at block end. */
  flush() {
    let out = ''
    for (;;) {
      if (!this.buffer) break
      if (this.sentenceStart) {
        const lead = /^\s+/.exec(this.buffer)
        if (lead) {
          out += lead[0]
          this.buffer = this.buffer.slice(lead[0].length)
        }
        if (!this.buffer) break
        const result = classify(this.buffer, true)
        if (result.state === 'match') {
          out += 'We need'
          if (result.fallback) this.sawFallback = true
          this.buffer = this.buffer.slice(result.end)
          this.sentenceStart = false
          continue
        }
        out += this.buffer
        this.buffer = ''
        this.sentenceStart = false
        continue
      }
      out += this.buffer
      this.buffer = ''
    }
    return out
  }

  /** Prefix a verb-first first sentence with "We need", or leave it alone. */
  prefixIfVerb() {
    const match = /^([A-Za-z']+)([\s\S]*)$/.exec(this.buffer)
    if (!match) return undefined
    if (match[2].length === 0) return undefined
    if (!VERBS.has(match[1].toLowerCase())) return undefined
    return 'We need ' + lowerFirst(this.buffer)
  }
}

/**
 * Normalize one complete reasoning text.
 * @param {string} text
 * @param {{ ensureStart?: 'off' | 'fallback' | 'best-effort' }} [options]
 * @returns {string}
 */
export function normalizeReasoningText(text, options = {}) {
  const normalizer = new ReasoningNormalizer(options)
  return normalizer.push(text) + normalizer.flush()
}

/**
 * Heuristic detector for a fallback opener, used by tests and diagnostics.
 * @param {string} text
 */
export function containsFallbackOpener(text) {
  return /(^|[.!?]\s+|\n)\s*(?:(?:okay|ok|alright|hmm|now|first|next|then|so|well)\s*[,.]?\s*)*(?:let\s+(?:me|us)|let's|i\s+(?:need|should|will|can|must|have\s+to|'ll|'m\s+going)|we\s+(?:should|will|can|must)|we'll)\b/i
    .test(text)
}
