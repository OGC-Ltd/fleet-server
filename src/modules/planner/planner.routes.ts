import { Router } from 'express'
import { authenticate, requireOrgAccess } from '../../middleware/auth.js'
import { requirePermission } from '../../middleware/authorize.js'
import { validateBody, validateQuery } from '../../middleware/validate.js'
import { previewSheetSchema, saveSheetSchema, planListQuerySchema, stopUpdateSchema, customerListQuerySchema, customerFenceSchema, workPlansQuerySchema, planSubmissionsQuerySchema, factoryFuelQuerySchema, fuellingPlanQuerySchema, factoryFuelRefillsQuerySchema, planListSchema, saveOutputLogSchema, saveDailyOutputSchema, dailyOutputQuerySchema } from './planner.schema.js'
import * as ctrl from './planner.controller.js'
import { requireOutputLogEditor } from './output-log.js'

// Planner: delivery sheets per truck and day, their customers' geofences, and
// what happened at each stop (operator, 2026-11-11). See planner.service.
const router = Router({ mergeParams: true })

router.use(authenticate, requireOrgAccess)

router.post('/sheets/preview', requirePermission('planner:write'), validateBody(previewSheetSchema), ctrl.preview)
router.post('/sheets',         requirePermission('planner:write'), validateBody(saveSheetSchema),    ctrl.save)
router.get('/plans',           requirePermission('planner:read'),  validateQuery(planListQuerySchema), ctrl.list)
router.get('/plans/:planId',   requirePermission('planner:read'),  ctrl.getOne)
router.patch('/plans/:planId/stops/:stopId', requirePermission('planner:write'), validateBody(stopUpdateSchema), ctrl.updateStop)
// Van Sales or Finished Goods on Deliveries (operator, 2026-11-21)
router.patch('/plans/:planId/list', requirePermission('planner:write'), validateBody(planListSchema), ctrl.setList)
router.delete('/plans/:planId', requirePermission('planner:write'), ctrl.remove)
router.get('/customers',       requirePermission('planner:read'),  validateQuery(customerListQuerySchema), ctrl.customers)
router.post('/customers/:customerId/fence', requirePermission('planner:write'), requirePermission('geofence:create'), validateBody(customerFenceSchema), ctrl.fenceCustomer)

// FactorySuite work plans on the Live Map: a map layer, so the map's right
// rather than the Planner's (the switch sits beside Geofences on the rail).
router.get('/work-plans',      requirePermission('map:read'),      validateQuery(workPlansQuerySchema), ctrl.workPlans)

// The Fuel page: FactorySuite's plans, fuel requests and pump issues. A fuel
// screen, so the fuel fillings' right.
router.get('/factory-fuel',    requirePermission('fuel_filling:read'), validateQuery(factoryFuelQuerySchema), ctrl.factoryFuel)
// Its Consumed column: each probed machine's tank day by day (tank-days.ts)
router.get('/factory-fuel/tank-days', requirePermission('fuel_filling:read'), validateQuery(factoryFuelQuerySchema), ctrl.tankDays)
// Its refills: the tracker's meter either side of each fuelling (the table),
// and for one machine the fuel burned in the shift it was for (fuel-refills.ts)
router.get('/factory-fuel/refills', requirePermission('fuel_filling:read'), validateQuery(factoryFuelRefillsQuerySchema), ctrl.factoryFuelRefills)
// Its Probe used column: each machine's fuel burned over its planned shifts,
// by its probe, with the hours run (fuel-shifts.ts)
router.get('/factory-fuel/shifts', requirePermission('fuel_filling:read'), validateQuery(factoryFuelQuerySchema), ctrl.factoryFuelShifts)
// The kept shift figures (fuel-befores) of a range, one quick read: the
// Monthly report's machinery against the work plan, a month at a time
router.get('/factory-fuel/kept', requirePermission('fuel_filling:read'), validateQuery(factoryFuelQuerySchema), ctrl.factoryFuelKept)
// Reports › Operations performance (Mufindi): the month's pump vouchers, plan
// headers, planned output, field records and work locations' fences
// (factory-ops.ts). A fuel report, so the fuel fillings' right.
router.get('/factory-ops', requirePermission('fuel_filling:read'), validateQuery(factoryFuelQuerySchema), ctrl.factoryOps)
// The same report's actual output: the daily output log (output-log.ts). Whoever
// runs the report reads it; only the Offgrid group saves it (user, 1 Jan 2027)
router.get('/output-log', requirePermission('fuel_filling:read'), validateQuery(factoryFuelQuerySchema), ctrl.outputLog)
router.post('/output-log', requirePermission('fuel_filling:read'), requireOutputLogEditor, validateBody(saveOutputLogSchema), ctrl.saveOutputLog)
// Reports › Daily Output: the day's planned units with what the trackers gave, where the Offgrid group fills in
// each one's output (daily-output.ts; user, 1 Jan 2027)
router.get('/daily-output', requirePermission('fuel_filling:read'), requireOutputLogEditor, validateQuery(dailyOutputQuerySchema), ctrl.dailyOutput)
router.put('/daily-output/:lineId', requirePermission('fuel_filling:read'), requireOutputLogEditor, validateBody(saveDailyOutputSchema), ctrl.saveDailyOutput)
// Fuel Metrics › Fuel Stock: FactorySuite's tanks, dips, deliveries, transfers and differences (operator, 24 Dec 2026)
router.get('/fuel-stock', requirePermission('fuel_filling:read'), validateQuery(factoryFuelQuerySchema), ctrl.fuelStock)
// Reports › Fuel › Fuelling Plan: one day's plans and requests against the
// pumps (fuelling-plan.ts), as figures and as the PDF
router.get('/fuelling-plan', requirePermission('fuel_filling:read'), validateQuery(fuellingPlanQuerySchema), ctrl.fuellingPlan)
router.get('/fuelling-plan.pdf', requirePermission('fuel_filling:read'), validateQuery(fuellingPlanQuerySchema), ctrl.fuellingPlanPdf)

// The Drivers page's Operators tab: who the work plans put on each machine. A
// people screen, so the drivers' right.
router.get('/factory-operators', requirePermission('driver:read'), validateQuery(factoryFuelQuerySchema), ctrl.factoryOperators)
router.get('/factory-supervisors', requirePermission('driver:read'), validateQuery(factoryFuelQuerySchema), ctrl.factorySupervisors)
// Work plan items that changed on days from..to (planner/work-plan-watch).
router.get('/work-plan-updates', requirePermission('fuel_filling:read'), validateQuery(factoryFuelQuerySchema), ctrl.workPlanUpdates)

// The Maintenance page's Plan submissions board: which departments sent
// tomorrow's work plan by 16:00. A Maintenance screen, so its right.
router.get('/plan-submissions', requirePermission('sensor:read'), validateQuery(planSubmissionsQuerySchema), ctrl.planSubmissions)

export default router
