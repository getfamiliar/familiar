import type { ITheme } from "@xterm/xterm";

/** Background of the console (also of its frame, see `page.ts`). */
export const CONSOLE_BACKGROUND = "#000000";

/**
 * The console's theme: white on black in light and dark mode alike, so
 * CLI output written for a dark terminal (e.g. black or dim text on the
 * default background) stays readable.
 */
export const TERMINAL_THEME: ITheme = {
    background: CONSOLE_BACKGROUND,
    foreground: "#ffffff",
    cursor: "#ffffff",
    cursorAccent: CONSOLE_BACKGROUND,
    selectionBackground: "#3a3f4b",
    scrollbarSliderBackground: "#ffffff33",
    scrollbarSliderHoverBackground: "#ffffff66",
    black: "#484f58",
    red: "#ff7b72",
    green: "#3fb950",
    yellow: "#d29922",
    blue: "#58a6ff",
    magenta: "#bc8cff",
    cyan: "#39c5cf",
    white: "#b1bac4",
    brightBlack: "#6e7681",
    brightRed: "#ffa198",
    brightGreen: "#56d364",
    brightYellow: "#e3b341",
    brightBlue: "#79c0ff",
    brightMagenta: "#d2a8ff",
    brightCyan: "#56d4dd",
    brightWhite: "#ffffff",
};
