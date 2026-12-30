# Changelog

All notable changes to this project are documented here. From the first release onward, [release-please](https://github.com/googleapis/release-please) owns this file — do not hand-edit version headings after `0.1.0` ships.

## [3.0.7](https://github.com/tbaur/homebridge-mynest/compare/v3.0.6...v3.0.7) (2026-12-29)


### Bug Fixes

* show the donation link in the Homebridge UI ([#120](https://github.com/tbaur/homebridge-mynest/issues/120)) ([07f66a1](https://github.com/tbaur/homebridge-mynest/commit/07f66a1eb904749ffd3570fd9fa17a66b12e0f8c))

## [3.0.6](https://github.com/tbaur/homebridge-mynest/compare/v3.0.5...v3.0.6) (2026-12-29)


### Documentation

* show the Certified by Homebridge badge ([#118](https://github.com/tbaur/homebridge-mynest/issues/118)) ([af416fa](https://github.com/tbaur/homebridge-mynest/commit/af416fa14732a3acd1d230bbf1ab3d22cc2118a4))

## [3.0.5](https://github.com/tbaur/homebridge-mynest/compare/v3.0.4...v3.0.5) (2026-12-29)


### Bug Fixes

* do not show 20 degrees for a new thermostat before Nest reports one ([e78c97e](https://github.com/tbaur/homebridge-mynest/commit/e78c97efa68b7b40d92c317f2e4fddf4d8eb6637))
* go back to what Nest reports when it never confirms a change ([e78c97e](https://github.com/tbaur/homebridge-mynest/commit/e78c97efa68b7b40d92c317f2e4fddf4d8eb6637))
* keep a thermostat off when a retry follows an Off at the wall ([e78c97e](https://github.com/tbaur/homebridge-mynest/commit/e78c97efa68b7b40d92c317f2e4fddf4d8eb6637))
* keep an Off that an older, slower request would undo ([e78c97e](https://github.com/tbaur/homebridge-mynest/commit/e78c97efa68b7b40d92c317f2e4fddf4d8eb6637))
* keep devices that Nest reports late on a slow connection ([e78c97e](https://github.com/tbaur/homebridge-mynest/commit/e78c97efa68b7b40d92c317f2e4fddf4d8eb6637))
* keep Protect alarms running while a Google sign-in cannot renew ([e78c97e](https://github.com/tbaur/homebridge-mynest/commit/e78c97efa68b7b40d92c317f2e4fddf4d8eb6637))
* keep Protect temperature and occupancy sensors through startup ([e78c97e](https://github.com/tbaur/homebridge-mynest/commit/e78c97efa68b7b40d92c317f2e4fddf4d8eb6637))
* keep the Eco switch and sensors when their setting is not valid ([e78c97e](https://github.com/tbaur/homebridge-mynest/commit/e78c97efa68b7b40d92c317f2e4fddf4d8eb6637))
* keep the Nest account ID and device IDs out of error lines ([e78c97e](https://github.com/tbaur/homebridge-mynest/commit/e78c97efa68b7b40d92c317f2e4fddf4d8eb6637))
* keep trying when Google or Nest refuses a sign-in for now ([e78c97e](https://github.com/tbaur/homebridge-mynest/commit/e78c97efa68b7b40d92c317f2e4fddf4d8eb6637))
* leave out a battery level that Nest never reported ([e78c97e](https://github.com/tbaur/homebridge-mynest/commit/e78c97efa68b7b40d92c317f2e4fddf4d8eb6637))
* refuse a temperature change while the thermostat's mode is unknown ([e78c97e](https://github.com/tbaur/homebridge-mynest/commit/e78c97efa68b7b40d92c317f2e4fddf4d8eb6637))
* refuse changes made before Nest has reported a thermostat ([e78c97e](https://github.com/tbaur/homebridge-mynest/commit/e78c97efa68b7b40d92c317f2e4fddf4d8eb6637))
* report a change as failed when thermostat control is off ([e78c97e](https://github.com/tbaur/homebridge-mynest/commit/e78c97efa68b7b40d92c317f2e4fddf4d8eb6637))
* show No Response instead of old thermostat, Eco and sensor readings ([e78c97e](https://github.com/tbaur/homebridge-mynest/commit/e78c97efa68b7b40d92c317f2e4fddf4d8eb6637))
* show No Response, not an old "clear", for smoke and CO ([#115](https://github.com/tbaur/homebridge-mynest/issues/115)) ([e78c97e](https://github.com/tbaur/homebridge-mynest/commit/e78c97efa68b7b40d92c317f2e4fddf4d8eb6637))
* show the same temperature on both phones when two change it ([e78c97e](https://github.com/tbaur/homebridge-mynest/commit/e78c97efa68b7b40d92c317f2e4fddf4d8eb6637))
* start with a warning when the diagnostics interval cannot be used ([e78c97e](https://github.com/tbaur/homebridge-mynest/commit/e78c97efa68b7b40d92c317f2e4fddf4d8eb6637))
* switch Eco in every room before HomeKit gives up waiting ([e78c97e](https://github.com/tbaur/homebridge-mynest/commit/e78c97efa68b7b40d92c317f2e4fddf4d8eb6637))

## [3.0.4](https://github.com/tbaur/homebridge-mynest/compare/v3.0.3...v3.0.4) (2026-12-29)


### Bug Fixes

* declare HomeKit (HAP) support in the package keywords ([#111](https://github.com/tbaur/homebridge-mynest/issues/111)) ([0fb6b9f](https://github.com/tbaur/homebridge-mynest/commit/0fb6b9f391251b0e9d10b334c9ddbcde90df2ce0))

## [3.0.3](https://github.com/tbaur/homebridge-mynest/compare/v3.0.2...v3.0.3) (2026-12-20)


### Bug Fixes

* keep lint and test tools away from the published package ([9d20f7e](https://github.com/tbaur/homebridge-mynest/commit/9d20f7e2a2e34824564480f3e17bec699bca4c55))

## [3.0.2](https://github.com/tbaur/homebridge-mynest/compare/v3.0.1...v3.0.2) (2026-12-06)


### Bug Fixes

* keep a PagerDuty page open when Homebridge restarts ([#96](https://github.com/tbaur/homebridge-mynest/issues/96)) ([3f8fe15](https://github.com/tbaur/homebridge-mynest/commit/3f8fe152485773e7b429438a7b1f57043a3f10b5))

## [3.0.1](https://github.com/tbaur/homebridge-mynest/compare/v3.0.0...v3.0.1) (2026-11-22)


### Bug Fixes

* stop the Home app thermostat target from bouncing after a change ([de2a13d](https://github.com/tbaur/homebridge-mynest/commit/de2a13d50833ddef3515c5ee98296a80c2814476))

## [3.0.0](https://github.com/tbaur/homebridge-mynest/compare/v2.1.4...v3.0.0) (2026-11-22)


### ⚠ BREAKING CHANGES

* sign in with a Google account

### Features

* sign in with a Google account ([b79b9fd](https://github.com/tbaur/homebridge-mynest/commit/b79b9fd0d35bbeeafd0dc5742de6b2b72d17b0a8))

## [2.1.4](https://github.com/tbaur/homebridge-mynest/compare/v2.1.3...v2.1.4) (2026-11-17)


### Bug Fixes

* leave Protect occupancy off when the setting is off ([#86](https://github.com/tbaur/homebridge-mynest/issues/86)) ([740cc3c](https://github.com/tbaur/homebridge-mynest/commit/740cc3cb25340edc73a8768536f0442f7c1f0879))

## [2.1.3](https://github.com/tbaur/homebridge-mynest/compare/v2.1.2...v2.1.3) (2026-10-26)


### Bug Fixes

* log a Nest Observe stream reset at debug ([bc58dae](https://github.com/tbaur/homebridge-mynest/commit/bc58dae903350a101ea9372212199cb6965d80ff))

## [2.1.2](https://github.com/tbaur/homebridge-mynest/compare/v2.1.1...v2.1.2) (2026-10-26)


### Bug Fixes

* page auth-failed when Nest rejects the token ([#72](https://github.com/tbaur/homebridge-mynest/issues/72)) ([d69bf69](https://github.com/tbaur/homebridge-mynest/commit/d69bf69e1e67e4f75e8a5148edcbd2c933499ee4))

## [2.1.1](https://github.com/tbaur/homebridge-mynest/compare/v2.1.0...v2.1.1) (2026-10-26)


### Bug Fixes

* log raw Protect REST fields at debug, not on every arrival ([#69](https://github.com/tbaur/homebridge-mynest/issues/69)) ([44c7cd9](https://github.com/tbaur/homebridge-mynest/commit/44c7cd95c6502047eaf3b9501a861d3085af8c85))
* stop faulting temperature sensors when the house is quiet ([#71](https://github.com/tbaur/homebridge-mynest/issues/71)) ([793601c](https://github.com/tbaur/homebridge-mynest/commit/793601c9a673d7ad5debf6eac220c473f6683387))

## [2.1.0](https://github.com/tbaur/homebridge-mynest/compare/v2.0.2...v2.1.0) (2026-10-26)


### Features

* page through homebridge-pagerduty for smoke, CO and a stopped plugin ([#67](https://github.com/tbaur/homebridge-mynest/issues/67)) ([95d7afb](https://github.com/tbaur/homebridge-mynest/commit/95d7afbc719a68be874382ca7476735c398726f6))

## [2.0.2](https://github.com/tbaur/homebridge-mynest/compare/v2.0.1...v2.0.2) (2026-10-05)


### Bug Fixes

* log one diagnostics health warning ([ede8013](https://github.com/tbaur/homebridge-mynest/commit/ede8013cccdf0cf31396755e03a04a2ce7b96966))

## [2.0.1](https://github.com/tbaur/homebridge-mynest/compare/v2.0.0...v2.0.1) (2026-09-05)


### Bug Fixes

* clamp published thermostat setpoints and report failed writes ([#46](https://github.com/tbaur/homebridge-mynest/issues/46)) ([c5bf879](https://github.com/tbaur/homebridge-mynest/commit/c5bf87993934dd17d43653bceb296c674a3fd7cc))

## [2.0.0](https://github.com/tbaur/homebridge-mynest/compare/v1.1.0...v2.0.0) (2026-08-05)


### ⚠ BREAKING CHANGES

* Homebridge 1.x is no longer supported. Requires Homebridge 2.x and Node.js 22 or newer, which is what Homebridge 2 itself requires.

### Features

* harden for Homebridge 2 — breaking release to 2.0.0 ([#29](https://github.com/tbaur/homebridge-mynest/issues/29)) ([02a2b7d](https://github.com/tbaur/homebridge-mynest/commit/02a2b7de0da39db36a4884f010534ab9a095daa5))

## [1.1.0](https://github.com/tbaur/homebridge-mynest/compare/v1.0.0...v1.1.0) (2026-08-01)


### Features

* allow diagnostics interval up to 24h as a number field ([#27](https://github.com/tbaur/homebridge-mynest/issues/27)) ([9f988f7](https://github.com/tbaur/homebridge-mynest/commit/9f988f7d2cc21c5e6e072ce1914b0d767aa0168e))

## [1.0.0](https://github.com/tbaur/homebridge-mynest/compare/v0.1.10...v1.0.0) (2026-07-31)


### Miscellaneous Chores

* graduate to 1.0.0 stable ([#24](https://github.com/tbaur/homebridge-mynest/issues/24)) ([376868d](https://github.com/tbaur/homebridge-mynest/commit/376868da24cf4b5b8dea45e7d60297ab78fa55e1))

## [0.1.10](https://github.com/tbaur/homebridge-mynest/compare/v0.1.9...v0.1.10) (2026-07-31)


### Features

* add Eco Mode switches and friendlier thermostat write logs ([#21](https://github.com/tbaur/homebridge-mynest/issues/21)) ([fa5f385](https://github.com/tbaur/homebridge-mynest/commit/fa5f3859df07da8d757f0f5ffe9b61facc3dffb9))

## [0.1.9](https://github.com/tbaur/homebridge-mynest/compare/v0.1.8...v0.1.9) (2026-07-31)


### Bug Fixes

* stop same-UUID thermostat republish that never restored tiles ([dc01a42](https://github.com/tbaur/homebridge-mynest/commit/dc01a4270adb292d43141716bce07f48d319ba05))

## [0.1.8](https://github.com/tbaur/homebridge-mynest/compare/v0.1.7...v0.1.8) (2026-07-31)


### Bug Fixes

* republish cached thermostats so Home shows room tiles ([9d97dd2](https://github.com/tbaur/homebridge-mynest/commit/9d97dd2d57598b5a25e3662b40d5ce4cffe52f65))

## [0.1.7](https://github.com/tbaur/homebridge-mynest/compare/v0.1.6...v0.1.7) (2026-07-31)


### Features

* add opt-in Nest BatchUpdateState thermostat control ([40f9f00](https://github.com/tbaur/homebridge-mynest/commit/40f9f008e8c7ff161e10b6c64aabd8d0e5f6c9f4))

## [0.1.6](https://github.com/tbaur/homebridge-mynest/compare/v0.1.5...v0.1.6) (2026-07-31)


### Bug Fixes

* never return null from required thermostat onGets ([#13](https://github.com/tbaur/homebridge-mynest/issues/13)) ([f3abd0f](https://github.com/tbaur/homebridge-mynest/commit/f3abd0f43931e58cbfc0e4f23505b1a5f109ee55))

## [0.1.5](https://github.com/tbaur/homebridge-mynest/compare/v0.1.4...v0.1.5) (2026-07-31)


### Bug Fixes

* set HAP accessory categories for HomeKit room tiles ([#11](https://github.com/tbaur/homebridge-mynest/issues/11)) ([cef3bb5](https://github.com/tbaur/homebridge-mynest/commit/cef3bb556cc067869078c8b1247a49bf5a2099a5))

## [0.1.4](https://github.com/tbaur/homebridge-mynest/compare/v0.1.3...v0.1.4) (2026-07-31)


### Bug Fixes

* stop cooling-threshold null spam and Observe boot prune ([#9](https://github.com/tbaur/homebridge-mynest/issues/9)) ([b940583](https://github.com/tbaur/homebridge-mynest/commit/b94058396908488afba62081fac037591ae973f3))

## [0.1.3](https://github.com/tbaur/homebridge-mynest/compare/v0.1.2...v0.1.3) (2026-07-31)


### Bug Fixes

* exclude subscribe latency and shorten operator logs ([#7](https://github.com/tbaur/homebridge-mynest/issues/7)) ([804985e](https://github.com/tbaur/homebridge-mynest/commit/804985e1d08676fbd7f08576e2019c1a02af61e0))

## [0.1.2](https://github.com/tbaur/homebridge-mynest/compare/v0.1.1...v0.1.2) (2026-07-31)


### Bug Fixes

* stop false observeDown and idle-subscribe latency skew ([#5](https://github.com/tbaur/homebridge-mynest/issues/5)) ([37cae38](https://github.com/tbaur/homebridge-mynest/commit/37cae38f88cef455552cc00009badd731f640e9b))

## [0.1.1](https://github.com/tbaur/homebridge-mynest/compare/v0.1.0...v0.1.1) (2026-07-31)


### Bug Fixes

* show Ignored Device IDs input in Homebridge UI ([#3](https://github.com/tbaur/homebridge-mynest/issues/3)) ([0e7d966](https://github.com/tbaur/homebridge-mynest/commit/0e7d9668ae1e9dc01da5fd5e04c8aceeae361fe6))

## 0.1.0

Initial public release of **homebridge-mynest**.

### Features

- Nest Account `access_token` authentication (Google JWT / `ya29.` shapes rejected at config validation)
- Dual transport: REST `app_launch` + `/v5/subscribe` merged with HTTP/2 Observe
- Nest thermostats (read-only), Nest Protect, and Nest Temperature Sensors in HomeKit
- Homebridge 2–safe characteristic updates via stored getters + `updateValue(...)`
- Honest Protect occupancy (REST `auto_away` / ~10-minute presence; mains-powered only)
- Smoke/CO published after Nest REST reports alarm state; REST outages and expired tokens keep tiles in HomeKit but mark them inactive/faulted rather than freezing a live all-clear or tearing services down
- Accessory removal only after Nest-confirmed drops (Observe + REST two-strike / truncation guards); transport outages and REST-only boots do not bounce rooms or automations
- Per-transport circuit breakers for sustained Nest edge failures
- Opt-in diagnostics heartbeats (`diagnosticsInterval` / `structuredLogs`)
- Observe device prune, rediscovery, and per-transport HTTP 403 budgets
