import { PlatformAccessory } from 'homebridge';
import { Pet } from 'nodelitterbot';

import { Platform } from './Platform';

/**
 * Exposes a pet's weight as a HomeKit tile. HAP has no "weight" characteristic, so we use a
 * HumiditySensor (0–100) — a cat's weight in lb fits that range and shows as a glanceable number
 * with history. Read-only.
 */
export class PetAccessory {
    private readonly service;

    constructor(
        private readonly platform: Platform,
        private readonly accessory: PlatformAccessory,
        private pet: Pet,
    ) {
        const C = this.platform.Characteristic;
        const S = this.platform.Service;

        const info = this.accessory.getService(S.AccessoryInformation) || this.accessory.addService(S.AccessoryInformation);
        info.setCharacteristic(C.Manufacturer, 'Whisker')
            .setCharacteristic(C.Model, this.safe(() => String(this.pet.petType ?? 'Pet'), 'Pet'))
            .setCharacteristic(C.SerialNumber, this.safe(() => String(this.pet.id), 'pet'));

        const label = `${this.safe(() => this.pet.name, 'Pet')} Weight`;
        this.service = this.accessory.getService(S.HumiditySensor) || this.accessory.addService(S.HumiditySensor, label);
        this.service.setCharacteristic(C.Name, label);
        this.service.getCharacteristic(C.CurrentRelativeHumidity).onGet(() => this.weight());

        this.update(this.pet);
    }

    /** Refresh from a (possibly new) Pet instance. */
    update(pet: Pet): void {
        this.pet = pet;
        this.service.updateCharacteristic(this.platform.Characteristic.CurrentRelativeHumidity, this.weight());
    }

    /** Weight in lb, clamped to the HumiditySensor 0–100 range. */
    private weight(): number {
        return this.safe(() => {
            const w = Number(this.pet.weight);
            return isNaN(w) ? 0 : Math.max(0, Math.min(100, Math.round(w * 10) / 10));
        }, 0);
    }

    private safe<T>(fn: () => T, fallback: T): T {
        try {
            const v = fn();
            return v === undefined || v === null ? fallback : v;
        } catch {
            return fallback;
        }
    }
}
