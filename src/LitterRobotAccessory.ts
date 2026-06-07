import {
    CharacteristicValue,
    PlatformAccessory,
    Service,
    WithUUID,
    Characteristic,
} from 'homebridge';

import { LitterRobot5, LitterBoxStatus, GlobeMotorFaultStatus, NightLightMode } from 'nodelitterbot';

import { Platform } from './Platform';
import { ResolvedConfig, ToggleKey } from './Config';
import { applyAccessoryExtensions } from './Extensions';
import { RobotAlert } from './AlertSource';

type CharCtor = WithUUID<{ new (): Characteristic }>;

const MOMENTARY_RESET_MS = 800;

/**
 * Wires one Litter-Robot 5 to a HomeKit accessory.
 *
 * - All `onGet` handlers return cached state (the `nodelitterbot` getters read in-memory
 *   data populated by the platform's poll loop — no network I/O per read).
 * - `update()` is called on every `EVENT_UPDATE` to push fresh values to HomeKit.
 */
export class LitterRobotAccessory {
    private readonly log = this.platform.log;
    private readonly hap = this.platform.api.hap;

    /** Toggle switches whose state must be refreshed in update(). */
    private readonly toggles: Array<{ service: Service; get: () => boolean }> = [];

    /** Per-service push callbacks run on every update() (used by Lightbulb / Lock services). */
    private readonly updaters: Array<() => void> = [];

    /** De-dupe redundant characteristic pushes (and the optimistic-write echo). */
    private readonly lastValues = new Map<string, CharacteristicValue>();

    private occupied = false;
    private occupancyDecayTimer?: NodeJS.Timeout;

    /** Latest alert state from the external monitor (null if absent/stale). Refreshed each update(). */
    private alert: RobotAlert | null = null;

    /** Cached ref to the (subtype-less) Cat Occupancy service — getService() can't disambiguate
     *  it from the drawer-full/fault OccupancySensors on a re-ordered cached accessory. */
    private occupancyService?: Service;

    // Night-light colour: HomeKit sends Hue and Saturation as separate writes, so we coalesce them.
    private pendingHue = 0;
    private pendingSat = 0;
    private nlColorTimer?: NodeJS.Timeout;

    constructor(
        private readonly platform: Platform,
        private readonly accessory: PlatformAccessory,
        private readonly robot: LitterRobot5,
        private readonly options: ResolvedConfig,
    ) {
        this.migrateOldServices();
        this.setupInformation();
        this.setupFilterMaintenance();
        if (options.enableOccupancySensor) this.setupOccupancy();
        if (options.enableDrawerFullSensor) this.setupDrawerFullSensor();
        if (options.enableFaultSensor) this.setupFaultSensor();
        if (options.enableDrawerLevelTile) this.setupLevelTile('drawer-level', 'Drawer Fullness', () => this.robot.wasteDrawerLevel);
        if (options.enableLitterLevelTile) this.setupLevelTile('litter-level', 'Litter Level', () => this.robot.litterLevel);
        this.setupActions();
        if (options.enableNightLightSwitch) this.setupNightLight();
        if (options.enableNightLightAuto) this.setupGlobeAuto();
        if (options.enableScreenBrightness) this.setupScreenBrightness();
        if (options.enablePanelLockSwitch) this.setupPanelLock();
        this.setupPowerSleep();
        this.pruneDisabled();

        // Let an optional local extensions file add install-specific controls (runs last so its
        // services aren't pruned). No-op unless the file exists in the storage path.
        applyAccessoryExtensions({
            api: this.platform.api,
            accessory: this.accessory,
            robot: this.robot,
            log: this.log,
        });
    }

    // -------------------------------------------------------------------------
    // Service setup
    // -------------------------------------------------------------------------

    private setupInformation(): void {
        const info = this.accessory.getService(this.platform.Service.AccessoryInformation)
            || this.accessory.addService(this.platform.Service.AccessoryInformation);
        info.setCharacteristic(this.platform.Characteristic.Manufacturer, 'Whisker')
            .setCharacteristic(this.platform.Characteristic.Model, this.safe(() => this.robot.model, 'Litter-Robot 5'))
            .setCharacteristic(this.platform.Characteristic.SerialNumber, this.robot.serial);
    }

