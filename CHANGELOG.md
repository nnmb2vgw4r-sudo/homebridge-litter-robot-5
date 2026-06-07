# Changelog

All notable changes to this project are documented here.

## [1.0.0] - 2026-06-07

First public release. Exposes the standard Whisker Litter-Robot 5 to HomeKit via the unofficial `nodelitterbot` cloud API: drawer/litter level tiles, weight-based cat occupancy, drawer-full and needs-attention alerts, clean-cycle control, color night light, night-light auto, screen brightness, keypad lock, power/sleep, and per-cat weight. Optional external-monitor integration (`alertStatePath`) and an opt-in local-extensions hook. Built, code-reviewed, and validated against real hardware. See prior 0.x entries for the development history.

## [0.10.2] - 2026-06-07

- Follow-up from a re-review of the post-fix code: `pruneDisabled()` now disambiguates the Cat occupancy sensor by its `'cat'` subtype (matching the runtime path), so disabling it can't remove a drawer-full/needs-attention alert sensor on a re-ordered cached accessory. (Monitor side, separately: a sticky "unresolved fault" flag keeps Needs Attention tripped after the reset rate-limit is hit, so a repeatedly-failing unit no longer looks healthy.)

## [0.10.1] - 2026-06-06

- **Coordinated backoff with an external monitor.** If the monitor publishes a `__cloud.degraded` hint in the alert file, the plugin widens its poll interval (`degradedPollingInterval`, default 120s) until the cloud recovers — so the two pollers don't both hammer a throttling cloud. Honor it via `cloudHealthHint` (default on). Default `pollingInterval` raised 30s→45s (the monitor is the fast reader). Running two pollers on one account is a deliberate design — see README.

## [0.10.0] - 2026-06-06

Code-review pass:
- Fixed a latent bug where the Cat Occupancy sensor could be confused with the alert sensors on a re-ordered cached accessory (now identified explicitly and cached).
- `hasFault()` aligned with the external monitor's definition (adds extended-scale activity; any non-clear, non-pinch globe-motor fault) so the Needs Attention sensor doesn't flip when switching between monitor-driven and built-in detection.
- NaN-guarded `occupancyDecay`; type-check against Homebridge v2; corrected the package description and a stale per-unit label.
- **Local extensions are now opt-in** (`enableLocalExtensions`, default off) rather than loaded just because the file exists.
- AlertSource logs once when a configured path is missing. Documented the external-monitor contract.

## [0.9.0] - 2026-06-06

- Added **Drawer Fullness** and **Litter Level** tiles (HumiditySensor-style 0–100% with history graphs), toggleable.
- Added **per-cat weight**: each pet on the account becomes a small accessory exposing its weight (HumiditySensor; HAP has no weight characteristic). Read-only, refreshed every 15 min.

## [0.8.0] - 2026-06-06

- The **Waste Drawer Full** and **Needs Attention** alerts are now **Occupancy sensors** (were Leak sensors), and can be driven by an external monitor: set `alertStatePath` to a JSON file of per-serial `{drawerFull, needsAttention, stuckCycle}` and the plugin uses those determinations (fresh ≤5 min) instead of its own detection — giving fault logic a single source of truth. Falls back to built-in detection if the file is absent/stale. Old Leak/Contact sensor versions are migrated away.

## [0.7.0] - 2026-06-06

- **Removed the built-in "Reset Errors" (fault-clearing) switch.** Clearing a latched fault affects a safety feature, so it is no longer shipped in the plugin.
- Added an **optional local extensions hook**: if a file `litter-robot-5-extensions.cjs` exists in the Homebridge storage path, the plugin loads it and lets it add install-specific services (e.g. a manual reset switch). Absent on a normal install → no-op. The file lives outside `node_modules`, so it survives plugin updates. See README.

## [0.6.0] - 2026-06-06

