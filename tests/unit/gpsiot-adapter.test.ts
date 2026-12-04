/**
 * gpsiot point → telemetry frame (providers/gpsiot/gpsiot.adapter).
 *
 * The fixture is a real tracking point captured 2026-12-02.
 */

import { describe, it, expect } from 'vitest'
import { toFrame } from '../../src/providers/gpsiot/gpsiot.adapter.js'
import { readPoint } from '../../src/providers/gpsiot/gpsiot.normalise.js'

/** A real DataPoints row, engine running, parked at the port. */
const ROW = {
  TrackingID: 154904660997,
  Latitude: '-4.04535',
  Longitude: '39.645852',
  Odometer: 160681.087,
  DateInUTC: '2026-12-01T15:52:10',
  Location: 'Port Kilindini Road, Mombasa Port, Shimanzi, Mvita, Mombasa',
  VehicleSpeed: 0,
  RoadSpeed: '0',
  Ignition: 'true',
  Heading: 2,
}

/** The same unit, moving. */
const MOVING = { ...ROW, TrackingID: 154914044279, VehicleSpeed: 6, Heading: 352, Ignition: 'true' }

const frameOf = (row: Record<string, unknown>) => toFrame(readPoint(row, '14123116002')!)

describe('toFrame', () => {
  it('namespaces the device so it can never be mistaken for a Wialon unit', () => {
    expect(frameOf(ROW).deviceId).toBe('gpsiot:14123116002')
  })

  it('takes the time from DateInUTC, which needs no zone guessing', () => {
    expect(frameOf(ROW).capturedAt.toISOString()).toBe('2026-12-01T15:52:10.000Z')
  })

  it('carries position, speed and heading', () => {
    const f = frameOf(MOVING)
    expect(f.lat).toBeCloseTo(-4.04535, 5)
    expect(f.lng).toBeCloseTo(39.645852, 5)
    expect(f.speedKmh).toBe(6)
    expect(f.headingDeg).toBe(352)
  })

  it('reports a MEASURED ignition line, not an inference', () => {
    // These trackers send `Ignition`, so engine state is real — unlike much
    // of the Wialon fleet, where it is derived from movement.
    const f = frameOf(ROW)
    expect(f.ignitionKnown).toBe(true)
    expect(f.engineOn).toBe(true)
  })

  it('sees idling: engine on, not moving', () => {
    expect(frameOf(ROW).flags.engineIdling).toBe(true)
    expect(frameOf(MOVING).flags.engineIdling).toBe(false)
  })

  it('says the engine is off when the unit says so', () => {
    const f = frameOf({ ...ROW, Ignition: 'false' })
    expect(f.engineOn).toBe(false)
    expect(f.ignitionKnown).toBe(true)
    expect(f.flags.engineIdling).toBe(false)
  })

  it('falls back to movement ONLY when no ignition line is sent, and admits it', () => {
    const f = frameOf({ ...ROW, Ignition: undefined, VehicleSpeed: 40 })
    expect(f.ignitionKnown).toBe(false)     // the claim is marked as inferred
    expect(f.engineOn).toBe(true)
  })

  it('leaves every unmeasured channel null, never zero', () => {
    // Zero would read as "measured and empty": a vehicle with no fuel probe
    // would look like one that had just been drained.
    const f = frameOf(ROW)
    expect(f.fuelLevelMl).toBeNull()
    expect(f.fuelUsedMl).toBeNull()
    expect(f.cargoWeightKg).toBeNull()
    expect(f.batteryVoltageV).toBeNull()
    expect(f.engineTempC).toBeNull()
    expect(f.oilLevelPct).toBeNull()
    expect(f.doorStatus).toBe('UNKNOWN')
  })

  it('invents no alarms', () => {
    const f = frameOf(MOVING)
    expect(f.flags.overspeeding).toBe(false)
    expect(f.flags.fuelInconsistency).toBe(false)
    expect(f.flags.lowFuel).toBe(false)
    expect(f.flags.lowBattery).toBe(false)
    expect(f.panicButtonPressed).toBe(false)
  })

  it('keeps the vendor row for vehicle_telemetry_raws', () => {
    expect(frameOf(ROW).rawPayload['TrackingID']).toBe(154904660997)
  })

  it('drops a position the unit could not fix', () => {
    const f = frameOf({ ...ROW, Latitude: '0.0000', Longitude: '0.0000' })
    expect(f.lat).toBeNull()
    expect(f.lng).toBeNull()
  })
})
