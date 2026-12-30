# homebridge-mynest

[![Tests](https://github.com/tbaur/homebridge-mynest/actions/workflows/test.yml/badge.svg)](https://github.com/tbaur/homebridge-mynest/actions/workflows/test.yml)
[![npm version](https://img.shields.io/npm/v/homebridge-mynest?style=flat-square)](https://www.npmjs.com/package/homebridge-mynest)
[![npm downloads](https://img.shields.io/npm/dt/homebridge-mynest?style=flat-square)](https://www.npmjs.com/package/homebridge-mynest)
[![Node.js](https://img.shields.io/badge/node-22%20%7C%7C%2024%20%7C%7C%2026-green)](https://nodejs.org)
[![certified-by-homebridge](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/homebridge/plugins/latest/assets/badges/homebridge-mynest.json&style=flat)](https://github.com/homebridge/plugins/wiki/Certified-by-Homebridge)
[![Homebridge](https://img.shields.io/badge/homebridge-2.x-purple)](https://homebridge.io)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

See your Nest thermostats, Nest Protect smoke and CO alarms, and Nest Temperature Sensors in Apple Home. This Homebridge plugin signs in with a Google account.

## Features

### Device Support
- **Thermostats:** temperature, mode, activity, setpoints, and humidity if Nest reports it. Each thermostat also gets an Eco Mode switch
- **One Eco switch for the whole house,** if you want it: `exposeGlobalEcoSwitch`
- **Changing a thermostat:** the plugin only sends mode, setpoint and Eco changes if you turn on **Allow thermostat control**. It's off by default
- **Nest Protect:** every Protect gets a smoke sensor and a CO sensor. Both go by Nest's REST feed. If REST has no reading for one, that sensor shows a fault, but its tile doesn't go away. The tile stays inactive while the sensor has no REST number or the REST feed is stale, even if Nest's other feed, Observe, says the Protect is online. Observe can still tell you that the battery is low
- **Protect occupancy and temperature,** both optional
- **Temperature Sensors:** the Nest Temperature Sensor pucks, which Nest calls kryptonite
- **Both Nest feeds:** the plugin merges REST subscribe with the HTTP/2 Observe stream, so a device that's only in Observe still shows up

### Reliability
- **Signs itself in:** you copy two values from a browser once, and the plugin renews its Nest session about every hour
- **Accessories stay in HomeKit** when the cloud has a short problem or the sign-in is rejected. A device only leaves HomeKit after Nest has confirmed that it's gone
- **Old readings don't pass for current ones:** a tile shows **No Response** when its Nest feed has been gone for minutes, and after a restart until Nest has reported it. If a smoke or CO alarm was already raised, it stays raised until Nest reports a clear. See [Smoke and CO honesty](docs/README-DETAILED.md#smoke-and-co-honesty)
- **Circuit breakers** on REST and Observe. If one of Nest's servers is down, requests to it fail fast
- **Diagnostics** *(optional):* regular health lines in the Homebridge log, with one warning when health becomes degraded
- **PagerDuty** *(optional, off by default):* pages you when a Protect detects smoke or CO, when the Protect alarm feed has been stale for 5 minutes, or when the plugin has stopped because Google rejected the sign-in. It needs Node 22.13 or later. On an older Node 22, the plugin still runs, but it doesn't page you. See [PagerDuty](docs/README-DETAILED.md#pagerduty)

### Quality
- Each area of the code has a minimum test coverage, and a CI step fails if the test suite leaks an open handle
- **Built for Homebridge 2:** it uses stored getters and `updateValue(...)`, because Homebridge 2 removed `getValue()`
- **Secrets stay out of the log:** the plugin redacts cookies, tokens, and the account email
- **No analytics**

The [detailed documentation](docs/README-DETAILED.md) explains every option, what occupancy can and can't tell you, and how to fix problems.

## Quick Start

### 1. Install

In the **Homebridge UI** (recommended), open Plugins, search for `mynest`, and install it. Or run this:

```bash
npm install -g homebridge-mynest
```

### 2. Copy the sign-in values

Sign in at [home.nest.com](https://home.nest.com) with a Google account that you only use for Homebridge and that's an admin of your home. Then copy the **Issue Token URL** and the **Cookies** from the browser's developer tools. [docs/AUTH.md](docs/AUTH.md) shows you how, and explains the risk.

Treat the Cookies like a password. They sign in to the whole Google account, and that's why you should only use the account for Homebridge.

### 3. Configure

Use the Homebridge UI, or add the platform to `config.json`:

```json
{
  "platforms": [
    {
      "platform": "MyNest",
      "name": "MyNest",
      "issueToken": "https://accounts.google.com/o/oauth2/iframerpc?action=issueToken&...",
      "cookies": "SID=...; HSID=...; ..."
    }
  ]
}
```

### 4. Restart Homebridge

Thermostats, Protects, and temperature sensors appear in the Home app as Nest reports them. In the log, you should see `Connected to Nest`, one `Adding ...` line for each device, and `Platform ready`. The line for a thermostat can come after `Platform ready`, because Observe usually answers a little later than REST.

You can't change a thermostat until you turn on **Allow thermostat control**. If you want one Eco switch for the whole house, turn on **Expose global Eco switch**.

## Supported Devices

| Nest device | HomeKit accessory | Notes |
| --- | --- | --- |
| Thermostat | Thermostat + Eco Mode switch | Observe is the main source. You can only make changes if `allowThermostatControl` is on. |
| Nest Protect | Smoke + CO (+ optional occupancy / temp) | The smoke and CO sensors are always there. If REST has no number for one, that sensor shows a fault and No Response. Occupancy means that Nest saw somebody in the last ~10 minutes. It isn't motion. |
| Temperature Sensor | Temperature Sensor | Battery and temperature. If the temperature is missing, the sensor shows a fault and No Response. |

The plugin doesn't cover cameras, doorbells, Yale locks, or Home/Away structure switches.

## Configuration Options

Homebridge requires a `name` for verified plugins. It's how you recognize this plugin in the log, and it's `MyNest` unless you change it.

| Option | Default | Description |
| --- | --- | --- |
| `name` | `MyNest` | Required. The name you see in the Homebridge log. |
| `issueToken` | | Required. The Issue Token URL from the Google sign-in. See [docs/AUTH.md](docs/AUTH.md). |
| `cookies` | | Required. The Cookie header from the same sign-in. See [docs/AUTH.md](docs/AUTH.md). |
| `allowThermostatControl` | `false` | Sends mode, setpoint and Eco changes to Nest. While it's off, the plugin refuses them. |
| `exposeGlobalEcoSwitch` | `false` | Adds one switch that sets Eco on every thermostat. To change anything with it, you also need `allowThermostatControl`. |
| `exposeProtectOccupancy` | `true` | Adds an occupancy sensor to a Protect if REST sends its `auto_away` as true or false, and Nest doesn't report that it runs on batteries. If Nest doesn't say how the Protect is powered, you still get the sensor. |
| `exposeProtectTemperature` | `false` | Adds the temperature and humidity that each Protect measures. |
| `ignoredDeviceIds` | `[]` | Device IDs or serial numbers that you don't want in HomeKit. |
| `fieldTest` | `false` | Uses Nest's field-test servers. |
| `diagnosticsInterval` | `0` | How many seconds to wait between health lines, from `30` to `86400`. `0` turns them off. |
| `structuredLogs` | `false` | If diagnostics are on, also logs a JSON line. |
| `pagerdutySignals` | `false` | Pages you through homebridge-pagerduty. It's off until you turn it on. See [PagerDuty](docs/README-DETAILED.md#pagerduty). |
| `debug` | `false` | Logs a lot more detail. The plugin still redacts your credentials. |

The [detailed documentation](docs/README-DETAILED.md#full-configuration-reference) explains each option, and what happens when REST or Observe is down.

## Not Working?

1. **Google sign-in was rejected:** the account was signed out, its password changed, or part of a value was missing when you copied it. Copy both values again ([docs/AUTH.md](docs/AUTH.md)).
2. **A thermostat is missing:** on some accounts, newer thermostats are only in Observe. Turn on `debug` to see more about that stream.
3. **Eco or setpoint changes fail or jump back:** turn on **Allow thermostat control**.
4. **A Protect shows a fault or No Response for smoke or CO:** REST hasn't sent a number for that sensor, or the REST feed is stale. The tile stays. With `debug` on, a `REST topaz` line shows the raw `smoke_status` and `co_status` that Nest sent.
5. **There's no occupancy sensor, or a room stays Occupied:** occupancy isn't motion. It's the opposite of Nest's `auto_away`, so false means Occupied. You don't get the sensor if the Protect runs on batteries, if `auto_away` is missing, or if `exposeProtectOccupancy` is off. When that setting is off, the Protect's summary line doesn't say Occupied either. If you do have the sensor and it's stuck on Occupied, `auto_away` is staying false. When occupancy changes, you see that in the Protect's summary line, such as `Zone One Protect: Smoke ok, CO ok, Occupied`.
6. **No Response:** Nest hasn't sent current data for the device. It goes away by itself when Nest reports the device again. If it doesn't, look in the log for a rejected sign-in or an `Observe` warning.

The [full troubleshooting list](docs/README-DETAILED.md#troubleshooting) covers more cases, including a tile that's stuck in the Home app.

## Security

Homebridge keeps this plugin's Google sign-in cookies in plain text in `config.json`. Anyone who can read that file can sign in to that Google account and control your home. Use an account that's only for Homebridge, and protect the machine that Homebridge runs on. If the cookies may have leaked, sign the account out. Never paste them into issues or logs.

See [SECURITY.md](SECURITY.md) and [docs/AUTH.md](docs/AUTH.md).

## Requirements

- **Homebridge 2.x**
- **Node.js 22, 24, or 26.** PagerDuty signals need 22.13 or later, but the rest of the plugin doesn't
- A Google account that's an admin of the home with your Nest devices

## More Info

- [Detailed documentation](docs/README-DETAILED.md)
- [Authentication](docs/AUTH.md)
- [Protocol notes](docs/PROTOCOL.md)
- [Development](DEVELOPMENT.md)
- [Contributing](CONTRIBUTING.md)
- [Security policy](SECURITY.md)
- [Changelog](CHANGELOG.md)
- [Report issues](https://github.com/tbaur/homebridge-mynest/issues)

## Trademarks

homebridge-mynest is an independent project. It is not affiliated with or endorsed by Google. Nest, Nest Protect, and Nest Temperature Sensor are trademarks of Google LLC.

## License

Copyright 2026 tbaur

Licensed under the Apache License, Version 2.0. See [LICENSE](LICENSE) file for details.
