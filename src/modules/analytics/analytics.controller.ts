import type { RequestHandler } from 'express'
import { earlyStartsByCategory, operatingHoursByCategory, fleetWeekSummary } from './machine-operations.service.js'
import { getFleetState } from './fleet-state.service.js'
import { getExcavatorArea, getAreaByDay } from './excavator-area.service.js'
import { getFuelRateSeries } from './fuel-rate-series.service.js'
import { getVehicleFuelSeries } from './vehicle-fuel-days.service.js'
import { getSugarHauls } from './sugar-hauls.service.js'
import { getStopClusters, STOP_WINDOWS_DAYS } from './stop-clusters.service.js'
import { sendSuccess } from '../../core/response/response.js'
import { env } from '../../config/env.js'
import * as repo from './analytics.repository.js'
import { getDriversOverview, DEFAULT_DRIVER_WINDOW_DAYS } from './drivers-overview.cache.js'
import { getDeliveriesAnalytics } from './deliveries.cache.js'
import { getFuelConsumption } from './fuel-cost.cache.js'
import { priceFuelConsumption } from './fuel-pricing.js'
import type { AnalyticsRange, SpeedingQuery, DeliveriesQuery, DriversOverviewQuery, FuelCostQuery, DriverScoresQuery, DriverScoresPdfQuery } from './analytics.schema.js'
import { getDriverScorecard } from '../driver-score/driver-score.service.js'
import { renderScorecardPdf, scorecardFileName } from '../driver-score/driver-score.pdf.js'
import { NotFoundError } from '../../core/errors/errors.js'
import { vehicleIdsFromQuery, listCategories, parseCategories, parseVehicleIds } from './vehicle-filter.js'

const p = (req: Parameters<RequestHandler>[0], key: string) => req.params[key] as string

export const overview: RequestHandler = async (req, res, next) => {
  try {
    const data = await repo.fleetOverview(p(req, 'orgId'))
    sendSuccess(res, data)
  } catch (err) { next(err) }
}

export const deliveries: RequestHandler = async (req, res, next) => {
  try {
    const q = req.query as unknown as DeliveriesQuery
    // Anchored and filtered reads go through the SAME cache, keyed by their
    // window and selection — see deliveries.cache. They used to compute live,
    // which put a multi-second aggregate on every filter click.
    sendSuccess(res, await getDeliveriesAnalytics(
      p(req, 'orgId'), q.days, q.to,
      parseCategories(q.categories), parseVehicleIds(q.vehicles)))
  } catch (err) { next(err) }
}

export const fuelEfficiency: RequestHandler = async (req, res, next) => {
  try {
    const data = await repo.fuelEfficiency(p(req, 'orgId'), req.query as unknown as AnalyticsRange)
    sendSuccess(res, data)
  } catch (err) { next(err) }
}

/**
 * Fuel put in, fuel lost, and what both cost — from the FuelFilling/FuelTheft
 * ledger rather than the telemetry channel /fuel-efficiency reads (which this
 * fleet's trackers leave empty).
 *
 * Litres are measured; money is litres × a rate. The rate is the server's
 * configured pump price unless the caller overrides it, and it is echoed in the
 * payload so a client never has to assume one.
 */
export const fuelCost: RequestHandler = async (req, res, next) => {
  try {
    const q = req.query as unknown as FuelCostQuery
    // Cached for every window and selection, same as `deliveries`.
    const data = await getFuelConsumption(
      p(req, 'orgId'), q.days, q.to,
      parseCategories(q.categories), parseVehicleIds(q.vehicles))
    sendSuccess(res, priceFuelConsumption(data, {
      pricePerLitre: q.pricePerLitre ?? env.FUEL_PRICE_PER_LITRE,
      currency:      env.FUEL_CURRENCY,
      source:        q.pricePerLitre == null ? 'configured' : 'request',
    }))
  } catch (err) { next(err) }
}

/**
 * Today's operational figures — a DIFFERENT window from the rest of this
 * module (local midnight → now, not the trailing month). Litres are priced
 * here rather than in the repository, at the same configured rate `fuelCost`
 * uses, so the two cards on the Analytics page can never quote a different
 * pump price for the same fuel.
 */
