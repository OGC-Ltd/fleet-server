/** Event types we publish to partners (integration-events). */
/** A technician accepted a flagged sensor job. FactorySuite acknowledges receipt only. */
export const PROBE_ACCEPTED = 'event.probe.accepted'
/** The technician decided remote or physical. FactorySuite opens its job card now. */
export const PROBE_ASSESSED = 'event.probe.assessed'
/** A technician was assigned to the job; technician.email is who FactorySuite's card goes to. */
export const PROBE_TECHNICIAN_ASSIGNED = 'event.probe.technician_assigned'
/** The Control Room verified the repair: passed (the unit is fixed) or failed (back to fixing). */
export const PROBE_VERIFIED = 'event.probe.verified'

/** Every type a subscription may ask for ('*' asks for all). */
export const EVENT_TYPES = [PROBE_ACCEPTED, PROBE_ASSESSED, PROBE_TECHNICIAN_ASSIGNED, PROBE_VERIFIED] as const
