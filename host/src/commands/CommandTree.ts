import type { CliCommandNode, CliOption, CliPositional } from "@getfamiliar/shared";
import type { ArgDef, ArgsDef, CommandDef } from "citty";

/**
 * The root command of this process, set by the CLI entry right before
 * `runMain`. The daemon is itself a `familiar start` process, so its
 * plugins can describe the very tree the user's `familiar` runs.
 */
let registeredRoot: CommandDef | undefined;

/**
 * Root commands of plugins added to (or, as `null`, removed from) the
 * running daemon since the root was built.
 */
const pluginCommandChanges = new Map<string, CommandDef | null>();

/**
 * Record a plugin's root command after the daemon added or removed the plugin.
 *
 * @param pluginId Plugin id (the command's name).
 * @param command Its command, or `null` when it has none (any more).
 */
export function setPluginCommand(pluginId: string, command: CommandDef | null): void {
    pluginCommandChanges.set(pluginId, command);
}

/**
 * Remember the CLI's root command for {@link describeRegisteredCommands}.
 *
 * @param root The fully built root command (core and plugin commands).
 */
export function registerCliCommandRoot(root: CommandDef): void {
    registeredRoot = root;
}

/**
 * Describe the command tree registered by the CLI entry.
 *
 * @returns The root node.
 * @throws {Error} When no root was registered (process not started through the CLI entry).
 */
export async function describeRegisteredCommands(): Promise<CliCommandNode> {
    if (registeredRoot === undefined) {
        throw new Error(
            "the familiar command tree is unknown: this process was not started through the familiar CLI entry",
        );
    }
    const subCommands = { ...(await resolveValue(registeredRoot.subCommands)) };
    for (const [pluginId, command] of pluginCommandChanges) {
        if (command === null) {
            delete subCommands[pluginId];
        } else {
            subCommands[pluginId] = command;
        }
    }
    return describeCommandTree({ ...registeredRoot, subCommands }, "familiar");
}

/**
 * Describe a citty command and, recursively, its subcommands. Lazy
 * (`Resolvable`) metas, args and subcommands are resolved.
 *
 * @param command The command.
 * @param name Name the command is typed as (its key in the parent's `subCommands`).
 * @returns The command's node with options, positionals and sorted subcommands.
 */
export async function describeCommandTree(
    command: CommandDef,
    name: string,
): Promise<CliCommandNode> {
    const meta = await resolveValue(command.meta);
    const args: ArgsDef = (await resolveValue(command.args)) ?? {};
    const subCommandDefs = (await resolveValue(command.subCommands)) ?? {};
    const subCommands: CliCommandNode[] = [];
    for (const [subName, sub] of Object.entries(subCommandDefs)) {
        subCommands.push(await describeCommandTree(await resolveValue(sub), subName));
    }
    subCommands.sort((left, right) => left.name.localeCompare(right.name));
    const options: CliOption[] = [];
    const positionals: CliPositional[] = [];
    for (const [argName, def] of Object.entries(args)) {
        if (def.type === "positional") {
            positionals.push({
                name: argName,
                isRequired: def.required !== false,
                ...optionalDescription(def),
            });
            continue;
        }
        options.push(describeOption(argName, def));
    }
    return {
        name,
        ...(meta?.description ? { description: meta.description } : {}),
        options,
        positionals,
        subCommands,
    };
}

/**
 * Map a non-positional citty arg to a {@link CliOption}. citty treats an
 * arg without `type` as a string option.
 *
 * @param name The arg's key.
 * @param def Its definition.
 * @returns The option.
 */
function describeOption(name: string, def: ArgDef): CliOption {
    const alias = "alias" in def ? def.alias : undefined;
    const aliases = alias === undefined ? [] : Array.isArray(alias) ? [...alias] : [alias];
    return {
        name,
        aliases,
        type: def.type === "boolean" ? "boolean" : "string",
        ...optionalDescription(def),
        ...(def.valueHint ? { valueHint: def.valueHint } : {}),
    };
}

/**
 * The `description` field of an arg, omitted when empty.
 *
 * @param def The arg definition.
 * @returns `{ description }` or `{}`.
 */
function optionalDescription(def: ArgDef): { description?: string } {
    return def.description ? { description: def.description } : {};
}

/**
 * Resolve one of citty's `Resolvable` values (plain, promise, or
 * factory returning either).
 *
 * @param value The resolvable.
 * @returns The resolved value.
 */
async function resolveValue<T>(value: T | Promise<T> | (() => T | Promise<T>)): Promise<T> {
    return typeof value === "function" ? await (value as () => T | Promise<T>)() : await value;
}
