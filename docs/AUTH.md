# Authentication

The [README](../README.md) shows you how to install the plugin. [README-DETAILED.md](README-DETAILED.md) explains every option and has the troubleshooting list.

The plugin signs in with a Google account. You copy two values from a browser once: the **Issue Token URL** and the **Cookies**. From then on, the plugin signs itself in and renews its Nest session about every hour. You don't have to paste anything again unless [the sign-in stops working](#when-sign-in-stops-working).

Nest has no consumer API for thermostats and Protects, so the plugin signs in the same way the Nest web app does:

1. It sends the Cookies to Google's issueToken endpoint, and gets a Google OAuth token that only lasts a short time.
2. It exchanges that token with Nest's auth proxy for a Nest token that lasts one hour.
3. It opens a Nest session with that token, and uses it for REST, Observe, and changes to a thermostat.
4. About ten minutes before the Nest token expires, it repeats steps 1 to 3. The old session keeps working until the new one is ready, so updates don't pause.

[PROTOCOL.md](PROTOCOL.md) has the details of what goes over the wire.

## Use a dedicated Google account

The Cookies sign in to the **whole Google account**, not only to Nest. Anyone who can read them can use that account's Gmail, Drive, and everything else. Don't use your personal account.

1. Create a new Google account, and only use it for Homebridge.
2. In the Google Home app, invite that account to your home.
3. Make the account an **admin** of the home. A member who isn't an admin can't see the home's Nest devices.
4. Sign in to [home.nest.com](https://home.nest.com) once as that account, and check that you see your thermostats and Protects.

If the Cookies ever leak, the attacker gets an account that can manage your home, but nothing else. To cut it off, remove it from the home.

## Copy the two values

Use a private browsing window, so this sign-in is separate from your own Google session. Both values are long, so make sure that you copy all of each one.

### Safari

1. Turn on **Safari → Settings → Advanced → Show features for web developers**.
2. Open **File → New Private Window**, then **Develop → Show Web Inspector** and the **Network** tab. Turn on **Preserve Log**.
3. Go to [home.nest.com](https://home.nest.com), and sign in with Google as the dedicated account.
4. Type `issueToken` in the Network filter. Click the request, and copy its full URL from **Headers → Summary**. That's the **Issue Token URL**.
5. Type `iframe` in the filter. Click the `accounts.google.com/o/oauth2/iframe` request, and copy the value of `Cookie` under **Request Headers**. That's the **Cookies** value.
6. Close the window **without signing out**. If you sign out, you end the session that the Cookies belong to.

If you don't see an `issueToken` request, or the `iframe` request has no `Cookie` header, turn off **Settings → Privacy → Prevent cross-site tracking** while you copy the values. Then turn it back on.

### Chrome, Edge, or Firefox

1. Open a private or incognito window, then the developer tools (`F12`) and the **Network** tab. Turn on **Preserve log**.
2. Go to [home.nest.com](https://home.nest.com), and sign in with Google as the dedicated account.
3. Filter for `issueToken`, and copy the request URL. That's the **Issue Token URL**.
4. Filter for `iframe`. In the `accounts.google.com/o/oauth2/iframe` request, copy the value of the `cookie` request header. That's the **Cookies** value.
5. Close the window **without signing out**.

## Configure the plugin

Paste both values into the plugin settings in the Homebridge UI, or into `config.json`:

```json
{
  "platform": "MyNest",
  "name": "MyNest",
  "issueToken": "https://accounts.google.com/o/oauth2/iframerpc?action=issueToken&...",
  "cookies": "SID=...; HSID=...; ..."
}
```

The plugin checks both values when it starts:

- The Issue Token URL must be Google's `https://accounts.google.com/o/oauth2/iframerpc` endpoint with `action=issueToken`, because that's the only place the plugin sends the Cookies to.
- The Cookies must include Google's `SID` cookie. If you copied `Cookie:` along with the value, the plugin removes it.

## What the plugin stores

- **`config.json`** has the two values in plain text, like every Homebridge secret.
- **`<Homebridge storage>/homebridge-mynest/google-cookies.json`** has the cookies that Google updates when the plugin signs in. A browser stores these updates too. The plugin keeps them, so after a restart it signs in with the last ones that Google sent. Only the Homebridge user can read the file. It's tied to the Cookies in the config, so when you paste new Cookies, the plugin replaces it.

The plugin redacts tokens, cookies, the Issue Token URL, and the account's email address in logs and diagnostics.

## When sign-in stops working

The Cookies keep working until the account signs out or Google ends the session, for example after a password change or a security check. When that happens, the plugin logs a line like this:

> Google sign-in was rejected (HTTP 401). Copy a new Issue Token URL and Cookies as described in docs/AUTH.md, then restart Homebridge.

The plugin then stops updating, but it keeps every accessory in HomeKit, so you don't lose your rooms and automations. Copy both values again, update the config, and restart Homebridge.

A network outage, or an error at Google or Nest, doesn't stop the plugin. It tries again by itself, and waits longer after each failure.

It also keeps trying if Google refuses the sign-in for now (HTTP 403). The plugin logs that once, and waits at most an hour between tries. If Google keeps refusing, copy both values again.

## Revoking access

To cut the plugin off, do any of these as the dedicated account or as the home's owner:

- Remove the dedicated account from the home in the Google Home app.
- Change the dedicated account's password. That ends its sessions.
- Sign out of all sessions on the dedicated account's [Google Account security page](https://myaccount.google.com/security).

[SECURITY.md](../SECURITY.md) explains what could happen if somebody gets the Cookies.
