/** Sukari's prime movers are the list it gave, by plate; elsewhere, by name (operator, 30 Nov 2026). */
import { describe, it, expect } from 'vitest'
import { primeMoverTest, PRIME_MOVER_LISTS } from '../../src/modules/reports/vehicle-kind.js'

describe('prime movers', () => {
  const sukari = primeMoverTest('SUKARI')

  it('Sukari: the 47 units it listed, whatever their names', () => {
    expect(PRIME_MOVER_LISTS.SUKARI).toHaveLength(47)
    expect(new Set(PRIME_MOVER_LISTS.SUKARI).size).toBe(47)
    // On the list, not named a prime mover
    expect(sukari({ plate: 'KDL 182X', name: 'SINO ZZ4257V344JB1R KDL 182X' })).toBe(true)
    // On the list and named one
    expect(sukari({ plate: 'KCX 788S', name: 'Faw Prime Mover CA4181 KCX 788S' })).toBe(true)
    // Named a prime mover, not on the list
    expect(sukari({ plate: 'KCX 796S', name: 'Faw Prime Mover CA4181 KCX 796S' })).toBe(false)
    expect(sukari({ plate: 'KBT 892Z', name: 'Fuso Prime Mover FV517JR KBT 892Z' })).toBe(false)
  })

  it('matches a plate however it is written, or the plate in the name where the registration is missing', () => {
    expect(sukari({ plate: 'kdl-705e', name: '' })).toBe(true)
    expect(sukari({ plate: null, name: 'SUKARI-PRIME MOVER-FAW-KBU 715P-2km/l' })).toBe(true)
    expect(sukari({ plate: null, name: 'Bell 38 tractor' })).toBe(false)
  })

  it("a trailer named with its prime mover's plate is not a prime mover", () => {
    expect(sukari({ plate: 'ZH 1581', name: 'SUKARI-TRAILER 60m-ZH1581-KDL 244X' })).toBe(false)
    expect(sukari({ plate: 'ZH 1590', name: 'SUKARI-TRAILER 60m-ZH1590-KDL 201X' })).toBe(false)
  })

  it('every other organisation keeps the name rule', () => {
    const other = primeMoverTest('WESTSUGAR')
    expect(other({ plate: 'KCX 796S', name: 'Faw Prime Mover CA4181 KCX 796S' })).toBe(true)
    expect(other({ plate: 'KDL 182X', name: 'SINO ZZ4257V344JB1R KDL 182X' })).toBe(false)
    expect(primeMoverTest(null)({ plate: null, name: 'Prime-mover 1' })).toBe(true)
  })
})
