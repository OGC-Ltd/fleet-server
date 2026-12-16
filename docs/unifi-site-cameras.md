# UniFi cameras on the gates, weighbridges and fuel pumps

Status: design; `providers/unifi` built and unit-tested, nothing deployed.
**Phase 0 part-measured against the real Sukari gate camera, 12 Dec 2026 —
§13. Two ladder steps measured, and both are far above the bitrate this
document was costed on.** What is built is in §12.
Scope: new fleet-server `providers/unifi` + `modules/site-camera`; new-ui site-plan
layer (`FleetMap.jsx`) and a camera card built from the `VehicleCamera.jsx` parts.
Related: [dashcam-alarms.md](dashcam-alarms.md), [dashcam-s3-archive.md](dashcam-s3-archive.md).

---

## 1. What is being asked for

Live video on the places the site plan already draws: the gate, the weighbridge,
the fuel station. Clicking a gate on the map opens a card of that gate's cameras
and starts their streams; closing it stops them. "Like VSS", in the operator's
words — and the card really is the same furniture. The transport underneath is
not.

**We store no video.** Protect (the UNVR/console) stays the system of record for
footage; we are a viewer. No S3 video bucket, no retention policy, and no POPIA
exposure for video on our side. Note this is the opposite of the telemetry
stance (`RETENTION_SWEEP_ENABLED=false`, keep everything) and deliberately so:
telemetry is small and analytical, video is large and is personal data.

## 2. Why this is not VSS

VSS costs us nothing because **our servers are never in the video path**:

```
browser ──wss://vss.controltech-ea.com:36301/stream──▶ VSS media server
browser ──/api/v1/.../camera──▶ camera.service ──▶ VSS   (metadata only)
```

`providers/vss/index.ts` `streamUrl()` returns a `wss://` URL on VSS's own host;
the browser connects there directly and decodes in a worker. fleet-server only
ever answers "which device, which channels, is it online".

UniFi cannot work that way. **Protect only exposes RTSPS, and no browser plays
RTSP.** Something must repackage it, so a relay has to exist. Everything below
is about keeping that relay cheap and keeping it off the app box.

## 3. Scale (settled with the operator, 12 Dec 2026)

| | |
|---|---|
| Cameras, all sites | **30 at most** |
| Concurrent streams | **~12** (about two 6-camera cards open at once) |
| Cameras per card | up to 6 (the main gate) |
| Sites | Nzoia, Kabras, Sukari to start |

These two numbers decide the architecture, so re-read this section before
changing anything below. An earlier 200-concurrent figure was withdrawn; the
design it implied (LL-HLS behind CloudFront) was dropped with it — see §9.

## 4. Target design

```
Three factory LANs            AWS af-south-1, ONE box (scaled up)      Browser
┌────────────────┐           ┌───────────────────────────────────┐
│ Nzoia console  │  IPsec    │  unifi-relay   go2rtc, on demand  │  WebRTC
│ Kabras console │◀═════════▶│     512m / 0.5 cpu                │◀────────▶ card
│ Sukari console │ S2S VPN   │  ─────────────────────────────────│
│   ≤30 cameras  │           │  server · report-worker ·         │ signed URL,
└────────────────┘           │  vss-worker · web · edge          │ camera list
                             │     ** NO VIDEO ** (but see       │  + stills
                             │        snapshots, below)          │
                             └───────────────────────────────────┘
```

**There is no "the" console.** Protect runs ON SITE, so this is three consoles,
three tunnels, three admin keys and three self-signed certificates — not one
server with three sites on it, the way VSS is. It is the single biggest
structural difference from `providers/vss`, which has one base URL, and it is
why configuration is keyed by site (§5a).

- **Reach:** the UniFi gateway terminates an IPsec site-to-site VPN to the VPC.
  No new hardware on the factory floor — the gateway already does this.
- **Relay:** a `unifi-relay` container in the existing stack (§4a), go2rtc,
  passthrough only (never transcode), sources connected **on
  demand**: go2rtc opens a camera when the first client asks and drops it when
  the last leaves, which is exactly the click-to-start behaviour wanted.
- **Server:** fleet-server returns the cameras for a site feature plus a
  short-lived signed URL. The RTSPS token never reaches the browser and no
  frames cross the app box.
- **Sub-stream, not main stream.** Resolution dominates every cost here.
  Concretely: `POST /v1/cameras/{id}/rtsps-stream` with `{"qualities":["low"]}`.
  Protect offers `high`, `medium`, `low` on every camera (and `package` where
  `hasPackageCamera`), and `low` is the one to pull.

### Snapshots are the one thing that does cross the app box

The "no video on the box" claim above is true of *video* and not of the stills
the card's tiles are made of. There is no snapshot in the RTSPS stream to take:
a still comes from Protect's own `GET /v1/cameras/{id}/snapshot`, which answers
`image/jpeg`, and reaching it means going through the tunnel — so the naive
path is browser → fleet-server → Protect.

Six tiles at ~0.5 fps and ~40 KB a frame is about **1 Mbps per open card**
through the API, 2 Mbps at the design's two cards. That is not fatal, but it is
not nothing either, and it lands on the process that already aborts daily
([[fleet-server-heap-crash]]). **Serve the stills from `unifi-relay`, not from
`server`** — go2rtc can produce a frame from a source it already holds, which
also means a tile and its stream come from one place and the API keeps its
promise of carrying no pixels. If the relay cannot, the proxy route must at
least be bounded: one in-flight snapshot per camera, a short cache, and never
`highQuality`.

Which brings up a trap: `highQuality=true` is an **error**, not a downgrade, on
cameras whose `featureFlags.supportFullHdSnapshot` is false — several G4/G5/G6
models. Operators meet it as "Camera does not support full HD snapshot". Read
the flag first; `providers/unifi` does.

## 4a. Scaling the box, and why co-location is safe

