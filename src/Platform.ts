import {
    API,
    Characteristic,
    DynamicPlatformPlugin,
    Logger,
    PlatformAccessory,
    PlatformConfig,
    Service,
} from 'homebridge';

import { LitterRobot5, Pet, EVENT_UPDATE } from 'nodelitterbot';

import { PLATFORM_NAME, PLUGIN_NAME } from './Settings';
import { Config, RobotConfig, resolveConfig, resolveRobotOptions, ResolvedConfig } from './Config';
import * as path from 'path';
import { WhiskerClient } from './WhiskerClient';
import { LitterRobotAccessory } from './LitterRobotAccessory';
import { loadExtensions } from './Extensions';
import { AlertSource } from './AlertSource';
import { PetAccessory } from './PetAccessory';

/**
 * Litter-Robot 5 dynamic platform.
 *
 * Owns a single Whisker client and one polling loop per robot. HomeKit reads are served
 * from each accessory's cached state (populated by EVENT_UPDATE); no network I/O happens
 * on a characteristic read.
 */
export class Platform implements DynamicPlatformPlugin {
    public readonly Service: typeof Service;
    public readonly Characteristic: typeof Characteristic;

    private readonly accessories: PlatformAccessory[] = [];
    private readonly config: Config;
    public readonly options: ResolvedConfig;

    private client?: WhiskerClient;
    public readonly alertSource: AlertSource;
    private readonly handlers: LitterRobotAccessory[] = [];
    private readonly petHandlers = new Map<string, PetAccessory>();
    private petRefreshTimer?: NodeJS.Timeout;
    private readonly unsubscribers: Array<() => void> = [];
    private readonly pollTimers = new Map<string, NodeJS.Timeout>();
    private shuttingDown = false;

    constructor(
        public readonly log: Logger,
        public readonly platformConfig: PlatformConfig,
        public readonly api: API,
    ) {
        this.Service = api.hap.Service;
        this.Characteristic = api.hap.Characteristic;

        this.config = platformConfig as unknown as Config;
        this.options = resolveConfig(this.config);
        this.alertSource = new AlertSource(
            this.config.alertStatePath || path.join(this.api.user.storagePath(), 'lr5-alerts.json'),
            this.log,
        );

        if (!this.options.email || !this.options.password) {
            // Never log the config object — it carries credentials.
            this.log.error(`${PLATFORM_NAME} is not configured: 'email' and 'password' are required.`);
            return;
        }

        this.api.on('didFinishLaunching', () => {
            this.discover().catch(err => this.log.error(`Discovery failed: ${err instanceof Error ? err.message : err}`));
        });

        this.api.on('shutdown', () => {
            this.shutdown();
        });
    }

    /** 204-safe settings PATCH, used by accessories for night-light / panel-lock writes. */
    public async patchRobotSettings(serial: string, body: Record<string, unknown>): Promise<boolean> {
        return this.client ? this.client.patchRobotSettings(serial, body) : false;
    }

    /** Cache accessories restored by Homebridge at startup. */
    configureAccessory(accessory: PlatformAccessory) {
        this.log.info('Loading accessory from cache:', accessory.displayName);
        this.accessories.push(accessory);
    }

    private async discover(): Promise<void> {
        // Load the optional local extensions file (opt-in) before wiring accessories.
        if (this.options.enableLocalExtensions) {
            loadExtensions(this.api.user.storagePath(), this.log);
        }

        this.client = new WhiskerClient(
            this.log,
            this.api.user.storagePath(),
            this.options.email!,
            this.options.password!,
        );

        const robots = await this.client.start();
        if (robots.length === 0) {
            this.log.warn('No Litter-Robot 5 units available. Cached accessories (if any) will show "No Response".');
            return;
        }

        const discoveredUuids = new Set<string>();
        for (const robot of robots) {
            if (this.options.excludedSerials.includes(robot.serial)) {
                this.log.info(`Skipping excluded robot "${robot.name}" (${robot.serial}).`);
                continue;
            }
            discoveredUuids.add(this.api.hap.uuid.generate(robot.serial));
            this.registerRobot(robot);
        }

        // Pets (per-cat weight tiles).
        for (const pet of this.client.getPets()) {
            const uuid = this.api.hap.uuid.generate(`pet:${pet.id}`);
            discoveredUuids.add(uuid);
            this.registerPet(pet, uuid);
        }
        this.startPetRefresh();

        // Note any cached accessories no longer discovered, but do NOT auto-remove them —
        // a transient cloud hiccup or isOnboarded flicker shouldn't delete the user's tiles.
        const orphans = this.accessories.filter(a => !discoveredUuids.has(a.UUID));
        for (const orphan of orphans) {
            this.log.warn(
                `Cached accessory "${orphan.displayName}" was not returned by Whisker this run. ` +
                'Leaving it in place (it will show "No Response"). Remove it manually if the robot is gone.',
            );
        }
    }

