/**
 * Reading gpsiot.net rows (providers/gpsiot/gpsiot.normalise).
 *
 * The fixtures are real rows captured from the live account on 2026-12-02,
 * including the three units whose clocks run six hours fast.
 */

import { describe, it, expect } from 'vitest'
import {
  deviceKeyFor, externalKeyFor, imeiFromKey, plateFromName, plateKey,
  readPosition, utcTime, liveTime, readIgnition, readAttributes,
  readPoint, readLive, movedSince, CLOCK_SKEW_LIMIT_MS,
} from '../../src/providers/gpsiot/gpsiot.normalise.js'

const ZONE = 'Africa/Nairobi'
/** The moment the recon ran: 16:51:47 EAT = 13:51:47 UTC. */
const NOW = Date.parse('2026-12-02T13:51:47Z')

/** A real GetTrackerData point. */
const POINT = {
  TrackingID: 154972737064,
  Latitude: '-2.67245',
  Longitude: '38.132852',
  Odometer: 160931.309,
  DateInUTC: '2026-12-01T20:51:59.61',
  Location: 'Ivingoni/nzambani, Kibwezi East, Makueni',
  VehicleSpeed: 0,
  RoadSpeed: 80,
}

/** A real live row from a unit whose clock is correct. */
const LIVE_OK = {
  ImeiNumber: 14123116309,
  DeviceName: '',
  GPSDateTime: '2026-12-02T16:51:00',
  Lat: '-0.287516',
  Lon: '36.044931',
  Location: 'MENENGAI FACTORY',
  EventName: 'Position Report',
  VehicleSpeed: 0.0,
  IsIgnitionOn: 'False',
  Attributes: '{"S":14,"RSSI":21,"Armd":0,"Dor":0}',
}

/** A real live row from one of the three units running six hours fast. */
const LIVE_FAST = {
  ImeiNumber: 14123116002,
  GPSDateTime: '2026-12-02T22:51:00',
  Lat: '-2.67245',
  Lon: '38.132852',
  EventName: 'Position Report',
  IsIgnitionOn: 'True',
}

/** A real never-connected unit. */
const LIVE_DEAD = {
  ImeiNumber: 867458043708173,
  GPSDateTime: '2000-01-01T00:00:00',
  Lat: '0.0000',
  Lon: '0.0000',
  Location: 'Not Connected',
  EventName: 'Position Report',
}

describe('keys', () => {
  it('namespaces the device and asset keys so Wialon can never collide', () => {
    expect(deviceKeyFor(14123116309)).toBe('gpsiot:14123116309')
    expect(externalKeyFor('RGebyA==')).toBe('gpsiot:RGebyA==')
  })

  it('reads an IMEI back out, and refuses another provider&apos;s key', () => {
    expect(imeiFromKey('gpsiot:14123116309')).toBe('14123116309')
    expect(imeiFromKey('wialon:123')).toBeNull()
    expect(imeiFromKey('')).toBeNull()
  })
})

describe('plateFromName', () => {
  it('pulls the registration out of an installer&apos;s name', () => {
    expect(plateFromName('KDE 240P - XXXX')).toBe('KDE 240P')
    expect(plateFromName('KCG 223A TRACKER')).toBe('KCG 223A')
    expect(plateFromName('KDE 275S - TRACKER')).toBe('KDE 275S')
    expect(plateFromName('KCB 100Y')).toBe('KCB 100Y')
  })

  it('refuses a name with no registration in it, rather than guessing', () => {
    // Real test rigs on the account; none may become a vehicle.
    for (const n of ['BCE TEST', 'BCE TST', 'MENENGAI 13', '', null]) {
      expect(plateFromName(n)).toBeNull()
    }
  })

  it('squeezes plates for comparison', () => {
    expect(plateKey('KDE 240P')).toBe('KDE240P')
    expect(plateKey('kde-240 p')).toBe('KDE240P')
  })
})

