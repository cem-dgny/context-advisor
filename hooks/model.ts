// The cost model for /compact: pure functions, no engine calls.
//
// Costs are in token-equivalents: 1 = one uncached base input token.
// Multipliers follow Anthropic API pricing:
//   - cache read:  0.05 (Opus/Sonnet 5.5+), 0.025 (Fable/Mythos), 0.1 (Haiku & legacy 4.x)
//   - cache write: 1.25 (5-minute TTL) or 2.0 (1-hour TTL)
//   - output:      5 (includes extended thinking + stripped <analysis> scratchpad)
//   - Haiku 5.5:   5x tier multiplier on all tokens when prompt exceeds 100k tokens
//
// Optimal compaction threshold (Economic Order Quantity / renewal theory):
//   If context grows by Δ tokens per API request from post-compact size S up to C
//   (K = (C - S) / Δ requests per cycle), the cycle-average variable cost per request is:
//     c̄(C) = avgCacheRead(S -> C) + oneTime(C) * Δ / (C - S)
//   For constant S and fixed cost F0 = cr*S + output*billedOutput + (w - cr)*(S - B),
//   d c̄ / dK = 0 yields the closed-form global optimum:
//     C* = S + sqrt(2 * F0 * Δ / cr)
//   By the envelope theorem, at C = C* the marginal cost of one more request equals
//   the optimal cycle-average cost: below C* carrying on is strictly cheaper; at/above C*
//   it advises "Compact soon".
//
// Before the first measured /compact, billedOutput uses a cautious high-end prior (12k)
// because EOQ's loss curve is asymmetric: compacting too early loses much more than
// compacting slightly late, and waiting avoids unamortized compactions near task end.

export type Ttl = '5m' | '1h'

export const SETTINGS = {
  minContextTokens: 50_000, // below this, compacting never pays enough to mention
  defaultGrowthPerRequest: 3_000, // Bayesian prior Δ0 (tokens added per API request)
  growthPriorRequests: 4, // pseudo-request weight on Δ0 to smooth early-session noise
  minGrowthPerRequest: 500,
  maxGrowthPerRequest: 30_000,
  summaryBaseTokens: 2_000, // baseline kept /compact summary size
  summaryRatio: 0.02, // gentle growth with conversation length (C - B)
  summaryMaxTokens: 8_000, // realistic ceiling for structured /compact summaries
  defaultCompactOutput: 12_000, // cautious high-end prior for billed output (summary + <analysis> + thinking) before calibration
  rereadRatio: 0.08, // working-set re-reads scale with conversation size
  rereadMinTokens: 3_000,
  rereadMaxTokens: 15_000,
  defaultFloorTokens: 20_000, // fallback system prompt + tools + CLAUDE.md when floor is unknown
  defaultRequestsPerTurn: 4,
  defaultCacheRead: 0.1,
  cacheWrite5m: 1.25,
  cacheWrite1h: 2,
  output: 5,
  emaAlpha: 0.5, // weight of newest observation in cross-session calibration
}

export type Settings = typeof SETTINGS

export type ModelPricing = {
  cacheRead: number
  cacheWrite5m: number
  cacheWrite1h: number
  output: number
  /** Prompt token threshold above which all token prices scale by longContextMultiplier. */
  longContextThreshold?: number
  longContextMultiplier?: number
}

/** Resolve Anthropic cache-read and long-context pricing ratios from a model id. */
export function pricingFor(model: string | undefined, s: Settings = SETTINGS): ModelPricing {
  const base: ModelPricing = {
    cacheRead: s.defaultCacheRead,
    cacheWrite5m: s.cacheWrite5m,
    cacheWrite1h: s.cacheWrite1h,
    output: s.output,
  }
  if (!model) return base
  if (/(fable|mythos)/i.test(model)) {
    return { ...base, cacheRead: 0.025 }
  }
  if (/(opus|sonnet)[-. ](?:5[.-][5-9]|[6-9])/i.test(model)) {
    return { ...base, cacheRead: 0.05 }
  }
  if (/haiku[-. ](?:5[.-][5-9]|[6-9])/i.test(model)) {
    return { ...base, cacheRead: 0.1, longContextThreshold: 100_000, longContextMultiplier: 5 }
  }
  return base
}

