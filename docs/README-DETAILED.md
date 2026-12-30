# homebridge-mynest detailed documentation

The [README](../README.md) shows you how to install the plugin and has a short table of the options. This page has the rest: every option, what HomeKit shows when Nest is quiet, and how to find out what went wrong.

Nest sends its data over two feeds, which these docs call REST and Observe. [How it works](#how-it-works) says what comes from which one.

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
| `name` | `MyNest` | Required by Homebridge. The name in front of this plugin's log lines. |
| `issueToken` | | Required. The URL of the issueToken request from a Google sign-in at home.nest.com. It must be on `https://accounts.google.com/o/oauth2/iframerpc`. See [AUTH.md](AUTH.md). |
| `cookies` | | Required. The `Cookie` header from the same sign-in. It must include Google's `SID` cookie. See [AUTH.md](AUTH.md). |
| `allowThermostatControl` | `false` | Turn this on to send mode, setpoint and Eco changes through Nest BatchUpdateState. While it's off, the Home app still shows the controls, because the tiles need them, but the plugin refuses the change. HomeKit then reports that it failed and keeps the old value, and a scene doesn't count it as done. |
| `exposeGlobalEcoSwitch` | `false` | Adds a Nest Eco Mode switch that sets Eco on every thermostat. To change anything with it, you also need `allowThermostatControl`. If the value is neither `true` nor `false`, the plugin logs that and doesn't remove the switch. |
| `exposeProtectOccupancy` | `true` | Adds an occupancy sensor to a Protect if REST sends its `auto_away` as true or false, and Nest doesn't report that it runs on batteries. If Nest doesn't say how the Protect is powered, you still get the sensor. See [Protect occupancy](#protect-occupancy). |
| `exposeProtectTemperature` | `false` | Adds the temperature and humidity that each Protect measures. If the value is neither `true` nor `false`, the plugin logs that and doesn't remove the sensors. |
| `ignoredDeviceIds` | `[]` | Device IDs or serial numbers that you don't want in HomeKit. |
| `fieldTest` | `false` | Uses Nest's field-test servers. |
| `diagnosticsInterval` | `0` | How many seconds to wait between health lines in the log, from `30` to `86400` (24h). `0` turns them off. See [Diagnostics](#diagnostics). |
| `structuredLogs` | `false` | If diagnostics are on, also logs a JSON line that a program can read, next to each health line. |
| `pagerdutySignals` | `false` | Writes alert conditions to homebridge-pagerduty's signal store. See [PagerDuty](#pagerduty). |
| `debug` | `false` | Logs a lot more detail. The plugin still redacts your credentials. |

Homebridge requires `name` for verified plugins. The plugin uses it as the prefix of its log lines.

## How devices appear

| Nest device | HomeKit accessory | Notes |
| --- | --- | --- |
| Thermostat | Thermostat + Eco Mode switch | Observe is the main source. Newer thermostats may not be in REST at all. You can only change the mode, setpoints and Eco if `allowThermostatControl` is on. `exposeGlobalEcoSwitch` adds an Eco switch for the whole house. |
| Nest Protect | Smoke + CO (+ optional occupancy / temp) | Both sensors are always there. If REST has no number for one, that sensor shows a fault. |
| Temperature Sensor | Temperature Sensor | Battery and temperature (`kryptonite`). If the temperature is missing, the sensor shows a fault and No Response. |

**Thermostats.** You get the Eco Mode switch once Observe reports the thermostat, because REST doesn't carry Eco. The temperature, mode, activity and setpoints show No Response until Nest has reported them. If Nest reports a real 0°C, you see 0°C.

If the thermostat follows a Temperature Sensor, its current temperature changes with that sensor. If that sensor's reading isn't current, the thermostat shows what it measures itself.

**Protects.** The smoke and CO tiles stay inactive while the sensor has no REST number or the REST feed is stale, even if Observe says the Protect is online. A clear that's no longer current shows No Response. Observe can still tell you that the battery is low.

**Temperature Sensors.** HomeKit starts a temperature at 0°C, and the plugin doesn't treat that as a reading. You only get a battery level once Nest reports one.

The plugin doesn't cover cameras, doorbells, Yale locks, or Home/Away structure switches. That list is also in [SECURITY.md](../SECURITY.md).

A device only leaves HomeKit after Nest has confirmed that it's gone. In both Observe and REST, that takes two complete lists in a row without it, and a list that looks cut short doesn't count. After a restart, a cached device that Nest hasn't named yet stays until two settled Observe snapshots have both left it out.

A short cloud problem, a start with only REST, or a rejected sign-in stops the updates, but it doesn't remove your thermostats, Protects, or temperature sensors. After a rejected sign-in, copy new values and restart Homebridge.

## Protect occupancy

Nest doesn't give other software a reliable stream of motion events from a Protect.

What you get instead is Nest's own view of whether somebody is there, from REST's `auto_away`. If `auto_away` is false, the sensor says Occupied. After the room empties, Nest waits about **ten minutes** before it changes this, and it changes it back when there's activity again. Don't build an automation that needs motion as fast as the Protect's own pathlight.

The plugin adds the sensor when REST sends `auto_away` as true or false, and Nest doesn't report that the Protect runs on batteries. In these cases you don't get a sensor, because it would be stuck on an empty house:

- The Protect runs on batteries. The plugin knows that if REST's `line_power_present` is false, or, when REST leaves that field out, if Observe has a `wall_power` trait that doesn't report `present`.
- REST lists the Protect, but leaves out `auto_away`.
- The Protect is only in Observe, so there's no `auto_away` from REST. If the sensor is already in HomeKit, it stays and shows a fault while REST hasn't listed the house yet.
- `exposeProtectOccupancy` is off.

If Nest sends `auto_away` as true or false but doesn't say how the Protect is powered, you still get the sensor. The plugin logs when it adds or removes the sensor, and why it removed it. Once the sensor is gone, a later restart doesn't log that again.

If REST goes stale later, the sensor keeps its last reading, but the plugin marks it inactive and faulted. After a while it shows No Response, like any other reading. See [When readings are not current](#when-readings-are-not-current).

Each Protect logs a summary line when its state changes, such as `Zone One Protect: Smoke ok, CO ok`. It only says `Occupied` or `Unoccupied` while that Protect has the occupancy sensor, so you don't see either one if occupancy is turned off.

With `debug` on, you also see the raw fields each time REST sends an object for a Protect: `REST topaz auto_away=... smoke_status=... co_status=...`. `absent` means that Nest didn't send that field.

## Smoke and CO honesty

Every Protect has a smoke sensor and a CO sensor. They go by the `smoke_status` and `co_status` numbers from REST. While REST is live, `0` is clear, and `1` or any higher whole number is detected. That includes `1`, which is Nest's heads-up value. If the number is negative, isn't a whole number, or is missing, the sensor shows a fault, and the plugin doesn't report a clear.

The sensor itself stays and shows No Response, so your rooms and automations don't lose it. A Protect that's only in Observe looks like this until REST reports a number.

If REST goes down later, the tiles stay in HomeKit, and the plugin marks them inactive and faulted as soon as it counts the feed as stale. The Home app and automations can ignore those marks, so a clear also turns into **No Response**. That happens once Nest hasn't answered for about 13 minutes, and at once when the plugin stops or Nest reports the Protect offline.

A smoke or CO alarm that was already raised is different. It stays raised until Nest reports a clear, even across a restart. That clear also ends the alarm for a Protect that's offline, and the tile stays inactive and faulted.

`app_launch` is the REST call that asks for everything on the account. If its answer is empty, or has under half the objects that the plugin knew before, it doesn't count as an answer for any of this.

Observe can still tell you that the battery is low. The smoke and CO tiles stay inactive while the REST feed is stale, even if Observe says the Protect is online.

Observe has smoke and CO fields too, but nobody has verified what they mean, so the plugin never uses them to say that all is clear.

## When readings are not current

Every tile shows **No Response** when the plugin can't be sure that the value is current, because a temperature, a mode or a smoke clear from hours ago looks the same as a new one. The one exception is a smoke or CO alarm that was already raised. See [Smoke and CO honesty](#smoke-and-co-honesty).

You see No Response:

- After a restart, until Nest has reported the device. If you make a change in that time, HomeKit tells you that it failed, so it doesn't get lost without you knowing.
- When the feed that carries the reading has been down for about five minutes. The same goes if the feed came back without naming the device, or without the mode and setpoints of a thermostat.
- When Nest stops reporting the device, or reports a Protect offline. An offline Protect stays on No Response until Nest says that it's back.
- While the plugin is stopped, because the sign-in was rejected or the plugin can't use the config.

**No Response** goes away by itself when Nest reports again.

You won't notice a short drop, the new stream every half hour, or a session renewal, because they take less than five minutes. If both feeds report a device, the plugin reads it from the one that's up. If only REST carries a reading, the plugin allows about 13 minutes without an answer from Nest, because a quiet house can go up to 8 minutes without one.

Nest takes the mode and the setpoints together. So the plugin also refuses a change while it doesn't know the rest:

- It refuses a temperature while the mode isn't current, because an old mode could start a system that somebody has switched off.
- It refuses a mode while the setpoints aren't current, because the old ones would overwrite the real ones.

The plugin always sends an Off.

Changes to a thermostat reach Nest in the order you made them. If you make more changes while one is on its way, those go out together, so dragging a slider doesn't queue up every step. If an older change hangs, the next one waits at most four seconds for it, and an Off doesn't wait at all. The newer change then carries what the older one asked for too.

Turning Eco on never cancels an Off that's still on its way. But if you change the temperature or press Off right after "Eco on", that does replace the Eco change, and HomeKit is told that the Eco change failed.

Nest can still take the older change after the newer one. If it does, the plugin sends the newer one once more, right away. For about four seconds after that, HomeKit can still show the newer change instead of one that somebody made at the thermostat. The plugin leaves out anything that somebody has changed at the thermostat in the meantime, and it doesn't turn on a thermostat that Nest reports as off.

There's one case where this can turn a thermostat off again. It happens if you press Off while Nest hasn't answered an older change, and somebody turns the thermostat on by hand within a minute of that older change. If they turn it on again, or turn it on with another temperature, it stays on.

When Nest accepts a mode, setpoint or Eco change, you see it at once. If Nest doesn't report it back within a minute, the plugin logs that and goes back to what Nest reports.

## How it works

Nest has two feeds, and neither one has everything:

| Path | Role |
| --- | --- |
| REST `app_launch` + `/v5/subscribe` | Protect alarm state (`topaz`), structure/where, temperature sensors, and older thermostat buckets if the account has them |
| Observe (HTTP/2) | The main source for newer thermostats, and the complete list of Protects |

The plugin puts both lists together and records which feed each device came from. REST and Observe have separate circuit breakers. If Nest's servers keep answering with 5xx errors, or the network keeps failing, requests to the affected feed fail fast, and the plugin tries again after a short pause. It handles a rejected sign-in and HTTP 403 separately.

[DEVELOPMENT.md](../DEVELOPMENT.md) explains the architecture, and how updates reach HomeKit on Homebridge 2. [PROTOCOL.md](PROTOCOL.md) has the details of what goes over the wire.

## Diagnostics

If you set `diagnosticsInterval` to a number from `30` to `86400`, the plugin logs a health line every time that many seconds have passed. It also logs a snapshot when it starts and when it shuts down. The health line where health goes from healthy to degraded is a warning. While health stays degraded, the ones after it are info lines.

`0` (the default) turns diagnostics off. If you enter a number between `0` and `30`, the plugin uses `30`. If the value is less than `0`, more than `86400`, or not a number, diagnostics stay off. The log has a warning when the plugin doesn't use the value you entered.

`structuredLogs` adds a JSON line next to each health line. The reports cover the state of REST and Observe, the circuit breakers, how many devices there are, and how long the API takes to answer.

HomeKit doesn't show anything from diagnostics.

## PagerDuty

This plugin can page you through [homebridge-pagerduty](https://github.com/tbaur/homebridge-pagerduty) when something needs attention. It needs Node 22.13 or later.

1. Turn on **Send Signals to PagerDuty** (`pagerdutySignals`) in this plugin's settings.
2. Restart Homebridge.
3. In homebridge-pagerduty's settings, allow homebridge-mynest to page, save, and restart Homebridge again. [Signals from other plugins](https://github.com/tbaur/homebridge-pagerduty/blob/main/docs/SIGNALS.md#let-a-plugin-page) explains each step, and what else you can set for each signal.

Each of these opens a PagerDuty alert when it starts, and resolves the alert when it's over:

| Signal | Severity | Active when |
| --- | --- | --- |
| `smoke` | critical | Any Protect reports a smoke warning or emergency |
| `co` | critical | Any Protect reports a carbon monoxide warning or emergency |
| `alarm-feed-stale` | error | The Protect alarm feed has been unavailable for 5 minutes, whatever the cause, so HomeKit may not show a smoke or CO alarm |
| `auth-failed` | error | The plugin stopped because Google rejected the sign-in, because Nest rejected a new session (HTTP 400 or 401), or because the sign-in settings in the config are missing or invalid |

Each signal covers the whole house. The summary doesn't name the Protect, so check the Nest app to see which one is alarming.

While the alarm feed is stale, `smoke` and `co` keep their last value. They don't clear until fresh readings arrive.

While `auth-failed` is active, `alarm-feed-stale` stays off, so you get one page when the plugin stops. After any other failure, the plugin keeps trying, and it pages `alarm-feed-stale` if the failure lasts 5 minutes. That could be HTTP 403 from Google or Nest, a session answer from Nest that the plugin can't use, an error code it doesn't know, or a network outage.

The plugin only writes a signal once it knows its state, so a restart doesn't resolve a page that you still need. homebridge-pagerduty lists the plugin after its first write, which comes within 5 minutes of startup, even if Nest never answers.

## Troubleshooting

1. **Google sign-in was rejected.** The account was signed out, its password changed, Google ended the session, or part of a value was missing when you copied it. Copy both values again ([AUTH.md](AUTH.md)). If the log says that Nest would not issue a token, the account isn't an admin of the home. Make it an admin in the Google Home app, and restart Homebridge. If the log says `Google refused the sign-in for now`, or that Nest's session answer is missing something, the plugin hasn't stopped. It keeps trying, with at most an hour between tries, and logs `Sign-in works again` when that's over.
2. **Thermostat missing.** On some accounts, newer thermostats are only in Observe. About a minute after startup, the plugin logs a warning if Observe hasn't sent anything yet. After that, it checks every five minutes, and warns if Observe still hasn't sent anything, or has been quiet for more than ten minutes. You see these warnings without `debug`. Set `debug: true` to see more about the stream. If you have a git checkout, you can also run `npm run verify` with your real account. See [DEVELOPMENT.md](../DEVELOPMENT.md).
3. **The thermostat is in Settings, but has no tile in a room.** In the Home app, remove the **MyNest** child bridge (or whatever you set as **Name**) and add it again. Then assign the rooms again. The Home app is stuck, and publishing the accessory again with the same UUID doesn't fix that.
4. **Eco or setpoint changes fail or jump back.** Turn on **Allow thermostat control**. While it's off, the Home app still shows the controls, because the tiles need them, but the plugin refuses the change. If it's on and the log says that a change wasn't confirmed, Nest accepted the change but didn't report it back in time, so it may not have applied it.
5. **A Protect shows a fault or No Response for smoke or CO.** REST doesn't have a number for that sensor yet, or the REST feed is stale. The tile stays. Turn on `debug`, and search the log for `REST topaz` to see the raw `smoke_status` and `co_status`.
6. **There's no occupancy sensor, or it says Occupied in an empty room.** Occupancy is the opposite of `auto_away`. You don't get the sensor if the Protect runs on batteries, if `auto_away` is missing, if the Protect is only in Observe, or if `exposeProtectOccupancy` is off. When that setting is off, the summary line doesn't say Occupied either. If you do have the sensor and the room stays Occupied, Nest is leaving `auto_away` false, and that Protect never logs a later summary with `Unoccupied`. With `debug` on, each `REST topaz` line for it shows `auto_away=false`. See [Protect occupancy](#protect-occupancy).
7. **No Response.** The plugin has no current data for that device. See [When readings are not current](#when-readings-are-not-current). Look in the log for `Still stopped`, a rejected sign-in, or an `Observe` warning. If a warning says that Nest may have changed its format, please report it.

Restart Homebridge after any change to `config.json`.

## Related docs

- [README](../README.md): how to install the plugin, and a short table of the options
- [AUTH.md](AUTH.md): the Google sign-in, and how to copy the two values
- [PROTOCOL.md](PROTOCOL.md): how Nest behaves, found by reverse engineering
- [DEVELOPMENT.md](../DEVELOPMENT.md): the architecture and the local setup
- [SECURITY.md](../SECURITY.md)
- [CONTRIBUTING.md](../CONTRIBUTING.md)

## License

Copyright 2026 tbaur

Licensed under the Apache License, Version 2.0. See [LICENSE](../LICENSE) file for details.
