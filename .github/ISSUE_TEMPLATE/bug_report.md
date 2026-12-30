---
name: Bug Report
about: Something doesn't work the way it should
title: '[Bug] '
labels: bug
assignees: ''
---

## Description
What's going wrong?

## Environment

- **Plugin version**:
- **Homebridge version**:
- **Node.js version**:
- **Operating system**:

## Steps to Reproduce

1.
2.
3.

## Expected Behavior
What did you expect to happen?

## Actual Behavior
What happened instead?

## Logs

Paste only this plugin's lines, because Homebridge prints your HomeKit setup code when it starts. Before you paste them, take out anything private:

- the Issue Token URL and the Cookies
- Nest accessToken / access_token values
- Authorization: Basic headers and cztoken cookies
- the numeric Nest userid
- the full per-account transport_url
- device serial numbers that you don't want to be public

<details>
<summary>Click to expand logs</summary>

```
Paste the log here
```

</details>

## Additional Context
Anything else that could help. If you know whether the device comes from REST, Observe, or both, please say so. The log line for a new device doesn't tell you, but `npm run verify` does if you have a git checkout. If you paste its output, take out the device names and ids first.