export function tierMultiplier(promptTokens: number, p: ModelPricing): number {
  if (p.longContextThreshold !== undefined && p.longContextMultiplier !== undefined && promptTokens > p.longContextThreshold) {
    return p.longContextMultiplier
  }
  return 1
}

export function ema(prev: number, sample: number, alpha: number = SETTINGS.emaAlpha): number {
  if (!(prev > 0)) return sample
  return (1 - alpha) * prev + alpha * sample
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x))

/** Bayesian-smoothed average context growth Δ (tokens per API request) for the current cycle. */
export function growthPerRequest(
  context: number,
  cycleStartCtx: number | undefined,
  cycleRequests: number | undefined,
  s: Settings = SETTINGS,
): { delta: number; isMeasured: boolean } {
  const reqs = cycleRequests ?? 0
  const start = cycleStartCtx ?? 0
  if (start > 0 && reqs > 0 && context > start) {
    const raw = (s.growthPriorRequests * s.defaultGrowthPerRequest + (context - start)) / (s.growthPriorRequests + reqs)
    return { delta: clamp(raw, s.minGrowthPerRequest, s.maxGrowthPerRequest), isMeasured: true }
  }
  return { delta: s.defaultGrowthPerRequest, isMeasured: false }
}

export type Inputs = {
  /** Tokens the next request re-sends. */
  context: number
  /** Context of a fresh session's first request; 0 = unknown (e.g. resumed session). */
  floor: number
  /** Main-loop requests per turn; 0 = unknown (informational pace only). */
  requestsPerTurn: number
  ttl: Ttl
  /** Active model id, used for model-specific cache-read & long-context multipliers. */
  model?: string
  /** Context size at the start of the current compaction cycle; 0 = unknown. */
  cycleStartCtx?: number
  /** Main-loop API requests completed since cycleStartCtx; 0 = unknown. */
  cycleRequests?: number
  /** Learned post-floor tokens (after - floor) from prior /compact runs; 0 = uncalibrated. */
  learnedCompactDelta?: number
  /** Learned billed output tokens (summary + analysis + thinking) from prior /compact runs; 0 = uncalibrated. */
  learnedCompactOutput?: number
}

export type CompactOption = {
  /** Estimated (or bounded from measurement) size of the kept /compact summary. */
  summary: number
  /** Billed output tokens generated by /compact (kept summary + stripped <analysis> + thinking). */
  billedOutput: number
  /** Estimated file re-reads after /compact (0 when post-floor delta is calibrated). */
  reread: number
  /** Context size right after /compact. */
  size: number
  /** Whether post-floor size came from prior /compact measurements. */
  isSizeCalibrated: boolean
  /** Whether billed output came from prior /compact measurements. */
  isOutputCalibrated: boolean
  /** What /compact costs once, beyond carrying on. */
  oneTime: number
  /** What each later request costs after /compact. */
  perRequest: number
  /** API requests until /compact is cheaper than carrying on: 0 right away, Infinity never. */
  requests: number
}

export type Evaluation = {
  context: number
  floor: number
  requestsPerTurn: number
  isGuess: boolean
  /** Smoothed context growth Δ in tokens per API request. */
  growthPerReq: number
  isGrowthMeasured: boolean
  model: string | undefined
  pricing: ModelPricing
  write: number
  perRequest: number
  perTurn: number
  /** EOQ cost-minimizing context size C* to compact at. */
  compactAt: number
  compact: CompactOption
}

