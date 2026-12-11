# We-need reasoning guard

A Host-only DSH bundle that keeps DeepSeek-family models in the
"We need ..." chain-of-thought style and pushes them back when they fall back
to "Let me" / "Let's" reasoning.

## What it does

1. **Style contract** — for matching provider/model ids it adds a system-prompt
   section that requires reasoning to begin with `We need`, each later sentence
   to begin with a verb, prepositions (especially `to`) to be omitted, and the
   Let-me/Let's openers to be replaced by `We need` plus a verb.
2. **Stream normalization** — wraps `llm/stream` for matching routes and
   rewrites reasoning text on the fly: fallback openers become `We need`,
   an infinitive `to` directly after it is dropped, and the first sentence can
   be anchored on `We need`. The authoritative `block-end` reasoning text is
   rewritten with the same pure normalizer, so the durable assistant message
   and the live stream agree.
3. **Corrective nudge** — when a fallback was detected and an agent owns the
   request, it injects one durable user-role context message
   (`[reasoning-style] ...`) for the next step. At most once per turn with a
   configurable cooldown and a per-session cap.

Only reasoning blocks are touched; text, tool calls, usage, and finish chunks
pass through unchanged.

## Configuration

The row is inserted with `config: {}`. Every key is optional:

| Key | Default | Meaning |
|---|---|---|
| `providerPattern` | `deepseek` | Case-insensitive regex tested against provider id and model id. |
| `prompt` | `true` | Add the system-prompt style contract. |
| `promptOrder` | `9900` | Section order. |
| `normalizeStream` | `true` | Rewrite reasoning chunks. |
| `ensureStart` | `best-effort` | `off`, `fallback` (only rewritten fallbacks), or `best-effort` (also prefix verb-first first sentences). |
| `correctiveInjection` | `true` | Inject the corrective nudge. |
| `injectionCooldownTurns` | `1` | Minimum turns between nudges for one session. |
| `maxInjectionsPerSession` | `6` | Hard cap of nudges per session. |
| `correctiveText` | built-in | Text of the nudge. |

Example override in the profile patch layer:

```yaml
- id: we-need-reasoning
  config:
    providerPattern: 'deepseek|subq'
    ensureStart: fallback
```

## Limits

- The rewrite changes the reasoning the harness records and displays; it does
  not change model weights. Real stabilization comes from the prompt contract
  plus the corrective nudge on later steps.
- Only reasoning is rewritten. A model that emits its whole thought as plain
  text is not touched.
- Matching is by provider/model id; a route whose id contains neither
  `deepseek` is left alone unless `providerPattern` is widened.
- The prefix anchor is deliberately conservative: it never rewrites a
  non-fallback first sentence that does not start with a known imperative verb.
- No DeepSeek API calls were made while building or testing this bundle; the
  normalizer is covered by offline unit tests (`test/normalize.test.mjs`).
