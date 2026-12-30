# Protocol notes

For the options and troubleshooting, see [README-DETAILED.md](README-DETAILED.md). For the sign-in, see [AUTH.md](AUTH.md).

Nest has no consumer API. Unless this page says otherwise, everything on it was confirmed with a probe kit against a live account. It describes private servers, and Nest never promised to keep them the same, so treat it as a working map.

## Dual transport

| Path | Role |
| --- | --- |
| REST `app_launch` + `/v5/subscribe` | Protect alarm state (`topaz`), structure/where, temperature sensors (`kryptonite`), and older thermostat buckets if the account has them |
| Observe (HTTP/2 gRPC-web protobuf) | The main source for newer thermostats, the complete list of Protects, and trait patches for HVAC |

Neither transport has everything. On the account that was used to build this plugin, REST returned six Protects and zero thermostats, while Observe returned seven Protects and five thermostats. REST still claimed `num_thermostats: "5+"`. So the plugin combines what both of them report (Observe ∪ REST), and records which transport each device came from.

**Critical merge rule:** Observe decides about thermostats, and about the complete list of Protects. When the plugin reads a thermostat from REST, `target_temperature` holds the setpoint of heat and cool, and `target_temperature_low` and `_high` are only the bounds of `range`. After a reset, a Protect can be in Observe only and missing from REST `topaz`/`swarm`. It must still appear in HomeKit.

## Accessory removal

The plugin only unregisters a HomeKit accessory when Nest has confirmed that the device is gone. A transport error, an open breaker, or a startup where REST is ready before Observe is never a reason to unregister one.

| Signal | Behaviour |
| --- | --- |
| Failed REST / Observe request | Keep the last inventory. Unregister nothing |
| REST `app_launch` empty or under half prior size | Treat it as truncated. Merge the keys that are there, and keep the missing ones. It doesn't refresh the Protect alarm-feed clock |
| REST `app_launch` omits a key | Drop the key after two complete answers in a row without it |
| Observe reconnect empty or under half prior devices | Treat it as incomplete. Keep the Observe state from before |
| Observe omits a `DEVICE_*` | Remove the device after two complete snapshots in a row without it, if no trait from the device arrived in between. A slow link can deliver part of a burst after the snapshot has settled |
| Observe never connected this session | Unregister nothing, because REST alone can't prove that a thermostat is gone |
| Cached accessory not named by Nest since the restart | Remove it after two settled Observe snapshots that both leave it out |
| Device absent from the Observe ∪ REST inventory after the above | Unregister it from HomeKit |
| Rejected sign-in | Stop updates, but **keep** the accessories. The list under this table says what counts |
| Sign-in refused in a way that can pass | **Keep** the accessories, and keep trying |

These count as a rejected sign-in:

- Google's issueToken answers HTTP 400 or 401, or reports a signed-out cookie.
- Nest's `issue_jwt` answers HTTP 400 or 401.
- Nest refuses a session with HTTP 401 less than a minute after it was opened.
- `/session` answers HTTP 400 or 401.

To recover from that, the plugin needs new cookies and a restart. If it unregistered the accessories in the meantime, you'd lose your rooms and automations.

If Nest refuses a session that has been in use for longer, the plugin renews it once instead. If Nest refuses a session that the plugin has already replaced, the plugin ignores that.

Any other failure doesn't stop the plugin, and it tries again. That includes:

- An issueToken answer with no token and no `error`, or with the OAuth codes `server_error` or `temporarily_unavailable`.
- HTTP 403 from either Nest host, even if both transports use up their budget. Each transport probes again after the cooldown.

A sign-in is refused in a way that can pass when issueToken answers HTTP 403, or when the `/session` answer is missing a field or names a transport host that isn't Nest's. The plugin waits about a minute before the next sign-in at first, and doubles the wait each time, up to an hour. It logs the problem once, and uses the current session until its token expires. After that, readings turn into No Response, like in any outage.