/**
 * When machines started work today, by category — see machine-operations.
 *
 * Separate from operationsToday's `earlyDepartures`, which counts tractor
 * SIGN-OUTS. That is the right clock for a fleet whose units mostly have no
 * tracker; it is the wrong one for plant, which is never signed out. An
 * excavator is switched on in a pit and works without going anywhere.
 */
export const machineStarts: RequestHandler = async (req, res, next) => {
  try {
    sendSuccess(res, await earlyStartsByCategory(p(req, 'orgId')))
  } catch (err) { next(err) }
}

/**
 * Hours actually run against the 18-hour day, by category, over a day, a week
 * or a month. An unrecognised range falls back to `day` rather than erroring —
 * this drives a chart, and a bad query string should not blank it.
 */
export const machineHours: RequestHandler = async (req, res, next) => {
  try {
    const asked = String(req.query['range'] ?? 'day')
    const range = asked === 'week' || asked === 'month' ? asked : 'day'
    sendSuccess(res, await operatingHoursByCategory(p(req, 'orgId'), range))
  } catch (err) { next(err) }
}

/** The week for the summary card. Carries blocks worked rather than area
 *  cleared, which nothing on this fleet can measure — see the service. */
export const machineSummary: RequestHandler = async (req, res, next) => {
  try {
    const days = Number(req.query['days']) || 7
    // `to` anchors the window on a past month or a custom range. Without it
    // this endpoint always answered for the trailing N days ending today, so
    // the Analytics summary card was the one component the page's date picker
    // could not move.
    const toRaw = String(req.query['to'] ?? '')
    const to = toRaw ? new Date(toRaw) : undefined
    sendSuccess(res, await fleetWeekSummary(p(req, 'orgId'), days,
      to && !Number.isNaN(to.getTime()) ? to : undefined,
      parseCategories(req.query['categories']),
      parseVehicleIds(req.query['vehicles'])))
  } catch (err) { next(err) }
}

/** Every unit's live state plus its hours, idle time and distance for today,
 *  the week and the month — see fleet-state.service. */
export const fleetStateHandler: RequestHandler = async (req, res, next) => {
  try {
    // Takes the page's window so the per-unit totals — fuel litres above all —
    // describe the range the operator chose rather than a fixed month. The
    // today and week columns stay fixed; see the service.
    //
    // No `categories`: this answers at per-unit grain, so the dash narrows it
    // in the browser and the response stays one warm entry per window rather
    // than one per selection.
    const asked = Number(req.query['days'])
    const days = Number.isFinite(asked) ? Math.min(366, Math.max(1, Math.trunc(asked))) : undefined
    const toRaw = String(req.query['to'] ?? '')
    const to = toRaw ? new Date(toRaw) : undefined
    sendSuccess(res, await getFleetState(p(req, 'orgId'), {
      days,
      to: to && !Number.isNaN(to.getTime()) ? to : undefined,
    }))
  } catch (err) { next(err) }
}

/** Ground each excavator worked over, and the hours it spent — see
 *  excavator-area.service. Defaults to the last COMPLETE fleet day. */
export const excavatorArea: RequestHandler = async (req, res, next) => {
  try {
    const asked = String(req.query['day'] ?? '')
    const day = /^\d{4}-\d{2}-\d{2}$/.test(asked) ? new Date(`${asked}T00:00:00Z`) : undefined
    sendSuccess(res, await getExcavatorArea(p(req, 'orgId'), day,
      parseCategories(req.query['categories']),
      parseVehicleIds(req.query['vehicles'])))
  } catch (err) { next(err) }
}

/** Ground worked per fleet day, for the plant daily-activity heatmap. Read
 *  from the rollup — see areaByDay. */
export const excavatorAreaByDay: RequestHandler = async (req, res, next) => {
  try {
    const asked = Number(req.query['days'])
    const days = Number.isFinite(asked) ? Math.min(90, Math.max(1, Math.trunc(asked))) : 30
    const toRaw = String(req.query['to'] ?? '')
    const to = toRaw ? new Date(toRaw) : undefined
    sendSuccess(res, await getAreaByDay(p(req, 'orgId'), days,
      to && !Number.isNaN(to.getTime()) ? to : undefined,
      parseCategories(req.query['categories']),
      parseVehicleIds(req.query['vehicles'])))
  } catch (err) { next(err) }
}

