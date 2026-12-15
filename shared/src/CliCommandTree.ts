/**
 * Description of the `familiar` CLI's command tree, as plugins see it
 * through `ctx.cli.describeCommands()` (e.g. for tab completion in the
 * web console). Free of node imports, so browser bundles can import the
 * types.
 */

/** One `--option` of a command. */
export interface CliOption {
    /** Long name without dashes (`raw` for `--raw`). */
    readonly name: string;
    /** Short or alternative names without dashes (`r` for `-r`). */
    readonly aliases: readonly string[];
    /** `boolean` flags take no value; `string` options take the next token. */
    readonly type: "boolean" | "string";
    readonly description?: string;
    /** Placeholder for the value shown in help (`<id>`). */
    readonly valueHint?: string;
}

/** One positional argument of a command. */
export interface CliPositional {
    readonly name: string;
    readonly description?: string;
    readonly isRequired: boolean;
}

/** A command with its options, positionals and subcommands (sorted by name). */
export interface CliCommandNode {
    /** Name as typed (`familiar` for the root). */
    readonly name: string;
    readonly description?: string;
    readonly options: readonly CliOption[];
    readonly positionals: readonly CliPositional[];
    readonly subCommands: readonly CliCommandNode[];
}

/** How to start the `familiar` CLI of the running installation (`ctx.cli`). */
export interface FamiliarCliApi {
    /** Executable to spawn (the node binary running the daemon). */
    readonly command: string;
    /** Arguments before the CLI's own arguments (node flags and the CLI entry script). */
    readonly args: readonly string[];
    /** The instance folder (`FAMILIAR_HOME`); run the CLI with it as cwd and `FAMILIAR_HOME`. */
    readonly homeDir: string;
    /**
     * The command tree of this CLI, including plugin commands.
     *
     * @returns The root command (`familiar`).
     * @throws {Error} Outside a process started through the `familiar` CLI entry.
     */
    describeCommands(): Promise<CliCommandNode>;
}
