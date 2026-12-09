/**
 * Which organisation a FactorySuite alert goes to.
 *
 * Mufindi Paper Mills is Kasulu's mill but not in FACTORIES (no gate coordinate
 * or cargo for it), so until 9 Dec 2026 every alert it pushed was dropped as
 * "Provider alert for an unmapped factory". Alerts now route by the alert table;
 * dispatches, movements and sales still route by plate, then FACTORIES only.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../src/lib/prisma.js')
vi.mock('../../src/lib/event-bus.js', () => ({ eventBus: { publish: vi.fn() } }))

import { prismaMock } from '../helpers/prisma.mock.js'
import { eventBus } from '../../src/lib/event-bus.js'
import { logger } from '../../src/lib/logger.js'
import { ingestAlerts } from '../../src/modules/webhooks/raifactorysuite-alerts.service.js'
import { ALERT_FACTORY_TO_ORG, FACTORY_TO_ORG, resolveAlertOrgId, resolveOrgId } from '../../src/modules/webhooks/factory-map.js'
import { MACHINE_FACTORY_TO_ORG } from '../../src/providers/raifactorysuite/raifactorysuite.machine-sync.js'

const ORGS: Record<string, string> = { KASULU: 'org_kasulu', SUKARI: 'org_sukari', WESTSUGAR: 'org_ws' }

beforeEach(() => {
  vi.mocked(eventBus.publish).mockClear()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  prismaMock.organisation.findUnique.mockImplementation((async (args: any) => {
    const id = ORGS[args.where.code]
    return id ? { id } : null
  }) as never)
  prismaMock.providerAlert.findUnique.mockResolvedValue(null as never)
  prismaMock.vehicle.findFirst.mockResolvedValue(null as never)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  prismaMock.providerAlert.create.mockImplementation((async (args: any) => ({ id: 'row_1', ...args.data })) as never)
})

const alert = (factoryCode: string, id = 'fs_alert_1') => ({
  id, factoryCode, type: 'TRACTOR_OVERDUE', message: 'Tractor MTR-10 is past its expected return',
})

describe('a Mufindi Paper Mills alert', () => {
  it('is stored under Kasulu and put on its live feed', async () => {
    const warn = vi.spyOn(logger, 'warn')
    const result = await ingestAlerts([alert('MUFINDI PAPER MILLS')], 'webhook')

    expect(result).toEqual({ created: 1, updated: 0, skipped: 0 })
    const data = prismaMock.providerAlert.create.mock.calls[0]![0]!.data
    expect(data).toMatchObject({ organisationId: 'org_kasulu', externalId: 'fs_alert_1', type: 'TRACTOR_OVERDUE', severity: 'warning' })
    expect(eventBus.publish).toHaveBeenCalledWith('provider:alert', expect.objectContaining({ orgId: 'org_kasulu' }))
    expect(warn).not.toHaveBeenCalledWith(expect.anything(), 'Provider alert for an unmapped factory — skipped')
    warn.mockRestore()
  })
})

describe('alert routing', () => {
  it('still skips a factory nobody operates, with the warning', async () => {
    const warn = vi.spyOn(logger, 'warn')
    const result = await ingestAlerts([alert('SANDBOX', 'fs_alert_2')], 'webhook')
    expect(result).toEqual({ created: 0, updated: 0, skipped: 1 })
    expect(prismaMock.providerAlert.create).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith({ factoryCode: 'SANDBOX', alertId: 'fs_alert_2' }, 'Provider alert for an unmapped factory — skipped')
    warn.mockRestore()
  })

  it('keeps the sugar factories where they were', async () => {
    expect(await resolveAlertOrgId('NDHIWA')).toBe('org_sukari')
    expect(await resolveAlertOrgId('NAITIRI')).toBe('org_ws')
  })

  it('covers every factory on the machine register, and every factory in FACTORIES', () => {
    for (const [code, org] of Object.entries({ ...MACHINE_FACTORY_TO_ORG, ...FACTORY_TO_ORG })) {
      expect(ALERT_FACTORY_TO_ORG[code]).toBe(org)
    }
  })
})

describe('event routing', () => {
  it('is unchanged: a unit we do not hold at Mufindi has no operator to fall back to', async () => {
    expect(await resolveOrgId('MUFINDI PAPER MILLS')).toBeNull()
    expect(await resolveOrgId('NDHIWA')).toBe('org_sukari')
  })
})
