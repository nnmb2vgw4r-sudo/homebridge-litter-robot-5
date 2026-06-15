# CLAUDE.md — homebridge-litter-robot-5

Standalone Homebridge **platform plugin** (MIT, v1.x) exposing the Whisker **Litter-Robot 5**
(standard model) to HomeKit, built on the `nodelitterbot` library. Own GitHub repo
(`nnmb2vgw4r-sudo/homebridge-litter-robot-5`). Not a fork — written here. See `README.md` for the
full HomeKit service map.

## Hard invariants — do not violate

- **Unofficial, reverse-engineered cloud API.** There is no public Whisker API; `nodelitterbot`
  talks to Whisker's backend, which can change without notice. Don't present it as stable/official.
- **Never log credentials.** The Whisker account email/password and session tokens must never hit
  the log or get `JSON.stringify`'d from an error/config object.
- One HomeKit accessory per robot; all controls are services grouped under it (don't split into
  multiple accessories).

## Verify gate (run before every commit)

```bash
npm install
npm run build      # clean + strict tsc — the primary correctness gate
```

`npm test` is not configured; the build is the check. Smoke-test against the live robot when
touching polling/occupancy/cycle logic.

## Deploy target

Runs on the **Raspberry Pi** Homebridge instance (`192.168.4.80`), Node-based hb-service. The older
LR4 plugin is **disabled** on the Pi — don't re-enable it alongside this. Live validation is the
real gate; the build compiling is necessary but not sufficient. Release via the
`/release-homebridge-plugin` workspace skill.

## Watch for (general homebridge bug classes)

Falsy-zero (`if (!level)` dropping a legitimate 0% drawer/litter level — use `?? `/`== null`);
unhandled promise rejections in poll callbacks; HAP `getService` subtype traps; stale-accessory
cleanup deleting accessories on a missed/empty API page.
