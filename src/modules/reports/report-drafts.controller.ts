import type { RequestHandler } from 'express'
import { sendSuccess } from '../../core/response/response.js'
import * as service from './report-drafts.service.js'
import type { CreateDraftBody, ListDraftsQuery, UpdateDraftBody } from './report-drafts.schema.js'

const p = (req: Parameters<RequestHandler>[0], key: string) => req.params[key] as string
/** Who saved it: the signed-in user, never what the page says. */
const who = (req: Parameters<RequestHandler>[0]) => ({ id: req.user?.id ?? null, name: req.user?.fullName || req.user?.email || 'Unknown user' })

/** GET /organisations/:orgId/report-drafts?kind&period — the drafts, newest first, without their data. */
export const listDrafts: RequestHandler = async (req, res, next) => {
  try { sendSuccess(res, await service.listDrafts(p(req, 'orgId'), req.query as unknown as ListDraftsQuery)) } catch (err) { next(err) }
}

/** GET …/report-drafts/:draftId — one draft with its data. */
export const getDraft: RequestHandler = async (req, res, next) => {
  try { sendSuccess(res, await service.getDraft(p(req, 'orgId'), p(req, 'draftId'))) } catch (err) { next(err) }
}

/** POST …/report-drafts — a new draft. */
export const createDraft: RequestHandler = async (req, res, next) => {
  try { sendSuccess(res, await service.createDraft(p(req, 'orgId'), req.body as CreateDraftBody, who(req)), 201) } catch (err) { next(err) }
}

/** PUT …/report-drafts/:draftId — save over a draft. */
export const updateDraft: RequestHandler = async (req, res, next) => {
  try { sendSuccess(res, await service.updateDraft(p(req, 'orgId'), p(req, 'draftId'), req.body as UpdateDraftBody, who(req))) } catch (err) { next(err) }
}

/** DELETE …/report-drafts/:draftId */
export const deleteDraft: RequestHandler = async (req, res, next) => {
  try { await service.deleteDraft(p(req, 'orgId'), p(req, 'draftId')); sendSuccess(res, { deleted: true }) } catch (err) { next(err) }
}