If the plugin can't use its config at startup, for example because the Issue Token URL or Cookies are missing or malformed, it also **keeps** the cached accessories, for the same reason as after a rejected sign-in. Otherwise, a typo, a half-edited `config.json`, or a truncated cookie would destroy every room assignment, scene membership, and automation target in the Home app. Fixing the config wouldn't bring them back, because HomeKit treats accessories that are registered again as new devices. A mistake in the config is less serious than a revoked sign-in, so it must not do more damage. The plugin logs why, and publishes nothing until you restart it with a config that it can use.

A failure at startup that can pass (DNS, TLS, a timeout, a 5xx) **isn't** fatal. The plugin tries again, and waits longer each time. `didFinishLaunching` only fires once, so without this, a machine that boots before its network is up would leave the plugin idle for as long as the process runs.

## Session

1. The config holds the Google `issueToken` URL and the `Cookie` header from a sign-in at `home.nest.com`.
2. The plugin calls the issueToken URL (`https://accounts.google.com/o/oauth2/iframerpc?action=issueToken&...`) with those cookies, `X-Requested-With: XmlHttpRequest`, and `Sec-Fetch-Mode: cors`. Google answers with a Google OAuth `access_token` (`ya29.`, about one hour). If the cookie is signed out, Google answers HTTP 200 with an `error` field instead. On every call, Google also sends `Set-Cookie` updates for some cookies (`SIDCC` and similar). The plugin merges them and saves the result.
3. The plugin calls `POST https://nestauthproxyservice-pa.googleapis.com/v1/issue_jwt` with `Authorization: Bearer <Google token>` and the body `{"embed_google_oauth_access_token": true, "expire_after": "3600s", "google_oauth_access_token": "<Google token>", "policy_id": "authproxy-oauth-policy"}`. The answer has `jwt` (a Nest token that begins with `g.0.`) and `claims.expirationTime`.
4. The plugin calls `GET /session` with `Authorization: Basic <Nest token>`. The answer has the session's `access_token` (the same Nest token), `userid`, and `urls.transport_url`. It also has `expires_in`, a date string that has nothing to do with the lifetime of the Nest token, so the plugin ignores it.
5. REST calls use Basic auth with the session token. Observe uses the same token with `grpc-web.production.nest.com`.
6. Ten minutes before `claims.expirationTime`, the plugin repeats steps 2 to 4. The old session stays valid until its own expiry, so the streams move to the new session without a gap.

## REST

- `POST /api/0.1/user/{userid}/app_launch` asks for bucket types that include `topaz`, `structure`, `kryptonite`, `device`, `shared`, `where`, …
- The long poll is `POST {transport_url}/v5/subscribe` with `{ objects: [{ object_key, object_revision, object_timestamp }] }`. The client gives up after ~120s. That's normal when nothing happens, and it isn't a failure.

## Observe

- The host is `grpc-web.production.nest.com`, and the path comes from the session endpoints (`GatewayService/Observe`).
- The request body is an opaque blob of traits, copied from the probe kit (`assets/protobuf/ObserveTraits.protobuf`).
- The framing is length-delimited `nest.rpc.StreamBody`. Decode the full framed buffer. Don't strip a header and assume that it worked.
- Frame 0 is often a resource/trait catalog that doesn't decode as a NestMessage. Ignore it.
- Later frames are trait snapshots and patches. Nest only sends what changed, so merge the patches into the state.
- An open stream is often silent, so the age of a reading says nothing.

What counts instead is the session. Each one opens with a snapshot, so a device's readings are current while a session that has named the device is open, and for 5 minutes after that session ends. After that, thermostats and temperature sensors answer `SERVICE_COMMUNICATION_FAILURE` to a HomeKit read, unless REST has a current reading of the device. Eco switches give the same answer then, even if REST is up, because REST doesn't carry Eco. The plugin makes that choice again at the moment when a feed runs out.

The plugin keeps all of this per device, because a reconnect after an outage can name only part of the house, and the rest then still has its readings from before. If a thermostat has sent `target_temperature_settings` before, it only counts as named once the session sends that trait again, because a temperature alone says nothing about the mode.

