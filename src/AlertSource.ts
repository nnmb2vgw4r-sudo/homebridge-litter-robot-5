import { Logger } from 'homebridge';
import * as fs from 'fs';

/**
 * Optional alert state published by an external monitor (e.g. the user's Pi service).
 * If present and fresh, the plugin prefers these determinations over its own detection,
 * so fault/drawer logic has a single source of truth. Absent/stale → plugin falls back.
 */
export interface RobotAlert {
    drawerFull?: boolean;
    needsAttention?: boolean;
    stuckCycle?: boolean;
    updatedAt?: number;
}

const STALE_MS = 5 * 60 * 1000;

export class AlertSource {
    constructor(
        private readonly filePath: string | undefined,
        private readonly log: Logger,
    ) {}

    get enabled(): boolean {
        return !!this.filePath;
    }

    /** The monitor's alert state for a serial, or null if unavailable/stale/unparseable. */
    get(serial: string): RobotAlert | null {
        if (!this.filePath) return null;
        try {
            if (!fs.existsSync(this.filePath)) return null;
            const data = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Record<string, RobotAlert>;
            const entry = data[serial];
            if (!entry) return null;
            if (typeof entry.updatedAt === 'number' && Date.now() - entry.updatedAt > STALE_MS) return null;
            return entry;
        } catch (err) {
            this.log.debug(`AlertSource read failed: ${err instanceof Error ? err.message : err}`);
            return null;
        }
    }
}
