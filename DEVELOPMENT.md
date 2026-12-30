# Development

The [README.md](README.md) has the user's install steps and options. [docs/README-DETAILED.md](docs/README-DETAILED.md) has all options, the limits of occupancy, and troubleshooting. [docs/AUTH.md](docs/AUTH.md) covers the sign-in, and [docs/PROTOCOL.md](docs/PROTOCOL.md) what goes over the wire.

## Architecture

There are two layers, and they meet at the platform. Above it, the accessories talk to HomeKit. Below it, `api/` talks to Nest (REST + Observe) and knows nothing about HomeKit. The state layer between them only calculates, so you can test it with fixtures.

| Area | Purpose |
| --- | --- |
| `src/platform.ts` | Discovery, the life of each accessory, and grouping updates that come close together |
| `src/nest-signals.ts` | Which Nest conditions raise and clear each PagerDuty signal |
| `src/pagerduty-signals.ts` | The signal store writer, copied unchanged from homebridge-pagerduty's `docs/SIGNALS-AGENT.md` |
| `src/diagnostics/` | The optional health lines, and how health is worked out (the same way as in the sibling plugins) |
| `src/api/google-auth.ts` | Google sign-in: cookies → Google OAuth token → Nest token, with cookie updates |
| `src/api/cookie-store.ts` | Saves the cookies that Google updates, so they survive a restart. Only the owner can read the file |
| `src/api/session.ts` | Opens a Nest session (`GET /session`) with a Nest token |
| `src/api/rest.ts` | `app_launch` + `/v5/subscribe` |
| `src/api/observe.ts` | The HTTP/2 Observe stream |
| `src/api/framing.ts` / `protobuf.ts` | Splits the stream into length-delimited frames, and decodes the traits |
| `src/api/thermostat-write.ts` / `batch-update.ts` | Encodes and sends Nest BatchUpdateState (setpoints and Eco Mode) |
| `src/api/thermostat-queue.ts` | The order in which changes to one thermostat reach Nest: one write on its way, one that waits, and what happens to one that was overtaken |
| `src/api/transport.ts` | Runs the REST and Observe loops independently, and sends thermostat and Eco writes |
| `src/api/alarm-feed.ts` | Decides whether the REST Protect alarm feed is live, from when it was last refreshed and last answered. Only calculates |
| `src/api/sign-in-refusals.ts` | How long to wait after a refused sign-in that can pass (Google's HTTP 403, or a session answer that isn't usable) |
| `src/api/observe-feed.ts` | Decides for each device whether its last data from Observe is still current. Only calculates |
| `src/api/circuit-breaker.ts` | Counts failures for each endpoint, and pauses a dead one instead of hammering it |
| `src/api/http.ts` | What every fetch shares: client deadlines, size limits for the body, and sorting errors into types |
| `src/errors/` | The error types that decide between a retry, the breaker, and a stop |
| `src/utils/retry.ts` | Retries with exponential backoff and jitter, and can be aborted |
| `src/state/*` | Merges Observe ∪ REST, and reads Protects, thermostats and sensors |
| `src/state/global-eco-state.ts` | What the whole-house Eco switch shows while a write waits for Nest. Only calculates |
| `src/accessories/thermostat.ts` | The thermostat, and its own Eco Mode switch |
| `src/accessories/global-eco.ts` | The optional Eco Mode switch for the whole house (`exposeGlobalEcoSwitch`) |
| `src/accessories/*` | The other HomeKit accessories, and the `CharacteristicBinder` that's safe on Homebridge 2 |
| `src/utils/sanitizers.ts` | The one place that redacts secrets |
| `assets/protobuf/` | Copies of the Nest schemas (to decode Observe and encode thermostat writes), and the ObserveTraits blob |

## Design principles

