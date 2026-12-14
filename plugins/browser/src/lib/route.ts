/** Views of the browser page. */
export type Route =
    | { readonly view: "list" }
    | { readonly view: "new" }
    | { readonly view: "detail"; readonly id: string }
    | { readonly view: "record"; readonly recordingId: string }
    | { readonly view: "run"; readonly runId: string };

/**
 * Route from a path below the plugin's base path.
 *
 * @param pathname Full path.
 * @param basePath Plugin base path.
 * @returns Route (list for anything unknown).
 */
export function parseRoute(pathname: string, basePath: string): Route {
    const rest = pathname.startsWith(basePath) ? pathname.slice(basePath.length) : "";
    const parts = rest.split("/").filter(Boolean).map(decodeURIComponent);
    if (parts[0] === "new") {
        return { view: "new" };
    }
    if (parts[0] === "a" && parts[1]) {
        return { view: "detail", id: parts[1] };
    }
    if (parts[0] === "record" && parts[1]) {
        return { view: "record", recordingId: parts[1] };
    }
    if (parts[0] === "run" && parts[1]) {
        return { view: "run", runId: parts[1] };
    }
    return { view: "list" };
}

/**
 * Path of a route.
 *
 * @param route Route.
 * @param basePath Plugin base path.
 * @returns Path.
 */
export function routePath(route: Route, basePath: string): string {
    switch (route.view) {
        case "new":
            return `${basePath}/new`;
        case "detail":
            return `${basePath}/a/${encodeURIComponent(route.id)}`;
        case "record":
            return `${basePath}/record/${encodeURIComponent(route.recordingId)}`;
        case "run":
            return `${basePath}/run/${encodeURIComponent(route.runId)}`;
        default:
            return basePath;
    }
}
