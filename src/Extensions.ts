import { API, Logger, PlatformAccessory } from 'homebridge';
import { LitterRobot5 } from 'nodelitterbot';
import * as path from 'path';
import * as fs from 'fs';

/**
 * Optional local extension hook.
 *
 * If a file named `litter-robot-5-extensions.cjs` exists in the Homebridge storage path, it is
 * loaded and given a chance to add extra services to each accessory. This lets an individual
 * install add controls that aren't shipped in the published plugin (e.g. a manual fault-clearing
 * switch) without modifying the package. If the file is absent, this is a no-op.
 *
 * The file survives plugin updates because it lives in the storage path, not in node_modules.
 *
 * Expected shape:
 *   module.exports.applyAccessory = function ({ api, accessory, robot, log }) { ... }
 */

const EXT_FILENAME = 'litter-robot-5-extensions.cjs';

export interface ExtensionContext {
    api: API;
    accessory: PlatformAccessory;
    robot: LitterRobot5;
    log: Logger;
}

interface ExtensionModule {
    applyAccessory?: (ctx: ExtensionContext) => void;
}

let loaded: ExtensionModule | null = null;

/** Try to load the local extensions file from the storage path. Safe if absent. */
export function loadExtensions(storagePath: string, log: Logger): void {
    loaded = null;
    const file = path.join(storagePath, EXT_FILENAME);
    try {
        if (!fs.existsSync(file)) return;
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        loaded = require(file) as ExtensionModule;
        log.info(`Loaded local extensions from ${EXT_FILENAME}.`);
    } catch (err) {
        loaded = null;
        log.warn(`Failed to load local extensions (${EXT_FILENAME}): ${err instanceof Error ? err.message : err}`);
    }
}

/** Let the loaded extension (if any) augment an accessory. */
export function applyAccessoryExtensions(ctx: ExtensionContext): void {
    if (!loaded || typeof loaded.applyAccessory !== 'function') return;
    try {
        loaded.applyAccessory(ctx);
    } catch (err) {
        ctx.log.warn(`Local extension applyAccessory failed: ${err instanceof Error ? err.message : err}`);
    }
}