## Protect occupancy

A Protect has a PIR sensor, but in practice neither API gives you motion events that you can use. A ~12.5-hour capture of both transports, in a house with people in it, recorded zero REST `auto_away` flips and zero nonempty Observe `ambient_motion` deltas. Simple parsers show many false "MOTION" banners. Many of those were baselines after a reconnect that contained the schema string `AmbientMotionEvent`. They weren't live PIR.

What Nest does publish is `auto_away` in REST `topaz`. It says whether anybody has been there in roughly the last ten minutes. (`auto_away_decision_time_secs` is the constant for that window. It isn't a timestamp.) So this is how HomeKit occupancy works:

- The plugin publishes it when REST `auto_away` is a boolean and the Protect isn't reported as battery-powered. The power source comes from REST `line_power_present` when that's a boolean, and otherwise from the Observe `wall_power` trait. If that trait is there without `present: true`, the Protect runs on batteries, because proto3 leaves out a false field. If neither source says anything about power, the plugin still uses a boolean that Nest sent.
- It isn't available for battery Protects, when `auto_away` is missing, or for Observe-only Protects until REST sends the boolean.
- The docs call it presence. They don't promise motion as fast as the Protect's pathlight.

## Protect smoke / CO

The alarm status comes from REST `topaz` (`smoke_status` / `co_status`), and only while the REST feed can refresh it. Observe streams `safety_alarm_*` traits too, but no public schema says what they mean, and every captured sample has been all-clear. The plugin refuses to conclude "no smoke" from an enum that nobody has verified.

Every Protect gets smoke and CO HomeKit services. If `smoke_status` or `co_status` is missing, that sensor is inactive and faulted, and the plugin doesn't write a clear.

REST counts as unavailable when any of these is true:

- The subscribe circuit breaker isn't closed (it's open or half-open).
- The HTTP 403 budget is used up.
- The REST loop has exited.
- No subscribe has returned, and no complete `app_launch` has arrived, in the last 3 minutes.
- Nest hasn't actually answered in the last 8 minutes. An answer is a complete `app_launch`, or a subscribe that got an HTTP response.

A subscribe that the client timed out still counts for the 3-minute clock, but not for the 8-minute one. In a quiet house, the plugin runs an `app_launch` after 5 minutes without an answer, so a healthy account never reaches the 8-minute limit. An incomplete `app_launch` moves neither clock, and an empty one counts as incomplete.

While REST is unavailable, the smoke and CO services stay published with `StatusActive=false` and `StatusFault=GENERAL_FAULT`. If the plugin left a frozen clear that still looks live, that would be dishonest. If it removed the services, every short Nest problem would break HomeKit rooms and automations.

A clear also fails to read once Nest hasn't answered for 13 minutes, and at once for a Protect that's offline or has no number.

A detected alarm keeps answering until REST reports a clear, and that clear only counts while Nest has answered in those 13 minutes. It ends the alarm for an offline Protect too, and from then on it's an ordinary clear.

Only Observe says whether a Protect is online. While Observe is down, "online" counts as unknown. But "offline" stays until Observe says otherwise, because REST keeps the last clear of a Protect that lost its power.

`app_launch` has its own circuit breaker, so an outage on its host doesn't stop the subscribe that carries alarms.

Whether the battery is low can still come from Observe. The smoke and CO tiles stay inactive while that sensor has no REST number or the REST feed is stale, even if Observe says the Protect is online.

HTTP 403 doesn't mean that the sign-in is revoked. The plugin keeps probing.

## Thermostat writes

HVAC state updates arrive over Observe (`target_temperature_settings` / `hvac_control` / `eco_mode_state`). Writes go through the same protobuf gateway that the Nest web app uses:

### Mode / setpoints

