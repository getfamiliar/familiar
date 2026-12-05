import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import type { HostContext } from "@getfamiliar/shared";
import { tokenCacheSecretName } from "./TokenCacheStorage.js";

/**
 * Warn about token-cache files from before the secret store
 * (`data/ms365/auth/<upn>.json`). They are no longer read; there is no
 * automatic migration, so the warning names the command that moves each
 * one (or the user logs in again).
 *
 * @param ctx Host context.
 */
export function warnAboutLegacyTokenFiles(ctx: HostContext): void {
    const directory = path.join(ctx.dataDir, "ms365", "auth");
    if (!existsSync(directory)) {
        return;
    }
    const files = readdirSync(directory).filter(
        (entry) => entry.endsWith(".json") && !entry.startsWith("."),
    );
    for (const file of files) {
        const upn = file.slice(0, -".json".length).toLowerCase();
        ctx.logger.warn(
            `ms365: ${path.join(directory, file)} is no longer read — move it with "familiar secrets set ${tokenCacheSecretName(upn)} < ${path.join(directory, file)}" and delete the file (or run "familiar ms365 login" again)`,
        );
    }
}
