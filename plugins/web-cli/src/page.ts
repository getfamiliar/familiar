import type { MountWebPage } from "@getfamiliar/shared";
import xtermCss from "@xterm/xterm/css/xterm.css?inline";
import { mountConsole } from "./lib/console-view.ts";
import { CONSOLE_BACKGROUND } from "./lib/terminal-theme.ts";

/** Attribute marking the page container; the page's own rules are scoped to it. */
const SCOPE_ATTRIBUTE = "data-familiar-page";

/** Layout of the page: a black, rounded frame fills the content area with a margin; the terminal fills the frame. */
const PAGE_CSS = `
[${SCOPE_ATTRIBUTE}="web-cli"] {
    position: relative;
    min-height: 0;
    flex: 1 1 auto;
}
[${SCOPE_ATTRIBUTE}="web-cli"] .web-cli-frame {
    position: absolute;
    inset: 0.75rem 1rem 1rem;
    padding: 0.5rem 0.75rem;
    border-radius: 0.625rem;
    background: ${CONSOLE_BACKGROUND};
}
[${SCOPE_ATTRIBUTE}="web-cli"] .web-cli-terminal {
    width: 100%;
    height: 100%;
    overflow: hidden;
}
`;

/**
 * Entry of the console page: the web UI imports this module and calls
 * the default export with its content area. xterm's stylesheet only
 * styles its own `.xterm` classes, so it is injected as it is.
 *
 * @param container Content area of the web UI.
 * @param context Route prefix and the rest of the page context.
 * @returns Unmount function (closes the console, ending a running command).
 */
const mount: MountWebPage = (container, context) => {
    const style = document.createElement("style");
    style.dataset.familiarPage = "web-cli";
    style.textContent = `${xtermCss}\n${PAGE_CSS}`;
    document.head.append(style);
    container.setAttribute(SCOPE_ATTRIBUTE, "web-cli");
    const frame = document.createElement("div");
    frame.className = "web-cli-frame";
    const terminalElement = document.createElement("div");
    terminalElement.className = "web-cli-terminal";
    frame.append(terminalElement);
    container.append(frame);
    const unmountConsole = mountConsole(terminalElement, context.basePath);
    return () => {
        unmountConsole();
        frame.remove();
        container.removeAttribute(SCOPE_ATTRIBUTE);
        style.remove();
    };
};

export default mount;
