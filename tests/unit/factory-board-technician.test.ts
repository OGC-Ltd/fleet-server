/**
 * Auto Workshop (operator, 2026-12-24): everyone sees the whole board on their
 * units, as Jobs lists it. `repair:workshop_own_cards`, on no role, hides the
 * rest: only the cards of their ControlTech and own jobs, no history or figures.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const own = vi.hoisted(() => ({ on: false }))
vi.mock('../../src/lib/authz/subject.js', () => ({ workshopOwnCardsIn: vi.fn(async () => own.on) }))
vi.mock('../../src/modules/repairs/factorysuite-workshop.sync.js', () => ({
  searchParts: vi.fn(), vehicleJobCards: vi.fn(),
  workshopBoard: vi.fn(async () => ({
    open: [
      { id: 'c1', vehicleId: 'v1', repairItem: { queue: 'controltech' } },
      { id: 'c2', vehicleId: 'v1', repairItem: { queue: 'workshop' } },
      { id: 'c3', vehicleId: 'v2', repairItem: { queue: 'controltech' } },
      { id: 'c4', vehicleId: 'v1', repairItem: null },
      { id: 'c5', vehicleId: 'v1', repairItem: { queue: 'workshop', workshopTechnicianId: 'u1' } },
      { id: 'c6', vehicleId: 'v1', repairItem: { queue: 'workshop', assignedToId: 'u1', assignmentStatus: 'accepted' } },
      { id: 'c7', vehicleId: 'v1', repairItem: { queue: 'workshop', assignedToId: 'u1', assignmentStatus: 'declined' } },
    ],
    moves: [{ vehicle: { id: 'v1' } }, { vehicle: { id: 'v2' } }],
    summary: { cards: 40 },
  })),
}))

const { board } = await import('../../src/modules/repairs/factorysuite-workshop.controller.js')

async function read(vehicleIds: Set<string> | null) {
  const json = vi.fn()
  const res = { status: vi.fn(() => res), json } as never
  const next = vi.fn()
  await (board as (q: unknown, r: unknown, n: unknown) => Promise<void>)(
    { params: { orgId: 'o1' }, query: {}, authz: { userId: 'u1', orgId: 'o1', isPlatform: false, vehicleIds } }, res, next)
  expect(next).not.toHaveBeenCalled()
  return (json.mock.calls[0]![0] as { data: { open: { id: string }[]; moves: unknown[]; summary: unknown } }).data
}

describe('the Auto Workshop board', () => {
  beforeEach(() => { own.on = false })

  it('shows every card on the caller’s units, with the history and figures', async () => {
    const out = await read(new Set(['v1']))
    expect(out.open.map((c) => c.id)).toEqual(['c1', 'c2', 'c4', 'c5', 'c6', 'c7'])
    expect(out.moves).toHaveLength(1)
    expect(out.summary).toEqual({ cards: 40 })
  })

  it('shows the whole board to an unscoped caller', async () => {
    const out = await read(null)
    expect(out.open).toHaveLength(7)
    expect(out.moves).toHaveLength(2)
  })

  it('with the own-cards rule: only their ControlTech and own jobs, no history or figures', async () => {
    own.on = true
    const out = await read(new Set(['v1']))
    expect(out.open.map((c) => c.id)).toEqual(['c1', 'c5', 'c6'])
    expect(out.moves).toEqual([])
    expect(out.summary).toBeNull()
  })

  it('the own-cards rule narrows an unscoped caller too', async () => {
    own.on = true
    const out = await read(null)
    expect(out.open.map((c) => c.id)).toEqual(['c1', 'c3', 'c5', 'c6'])
  })
})
