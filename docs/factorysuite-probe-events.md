# Sensor and tracker jobs between Logistics and FactorySuite: accepted, assessed, verified

**Status:** built on `feat/probe-accepted-event`, 2026-12-17. Changed 2026-12-18 (`feat/probe-assessment-events`): the job card
is opened on the assessment, not on acceptance, and the verification is sent too. Changed 2026-12-21
(`feat/assessment-technician`): the technician our support team assigns is `technician`, and the assignment is its own event. Code is in `src/modules/integration-events/` and
`src/modules/repairs/factorysuite-workshop.sync.ts`.

## The loop

```
Operator ──flag──▶ Logistics            (a fuel probe, sensor, tracker or GPS fault: one ControlTech job, one RT- ticket)
ControlTech technician ──accept──▶ Logistics   (claim from the queue, or accept an assignment)
Logistics ──event.probe.accepted──▶ FactorySuite          push (signed POST) and/or pull (GET feed)
FactorySuite ──event.probe.acknowledged {eventId}──▶ Logistics          received; no job card yet
Technician decides remote or physical ──▶ Logistics
Logistics ──event.probe.assessed {assessment.path}──▶ FactorySuite
FactorySuite opens the job card ──event.probe.acknowledged {eventId, jobCardNumber}──▶ Logistics   links the card
FactorySuite ──jobcard.* / event.sensor.job.card──▶ Logistics   the ticket follows the card
Support team assigns a technician (at the assessment, or Assign a technician) ──▶ Logistics
Logistics ──event.probe.technician_assigned {technician.email}──▶ FactorySuite   the card goes to that person
Card RELEASED ──▶ ticket "completed" ──▶ Control Room verifies (accept = fixed, Fuel Audit closes)
Logistics ──event.probe.verified {verification.result: passed | failed}──▶ FactorySuite
```