- **Keypad Lock is a Switch again** (was a Lock Mechanism, which showed up under Home's Security section). On = locked. The old lock accessory is migrated away automatically.

Internal hardening and docs (otherwise no change to HomeKit behavior):
- Toggle definitions consolidated into a single source of truth (less chance of config/schema drift).
- Settings writes now use the library's public, token-refreshing `getBearerAuthorization()` instead of reaching into private session state.
- Narrower login-failure detection so a transient error isn't mistaken for bad credentials (which would stop retries until restart).
- Default display names are only seeded when unset, so they never overwrite a name you set in the Home app.
- Per-accessory timers are cleared on shutdown. Corrected stale code comments / changelog wording (the library's failed settings writes are due to an empty-bodied `application/json` success response, surfaced as the title-case mode requirement too).
- Rewrote the README for the current feature set.

## [0.5.0] - 2026-06-04

- **Per-unit configuration.** A new "Per-Unit Overrides" list lets you enable/disable any control or sensor for a specific litter box (matched by serial or name). The top-level toggles remain the global defaults; per-unit entries override them, and anything left unset inherits the default.

## [0.4.1] - 2026-06-04

- Changed the Waste Drawer Full and Litter Box Fault sensors from **contact** to **leak** sensors, so they read as alarm-style alerts ("Leak Detected") rather than door/window contacts. The v0.4.0 contact sensors are migrated away automatically.

## [0.4.0] - 2026-06-04

- Added **Waste Drawer Full** and **Litter Box Fault** contact sensors. Apple Home doesn't surface the Filter Maintenance level or Status Fault as tiles, so these give visible "Open/Closed" tiles you can also enable push notifications for. The drawer level (Filter Maintenance) is retained for the percentage.

## [0.3.1] - 2026-06-04

- Night Light "On" now reflects the globe's **actual emitting state** instead of "mode isn't Off", so in Auto mode the tile is honest (off during the day, on at night) and no longer shows On alongside the Auto switch when the light is actually off. Colour changes no longer force the mode, so adjusting colour won't kick the globe out of Auto.

## [0.3.0] - 2026-06-04

- Added a **Night Light Auto** switch (globe light-sensor mode — Auto on, or off to revert to Always On).
- Added a **Display** light exposing the front-screen brightness (Low/Medium/High; the screen has no off state). Note: the screen's hue isn't separately controllable — the device exposes only the one globe colour field.
- All controls live as services under the single litterbox accessory (HomeKit has no nested sub-groups).

## [0.2.0] - 2026-06-04

- **Night Light is now a colour light** (Hue/Saturation → the LR5's `#RRGGBB` colour field). The brightness slider was removed because on the standard LR5 that value drives colour, not luminance. Verified the colour encoding against the hardware (red/green/blue mapped 1:1).
- **Shorter default labels** (no unit prefix; the accessory name disambiguates): Cat Occupancy, Clean Cycle, Reset Errors, Keypad Lock, Night Light, Power, Sleep Mode, Litter Drawer. Default labels are now applied **set-once** — they seed a fresh accessory but never overwrite a name you've set in the Home app.

## [0.1.5] - 2026-06-04

- **Better-fitting HomeKit types:** Night Light is now a dimmable **Lightbulb** (on/off + brightness) and Panel Lock is a **Lock Mechanism** (locked/unlocked). Start Clean Cycle and Remote Reset remain momentary switches; Power and Sleep remain switches. Old switch versions of night-light/panel-lock are migrated away automatically.
- Settings writes (night light, panel lock) now go through a 204-safe PATCH, fixing the spurious "not accepted" result the library returned on the LR5's empty success responses.

## [0.1.4] - 2026-06-04

- Fixed the Night Light switch (was rejected with HTTP 422). The LR5 API requires a title-case mode (`On`/`Off`/`Auto`); the library's `NightLightMode` enum sends upper-case, so we send the correct casing directly. Switch state now tracks `nightLightModeEnabled`.

## [0.1.3] - 2026-06-03

- Fixed false `StatusFault` reports. "Hopper not installed" is no longer treated as a fault (the LitterHopper is an optional add-on not available for the LR5). Pinch detection now uses the live `pinchStatus` instead of the latched `globeMotorFaultStatus` register, which lingers and false-positives. Fault now = bonnet/drawer removed, gas-sensor fault, a live pinch, or a hard globe-motor fault (timeout/disconnect/overtorque).

## [0.1.2] - 2026-06-03

- Silenced a benign Homebridge warning by registering `StatusFault` as an optional characteristic on the Filter Maintenance service.

## [0.1.1] - 2026-06-03

- Switches, occupancy and filter services are now labeled `<Unit> <Function>` via the `ConfiguredName` characteristic, so each control is identifiable per robot in the Home app (was showing generic "Switch / Switch 2 …").

## [0.1.0] - 2026-06-03

Initial release.

- Discovers Whisker Litter-Robot 5 units on a Whisker account and exposes each to HomeKit.
- **Filter Maintenance** service: waste-drawer level (`FilterLifeLevel`) and full indication (`FilterChangeIndication`).
- **Occupancy** sensor: weight-based cat detection / clean-cycle activity, with configurable decay to avoid flicker.
- **Switches**: Start Clean Cycle (momentary), Night Light, Panel Lock, Power (off by default), Sleep (optional), and Remote Reset (momentary, clears latched faults).
- **Status fault** reporting: globe-motor faults, bonnet/drawer/hopper removed, gas-sensor fault.
- Single shared cloud client per account with one polling loop per robot; all HomeKit reads served from cache (no per-read network calls).
- Token persistence to the Homebridge storage path with login backoff to avoid Cognito lockout.
- Built on [`nodelitterbot`](https://www.npmjs.com/package/nodelitterbot) (pinned). Uses Whisker's unofficial, reverse-engineered cloud API — may break if Whisker changes their backend.

### Notes for the standard Litter-Robot 5

This plugin targets the **standard** Litter-Robot 5. The LR5's camera exposes no stream, so there is **no HomeKit camera accessory**; cat detection is **weight-based** (SmartScale), not camera-AI (a Pro/Whisker+ feature).
