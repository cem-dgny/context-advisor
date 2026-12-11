# AGENTS.md — context-advisor

Guidance and architectural decision log for agents working on this repo.

## Project overview

`context-advisor` is a display-only Claude Code plugin (`AbovePrompt` UI band) that computes EOQ token-cost advice for managing context.

### File layout
- `.claude-plugin/plugin.json` — Plugin manifest.
- `.claude-plugin/marketplace.json` — Marketplace manifest for 1-command GitHub install (`--marketplace cem-dgny/context-advisor`).
- `hooks/hooks.json` — Registers `./register.tsx`.
- `hooks/model.ts` — Pure math, Anthropic pricing table, EMA calibration helper, and string formatters. **Keep zero engine/API imports here** so the math stays easy to audit and unit-test.
- `hooks/register.tsx` — Claude Code lifecycle hooks (`turn.*`, `session.*`, `ui.render`) and the `AbovePrompt` JSX component.
- `types/index.d.ts` — `PluginState` schema for persisted `atom()` keys.
- `test/band.test.tsx` — Unit tests for pricing/math + mounted UI tests via `claude-code/testing`.

### Commands
- `claude plugin test .` — Run all tests (fast, ~2s).
- `claude plugin validate .` — Validate manifest, types, hooks, and directory readiness.
- `claude --plugin-dir .` — Test live in a single Claude Code session.

---

## Current scope (intentional)

**Only `/compact` is currently enabled.** Earlier prototypes also calculated `handover + /clear`, `/clear`, cold-cache warnings, and git commit/PR checkpoints. Those were intentionally removed so we can get `/compact`'s math and UX scientifically right first, then re-introduce other options one by one with the same rigor.

Do not re-add `handover`, `/clear`, or checkpoints unless asked.

---

## Key math & design decisions (and why)

### 1. Model-specific `cacheRead` and Haiku's `100k` cliff (`pricingFor`)
Hardcoding `cacheRead = 0.1` is wrong by 2×–4× on current models (`0.05×` on Opus/Sonnet 5.5+, `0.025×` on Fable/Mythos), which shifts break-even requests by ~2×–3.5× because `saving = cr * (C - S)` is in the denominator while `output * billedOutput` in the numerator does not shrink. Haiku 5.5+ also applies a `5×` multiplier to all token costs once a prompt exceeds `100k` tokens. We capture `model` from `turn.step` / `turn.complete` and apply exact ratios in both `evaluate()` and `tokEqOf()`.

### 2. Static prefix `B` stays cached across `/compact`
Prompt caching matches from token 0 forward. The floor `B` (system prompt + tool schemas + `CLAUDE.md`) sits before conversation history and has its own cache breakpoint, so `/compact` does **not** invalidate `B`. Therefore the cache-write surcharge is `(w - cr) * (size - B)`, **not** `(w - cr) * size`. (Charging `(w - cr) * size` previously added 38k–100k token-eq of phantom cost.)

### 3. Steady-state growth ($\Delta$) cancels out identically
Over $N$ future requests adding $\Delta$ tokens each, both carrying on and compacting incur $\frac{N(N-1)}{2} c_r \Delta + N(w\Delta + o y)$. Subtracting them cancels $\Delta$ completely, so modeling the break-even at current $C$ is exact under equal growth rates—no separate growth-rate term is needed.

### 4. Kept `summary` vs cautious `billedOutput` (`defaultCompactOutput = 12_000`)
`/compact` writes an internal `<analysis>` scratchpad (plus optional extended thinking) that is billed at `5×` output and then stripped before inserting `<summary>` into context. We separate `summary` (kept in `size`, cached) from `billedOutput` (billed at `5×`). Before the first measured `/compact`, `billedOutput` uses a cautious high-end prior (`12k`) because EOQ's additive cost penalty is asymmetric—compacting too early loses much more than compacting slightly late, and waiting avoids unamortized compactions near the end of a task. Once `compactOutput` is learned via EMA, the measured value replaces the prior.

