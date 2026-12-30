# Contributing

Thanks for helping to improve `homebridge-mynest`.

## Development setup

```bash
npm install
npm test
npm run build
npm run lint
npm run typecheck
```

[DEVELOPMENT.md](DEVELOPMENT.md) explains the architecture, and [RELEASING.md](RELEASING.md) explains how releases work with release-please and npm Trusted Publishing.

Use Conventional Commits (`feat:`, `fix:`, `docs:`, `test:`, `chore:`, …).

## Rules of the road

- **Don't copy** code from `chrisjshull/homebridge-nest` or other Nest plugins. Write it yourself, from probes and from how Nest behaves.
- **Google account sign-in only.** The credentials come from the Issue Token URL and the Cookies in the config. The plugin accepts nothing else.
- **No secrets in the repo.** Use `.env` (gitignored) for the live scripts. Never commit tokens, or probe captures with account data in them.
- **Life-safety honesty.** Don't make up a Protect all-clear, or motion, from Observe fields that nobody has verified.
- **Homebridge 2 update path.** Use `CharacteristicBinder` / `updateValue(reader())`. Never use `getValue()` to push a value, and never `updateValue(characteristic.value)`.

## Live verification

```bash
cp .env.example .env
# set NEST_ISSUE_TOKEN and NEST_COOKIES
npm run verify
```

`verify` only reads. Changes to setpoints and Eco go through Nest BatchUpdateState (`encodeTargetTemperatureBatchUpdate` / `encodeEcoModeBatchUpdate`). The way these are encoded was worked out with a probe kit that only the maintainer has, and it isn't part of this repository. So if you change either one, somebody has to check it against a live account. Say so in the PR, and don't rely on the unit tests alone.

## Pull requests

- Keep each PR to one thing.
- Include tests if you change how something behaves.
- Update the docs when something changes for users, especially occupancy and smoke/CO. The install steps for users stay in [README.md](README.md). Options and troubleshooting are in [docs/README-DETAILED.md](docs/README-DETAILED.md).
