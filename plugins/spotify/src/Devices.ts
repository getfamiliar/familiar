import { ToolError } from "@getfamiliar/shared";
import type { SlimDevice } from "./Slim.js";

/**
 * Find the device a user-given name means: an exact name (case-insensitive) wins,
 * otherwise a unique partial match.
 *
 * @param devices The available devices.
 * @param wanted The name the agent passed.
 * @returns The matching device.
 * @throws {ToolError} `DeviceNotFound` when nothing matches, `AmbiguousDevice` when
 *   several devices contain the name; both list the available names.
 */
export function resolveDevice(
    devices: readonly SlimDevice[],
    wanted: string,
): SlimDevice & { readonly id: string } {
    const needle = wanted.trim().toLowerCase();
    const usable = devices.filter((d): d is SlimDevice & { readonly id: string } => d.id !== null);
    const available = usable.map((d) => `"${d.name}"`).join(", ") || "none";
    const exact = usable.filter((d) => d.name.toLowerCase() === needle);
    if (exact.length === 1) {
        return exact[0];
    }
    const partial =
        exact.length > 1 ? exact : usable.filter((d) => d.name.toLowerCase().includes(needle));
    if (partial.length === 1) {
        return partial[0];
    }
    if (partial.length === 0) {
        throw new ToolError(
            "DeviceNotFound",
            `No Spotify Connect device matches "${wanted}". Available devices: ${available}. ` +
                "A device only shows up while it is switched on and logged in to the user's Spotify account.",
        );
    }
    throw new ToolError(
        "AmbiguousDevice",
        `"${wanted}" matches several devices: ${partial.map((d) => `"${d.name}"`).join(", ")}. Repeat with the full device name.`,
    );
}