### 5. Realistic pre-calibration defaults (`summary` & `reread`)
Earlier code used `0.08 * (C - B)` up to `25k` for `summary` (wildly high—16k+ output tokens at 220k context) and a flat `15k` for `reread`. Structured `/compact` summaries grow sub-linearly (`2k–8k`), and working-set re-reads scale with conversation size (`clamp(0.08 * (C - B), 3k, 15k)`).

### 6. Measuring `floor` only when `messageCount <= 3`
Previously, `model.ts` discarded any measured `floor > 40k` to guard against resumed sessions—which broke heavy MCP/`CLAUDE.md` setups. Instead, `register.tsx` only captures `floor` on `turn.step` when `e.messageCount <= 3` (a genuinely fresh session), and `model.ts` trusts any positive `floor`.

### 7. Cross-session EMA calibration (`compactDelta` & `compactOutput`)
- We store **`compactDelta = after - floor`** (not raw `after`) so learned measurements stay valid when switching to another repo with a different `floor`.
- When `usage.cost.usd` and `spent` are available across `session.compact`, we back-solve actual billed output tokens (sanity-clamped to `500–60k`) and add the compaction's `deltaTokEq` into `spent` so `cost.usd / spent` stays aligned. *(Known caveat: `usage.cost.usd` can include auto-mode classifier calls that `spent` doesn't count, which may slightly inflate `rate` and bias learned `compactOutput` slightly low—another reason dollar estimates are omitted from the UI.)*
- Both `compactDelta` and `compactOutput` use an EMA (`α = 0.5`) and are **intentionally not cleared** in `reset()` on `/clear` or `session.load`.

### 8. Optimal compaction threshold via Economic Order Quantity (EOQ) & Envelope Theorem
- Earlier versions used arbitrary break-even horizons (`breakEvenTurns = 3`, then `breakEvenRequests = 12`). Inverting `requests(C) = 3 * r` was mathematically ill-conditioned (a ±1 shift in median `requestsPerTurn` swung `compactAt` by 150k+ tokens), and even a fixed `12` requests was still an arbitrary guess for remaining session length.
- Instead, we minimize exact **cycle-average variable cost per API request** $\bar{c}(C) = \text{avgCacheRead}(S \to C) + \frac{\text{oneTime}(C) \cdot \Delta}{C - S}$ over a compaction cycle growing by $\Delta$ tokens/request from post-compact size $S$ to $C$. For constant $S$ and fixed cost $F_0 = c_r S + o \cdot O_{\text{cmp}} + (w - c_r)(S - B)$, $\frac{d\bar{c}}{dK} = 0$ yields the Wilson EOQ optimum $C^* = S + \sqrt{2 F_0 \Delta / c_r}$. By the envelope theorem, marginal next-request cost equals optimal cycle-average cost right at $C^*$.
- `findOptimalCompactAt` holds the session's current post-compact `(S, billedOutput)` fixed (so shrinking default heuristics don't create a fake incentive to compact early) and evaluates the exact O(1) closed-form Wilson EOQ minimum alongside any long-context pricing cliff (Haiku 5.5's `100k` boundary).
- Growth rate $\Delta$ is measured cumulatively across the current compaction cycle (`cycleStartCtx`, `cycleRequests`) with Bayesian shrinkage toward `3k` tokens/request (`growthPriorRequests = 4`), damped further by $\sqrt{\Delta}$, keeping `compactAt` smooth and completely invariant to `requestsPerTurn`.
- Two states only, verdict-only headline: **`● Keep going`** (`C < C*`) and **`▲ Compact soon`** (`C >= C*` or crossed Haiku's `100k` 5× cliff), accompanied only by the measured context size (e.g., `65k context`) and the `Details` toggle. Dropping estimated costs, savings, dollars, and moving `compact at ~Xk` targets from the headline eliminates early-turn goalpost drift and removes the last arbitrary heuristic constant (`1.5×` overshoot). The `Details` panel retains the full breakdown table (including exact break-even `~N reqs`), EOQ optimum, growth rate, and active model pricing for inspection.

---

## Publishing checklist (from `claude plugin validate`)

Before submitting to the plugin directory, still needed:
- `LICENSE` file (or `license` SPDX field in `.claude-plugin/plugin.json`)
- Icon at `.claude-plugin/icon.png` (square PNG/JPEG, 512–2048px, <2MB)
