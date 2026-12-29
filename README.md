# homebridge-mynest

[![Tests](https://github.com/tbaur/homebridge-mynest/actions/workflows/test.yml/badge.svg)](https://github.com/tbaur/homebridge-mynest/actions/workflows/test.yml)
[![npm version](https://img.shields.io/npm/v/homebridge-mynest?style=flat-square)](https://www.npmjs.com/package/homebridge-mynest)
[![npm downloads](https://img.shields.io/npm/dt/homebridge-mynest?style=flat-square)](https://www.npmjs.com/package/homebridge-mynest)
[![Node.js](https://img.shields.io/badge/node-22%20%7C%7C%2024%20%7C%7C%2026-green)](https://nodejs.org)
[![certified-by-homebridge](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/homebridge/plugins/latest/assets/badges/homebridge-mynest.json&style=flat)](https://github.com/homebridge/plugins/wiki/Certified-by-Homebridge)
[![Homebridge](https://img.shields.io/badge/homebridge-2.x-purple)](https://homebridge.io)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

Expose Nest thermostats, Nest Protect smoke/CO alarms, and Nest Temperature Sensors in Apple HomeKit through Homebridge, signing in with a Google account.

## Features

### Device Support
- **Thermostats:** temperature, mode, activity, setpoints, humidity when Nest reports it, plus an Eco Mode switch per thermostat
- **Optional house-wide Eco switch:** `exposeGlobalEcoSwitch`
- **Thermostat writes:** mode, setpoints, and Eco only when **Allow thermostat control** is on (off by default)
- **Nest Protect:** smoke and CO sensors on every Protect. A missing REST reading is a fault, not a missing tile. Battery-low status can still come from Observe. The smoke and CO tiles stay inactive while that sensor has no REST number or the REST feed is stale, including when Observe says the Protect is online
- **Optional Protect occupancy and temperature**
- **Temperature Sensors:** Nest Temperature Sensor (kryptonite) pucks
- **Dual transport:** Nest REST subscribe merged with HTTP/2 Observe, so Observe-only devices still appear

### Reliability
- **Signs itself in:** copy two values from a browser once; the plugin renews its Nest session about every hour
- **No accessory churn** on a cloud blip or a rejected sign-in. Devices leave HomeKit only after Nest-confirmed drops
- **No old readings shown as current:** a tile shows **No Response** when its Nest feed has been gone for minutes, and until Nest has reported it after a restart. A smoke or CO alarm that was already raised stays raised until Nest reports a clear, see [Smoke and CO honesty](docs/README-DETAILED.md#smoke-and-co-honesty)
- **Circuit breakers** on REST and Observe so a dead Nest edge fails fast
- **Diagnostics** *(optional):* health heartbeats in the Homebridge log, with one warning when health becomes degraded
- **PagerDuty** *(optional, off by default):* page when a Protect detects smoke or CO, the Protect alarm feed has been stale for 5 minutes, or the plugin has stopped because Google rejected the sign-in. Needs Node 22.13 or later. On an older Node 22 the plugin still runs and skips the page. See [PagerDuty](docs/README-DETAILED.md#pagerduty)

### Quality
- A per-area test coverage floor, and a CI step that fails if the suite leaks an open handle
- **Built for Homebridge 2:** stored getters and `updateValue(...)`, not the removed `getValue()`
- **Secret hygiene:** cookies, tokens, and the account email are redacted from logs
- **No analytics**

Every option, occupancy caveat, and troubleshooting step is in [Detailed documentation](docs/README-DETAILED.md).

## Quick Start

### 1. Install

**Homebridge UI** (recommended): Plugins → Search `mynest` → Install

```bash
npm install -g homebridge-mynest
```

### 2. Copy the sign-in values

Sign in at [home.nest.com](https://home.nest.com) with a dedicated Google account that is an admin of your home, and copy the **Issue Token URL** and the **Cookies** from the browser's developer tools. Steps and threat model: [docs/AUTH.md](docs/AUTH.md).

Treat the Cookies like a password. They sign in to the whole Google account, which is why the account should be one used only for Homebridge.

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

Thermostats, Protects, and temperature sensors appear in the Home app as Nest reports them. The log should show `Connected to Nest`, then one `Adding ...` line per device, then `Platform ready`.

Thermostat control stays off until you enable **Allow thermostat control**. Optionally enable **Expose global Eco switch**.

## Supported Devices

| Nest device | HomeKit accessory | Notes |
| --- | --- | --- |
| Thermostat | Thermostat + Eco Mode switch | Observe is source of truth. Writes need `allowThermostatControl`. |
| Nest Protect | Smoke + CO (+ optional occupancy / temp) | Smoke and CO stay published. A missing REST number faults that sensor, which then shows No Response. Occupancy is ~10-minute presence, not motion. |
| Temperature Sensor | Temperature Sensor | Battery + temperature. A missing temperature faults the sensor and shows No Response. |

Cameras, doorbells, Yale locks, and Home/Away structure switches are out of scope.

## Configuration Options

`name` is required by Homebridge verified plugins and identifies this instance in the logs (defaults to `MyNest`).

| Option | Default | Description |
| --- | --- | --- |
| `name` | `MyNest` | Required. Plugin instance name in Homebridge logs. |
| `issueToken` | — | Required. Issue Token URL from the Google sign-in. See [docs/AUTH.md](docs/AUTH.md). |
| `cookies` | — | Required. Cookie header from the same sign-in. See [docs/AUTH.md](docs/AUTH.md). |
| `allowThermostatControl` | `false` | Send mode/setpoint/Eco changes to Nest. While off, the plugin refuses them. |
| `exposeGlobalEcoSwitch` | `false` | One switch that sets Eco on every thermostat. Writes still need `allowThermostatControl`. |
| `exposeProtectOccupancy` | `true` | Occupancy from REST `auto_away` when that field is a boolean and the Protect is not reported as battery-powered. Unknown power does not hide a boolean Nest already sent. |
| `exposeProtectTemperature` | `false` | Temperature/humidity measured by each Protect. |
| `ignoredDeviceIds` | `[]` | Device IDs or serials to leave out of HomeKit. |
| `fieldTest` | `false` | Use Nest field-test hosts. |
| `diagnosticsInterval` | `0` | Seconds between health heartbeats; `0` off, else `30`–`86400`. |
| `structuredLogs` | `false` | With diagnostics, also emit a JSON line. |
| `pagerdutySignals` | `false` | Page through homebridge-pagerduty. Off until turned on. See [PagerDuty](docs/README-DETAILED.md#pagerduty). |
| `debug` | `false` | Verbose logging; credentials are redacted. |

The [detailed documentation](docs/README-DETAILED.md#full-configuration-reference) explains each option and what happens when REST or Observe is down.

## Not Working?

1. **Google sign-in was rejected:** the account signed out, its password changed, or a value was copied incompletely. Copy both values again ([docs/AUTH.md](docs/AUTH.md)).
2. **Thermostat missing:** modern thermostats are Observe-only on some accounts. Enable `debug` for stream detail.
3. **Eco / setpoint changes fail or snap back:** enable **Allow thermostat control**.
4. **Protect smoke/CO shows a fault or No Response:** REST has not supplied that sensor's number, or the REST feed is stale. The tile stays. With `debug` on, a `REST topaz` line shows the raw `smoke_status` and `co_status` Nest sent.
5. **No occupancy, or a room that stays Occupied:** occupancy is Nest's `auto_away` inverted (false means Occupied), not motion. It is omitted for a battery Protect, when `auto_away` is missing, or when `exposeProtectOccupancy` is off. With occupancy off, the sensor is not on the Protect and the summary does not say Occupied. A stuck Occupied, while the sensor is published, is that boolean staying false. The Protect's summary line shows the change when it happens, such as `Zone One Protect: Smoke ok, CO ok, Occupied`.
6. **No Response:** Nest has not sent current data for it. It clears on its own when Nest reports the device again. If it does not, look in the log for a rejected sign-in or an `Observe` warning.

The [full troubleshooting list](docs/README-DETAILED.md#troubleshooting) covers more cases, including a stuck Home app tile.

## Security

This plugin holds Google sign-in cookies in Homebridge's plaintext `config.json`. Anyone who can read that file can sign in to that Google account and control the home. Use a dedicated account, secure the host, sign the account out if the cookies may have leaked, and never paste them into issues or logs.

See [SECURITY.md](SECURITY.md) and [docs/AUTH.md](docs/AUTH.md).

## Requirements

- **Homebridge 2.x**
- **Node.js 22, 24, or 26.** PagerDuty signals need 22.13 or later; the rest of the plugin does not
- A Google account that is an admin of the home with your Nest devices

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
