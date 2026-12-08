/**
 * One AI text, the fleet's brief, every thirty minutes; no model call per unit (operator,
 * 9 Dec 2026: "not llm request per each unit but rather ensure that a fleet summary is given
 * and update every 30 minutes").
 */
import { describe, expect, it } from 'vitest'

describe('AI text: the fleet brief only', () => {
  it('rewrites the fleet brief every thirty minutes', async () => {
    const { REFRESH_MS } = await import('../../src/modules/dashboard/ai-insight.js')
    expect(REFRESH_MS).toBe(30 * 60_000)
  })

  it('asks the model for no unit brief and no unit insight', async () => {
    const { UNIT_BRIEF_MODEL } = await import('../../src/modules/vehicles/vehicle-brief.js')
    const { UNIT_INSIGHT_MODEL } = await import('../../src/modules/vehicles/vehicle-insight.js')
    expect(UNIT_BRIEF_MODEL).toBe(false)
    expect(UNIT_INSIGHT_MODEL).toBe(false)
  })
})
