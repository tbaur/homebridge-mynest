# Security Policy

## Supported Versions

Only the latest release gets fixes. Fixes go into a new release and never into an older version, so if you wonder whether your version is supported, the answer is always to upgrade to the newest release.

| Version | Supported |
| ------- | ----------------- |
| Latest release | ✅ Active support |
| Anything older | ❌ Not supported. Please upgrade |

The plugin needs **Homebridge 2.x** and **Node.js 22, 24, or 26**.

## Reporting a Vulnerability

If you find a security problem, please report it privately:

1. **Do NOT open a public issue**
2. Use GitHub's [private vulnerability reporting](https://github.com/tbaur/homebridge-mynest/security/advisories/new)
3. Include:
   - What the problem is
   - How to reproduce it
   - What someone could do with it
   - How to fix it, if you have an idea

## The Google sign-in cookies

[docs/AUTH.md](docs/AUTH.md) shows you how to copy the sign-in values. This section explains the risk.

Nest has no consumer API, so this plugin signs in the way the Nest web app does. It sends the Google cookies from the config to Google's issueToken endpoint, exchanges the OAuth token it gets for a Nest token that lasts an hour, and renews that token before it expires. Before you set up the plugin, make sure you understand what the cookies are:

- **They sign in to the whole Google account**, not only to Nest. Anyone who has them can use that account's other Google services. Use a dedicated Google account that's an admin of the home, and don't use it for anything else.
- **They're stored in plain text.** Homebridge keeps plugin settings in `config.json` on disk, without encryption. The plugin keeps the cookies that Google updates during sign-in in `homebridge-mynest/google-cookies.json` under the Homebridge storage path, and only the Homebridge user can read that file. Anyone who can read either file, or a backup of it, has a working sign-in to that account.
- **The plugin only sends them to Google.** The Issue Token URL must be `https://accounts.google.com/o/oauth2/iframerpc`. If it has any other host, port, or path, the plugin refuses it at startup.

Treat the cookies like a password. Don't paste them into issues, logs, screenshots, or chat.

**Revoking them.** Remove the dedicated account from the home in the Google Home app, or change its password, or sign it out of all sessions on its Google Account security page. If you want the plugin to keep working, copy new values after that.

## Security Measures

This is what the plugin does to protect you:

- It only accepts an Issue Token URL at Google's issueToken endpoint, so the cookies can't be sent anywhere else
- It redacts cookies, Google and Nest tokens, and the account email in logs and diagnostics
- It only sends the session token to a transport URL if the host is on its list of allowed hosts
- It saves cookies so that only the owner can read them (`0600`), and discards them when the cookies in the config change
- It only changes a thermostat's mode, setpoints or Eco (through Nest BatchUpdateState) if you turn on `allowThermostatControl`, which is off by default
- It has no analytics or telemetry

## Scope limits

The plugin doesn't cover cameras, doorbells, Yale locks, or Home/Away structure switches. The [README](README.md#supported-devices) has the same list.

The plugin only treats the smoke and CO state of a Protect as live while Nest REST can refresh it. If a number is missing or the REST feed is stale, the smoke and CO sensors stay in HomeKit, but they're inactive and faulted, so HomeKit doesn't keep a frozen all-clear. If an `app_launch` is empty, or has under half the objects that the plugin knew before, the plugin still merges the objects in it, but that doesn't count as a refresh.
