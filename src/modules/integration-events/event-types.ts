/** Event types we publish to partners (integration-events). */
export const PROBE_ACCEPTED = 'event.probe.accepted'

/** Every type a subscription may ask for ('*' asks for all). */
export const EVENT_TYPES = [PROBE_ACCEPTED] as const