1. Encode `nest.trait.hvac.TargetTemperatureSettingsTrait`. The mode goes in `settings.hvacMode` + `active`, and the setpoints in `targetTemperatureHeat` / `targetTemperatureCool`.
2. Wrap it in `nest.rpc.NestMessage` `{ set: [{ object: { id: DEVICE_…, key: target_temperature_settings, uuid }, property: Any }] }`.
3. Send it with `POST https://grpc-web.production.nest.com/nestlabs.gateway.v1.TraitBatchApi/BatchUpdateState`, `Content-Type: application/x-protobuf`, and the session Basic token.

`off` is `active=0`, with a standby `HEAT`/`COOL` left in `hvacMode`. Nest doesn't store an OFF enum there. REST `/v5/put` can't reach Observe-only thermostats.

The plugin only writes if `allowThermostatControl` is on, and the default is **off**. A setpoint or mode that somebody changes by hand in HomeKit also clears Nest Eco (`eco_mode_state` OFF) in the same batch. That happens when Eco was active, when Nest hasn't said whether Eco is active, or when an older "Eco on" is still on its way. If one HomeKit request, such as a scene, turns Eco on and changes a setpoint too, Eco stays on.

**What one change is.** HomeKit sends a scene's mode, setpoints and Eco as separate writes in the same request. The plugin reads them together as one change, so a temperature is for the mode that it came with. It keeps a change as the mode and the bounds that it sets, because a bound means the same in every mode.

**What HomeKit shows.** A later change builds on the last sent one until Nest reports that one, or 60s pass, so the plugin doesn't send Nest's older values again. HomeKit shows the sent values for that time. This only covers what the user changed. The mode that a temperature change carries along isn't part of it, so an Off at the wall shows at once, and the next temperature change sends Off too. If 60s pass, the plugin logs that and shows what Nest reports.

**Writes that wait, and retries.** The plugin builds these again from what Nest reports at that moment. That way, a temperature change doesn't switch a thermostat on if somebody has just switched it off at the wall.

**What a write carries.** A write always carries the mode and both setpoints. So the plugin doesn't send a setpoint while the current mode is unknown or not current, and it doesn't send a mode while the current setpoints are unknown or not current. It always sends an Off, with the last known setpoints, or with 20 °C and 25 °C if Nest has reported none.

**The gap.** The plugin keeps the two setpoints 2 °C apart. When they're closer, the one that the mode runs on stays, and the other one moves. In range mode, the one that was moved last stays.

**Overlapping writes.** Two writes that overlap can land in either order, so a thermostat has one write on its way and at most one that waits. A change that comes in the meantime joins the one that waits, whether it's about the mode, a setpoint or Eco. The waiting write goes out when the one before it is over, with two exceptions:

- It overtakes a write that has been on its way for 4 seconds.
- An "off" overtakes at once, unless the write before it is an "off" too.

A write that overtakes another one also carries what that one asked for, so an "off" isn't lost when something newer overtakes it.

**Overtaken writes.** A write that was overtaken gets no retry. The plugin lets its request finish, because closing it doesn't stop Nest. What happens then depends on Nest's answer:

- Nest accepts the older write after the newer one. The older one has then undone the newer one, so the plugin sends what Nest took since then once more, as soon as nothing else is on its way.
- Nest accepts the older write while the newer one is still open. The order of the answers doesn't tell which one landed last, so the newer one goes out once more too.
- Nest refuses the older write. The plugin then doesn't repeat anything.

An answer can also be late or lost. So for a minute after the older write was sent, a report that shows exactly its values counts as its answer, unless the values were there before or another write of the plugin sent them too. If somebody turns the thermostat on at the wall in that minute, without another temperature, that causes the same report, and an "off" from HomeKit then wins.

**Repeats.** A repeat leaves out what somebody else has changed since. The plugin can tell, because that's a value that none of its writes of the last minute found or sent. A repeat never switches on a thermostat that Nest reports as off, not even when an older "off" of the plugin is the reason. A repeat gets one attempt, even when it's an "off", because somebody can have changed the thermostat by the time of a retry.

**A setpoint together with Eco on.** This goes out as two requests at the same time. Each one is answered, and is no longer on its way, as soon as Nest answers it.

