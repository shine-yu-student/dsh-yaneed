/**
 * Model-facing text for the We-need reasoning style.
 */

/** System-prompt contract injected for matching DeepSeek routes. */
export const WE_NEED_STYLE_PROMPT = `Reasoning style (We-need chain of thought), follow exactly:
- Begin reasoning with "We need".
- Begin each later sentence with a verb.
- Omit prepositions, especially "to".
- Never write "Let me", "Let's", "Let us", "I need to", "I will", "I'll", "We should", "We can", or "We will". Replace any such opener with "We need" plus a verb.
- Keep reasoning telegraphic: "We need read file. Check imports. Fix bug."
Wrong: "Let me check the file." Right: "We need check file."
Wrong: "I need to fix this." Right: "We need fix this."`

/** Durable corrective context injected after a detected fallback. */
export const WE_NEED_CORRECTIVE_NUDGE = `[reasoning-style] Previous reasoning fell back to "Let me/Let's" style. Continue in We-need style: begin reasoning with "We need", begin each sentence with a verb, omit prepositions (especially "to"), and never use "Let me", "Let's", "I need to", "I will", or "We should". Example: "We need read file. Check imports. Fix bug."`
