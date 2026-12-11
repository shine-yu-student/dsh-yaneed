import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ReasoningNormalizer,
  containsFallbackOpener,
  normalizeReasoningText,
} from '../lib/normalize.js'

const samples = [
  'Let me check the file.',
  "Let's go.",
  'Okay, let me think about this.',
  'First, I need to read it.',
  'Hmm, we should try again.',
  "I'll inspect the imports.",
  'We need read file.',
  'We need to read file.',
  'We need read. Let me check the imports.',
  'We need read.\nLet me check the imports.',
  'To check the file, read it.',
  'Check the file.',
  'The user asks for a fix.',
  'The file says let me check.',
  'We need parse JSON. Then I will fix it.',
  'We need handle edge case: "Let me" inside a quote.',
]

const oneShot = (text, options) => normalizeReasoningText(text, options)

function chunked(text, splits, options) {
  const normalizer = new ReasoningNormalizer(options)
  let out = ''
  let previous = 0
  for (const split of splits) {
    out += normalizer.push(text.slice(previous, split))
    previous = split
  }
  out += normalizer.push(text.slice(previous))
  return out + normalizer.flush()
}

test('rewrites fallback openers to We need', () => {
  assert.equal(oneShot('Let me check the file.'), 'We need check the file.')
  assert.equal(oneShot("Let's go."), 'We need go.')
  assert.equal(oneShot('Okay, let me think about this.'), 'We need think about this.')
  assert.equal(oneShot('First, I need to read it.'), 'We need read it.')
  assert.equal(oneShot('Hmm, we should try again.'), 'We need try again.')
  assert.equal(oneShot("I'll inspect the imports."), 'We need inspect the imports.')
})

test('keeps We-need style and drops the infinitive to', () => {
  assert.equal(oneShot('We need read file.'), 'We need read file.')
  assert.equal(oneShot('We need to read file.'), 'We need read file.')
})

test('rewrites every sentence start, not the middle of a sentence', () => {
  assert.equal(
    oneShot('We need read. Let me check.'),
    'We need read. We need check.',
  )
  assert.equal(
    oneShot('We need read.\nLet me check.'),
    'We need read.\nWe need check.',
  )
  assert.equal(oneShot('The file says let me check.'), 'The file says let me check.')
})

test('respects word boundaries', () => {
  assert.equal(oneShot('Letter me know.'), 'Letter me know.')
})

test('rewrites a leading infinitive', () => {
  assert.equal(oneShot('To check the file, read it.'), 'We need check the file, read it.')
})

test('prefixes verb-first first sentences only in best-effort mode', () => {
  assert.equal(oneShot('Check the file.'), 'We need check the file.')
  assert.equal(oneShot('The user asks for a fix.'), 'The user asks for a fix.')
  assert.equal(oneShot('Check the file.', { ensureStart: 'fallback' }), 'Check the file.')
  assert.equal(oneShot('Let me check.', { ensureStart: 'off' }), 'We need check.')
})

test('detects fallback openers', () => {
  assert.equal(containsFallbackOpener('Let me check.'), true)
  assert.equal(containsFallbackOpener('We need read. Then I will fix.'), true)
  assert.equal(containsFallbackOpener('We need read. Check imports.'), false)
})

test('holds an undecidable prefix until the next chunk', () => {
  const normalizer = new ReasoningNormalizer()
  assert.equal(normalizer.push('Le'), '')
  // "me" has no boundary yet, so the match stays held.
  assert.equal(normalizer.push('t me'), '')
  assert.equal(normalizer.push(' check.'), 'We need check')
  assert.equal(normalizer.flush(), '.')
})

test('chunked input equals one-shot input at every split point', () => {
  for (const sample of samples) {
    const expected = oneShot(sample)
    for (let split = 0; split <= sample.length; split += 1) {
      assert.equal(
        chunked(sample, [split]),
        expected,
        `sample ${JSON.stringify(sample)} split at ${split}`,
      )
    }
  }
})

test('chunked input equals one-shot input for random multi-splits', () => {
  let seed = 0x2f6e2b1
  const random = () => {
    seed = (seed * 1103515245 + 12345) % 0x80000000
    return seed / 0x80000000
  }
  for (const sample of samples) {
    const expected = oneShot(sample)
    for (let round = 0; round < 40; round += 1) {
      const splits = []
      for (let index = 1; index < sample.length; index += 1) {
        if (random() < 0.3) splits.push(index)
      }
      assert.equal(
        chunked(sample, splits),
        expected,
        `sample ${JSON.stringify(sample)} splits ${splits.join(',')}`,
      )
    }
  }
})