function computeCompact(
  C: number,
  B: number,
  w: number,
  p: ModelPricing,
  learnedDelta: number,
  learnedOutput: number,
  s: Settings,
): CompactOption {
  const cr = p.cacheRead
  const conv = Math.max(0, C - B)
  const isSizeCalibrated = learnedDelta > 0
  const isOutputCalibrated = learnedOutput > 0

  const summary = isSizeCalibrated
    ? clamp(learnedDelta, s.summaryBaseTokens, s.summaryMaxTokens)
    : clamp(s.summaryBaseTokens + s.summaryRatio * conv, s.summaryBaseTokens, s.summaryMaxTokens)
  const reread = isSizeCalibrated ? 0 : clamp(s.rereadRatio * conv, s.rereadMinTokens, s.rereadMaxTokens)
  const size = isSizeCalibrated ? B + learnedDelta : B + summary + reread
  const billedOutput = isOutputCalibrated ? learnedOutput : s.defaultCompactOutput

  const mC = tierMultiplier(C, p)
  const mS = tierMultiplier(size, p)

  // One-time cost of /compact (beyond carrying on):
  //   1. reading the current context once to summarize it (mC * cr * C)
  //   2. generating summary + <analysis> + thinking as output tokens (mC * output * billedOutput)
  //   3. cache-write surcharge only on new post-floor tokens (mS * (w - cr) * (size - B)),
  //      since the static prefix B (system prompt + tools + CLAUDE.md) stays cached.
  const oneTime = mC * (cr * C + p.output * billedOutput) + mS * (w - cr) * Math.max(0, size - B)

  const perRequest = mS * cr * size
  const saving = mC * cr * C - perRequest
  const requests = oneTime <= 0 ? 0 : saving <= 0 ? Infinity : oneTime / saving

  return {
    summary,
    billedOutput,
    reread,
    size,
    isSizeCalibrated,
    isOutputCalibrated,
    oneTime: Math.max(0, oneTime),
    perRequest,
    requests,
  }
}

/** Cycle-average variable cost per API request for compacting at candC, holding post-compact (S, billedOutput) fixed. */
function avgCycleCost(
  candC: number,
  B: number,
  S: number,
  billedOutput: number,
  w: number,
  p: ModelPricing,
  delta: number,
): number {
  const span = candC - S
  if (span <= 0) return Infinity

  const cr = p.cacheRead
  const mC = tierMultiplier(candC, p)
  const mS = tierMultiplier(S, p)
  const oneTime = mC * (cr * candC + p.output * billedOutput) + mS * (w - cr) * Math.max(0, S - B)

  const T = p.longContextThreshold
  const M = p.longContextMultiplier ?? 1

  let avgRead: number
  if (T === undefined || candC <= T) {
    avgRead = cr * Math.max(S, (S + candC - delta) / 2)
  } else if (S >= T) {
    avgRead = M * cr * Math.max(S, (S + candC - delta) / 2)
  } else {
    const lowSpan = T - S
    const highSpan = candC - T
    const lowAvg = cr * ((S + T) / 2)
    const highAvg = M * cr * ((T + candC) / 2)
    avgRead = (lowSpan * lowAvg + highSpan * highAvg) / span
  }

  return avgRead + (oneTime * delta) / span
}

/**
 * Exact Wilson EOQ optimum C* = S + sqrt(2 * F0 * delta / cr), holding the session's
 * post-compact (S, billedOutput) fixed so shrinking heuristics don't create a fake
 * incentive to compact early. Also checks any long-context pricing cliff (Haiku 5.5 100k).
 */
function findOptimalCompactAt(
  B: number,
  S: number,
  billedOutput: number,
  w: number,
  p: ModelPricing,
  delta: number,
  s: Settings,
): number {
  const minC = Math.max(s.minContextTokens, S + delta)
  const maxC = 1_000_000
  const cr = p.cacheRead
  const mS = tierMultiplier(S, p)

  const F0 = mS * (cr * S + p.output * billedOutput + (w - cr) * Math.max(0, S - B))
  const eoqSameTier = S + Math.sqrt((2 * F0 * delta) / (mS * cr))

  const candidates = [minC, clamp(eoqSameTier, minC, maxC)]
  if (p.longContextThreshold !== undefined && p.longContextThreshold >= minC && p.longContextThreshold <= maxC) {
    candidates.push(p.longContextThreshold)
  }

  let bestC = candidates[0]!
  let bestCost = Infinity
  for (const c of candidates) {
    const cost = avgCycleCost(c, B, S, billedOutput, w, p, delta)
    if (cost < bestCost) {
      bestCost = cost
      bestC = c
    }
  }

  return bestC
}