- **Google account sign-in only.** The plugin only accepts an Issue Token URL at Google's issueToken endpoint, so the cookies go nowhere else. The expiry of the Nest token decides when a session is renewed.
- **Observe ∪ REST.** Neither transport has everything. For thermostats, Observe comes first. A Protect that's only in Observe must still appear.
- **Life-safety honesty.** Never make up a Protect all-clear, or motion, from Observe fields that nobody has verified.
- **No old reading passes for a current one.** Thermostats, Eco switches and temperature sensors throw `HapStatusError` from `onGet` when the feed is down, when the reconnect after an outage didn't name the device, or when Nest hasn't reported yet. So does every cached accessory that has no handler. Smoke, CO and occupancy do the same, and the plugin also marks them inactive and faulted. A detected alarm never throws, because the accessory list turns a throw into HAP's default, which is a clear. Only a clear from a live REST feed ends an alarm.
- **A write that didn't happen throws.** If an `onSet` resolves, HAP stores the value and sends it to every other phone. When a setting refuses the write, throw `NOT_ALLOWED_IN_CURRENT_STATE`. For everything else, throw `SERVICE_COMMUNICATION_FAILURE`.
- **Homebridge 2 update path.** Store the getters, and push with `updateValue(reader())`. Never use `getValue()`, and never `updateValue(characteristic.value)`.
- **Few dependencies.** `protobufjs` is the only runtime dependency. `fetch` and `http2` are built into Node.
- **Safe development dependencies.** An `overrides` entry pins the indirect `js-yaml` to `^4.3.1`. That avoids GHSA-h67p-54hq-rp68 on 3.x, which Jest's coverage would bring in, and GHSA-5p4m-2wfm-xmqj on 4.x below 4.3.1. js-yaml 3 also brings in `sprintf-js`, which has no patched release for CVE-2026-97058. All of this is for development only, and the plugin never ships it.
- **Babel stays on 7.** Jest's `babel-preset-current-node-syntax` 1.2.0 still depends on syntax plugins that only accept `@babel/core` 7 as a peer, so `npm ci` fails with Babel 8. Move to Babel 8 when that preset publishes plugins that accept it.
- **TypeScript stays on 6.0.3.** `ts-jest` 29 accepts `typescript` below 7. TypeScript 7.0 is out, and 7.1 is still a beta.
- **protobufjs stays on 7.6.6.** 8.8.1 throws `illegal tag: field number 0` on the framed Observe buffer that this plugin decodes. 7.6.6 accepts that buffer.
- **Secrets never reach the log.** The plugin redacts cookies, tokens, Basic and Bearer headers, emails, and user ids.

## Local workflow

```bash
npm install
npm test        # jest + coverage gates
npm run typecheck  # type-checks tests as well as src
npm run build
npm run lint    # type-aware; needs a successful install
```

To check a build against your real account, put `NEST_ISSUE_TOKEN` and `NEST_COOKIES` in `.env`. The check only reads. Never commit `.env`.

```bash
cp .env.example .env
npm run verify
```

`verify` runs the compiled `dist/` against the live account and prints the merged inventory. It doesn't write setpoints. The output has your device names and ids in it, so treat it as sensitive, and redact it before you paste it into an issue.

## Protocol notes

See [docs/PROTOCOL.md](docs/PROTOCOL.md) and [docs/AUTH.md](docs/AUTH.md). Some constants in `src/settings.ts` look arbitrary. They come from watching what Nest really does, and the comments explain each one.

### Bumping the pinned Nest client identity

`USER_AGENT` (Chrome 77) and `WEB_APP_VERSION` are pinned because Nest's private servers check them. If production starts to return HTTP 403 again and again after Nest changes something on its side:

1. Capture a new session from the Nest web app, and note the `User-Agent` and app version strings that it sends.
2. Update the constants in `src/settings.ts`, with a Conventional Commit that explains what changed at Nest.
3. Run `npm run verify` against a live account before you merge.

Don't change them without a reason. With an incompatible schema version, Nest can send traits in a shape that this plugin can't decode.

## Tests

The unit tests are in `tests/unit/`. They only use made-up fixtures, never something captured from a live account. The accessory tests run against real `hap-nodejs` services, so they can really reproduce the Homebridge 2 bug where a cached value is pushed.

The integration tests are in `tests/integration/`. They test discovery and how the transports are connected, with fixtures and without a live account:

```bash
npm run test:integration
```
