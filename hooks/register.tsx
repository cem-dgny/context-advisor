// context-advisor: a band above the prompt that shows a simple verdict
// ("Keep going" vs "Compact soon") from EOQ prompt-caching economics.
// Display only: it never blocks or runs anything.
import { atom, read, update } from 'claude-code'
import type { Hook, Register } from 'claude-code'

import {
  SETTINGS,
  advise,
  ema,
  evaluate,
  median,
  pricingFor,
  shortRequests,
  tierMultiplier,
  tokEqOf,
  tokens,
} from './model'
import type { Advice, Evaluation } from './model'

const turns = atom({ plugin: 'context-advisor', key: 'turns' } as const, [] as number[])
const turnNo = atom({ plugin: 'context-advisor', key: 'turnNo' } as const, 0)
const compactions = atom({ plugin: 'context-advisor', key: 'compactions' } as const, 0)
const floor = atom({ plugin: 'context-advisor', key: 'floor' } as const, 0)
const cycleStartCtx = atom({ plugin: 'context-advisor', key: 'cycleStartCtx' } as const, 0)
const cycleRequests = atom({ plugin: 'context-advisor', key: 'cycleRequests' } as const, 0)
const model = atom({ plugin: 'context-advisor', key: 'model' } as const, '')
// Cross-session calibration: intentionally preserved across /clear and session.load.
const compactDelta = atom({ plugin: 'context-advisor', key: 'compactDelta' } as const, 0)
const compactOutput = atom({ plugin: 'context-advisor', key: 'compactOutput' } as const, 0)
const spent = atom({ plugin: 'context-advisor', key: 'spent' } as const, 0)
const showDetails = atom({ plugin: 'context-advisor', key: 'showDetails' } as const, false)

type Api = Parameters<Hook<'session.end'>>[0]

type Headline = { icon: string; label: string; color: string; detail: string }

async function reset($: Api) {
  await update($, turns, () => [])
  await update($, turnNo, () => 0)
  await update($, compactions, () => 0)
  await update($, floor, () => 0)
  await update($, cycleStartCtx, () => 0)
  await update($, cycleRequests, () => 0)
  await update($, model, () => '')
  await update($, spent, () => 0)
}

function headline(ev: Evaluation, advice: Advice): Headline {
  const ctx = `${tokens(ev.context)} context`
  if (advice.verdict === 'compact') {
    return { icon: '▲', label: 'Compact soon', color: 'yellow', detail: ctx }
  }
  return { icon: '●', label: 'Keep going', color: 'green', detail: ctx }
}

function table(ev: Evaluation): string[] {
  const row = (name: string, oneTime: string, perRequest: string, pays: string) =>
    `${name.padEnd(14)}${oneTime.padStart(9)}${perRequest.padStart(13)}   ${pays}`
  const c = ev.compact
  return [
    row('', 'one-time', 'per request', 'pays off'),
    row('carry on', '–', tokens(ev.perRequest), '–'),
    row('/compact', tokens(c.oneTime), tokens(c.perRequest), shortRequests(c.requests)),
  ]
}