    private setupFilterMaintenance(): void {
        const svc = this.accessory.getService(this.platform.Service.FilterMaintenance)
            || this.accessory.addService(this.platform.Service.FilterMaintenance, 'Litter Drawer');
        this.applyConfiguredName(svc, 'Litter Drawer');

        // StatusFault isn't in FilterMaintenance's optional set by default; register it so
        // Homebridge doesn't warn when we attach it.
        if (!svc.testCharacteristic(this.platform.Characteristic.StatusFault)) {
            svc.addOptionalCharacteristic(this.platform.Characteristic.StatusFault);
        }

        svc.getCharacteristic(this.platform.Characteristic.FilterChangeIndication)
            .onGet(() => this.filterChange());
        svc.getCharacteristic(this.platform.Characteristic.FilterLifeLevel)
            .onGet(() => this.filterLife());
        svc.getCharacteristic(this.platform.Characteristic.StatusFault)
            .onGet(() => this.statusFault());
    }

    private setupOccupancy(): void {
        const S = this.platform.Service.OccupancySensor;
        const svc = this.accessory.getServiceById(S, 'cat')
            // Pre-subtype installs created the Cat sensor without a subtype; identify it as the
            // OccupancySensor that isn't the drawer-full/fault alert sensor.
            || this.accessory.services.find(s => s.UUID === S.UUID && s.subtype !== 'drawer-full' && s.subtype !== 'fault')
            || this.accessory.addService(S, 'Cat Occupancy', 'cat');
        this.occupancyService = svc;
        this.applyConfiguredName(svc, 'Cat Occupancy');
        svc.getCharacteristic(this.platform.Characteristic.OccupancyDetected)
            .onGet(() => this.occupancyValue());
        svc.getCharacteristic(this.platform.Characteristic.StatusActive)
            .onGet(() => this.safe(() => this.robot.isOnline, true));
    }

    /** Occupancy sensor that trips when the waste drawer is full (monitor-driven, with fallback). */
    private setupDrawerFullSensor(): void {
        const C = this.platform.Characteristic;
        const label = 'Waste Drawer Full';
        const svc = this.accessory.getServiceById(this.platform.Service.OccupancySensor, 'drawer-full')
            || this.accessory.addService(this.platform.Service.OccupancySensor, label, 'drawer-full');
        svc.setCharacteristic(C.Name, label);
        this.applyConfiguredName(svc, label);

        const tripped = () => this.alert?.drawerFull ?? this.safe(() => this.robot.isWasteDrawerFull, false);
        const value = () => tripped() ? C.OccupancyDetected.OCCUPANCY_DETECTED : C.OccupancyDetected.OCCUPANCY_NOT_DETECTED;
        svc.getCharacteristic(C.OccupancyDetected).onGet(() => value());
        svc.getCharacteristic(C.StatusActive).onGet(() => this.safe(() => this.robot.isOnline, true));

        this.updaters.push(() => {
            this.push(svc, C.OccupancyDetected, value());
            this.push(svc, C.StatusActive, this.safe(() => this.robot.isOnline, true));
        });
    }

    /** Occupancy sensor that trips on a fault / stuck cycle (monitor-driven, with fallback to hasFault). */
    private setupFaultSensor(): void {
        const C = this.platform.Characteristic;
        const label = 'Needs Attention';
        const svc = this.accessory.getServiceById(this.platform.Service.OccupancySensor, 'fault')
            || this.accessory.addService(this.platform.Service.OccupancySensor, label, 'fault');
        svc.setCharacteristic(C.Name, label);
        this.applyConfiguredName(svc, label);

        const tripped = () => (this.alert
            ? (this.alert.needsAttention === true || this.alert.stuckCycle === true)
            : this.hasFault());
        const value = () => tripped() ? C.OccupancyDetected.OCCUPANCY_DETECTED : C.OccupancyDetected.OCCUPANCY_NOT_DETECTED;
        svc.getCharacteristic(C.OccupancyDetected).onGet(() => value());
        svc.getCharacteristic(C.StatusActive).onGet(() => this.safe(() => this.robot.isOnline, true));

        this.updaters.push(() => {
            this.push(svc, C.OccupancyDetected, value());
            this.push(svc, C.StatusActive, this.safe(() => this.robot.isOnline, true));
        });
    }

