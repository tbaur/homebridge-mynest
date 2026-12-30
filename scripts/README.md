# Scripts

The plugin's options are in [docs/README-DETAILED.md](../docs/README-DETAILED.md). [docs/AUTH.md](../docs/AUTH.md) shows you how to copy the sign-in values.

| Script | Purpose |
| --- | --- |
| `verify.mjs` | Checks the compiled `dist/` against a real Google account. It only reads |

```bash
cp .env.example .env
# set NEST_ISSUE_TOKEN and NEST_COOKIES, each on one line
npm run verify
```

`npm run verify` builds first, so you don't need a separate `npm run build`. Add `--listen <seconds>` to keep the Observe stream open longer, or `--verbose` to see each trait.

Never commit `.env`, and never paste the sign-in values into an issue. `verify` doesn't change thermostat setpoints or modes.
