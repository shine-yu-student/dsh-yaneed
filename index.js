/**
 * We-need reasoning guard: keeps DeepSeek-family reasoning in the
 * "We need ..." chain-of-thought style.
 *
 * Three layers:
 * 1. a system-prompt style contract for matching routes;
 * 2. a streaming rewrite of reasoning deltas (and the authoritative block-end
 *    text) that turns Let-me/Let's fallbacks into We-need style;
 * 3. one durable corrective nudge per turn when a fallback was detected.
 */

import { randomUUID } from 'node:crypto'
import { ReasoningNormalizer } from './lib/normalize.js'
import { WE_NEED_CORRECTIVE_NUDGE, WE_NEED_STYLE_PROMPT } from './lib/prompt.js'

export const name = 'we-need-reasoning'

/** Core services this plugin registers against. */
export const inject = ['systemPrompt', 'agents']

const DEFAULTS = {
  /** Regex tested against the provider id and the model id (case-insensitive). */
  providerPattern: 'deepseek',
  /** Inject the We-need style contract into the system prompt. */
  prompt: true,
  /** System-prompt section order; external sections may use any finite order. */
  promptOrder: 9900,
  /** Rewrite reasoning chunks so fallback openers become "We need". */
  normalizeStream: true,
  /** 'off' | 'fallback' | 'best-effort' first-sentence anchoring. */
  ensureStart: 'best-effort',
  /** Inject one corrective user-role context after a detected fallback. */
  correctiveInjection: true,
  /** Minimum number of turns between corrective nudges for one session. */
  injectionCooldownTurns: 1,
  /** Hard cap of corrective nudges per session. */
  maxInjectionsPerSession: 6,
  /** Text of the corrective nudge. */
  correctiveText: WE_NEED_CORRECTIVE_NUDGE,
}

const ENSURE_START_MODES = new Set(['off', 'fallback', 'best-effort'])

/**
 * Compile a provider pattern, falling back to the DeepSeek default.
 * @param {unknown} pattern
 */
function compileProviderPattern(pattern) {
  try {
    return new RegExp(String(pattern ?? 'deepseek'), 'i')
  } catch {
    return /deepseek/i
  }
}

/**
 * Inject one corrective nudge for this turn when the budget allows it.
 * @param {{ agent: any, ctx: any, options: any, injection: any }} input
 */
function maybeNudge({ agent, ctx, options, injection }) {
  if (options.correctiveInjection === false) return
  try {
    const turn = ctx.agents.turnBoundaryOf(agent.session).lastTurn
    const lastTurn = injection.lastTurn.get(agent.id)
    const count = injection.count.get(agent.id) ?? 0
    if (count >= options.maxInjectionsPerSession) return
    if (lastTurn !== undefined && turn - lastTurn < options.injectionCooldownTurns) return
    injection.lastTurn.set(agent.id, turn)
    injection.count.set(agent.id, count + 1)
    agent.inject({
      id: randomUUID(),
      role: 'user',
      content: [Object.freeze({ type: 'text', text: options.correctiveText })],
      source: Object.freeze({ kind: 'user' }),
    })
  } catch {
    // The nudge is an optimization: never fail the model stream because of it.
  }
}

/**
 * Normalize one complete reasoning block.
 * @param {string} text
 * @param {any} options
 */
function normalizeBlockText(text, options) {
  const normalizer = new ReasoningNormalizer({ ensureStart: options.ensureStart })
  return normalizer.push(text) + normalizer.flush()
}

/**
 * Wrap a model chunk stream with reasoning normalization.
 * @param {AsyncIterable<any>} source
 * @param {{ request: any, agent: any, ctx: any, options: any, injection: any }} input
 */
async function* guardStream(source, { request, agent, ctx, options, injection }) {
  const states = new Map()
  let terminal = false

  function* flushOpen() {
    for (const [index, state] of states) {
      const tail = state.flush()
      if (tail) yield { type: 'reasoning-delta', index, text: tail }
    }
    states.clear()
  }

  for await (const chunk of source) {
    if (chunk.type === 'block-start') {
      if (chunk.blockType === 'reasoning') {
        states.set(chunk.index, new ReasoningNormalizer({ ensureStart: options.ensureStart }))
      }
      yield chunk
      continue
    }
    if (chunk.type === 'reasoning-delta') {
      let state = states.get(chunk.index)
      if (!state) {
        state = new ReasoningNormalizer({ ensureStart: options.ensureStart })
        states.set(chunk.index, state)
      }
      const text = state.push(chunk.text)
      if (text) yield { ...chunk, text }
      continue
    }
    if (chunk.type === 'block-end' && chunk.block.type === 'reasoning') {
      const state = states.get(chunk.index)
        ?? new ReasoningNormalizer({ ensureStart: options.ensureStart })
      const tail = state.flush()
      if (tail) yield { type: 'reasoning-delta', index: chunk.index, text: tail }
      yield {
        ...chunk,
        block: { ...chunk.block, text: normalizeBlockText(chunk.block.text, options) },
      }
      if (state.sawFallback && agent !== undefined && request.purpose === undefined) {
        maybeNudge({ agent, ctx, options, injection })
      }
      states.delete(chunk.index)
      continue
    }
    if (chunk.type === 'finish') {
      yield* flushOpen()
      terminal = true
      yield chunk
      continue
    }
    yield chunk
  }
  if (!terminal) yield* flushOpen()
}

/**
 * Plugin entry.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Record<string, unknown>} [config]
 */
export function apply(ctx, config = {}) {
  const options = { ...DEFAULTS, ...(config ?? {}) }
  if (!ENSURE_START_MODES.has(options.ensureStart)) options.ensureStart = DEFAULTS.ensureStart
  if (!Number.isFinite(options.promptOrder)) options.promptOrder = DEFAULTS.promptOrder
  if (!Number.isFinite(options.injectionCooldownTurns) || options.injectionCooldownTurns < 0) {
    options.injectionCooldownTurns = DEFAULTS.injectionCooldownTurns
  }
  if (!Number.isFinite(options.maxInjectionsPerSession) || options.maxInjectionsPerSession < 0) {
    options.maxInjectionsPerSession = DEFAULTS.maxInjectionsPerSession
  }
  if (typeof options.correctiveText !== 'string' || options.correctiveText.length === 0) {
    options.correctiveText = DEFAULTS.correctiveText
  }
  const providerPattern = compileProviderPattern(options.providerPattern)
  const matches = (provider, model) =>
    providerPattern.test(String(provider ?? '')) || providerPattern.test(String(model ?? ''))

  if (options.prompt !== false) {
    ctx.systemPrompt.section({
      name: 'we-need-reasoning:style',
      order: options.promptOrder,
      text: (context) => {
        const selection = context.modelSelection
        if (!selection) return ''
        return matches(selection.provider, selection.model) ? WE_NEED_STYLE_PROMPT : ''
      },
    })
  }

  if (options.normalizeStream !== false) {
    const injection = { lastTurn: new Map(), count: new Map() }
    ctx.on('agent/disposed', ({ agent }) => {
      injection.lastTurn.delete(agent.id)
      injection.count.delete(agent.id)
    })
    ctx.on('llm/stream', (request, next) => {
      if (!matches(request.provider, request.model)) return next()
      const agent = request.sessionId === undefined
        ? undefined
        : ctx.agents.get(request.sessionId)
      return guardStream(next(), { request, agent, ctx, options, injection })
    })
  }
}
