import { Logger } from 'homebridge';
import * as fs from 'fs';
import * as path from 'path';

import { Account, LitterRobot5, Pet } from 'nodelitterbot';
import type { TokenSet } from 'nodelitterbot';

const TOKEN_FILENAME = 'litter-robot-5-tokens.json';
const LR5_ENDPOINT = 'https://ub.prod.iothings.site';

// getRobots() types its class parameter as `new (...args: unknown[]) => T`, which the
// LR5 constructor `(data, account)` doesn't structurally satisfy under strict mode.
const LR5_CLASS = LitterRobot5 as unknown as new (...args: unknown[]) => LitterRobot5;

/**
 * Owns the single Whisker `Account` for the platform.
 *
 * Responsibilities:
 *  - Persist/refresh the Cognito token set so we avoid a full password login on every restart.
 *  - Connect with exponential backoff, giving up hard on an authentication failure (bad
 *    credentials) so we never hammer Cognito into a lockout.
 *  - Never log credentials or tokens.
 */
export class WhiskerClient {
    private readonly account: Account;
    private readonly tokenPath: string;
    /** Set once a login fails with bad credentials — we stop retrying until reconfigured. */
    public authFailed = false;

    constructor(
        private readonly log: Logger,
        storagePath: string,
        private readonly email: string,
        private readonly password: string,
    ) {
        this.tokenPath = path.join(storagePath, TOKEN_FILENAME);

        const token = this.loadToken();
        this.account = new Account({
            token,
            // Fired whenever the session mints/refreshes tokens. Persist them.
            tokenUpdateCallback: (t) => this.persistToken(t),
        });
    }

    /**
     * Connect to Whisker and return the discovered LR5 units.
     * Retries transient failures with backoff; gives up immediately on auth failure.
     */
    async start(): Promise<LitterRobot5[]> {
        const maxTransientAttempts = 4;
        let attempt = 0;
        let delayMs = 5000;

        // eslint-disable-next-line no-constant-condition
        while (true) {
            try {
                // We own polling ourselves (subscribeForUpdates: false).
                await this.account.connect({
                    username: this.email,
                    password: this.password,
                    loadRobots: true,
                    loadPets: true,
                    subscribeForUpdates: false,
                });
                const robots = this.account.getRobots(LR5_CLASS);
                this.log.info(`Connected to Whisker. Found ${robots.length} Litter-Robot 5 unit(s).`);
                return robots;
            } catch (err) {
                if (this.isAuthFailure(err)) {
                    this.authFailed = true;
                    this.log.error(
                        'Whisker login failed — check the email/password in your config. ' +
                        'Not retrying (to avoid an account lockout).',
                    );
                    return [];
                }
                attempt++;
                if (attempt > maxTransientAttempts) {
                    this.log.error(
                        `Could not reach Whisker after ${maxTransientAttempts} attempts. ` +
                        'Giving up for now; restart Homebridge to retry.',
                    );
                    return [];
                }
                this.log.warn(
                    `Whisker connection attempt ${attempt} failed (${this.briefError(err)}). ` +
                    `Retrying in ${Math.round(delayMs / 1000)}s.`,
                );
                await this.sleep(delayMs);
                delayMs = Math.min(delayMs * 2, 60000);
            }
        }
    }

    /**
     * Apply a settings PATCH directly. The LR5 answers a successful settings write with an
     * `application/json` content-type but an EMPTY body, so the library's request() calls
     * resp.json() and throws ("Unexpected end of JSON input") — making its settings setters
     * return false even though the write succeeded. A raw fetch (treating resp.ok as success)
     * bypasses that, and also lets us send the title-case mode the API requires.
     */
    async patchRobotSettings(serial: string, body: Record<string, unknown>): Promise<boolean> {
        try {
            // Account.getBearerAuthorization() is public and refreshes an expired token first.
            const auth = await this.account.getBearerAuthorization();
            if (!auth) return false;
            const doFetch = (globalThis as unknown as { fetch: (u: string, o: unknown) => Promise<{ ok: boolean; status: number }> }).fetch;
            const resp = await doFetch(`${LR5_ENDPOINT}/robots/${serial}`, {
                method: 'PATCH',
                headers: { authorization: auth, 'content-type': 'application/json' },
                body: JSON.stringify(body),
            });
            if (!resp.ok) this.log.debug(`PATCH ${serial} -> HTTP ${resp.status}`);
            return resp.ok;
        } catch (err) {
            this.log.debug(`PATCH settings failed: ${this.briefError(err)}`);
            return false;
        }
    }

    /** Pets on the account (cats), with their latest weight. */
    getPets(): Pet[] {
        return (this.account as unknown as { pets?: Pet[] }).pets ?? [];
    }

    /** Re-fetch pet data (weights update slowly; call on an interval). */
    async refreshPets(): Promise<void> {
        try {
            await this.account.loadPets();
        } catch (err) {
            this.log.debug(`refreshPets failed: ${this.briefError(err)}`);
        }
    }

    /** Cleanly tear down transports/subscriptions. */
    async disconnect(): Promise<void> {
        try {
            await this.account.disconnect();
        } catch (err) {
            this.log.debug(`Error during Whisker disconnect: ${this.briefError(err)}`);
        }
    }

    // -------------------------------------------------------------------------
    // Token persistence
    // -------------------------------------------------------------------------

    private loadToken(): TokenSet | undefined {
        try {
            if (!fs.existsSync(this.tokenPath)) return undefined;
            const raw = fs.readFileSync(this.tokenPath, 'utf8');
            const parsed = JSON.parse(raw) as TokenSet;
            if (parsed && parsed.access_token && parsed.id_token) {
                this.log.debug('Loaded persisted Whisker token set.');
                return parsed;
            }
        } catch (err) {
            this.log.debug(`Could not read persisted token (${this.briefError(err)}); will log in fresh.`);
        }
        return undefined;
    }

    private persistToken(token: TokenSet | null): void {
        try {
            if (!token) {
                if (fs.existsSync(this.tokenPath)) fs.rmSync(this.tokenPath);
                return;
            }
            fs.writeFileSync(this.tokenPath, JSON.stringify(token), { mode: 0o600 });
            // Tighten perms even if the file already existed with looser ones.
            fs.chmodSync(this.tokenPath, 0o600);
        } catch (err) {
            this.log.debug(`Could not persist token (${this.briefError(err)}).`);
        }
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

    private isAuthFailure(err: unknown): boolean {
        // Prefer the library's typed login exception; fall back to a narrow message match so a
        // transient error that merely contains "invalid" isn't mistaken for bad credentials.
        const name = (err as { name?: string })?.name ?? '';
        if (name === 'LitterRobotLoginException') return true;
        const msg = this.briefError(err).toLowerCase();
        return /not authori[sz]ed|incorrect username or password|invalid (username|password|credential)/.test(msg);
    }

    /** Extract a short, non-sensitive error string. Never include the config. */
    private briefError(err: unknown): string {
        if (err instanceof Error) return err.message;
        if (typeof err === 'string') return err;
        try {
            return JSON.stringify(err);
        } catch {
            return String(err);
        }
    }

    private sleep(ms: number): Promise<void> {
        return new Promise(resolve => setTimeout(resolve, ms));
    }
}