    /** A 0–100 level (drawer fullness / litter level) surfaced as a HumiditySensor so Home shows a glanceable tile + history. */
    private setupLevelTile(subtype: string, label: string, read: () => number): void {
        const C = this.platform.Characteristic;
        const svc = this.accessory.getServiceById(this.platform.Service.HumiditySensor, subtype)
            || this.accessory.addService(this.platform.Service.HumiditySensor, label, subtype);
        svc.setCharacteristic(C.Name, label);
        this.applyConfiguredName(svc, label);
        const val = () => this.clamp(Math.round(this.safe(read, 0)), 0, 100);
        svc.getCharacteristic(C.CurrentRelativeHumidity).onGet(() => val());
        this.updaters.push(() => this.push(svc, C.CurrentRelativeHumidity, val()));
    }

    /** Momentary action buttons (no native "button" in Home — a self-resetting switch is the idiom). */
    private setupActions(): void {
        if (this.options.enableStartCycleSwitch) {
            this.wireMomentary('start-cycle', 'Clean Cycle', () => this.robot.startCleaning());
        }
        // Note: there is intentionally no built-in fault-clearing control. A manual "Reset Errors"
        // switch can be added per-install via the optional local extensions file (see Extensions.ts) —
        // fault-clearing affects a safety feature, so it's not shipped in the published plugin.
    }

    /** Stateful on/off controls that map cleanly to a Switch. */
    private setupPowerSleep(): void {
        if (this.options.enablePowerSwitch) {
            this.wireToggle('power', 'Power',
                () => this.safe(() => this.robot.powerStatus, 'On') === 'On',
                (v) => this.robot.setPowerStatus(v));
        }
        if (this.options.enableSleepSwitch) {
            this.wireToggle('sleep', 'Sleep Mode',
                () => this.safe(() => this.robot.isSleeping, false),
                (v) => this.robot.setSleepMode(v));
        }
    }

    /** Night light as a colour Lightbulb (on/off + Hue/Saturation → the globe colour). */
    private setupNightLight(): void {
        const C = this.platform.Characteristic;
        const label = 'Night Light';
        const svc = this.accessory.getServiceById(this.platform.Service.Lightbulb, 'night-light')
            || this.accessory.addService(this.platform.Service.Lightbulb, label, 'night-light');
        svc.setCharacteristic(C.Name, label);
        this.applyConfiguredName(svc, label);

        // Earlier versions exposed Brightness, but on the standard LR5 that value drives colour,
        // not luminance. Expose colour (Hue/Saturation) and drop any stale Brightness characteristic.
        if (svc.testCharacteristic(C.Brightness)) {
            svc.removeCharacteristic(svc.getCharacteristic(C.Brightness));
        }

        const rgb = () => this.parseColor(this.safe(() => this.robot.nightLightColor ?? '#FFFFFF00', '#FFFFFF00'));

        // The LR5 night-light mode must be title-case 'On'/'Off'/'Auto', and the API's empty-body
        // success response breaks the library's setters — so we PATCH directly via the platform helper.
        // On reflects the actual emitting state (not "mode != Off"), so in Auto mode the tile is
        // honest: off during the day, on at night. Toggling forces Always On / Off.
        svc.getCharacteristic(C.On)
            .onGet(() => this.safe(() => this.robot.isNightLightOn, false))
            .onSet(async (value) => {
                await this.patchOrThrow('Night Light', { nightLightSettings: { mode: value ? 'On' : 'Off' } });
            });

        svc.getCharacteristic(C.Hue)
            .onGet(() => { const c = rgb(); return this.rgbToHsv(c.r, c.g, c.b).h; })
            .onSet((value) => { this.pendingHue = Number(value); this.scheduleColorWrite(); });

        svc.getCharacteristic(C.Saturation)
            .onGet(() => { const c = rgb(); return this.rgbToHsv(c.r, c.g, c.b).s; })
            .onSet((value) => { this.pendingSat = Number(value); this.scheduleColorWrite(); });

        // Seed pending H/S from the current colour so changing one axis preserves the other.
        const seed = this.rgbToHsv(rgb().r, rgb().g, rgb().b);
        this.pendingHue = seed.h;
        this.pendingSat = seed.s;

        this.updaters.push(() => {
            const c = rgb();
            const cur = this.rgbToHsv(c.r, c.g, c.b);
            this.push(svc, C.On, this.safe(() => this.robot.isNightLightOn, false));
            this.push(svc, C.Hue, cur.h);
            this.push(svc, C.Saturation, cur.s);
        });
    }

