import type { MountWebPage } from "@getfamiliar/shared";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserApp } from "@/components/browser-app";
import { scopeStylesheet } from "@/lib/scoped-style";
import css from "./index.css?inline";

/** Attribute marking the page container; the stylesheet is scoped to it. */
const SCOPE_ATTRIBUTE = "data-familiar-page";

/** Selector of the page container. */
const SCOPE_SELECTOR = `[${SCOPE_ATTRIBUTE}="browser"]`;

/** Style elements of the mounted pages (normally one). */
const mountedStyles = new Set<HTMLStyleElement>();

if (import.meta.hot) {
    import.meta.hot.accept("./index.css?inline", (next) => {
        const text = (next as { default?: string } | undefined)?.default;
        if (text !== undefined) {
            for (const style of mountedStyles) {
                style.textContent = scopeStylesheet(text, SCOPE_SELECTOR);
            }
        }
    });
}

/**
 * Entry of the Browser page: list, detail and recording of browser
 * automations. Own React root, stylesheet scoped to the container, no
 * portals.
 *
 * @param container Content area of the web UI.
 * @param context Route prefix, user, navigation.
 * @returns Unmount function.
 */
const mount: MountWebPage = (container, context) => {
    const style = document.createElement("style");
    style.dataset.familiarPage = "browser";
    style.textContent = scopeStylesheet(css, SCOPE_SELECTOR);
    container.setAttribute(SCOPE_ATTRIBUTE, "browser");
    // The header slot gets the same scope: the page's header controls render there.
    context.header.slot.setAttribute(SCOPE_ATTRIBUTE, "browser");
    document.head.append(style);
    mountedStyles.add(style);
    const root = createRoot(container);
    root.render(
        <StrictMode>
            <BrowserApp
                basePath={context.basePath}
                initialPath={context.pathname}
                header={context.header}
            />
        </StrictMode>,
    );
    return () => {
        root.unmount();
        style.remove();
        container.removeAttribute(SCOPE_ATTRIBUTE);
        context.header.slot.removeAttribute(SCOPE_ATTRIBUTE);
        mountedStyles.delete(style);
    };
};

export default mount;
