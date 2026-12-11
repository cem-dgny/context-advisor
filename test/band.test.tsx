import { expect, test } from 'claude-code/testing'

import { SETTINGS, advise, evaluate, pricingFor } from '../hooks/model'

const NOW = 10_000_000

const BAND = {
  plugin: 'context-advisor',
  component: 'AbovePrompt',
  surface: 'terminal',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 12,
    bodyColumns: 140,
    scroll: { offset: 0, bodyRows: 12 },
    view: {},
  },
} as const

type Seed = Record<string, unknown>

// Stands in for the engine: the session's usage and what the mod stored earlier.
function engine(
  on: Parameters<Parameters<typeof test>[1]>[1],
  context: number | undefined,
  seed: Seed,
  ttl: '5m' | '1h' = '1h',
) {
  on('session.usage', () => ({
    value: {
      startedAt: 0,
      context: { tokens: context, window: 1_000_000 },
      rateLimits: [],
      cost: { usd: 3 },
      promptCache: { isWarm: true, ttl, expiresAt: NOW + 50 * 60_000 },
    },
  }))
  on('state.get', ($, e, next) =>
    e.key in seed ? { value: { value: seed[e.key], version: 1 } } : next(e),
  )
}

test('EOQ optimum matches closed-form C* = S + sqrt(2 * F0 * delta / cr), cautious prior, and model scaling', () => {
  expect(pricingFor('claude-opus-5-5').cacheRead).toBe(0.05)
  expect(pricingFor('claude-sonnet-5-5').cacheRead).toBe(0.05)
  expect(pricingFor('claude-fable-5-2').cacheRead).toBe(0.025)
  expect(pricingFor('claude-opus-4-6').cacheRead).toBe(0.1)

  const haiku = pricingFor('claude-haiku-5-5')
  expect(haiku.cacheRead).toBe(0.1)
  expect(haiku.longContextThreshold).toBe(100_000)
  expect(haiku.longContextMultiplier).toBe(5)

  // Before calibration, billedOutput uses the cautious high-end prior (12k) so C* errs slightly late rather than early.
  const uncalibrated = evaluate({ context: 100_000, floor: 20_000, requestsPerTurn: 4, ttl: '1h', model: 'claude-opus-5-5' })
  expect(uncalibrated.compact.billedOutput).toBe(SETTINGS.defaultCompactOutput)
  expect(uncalibrated.compact.isOutputCalibrated).toBe(false)

  // With calibrated (constant) S and billedOutput, compactAt matches Wilson EOQ C* = S + sqrt(2*F0*delta/cr).
  const B = 20_000
  const learnedDelta = 15_000
  const S = B + learnedDelta
  const learnedOutput = 7_000
  const delta = 3_000
  const ev = evaluate({
    context: 80_000,
    floor: B,
    requestsPerTurn: 4,
    ttl: '1h',
    model: 'claude-opus-5-5',
    learnedCompactDelta: learnedDelta,
    learnedCompactOutput: learnedOutput,
  })
  const F0 = 0.05 * S + 5 * learnedOutput + (2 - 0.05) * learnedDelta
  const closedForm = S + Math.sqrt((2 * F0 * delta) / 0.05)
  expect(Math.abs(ev.compactAt - closedForm)).toBeLessThan(1)
  expect(ev.compactAt).toBeLessThan(uncalibrated.compactAt)

  // Cheaper cache reads on Opus 5.5 / Fable shift optimal C* higher (scales with 1 / sqrt(cr)).
  const legacy = evaluate({ context: 150_000, floor: 20_000, requestsPerTurn: 8, ttl: '5m', model: 'claude-opus-4-6' })
  const opus55 = evaluate({ context: 150_000, floor: 20_000, requestsPerTurn: 8, ttl: '5m', model: 'claude-opus-5-5' })
  const fable = evaluate({ context: 150_000, floor: 20_000, requestsPerTurn: 8, ttl: '5m', model: 'claude-fable-5-2' })
  expect(opus55.compactAt).toBeGreaterThan(legacy.compactAt)
  expect(fable.compactAt).toBeGreaterThan(opus55.compactAt)

  // compactAt is invariant to noisy requestsPerTurn fluctuations.
  const slow = evaluate({ context: 100_000, floor: 20_000, requestsPerTurn: 2, ttl: '1h', model: 'claude-opus-5-5' })
  const busy = evaluate({ context: 100_000, floor: 20_000, requestsPerTurn: 12, ttl: '1h', model: 'claude-opus-5-5' })
  expect(slow.compactAt).toBe(busy.compactAt)

  // Haiku 5.5 clamps compactAt at or below the 100k 5x price cliff, and crossing 100k triggers 'compact'.
  const haikuAbove = evaluate({ context: 105_000, floor: 20_000, requestsPerTurn: 4, ttl: '1h', model: 'claude-haiku-5-5' })
  expect(haikuAbove.compactAt).toBeLessThanOrEqual(100_000)
  expect(advise(haikuAbove).verdict).toBe('compact')
})