Decided 12 Dec 2026: **no new instance.** The relay runs as a container in the
existing stack and the box is scaled up to carry it.

**Memory is the binding constraint, not CPU.** `cpus:` is a CFS ceiling, so
overcommitting ceilings is normal and harmless; exceeding RAM is what gets a
process OOM-killed. Compose limits already total 4800 MB, and the relay adds
512 MB:

| instance | vCPU | RAM | limits as % of RAM | sustained CPU (T3 Standard) |
|---|---|---|---|---|
| t3.medium (was) | 2 | 3891 MB | **137% overcommit** | 20% — 24 credits/h |
| **t3.large ← DONE 12 Dec 2026** | 2 | 7936 MB | 67% | 30% — 36 credits/h |
| t3.xlarge | 4 | 15974 MB | 33% | 40% — 96 credits/h |
| m6i.large | 2 | 7936 MB | 67% | none — full 2 vCPU always |

**DONE: resized to t3.large** (operator, 12 Dec 2026), ~+$39/mo. The site came
back on the same build; the container limits were deliberately NOT raised at
the same time. It clears the
overcommit that exists today, which is worth doing whether or not cameras ever
ship.

**What the overcommit is and is not.** It does NOT explain the near-daily
`exit 134` aborts: those are a leak, heap growing ~20 MiB/h into V8's 1,120 MiB
ceiling *inside* a 2 GiB container, so the process dies far below its own cap
and more box RAM will not help (see [[fleet-server-heap-crash]] — the leak was
never located). The overcommit is a different, unrealised risk: if every
container ever claimed its limit at once, the kernel OOM-killer — not Docker —
picks the victim. Adding a relay to a box already at 137% is what makes that
worth fixing now.

**The extra RAM is headroom, not a licence to raise `--max-old-space-size`.**
The server's heap flag stays where it is.

Two things to check first:

- **Credit mode.** [ec2-devops-setup.md](ec2-devops-setup.md) chose Standard
  ("keep Standard to avoid surprise bills"), but T3 defaults to Unlimited. In
  Standard, exhausting credits throttles to baseline — at t3.medium that is 20%
  of 2 vCPU, and it shows up as a stuttering stream, not an alert.
- **Availability:** `aws ec2 describe-instance-type-offerings --region af-south-1`.
  Not every family is offered in Cape Town.

Images are **amd64 only** (`runs-on: ubuntu-latest`, no `platforms:` in
`.github/workflows/build-push-images.yml`), so Graviton is not an option without
changing the build.

### Resizing the box (t3.medium → t3.large)

A resize needs a **stop/start**, not a reboot — a few minutes of downtime, so
pick a quiet window.

- The box carries an **Elastic IP (13.244.125.1)**, so the public address
  survives. DNS, the GitHub `EC2_HOST` secrets and `pgadmin-fleet-prod.json`
  all stay valid. (Pre-26 Nov notes saying the hostname rerolls are stale.)
- Root is EBS, so nothing is lost on stop.
- Containers come back on their own: every service is `restart: unless-stopped`.

From CloudShell (`aws` is not installed on the laptop):

```sh
ID=i-xxxxxxxx                                  # the fleet-server box
aws ec2 stop-instances  --region af-south-1 --instance-ids "$ID"
aws ec2 wait instance-stopped --region af-south-1 --instance-ids "$ID"
aws ec2 modify-instance-attribute --region af-south-1 \
        --instance-id "$ID" --instance-type t3.large
aws ec2 start-instances --region af-south-1 --instance-ids "$ID"
aws ec2 wait instance-running --region af-south-1 --instance-ids "$ID"
```

Then check, on the box: the Elastic IP is still attached, `docker ps` shows the
whole stack, and the site answers. Raise the per-container limits only after
that, and only for the services that need it.

### Deploys will not drop live views

`fleet-deploy` recreates an explicit allowlist, not the whole stack:

```sh
SERVICES="server report-worker vss-worker"          # deploy/box/fleet-deploy:47
IMAGE="${REPO}:fleet-server-$1" compose up -d --no-deps $SERVICES   # :144
```

A `unifi-relay` service added to `docker-compose.prod.yml` and **left out of
`SERVICES`** is never touched by an app deploy. This was the main objection to
co-locating, and the tooling already answers it. Give it the same hard caps as
every other service (`mem_limit: 512m`, `cpus: 0.5`) so it can never starve the
API, and restart it deliberately when the relay itself changes.

## 5. Where it hangs in what exists

| Piece | Already there | What is new |
|---|---|---|
| Site features | `zone-taxonomy.ts` has `gate`, `weighing`, `fuel` | — |
| The points | 22 gates, 3 weighbridges, 3 pumps across 9 site plans | — |
| Map layer | `FleetMap.jsx` `SITE_GLYPH` draws them | a camera affordance on the glyph |
| The card | `VehicleCamera.jsx` + `useFloatingWindow` | 6 tiles instead of 2 channels |
| Events | `gate-log`, `weighments`, `fuel` modules | optional: camera id + timestamp |
| Pairing | — | `site_camera`: site + feature name → UniFi camera id (§5a) |

## 5a. How a camera is paired to a gate

**A gate on a site plan is not a geofence row, and the pairing key cannot
pretend it is.** An earlier draft of §5 said `geofence → camera id`; that is
wrong. The gates, weighbridges and pumps this feature hangs off are features in
a static GeoJSON asset — `new-ui/public/<site>-site.geojson`, copied to
`fleet-server/assets/site-plans/` — registered in `new-ui/src/lib/sitePlans.js`.
They are deliberately *not* in `geofences`, and `sitePlans.js` says why: rows
there are ENFORCED, so a display point is one flag away from raising violations
for trucks parked exactly where they belong, and the Wialon sync owns that table
by `external_id`, so hand-added rows last until the next sync disagrees.

So the key is the pair that already identifies a feature everywhere else,
including in the Logbook's stop names:

```
(site, featureName)  ->  one or more UniFi camera ids
     nzoia, "Nzoia Main Gate"
     nzoia, "Cane WB"
     kabras, "Fuel Pump"
```

`site` is the `SITE_PLANS` id, which is also the key `UNIFI_CONSOLES` uses, so
a pairing names its console implicitly. `featureName` is the GeoJSON
`properties.name` — the string an operator sees on the map.

Two consequences to design for rather than discover:

- **Names are the join, so a rename breaks a pairing.** They are stable in
  practice (the Logbook has leaned on them since Oct 2026) and Kabras already
  carries an `aliases` array for exactly this. A pairing whose feature no longer
  exists must surface as a named, fixable row, never be silently dropped.
- The server can **validate a pairing** against its own copy in
  `assets/site-plans/`, so a typo is caught when the pairing is made rather
  than when an operator clicks a gate and gets nothing.

Candidate features today, counted from the nine plans by
`properties.category`: **22 `gate`, 3 `weighing`, 3 `fuel` — 28 points.** Two
sites hold almost all of them: Kabras 10/1/1 and Nzoia 6/2/1. The other seven
plans carry a single gate each (Big Farm, Naitiri, Nyaondo, Oyani, Raiply,
Sukari — and Molo, a river, has none), so the first two sites are nearly the
whole feature.

## 6. The card: tiles that promote, not six live streams

**Do not run six live H.264 streams in one tab.** This is the only constraint in
the whole design that scale does not relieve — it is per viewer, so it is as
heavy at 12 concurrent as it would be at 200. Six simultaneous decoders will
make an ops-room machine work hard, and the tab becomes the bottleneck long
before the network does. VSS decodes in a worker *per channel*, and that is for
two channels.

Instead:

- the card shows **six snapshot tiles at ~0.5 fps** (Protect's snapshot endpoint);
- **clicking a tile promotes it** to a full live WebRTC stream;
- the browser decodes one stream at a time.

A six-up view is for scanning — "is anything happening at the gate" — and then
looking at one thing. This also means opening a card costs one stream rather
than six, so 12 concurrent streams serves roughly twelve people looking rather
than two.

Keep the `VehicleCamera.jsx` discipline: every state that is not video is a
sentence, never a spinner left running or a black rectangle. Both read as a
broken feed and send someone to go and check a camera that is fine.

## 7. Cost (af-south-1; aggregator rates, 12 Dec 2026 — verify on the AWS price list)

Egress is $0.154/GB direct from EC2. At 12 concurrent streams, 8 h × 22 days:

| a stream | 12 concurrent | GB/mo | egress | what it is |
|---|---|---|---|---|
| 0.4 Mbps | 4.8 Mbps | 371 | **$42** | what this doc assumed — **never measured** |
| **2.14 Mbps** | **25.6 Mbps** | **2,030** | **$313** | ← **measured `medium`**, 1280×720 |
| **4.89 Mbps** | **58.7 Mbps** | **4,647** | **$716** | ← **measured `high`**, 2688×1512 |

**Neither measured row is hypothetical** — both are the Sukari main gate as it
streams today (§13). The cheaper of the two is still **5.4× what this section
was costed on**, so the honest figure for the feature as designed is
**$313/mo, not $42**, until `low` is measured or the camera is reconfigured.

Peak matters for the uplink even though mean matters for the bill: measured
from packet timing, the medium stream peaks at **1.31× its mean**, so 30
distinct cameras need **84 Mbps** of headroom, not 64.

```
site-to-site VPN, 3 sites        $108/mo
box upgrade, t3.medium→t3.large  $ ~39/mo   (no new instance; §4a)
egress @0.4 Mbps                 $  42/mo
```

**The tunnel costs more than the video.** Even twelve streams running 24/7 at
full rate is about $569/mo, so the idle timeout below is hygiene, not a
financial rail. Site uplink is capped by *distinct cameras*, never by viewers,
because the relay pulls each camera once: ≤30 Mbps, and 9-12 Mbps in practice.

## 8. Guard rails

- **Sub-stream only, and enforced in code, not in a config file a hand can
  edit.** This is the load-bearing guard rail: measured, `high` is 4.89 Mbps
  and `medium` 2.14 Mbps against the 0.4 Mbps this was costed on (§13).
  `providers/unifi` defaults `rtspsUrl` to `low` for that reason, and the relay
  should refuse a source it cannot show came from a `low` request.
- **Cap the camera's frame rate, which is where the bytes actually are.**
  Measured, keyframes are only 12% of the medium stream's bytes; the other 88%
  is 30 fps of inter-frame content (§13a). Lengthening the GOP therefore saves
  almost nothing, and lowering fps saves a great deal. 30 fps is wrong for
  watching a gate. **This can only be done at the camera** — the stream has no
  droppable frames, so the relay cannot thin it without re-encoding (§13b).
- On-demand sources only; nothing streams until a card opens.
- **Drop the audio.** It is only 0.16 Mbps, so this is not about cost: a
  continuously audible microphone over a workplace is a materially bigger
  consent and POPIA question than the picture is, and nothing in the operator's
  ask needs sound.
- Idle timeout on an untouched card (a forgotten tab is the only way this gets
  expensive).
- Per-org concurrent cap, so one org cannot exhaust the relay.
- CloudWatch alarm on relay egress — the early warning that a guard rail broke.

## 9. Decisions, and what was rejected

| Decision | Why |
|---|---|
| Relay in AWS, not on site | Operator's call (12 Dec 2026). |
| **WebRTC, not LL-HLS + CloudFront** | The CDN was justified only by 200-viewer fan-out. At 12 concurrent it is inside the free tier either way, so a CDN would add an operational piece to save nothing and cost 2-5 s of latency. **If concurrency ever returns to the hundreds, revisit this first** — HLS segments cache, WebRTC is unicast per viewer. |
| **Relay as a container on the existing box, scaled up** | Operator's call (12 Dec 2026): no new instance. Capacity was never the objection — 4.8 Mbps and 12 sessions fit easily. The objection was that deploys restart the stack and kill live views, and `fleet-deploy`'s `SERVICES` allowlist answers it (§4a). The box must still be scaled: it sits at 137% of RAM once the relay is added. |
| Store nothing | Operator's call. Protect is the system of record. |
| Snapshot tiles that promote | Six live decoders per tab is a client problem no server choice fixes. |

## 10. Before Phase 0 — unconfirmed

1. ~~**A static public IP at each factory.** AWS's Customer Gateway needs one. A
   dynamic IP is a genuine blocker, not an inconvenience.~~ **Withdrawn — see
   §14.** This assumed AWS dialling in to the factory. The addresses actually
   supplied are private, so the relay goes at the factory and dials OUT, which
   needs no static address and no forwarded port. A dynamic IP at a factory
   stops being a blocker at all; this was the only hard stop on this list.
2. **The gateway model.** A UDM Pro/SE terminates IPsec site-to-site; a bare
   UNVR behind someone else's router may not. Also softened by §14: an
   outbound relay does not need the gateway to terminate anything, so this
   matters only if a site-to-site tunnel is wanted for its own reasons.
3. **The Integration API, and an admin API key per site** — there is no
   read-only key, and three consoles means three admin keys. The contracts in
   this document are read from Ubiquiti's docs for **Protect v7.3.70**
   (12 Dec 2026); the API arrived around 5.3, but the exact floor for key-only
   access is not something I could confirm from Ubiquiti, so treat the version
   on each console as a Phase 0 reading rather than a requirement met.
   Certificates matter as much as keys: a console is self-signed, so
   `providers/unifi` pins its CA or its SHA-256 fingerprint and will not talk
   to a console configured with neither. Re-issuing a console certificate
   therefore breaks the pairing until the pin is updated — that belongs in the
   runbook.
4. **Site uplink headroom** (needs ~12 Mbps up, 30 worst case).
5. Which cameras actually cover which gate/bridge/pump.

Credentials follow the VSS rule: RTSP tokens and the API key live in
fleet-server `.env` / SSM, never in git and never in chat. Protect rotates the
RTSP token on firmware update and on re-enable, so fetch it through the
Integration API rather than storing it as permanent config.

## 11. Build order

1. **Phase 0, a spike.** One site, one camera: stand up the VPN, confirm RTSPS
   is reachable from the VPC, measure real latency and bitrate. Go/no-go — every
   number above is an estimate until this runs.
2. Relay + signed URLs + `GET /organisations/:orgId/site-features/:id/cameras`.
3. `site_camera` pairing, and the camera affordance on the site-plan glyphs.
4. The card: snapshot tiles, promote-to-live.
5. The remaining sites; optionally carry a camera id + timestamp on gate-log,
   weighment and fuel events so an event can deep-link into Protect at that
   moment — still storing nothing.

## 12. Built so far (12 Dec 2026)

Nothing is deployed and no stream has ever run. What exists is the piece whose
shape does not depend on Phase 0's unknowns — the client for Protect's own API,
written against the documented contracts rather than a wrapper library:

| | |
|---|---|
| `src/providers/unifi/index.ts` | the register, RTSPS URLs, snapshots, pinned TLS |
| `src/config/env.ts` | `UNIFI_CONSOLES`, a validated per-site list |
| `tests/unit/unifi-provider.test.ts` | 18 tests, mocked console |

Decisions taken there, so they are not re-litigated in review:

- **No `rejectUnauthorized: false`.** A pin, or the console is treated as not
  configured. Over a tunnel the cert is the only thing identifying the console.
- **The RTSPS URL is never cached or logged.** It carries its own credential and
  Protect rotates it on firmware update and on re-enable.
- **The register is cached 5 minutes**, which sets how stale a camera's online
  state can be — so the card must still handle a source that will not open.
- **The register's parsing distrusts its own shape**: `name` is documented as an
  object and ships as a string, so both are read; rows without an `id` are
  dropped with a log line, because the symptom downstream is a missing tile.

Still untouched: the relay, `site_camera`, the route, the card. The next thing
to do is Phase 0 (§11), and it needs the five answers in §10.

## 13. Phase 0, part one: measured against a real camera (12 Dec 2026)

The operator put one real camera within reach — **Sukari main gate** — as a
username, a password, a console address and one RTSPS URL in fleet-server
`.env` (`RAI_SKR_*`). The factory LAN turned out to be reachable from the
operator's laptop, so the readings below are real rather than estimated. They
were taken with `ffprobe`/`ffmpeg` from the laptop, **not** from AWS: there is
still no tunnel, so these are camera-and-LAN numbers, not end-to-end ones.

Nothing was recorded. Two 20-second captures were written to a scratch
directory to weigh them and deleted in the same step.

### What the camera is

| | |
|---|---|
| Codec | H.264, **Main** profile |
| Resolution | **2688 × 1512** (4 MP) |
| Frame rate | 30 fps |
| Keyframe interval | **5.00 s** (150 frames), dead regular |
| Audio | **two** tracks, AAC and Opus |
| Transport | **`rtsps://` on 7441**, TLS, self-signed |

### The three readings that matter

**1. The main stream is 4.89 Mbps — twelve times the design's assumption.**
Measured over 20 s, video only; audio adds 0.16 Mbps on top. The cost model in
§7 was built on 0.4 Mbps a stream. One viewer on this camera for 8 h × 22 days
is 387 GB and $60 of egress on its own. Twelve concurrent would be **$716/mo**,
and thirty distinct cameras at this rate is **147 Mbps of site uplink**, which
no factory uplink here will carry.

This does not break the design — §4 already said sub-stream only — but it moves
that line from hygiene to the thing the whole feature rests on. **It also means
the 0.4 Mbps figure is still unverified**, because the URL supplied is the main
stream. Getting the `low` variant measured is the next thing to do, and until
it is, §7's cost case is an assumption with a known 12× downside.

**2. A viewer waits about 2.5 s for the first picture, and that is the camera's
doing, not the network's.** The keyframe interval is exactly 5.00 s, and no
player can show anything until an IDR arrives, so a viewer joining at a random
moment waits on average half a GOP — 2.5 s, up to 5 s. Time to first decoded
frame on a cold open measured 1.5 s (median of three) on the LAN, which is the
connect and handshake; the GOP wait is on top of that for a stream the relay is
not already holding.

**Shortening the GOP to 1–2 s on the camera cuts click-to-video by roughly
3 s** for a few percent more bitrate. That is the cheapest latency win
available here and it costs nothing in AWS. It is a change on the Protect side,
so it belongs in the operator's hands.

**3. The certificate pin is justified, not theoretical.** `rtsp://` on 7441
fails with "Invalid data found" — the port speaks TLS — and `rtsps://` fails
verification until it is told not to verify, confirming the console is
self-signed. `ffmpeg` needed `-tls_verify 0` to connect at all. That is exactly
the shortcut `providers/unifi` refuses (§4, §12): over a tunnel the certificate
is the only thing identifying the console, so the relay's source must pin it
too, and go2rtc's RTSP source must not be left on blanket "insecure".

### Two things the supplied credentials are not

- **They are CAMERA credentials** (operator, 12 Dec 2026), not console ones.
  That matters for the relay and not for the API: see §15.
- **A username and password are not an API key.** The Integration API
  (`/proxy/protect/integration/v1/...`, and all of `providers/unifi`) takes
  `X-API-Key` and nothing else; Protect's user login is a different, unofficial
  interface. So the register, the online state and the snapshots are still
  unreachable. The key is created in the console's integrations settings, and it
  is an admin key — there is no read-only one.
- **One RTSPS URL is not the ladder.** Each quality has its own token URL, and
  the one supplied is the main stream. The `low` URL can be pasted in the same
  way, or minted with `POST /v1/cameras/{id}/rtsps-stream`.

Which surfaces a fork worth recording, because it is a smaller first version
than §11 assumes:

| | with per-camera URLs pasted in | with an API key |
|---|---|---|
| Needs from the operator | one `low` URL per camera | one admin key per site |
| Camera list | typed by us | discovered |
| Online state | only "the source opened" | Protect's `state` |
| Snapshot tiles | **not possible** — stills come from the API | yes |
| Token rotation | **re-paste by hand** after a firmware update | fetched fresh |

The pasted-URL route gets live video on a gate without the Integration API at
all, and that is a real option for a first cut. It cannot give the snapshot
tiles of §6, so the card would start as one stream at a time rather than six
tiles that promote.

### Still not measured

The tunnel, and therefore everything end-to-end: AWS→site latency, the relay's
CPU under passthrough, WebRTC in a browser, and the sub-stream's actual
bitrate. The §10 blockers stand — in particular **a static public IP at each
factory**, which nothing here has tested.

## 13a. Phase 0, part two: the `medium` ladder step (12 Dec 2026)

The operator replaced `RAI_SKR_RTSP_URL` with the **`medium`** URL for the same
camera, so there are now two measured rungs. Same method, same laptop, still no
tunnel.

| | `high` | **`medium`** |
|---|---|---|
| Resolution | 2688 × 1512 | **1280 × 720** |
| Frame rate | 30 fps | 30 fps |
| Video bitrate | 4.89 Mbps | **2.14 Mbps** |
| Keyframe interval | 5.00 s | **2.00 s** |
| First picture waits | ~2.5 s | **~1.0 s** |

Measured three times at 20 s, 60 s and 30 s: 2.15, 2.17 and 2.14 Mbps. The mean
is solid.

**Dropping a rung buys latency as well as bandwidth, which was not expected.**
Protect ships `medium` with a 2 s keyframe interval against `high`'s 5 s, so
the average wait for a first picture falls from ~2.5 s to ~1.0 s for free. The
"shorten the GOP" recommendation in §13 therefore applies to `high` only — on
`medium` it is already done.

### Where the bytes really are, and it is not the keyframes

Read from packet timing over 30 s (900 packets):

| | |
|---|---|
| Keyframes | 15, averaging 59 KiB — **12% of all bytes** |
| Other frames | 885, averaging 7.6 KiB — **88% of all bytes** |
| Peak second | 2.80 Mbps, **1.31×** the mean |

This reverses the obvious optimisation. Only an eighth of the stream is
keyframes, so **lengthening the GOP would save almost nothing** and would cost
the latency the previous paragraph just gained. The 88% is 30 frames a second
of a mostly static yard.

**So the lever is frame rate, not resolution and not GOP.** 30 fps is a setting
for watching a sport, not a gate; 10–12 fps is ample for "is anything happening
at the gate", and it removes roughly two thirds of the frames. It will not
remove two thirds of the bytes — with more motion between frames each P-frame
grows — but it is the largest saving available, and like the ladder step it is
a Protect-side camera setting that costs nothing in AWS.

### Is 0.4 Mbps reachable?

Not on the ladder alone. Extrapolating the two measured rungs, `low` is
probably 640×360 and somewhere near 0.7–0.9 Mbps — **better than `medium` but
still not 0.4.** Reaching the figure this document was costed on needs `low`
**and** a frame-rate cap together. That is worth doing: at 0.8 Mbps the bill is
about $117/mo, and at 0.4 Mbps it is the original $42.

**What to do, in order of return:**

1. Cap the frame rate on the camera to 10–12 fps. Largest single saving, free.
2. Use `low`, not `medium`. Worth measuring — it is one more pasted URL.
3. Leave the GOP alone below `high`. It is already 2 s and only 12% of bytes.

### A correction to part one's burst figure

§13's companion measurement of burstiness, taken by watching the capture file
grow once a second, reported a peak of 1.9× the mean. That was wrong — it was
reading ffmpeg's write buffering, not the stream, which is why one sample read
0.00 Mbps. Measured from packet timestamps the real figure is **1.31×**. The
mean bitrates in both sections were never affected.

## 13b. Frame rate: the only lever, and it is at the camera (12 Dec 2026)

§13a identified frame rate as the saving worth having. This is where it can and
cannot be taken.

### The relay cannot thin the stream. Not at any price worth paying.

Read over 20 s of the medium stream, 600 frames:

| | |
|---|---|
| P-frames | **590 (98.3%)**, averaging 6.9 KiB — 87.8% of bytes |
| I-frames | 10 (1.7%), averaging 56.2 KiB — 12.2% of bytes |
| B-frames | **none** |
| Packets flagged discardable | **0 of 601** |

That is a flat `IPPPPP…` chain: every P-frame is predicted from the one
immediately before it, and nothing is marked droppable. **Discard any frame and
every frame after it is corrupt until the next keyframe** — so there is no
cheap thinning here. Lowering frame rate at the relay means a full decode and
re-encode, which §4 rules out, and rightly: 12 live streams of 720p on 2 vCPU
is not a thing a t3.large does while also serving the API.

Had the camera used B-frames or a hierarchical GOP there would have been a
free option. It does not. **So the frame rate is the camera's to change, or
nobody's.**

### The recording is very likely safe — and the proof is a number already taken

The worry was that fps is camera-wide, so capping it to save our bandwidth
would thin the footage Protect records and relies on as evidence. The
measurements say otherwise:

**`high` has a 5.00 s keyframe interval and `medium` has 2.00 s** (§13a). Two
rungs of the same camera, at the same instant, with different encoder
parameters. That is only possible if **each rung is independently encoded**
rather than being a scaled copy of one encode — and if the GOP is per-rung,
there is no reason fps would not be.

Third-party guides agree and place the controls at **Devices → the camera →
Settings → Recording Quality**, with independent fps on the high recording
channel and the lower viewing channels, and state that lowering medium or low
does not change what is recorded. **That part is not from Ubiquiti**, so it
wants confirming on the console rather than trusting — but it is consistent
with what the stream itself shows.

**A verification that costs nothing:** drop `medium` to 12 fps in the console,
then re-measure `medium` here and check on the Recording Quality page that the
high channel still reads 30 fps. If high is untouched, the lever is free to use.
If capping medium also caps high, **do not use it** — thinner evidence at the
main gate is not worth $100 a month.

### What it is worth

Modelled from the measured frame mix: at 12 fps the GOP stays 2 s so I-frame
cost is unchanged, and only the P-frames thin out — but each then spans 2.5×
more time and grows. That growth is the entire uncertainty:

| P-frame growth | bitrate | vs today | 12 concurrent |
|---|---|---|---|
| none (floor, unreal) | 0.88 Mbps | 41% | $129/mo |
| modest, 1.4× | 1.14 Mbps | 53% | $167/mo |
| **likely for a mostly static yard, 1.6×** | **1.27 Mbps** | **59%** | **$186/mo** |
| heavy motion, 2.0× | 1.53 Mbps | 72% | $224/mo |
| linear with time, 2.5× (ceiling) | 1.86 Mbps | 87% | $272/mo |

**Treat those as floors.** The same model run against today's settings predicts
1.90 Mbps where 2.14 was measured, so it is about 11% light — container and
RTSP overhead it does not account for. The realistic landing for 720p at 12 fps
is **1.3–1.5 Mbps, so roughly $190–220/mo** at 12 concurrent, against $313
today.

Stacking `low` on top of a frame-rate cap is what actually reaches the original
costing. If `low` is 640×360, H.264 does not scale linearly with pixel count,
so a quarter of the pixels is more like 0.45× the bits:

| | bitrate | 12 concurrent |
|---|---|---|
| `low` + 12 fps, realistic | ~0.6–0.7 Mbps | **~$95–110/mo** |
| `low` + 12 fps, favourable | ~0.4–0.5 Mbps | ~$60–70/mo |
| what §7 was costed on | 0.40 Mbps | $42/mo |

So the original business case is **reachable, but only with both changes and
some luck** — and $95–110/mo for the feature as designed is a fair number to
plan on.

### Order of work, revised

1. **Confirm fps is per-rung on the console.** Everything else depends on it,
   and it is a two-minute check on one page.
2. Cap the viewing rung to 10–12 fps. Largest single saving.
3. Measure `low`. One more pasted URL.
4. Leave the GOP alone below `high` — already 2 s, and only 12% of bytes.

### What these numbers are not

One gate, measured over seconds, at whatever the yard was doing at the time.
Three samples agreed closely (2.14–2.17 Mbps), so the camera is steady, but a
gate with trucks turning through it will sit higher than one standing empty,
and 29 other cameras have not been looked at. The bill scales with what is
being watched, so these figures are a planning basis, not a forecast.

## 14. The relay belongs at the factory, not in AWS (12 Dec 2026)

§4 drew the relay as a container beside the app on the AWS box, and §10 listed
"a static public IP at each factory" as a prerequisite for reaching the console
from there. Reading the credentials actually supplied for Sukari settles the
direction of that link, and it is the other way round.

Both addresses given are **RFC1918 private** — the console and the RTSPS host
are LAN addresses inside the factory. Production runs on a t3.large in
af-south-1. Nothing in AWS can route to a private factory address, with or
without a static public IP: a public IP at the gateway would still need a port
forwarded to the console, which puts a Protect console's admin surface on the
open internet. That is not a trade worth making for a camera tile.

So the relay goes **at the factory, beside the console**, and dials out:

```
  factory LAN                        │   AWS af-south-1
                                     │
  Protect console ──rtsps──► relay ──┼──► fleet-server ──► browser
  (private IP)               (go2rtc)│      (public)
                                     │
                            outbound only; no inbound port,
                            no public console, no static IP needed
```

What this changes, concretely:

- **§10's static-IP prerequisite is not a blocker.** An outbound connection
  needs no static address and no port forward. A dynamic IP at a factory stops
  mattering, which removes the one item on that list that was a hard stop.
- **The relay holds the API key and the RTSPS token, not fleet-server.** It is
  the only thing that can reach the console, so the credential belongs with it
  and never travels to AWS at all. `UNIFI_CONSOLES` then describes a console
  only where a tunnel genuinely exists.
- **Snapshots get further away.** §4's note that stills cross the app box still
  holds, but they now cross the relay as well: browser → fleet-server → relay →
  Protect. That is one more hop on the one path carrying picture bytes, which
  strengthens the rule that the card asks for a still on open and on a press,
  never on a timer.
- **One relay per factory, like one console per factory.** Nzoia, Kabras and
  Sukari each get their own; it is not a service that can be centralised.

### What was built this round (12 Dec 2026)

Server-side, against a console that is configured-but-absent, so the path is
complete the moment a key and a relay exist:

| Piece | Where | State |
|---|---|---|
| Pairing table | `prisma/schema.prisma` `SiteCamera`, migration `20261212120000_site_cameras` | additive, re-runnable, **not yet applied to RDS** |
| Service | `src/modules/site-camera/site-camera.service.ts` | built, 19 tests |
| Routes | `src/modules/site-camera/site-camera.routes.ts` | built, mounted on `orgBase` |
| Relay address | `UNIFI_RELAY_URL` in `config/env.ts` | optional; unset everywhere |
| API module | `new-ui/src/api/siteCameras.js` | built |
| The window | `new-ui/src/components/body/SiteCameraWindow.jsx` | built, stills only |
| The gate click | `FleetMap.jsx`, the site layer's `click` listener | wired |

Three decisions in there worth keeping:

1. **`streamUrl` is never an `rtsps://` URL.** It is null unless
   `UNIFI_RELAY_URL` is set, so a player is never handed a transport no browser
   speaks. Pinned by a test, and the test was checked by mutation: removing the
   guard fails it.
2. **One register read per plan, not one per pin.** `getSitePlanCameras` reads
   `/v1/cameras` once and joins; 28 survey points must not become 28 calls over
   a tunnel. Also pinned, also mutation-checked.
3. **No new permission.** Reading is on `map:layers` — if you may switch the
   plan on and see a gate, you may see what watches it — and pairing is on
   `organisation:update`. A dedicated `site:cameras` right is the better
   long-term answer, but the house pattern (FULL_ACCESS_RIGHTS, migration
   `20261114090000_iam_hidden_rules`) would grant it to every role row in the
   database, and that is a production write for a feature that is off. It
   should come with the relay, when the feature is actually visible.

The live-video branch of the window is **deliberately absent** rather than
written and untested: there is no relay to run it against, and an unexercised
player is how a feature looks finished and is not. `cam.streamUrl` is already
carried through the API for whoever adds it.

### Still blocked on

Unchanged by any of the above, and all of it is on the console side:

1. An **admin API key per site**. Without it the register, the online state and
   the stills are unreachable; a username and password cannot stand in.
2. Whether **fps is per rung or camera-wide** (§13b). If capping `medium` also
   caps `high`, the lever must not be used.
3. The **`low` URL**, to settle whether ~0.4 Mbps is reachable.
4. A **relay at each factory** — now known to be outbound-only, which makes it
   a smaller job than §4 implied.

## 15. The username and password are the camera's (12 Dec 2026)

Recorded because it changes which first cut is cheapest, and it was worth
asking about rather than assuming.

What it does **not** change, and these are the three that block the feature:

1. **The Integration API still cannot use them.** It takes `X-API-Key` and
   nothing else. A camera credential is not a console API key, so the register,
   the online state and the snapshot tiles of §6 remain unreachable. An admin
   key from the console's integrations settings is still the only way in.
2. **The addresses are still private.** §14 stands whatever the credentials
   are: the relay goes at the factory and dials out.
3. **The RTSPS URL does not need them.** Protect's stream URL carries its own
   token in the path — which is why §8 insists that URL never reaches a
   browser. Credentials are not what opens that stream.

What it **does** change: the relay has a second way to reach the picture.

| | through the console (RTSPS) | straight at the camera (RTSP) |
|---|---|---|
| Address | console, port 7441, TLS | camera, port 554 |
| Authenticated by | the token in the URL's path | these credentials |
| Token rotation | re-minted per open, or re-pasted | none to rotate |
| Needs the camera in | nothing special | standalone / RTSP mode |
| Survives a Protect upgrade | the URL may not | likely yes |

**The second column is no longer a question: §16 shows it already working.**
What follows was the test proposed before that came to light, and is kept only
because it is still how you would check a camera that has not been tried:

```
ffprobe -v error -rtsp_transport tcp -show_streams \
  "rtsp://<user>:<pass>@<camera-ip>:554/<stream>"
```

If it answers, the relay can be pointed at the camera and nothing has to be
re-pasted again. If it does not, the camera is managed by Protect and the
console route is the only one — which is the assumption everything above
already rests on, so nothing is lost by finding out.

Either way this is a **relay-side** question. Neither column reaches the
snapshot tiles, the register or the online state: those need the admin key, and
that is still item 1 on §14's blocked list.

## 16. How streaming is actually done (from working code, 12 Dec 2026)

`production/yolo-aquamist/app.py` has been running against these cameras —
including two at Sukari, `RAI-SKR-SUGAR-GO-DOWN-RS` and `-LS` — and it settles
by demonstration several things this document had been treating as open.

### The URL

```python
def get_unifi_url(ip, port=7447, token="", camera_id="",
                  username="", password="", use_srtp=False):
    protocol = "rtsps" if use_srtp else "rtsp"
    if use_srtp and port == 7447:
        port = 7441
    auth_part = f"{username}:{password}@" if username and password else ""
    path = token if token else camera_id
    url = f"{protocol}://{auth_part}{ip}:{port}/{path}"
    if use_srtp:
        url += "?enableSrtp"
    return url
```

So: `rtsp://<user>:<pass>@<ip>:<port>/<token>`, with `rtsps` on 7441 and
`?enableSrtp` for the encrypted form. The credentials are URL userinfo, not a
header. The camera actually in service there is configured on **port 554** with
the token in the path, so Protect is answering plain RTSP on the standard port
as well as on 7447.

### The three things this settles

1. **The token is STATIC.** It sits in that file as a string literal and that
   file has been running. It is not minted per session. This is the single most
   useful fact here: §8's warning that the stream URL "carries a token Protect
   rotates" is wrong as stated — the RTSP token is a per-camera-channel secret
   you enable in Protect, and it changes when you disable and re-enable RTSP for
   that channel, not on a timer and not per open.
2. **Video needs no Integration API key.** A token plus the camera credentials
   is the whole requirement. The API key buys the register, the online state and
   the snapshot tiles — the things in §6 — and nothing else. §13's table should
   be read with that correction: the "pasted URLs" column does not need
   re-pasting after firmware, only after someone toggles RTSP.
3. **TLS is not verified by anything in service.** GStreamer gets
   `tls-validation-flags=0`, FFmpeg gets `-tls_verify 0`. Our `providers/unifi`
   pins instead, which is the right call for an API client holding an admin key
   — but it does mean the relay and the API client trust the console on
   different terms, and that is deliberate rather than an oversight.

### How it opens the stream, in order

Worth copying, because the fallbacks are the interesting part:

| | Transport | Notes |
|---|---|---|
| 1 | OpenCV `VideoCapture(url)` | `CAP_PROP_BUFFERSIZE=1`, open 3 s, read 1 s |
| 2 | GStreamer, `rtsps://` only | `rtspsrc tls-validation-flags=0 latency=0 ! application/x-srtp ! srtpdec ! rtph264depay ! h264parse ! avdec_h264` |
| 3 | FFmpeg pipe | `-fflags nobuffer -flags low_delay -rtsp_transport tcp [-tls_verify 0]` |

Always **TCP**, never UDP. Always low/no buffering — the default buffers add
seconds of latency on a gate you are watching to decide something.

### What it does NOT settle, and this is the whole remaining gap

That app runs **on the factory LAN**. Every address it uses is private. It
proves the stream opens from a machine standing next to the console; it says
nothing about reaching it from a browser on the internet, which is the actual
problem §14 opened.

So the relay still has to bridge that, and the bridge is the unbuilt part:

```
  factory LAN                          │  AWS af-south-1        │  operator
                                       │                        │
  camera ──rtsp://<user>:<pw>@<ip>:554/<tok>─► relay ──?────────► browser
         (proven, this document)       │  (go2rtc)   ^          │
                                       │             │          │
                                  outbound only; the "?" is the piece
                                  nobody has built or chosen yet
```

Candidates for the `?`, none tested: a reverse tunnel from the relay to the
AWS box; go2rtc's WebRTC with a public TURN server; or the relay publishing to
something public and fleet-server proxying. The cost table in §7 already
assumes the bytes cross AWS, so proxying is priced in — it is the latency and
the moving parts that are unknown, not the bill.

### What changed in the code because of this

`site_cameras` gained `stream_name` (migration
`20261212160000_site_camera_stream_name`), and `camera_id` may now be empty. A
pairing can therefore be made from a relay stream alone, and
`modules/site-camera` asks for **video first**: a stream plus a configured relay
reads `live` with no Protect call at all, and a console that fails no longer
takes the picture down with it — it only removes the register, the state and
the still. The window plays `(<relay>)/api/stream.mp4?src=<name>` in a plain
`<video>` and falls back to the still when there is no relay.

The token itself is **not** stored in `site_cameras`. It is a credential, that
row is readable by anyone who may see the map, and the relay is the only thing
that needs it.

## 17. The relay reports its own address (15 Dec 2026)

The relay runs on the office laptop behind a Cloudflare **quick** tunnel. A quick
tunnel's address is random and changes whenever the tunnel restarts (a reboot,
a network drop it cannot ride out, Cloudflare recycling it). Until now each
change meant writing `UNIFI_RELAY_URL` to SSM and recreating the server
container (~40 s of 502s for everyone), by hand.