export function evaluate(i: Inputs, s: Settings = SETTINGS): Evaluation {
  const C = Math.max(0, i.context)
  const B = i.floor > 0 ? i.floor : s.defaultFloorTokens
  const isGuess = !(i.requestsPerTurn > 0)
  const r = isGuess ? s.defaultRequestsPerTurn : i.requestsPerTurn
  const p = pricingFor(i.model, s)
  const w = i.ttl === '1h' ? p.cacheWrite1h : p.cacheWrite5m
  const learnedDelta = i.learnedCompactDelta ?? 0
  const learnedOutput = i.learnedCompactOutput ?? 0
  const { delta, isMeasured: isGrowthMeasured } = growthPerRequest(C, i.cycleStartCtx, i.cycleRequests, s)
  const perRequest = tierMultiplier(C, p) * p.cacheRead * C
  const compact = computeCompact(C, B, w, p, learnedDelta, learnedOutput, s)
  const compactAt = findOptimalCompactAt(B, compact.size, compact.billedOutput, w, p, delta, s)

  return {
    context: C,
    floor: B,
    requestsPerTurn: r,
    isGuess,
    growthPerReq: delta,
    isGrowthMeasured,
    model: i.model,
    pricing: p,
    write: w,
    perRequest,
    perTurn: perRequest * r,
    compactAt,
    compact,
  }
}

export type Verdict = 'ok' | 'compact'

export type Advice = {
  verdict: Verdict
  /** API requests until /compact pays off. */
  requests: number
}

export function advise(ev: Evaluation, s: Settings = SETTINGS): Advice {
  const requests = ev.compact.requests
  if (ev.context < s.minContextTokens) return { verdict: 'ok', requests }
  const crossedCliff =
    tierMultiplier(ev.context, ev.pricing) > tierMultiplier(ev.compact.size, ev.pricing)
  const verdict: Verdict = ev.context >= ev.compactAt || crossedCliff ? 'compact' : 'ok'
  return { verdict, requests }
}

/** Token-equivalents of one API usage record, using the model's pricing ratios. */
export function tokEqOf(
  u: {
    input_tokens?: number
    output_tokens?: number
    cache_read_input_tokens?: number
    cache_creation_input_tokens?: number
    ephemeral_5m_input_tokens?: number
    ephemeral_1h_input_tokens?: number
    model?: string
  },
  s: Settings = SETTINGS,
): number {
  const n = (v: number | undefined) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
  const p = pricingFor(u.model, s)
  const inp = n(u.input_tokens)
  const cr = n(u.cache_read_input_tokens)
  const w5 = n(u.ephemeral_5m_input_tokens)
  const w1 = n(u.ephemeral_1h_input_tokens)
  const cc = n(u.cache_creation_input_tokens)
  const writes = w5 + w1 > 0 ? p.cacheWrite5m * w5 + p.cacheWrite1h * w1 : p.cacheWrite5m * cc
  const promptTotal = inp + cr + (w5 + w1 > 0 ? w5 + w1 : cc)
  const m = tierMultiplier(promptTotal, p)
  return m * (inp + p.cacheRead * cr + writes + p.output * n(u.output_tokens))
}

export function median(xs: readonly number[]): number {
  const recent = xs.slice(-5).sort((a, b) => a - b)
  if (recent.length === 0) return 0
  const mid = recent.length >> 1
  const hi = recent[mid] ?? 0
  return recent.length % 2 ? hi : ((recent[mid - 1] ?? hi) + hi) / 2
}

// ---- formatting ----

export function tokens(n: number): string {
  if (!Number.isFinite(n)) return '∞'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  if (n >= 10_000) return `${Math.round(n / 1000)}k`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}k`
  return `${Math.round(n)}`
}

export function shortRequests(requests: number): string {
  if (requests === 0) return 'now'
  if (!Number.isFinite(requests)) return 'never'
  if (requests < 1) return '<1 req'
  return `~${Math.round(requests)} reqs`
}