    private registerRobot(robot: LitterRobot5): void {
        const uuid = this.api.hap.uuid.generate(robot.serial);
        let accessory = this.accessories.find(a => a.UUID === uuid);

        if (accessory) {
            this.log.info('Restoring robot from cache:', robot.name);
            accessory.context.serial = robot.serial;
            this.api.updatePlatformAccessories([accessory]);
        } else {
            this.log.info('Adding new robot:', robot.name);
            accessory = new this.api.platformAccessory(robot.name, uuid, this.api.hap.Categories.OTHER);
            accessory.context.serial = robot.serial;
            this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
            this.accessories.push(accessory);
        }

        // Apply any per-unit overrides on top of the global defaults.
        const options = resolveRobotOptions(this.options, this.findRobotConfig(robot));
        const handler = new LitterRobotAccessory(this, accessory, robot, options);
        this.handlers.push(handler);

        // Push to HomeKit on every state change (refresh() and optimistic writes emit this).
        const unsub = robot.on(EVENT_UPDATE, () => {
            try {
                handler.update();
            } catch (err) {
                this.log.debug(`Update handler error for ${robot.name}: ${err instanceof Error ? err.message : err}`);
            }
        });
        this.unsubscribers.push(unsub);

        // Seed initial HomeKit state from the data already loaded by connect().
        handler.update();

        this.startPolling(robot);
    }

    private registerPet(pet: Pet, uuid: string): void {
        const name = String((pet as unknown as { name?: string }).name ?? 'Pet');
        let accessory = this.accessories.find(a => a.UUID === uuid);
        if (accessory) {
            this.log.info('Restoring pet from cache:', name);
            this.api.updatePlatformAccessories([accessory]);
        } else {
            this.log.info('Adding new pet:', name);
            accessory = new this.api.platformAccessory(name, uuid, this.api.hap.Categories.OTHER);
            accessory.context.petId = pet.id;
            this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
            this.accessories.push(accessory);
        }
        this.petHandlers.set(uuid, new PetAccessory(this, accessory, pet));
    }

    /** Periodically re-fetch pet weights (they change slowly) and push to the tiles. */
    private startPetRefresh(): void {
        if (this.petRefreshTimer || this.petHandlers.size === 0) return;
        const tick = async () => {
            if (this.shuttingDown) return;
            try {
                await this.client?.refreshPets();
                for (const pet of this.client?.getPets() ?? []) {
                    this.petHandlers.get(this.api.hap.uuid.generate(`pet:${pet.id}`))?.update(pet);
                }
            } catch (err) {
                this.log.debug(`Pet refresh failed: ${err instanceof Error ? err.message : err}`);
            } finally {
                if (!this.shuttingDown) this.petRefreshTimer = setTimeout(tick, 15 * 60 * 1000);
            }
        };
        this.petRefreshTimer = setTimeout(tick, 15 * 60 * 1000);
    }

    /** True when the optional external monitor reports the Whisker cloud is degraded. */
    private cloudDegraded(): boolean {
        return this.options.cloudHealthHint && this.alertSource.getCloudHint()?.degraded === true;
    }

    /** Find a per-unit config override matching this robot by serial or (case-insensitive) name. */
    private findRobotConfig(robot: LitterRobot5): RobotConfig | undefined {
        const list = this.config.robots;
        if (!Array.isArray(list)) return undefined;
        const serial = robot.serial;
        const name = (robot.name || '').trim().toLowerCase();
        return list.find(rc =>
            (typeof rc.serial === 'string' && rc.serial.trim() === serial) ||
            (typeof rc.name === 'string' && rc.name.trim().toLowerCase() === name));
    }

    /** Recursive self-scheduling poll loop with backoff. refresh() emits EVENT_UPDATE → handler.update(). */
    private startPolling(robot: LitterRobot5): void {
        const base = this.options.pollingIntervalMs;
        let delayMs = base;

        const poll = async () => {
            if (this.shuttingDown) return;
            try {
                await robot.refresh();
                // Back off if the external monitor reports the cloud is degraded (coordinated backoff).
                delayMs = this.cloudDegraded() ? this.options.degradedPollingIntervalMs : base;
            } catch (err) {
                delayMs = Math.min(delayMs * 2, 5 * 60 * 1000);
                this.log.debug(
                    `Poll failed for ${robot.name} (${err instanceof Error ? err.message : err}). ` +
                    `Next attempt in ${Math.round(delayMs / 1000)}s.`,
                );
            } finally {
                if (!this.shuttingDown) {
                    this.pollTimers.set(robot.serial, setTimeout(poll, delayMs));
                }
            }
        };

        this.pollTimers.set(robot.serial, setTimeout(poll, base));
    }

    private shutdown(): void {
        this.shuttingDown = true;
        for (const timer of this.pollTimers.values()) {
            clearTimeout(timer);
        }
        this.pollTimers.clear();
        if (this.petRefreshTimer) {
            clearTimeout(this.petRefreshTimer);
            this.petRefreshTimer = undefined;
        }
        for (const unsub of this.unsubscribers) {
            try {
                unsub();
            } catch {
                /* ignore */
            }
        }
        for (const handler of this.handlers) {
            try {
                handler.dispose();
            } catch {
                /* ignore */
            }
        }
        if (this.client) {
            void this.client.disconnect();
        }
    }
}