/** Litres per hectare and per kilometre, day by day — see fuel-rate-series. */
export const fuelRateDays: RequestHandler = async (req, res, next) => {
  try {
    const asked = Number(req.query['days'])
    const days = Number.isFinite(asked) ? Math.min(90, Math.max(1, Math.trunc(asked))) : 30
    const toRaw = String(req.query['to'] ?? '')
    const to = toRaw ? new Date(toRaw) : undefined
    sendSuccess(res, await getFuelRateSeries(p(req, 'orgId'), days,
      to && !Number.isNaN(to.getTime()) ? to : undefined,
      parseCategories(req.query['categories']),
      parseVehicleIds(req.query['vehicles'])))
  } catch (err) { next(err) }
}

/**
 * One unit's fuel history, day by day — km, hours, measured burn and the rates
 * over both.
 *
 * Separate from `fuelRateDays` above and not a narrower call of it: that one is
 * floored for a whole yard's denominator and deletes most of a single unit's
 * days. See vehicle-fuel-days.service for the measurement.
 *
 * The vehicle filter is read the same way every other handler here reads it, so
 * a selection of two units answers for two — the response carries the count per
 * day and the client says which it is drawing rather than assuming one.
 */
export const vehicleFuelDays: RequestHandler = async (req, res, next) => {
  try {
    const asked = Number(req.query['days'])
    const days = Number.isFinite(asked) ? Math.min(90, Math.max(1, Math.trunc(asked))) : 30
    const toRaw = String(req.query['to'] ?? '')
    const to = toRaw ? new Date(toRaw) : undefined
    sendSuccess(res, await getVehicleFuelSeries(p(req, 'orgId'), days,
      to && !Number.isNaN(to.getTime()) ? to : undefined,
      parseCategories(req.query['categories']),
      parseVehicleIds(req.query['vehicles'])))
  } catch (err) { next(err) }
}

/** Sales hauls out of the factory — tonnage per day and per unit. See
 *  sugar-hauls.service for why the tonnage is summed over dispatches and the
 *  distance over trips. */
export const sugarHauls: RequestHandler = async (req, res, next) => {
  try {
    const asked = Number(req.query['days'])
    const days = Number.isFinite(asked) ? Math.min(90, Math.max(1, Math.trunc(asked))) : 30
    const toRaw = String(req.query['to'] ?? '')
    const to = toRaw ? new Date(toRaw) : undefined
    sendSuccess(res, await getSugarHauls(
      p(req, 'orgId'), days,
      to && !Number.isNaN(to.getTime()) ? to : undefined,
      await vehicleIdsFromQuery(
        p(req, 'orgId'), req.query['categories'], req.query['vehicles']),
    ))
  } catch (err) { next(err) }
}

/**
 * Where this fleet's units actually stop.
 *
 * The window is one of a fixed few rather than any integer: each one is a
 * multi-second aggregate held in its own cache entry, and a free-form `days`
 * would let a caller mint an unbounded number of them. Anything unrecognised
 * falls to 7 rather than erroring — this is a chart, and a chart's answer to a
 * strange query string is the default view, not a 400.
 */
export const stopClusters: RequestHandler = async (req, res, next) => {
  try {
    const asked = Number(req.query['days'])
    const days = STOP_WINDOWS_DAYS.includes(asked) ? asked : 7
    sendSuccess(res, await getStopClusters(p(req, 'orgId'), days))
  } catch (err) { next(err) }
}

export const operationsToday: RequestHandler = async (req, res, next) => {
  try {
    const vehicleIds = await vehicleIdsFromQuery(
      p(req, 'orgId'), req.query['categories'], req.query['vehicles'])
    const data = await repo.operationsToday(p(req, 'orgId'), vehicleIds)
    const pricePerLitre = env.FUEL_PRICE_PER_LITRE
    sendSuccess(res, {
      ...data,
      fuel: {
        ...data.fuel,
        litresFilled: Math.round(data.fuel.filledMl / 100) / 10,
        cost:         Math.round((data.fuel.filledMl / 1000) * pricePerLitre),
      },
      price: { pricePerLitre, currency: env.FUEL_CURRENCY, source: 'configured' as const },
    })
  } catch (err) { next(err) }
}

