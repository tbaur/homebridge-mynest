# Protocol notes

User-facing options and troubleshooting: [README-DETAILED.md](README-DETAILED.md). Sign-in setup: [AUTH.md](AUTH.md).

Nest publishes no consumer API. Everything below was confirmed with a probe kit against a live account. Treat this as a working map of private backends, not a promise Nest will keep them stable.

## Dual transport

| Path | Role |
| --- | --- |
| REST `app_launch` + `/v5/subscribe` | Protect alarm state (`topaz`), structure/where, temperature sensors (`kryptonite`), older thermostat buckets when present |
| Observe (HTTP/2 gRPC-web protobuf) | Source of truth for modern thermostats; complete Protect inventory; trait patches for HVAC |

Neither transport is a superset of the other. On the account used to build this plugin, REST returned six Protects and zero thermostats while Observe returned seven Protects and five thermostats — and REST still claimed `num_thermostats: "5+"`. The plugin unions Observe ∪ REST and records which transport supplied each device.

**Critical merge rule:** Observe is authoritative for thermostats and for the complete Protect list. For a thermostat that is read from REST, `target_temperature` holds the setpoint of heat and cool, and `target_temperature_low` and `_high` are the bounds of `range` only. One Protect (post-reset) can be Observe-only and missing from REST `topaz`/`swarm`; it must still appear in HomeKit.

## Accessory removal

HomeKit accessories are unregistered only when Nest has confirmed a device is gone — never because a transport errored, a breaker opened, or a boot raced REST ahead of Observe.