    /** Coalesce Hue+Saturation writes (Home sends them separately) into one colour PATCH. */
    private scheduleColorWrite(): void {
        if (this.nlColorTimer) clearTimeout(this.nlColorTimer);
        this.nlColorTimer = setTimeout(() => {
            this.nlColorTimer = undefined;
            void this.writeNightLightColor();
        }, 250);
    }

    private async writeNightLightColor(): Promise<void> {
        const { r, g, b } = this.hsvToRgb(this.pendingHue, this.pendingSat, 100);
        // Only set colour — don't touch mode/brightness, so changing colour won't kick the globe out of Auto.
        const ok = await this.platform.patchRobotSettings(this.robot.serial,
            { nightLightSettings: { color: this.toColorHex(r, g, b) } });
        if (!ok) this.log.warn(`${this.robot.name}: Night Light colour was not accepted by Whisker.`);
    }

    /** Globe night-light Auto (light-sensor) mode as a Switch alongside the Night Light. */
    private setupGlobeAuto(): void {
        const C = this.platform.Characteristic;
        const svc = this.getSwitch('globe-auto', 'Night Light Auto');
        const isAuto = () => this.safe(() => this.robot.nightLightMode === NightLightMode.AUTO, false);
        svc.getCharacteristic(C.On)
            .onGet(() => isAuto())
            .onSet(async (value) => {
                // Auto on → light-sensor mode; Auto off → revert the globe to Always On.
                await this.patchOrThrow('Night Light Auto', { nightLightSettings: { mode: value ? 'Auto' : 'On' } });
            });
        this.updaters.push(() => this.push(svc, C.On, isAuto()));
    }

    /** Front-screen display brightness (Low/Medium/High) as a Lightbulb (no off — screen is always on). */
    private setupScreenBrightness(): void {
        const C = this.platform.Characteristic;
        const label = 'Display';
        const svc = this.accessory.getServiceById(this.platform.Service.Lightbulb, 'screen')
            || this.accessory.addService(this.platform.Service.Lightbulb, label, 'screen');
        svc.setCharacteristic(C.Name, label);
        this.applyConfiguredName(svc, label);

        const level = () => this.safe(() => this.robot.panelBrightness, 50) || 50;

        // The screen can't be turned off via this setting; keep On pinned true.
        svc.getCharacteristic(C.On)
            .onGet(() => true)
            .onSet((value) => { if (!value) setTimeout(() => svc.updateCharacteristic(C.On, true), 300); });

        svc.getCharacteristic(C.Brightness)
            .onGet(() => level())
            .onSet(async (value) => {
                await this.patchOrThrow('Screen brightness',
                    { panelSettings: { displayIntensity: this.snapDisplayIntensity(Number(value)) } });
            });

        this.updaters.push(() => {
            this.push(svc, C.On, true);
            this.push(svc, C.Brightness, level());
        });
    }

    /** Snap a 0–100 HomeKit brightness to the LR5's three display levels. */
    private snapDisplayIntensity(v: number): string {
        if (v <= 37) return 'Low';
        if (v <= 75) return 'Medium';
        return 'High';
    }

