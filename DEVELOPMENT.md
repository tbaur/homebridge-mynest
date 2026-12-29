# Development

User-facing install and options: [README.md](README.md). Full options, occupancy caveats, and troubleshooting: [docs/README-DETAILED.md](docs/README-DETAILED.md). Sign-in setup: [docs/AUTH.md](docs/AUTH.md). Wire-level notes: [docs/PROTOCOL.md](docs/PROTOCOL.md).

## Architecture

Two layers, meeting at the platform. Above it, accessories speak HomeKit. Below it, `api/` speaks Nest (REST + Observe) and knows nothing about HomeKit. The state layer between them is pure and fixture-testable.

| Area | Purpose |
| --- | --- |
| `src/platform.ts` | Discovery, accessory lifecycle, coalesced updates |
| `src/nest-signals.ts` | Which Nest conditions raise and clear each PagerDuty signal |
| `src/pagerduty-signals.ts` | Signal store writer, copied unchanged from homebridge-pagerduty's `docs/SIGNALS-AGENT.md` |
| `src/diagnostics/` | Opt-in health heartbeats and rollup (mirrors sibling plugins) |
| `src/api/google-auth.ts` | Google sign-in: cookies → Google OAuth token → Nest token, with cookie updates |
| `src/api/cookie-store.ts` | Saves the cookies Google updates, owner-only, across restarts |
| `src/api/session.ts` | Nest session (`GET /session`) from a Nest token |
| `src/api/rest.ts` | `app_launch` + `/v5/subscribe` |
| `src/api/observe.ts` | HTTP/2 Observe stream |
| `src/api/framing.ts` / `protobuf.ts` | Length-delimited frames and trait decode |
| `src/api/thermostat-write.ts` / `batch-update.ts` | Encode + POST Nest BatchUpdateState (setpoints and Eco Mode) |
| `src/api/thermostat-queue.ts` | The order in which changes to one thermostat reach Nest: one write on its way, one that waits, and what happens to one that was overtaken |
| `src/api/transport.ts` | Independent REST + Observe run loops (+ thermostat / Eco writes) |
| `src/api/alarm-feed.ts` | Pure rule for whether the REST Protect alarm feed is live (refresh and answer clocks) |
| `src/api/sign-in-refusals.ts` | How long to wait after a refused sign-in that can pass (Google's HTTP 403, a session answer that is not usable) |
| `src/api/observe-feed.ts` | Pure rule for whether what Observe said about a device is still current, kept per device |
| `src/api/circuit-breaker.ts` | Per-endpoint failure budget that parks a dead endpoint instead of hammering it |
| `src/api/http.ts` | Shared fetch plumbing: client deadlines, bounded bodies, error classification |
| `src/errors/` | Typed error hierarchy driving retry / breaker / fatal decisions |
| `src/utils/retry.ts` | Exponential backoff with jitter and abort support |
| `src/state/*` | Observe∪REST merge, Protect/thermostat/sensor readers |
| `src/state/global-eco-state.ts` | Pure reducer for what the house-wide Eco switch shows while a write waits for Nest |
| `src/accessories/thermostat.ts` | Thermostat + per-device Eco Mode switch |
| `src/accessories/global-eco.ts` | Optional house-wide Eco Mode switch (`exposeGlobalEcoSwitch`) |
| `src/accessories/*` | Other HomeKit accessories + HB2-safe `CharacteristicBinder` |
| `src/utils/sanitizers.ts` | Central secret redaction |
| `assets/protobuf/` | Vendored Nest schemas (Observe decode + thermostat write encode) + ObserveTraits blob |

## Design principles

- **Google account sign-in only.** The Issue Token URL is restricted to Google's issueToken endpoint, so the cookies go nowhere else. Sessions renew from the Nest token's expiry.
- **Observe ∪ REST.** Neither transport is a superset; thermostats are Observe-first; Observe-only Protects must appear.
- **Life-safety honesty.** No invented Protect all-clear or motion from unverified Observe fields.
- **No old reading passes for a current one.** Thermostats, Eco switches and temperature sensors throw `HapStatusError` from `onGet` when the feed is down, when the reconnect after an outage did not name the device, or when Nest has not reported yet, and so does every cached accessory that has no handler. Smoke, CO and occupancy do the same, and are marked inactive and faulted as well. A detected alarm never throws, because the accessory list turns a throw into HAP's default, which is a clear. Only a clear from a live REST feed ends it.
- **A write that did not happen throws.** HAP stores the value of an `onSet` that resolves and sends it to every other phone. Refused by a setting is `NOT_ALLOWED_IN_CURRENT_STATE`; everything else is `SERVICE_COMMUNICATION_FAILURE`.
- **HB2 update path.** Store getters; push with `updateValue(reader())` — never `getValue()`, never `updateValue(characteristic.value)`.
- **Dependency-light.** Runtime dependency is `protobufjs` only; `fetch` and `http2` are Node built-ins.
- **Dev-dependency hygiene.** An `overrides` entry pins transitive `js-yaml` to `^4.3.1` (GHSA-h67p-54hq-rp68 on 3.x via Jest coverage, and GHSA-5p4m-2wfm-xmqj on 4.x below 4.3.1). js-yaml 3 pulls `sprintf-js`, which has no patched release for CVE-2026-97058. It is dev-only and never shipped.
- **Babel stays on 7.** Jest's `babel-preset-current-node-syntax` 1.2.0 still depends on syntax plugins that peer `@babel/core` 7 only, so Babel 8 fails `npm ci`. Take it when that preset publishes plugins that accept Babel 8.
- **TypeScript stays on 6.0.3.** `ts-jest` 29 accepts `typescript` below 7. TypeScript 7.0 is out, and 7.1 is still a beta.
- **protobufjs stays on 7.6.6.** 8.8.1 throws `illegal tag: field number 0` on the framed Observe buffer this plugin decodes. 7.6.6 accepts that buffer.
- **Secrets never reach the log.** Cookies, tokens, Basic and Bearer headers, emails, and user ids are redacted.

## Local workflow

```bash
npm install
npm test        # jest + coverage gates
npm run typecheck  # type-checks tests as well as src
npm run build
npm run lint    # type-aware; needs a successful install
```

Live read-only check (requires `.env` with `NEST_ISSUE_TOKEN` and `NEST_COOKIES` — never commit it):

```bash
cp .env.example .env
npm run verify
```

`verify` drives compiled `dist/` against the live account and prints the merged inventory. It does not write setpoints. Treat its output as sensitive; prefer redacted paste into issues.

## Protocol notes

See [docs/PROTOCOL.md](docs/PROTOCOL.md) and [docs/AUTH.md](docs/AUTH.md). Arbitrary-looking constants in `src/settings.ts` are empirical; comments explain why they are what they are.

### Bumping the pinned Nest client identity

`USER_AGENT` (Chrome 77) and `WEB_APP_VERSION` are pinned because Nest's private backends check them. If production starts returning sustained HTTP 403s after a Nest edge change:

1. Capture a fresh session from the Nest web app and note the `User-Agent` / app version strings it sends.
2. Update the constants in `src/settings.ts` with a Conventional Commit explaining the Nest-side change.
3. Run `npm run verify` against a live account before merging.

Do not bump them casually — an incompatible schema version can change trait shapes this plugin cannot decode.

## Tests

Unit tests live under `tests/unit/` and use synthesized fixtures only — never live capture. Accessory tests run against real `hap-nodejs` services so the HB2 value-cache bug can actually reproduce.

Integration tests live under `tests/integration/` and exercise discovery / transport wiring against fixtures (no live account):

```bash
npm run test:integration
```
