import { PlatformConfig } from 'homebridge';

/**
 * Single source of truth for the per-control toggles and their defaults.
 * Add a control here once; resolveConfig, resolveRobotOptions, the RobotConfig/Config
 * types, and the accessory's prune logic all derive from this.
 */
export const TOGGLE_DEFAULTS = {
    enableOccupancySensor: true,
    enableStartCycleSwitch: true,
    enableNightLightSwitch: true,
    enableNightLightAuto: true,
    enableScreenBrightness: true,
    enablePanelLockSwitch: true,
    enablePowerSwitch: false,
    enableSleepSwitch: false,
    enableDrawerFullSensor: true,
    enableFaultSensor: true,
    enableDrawerLevelTile: true,
    enableLitterLevelTile: true,
} as const;

export type ToggleKey = keyof typeof TOGGLE_DEFAULTS;
export type ToggleFlags = Record<ToggleKey, boolean>;

export const TOGGLE_KEYS = Object.keys(TOGGLE_DEFAULTS) as ToggleKey[];

/** Per-robot overrides. A unit is matched by serial or (case-insensitive) name. */
export interface RobotConfig extends Partial<ToggleFlags> {
    serial?: string;
    name?: string;
}

/**
 * Typed view of the user's platform configuration.
 */
export interface Config extends PlatformConfig, Partial<ToggleFlags> {
    /** Whisker account email. */
    email?: string;
    /** Whisker account password. */
    password?: string;

    /** Seconds between cloud polls per robot. Default 45, floor 15. */
    pollingInterval?: number;

    /** Seconds between polls when an external monitor signals the cloud is degraded. Default 120. */
    degradedPollingInterval?: number;

    /** Honor an external monitor's "cloud degraded" hint to back off polling. Default true. */
    cloudHealthHint?: boolean;

    /** Seconds an occupancy detection persists after the live signal clears (debounce). Default 30. */
    occupancyDecay?: number;

    /** Serial numbers to exclude from HomeKit. */
    excludedSerials?: string[];

    /** Optional path to an external monitor's alert-state JSON (overrides built-in fault/drawer detection). */
    alertStatePath?: string;

    /** Opt-in: load an optional local extensions file from the storage path (executes local code). */
    enableLocalExtensions?: boolean;

    /** Optional per-unit overrides of the toggles above. */
    robots?: RobotConfig[];
}

/** Resolve config values with the documented defaults. */
export function resolveConfig(config: Config) {
    const rawInterval = Number(config.pollingInterval ?? 45);
    const rawDegraded = Number(config.degradedPollingInterval ?? 120);
    const rawDecay = Number(config.occupancyDecay ?? 30);

    // A toggle is on unless the user set it to a different value; otherwise its default applies.
    const toggles = {} as ToggleFlags;
    for (const key of TOGGLE_KEYS) {
        toggles[key] = (config as Partial<ToggleFlags>)[key] ?? TOGGLE_DEFAULTS[key];
    }

    return {
        email: config.email,
        password: config.password,
        pollingIntervalMs: Math.max(15, isNaN(rawInterval) ? 45 : rawInterval) * 1000,
        degradedPollingIntervalMs: Math.max(15, isNaN(rawDegraded) ? 120 : rawDegraded) * 1000,
        cloudHealthHint: config.cloudHealthHint !== false,
        occupancyDecayMs: Math.max(0, isNaN(rawDecay) ? 30 : rawDecay) * 1000,
        excludedSerials: (config.excludedSerials ?? []).map(s => String(s).trim()).filter(Boolean),
        enableLocalExtensions: config.enableLocalExtensions === true,
        ...toggles,
    };
}

export type ResolvedConfig = ReturnType<typeof resolveConfig>;

/** Merge a per-robot override onto the resolved global options. Undefined fields inherit the global. */
export function resolveRobotOptions(global: ResolvedConfig, override?: RobotConfig): ResolvedConfig {
    if (!override) return global;
    const merged = { ...global };
    for (const key of TOGGLE_KEYS) {
        const value = override[key];
        if (value !== undefined) merged[key] = value;
    }
    return merged;
}
