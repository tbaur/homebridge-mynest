# homebridge-mynest detailed documentation

Install and a short options table live in the [README](../README.md). This page is the rest: every option, what HomeKit shows when Nest is quiet, and how to read a failure.

## Table of Contents

- [Full configuration reference](#full-configuration-reference)
- [How devices appear](#how-devices-appear)
- [Protect occupancy](#protect-occupancy)
- [Smoke and CO honesty](#smoke-and-co-honesty)
- [When readings are not current](#when-readings-are-not-current)
- [How it works](#how-it-works)
- [Diagnostics](#diagnostics)
- [PagerDuty](#pagerduty)
- [Troubleshooting](#troubleshooting)
- [Related docs](#related-docs)

## Full configuration reference

```json
{
  "platforms": [
    {
      "platform": "MyNest",
      "name": "MyNest",
      "issueToken": "https://accounts.google.com/o/oauth2/iframerpc?action=issueToken&...",
      "cookies": "SID=...; HSID=...; ...",
      "allowThermostatControl": false,
      "exposeGlobalEcoSwitch": false,
      "exposeProtectOccupancy": true,
      "exposeProtectTemperature": false,
      "ignoredDeviceIds": [],
      "fieldTest": false,
      "diagnosticsInterval": 0,
      "structuredLogs": false,
      "pagerdutySignals": false,
      "debug": false
    }
  ]
}
```

| Option | Default | Description |
| --- | --- | --- |
| `name` | `MyNest` | Required by Homebridge. Log prefix for this instance. |
| `issueToken` | — | Required. The issueToken request URL from a Google sign-in at home.nest.com. Must be on `https://accounts.google.com/o/oauth2/iframerpc`. See [AUTH.md](AUTH.md). |
| `cookies` | — | Required. The `Cookie` header from the same sign-in. Must include Google's `SID` cookie. See [AUTH.md](AUTH.md). |
| `allowThermostatControl` | `false` | Opt in to send mode, setpoint, and Eco changes through Nest BatchUpdateState. With this off, the Home app still offers the controls (the tiles need that), but the plugin refuses the change: HomeKit reports that it failed, keeps the old value, and a scene does not count it as done. |
| `exposeGlobalEcoSwitch` | `false` | Publish a Nest Eco Mode switch that sets Eco on every thermostat. Writes still require `allowThermostatControl`. A value that is neither `true` nor `false` is reported in the log and does not remove the switch. |
| `exposeProtectOccupancy` | `true` | Occupancy from REST `auto_away` when that field is a boolean and the Protect is not reported as battery-powered. Unknown power does not hide a boolean Nest already sent. See [Protect occupancy](#protect-occupancy). |
| `exposeProtectTemperature` | `false` | Temperature and humidity measured by each Protect. A value that is neither `true` nor `false` is reported in the log and does not remove the sensors. |
| `ignoredDeviceIds` | `[]` | Device IDs or serials to leave out of HomeKit. |
| `fieldTest` | `false` | Use Nest field-test hosts. |
| `diagnosticsInterval` | `0` | Seconds between health heartbeats in the log. `0` is off. Otherwise `30`–`86400` (24h). |
| `structuredLogs` | `false` | When diagnostics are on, also emit a machine-readable JSON line next to each human summary. |
| `pagerdutySignals` | `false` | Write alert conditions to homebridge-pagerduty's signal store. See [PagerDuty](#pagerduty). |
| `debug` | `false` | Verbose logging. Credentials are redacted. |

`name` is required by Homebridge verified plugins. The plugin uses it as the log prefix.

## How devices appear

| Nest device | HomeKit accessory | Notes |
| --- | --- | --- |
| Thermostat | Thermostat + Eco Mode switch | Observe is source of truth. Modern thermostats may be missing from REST entirely. Mode, setpoints, and Eco are writable only when `allowThermostatControl` is on. The Eco Mode switch is added once Observe reports the thermostat, because REST does not carry Eco. Optional house-wide Eco switch via `exposeGlobalEcoSwitch`. The temperature, mode, activity and setpoints answer No Response until Nest has reported them. A real 0°C is kept. When the thermostat follows a Temperature Sensor, its current temperature updates with that sensor. If that sensor's reading is not current, the thermostat shows what it measures itself. |
| Nest Protect | Smoke + CO (+ optional occupancy / temp) | Both sensors are always published. A missing REST number faults that sensor. Battery-low status can still come from Observe. The smoke and CO tiles stay inactive while that sensor has no REST number or the REST feed is stale, including when Observe says the Protect is online. A clear that is no longer current answers No Response. |
| Temperature Sensor | Temperature Sensor | Battery + temperature (`kryptonite`). A missing temperature faults the sensor and answers No Response. HomeKit's 0°C default is not a reading. The battery level is left out until Nest reports one. |

Cameras, doorbells, Yale locks, and Home/Away structure switches are out of scope. That list is also in [SECURITY.md](../SECURITY.md).

A device leaves HomeKit only after Nest-confirmed drops (two-strike and truncation guards on Observe and REST). After a restart, a cached device that Nest has not named yet stays until two settled Observe snapshots both omit it. A cloud blip, a REST-only boot, or a rejected sign-in stops updates but does not unregister thermostats, Protects, or temp sensors. After a rejected sign-in, copy new values and restart.

## Protect occupancy

Nest does not expose a reliable Protect motion event stream to third-party clients.

What this plugin publishes, when REST `auto_away` is a boolean and the Protect is not reported as battery-powered, is Nest's own presence hold-off: on the order of **ten minutes** after the room empties, clearing when activity is seen again. `auto_away` false is Occupied. Do not build automations that expect pathlight-speed motion.

Occupancy is omitted, rather than shown as a stuck empty house, when:

- the Protect is battery-powered (REST `line_power_present` false, or, when REST omits that field, an Observe `wall_power` trait that does not report `present`)
- REST lists the Protect and omits `auto_away`
- the Protect is Observe-only (no REST `auto_away`). A sensor that is already in HomeKit stays, faulted, while REST has not listed the house yet
- `exposeProtectOccupancy` is off

Unknown power is not a reason to omit occupancy when `auto_away` is already a boolean. The plugin logs when it adds or removes the occupancy sensor, including why a removal happened. A later restart does not repeat that line once the service is already gone.

If REST later goes stale, a last occupancy reading stays published but is marked inactive and faulted.

Each Protect logs a summary at info when its state changes, such as `Zone One Protect: Smoke ok, CO ok`. `Occupied` or `Unoccupied` is included only while the occupancy sensor is on that accessory. With occupancy turned off, the summary is smoke and CO only. With `debug` on, every REST object for a Protect also logs the raw fields, `REST topaz auto_away=... smoke_status=... co_status=...`. `absent` means Nest did not send that field.

## Smoke and CO honesty

Every Protect publishes a smoke sensor and a CO sensor. A live REST `smoke_status` or `co_status` of `0` is clear. `1` and any greater integer is detected, including Nest's heads-up value `1`. A negative number, a non-integer, or a missing value faults that sensor and does not write a clear.

The service stays, so rooms and automations keep their targets, and the sensor answers No Response. An Observe-only Protect is that case until REST reports a number.

If REST later goes down, those tiles stay in HomeKit and are marked inactive and faulted at once. The Home app and automations can ignore those marks, so a clear also turns into **No Response** once Nest has not answered for about 13 minutes, and at once when the plugin stops or Nest reports the Protect offline. A smoke or CO alarm that was already raised is different: it stays raised until Nest reports a clear, even across a restart. That clear ends it for a Protect that is offline too, and the tile stays inactive and faulted. An `app_launch` that is empty or under half the previous object count does not count as that refresh. Battery-low status can still come from Observe. The smoke and CO tiles stay inactive while the REST feed is stale, including when Observe says the Protect is online.

The plugin does not invent an all-clear from unverified Observe fields.

## When readings are not current

Every tile answers **No Response** when the plugin cannot vouch for the value, because a temperature, a mode or a smoke clear from hours ago looks the same as a current one. The one exception is a smoke or CO alarm that was already raised, see [Smoke and CO honesty](#smoke-and-co-honesty). This happens:

- After a restart, until Nest has reported the device. Changes made in that time fail instead of being lost.
- When the feed that carries the reading has been down for about five minutes, or came back without naming the device, or without the mode and setpoints of a thermostat. A short drop, the half-hourly stream recycle and a session renewal are shorter, so they do not show. A device that both feeds report is read from the one that is up. A reading that only REST carries is allowed about 13 minutes without an answer from Nest, because a quiet house can go up to 8 minutes without one.
- When Nest stops reporting the device, or reports a Protect offline. An offline Protect stays on No Response until Nest says that it is back.
- While the plugin is stopped, because the sign-in was rejected or the config cannot be used.

It clears on its own when Nest reports again. Nest takes the mode and the setpoints together, so a change is also refused while the plugin does not know the rest: a temperature while the mode is not current, because an old mode could start a system that someone has switched off, and a mode while the setpoints are not current, because old ones would overwrite the real ones. Turning a thermostat Off is always sent.

Changes to a thermostat reach Nest in the order in which they were made. Those that come while one is on its way go out together, so dragging a slider does not queue up every step. A change waits at most four seconds for an older one that hangs, and Off does not wait at all. It then carries what the older one asked for too. Switching Eco on never cancels an Off that is still on its way. A temperature change or an Off that comes right after "Eco on" does replace it, and HomeKit is told that the Eco change failed.

Nest can still take the older change after the newer one. The plugin then sends the newer one once more, right away. For about four seconds after that, HomeKit can still show the newer change instead of one made at the thermostat. It leaves out what somebody has changed at the thermostat in the meantime, and it does not turn on a thermostat that Nest reports as off. If you press Off while Nest has not answered an older change, and somebody turns the thermostat on by hand within a minute of that change, it can go off once more. Turning it on again, or with another temperature, keeps it on.

A mode, setpoint or Eco change that Nest accepts is shown at once. If Nest does not report it back within a minute, the plugin logs that and goes back to what Nest reports.

## How it works

Two transports, neither a superset of the other:

| Path | Role |
| --- | --- |
| REST `app_launch` + `/v5/subscribe` | Protect alarm state (`topaz`), structure/where, temperature sensors, older thermostat buckets when present |
| Observe (HTTP/2) | Source of truth for modern thermostats; complete Protect inventory |

The plugin unions Observe ∪ REST and records which transport supplied each device. Independent circuit breakers fail fast when Nest's edge returns sustained 5xx or network failures, then probe again after a short cooldown. Auth and 403 paths keep their own handling.

Architecture and the Homebridge 2 update path: [DEVELOPMENT.md](../DEVELOPMENT.md). Wire-level notes: [PROTOCOL.md](PROTOCOL.md).

## Diagnostics

Set `diagnosticsInterval` to `30`–`86400` to log periodic health heartbeats and boot/shutdown snapshots. The heartbeat where health flips from healthy to degraded is a warning; later degraded heartbeats stay at info until it recovers. `0` (default) leaves diagnostics off, and so does a value that is not a number in that range. The log then has a warning.

`structuredLogs` adds a JSON line next to each human summary. Reports cover REST and Observe transport gauges, breaker state, device inventory, and API latency.

Nothing from diagnostics is exposed in HomeKit.

## PagerDuty

This plugin can page through [homebridge-pagerduty](https://github.com/tbaur/homebridge-pagerduty) when something needs attention. It needs Node 22.13 or later.

1. Turn on **Send Signals to PagerDuty** (`pagerdutySignals`) in this plugin's settings.
2. Restart Homebridge.
3. In homebridge-pagerduty's settings, allow homebridge-mynest to page, save, and restart Homebridge again. [Signals from other plugins](https://github.com/tbaur/homebridge-pagerduty/blob/main/docs/SIGNALS.md#let-a-plugin-page) explains each step and what else you can set for each signal.

Each condition below then opens a PagerDuty alert while it is present, and resolves it when it clears.

| Signal | Severity | Active when |
| --- | --- | --- |
| `smoke` | critical | Any Protect reports a smoke warning or emergency |
| `co` | critical | Any Protect reports a carbon monoxide warning or emergency |
| `alarm-feed-stale` | error | The Protect alarm feed has been unavailable for 5 minutes, whatever the cause, so HomeKit may not show a smoke or CO alarm |
| `auth-failed` | error | The plugin stopped because Google rejected the sign-in, Nest rejected a fresh session (HTTP 400 or 401), or the sign-in settings in the config are missing or invalid |

Each signal covers the whole house. The summary does not name the Protect, so check the Nest app for which one is alarming. While the alarm feed is stale, `smoke` and `co` keep their last value. They do not clear until fresh readings arrive. While `auth-failed` is active, `alarm-feed-stale` stays off, so a stopped plugin sends one page. Any other failure, such as HTTP 403 from Google or Nest, a session answer from Nest that the plugin cannot use, an unfamiliar error code or a network outage, keeps retrying and pages `alarm-feed-stale` if it lasts 5 minutes. Each signal is written once its state is known, so a restart does not resolve a page that is still needed. homebridge-pagerduty lists the plugin after its first write, which comes within 5 minutes of startup even if Nest never answers.

## Troubleshooting

1. **Google sign-in was rejected.** The account signed out, its password changed, Google ended the session, or a value was copied incompletely. Copy both values again ([AUTH.md](AUTH.md)). If the log says Nest would not issue a token, the account is not an admin of the home; make it an admin in the Google Home app and restart. If the log says `Google refused the sign-in for now`, or that Nest's session answer is missing something, the plugin has not stopped. It keeps trying, at most an hour apart, and logs `Sign-in works again` when that is over.
2. **Thermostat missing.** Modern thermostats are Observe-only on some accounts. With default logging the plugin warns within about a minute if Observe produced no frames, and again every five minutes if a connected stream goes quiet. Set `debug: true` for stream detail. From a git checkout you can also run `npm run verify` against the live account. See [DEVELOPMENT.md](../DEVELOPMENT.md).
3. **Thermostat in Settings but no room tile.** Remove and re-add the **MyNest** child bridge in the Home app (or whatever you set as **Name**), then assign rooms again. Same-UUID republish does not clear Apple Home's stuck presentation.
4. **Eco / setpoint changes fail or snap back.** Enable **Allow thermostat control**. With control off, the Home app still offers the controls (required for tiles), but the plugin refuses the change. With control on, a log line that says the change was not confirmed means Nest accepted it and did not apply it.
5. **Protect smoke or CO shows a fault or No Response.** REST has no number for that sensor yet, or the REST feed is stale. The tile stays. Turn on `debug` and search the log for `REST topaz` to see the raw `smoke_status` and `co_status`.
6. **No occupancy, or Occupied in an empty room.** Occupancy is `auto_away` inverted. It is omitted for a battery Protect, a missing `auto_away`, an Observe-only Protect, or `exposeProtectOccupancy` off. With occupancy off, the sensor is not on the Protect and the summary does not say Occupied. A room that stays Occupied while the sensor is published is Nest leaving `auto_away` false; that Protect never logs a later summary with `Unoccupied`. With `debug` on, each `REST topaz` line for it shows `auto_away=false`. See [Protect occupancy](#protect-occupancy).
7. **No Response.** The plugin has no current data for that device, see [When readings are not current](#when-readings-are-not-current). Look in the log for `Still stopped`, a rejected sign-in, or an `Observe` warning. If a warning says that Nest changed its format, report it.

Restart Homebridge after any `config.json` edit.

## Related docs

- [README](../README.md): install and short options table
- [AUTH.md](AUTH.md): Google sign-in and copying the two values
- [PROTOCOL.md](PROTOCOL.md): reverse-engineered Nest behaviour
- [DEVELOPMENT.md](../DEVELOPMENT.md): architecture and local setup
- [SECURITY.md](../SECURITY.md)
- [CONTRIBUTING.md](../CONTRIBUTING.md)

## License

Copyright 2026 tbaur

Licensed under the Apache License, Version 2.0. See [LICENSE](../LICENSE) file for details.
