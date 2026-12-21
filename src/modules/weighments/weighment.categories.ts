/**
 * The two cane categories.
 *
 * Every cane figure — the bridge cards, yard balances, analytics, the gate
 * log, the reports — reads only these, so an OTHER_WEIGHMENT ticket (sugar,
 * molasses, diesel …) appears in the ticket list and nowhere else (operator,
 * 21 Dec 2026: "they should not affect sugar and yard balances"; their own
 * card comes later).
 *
 * A file of its own so a reader can import it without the ingest.
 */
import type { WeighmentCategory } from '../../../generated/prisma/client.js'

export const CANE_CATEGORIES: WeighmentCategory[] = ['CANE_DELIVERY', 'CANE_TRANSFER']
