/**
 * Filed reports through the app: the PDF arrives raw (application/pdf) past the 1 MB JSON limit,
 * the month and report come from the query, and a JSON body is not taken for a file.
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest'
import request from 'supertest'
import type { Express } from 'express'
import { TEST_ORG_ID } from '../helpers/factories.js'
import { authMock, authorizeMock } from '../helpers/auth-mock.js'

vi.mock('../../src/lib/prisma.js')
vi.mock('../../src/middleware/auth.ts', () => authMock())
vi.mock('../../src/middleware/authorize.ts', () => authorizeMock())
const s3 = vi.hoisted(() => ({ putFile: vi.fn(), removeFile: vi.fn(), fileUrl: vi.fn() }))
vi.mock('../../src/lib/uploads.js', async (orig) => ({ ...(await orig<typeof import('../../src/lib/uploads.js')>()), ...s3 }))

import { prismaMock } from '../helpers/prisma.mock.js'
import { buildApp } from '../helpers/app.js'

let app: Express
beforeAll(async () => { app = await buildApp() })
beforeEach(() => {
  s3.putFile.mockReset().mockImplementation(async (key: string, body: Buffer) => ({ key, size: body.length, type: 'application/pdf', sha256: 'abc' }))
  s3.fileUrl.mockReset().mockResolvedValue({ url: 'https://signed', expiresIn: 300 })
  prismaMock.reportFile.create.mockImplementation((async (a: { data: Record<string, unknown> }) => ({ id: 'f1', ...a.data })) as never)
})

const URL_ = `/api/v1/organisations/${TEST_ORG_ID}/report-files`
const query = 'kind=monthly2&period=2026-11&title=November%202026&fileName=Monthly%20report%20November%202026.pdf'

describe('POST /report-files', () => {
  it('keeps a PDF of several MB sent raw, under reports/monthly/<org>/<month>/', async () => {
    const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(3 * 1024 * 1024, 0x20)])
    const res = await request(app).post(`${URL_}?${query}`).set('content-type', 'application/pdf').send(pdf)
    expect(res.status).toBe(201)
    const [key, body] = s3.putFile.mock.calls[0]!
    expect(key).toMatch(new RegExp(`reports/monthly/${TEST_ORG_ID}/2026-11/\\d{8}-\\d{6}-[0-9a-f]{12}-Monthly_report_November_2026\\.pdf$`))
    expect((body as Buffer).length).toBe(pdf.length)
    expect(res.body.data).toMatchObject({ id: 'f1', period: '2026-11', fileSize: pdf.length })
  })

  it('refuses a month that is not one, and a JSON body, before anything is kept', async () => {
    const bad = await request(app).post(`${URL_}?kind=monthly2&period=November&fileName=a.pdf`).set('content-type', 'application/pdf').send(Buffer.from('%PDF-1.7'))
    expect(bad.status).toBe(400)
    const json = await request(app).post(`${URL_}?${query}`).send({ pdf: '%PDF-1.7' })
    expect(json.status).toBe(400)
    expect(s3.putFile).not.toHaveBeenCalled()
  })
})

describe('GET /report-files/:fileId/download', () => {
  it('answers with a short-lived link', async () => {
    prismaMock.reportFile.findFirst.mockResolvedValue({ fileKey: 'ndoo/reports/monthly/x.pdf', fileName: 'x.pdf' } as never)
    const res = await request(app).get(`${URL_}/f1/download`)
    expect(res.status).toBe(200)
    expect(res.body.data).toEqual({ fileName: 'x.pdf', url: 'https://signed', expiresIn: 300 })
  })
})