export const register: Register = on => {
  let steps = 0

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      steps = 0
      await update($, turnNo, n => n + 1)
    }
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    if (e.agentId === undefined) {
      steps += 1
      if (e.model && (await read($, model)) !== e.model) {
        await update($, model, () => e.model)
      }
    }
    const result = yield* next(e)
    if (e.agentId === undefined) {
      const current = (await $.session.usage()).context.tokens
      // Only record floor on a genuinely fresh session (messageCount <= 3) so resumed sessions don't pollute it.
      if (e.messageCount <= 3 && (await read($, floor)) === 0 && current) {
        await update($, floor, () => current)
      }
      // Track cumulative growth Δ = (C - cycleStartCtx) / cycleRequests across the current compaction cycle.
      if ((await read($, cycleStartCtx)) === 0) {
        if (current) {
          await update($, cycleStartCtx, () => current)
          await update($, cycleRequests, () => 0)
        }
      } else {
        await update($, cycleRequests, n => n + 1)
      }
    }
    return result
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.usage) {
      if (e.agentId === undefined && e.usage.model && (await read($, model)) !== e.usage.model) {
        await update($, model, () => e.usage!.model!)
      }
      const eq = tokEqOf(e.usage)
      await update($, spent, n => n + eq)
    }
    if (e.agentId === undefined && steps > 0) {
      const n = steps
      await update($, turns, xs => [...xs, n].slice(-8))
    }
    return result
  })

  on('session.compact', async ($, e, next) => {
    const isMain = e.agentId === undefined && e.trigger !== 'precompute'
    const beforeUsage = isMain ? await $.session.usage() : undefined
    const beforeSpent = isMain ? await read($, spent) : 0

    const result = await next(e)
    if (isMain && result.skip === undefined) {
      await update($, compactions, n => n + 1)
      const afterUsage = await $.session.usage()
      const fl = await read($, floor)
      const B = fl > 0 ? fl : SETTINGS.defaultFloorTokens
      const beforeCtx = beforeUsage?.context.tokens
      const afterCtx = afterUsage.context.tokens

      // Start a new growth-measurement cycle from the post-compact baseline.
      await update($, cycleStartCtx, () => afterCtx ?? 0)
      await update($, cycleRequests, () => 0)

      // Calibrate post-floor compact size (after - floor) using an EMA across compactions.
      if (afterCtx !== undefined && afterCtx > B && (beforeCtx === undefined || afterCtx < beforeCtx)) {
        const sampleDelta = afterCtx - B
        await update($, compactDelta, prev => ema(prev, sampleDelta))
      }

      // Calibrate billed output tokens (summary + <analysis> + thinking) from USD delta when available.
      // Note: usage.cost.usd may include auto-mode classifier calls not counted in `spent`, which can
      // slightly inflate `rate` and bias learned `compactOutput` slightly low.
      const beforeUsd = beforeUsage?.cost?.usd
      const afterUsd = afterUsage.cost?.usd
      if (
        beforeCtx !== undefined &&
        beforeUsd !== undefined &&
        afterUsd !== undefined &&
        beforeUsd > 0 &&
        afterUsd > beforeUsd &&
        beforeSpent > 0
      ) {
        const rate = beforeUsd / beforeSpent
        const deltaTokEq = (afterUsd - beforeUsd) / rate
        await update($, spent, n => n + deltaTokEq)

        const mId = await read($, model)
        const p = pricingFor(mId || undefined)
        const mC = tierMultiplier(beforeCtx, p)
        const sampleOutput = (deltaTokEq / mC - p.cacheRead * beforeCtx) / p.output
        if (Number.isFinite(sampleOutput) && sampleOutput >= 500 && sampleOutput <= 60_000) {
          await update($, compactOutput, prev => ema(prev, sampleOutput))
        }
      }
    }
    return result
  }).catch(($, e, next) => next(e))

  on('session.load', async ($, e, next) => {
    const result = await next(e)
    if (result.skip === undefined) await reset($)
    return result
  }).catch(($, e, next) => next(e))

  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear') await reset($)
    return next(e)
  })

  on('session.measure', ($, e, next) => {
    $.ui.invalidate('ui.render')
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const usage = await $.session.usage()
    const context = usage.context.tokens
    if (context === undefined) return next(e)

    const xs = await read($, turns)
    const comps = await read($, compactions)
    const fl = await read($, floor)
    const cStart = await read($, cycleStartCtx)
    const cReqs = await read($, cycleRequests)
    const mId = await read($, model)
    const cDelta = await read($, compactDelta)
    const cOutput = await read($, compactOutput)
    const isOpen = await read($, showDetails)

    const ttl = usage.promptCache?.ttl ?? '5m'
    const ev = evaluate({
      context,
      floor: fl,
      requestsPerTurn: median(xs),
      ttl,
      model: mId || undefined,
      cycleStartCtx: cStart,
      cycleRequests: cReqs,
      learnedCompactDelta: cDelta,
      learnedCompactOutput: cOutput,
    })
    const advice = advise(ev)
    const head = headline(ev, advice)

    const { Box, Text, Button } = $.ui.resolve(e)
    const growthLabel = `growth ~${tokens(ev.growthPerReq)}/req${ev.isGrowthMeasured ? '' : ' (prior)'}`
    const pace = `EOQ optimum ~${tokens(ev.compactAt)} (${growthLabel}) · ~${Math.round(ev.requestsPerTurn)} reqs/turn${ev.isGuess ? ' (guess)' : ''} = ${tokens(ev.perTurn)} token-eq/turn`
    const outLabel = `billed output ~${tokens(ev.compact.billedOutput)} (${ev.compact.isOutputCalibrated ? 'learned' : 'cautious prior'})`
    const breakdown = ev.compact.isSizeCalibrated
      ? `/compact calibrated: floor ${tokens(ev.floor)} + ${tokens(ev.compact.size - ev.floor)} post-floor = ${tokens(ev.compact.size)} after · ${outLabel}`
      : `/compact estimate: floor ${tokens(ev.floor)} + summary ${tokens(ev.compact.summary)} + re-reads ${tokens(ev.compact.reread)} = ${tokens(ev.compact.size)} after · ${outLabel}`
    const cliffNote = ev.pricing.longContextThreshold
      ? ` · ${ev.pricing.longContextMultiplier}× >${tokens(ev.pricing.longContextThreshold)}`
      : ''

    return (
      <Box flexDirection="column" paddingX={1}>
        <Box flexDirection="row">
          <Text color={head.color} bold>
            {`${head.icon} ${head.label}  `}
          </Text>
          <Text dimColor>{`${head.detail}  `}</Text>
          <Button
            key="details"
            label={isOpen ? 'Hide' : 'Details'}
            onPress={() => update($, showDetails, v => !v)}
          />
        </Box>
        {isOpen ? (
          <Box flexDirection="column">
            {table(ev).map((line, i) => (
              <Text key={`row-${i}`} dimColor={i === 0}>
                {line}
              </Text>
            ))}
            <Text dimColor>{breakdown}</Text>
            <Text dimColor>{pace}</Text>
            <Text dimColor>
              {`Token-eq${ev.model ? ` (${ev.model})` : ''}: cache read ${ev.pricing.cacheRead} · cache write ${ev.write} (${ttl} cache) · output ${ev.pricing.output}${cliffNote}${comps ? ` · ${comps} compaction${comps > 1 ? 's' : ''} so far` : ''}`}
            </Text>
          </Box>
        ) : null}
      </Box>
    )
  })
}