export const speeding: RequestHandler = async (req, res, next) => {
  try {
    const data = await repo.speedingEvents(p(req, 'orgId'), req.query as unknown as SpeedingQuery)
    sendSuccess(res, data)
  } catch (err) { next(err) }
}

export const violationHeatmap: RequestHandler = async (req, res, next) => {
  try {
    const data = await repo.violationHeatmap(p(req, 'orgId'), req.query as unknown as AnalyticsRange)
    sendSuccess(res, data)
  } catch (err) { next(err) }
}

// All three driver endpoints serve from the warmed in-memory overview cache
// (drivers-overview.cache.ts) — the remote DB is never on the request path.

export const driversList: RequestHandler = async (req, res, next) => {
  try {
    const overview = await getDriversOverview(p(req, 'orgId'), DEFAULT_DRIVER_WINDOW_DAYS)
    sendSuccess(res, overview.drivers)
  } catch (err) { next(err) }
}

export const driversOverview: RequestHandler = async (req, res, next) => {
  try {
    const q = req.query as unknown as DriversOverviewQuery
    const data = await getDriversOverview(p(req, 'orgId'), q.days, q.from && q.to ? { from: q.from, to: q.to } : null)
    sendSuccess(res, data)
  } catch (err) { next(err) }
}

/** Speed and safety points per driver-day — the pay proposal's scorecard. */
export const driverScores: RequestHandler = async (req, res, next) => {
  try {
    const q = req.query as unknown as DriverScoresQuery
    sendSuccess(res, await getDriverScorecard(p(req, 'orgId'), q.from, q.to))
  } catch (err) { next(err) }
}

/**
 * The scorecard as a PDF: one driver, a chosen few (`drivers=id,id`) or all of
 * them, made here in the letterhead style of the trip report.
 */
export const driverScoresPdf: RequestHandler = async (req, res, next) => {
  try {
    const q = req.query as unknown as DriverScoresPdfQuery
    const answer = await getDriverScorecard(p(req, 'orgId'), q.from, q.to)
    if (q.drivers) {
      const want = new Set(q.drivers)
      answer.drivers = answer.drivers.filter(d => want.has(d.driverId))
      if (!answer.drivers.length) throw new NotFoundError('None of the selected drivers drove in this period')
    }
    const buffer = await renderScorecardPdf(answer, { allDrivers: !q.drivers })
    const name = scorecardFileName(answer)
    res.setHeader('Content-Type', 'application/pdf')
    res.setHeader('Content-Disposition',
      `attachment; filename="${name.replace(/[^\x20-\x7e]|"/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`)
    res.setHeader('Content-Length', String(buffer.length))
    res.send(buffer)
  } catch (err) { next(err) }
}

export const driverAnalytics: RequestHandler = async (req, res, next) => {
  try {
    const q = req.query as unknown as DeliveriesQuery
    const overview = await getDriversOverview(p(req, 'orgId'), q.days)
    const cached = overview.details[p(req, 'driverId')]
    // Roster drivers come straight from the cache; anyone else (valid org user
    // who isn't currently assigned) falls back to the live per-driver query.
    const data = cached ?? await repo.driverAnalytics(p(req, 'orgId'), p(req, 'driverId'), q)
    sendSuccess(res, data)
  } catch (err) { next(err) }
}


/**
 * What vehicle categories this fleet HAS, for the Analytics filter control.
 *
 * Derived from the fleet's own plates rather than served from a list, because
 * the vocabulary is per-fleet: KASULU's plates carry a machine family (EX, CTR,
 * DZ) and SUKARI's are ordinary registrations that carry none. A fleet that
 * comes back with a single category is telling the client to render no filter
 * at all — see vehicle-filter for why that is the honest answer rather than a
 * control with one meaningless option in it.
 */
export const vehicleCategories: RequestHandler = async (req, res, next) => {
  try {
    sendSuccess(res, { categories: await listCategories(p(req, 'orgId')) })
  } catch (err) { next(err) }
}