Now the laptop's keeper (`sukari-relay\keeper.ps1`) sends the address itself:

    PUT /api/v1/site-camera-relay   X-Relay-Token: <UNIFI_RELAY_TOKEN>   { "url": "https://<name>.trycloudflare.com" }
    GET /api/v1/site-camera-relay   (same header) -> the address handed out now

- It sends on start, on every new address, and hourly; a failed send is retried every minute.
- The server keeps it in Redis (`unifi:relay-url`, cache db 0), so every process
  and every restart has it, and reads it at most every 10 s per process. **No restart.**
- **A pushed address wins over `UNIFI_RELAY_URL`**, which is now only the
  fallback for a server never told. To hand control back to the environment,
  delete that Redis key.
- Only an https origin under `trycloudflare.com` or `raioperations.com` is
  accepted: it lands in every viewer's `<video src>`, so a leaked token must not
  be able to point the cameras somewhere else.
- `UNIFI_RELAY_TOKEN` (min 32 chars) lives in SSM; the laptop holds the same
  value in `sukari-relay\relay-token.txt`. Unset, the route answers 404.
  Stored once with `unifi-relay-token-cloudshell.sh`.

A named tunnel (a fixed `cams.raioperations.com`) would make the address stop
changing at all; it needs raioperations.com's DNS on Cloudflare, which is still
at Squarespace.