    /** Keypad/panel lock as a Switch (on = locked). A Lock Mechanism lands in Home's Security section,
     *  which doesn't fit a litter-box keypad lock. */
    private setupPanelLock(): void {
        this.wireToggle('panel-lock', 'Keypad Lock',
            () => this.safe(() => this.robot.panelLockEnabled, false),
            (v) => this.platform.patchRobotSettings(this.robot.serial, { panelSettings: { isKeypadLocked: v } }));
    }

    /** PATCH a setting via the 204-safe path; throw a HomeKit error (so the tile reverts) on failure. */
    private async patchOrThrow(label: string, body: Record<string, unknown>): Promise<void> {
        const ok = await this.platform.patchRobotSettings(this.robot.serial, body);
        if (!ok) {
            this.log.warn(`${this.robot.name}: "${label}" was not accepted by Whisker.`);
            throw new this.hap.HapStatusError(this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
        }
    }

    /** Remove services from older plugin versions that modeled night-light / panel-lock as plain switches. */
    private migrateOldServices(): void {
        const S = this.platform.Service;
        // Each entry: a superseded (serviceType, subtype) to remove if present on the cached accessory.
        const superseded: Array<{ type: WithUUID<typeof Service>; subtype: string }> = [
            { type: S.Switch, subtype: 'night-light' },        // night-light: Switch -> Lightbulb
            { type: S.LockMechanism, subtype: 'panel-lock' },  // panel-lock: LockMechanism -> Switch
            { type: S.ContactSensor, subtype: 'drawer-full' }, // sensors: ContactSensor -> LeakSensor -> OccupancySensor
            { type: S.ContactSensor, subtype: 'fault' },
            { type: S.LeakSensor, subtype: 'drawer-full' },    // LeakSensor (v0.4.1-0.7.x) -> OccupancySensor
            { type: S.LeakSensor, subtype: 'fault' },
            { type: S.Switch, subtype: 'remote-reset' },       // reset moved out to the local extension
        ];
        // Note: if a local extension re-adds 'remote-reset', it runs after this prune and re-creates it.
        for (const { type, subtype } of superseded) {
            const old = this.accessory.getServiceById(type, subtype);
            if (old) {
                this.accessory.removeService(old);
                this.log.info(`${this.robot.name}: migrated "${subtype}" to its new service type.`);
            }
        }
    }

    /** Map each toggle to the HomeKit service (and subtype, if any) it controls. */
    private serviceMap(): Array<{ key: ToggleKey; type: WithUUID<typeof Service>; subtype?: string }> {
        const S = this.platform.Service;
        return [
            { key: 'enableOccupancySensor', type: S.OccupancySensor, subtype: 'cat' },
            { key: 'enableStartCycleSwitch', type: S.Switch, subtype: 'start-cycle' },
            { key: 'enableNightLightSwitch', type: S.Lightbulb, subtype: 'night-light' },
            { key: 'enableNightLightAuto', type: S.Switch, subtype: 'globe-auto' },
            { key: 'enableScreenBrightness', type: S.Lightbulb, subtype: 'screen' },
            { key: 'enablePanelLockSwitch', type: S.Switch, subtype: 'panel-lock' },
            { key: 'enablePowerSwitch', type: S.Switch, subtype: 'power' },
            { key: 'enableSleepSwitch', type: S.Switch, subtype: 'sleep' },
            { key: 'enableDrawerFullSensor', type: S.OccupancySensor, subtype: 'drawer-full' },
            { key: 'enableFaultSensor', type: S.OccupancySensor, subtype: 'fault' },
            { key: 'enableDrawerLevelTile', type: S.HumiditySensor, subtype: 'drawer-level' },
            { key: 'enableLitterLevelTile', type: S.HumiditySensor, subtype: 'litter-level' },
        ];
    }

    /** Remove services for controls the user has disabled in config. */
    private pruneDisabled(): void {
        for (const { key, type, subtype } of this.serviceMap()) {
            if (this.options[key]) continue;
            let svc;
            if (key === 'enableOccupancySensor') {
                // The Cat sensor may be subtype 'cat' or a legacy no-subtype instance — but it's never
                // the drawer-full/fault alert sensors. Match the same way setupOccupancy() does so we
                // can't delete an alert sensor by mistake on a re-ordered cached accessory.
                svc = this.accessory.getServiceById(type, 'cat')
                    || this.accessory.services.find(s => s.UUID === type.UUID && s.subtype !== 'drawer-full' && s.subtype !== 'fault');
            } else if (subtype) {
                svc = this.accessory.getServiceById(type, subtype);
            } else {
                svc = this.accessory.getService(type);
            }
            if (svc) {
                this.accessory.removeService(svc);
                this.log.debug(`${this.robot.name}: removed disabled "${subtype ?? key}".`);
            }
        }
    }

    private getSwitch(subtype: string, name: string): Service {
        const svc = this.accessory.getServiceById(this.platform.Service.Switch, subtype)
            || this.accessory.addService(this.platform.Service.Switch, name, subtype);
        svc.setCharacteristic(this.platform.Characteristic.Name, name);
        // ConfiguredName is what the Home app actually displays for grouped services.
        this.applyConfiguredName(svc, name);
        return svc;
    }

    /**
     * Seed a service's display name (ConfiguredName) with our default, but only when it's unset —
     * never overwrite a name the user has set in the Home app.
     */
    private applyConfiguredName(svc: Service, label: string): void {
        const ConfiguredName = this.platform.Characteristic.ConfiguredName;
        if (!ConfiguredName) return; // older HAP without the characteristic
        if (!svc.testCharacteristic(ConfiguredName)) {
            svc.addCharacteristic(ConfiguredName);
        }
        // Only seed a default when the name is unset — never overwrite a name the user set in the
        // Home app (Home persists renames to ConfiguredName).
        const current = svc.getCharacteristic(ConfiguredName).value;
        if (!current || current === '') {
            svc.setCharacteristic(ConfiguredName, label);
        }
    }

    private wireMomentary(subtype: string, name: string, action: () => Promise<boolean>): void {
        const svc = this.getSwitch(subtype, name);
        const on = svc.getCharacteristic(this.platform.Characteristic.On);
        on.onGet(() => false);
        on.onSet(async (value) => {
            if (!value) return;
            try {
                const ok = await action();
                if (!ok) this.log.warn(`${this.robot.name}: "${name}" was not accepted by Whisker.`);
                else this.log.info(`${this.robot.name}: "${name}" sent.`);
            } catch (err) {
                this.log.warn(`${this.robot.name}: "${name}" failed: ${this.briefError(err)}`);
            } finally {
                setTimeout(
                    () => svc.updateCharacteristic(this.platform.Characteristic.On, false),
                    MOMENTARY_RESET_MS,
                );
            }
        });
    }

    private wireToggle(
        subtype: string,
        name: string,
        get: () => boolean,
        set: (value: boolean) => Promise<boolean>,
    ): void {
        const svc = this.getSwitch(subtype, name);
        const on = svc.getCharacteristic(this.platform.Characteristic.On);
        on.onGet(() => get());
        on.onSet(async (value) => {
            const v = Boolean(value);
            try {
                const ok = await set(v);
                if (!ok) this.log.warn(`${this.robot.name}: setting "${name}" was not accepted by Whisker.`);
            } catch (err) {
                this.log.warn(`${this.robot.name}: setting "${name}" failed: ${this.briefError(err)}`);
                throw new this.hap.HapStatusError(this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
            }
        });
        this.toggles.push({ service: svc, get });
    }

    // -------------------------------------------------------------------------
    // Push state to HomeKit (called on every EVENT_UPDATE)
    // -------------------------------------------------------------------------

    update(): void {
        const C = this.platform.Characteristic;

        // Refresh the external monitor's alert state once per push (null if absent/stale).
        this.alert = this.platform.alertSource.get(this.robot.serial);

        const info = this.accessory.getService(this.platform.Service.AccessoryInformation);
        if (info) {
            const fw = this.safe(() => this.robot.firmware, '');
            if (fw) this.push(info, C.FirmwareRevision, fw);
        }

        const filter = this.accessory.getService(this.platform.Service.FilterMaintenance);
        if (filter) {
            this.push(filter, C.FilterChangeIndication, this.filterChange());
            this.push(filter, C.FilterLifeLevel, this.filterLife());
            this.push(filter, C.StatusFault, this.statusFault());
        }

        if (this.options.enableOccupancySensor) {
            this.recomputeOccupancy();
            const occ = this.occupancyService;
            if (occ) {
                this.push(occ, C.OccupancyDetected, this.occupancyValue());
                this.push(occ, C.StatusActive, this.safe(() => this.robot.isOnline, true));
            }
        }

        for (const t of this.toggles) {
            this.push(t.service, C.On, t.get());
        }

        for (const updater of this.updaters) {
            try {
                updater();
            } catch (err) {
                this.log.debug(`Updater error for ${this.robot.name}: ${this.briefError(err)}`);
            }
        }
    }

    /** Clear per-accessory timers (called on platform shutdown / child-bridge reconfigure). */
    dispose(): void {
        if (this.occupancyDecayTimer) {
            clearTimeout(this.occupancyDecayTimer);
            this.occupancyDecayTimer = undefined;
        }
        if (this.nlColorTimer) {
            clearTimeout(this.nlColorTimer);
            this.nlColorTimer = undefined;
        }
    }

    // -------------------------------------------------------------------------
    // Value computation
    // -------------------------------------------------------------------------

    private filterLife(): number {
        const full = this.clamp(this.safe(() => this.robot.wasteDrawerLevel, 0), 0, 100);
        return Math.round(this.clamp(100 - full, 0, 100));
    }

    private filterChange(): number {
        const C = this.platform.Characteristic;
        return this.safe(() => this.robot.isWasteDrawerFull, false)
            ? C.FilterChangeIndication.CHANGE_FILTER
            : C.FilterChangeIndication.FILTER_OK;
    }

    private statusFault(): number {
        const C = this.platform.Characteristic;
        return this.hasFault() ? C.StatusFault.GENERAL_FAULT : C.StatusFault.NO_FAULT;
    }

    // Kept in sync with the monitor's liveNeedsAttention(): a fault is a live pinch, any non-clear
    // globe-motor fault EXCEPT the latched pinch (which false-positives — judged live instead),
    // bonnet/drawer removed, a gas-sensor fault, or extended-scale activity. isHopperRemoved is
    // deliberately NOT a fault (no LitterHopper on the LR5 is normal).
    private hasFault(): boolean {
        return this.safe(() => {
            const GM = GlobeMotorFaultStatus;
            const motorFault = (s: GlobeMotorFaultStatus) =>
                s !== GM.NONE && s !== GM.FAULT_CLEAR && s !== GM.FAULT_PINCH;

            const pinch = (this.robot.pinchStatus ?? '').trim().toLowerCase();
            const livePinch = pinch.length > 0 && pinch !== 'clear';

            return livePinch ||
                motorFault(this.robot.globeMotorFaultStatus) ||
                motorFault(this.robot.globeMotorRetractFaultStatus) ||
                this.robot.isBonnetRemoved || this.robot.isDrawerRemoved ||
                this.robot.isGasSensorFaultDetected ||
                this.safe(() => this.robot.extendedScaleActivity, false);
        }, false);
    }

    private isOccupiedRaw(): boolean {
        return this.safe(() => {
            const s = this.robot.status;
            return s === LitterBoxStatus.CAT_DETECTED ||
                s === LitterBoxStatus.CAT_SENSOR_TIMING ||
                s === LitterBoxStatus.CAT_SENSOR_INTERRUPTED ||
                s === LitterBoxStatus.CLEAN_CYCLE;
        }, false);
    }

    /** Apply decay so a brief detection doesn't flicker the sensor off immediately. */
    private recomputeOccupancy(): void {
        const raw = this.isOccupiedRaw();
        if (raw) {
            if (this.occupancyDecayTimer) {
                clearTimeout(this.occupancyDecayTimer);
                this.occupancyDecayTimer = undefined;
            }
            this.occupied = true;
            return;
        }
        if (this.options.occupancyDecayMs <= 0) {
            this.occupied = false;
            return;
        }
        if (this.occupied && !this.occupancyDecayTimer) {
            this.occupancyDecayTimer = setTimeout(() => {
                this.occupied = false;
                this.occupancyDecayTimer = undefined;
                const occ = this.occupancyService;
                if (occ) this.push(occ, this.platform.Characteristic.OccupancyDetected, this.occupancyValue());
            }, this.options.occupancyDecayMs);
        }
    }

    private occupancyValue(): number {
        const C = this.platform.Characteristic;
        return this.occupied
            ? C.OccupancyDetected.OCCUPANCY_DETECTED
            : C.OccupancyDetected.OCCUPANCY_NOT_DETECTED;
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

    /** updateCharacteristic, but skip when the value is unchanged (dedupe + echo-guard). */
    private push(service: Service, char: CharCtor, value: CharacteristicValue): void {
        const key = `${service.UUID}:${service.subtype ?? ''}:${(char as unknown as { UUID: string }).UUID}`;
        if (this.lastValues.get(key) === value) return;
        this.lastValues.set(key, value);
        service.updateCharacteristic(char, value);
    }

    private clamp(n: number, min: number, max: number): number {
        if (isNaN(n)) return min;
        return Math.min(max, Math.max(min, n));
    }

    // --- Night-light colour conversion (LR5 colour is "#RRGGBB" + a constant trailing byte) ---

    private parseColor(hex: string): { r: number; g: number; b: number } {
        const m = (hex || '').replace('#', '');
        return {
            r: parseInt(m.slice(0, 2), 16) || 0,
            g: parseInt(m.slice(2, 4), 16) || 0,
            b: parseInt(m.slice(4, 6), 16) || 0,
        };
    }

    private toColorHex(r: number, g: number, b: number): string {
        const h = (n: number) => this.clamp(Math.round(n), 0, 255).toString(16).padStart(2, '0');
        return `#${h(r)}${h(g)}${h(b)}00`;
    }

    private hsvToRgb(h: number, s: number, v: number): { r: number; g: number; b: number } {
        const sN = s / 100, vN = v / 100;
        const c = vN * sN;
        const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
        const m = vN - c;
        let r = 0, g = 0, b = 0;
        if (h < 60) { r = c; g = x; }
        else if (h < 120) { r = x; g = c; }
        else if (h < 180) { g = c; b = x; }
        else if (h < 240) { g = x; b = c; }
        else if (h < 300) { r = x; b = c; }
        else { r = c; b = x; }
        return { r: (r + m) * 255, g: (g + m) * 255, b: (b + m) * 255 };
    }

    private rgbToHsv(r: number, g: number, b: number): { h: number; s: number; v: number } {
        const rN = r / 255, gN = g / 255, bN = b / 255;
        const max = Math.max(rN, gN, bN), min = Math.min(rN, gN, bN), d = max - min;
        let h = 0;
        if (d !== 0) {
            if (max === rN) h = ((gN - bN) / d) % 6;
            else if (max === gN) h = (bN - rN) / d + 2;
            else h = (rN - gN) / d + 4;
            h *= 60;
            if (h < 0) h += 360;
        }
        const s = max === 0 ? 0 : d / max;
        return { h: Math.round(h), s: Math.round(s * 100), v: Math.round(max * 100) };
    }

    /** Run a getter defensively; the underlying library is unaudited and may throw. */
    private safe<T>(fn: () => T, fallback: T): T {
        try {
            const v = fn();
            return v === undefined || v === null ? fallback : v;
        } catch {
            return fallback;
        }
    }

    private briefError(err: unknown): string {
        return err instanceof Error ? err.message : String(err);
    }
}
