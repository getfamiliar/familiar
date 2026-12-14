/**
 * Field names that hold a link (`url`, `link`, `href`, `uri`, `linkUrl`,
 * `article_url`, `detailLink`, plurals of the single words).
 */
const LINK_FIELD_PATTERN = /(^|[_-])(url|link|href|uri)s?$|[a-z](Url|Link|Href|Uri)$/i;

/** Pattern of an element id Stagehand failed to map back to a URL. */
const UNRESOLVED_ELEMENT_ID = /^\d+-\d+$/;

/**
 * Mark link fields of an extract schema with `format: "uri"`. Stagehand
 * swaps such fields for element ids while the model reads the page and
 * puts the element's real `href` back afterwards; an unmarked string
 * field gets the raw id ("0-80"). `format: "url"` is normalised to
 * `"uri"` (only that survives the JSON Schema round trip). Returns a copy.
 *
 * @param schema JSON Schema (object at the root).
 * @returns Schema with link fields marked.
 */
export function markLinkFields(schema: Record<string, unknown>): Record<string, unknown> {
    return mark(schema, undefined) as Record<string, unknown>;
}

/**
 * Recursive worker of {@link markLinkFields}.
 *
 * @param node Schema node.
 * @param key Property name the node belongs to.
 * @returns Copied node.
 */
function mark(node: unknown, key: string | undefined): unknown {
    if (node === null || typeof node !== "object" || Array.isArray(node)) {
        return node;
    }
    const copy: Record<string, unknown> = { ...(node as Record<string, unknown>) };
    const types = Array.isArray(copy.type) ? copy.type : [copy.type];
    if (types.includes("string")) {
        const isLink =
            copy.format === "uri" ||
            copy.format === "url" ||
            (key !== undefined && LINK_FIELD_PATTERN.test(key));
        if (isLink) {
            copy.format = "uri";
        }
    }
    if (copy.properties && typeof copy.properties === "object") {
        copy.properties = Object.fromEntries(
            Object.entries(copy.properties as Record<string, unknown>).map(([name, child]) => [
                name,
                mark(child, name),
            ]),
        );
    }
    if (copy.items !== undefined) {
        // Array items inherit the array's name (`links: string[]`).
        copy.items = mark(copy.items, key);
    }
    for (const combinator of ["anyOf", "oneOf", "allOf"]) {
        if (Array.isArray(copy[combinator])) {
            copy[combinator] = (copy[combinator] as unknown[]).map((child) => mark(child, key));
        }
    }
    return copy;
}

/**
 * Paths of link fields (marked `format: "uri"` in the schema) whose value
 * is still a Stagehand element id (`0-80`) instead of a URL — the link
 * could not be resolved. Such a result must not be recorded.
 *
 * @param data Extract result.
 * @param schema The (marked) schema the result follows.
 * @param path Path prefix.
 * @returns Paths like `articles[0].url`.
 */
export function unresolvedLinks(data: unknown, schema: unknown, path = ""): string[] {
    if (schema === null || typeof schema !== "object") {
        return [];
    }
    const node = schema as Record<string, unknown>;
    if (typeof data === "string") {
        return node.format === "uri" && UNRESOLVED_ELEMENT_ID.test(data) ? [path || "(root)"] : [];
    }
    if (Array.isArray(data)) {
        return data.flatMap((item, index) =>
            unresolvedLinks(item, node.items, `${path}[${index}]`),
        );
    }
    if (
        data !== null &&
        typeof data === "object" &&
        node.properties &&
        typeof node.properties === "object"
    ) {
        const properties = node.properties as Record<string, unknown>;
        return Object.entries(data).flatMap(([name, value]) =>
            unresolvedLinks(value, properties[name], path ? `${path}.${name}` : name),
        );
    }
    return [];
}
