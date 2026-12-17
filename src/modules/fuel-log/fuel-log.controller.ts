import type { RequestHandler } from 'express'
import { sendSuccess } from '../../core/response/response.js'
import * as service from './fuel-log.service.js'
import type { SaveFuelLog } from './fuel-log.schema.js'

const org = (req: Parameters<RequestHandler>[0]) => req.params.orgId as string
const actor = (req: Parameters<RequestHandler>[0]): service.Actor => ({
  id: req.user?.id ?? null,
  name: req.user?.fullName || req.user?.email || null,
})

export const get: RequestHandler = async (req, res, next) => {
  try { sendSuccess(res, await service.current(org(req))) } catch (err) { next(err) }
}

export const save: RequestHandler = async (req, res, next) => {
  try { sendSuccess(res, await service.save(org(req), actor(req), req.body as SaveFuelLog), 201) } catch (err) { next(err) }
}

export const file: RequestHandler = async (req, res, next) => {
  try { sendSuccess(res, await service.fileLink(org(req), req.params.id as string)) } catch (err) { next(err) }
}