describe('readPosition', () => {
  it('reads string coordinates', () => {
    expect(readPosition('-2.67245', '38.132852')).toEqual({ lat: -2.67245, lng: 38.132852 })
  })

  it('drops the null island a no-fix unit sends', () => {
    // "0.0000"/"0.0000" with Location "Not Connected" is 1,500 km off Ghana.
    expect(readPosition('0.0000', '0.0000')).toEqual({ lat: null, lng: null })
  })

  it('drops out-of-range and unparseable values', () => {
    expect(readPosition('95', '10')).toEqual({ lat: null, lng: null })
    expect(readPosition('abc', '10')).toEqual({ lat: null, lng: null })
    expect(readPosition(null, null)).toEqual({ lat: null, lng: null })
  })
})

describe('utcTime', () => {
  it('reads DateInUTC as UTC, with fractional seconds', () => {
    expect(utcTime('2026-12-01T20:51:59.61')?.toISOString()).toBe('2026-12-01T20:51:59.610Z')
  })

  it('reads one without fractions', () => {
    expect(utcTime('2026-12-01 20:51:59')?.toISOString()).toBe('2026-12-01T20:51:59.000Z')
  })

  it('is null for rubbish', () => {
    for (const v of [null, undefined, '', 'soon']) expect(utcTime(v)).toBeNull()
  })

  it('refuses an impossible date instead of rolling it over', () => {
    // Date.UTC would turn month 13 into January of the next year, and the
    // 31st of a 30-day month into the 1st of the next — a confident wrong
    // answer in place of a rejection.
    expect(utcTime('2026-13-01T00:00:00')).toBeNull()
    expect(utcTime('2026-11-31T00:00:00')).toBeNull()
    expect(utcTime('2026-02-30T00:00:00')).toBeNull()
    expect(utcTime('2026-12-01T25:00:00')).toBeNull()
    expect(liveTime('2026-13-01T00:00:00', ZONE, NOW)).toBeNull()
  })
})

describe('liveTime', () => {
  it('reads GPSDateTime as Nairobi local, not UTC', () => {
    // Measured 2026-12-02: units reported "16:51" as the EAT wall clock read
    // 16:51. Read as UTC this would be three hours early.
    expect(liveTime('2026-12-02T16:51:00', ZONE, NOW)?.toISOString()).toBe('2026-12-02T13:51:00.000Z')
  })

  it('refuses a clock running six hours fast', () => {
    // Three real units do this, and GetTrips echoes it as a trip in progress.
    expect(liveTime('2026-12-02T22:51:00', ZONE, NOW)).toBeNull()
  })

  it('refuses the never-connected placeholder', () => {
    expect(liveTime('2000-01-01T00:00:00', ZONE, NOW)).toBeNull()
  })

  it('allows a little skew, since the two clocks are never exactly aligned', () => {
    const justInside = new Date(NOW + CLOCK_SKEW_LIMIT_MS - 60_000)
    const text = justInside.toISOString().replace('Z', '')
    // Expressed as EAT, an instant 59 minutes ahead is still accepted.
    const eat = new Date(justInside.getTime() + 3 * 3_600_000).toISOString().slice(0, 19)
    expect(liveTime(eat, ZONE, NOW)).not.toBeNull()
    expect(text).toBeTruthy()
  })

  it('is null for rubbish', () => {
    expect(liveTime('', ZONE, NOW)).toBeNull()
    expect(liveTime('not a time', ZONE, NOW)).toBeNull()
  })
})

describe('readIgnition', () => {
  it('reads the STRING booleans this API sends', () => {
    expect(readIgnition('True')).toBe(true)
    expect(readIgnition('False')).toBe(false)
    expect(readIgnition(true)).toBe(true)
  })

  it('is null, never false, when the unit says nothing', () => {
    // "unknown" and "engine off" are different claims and must stay different.
    for (const v of [undefined, null, '', 'maybe']) expect(readIgnition(v)).toBeNull()
  })
})

