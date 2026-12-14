import * as fs from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { HostContext } from "@getfamiliar/shared";

/** Name of the browser image (local tag and published name). */
export const BROWSER_IMAGE_NAME = "familiar-browser";

/**
 * Locate the Stagehand extension of the installed SDK. The image must
 * carry exactly this build: `connect()` compares the service worker's
 * build fingerprint with the SDK's and would try to reload a stale
 * extension from a host path the browser cannot see.
 *
 * @returns Absolute path of `@browserbasehq/stagehand/dist/extension`.
 * @throws If the package layout is unexpected.
 */
export function resolveStagehandExtensionDir(): string {
    const entry = fileURLToPath(import.meta.resolve("@browserbasehq/stagehand"));
    let dir = path.dirname(entry);
    while (path.basename(dir) !== "dist") {
        const parent = path.dirname(dir);
        if (parent === dir) {
            throw new Error(
                `Cannot find the dist/ folder of @browserbasehq/stagehand above ${entry}`,
            );
        }
        dir = parent;
    }
    return path.join(dir, "extension");
}

/**
 * Stage the Stagehand extension into the build context (`image/.build/`).
 * Also used by CI before building the published image.
 *
 * @param imageContext Absolute path of `plugins/browser/image`.
 */
export async function prepareBrowserBuildContext(imageContext: string): Promise<void> {
    const target = path.join(imageContext, ".build", "stagehand-extension");
    await fs.rm(target, { recursive: true, force: true });
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.cp(resolveStagehandExtensionDir(), target, { recursive: true });
}

/**
 * Make the browser image available (build in dev, pull when installed).
 *
 * @param ctx Host context.
 * @param imageContext Absolute path of `plugins/browser/image`.
 * @returns Local image tag.
 */
export function ensureBrowserImage(ctx: HostContext, imageContext: string): Promise<string> {
    return ctx.images.ensure({
        name: BROWSER_IMAGE_NAME,
        buildContext: imageContext,
        prepare: () => prepareBrowserBuildContext(imageContext),
    });
}
