/**
 * The names "Feedback provided by" offers (reports/conduct-supervisors). The
 * list an admin keeps is merged with the names already used on an
 * organisation's cases, so the dialog is useful before anybody has curated
 * anything and a name typed once is offered next time.
 */
import { describe, it, expect } from 'vitest'
import { mergeOptions, tidyName, NAME_MAX } from '../../src/modules/reports/conduct-supervisors.service.js'

describe('mergeOptions', () => {
  it('counts a listed person from the cases that name them', () => {
    const out = mergeOptions([{ name: 'Hance', title: 'Site manager' }], [{ name: 'Hance', cases: 619 }])
    expect(out).toEqual([{ name: 'Hance', title: 'Site manager', cases: 619, onList: true }])
  })

  it('offers a listed person nobody has named yet, with no cases', () => {
    const out = mergeOptions([{ name: 'New Officer', title: '' }], [])
    expect(out).toEqual([{ name: 'New Officer', title: '', cases: 0, onList: true }])
  })

  it('offers a name used on cases but not on the list, marked off the list', () => {
    const out = mergeOptions([], [{ name: 'Siberian Iris', cases: 53 }])
    expect(out).toEqual([{ name: 'Siberian Iris', title: '', cases: 53, onList: false }])
  })

  it('puts the most-used first, then by name with case ignored', () => {
    const out = mergeOptions(
      [{ name: 'alpha', title: '' }, { name: 'Beta', title: '' }],
      [{ name: 'Beta', cases: 2 }, { name: 'alpha', cases: 2 }, { name: 'Zoe', cases: 9 }],
    )
    expect(out.map((o) => o.name)).toEqual(['Zoe', 'alpha', 'Beta'])
  })

  it('does not offer a name twice when it is both listed and used', () => {
    const out = mergeOptions([{ name: 'Michael', title: 'Road patrol' }], [{ name: 'Michael', cases: 31 }])
    expect(out).toHaveLength(1)
    expect(out[0]?.onList).toBe(true)
  })

  it('treats a differently spelled name as a different person, as the data does', () => {
    const out = mergeOptions([{ name: 'Michael', title: '' }], [{ name: 'michael', cases: 3 }])
    expect(out.map((o) => o.name)).toEqual(['michael', 'Michael'])
  })

  it('drops blank and whitespace-only names from both sides', () => {
    const out = mergeOptions([{ name: '  ', title: '' }], [{ name: '', cases: 4 }, { name: '   ', cases: 2 }])
    expect(out).toEqual([])
  })

  it('trims the names it keeps, so " Hance " and "Hance" are one person', () => {
    const out = mergeOptions([{ name: ' Hance ', title: '' }], [{ name: 'Hance', cases: 7 }])
    expect(out).toEqual([{ name: 'Hance', title: '', cases: 7, onList: true }])
  })

  it('answers with nothing for an organisation with no list and no cases', () => {
    expect(mergeOptions([], [])).toEqual([])
  })
})

describe('tidyName', () => {
  it('trims the ends', () => {
    expect(tidyName('  Hance  ')).toBe('Hance')
  })

  it('collapses the spaces inside, so one person cannot be added twice', () => {
    expect(tidyName('Mr   Hance')).toBe('Mr Hance')
    expect(tidyName('Samuel\t\tImbaya')).toBe('Samuel Imbaya')
  })

  it('turns a name of nothing but spaces into nothing', () => {
    expect(tidyName('   ')).toBe('')
    expect(tidyName('\n\t')).toBe('')
  })

  it('leaves an ordinary name alone', () => {
    expect(tidyName('Siberian Iris')).toBe('Siberian Iris')
  })

  it('allows a name as long as the case column takes', () => {
    expect(NAME_MAX).toBe(160)
    expect(tidyName('a'.repeat(160))).toHaveLength(160)
  })
})
