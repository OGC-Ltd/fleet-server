import { describe, it, expect } from 'vitest'
import {
  assignmentAt, coversUntil, currentAssignmentWhere, dutySpan, heldBy, isRun,
} from '../../src/modules/vehicles/driver-assignment.js'

const d = (iso: string) => new Date(iso)
const row = (id: string, assigned: string, unassigned: string | null, notes: string | null) =>
  ({ id, assignedAt: d(assigned), unassignedAt: unassigned ? d(unassigned) : null, notes })

describe('driver-assignment', () => {
  const roster = row('roster', '2026-10-21T08:00:00Z', null, 'Driver list 2026-10-21 (DRIVER LIST.xlsx)')

  it('the standing posting holds the truck when no run covers the moment', () => {
    expect(assignmentAt([roster], d('2026-10-29T12:00:00Z'))?.id).toBe('roster')
  })

  it('a run overrides the posting while it holds the truck, and hands back after', () => {
    const run = row('run', '2026-10-29T06:00:00Z', '2026-10-29T18:00:00Z', 'controltech:dispatch:1')
    expect(assignmentAt([roster, run], d('2026-10-29T12:00:00Z'))?.id).toBe('run')
    expect(assignmentAt([roster, run], d('2026-10-29T19:00:00Z'))?.id).toBe('roster')
  })

  it('an open run holds its truck however old it is: the next dispatch is what ends it', () => {
    const last = row('last', '2026-10-22T06:00:00Z', null, 'controltech:dispatch:2')
    expect(coversUntil(last)).toBeNull()
    expect(assignmentAt([roster, last], d('2026-11-20T06:00:00Z'))?.id).toBe('last')
  })

  it('the sign-in ends the assignment: nobody holds the truck in the yard (operator, 2026-12-23)', () => {
    const held = { ...row('held', '2026-11-22T06:00:00Z', null, 'controltech:dispatch:5'), returnedAt: d('2026-11-22T18:00:00Z') }
    expect(coversUntil(held)).toEqual(d('2026-11-22T18:00:00Z'))
    expect(dutySpan(held).unassignedAt).toEqual(d('2026-11-22T18:00:00Z'))
    expect(assignmentAt([held], d('2026-11-22T17:59:00Z'))?.id).toBe('held')
    expect(assignmentAt([held], d('2026-11-23T06:00:00Z'))).toBeNull()
    // The standing posting covers the truck again once the run is signed in.
    expect(assignmentAt([roster, held], d('2026-11-23T06:00:00Z'))?.id).toBe('roster')
    // Closed by the next dispatch before any sign-in: that close stands.
    const cut = { ...row('cut', '2026-11-22T06:00:00Z', '2026-11-22T10:00:00Z', 'controltech:dispatch:6'), returnedAt: d('2026-11-22T18:00:00Z') }
    expect(coversUntil(cut)).toEqual(d('2026-11-22T10:00:00Z'))
    expect(dutySpan(cut).unassignedAt).toEqual(d('2026-11-22T10:00:00Z'))
    // No sign-in: unchanged.
    const roster2 = { ...roster, returnedAt: null }
    expect(dutySpan(roster2)).toBe(roster2)
  })

  it('the newest open run wins over older open runs naming other drivers', () => {
    const older = row('older', '2026-10-28T20:00:00Z', null, 'controltech:dispatch:3')
    const newer = row('newer', '2026-10-29T05:00:00Z', null, 'controltech:dispatch:4')
    expect(assignmentAt([newer, older], d('2026-10-29T09:00:00Z'))?.id).toBe('newer')
  })

  it('a posting with no notes never expires', () => {
    const manual = row('manual', '2026-01-01T00:00:00Z', null, null)
    expect(isRun(manual.notes)).toBe(false)
    expect(assignmentAt([manual], d('2026-10-29T00:00:00Z'))?.id).toBe('manual')
  })

  it('nothing before the first assignment', () => {
    expect(assignmentAt([roster], d('2026-10-20T00:00:00Z'))).toBeNull()
  })

  it('the query filter: started, not closed and not signed back in by now', () => {
    const now = d('2026-10-30T00:00:00Z')
    const w = currentAssignmentWhere(now)
    expect(w.assignedAt).toEqual({ lte: now })
    expect(w.AND).toEqual([
      { OR: [{ unassignedAt: null }, { unassignedAt: { gt: now } }] },
      { OR: [{ returnedAt: null }, { returnedAt: { gt: now } }] },
    ])
  })

  it('a stored driver counts only while they held the truck (KDM 337M, KCS 036B)', () => {
    const rows = [
      { ...row('nov13', '2026-11-13T17:53:18Z', '2026-12-09T08:42:39Z', 'controltech:dispatch:7'), userId: 'tobias', returnedAt: d('2026-11-15T17:33:01Z') },
      { ...row('dec12', '2026-12-12T09:58:14Z', null, 'controltech:dispatch:8'), userId: 'tobias', returnedAt: d('2026-12-12T19:23:41Z') },
    ]
    expect(heldBy(rows, 'tobias', d('2026-11-14T08:00:00Z'))).toBe(true)
    expect(heldBy(rows, 'tobias', d('2026-12-05T10:39:00Z'))).toBe(false)
    expect(heldBy(rows, 'tobias', d('2026-12-12T15:38:00Z'))).toBe(true)
    expect(heldBy(rows, 'tobias', d('2026-12-18T12:08:00Z'))).toBe(false)
    // Named on an event, but never on the truck then (JOHN OPIYO OJAL, KCS 036B, 8-11 Nov).
    expect(heldBy(rows, 'john', d('2026-11-14T08:00:00Z'))).toBe(false)
    expect(heldBy([], 'john', d('2026-11-09T08:00:00Z'))).toBe(false)
  })

  it('KDM 337M: signed in 15 Nov, still open until 9 Dec, holds nobody between', () => {
    const run = { ...row('nov13', '2026-11-13T17:53:18Z', '2026-12-09T08:42:39Z', 'controltech:dispatch:7'), returnedAt: d('2026-11-15T17:33:01Z') }
    const dec12 = { ...row('dec12', '2026-12-12T09:58:14Z', null, 'controltech:dispatch:8'), returnedAt: d('2026-12-12T19:23:41Z') }
    expect(assignmentAt([run, dec12], d('2026-12-05T10:39:00Z'))).toBeNull()   // 5 Dec 13:39 EAT overspeed
    expect(assignmentAt([run, dec12], d('2026-12-12T15:38:00Z'))?.id).toBe('dec12') // 12 Dec 18:38, on the trip
    expect(assignmentAt([run, dec12], d('2026-12-18T12:08:00Z'))).toBeNull()   // 18 Dec 15:08
  })
})