test('below C* shows a minimal Keep going verdict without shifting estimates', async ($, on) => {
  engine(on, 65_000, { turns: [6, 6, 6], turnNo: 3, model: 'claude-opus-5-5' })
  const ui = await $.ui.mount(BAND)

  expect((await ui.find({ type: 'Text', text: /Keep going/ }))?.text).toContain('Keep going')
  expect((await ui.find({ type: 'Text', text: /65k context/ }))?.text).toBe('65k context  ')
  expect(await ui.find({ type: 'Text', text: /compact at/ })).toBeUndefined()
  await ui.unmount()
})

test('at or above C* shows a clean Compact soon verdict', async ($, on) => {
  engine(on, 160_000, { turns: [10, 9, 12], turnNo: 5, floor: 18_000, model: 'claude-opus-5-5' })
  const ui = await $.ui.mount(BAND)

  expect((await ui.find({ type: 'Text', text: /Compact soon/ }))?.text).toContain('Compact soon')
  expect((await ui.find({ type: 'Text', text: /160k context/ }))?.text).toBe('160k context  ')
  expect(await ui.find({ type: 'Text', text: /costs ~/ })).toBeUndefined()
  await ui.unmount()
})

test('Details opens the /compact breakdown table and EOQ optimum', async ($, on) => {
  engine(on, 150_000, { turns: [9, 9, 9], turnNo: 3, floor: 18_000, model: 'claude-opus-5-5' })
  const ui = await $.ui.mount(BAND)

  expect(await ui.find({ type: 'Text', text: /one-time/ })).toBeUndefined()
  await ui.press({ key: 'details' })
  expect((await ui.find({ type: 'Text', text: /one-time/ }))?.text).toContain('per request')
  expect((await ui.find({ type: 'Text', text: /^\/compact/ }))?.text).toMatch(/req/)
  expect((await ui.find({ type: 'Text', text: /\/compact estimate:/ }))?.text).toContain('cautious prior')
  expect((await ui.find({ type: 'Text', text: /EOQ optimum/ }))?.text).not.toContain('$')
  expect((await ui.find({ type: 'Text', text: /cache read 0\.05/ }))?.text).toContain('claude-opus-5-5')
  await ui.unmount()
})

test('calibrated post-floor size and output are used instead of defaults', async ($, on) => {
  engine(on, 160_000, {
    turns: [8, 8, 8],
    turnNo: 4,
    floor: 52_000,
    compactDelta: 8_000,
    compactOutput: 6_500,
    compactions: 1,
  })
  const ui = await $.ui.mount(BAND)

  await ui.press({ key: 'details' })
  const line = (await ui.find({ type: 'Text', text: /\/compact calibrated:/ }))?.text
  expect(line).toContain('60k after')
  expect(line).toContain('floor 52k')
  expect(line).toContain('billed output ~6.5k (learned)')
  await ui.unmount()
})

test('requests per turn and model are captured from turn events', async ($, on) => {
  engine(on, 150_000, {})
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.step', async function* (_, e) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null }
  })
  on('turn.complete', (_, e) => ({ text: e.answer }))

  for (const turnId of ['t1', 't2']) {
    await $.turn.start({ text: 'go', turnId })
    for (let index = 0; index < 7; index++) {
      const stream = $.turn.step({ turnId, index, model: 'claude-opus-5-5', messageCount: 3 + index })
      for await (const _ of stream) {
        // drain
      }
    }
    await $.turn.complete({
      turnId,
      answer: 'done',
      durationMs: 1000,
      isAborted: false,
      reason: 'answer',
      usage: {
        input_tokens: 10,
        output_tokens: 500,
        cache_read_input_tokens: 140_000,
        cache_creation_input_tokens: 2_000,
        model: 'claude-opus-5-5',
      },
    })
  }

  const ui = await $.ui.mount(BAND)
  await ui.press({ key: 'details' })
  expect((await ui.find({ type: 'Text', text: /reqs\/turn/ }))?.text).toContain('~7 reqs/turn')
  expect((await ui.find({ type: 'Text', text: /cache read 0\.05/ }))?.text).toContain('claude-opus-5-5')
  await ui.unmount()
})

test('before the first response the band leaves the row to others', async ($, on) => {
  engine(on, undefined, {})
  const ui = await $.ui.mount(BAND)

  expect(await ui.keepsBeneath()).toBe(true)
  await ui.unmount()
})
