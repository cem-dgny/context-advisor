declare module 'claude-code' {
  interface PluginState {
    'context-advisor': {
      /** Main-loop API requests in each of the last completed turns (informational pace). */
      turns: number[]
      /** Main-loop turns started since the session (or the last /clear) began. */
      turnNo: number
      /** Compactions since the session began. */
      compactions: number
      /** Context of the session's first request: what a fresh session costs. 0 = unknown. */
      floor: number
      /** Context token count at the start of the current compaction cycle (first step or right after /compact). */
      cycleStartCtx: number
      /** Main-loop API requests completed since cycleStartCtx was recorded. */
      cycleRequests: number
      /** Active model id (from turn.step / turn.complete), used for cache-read multipliers. */
      model: string
      /** Learned EMA of post-floor tokens (after - floor) right after /compact. Persists across /clear. */
      compactDelta: number
      /** Learned EMA of billed output tokens (summary + analysis + thinking) during /compact. Persists across /clear. */
      compactOutput: number
      /** Token-equivalents spent so far, used to convert session.compact USD deltas into billed output tokens. */
      spent: number
      /** Whether the band shows its breakdown table. */
      showDetails: boolean
    }
  }
}
