# context-advisor

A lightweight, display-only Claude Code plugin that renders a status band above the prompt showing when to keep going or `/compact`, based on Anthropic prompt-caching economics and your session's measured context growth.

It never blocks requests or executes commands—it only observes session usage and advises.

## Install

Inside Claude Code:

```text
/plugin install context-advisor --marketplace cem-dgny/context-advisor
```

Or from your terminal:

```bash
claude plugin install context-advisor --marketplace cem-dgny/context-advisor
```

Update later with:

```bash
claude plugin update context-advisor
```

## What it shows

The band shows a calm, two-state verdict with your measured context size—no jittery estimates or moving targets in the headline:

- **● Keep going** *(green)* — Below the EOQ cost-minimizing threshold $C^*$ (`● Keep going  65k context`).
- **▲ Compact soon** *(yellow)* — At or past $C^*$ (or past Haiku 5.5's `100k` 5× price cliff) (`▲ Compact soon  145k context`).
- **Details** button — Expands the underlying breakdown table (`carry on` vs `/compact` and break-even requests), post-compact size (estimated or learned), EOQ optimum + measured growth rate, and the active model's cache multipliers.

## How the math works

Costs are measured in **token-equivalents** (`1` = one uncached base input token):

| Model family | Cache read | 5m write | 1h write | Output | Notes |
|---|---|---|---|---|---|
| Opus / Sonnet 5.5+ | `0.05×` | `1.25×` | `2.0×` | `5×` | |
| Fable / Mythos | `0.025×` | `1.25×` | `2.0×` | `5×` | |
| Haiku 5.5+ | `0.1×` | `1.25×` | `2.0×` | `5×` | `5×` tier multiplier above `100k` tokens |
| Legacy 4.x / default | `0.1×` | `1.25×` | `2.0×` | `5×` | |

Under equal per-request context growth, future growth cancels out identically between carrying on and compacting, leaving:

- **One-time `/compact` cost:** reading the current context once (`cr × C`) + generating the summary, stripped `<analysis>` scratchpad, and thinking tokens (`output × billedOutput`) + cache-write surcharge on *only* the new post-floor tokens (`(w - cr) × (size - B)`, since the static floor `B` stays cached).
- **Optimal compaction point (EOQ):** Minimizes average token-equivalents per API request over a cycle growing by $\Delta$ tokens/request from post-compact size $S$ to $C$ (closed form $C^* = S + \sqrt{2 F_0 \Delta / c_r}$, with exact minimization for Haiku's `100k` cliff). $\Delta$ is measured cumulatively across the cycle with Bayesian smoothing.
- **Cautious uncalibrated prior & self-calibration:** Before your first measured `/compact`, billed output uses a conservative high-end prior (`12k` tokens) because EOQ penalizes compacting too early much more than slightly late. After real `/compact` runs, the plugin learns your actual post-floor size (`after - floor`) and billed output tokens using an exponential moving average (`α = 0.5`) that persists across `/clear`.

## Scope & caveats

- **Purely about token cost:** The verdict does not model answer quality degradation in long contexts ("context rot"), context window limits, or subscription rate limits.
- **Assumes the session continues:** EOQ minimizes long-run average cost per API request. If you are on the last 1–2 prompts of a task, check `pays off` in **Details**—compacting right before finishing won't earn back its one-time cost.

## Local development & testing

Run automated tests:

```bash
claude plugin test .
```

Validate the manifest and hooks:

```bash
claude plugin validate .
```

Try it live for a single session without installing:

```bash
claude --plugin-dir /path/to/tokenmax
```

To auto-load on every session during development, link or copy this directory into `~/.claude/skills/context-advisor`.
