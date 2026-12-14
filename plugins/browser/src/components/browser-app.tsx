import type { WebPageHeader } from "@getfamiliar/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { AutomationDetail } from "@/components/automation-detail";
import { AutomationList } from "@/components/automation-list";
import { PageHeaderProvider } from "@/components/page-header";
import { RecordingView } from "@/components/recording-view";
import { RunView } from "@/components/run-view";
import { parseRoute, type Route, routePath } from "@/lib/route";

/**
 * Root of the Browser page with in-page routing (history API), so moving
 * between list, detail and recording does not reload the web UI.
 *
 * @param props.basePath Plugin base path.
 * @param props.initialPath Path at mount time.
 * @param props.header The web UI's header row (breadcrumb and actions).
 */
export function BrowserApp({
    basePath,
    initialPath,
    header,
}: {
    readonly basePath: string;
    readonly initialPath: string;
    readonly header: WebPageHeader;
}) {
    const [route, setRoute] = useState<Route>(() => parseRoute(initialPath, basePath));
    // The web UI gives the page a fixed-height flex area; the page scrolls itself.
    const scrollRef = useRef<HTMLDivElement | null>(null);

    useEffect(() => {
        const onPop = () => {
            setRoute(parseRoute(window.location.pathname, basePath));
            scrollRef.current?.scrollTo(0, 0);
        };
        window.addEventListener("popstate", onPop);
        return () => window.removeEventListener("popstate", onPop);
    }, [basePath]);

    const go = useCallback(
        (next: Route) => {
            window.history.pushState(null, "", routePath(next, basePath));
            setRoute(next);
            scrollRef.current?.scrollTo(0, 0);
        },
        [basePath],
    );

    const api = `${basePath}/api`;
    return (
        <PageHeaderProvider value={header}>
            <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto">
                <div className="mx-auto flex w-full max-w-7xl flex-col gap-4 p-4 text-foreground md:p-6">
                    {(route.view === "list" || route.view === "new") && (
                        <AutomationList api={api} go={go} isCreating={route.view === "new"} />
                    )}
                    {route.view === "detail" && (
                        <AutomationDetail key={route.id} api={api} id={route.id} go={go} />
                    )}
                    {route.view === "run" && (
                        <RunView
                            key={route.runId}
                            api={api}
                            basePath={basePath}
                            runId={route.runId}
                        />
                    )}
                    {route.view === "record" && (
                        <RecordingView
                            api={api}
                            basePath={basePath}
                            recordingId={route.recordingId}
                            go={go}
                        />
                    )}
                </div>
            </div>
        </PageHeaderProvider>
    );
}
