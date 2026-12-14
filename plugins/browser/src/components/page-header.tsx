import type { WebPageCrumb, WebPageHeader } from "@getfamiliar/shared";
import { createContext, type ReactNode, useContext, useEffect } from "react";
import { createPortal } from "react-dom";

/** The web UI's header row, handed down from the page's mount. */
const PageHeaderContext = createContext<WebPageHeader | null>(null);

/** Provider of the header row for the page's views. */
export const PageHeaderProvider = PageHeaderContext.Provider;

/**
 * Put a view's breadcrumb and header controls into the web UI's header
 * row: `crumbs` follow the page's menu entry ("Kim > Browser > …"),
 * `children` fill the row right of it (badges left, actions right via
 * `ml-auto`). The slot carries the page's style scope, so the portal is
 * styled like the page.
 *
 * @param props.crumbs Breadcrumb entries after the menu entry.
 * @param props.children Badges and actions.
 * @returns The portal (nothing outside a web UI header).
 */
export function PageHeader({
    crumbs,
    children,
}: {
    readonly crumbs: readonly WebPageCrumb[];
    readonly children?: ReactNode;
}) {
    const header = useContext(PageHeaderContext);
    const key = JSON.stringify(crumbs);
    // biome-ignore lint/correctness/useExhaustiveDependencies: the serialized crumbs are the dependency
    useEffect(() => {
        header?.setCrumbs(crumbs);
    }, [header, key]);
    if (header === null || children === undefined) {
        return null;
    }
    return createPortal(
        <div className="flex min-w-0 flex-1 items-center gap-2">{children}</div>,
        header.slot,
    );
}
