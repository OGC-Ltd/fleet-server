import { z } from 'zod'

const text = (max: number) => z.string().trim().max(max)
const count = z.number().int().min(0).max(100_000)

function isFuelDay(value: string) {
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!match) return false
  const [, yearText, monthText, dayText] = match
  const year = Number(yearText), month = Number(monthText), day = Number(dayText)
  if (year < 2015 || year > 2100) return false
  const date = new Date(Date.UTC(year, month - 1, day))
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}

export const fuelLogRowSchema = z.object({
  day: z.string().refine(isFuelDay, 'Fuel log day must be between 2015 and 2100'),
  plateKey: z.string().regex(/^[A-Z0-9]{2,32}$/),
  litres: z.number().finite().min(0).max(1_000_000),
}).strip()

export const fuelLogRowsSchema = z.array(fuelLogRowSchema).min(1).max(100_000)

const sheetSchema = z.object({
  name: text(120),
  status: z.enum(['read', 'skipped']),
  read: count,
  skipped: count,
  reason: text(200).optional(),
}).strip()

export const saveFuelLogSchema = z.object({
  fileName: text(200).min(1),
  file: z.string().min(10).max(21_000_000),
  rows: fuelLogRowsSchema,
  read: count.min(1),
  skipped: z.object({
    noDate: count,
    outOfRange: count,
    noLitres: count,
    noUnit: count,
    sheets: z.number().int().min(0).max(100),
  }).strip(),
  sheets: z.array(sheetSchema).min(1).max(100),
}).strip().superRefine((body, ctx) => {
  if (body.read !== body.rows.length) {
    ctx.addIssue({ code: 'custom', path: ['read'], message: 'Read count must match the parsed rows' })
  }
})

export type SaveFuelLog = z.infer<typeof saveFuelLogSchema>
export type FuelLogRowInput = z.infer<typeof fuelLogRowSchema>