What we send:
- An event is published when a technician accepts a **ControlTech job with a fuel-probe, sensor, tracker or GPS fault**. Ignition and mechanical faults publish nothing.
- It is published once per technician. If the job is rejected and a different technician accepts it, it is published again.
- `event.probe.assessed` is published each time the technician decides the path (remote, or physical, including "remote fix not possible"), and `event.probe.verified` each time the Control Room verifies. Both only for a ticket that had an `event.probe.accepted`, and both carry the same fields plus an `assessment` or `verification` section.
- `event.probe.technician_assigned` is published each time a technician is assigned or changed, for a ticket that had an `event.probe.accepted`. It carries the same fields plus an `assignment` section (`assignedBy`, `assignedAt`).
- **`technician`** (FactorySuite's request, 2026-12-21) is the technician assigned to the job, once one is, so `technician.email` is who the job card goes to. It is usually one of FactorySuite's own sensor technicians, read from `GET /sensor-technicians?factoryCode=…`; then `technician.id` is FactorySuite's id and `source` is `factorysuite`. It can also be one of our accounts (`account`), or a typed name with no email (`named`). Until someone is assigned, it names whoever accepted the job, with `assigned: false`.
- **`supportTechnician`** always names whoever on our support team accepted the job.
- A subscription that lists its events by name must add `event.probe.technician_assigned` to receive it; `["*"]` already does.
- Each event is written to `integration_events` before anything is sent, so nothing is lost if FactorySuite is down.

## 1 · What FactorySuite receives

### Push: FactorySuite subscribes itself

Nothing is configured on our side. FactorySuite registers where it wants our events, using the same secret it already
sends on its webhooks to us (`X-Webhook-Secret`, or an `X-Signature` HMAC of the body):

```
POST https://logistics.raioperations.com/webhook/subscriptions
{ "url": "https://factorysuite.org/…/logistics-events", "events": ["event.probe.accepted"], "name": "FactorySuite" }

201 → { "data": { "id": "…", "url": "…", "events": [...], "active": true,
                  "secret": "whsec_…",  ← returned ONCE; keep it
                  "signature": "X-Signature: sha256=<hex HMAC-SHA256 of the raw body, keyed with secret>" } }
```

| Call | Does |
| --- | --- |
| `GET /webhook/subscriptions` | lists their subscriptions, with how many deliveries are waiting (never the secret) |
| `PATCH /webhook/subscriptions/:id` | `{ url?, events?, name?, active?, rotateSecret? }`. `rotateSecret: true` returns a new secret once. `active: false` pauses it, and what was waiting is not sent. |
| `DELETE /webhook/subscriptions/:id` | stops it |

Rules for subscriptions:
- **`events`:** `"*"` (the default) or a list of types. Today the only type is `event.probe.accepted`.
- **`url`:** must be https and a public address, with no credentials in it. Redirects are not followed.
- **Several subscriptions:** each gets its own copy of every event.
- **Start point:** a subscription receives events recorded after it was made. The pull feed has the history.

Each event is then POSTed to every subscription that wants it:

```
POST <their url>
Content-Type: application/json
X-Event-Id: 3f0c…            (our eventId; drop a repeat you have already processed)
X-Event-Type: event.probe.accepted
X-Subscription-Id: …
X-Signature: sha256=<hex HMAC-SHA256 of the exact body, keyed with the subscription's secret>
```

- **Delivery:** answer with any 2xx within 10 s.
- **Retries:** any other answer, or no answer, is retried after 30 s, then 60 s, then 2 min, and so on, capped at 1 h between tries.
- **Giving up:** we stop retrying after 3 days. The event stays on the pull feed.
- A 2xx means the event was **delivered**. It does not mean it was **acknowledged**; see §2.

### Pull

```
GET https://logistics.raioperations.com/webhook/events?after=<seq>&limit=100[&type=event.probe.accepted]
X-Webhook-Secret: <the same secret FactorySuite uses on its webhooks to us>
```

The response looks like this:

```json
{ "data": {
    "events": [ { "seq": "41", "eventId": "3f0c…", "event": "event.probe.accepted",
                  "createdAt": "…", "acknowledged": false, "jobCardNumber": null, "data": { …payload… } } ],
    "next": "41", "more": false } }
```

- Keep `next` and pass it as `after` on the next call.
- Events come oldest first, and `seq` never goes backwards.
- FactorySuite can use push, pull or both. Using both is safe: the `eventId` is the same either way.

### The payload (`version: 1`)

```json
{
  "version": 1,
  "eventId": "3f0c…", "event": "event.probe.accepted", "occurredAt": "2026-12-17T09:00:00.000Z",
  "organisation": { "id": "…", "code": "KASULU", "name": "…" },
  "ticket": {
    "number": "RT-2026-00123", "issuedAt": "…", "jobId": "…", "stage": "forwarded",
    "faultCategories": ["fuel_probe"], "suspectedFault": "Probe reads zero since Monday",
    "flaggedAt": "…", "flaggedBy": { "id": "…", "name": "…" }, "forwardedAt": "…"
  },
  "vehicle": {
    "id": "…", "plate": "KDA 001A", "name": "MTR-14", "type": "TRACTOR", "model": null,
    "trackerUnitId": "wialon:27192058", "tankCapacityLitres": 300,
    "machine": { "id": "…", "reference": "MTR-14", "name": "…" }
  },
  "sensor": {
    "sensors": [ { "id": "7", "name": "Fuel level", "type": "fuel level", "parameter": "io_270",
                   "calibrationPoints": 12, "calibratedMaxLitres": 300 } ],
    "lastFuelLevelAt": "…",
    "fault": { "id": "…", "kind": "…", "severity": "…", "startedAt": "…", "lastSeenAt": "…", "detail": "…" },
    "openFaults": [ … ]
  },
  "technician": { "id": "…", "name": "…", "email": "…", "phone": "…", "employeeId": "…", "acceptedAt": "…",
                  "source": "factorysuite | account | named", "assigned": true },
  "supportTechnician": { "id": "…", "name": "…", "email": "…", "phone": "…", "employeeId": "…", "acceptedAt": "…" }
}
```

- **`vehicle.machine`:** FactorySuite's own machine register entry, where we hold one (Mufindi today). It is `null` otherwise.

## 2 · The acknowledgement FactorySuite sends back

FactorySuite sends it on its existing webhook, `POST /webhook/rai`, signed or carrying a secret as today:

```json
{ "event": "event.probe.acknowledged",
  "data": { "eventId": "3f0c…", "ticketNumber": "RT-2026-00123",
            "jobCardNumber": "MUFINDI PAPER MILLS-JC-2026-0412", "receivedAt": "…" } }
```

- **`eventId` or `ticketNumber`:** at least one is required.
- **`event.probe.accepted`:** acknowledge receipt only, with no card number. Do not open a job card yet.
- **`event.probe.assessed`:** open the job card, then acknowledge this event with its **`jobCardNumber`**. That is what links FactorySuite's card to our ticket.
- **`event.probe.verified`:** acknowledging it is optional.
- **Card numbers:** both `…-JC-2026-0412` and `JC-2026-0412` are accepted.
- **Fallback link:** a card that has our `RT-…` ticket number anywhere in it (fault, diagnosis, reference) is linked even without an acknowledgement.
- **On the ticket:** the trail shows "FactorySuite acknowledged the accepted job", then "FactorySuite acknowledged the assessment and opened job card JC-2026-0412".

## 3 · The job card's progress on our ticket

- **Events:** `jobcard.*` (and the names `event.sensor.job.card`, `sensor.job.card.*`, `sensorjobcard.*`) make us re-read `/workshop/job-cards` straight away. Otherwise the 5-minute reconcile reads it. The card in the feed is what we act on, not the webhook payload.
- **Our ticket:** a linked card **keeps our ticket number and the ControlTech queue**.

| Card | Our ticket |
| --- | --- |
| opened / checked in | `in_workshop`: "Job card JC-… opened in FactorySuite" |
| repair started, parts received | `fixing` |
| AWAITING_PARTS / parts requested | `spare_outsourced` |
| RELEASED / CLOSED | `completed`: "Resolved in FactorySuite, awaiting Control Room verification" |
| CANCELLED | the ticket stays open, with a note, for the Control Room to decide |

- **Verification:** the Control Room's verify accepts the job (fixed, Fuel Audit cases close) or rejects it (back to fixing). FactorySuite gets `event.probe.verified` with `result: "passed"` or `"failed"`; on failed, the card's further progress moves the ticket again.
- **Duplicate job:** if a card is read before its acknowledgement, it may raise a job of its own. That duplicate is voided into our ticket once the card is linked.

## 4 · Settings

There are none to set per partner: FactorySuite subscribes itself (§1) or pulls.

| Key | Use |
| --- | --- |
| `FACTORY_SUITE_HOOK` / `WORK_PLANNER_HOOK` | already set. They authenticate FactorySuite's subscribe calls, the pull feed and the acknowledgement. |
| `INTEGRATION_EVENTS_PUSH_MS` | optional: how often the push loop runs (default 30 s; it also runs at once after an accept). |

**Before deploying:** apply migration `20261217180000_integration_events` (it creates `integration_events`,
`event_subscriptions` and `event_deliveries`). Deploys do not run migrations.