**When a HomeKit request is done.** It's done when Nest takes a write that carries it. If a newer mode or setpoint replaced it on the way, it's done together with the newer one, because HomeKit shows that value by then. If an Eco position was replaced, HomeKit is told that it failed, because a temperature or another switch can have replaced it.

**The house Eco switch.** It gives its change to every thermostat at once, and has three writes out at a time. A thermostat that's still busy with an older write doesn't take one of those places.

**No answer.** If a write gets no answer, the plugin sends it again after about half a minute. Before that, a report from Nest can decide it:

- The report shows all that the write asks for. HomeKit is told that it's done. That only holds if it wasn't so before, and if no other write of the last minute asked for the same, because the report could be about that one.
- The report shows a mode that nobody asked the plugin for, so somebody changed it at the wall or in the Nest app. The plugin gives up the write and reports it as failed. It does the same with a mode that waits, because both are older. It never gives up an "off".

A report can't help if the thermostat is switched off before Nest has reported the change at all.

**Renewing the session.** The plugin renews a session 10 minutes before its token expires. Until the token expires, polling and writes go on with the current session and don't wait for the renewal. If the renewal fails for a reason that can pass, the plugin tries again every 2 minutes. If Google refused it with HTTP 403, or the session answer wasn't usable, it uses the growing wait instead. If Google rejects the sign-in, the plugin stops at once.

> The maintainer confirmed how these writes are encoded against a live account, with a probe kit (`nest-probe`) that's **not part of this repository**. Users and contributors can't run it. Where these docs mention it, they only say where a finding came from. It isn't a step for you to reproduce.

### Eco Mode (on / off)

HomeKit has no Eco thermostat mode, so the plugin shows Eco as a Switch. There's one for each thermostat, and an optional one for the whole house (`exposeGlobalEcoSwitch`). Writes have their own BatchUpdateState body:

1. Encode `nest.trait.hvac.EcoModeStateTrait` with `ecoEnabled` `ON` or `OFF` and `ecoModeChangeReason` `ECO_MODE_CHANGE_REASON_MANUAL`.
2. Wrap it in `nest.rpc.NestMessage` `{ set: [{ object: { id: DEVICE_…, key: eco_mode_state, uuid }, property: Any }] }` (`encodeEcoModeBatchUpdate`).
3. Send it to the same `TraitBatchApi/BatchUpdateState` endpoint, with the same auth, as setpoint writes.

Nobody has confirmed Eco-only writes against a live account the way setpoints were confirmed. Only turn on `allowThermostatControl` if you're comfortable with live Nest writes on your account.

**The house switch.** The optional switch for the whole house (`exposeGlobalEcoSwitch`) sends Eco to every live thermostat accessory. It only reports success when every write succeeds. If some of them fail, HomeKit gets an error.

After a success, HomeKit shows the new position until Nest's own total, which says whether every thermostat is in Eco, matches it. If 45s pass first, the latest total from Nest wins. There's only a total after the Observe snapshot settles and every Observe thermostat has reported Eco. REST-only thermostats don't count for it.

Until there's a total, and while the report of any Observe thermostat is from before an outage, a read answers `SERVICE_COMMUNICATION_FAILURE`, and the stored value stays as it was. A write fails while there's no thermostat to write to, or while Nest hasn't yet named one that HomeKit already has.

**The switch on each thermostat.** It shows a sent change until Nest reports it. If 60s pass first, it shows Nest's own state again. Only Observe carries Eco, so a thermostat that Observe hasn't reported gets no switch. A switch that's already in HomeKit stays. While Observe is down, the position fails to read, even if REST is up.

## Homebridge 2 update path

Homebridge 2 removed `Characteristic.getValue()`, so never use it to push live values. Never call `updateValue(characteristic.value)` either, because that's the cached value. Store the getter next to the characteristic, and call `updateValue(getFunc())` when Nest sends an update. See `src/utils/bound-characteristics.ts`.
