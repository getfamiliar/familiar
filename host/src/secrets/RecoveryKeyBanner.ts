import type { BannerRow, NewBanner } from "@getfamiliar/shared";

/**
 * Text of the banner the host keeps up while the secret store has no
 * recovery key. Written as an instruction to the agent, like the
 * workspace-update banners.
 */
export const NO_RECOVERY_KEY_BANNER_TEXT =
    'The secret store has no recovery key. Tell the user once, briefly: if this machine breaks (or, in unlock mode "reboot", the passphrase is forgotten), all stored secrets are lost. They should run `familiar secrets recovery-key add` in a terminal and keep the 24 words offline. Then remove this banner.';

/** Lifetime of the banner; it is re-created on the next daemon start while still needed. */
const BANNER_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

/** The part of `BannerBus` this module needs. */
export interface BannerStore {
    create(banner: NewBanner): Promise<unknown>;
    listActive(): Promise<BannerRow[]>;
    remove(ids: readonly string[]): Promise<string[]>;
}

/**
 * Create the "no recovery key" banner when the store has none and no
 * such banner is active; remove it when a recovery key exists.
 *
 * @param banners Banner storage.
 * @param recoveryKeyCount Number of recovery keys of the store.
 * @returns Whether a banner was created.
 */
export async function syncRecoveryKeyBanner(
    banners: BannerStore,
    recoveryKeyCount: number,
): Promise<boolean> {
    const active = (await banners.listActive()).filter(
        (banner) => banner.text === NO_RECOVERY_KEY_BANNER_TEXT,
    );
    if (recoveryKeyCount > 0) {
        await banners.remove(active.map((banner) => banner.id));
        return false;
    }
    if (active.length > 0) {
        return false;
    }
    await banners.create({
        text: NO_RECOVERY_KEY_BANNER_TEXT,
        expiresAt: new Date(Date.now() + BANNER_LIFETIME_MS).toISOString(),
    });
    return true;
}