| Signal | Behaviour |
| --- | --- |
| Failed REST / Observe request | Keep last inventory; no unregister |
| REST `app_launch` empty or under half prior size | Treat as truncated; merge present keys; keep missing. Does not refresh the Protect alarm-feed clock |
| REST `app_launch` omits a key | Two consecutive complete omissions before drop |
| Observe reconnect empty or under half prior devices | Treat as incomplete; keep prior Observe state |
| Observe omits a `DEVICE_*` | Two consecutive complete snapshots before prune, with no trait from the device in between. A slow link can deliver part of a burst after the snapshot has settled |
| Observe never connected this session | Do not unregister (REST-only view cannot prove thermostats are gone) |
| Cached accessory not named by Nest since the restart | Two settled Observe snapshots that both omit it before prune |
| Device absent from the Observe ∪ REST inventory after the above | Unregister from HomeKit |
| Rejected sign-in (Google's issueToken answers HTTP 400 or 401 or reports a signed-out cookie, Nest's `issue_jwt` answers HTTP 400 or 401, Nest refuses a session opened less than a minute ago with HTTP 401, or `/session` answers HTTP 400) | Stop updates; **keep** accessories. A session in use for longer that Nest refuses is renewed once instead; a refusal of a session that was already replaced is ignored. Any other failure retries and does not stop the plugin. That includes an issueToken answer with no token and no `error`, or with the OAuth codes `server_error` or `temporarily_unavailable`, and HTTP 403 from either Nest host, including when both transports exhaust their budget. Each transport probes again after the cooldown. Recovering needs new cookies and a restart, so unregistering would bounce rooms and automations in the meantime |
| Sign-in refused in a way that can pass (issueToken answers HTTP 403, or the `/session` answer is missing a field or names a transport host that is not Nest's) | **Keep** accessories and keep trying. The wait before the next sign-in is about a minute at first and doubles up to an hour. The plugin logs the problem once, and a current session is used until its token expires. After that, readings turn into No Response like in any outage |

Unusable plugin config at startup (a missing or malformed Issue Token URL or Cookies, etc.) **keeps** the cached accessories, for the same reason a rejected sign-in does. A typo, a half-edited `config.json`, or a truncated cookie would otherwise destroy every room assignment, scene membership, and automation target in the Home app — and fixing the config does not bring them back, because HomeKit treats the re-registered accessories as new devices. A config error cannot warrant a more destructive response than a revoked sign-in. The plugin logs why and publishes nothing until it is restarted with a usable config.

A transient failure at startup (DNS, TLS, a timeout, a 5xx) is **not** fatal: it is retried with backoff, because `didFinishLaunching` fires only once and a host that boots before its network is up would otherwise stay idle for the lifetime of the process.

## Session

1. Config holds the Google `issueToken` URL and `Cookie` header from a sign-in at `home.nest.com`.
2. Plugin calls the issueToken URL (`https://accounts.google.com/o/oauth2/iframerpc?action=issueToken&...`) with those cookies, `X-Requested-With: XmlHttpRequest`, and `Sec-Fetch-Mode: cors`. Google answers with a Google OAuth `access_token` (`ya29.`, about one hour). A signed-out cookie gets HTTP 200 with an `error` field instead. Google also sends `Set-Cookie` updates for some cookies (`SIDCC` and similar) on every call; the plugin merges them and saves the result.
3. Plugin calls `POST https://nestauthproxyservice-pa.googleapis.com/v1/issue_jwt` with `Authorization: Bearer <Google token>` and body `{"embed_google_oauth_access_token": true, "expire_after": "3600s", "google_oauth_access_token": "<Google token>", "policy_id": "authproxy-oauth-policy"}`. Response yields `jwt` (a Nest token beginning `g.0.`) and `claims.expirationTime`.
4. Plugin calls `GET /session` with `Authorization: Basic <Nest token>`. Response yields session `access_token` (the same Nest token), `userid`, and `urls.transport_url`. Its `expires_in` is a date string unrelated to the Nest token's lifetime and is ignored.
5. REST calls use Basic auth with the session token; Observe uses the same token against `grpc-web.production.nest.com`.
6. Ten minutes before `claims.expirationTime`, the plugin repeats steps 2 to 4. A previous session stays valid until its own expiry, so streams move to the new session without a gap.

## REST

- `POST /api/0.1/user/{userid}/app_launch` with bucket types including `topaz`, `structure`, `kryptonite`, `device`, `shared`, `where`, …
- Long-poll: `POST {transport_url}/v5/subscribe` with `{ objects: [{ object_key, object_revision, object_timestamp }] }`, client timeout ~120s. An idle abort is normal, not a failure.

## Observe

- Host: `grpc-web.production.nest.com`, path from session endpoints (`GatewayService/Observe`).
- Request body: opaque traits blob vendored from the probe kit (`assets/protobuf/ObserveTraits.protobuf`).
- Framing: length-delimited `nest.rpc.StreamBody`. Decode the full framed buffer; do not strip a header and assume success.
- Frame 0 is often a resource/trait catalog that fails NestMessage decode — ignore it.
- Later frames are trait snapshots/patches. Nest sends deltas; merge patches into state.
- Silence is normal on an open stream, so the age of a reading says nothing. Each session opens with a snapshot, so the readings of a device count as current while a session that has named it is open, and for 5 minutes after that session ends. After that, thermostats, Eco switches and temperature sensors answer `SERVICE_COMMUNICATION_FAILURE` to a HomeKit read, unless REST has a current reading of the device. The plugin makes that choice again at the moment a feed runs out. All of this is kept per device, because a reconnect after an outage can name part of the house, and the rest then still has its readings from before. A thermostat that has sent `target_temperature_settings` before counts as named only once the session sends that trait again, because a temperature alone says nothing about the mode.

## Protect occupancy

A Protect has a PIR sensor, but neither API exposes usable motion events in practice. A ~12.5-hour capture of both transports on an occupied house recorded zero REST `auto_away` flips and zero nonempty Observe `ambient_motion` deltas. Many false "MOTION" banners in naive parsers were reconnect baselines containing the schema string `AmbientMotionEvent`, not live PIR.

What Nest does publish is `auto_away` in REST `topaz`: roughly a ten-minute presence hold-off (`auto_away_decision_time_secs` is the window constant, not a timestamp). HomeKit occupancy is therefore:

- Published when REST `auto_away` is a boolean and the Protect is not reported as battery-powered. Power comes from REST `line_power_present` when it is a boolean. Otherwise it comes from the Observe `wall_power` trait: a reported trait without `present: true` means battery-powered, because proto3 omits a false field. Unknown power (neither source) does not hide a boolean Nest already sent.
- Unavailable for battery Protects, when `auto_away` is missing, and for Observe-only Protects until REST sends the boolean.
- Documented as presence, not pathlight-speed motion.

## Protect smoke / CO

Alarm status is taken from REST `topaz` (`smoke_status` / `co_status`), and only while the REST feed can refresh it. Observe streams `safety_alarm_*` traits, but no public schema maps them and captured samples have all been all-clear. Inferring "no smoke" from an unverified enum is refused.

Every Protect gets smoke and CO HomeKit services. A missing `smoke_status` or `co_status` leaves that sensor inactive and faulted and does not write a clear. REST counts as unavailable when any of these is true: the subscribe circuit breaker is not closed (open or half-open), the HTTP 403 budget is exhausted, the REST loop has exited, no subscribe return or complete `app_launch` arrived in the last 3 minutes, or Nest has not actually answered (a complete `app_launch` or a subscribe that got an HTTP response) in the last 8 minutes. A subscribe that the client timed out still counts toward the 3-minute clock but not the 8-minute one. On a quiet house the plugin runs an `app_launch` after 5 minutes without an answer, so a healthy account never reaches the 8-minute limit. When REST is unavailable, smoke and CO services stay published with `StatusActive=false` and `StatusFault=GENERAL_FAULT`. A clear also fails to read once Nest has not answered for 13 minutes, and at once for a Protect that is offline or has no number. A detected alarm keeps answering until REST reports a clear, and that clear counts only while Nest has answered in those 13 minutes. It ends the alarm for an offline Protect too, and from then on it is an ordinary clear. Whether a Protect is online comes from Observe only. While Observe is down, "online" counts as unknown, but "offline" stays until Observe says otherwise, because REST keeps the last clear of a Protect that lost its power. An incomplete `app_launch` moves neither clock, and an empty one counts as incomplete. `app_launch` has its own circuit breaker, so an outage on its host does not stop the subscribe that carries alarms. Leaving a frozen clear that still looks live would be dishonest, and tearing services down would break HomeKit rooms and automations on every Nest blip. Battery-low status can still come from Observe. The smoke and CO tiles stay inactive while that sensor has no REST number or the REST feed is stale, including when Observe says the Protect is online. HTTP 403 does not mean the sign-in is revoked. The plugin keeps probing.

## Thermostat writes

HVAC state updates arrive over Observe (`target_temperature_settings` / `hvac_control` / `eco_mode_state`). Writes use the same protobuf gateway as the Nest web app:

### Mode / setpoints

1. Encode `nest.trait.hvac.TargetTemperatureSettingsTrait` (mode via `settings.hvacMode` + `active`; setpoints as `targetTemperatureHeat` / `targetTemperatureCool`).
2. Wrap in `nest.rpc.NestMessage` `{ set: [{ object: { id: DEVICE_…, key: target_temperature_settings, uuid }, property: Any }] }`.
3. `POST https://grpc-web.production.nest.com/nestlabs.gateway.v1.TraitBatchApi/BatchUpdateState` with `Content-Type: application/x-protobuf` and the session Basic token.

`off` is `active=0` with a standby `HEAT`/`COOL` left in `hvacMode` — Nest does not store an OFF enum there. REST `/v5/put` cannot reach Observe-only thermostats.

Plugin flag: `allowThermostatControl` (default **off**). Manual HomeKit setpoint/mode writes clear Nest Eco (`eco_mode_state` OFF) in the same batch when Eco was active, when Nest has not said whether it is, or when an older "Eco on" is still on its way. When one HomeKit request, such as a scene, turns Eco on and changes a setpoint, Eco stays on.

HomeKit sends a scene's mode, setpoints and Eco as separate writes in the same request. The plugin reads them together as one change, so a temperature is for the mode that it came with. It keeps a change as the mode and the bounds that it sets, because a bound means the same in every mode. A later change builds on the last sent one until Nest reports it, or 60s pass, so it does not resend Nest's older values. A write that has to wait, and a retry, is built again from what Nest reports at that moment, so a temperature change does not switch a thermostat on that someone has just switched off at the wall. HomeKit is shown the sent values for that time. This covers only what the user changed. The mode that a temperature change carries along is not part of it, so an Off at the wall shows at once and the next temperature change sends Off too. If 60s pass, the plugin logs it and shows what Nest reports. The write always carries the mode and both setpoints, so a setpoint is not sent while the current mode is unknown or not current, and a mode is not sent while the current setpoints are. Off is always sent. It then carries the last known setpoints, or 20 °C and 25 °C when Nest has reported none. The two setpoints are kept 2 °C apart. When they are closer, the one that the mode runs on stays and the other one moves. In range mode the one that was moved last stays.

Two writes that overlap can land in either order, so a thermostat has one write on its way and at most one that waits. A change that comes in the meantime joins the one that waits, be it about the mode, a setpoint or Eco. The waiting write goes out when the one before it is over. It overtakes one that has been on its way for 4 seconds, and an "off" overtakes at once, unless the one before it is an "off" too. A write that overtakes another carries what that one asked for as well, so an "off" is not lost when something newer overtakes it.

A write that was overtaken gets no retry, but its request is left to finish, because closing it does not stop Nest. When Nest answers it after the newer one, it has undone that one. So what Nest took since then goes out once more, as soon as nothing else is on its way. When Nest answers it while the newer one is still open, the order of the answers does not tell which one landed last, so the newer one goes out once more too. When Nest refuses it, nothing is repeated. An answer can also be late or lost. So for a minute after the older one was sent, a report that shows exactly its values counts as its answer, unless they were there before or another write of the plugin sent them too. Somebody who turns the thermostat on at the wall in that minute, without another temperature, causes the same report, and an "off" from HomeKit then wins. A repeat leaves out what somebody else has changed since, which is a value that none of the plugin's writes of the last minute found or sent. It never switches on a thermostat that Nest reports as off, not even when an older "off" of the plugin is the reason. A repeat gets one attempt, also when it is an "off", because somebody can have changed the thermostat by the time of a retry.

A write that sets a setpoint and turns Eco on is two requests at the same time. Each is answered, and is no longer on its way, as soon as Nest answers it. A HomeKit request is done when Nest takes a write that carries it. A mode or setpoint that a newer one replaced on the way counts as done with the newer one, because HomeKit shows that value by then. An Eco position that was replaced is reported as failed, because a temperature or another switch can have replaced it. The house Eco switch gives its change to every thermostat at once and has three writes out at a time. A thermostat that is still busy with an older write does not take one of those places.

A write with no answer is sent again after about half a minute. Before that, a report from Nest can decide it. When the report shows all that the write asks for, HomeKit is told that it is done. That holds only when it was not so before, and when no other write of the last minute asked for the same, because the report could be about that one. When the report shows a mode that nobody asked the plugin for, somebody changed it at the wall or in the Nest app. The write is then given up and reported as failed, and so is a mode that waits, because both are older. An "off" is never given up. A report cannot help when the thermostat is switched off before Nest has reported the change at all.

A session is renewed 10 minutes before its token expires. Until the token expires, polling and writes go on with the current session and do not wait for the renewal. When it fails for a reason that can pass, it is tried again every 2 minutes, or after the growing wait when it was refused with HTTP 403 or the session answer was not usable. When Google rejects the sign-in, the plugin stops at once.

> The encode shape was confirmed against a live account with a maintainer-only probe kit (`nest-probe`), which is **not part of this repository** and is not something a user or contributor can run. Treat references to it as provenance for where these findings came from, not as a step to reproduce.

### Eco Mode (on / off)

HomeKit has no Eco thermostat mode, so the plugin exposes Eco as a Switch (per thermostat, plus optional house-wide `exposeGlobalEcoSwitch`). Writes are a separate BatchUpdateState body:

1. Encode `nest.trait.hvac.EcoModeStateTrait` with `ecoEnabled` `ON` or `OFF` and `ecoModeChangeReason` `ECO_MODE_CHANGE_REASON_MANUAL`.
2. Wrap in `nest.rpc.NestMessage` `{ set: [{ object: { id: DEVICE_…, key: eco_mode_state, uuid }, property: Any }] }` (`encodeEcoModeBatchUpdate`).
3. Same `TraitBatchApi/BatchUpdateState` endpoint and auth as setpoint writes.

Eco-only writes were never confirmed against a live account the way setpoints were; enable `allowThermostatControl` only if you are comfortable with live Nest writes on your account.

The optional house-wide switch (`exposeGlobalEcoSwitch`) posts Eco to every live thermostat accessory. It reports success only when every write succeeds. A partial failure is a HomeKit error. HomeKit stays optimistic until Nest's all-Eco aggregate matches, or 45s elapses and the latest Nest aggregate wins. Nest has an aggregate only after the Observe snapshot settles and every Observe thermostat has reported Eco. REST-only thermostats are left out of it. Until there is one, and while the report of any Observe thermostat is from before an outage, a read answers `SERVICE_COMMUNICATION_FAILURE`, and the stored value stays as it was. A write fails while there is no thermostat to write to, or while Nest has not yet named one that HomeKit already has.

The per-thermostat switch shows a sent change until Nest reports it, or 60s pass and Nest's own state is shown again. Only Observe carries Eco. A thermostat that Observe has not reported gets no switch, one that is in HomeKit already stays, and the position fails to read while Observe is down, even if REST is up.

## Homebridge 2 update path

Never push live values with removed `Characteristic.getValue()`, and never call `updateValue(characteristic.value)` (that is the cached value). Store the getter next to the characteristic and call `updateValue(getFunc())` on Nest updates. See `src/utils/bound-characteristics.ts`.
