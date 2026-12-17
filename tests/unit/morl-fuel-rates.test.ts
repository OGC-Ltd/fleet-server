/**
 * Menengai's approved operational rates (operator, 17 Dec 2026), read off the
 * TYPE column of MORL FLEET.xlsx.
 *
 * The figures in the fixtures are his list: all CPOs 2.5, MAN F.G 1.8, HINO
 * 5.5, HYUNDAI 7.5, MAN CLA 3.5, FN 3.6, TATA 3.8, FH 5.5, PICK 8, PROBOX 10,
 * ACTROS 3350 (the KBTs) 1.6 and ACTROS 3340 (the KCAs) 1.8.
 */

import { describe, it, expect } from 'vitest'
import { morlTarget, MORL_TYPE_BY_PLATE, MORL_TYPE_RATES } from '../../src/modules/reports/morl-fuel-rates.js'

describe('the approved rate for a unit', () => {
  it('reads the rate off the unit’s class', () => {
    expect(morlTarget('KCH 012A')).toEqual({ kmPerL: 2.5, words: '2.50', type: 'TANKER', source: 'approved' })
    expect(morlTarget('KCH 467T')).toMatchObject({ kmPerL: 5.5, type: 'HINO' })
    expect(morlTarget('KCP 070P')).toMatchObject({ kmPerL: 1.8, type: 'FG' })
  })

  it('takes a plate however it is spaced or cased', () => {
    expect(morlTarget('kch012a')).toMatchObject({ kmPerL: 2.5 })
    expect(morlTarget('KCH-012-A')).toMatchObject({ kmPerL: 2.5 })
  })

  /*
   * Asked which wins where the family and the class disagree — KCA 918P is a
   * tanker, so 2.5 by class and 1.8 as an ACTROS 3340 — he chose the family.
   */
  it('lets the ACTROS families win inside the haulage fleet', () => {
    expect(morlTarget('KCA 918P')).toMatchObject({ kmPerL: 1.8, type: 'TANKER' })
    expect(morlTarget('KBT 112R')).toMatchObject({ kmPerL: 1.6, type: 'FG' })
    expect(morlTarget('KCA 917P')).toMatchObject({ kmPerL: 1.8, type: 'FG' })
  })

  // KBT 049B is a pick-up in the same sheet. An ACTROS rate on it would be nonsense.
  it('never puts an ACTROS rate on a light vehicle', () => {
    expect(morlTarget('KBT 049B')).toMatchObject({ kmPerL: 8, type: 'PICK UP' })
  })

  it('has no target for a unit the sheet does not class', () => {
    // The gensets, excavators, JCBs and the four road plates the sheet misses.
    expect(morlTarget('KAT 087E')).toBeNull()
    expect(morlTarget('MORL FARM EQUIPMENT - GENSET TEACHERS')).toBeNull()
    expect(morlTarget(null)).toBeNull()
    expect(morlTarget('')).toBeNull()
  })

  // His decision: a class with no agreed rate shows no target rather than a
  // figure nobody signed off. Those classes are simply not in the table.
  it('carries only the classes that have an approved rate', () => {
    const classes = new Set(Object.values(MORL_TYPE_BY_PLATE))
    for (const c of classes) expect(MORL_TYPE_RATES[c]).toBeTypeOf('number')
    expect(classes).toEqual(new Set(['TANKER', 'FG', 'HINO', 'HYUNDAI', 'MANCLA', 'FN', 'TATA', 'FH', 'PICK UP', 'PROBOX']))
  })

  it('classes the fleet the sheet listed: 251 units', () => {
    expect(Object.keys(MORL_TYPE_BY_PLATE)).toHaveLength(251)
  })
})
