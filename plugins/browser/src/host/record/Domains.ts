import {
    CHROMIUM_BACKGROUND_HOSTS,
    type EgressDecision,
    INFRASTRUCTURE_HOSTS,
} from "../runtime/BrowserSession.js";

/**
 * Hosts a recording actually used: allowed egress decisions, minus the
 * browser's own infrastructure and background traffic.
 *
 * @param decisions Egress proxy log.
 * @returns Distinct hosts in first-seen order.
 */
export function visitedHosts(decisions: readonly EgressDecision[]): string[] {
    const ignored = new Set([...INFRASTRUCTURE_HOSTS, ...CHROMIUM_BACKGROUND_HOSTS]);
    const hosts: string[] = [];
    for (const decision of decisions) {
        const host = decision.host?.toLowerCase();
        if (!host || decision.allowed !== true || ignored.has(host) || hosts.includes(host)) {
            continue;
        }
        hosts.push(host);
    }
    return hosts;
}

/**
 * Fold visited hosts into an allowlist: two or more hosts under the same
 * parent (e.g. `a.cdn.example.net`, `b.cdn.example.net`) become
 * `*.cdn.example.net` — typical for CDNs with numbered or hashed names.
 * The start host always stays exact. The user reviews the list before
 * saving.
 *
 * @param hosts Visited hosts.
 * @param startHost Host of the start URL.
 * @returns Allowlist patterns, sorted.
 */
export function suggestDomains(hosts: readonly string[], startHost: string): string[] {
    const byParent = new Map<string, string[]>();
    for (const host of hosts) {
        const labels = host.split(".");
        if (labels.length < 3) {
            continue;
        }
        const parent = labels.slice(1).join(".");
        byParent.set(parent, [...(byParent.get(parent) ?? []), host]);
    }
    const patterns = new Set<string>([startHost.toLowerCase()]);
    for (const host of hosts) {
        const parent = host.split(".").slice(1).join(".");
        const siblings = byParent.get(parent) ?? [];
        if (siblings.length >= 2 && parent.split(".").length >= 2) {
            patterns.add(`*.${parent}`);
        } else {
            patterns.add(host);
        }
    }
    // An exact host already covered by a wildcard is redundant.
    const wildcards = [...patterns].filter((p) => p.startsWith("*.")).map((p) => p.slice(1));
    return [...patterns]
        .filter(
            (p) =>
                p.startsWith("*.") ||
                p === startHost.toLowerCase() ||
                !wildcards.some((w) => p.endsWith(w)),
        )
        .sort();
}
