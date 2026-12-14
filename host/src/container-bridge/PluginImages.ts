import * as path from "node:path";
import type { Logger, PluginImageSpec } from "@getfamiliar/shared";
import { dockerExec } from "@getfamiliar/shared";
import type { Bootstrap } from "../Bootstrap.js";
import { pullImageIfNeeded } from "./Images.js";

/** Image names a plugin may claim: lower kebab case. */
const IMAGE_NAME_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** In-flight ensures per image name, so concurrent callers share one build. */
const inFlight = new Map<string, Promise<string>>();

/**
 * Backing of `ctx.images.ensure`: pull the version-pinned published
 * image in `pull` mode, otherwise run the spec's `prepare` and build it
 * from its context. Same image-mode rules as the agent and MCP runtime
 * images ({@link pullImageIfNeeded}); docker's layer cache keeps the
 * unchanged build fast. Concurrent calls for one name share one run.
 *
 * @param boot Bootstrap (image mode, registry, tag).
 * @param spec The plugin's image.
 * @param log Logger.
 * @returns The local tag (= `spec.name`).
 * @throws If the name is invalid or the pull/build fails.
 */
export function ensurePluginImage(
    boot: Bootstrap,
    spec: PluginImageSpec,
    log: Logger,
): Promise<string> {
    if (!IMAGE_NAME_PATTERN.test(spec.name)) {
        return Promise.reject(
            new Error(`Invalid plugin image name "${spec.name}" (lower kebab case expected).`),
        );
    }
    const running = inFlight.get(spec.name);
    if (running !== undefined) {
        return running;
    }
    const work = (async () => {
        if (await pullImageIfNeeded(boot, spec.name, log)) {
            return spec.name;
        }
        await spec.prepare?.();
        const dockerfile = path.join(spec.buildContext, spec.dockerfile ?? "Dockerfile");
        log.info(`building plugin image ${spec.name} from ${dockerfile}`);
        await dockerExec(["build", "-t", spec.name, "-f", dockerfile, spec.buildContext]);
        return spec.name;
    })().finally(() => inFlight.delete(spec.name));
    inFlight.set(spec.name, work);
    return work;
}