describe('readAttributes', () => {
  it('parses the JSON hidden inside the JSON string', () => {
    expect(readAttributes('{"S":14,"RSSI":21,"Armd":0,"Dor":0}')).toEqual({ satellites: 14, rssi: 21 })
  })

  it('prefers Sat where both are present', () => {
    expect(readAttributes('{"S":22,"Sat":"18","RSSI":14}')).toEqual({ satellites: 18, rssi: 14 })
  })

  it('gives up quietly on an empty or broken value', () => {
    for (const v of ['', null, '{not json', '[]']) {
      expect(readAttributes(v)).toEqual({ satellites: null, rssi: null })
    }
  })
})

describe('readPoint', () => {
  it('reads a real tracking point', () => {
    const p = readPoint(POINT, '14123116002')!
    expect(p.at.toISOString()).toBe('2026-12-01T20:51:59.610Z')
    expect(p.lat).toBeCloseTo(-2.67245, 5)
    expect(p.lng).toBeCloseTo(38.132852, 5)
    expect(p.odometerKm).toBeCloseTo(160931.309, 3)
    expect(p.speedKmh).toBe(0)
    expect(p.place).toContain('Makueni')
    expect(p.ignition).toBeNull()        // this row carries no ignition line
  })

  it('refuses a point with no time or no device', () => {
    expect(readPoint({ ...POINT, DateInUTC: '' }, '14123116002')).toBeNull()
    expect(readPoint(POINT, '')).toBeNull()
  })

  it('keeps the whole row for vehicle_telemetry_raws', () => {
    expect(readPoint(POINT, '1')!.raw['TrackingID']).toBe(154972737064)
  })
})

describe('readLive', () => {
  it('reads a healthy unit', () => {
    const u = readLive(LIVE_OK, ZONE, NOW)!
    expect(u.imei).toBe('14123116309')
    expect(u.at!.toISOString()).toBe('2026-12-02T13:51:00.000Z')
    expect(u.ignition).toBe(false)
    expect(u.clockSuspect).toBe(false)
    expect(u.neverConnected).toBe(false)
    expect(u.place).toBe('MENENGAI FACTORY')
  })

  it('flags the fast clock instead of trusting it', () => {
    const u = readLive(LIVE_FAST, ZONE, NOW)!
    expect(u.at).toBeNull()
    expect(u.clockSuspect).toBe(true)
    expect(u.neverConnected).toBe(false)
    // The position is still readable; it is only the TIME we disbelieve.
    expect(u.lat).toBeCloseTo(-2.67245, 5)
  })

  it('tells a never-connected unit from a broken clock', () => {
    const u = readLive(LIVE_DEAD, ZONE, NOW)!
    expect(u.neverConnected).toBe(true)
    expect(u.clockSuspect).toBe(false)
    expect(u.at).toBeNull()
    expect(u.lat).toBeNull()
  })

  it('refuses a row with no IMEI, the only key live data carries', () => {
    expect(readLive({ GPSDateTime: '2026-12-02T16:51:00' }, ZONE, NOW)).toBeNull()
  })
})

describe('movedSince', () => {
  const live = [
    readLive(LIVE_OK, ZONE, NOW)!,        // 13:51Z
    readLive(LIVE_FAST, ZONE, NOW)!,      // clock refused
    readLive(LIVE_DEAD, ZONE, NOW)!,      // never connected
  ]

  it('asks only about units with something new', () => {
    const seen = new Map([['14123116309', new Date('2026-12-02T13:00:00Z')]])
    expect(movedSince(live, seen, NOW)).toEqual(['14123116309'])
  })

  it('skips a unit we are already up to date with', () => {
    const seen = new Map([['14123116309', new Date('2026-12-02T13:51:00Z')]])
    expect(movedSince(live, seen, NOW)).toEqual([])
  })

  it('includes a unit never seen before', () => {
    expect(movedSince(live, new Map(), NOW)).toEqual(['14123116309'])
  })

  it('never asks about a unit whose clock we refused', () => {
    // Otherwise three bad clocks would be polled on every single cycle.
    expect(movedSince(live, new Map(), NOW)).not.toContain('14123116002')
  })

  it('leaves dormant units alone', () => {
    const old = readLive({ ...LIVE_OK, GPSDateTime: '2026-10-26T16:40:55' }, ZONE, NOW)!
    expect(movedSince([old], new Map(), NOW)).toEqual([])
  })
})
