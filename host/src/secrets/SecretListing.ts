import type { SecretApproval, SecretInfo } from "@getfamiliar/shared";

/**
 * Name depth up to which `familiar secrets list` shows every secret on
 * its own row: `inference/keys/openai` (3 segments) stays, deeper names
 * such as `whatsapp/user/keys/pre-key/ODk` collapse into their folder
 * `whatsapp/user/keys/`.
 */
export const SECRET_LIST_GROUP_DEPTH = 3;

/** One row of a grouped secret listing. */
export type SecretListingRow =
    | { readonly kind: "secret"; readonly info: SecretInfo }
    | {
          readonly kind: "folder";
          /** Folder name ending in `/`, e.g. `whatsapp/user/keys/`. */
          readonly folder: string;
          readonly count: number;
          /** The common approval, or `mixed` when the secrets differ. */
          readonly approval: SecretApproval | "mixed";
      };

/**
 * Collapse deep secret names into folders, like `ls` instead of `find`.
 * Names deeper than {@link SECRET_LIST_GROUP_DEPTH} segments become one
 * row per folder at that depth. A prefix that already reaches that deep
 * opens the folder: grouping then starts one level below the prefix's
 * last complete folder, so `whatsapp/user/keys/` lists `pre-key/`,
 * `session/` … and `whatsapp/user/keys/pre-key/` the single keys.
 *
 * @param secrets Secrets in display order (as the broker lists them).
 * @param prefix The prefix the list was filtered by, if any.
 * @returns Rows in display order; a folder sits where its first secret was.
 */
export function groupSecretListing(
    secrets: readonly SecretInfo[],
    prefix: string | undefined,
): SecretListingRow[] {
    const prefixFolderDepth = prefix === undefined ? 0 : prefix.split("/").length - 1;
    const groupDepth = Math.max(SECRET_LIST_GROUP_DEPTH, prefixFolderDepth + 1);
    const rows: SecretListingRow[] = [];
    const folderIndex = new Map<string, number>();
    for (const info of secrets) {
        const segments = info.name.split("/");
        if (segments.length <= groupDepth) {
            rows.push({ kind: "secret", info });
            continue;
        }
        const folder = `${segments.slice(0, groupDepth).join("/")}/`;
        const index = folderIndex.get(folder);
        if (index === undefined) {
            folderIndex.set(folder, rows.length);
            rows.push({ kind: "folder", folder, count: 1, approval: info.approval });
            continue;
        }
        const row = rows[index];
        if (row?.kind !== "folder") {
            continue;
        }
        rows[index] = {
            ...row,
            count: row.count + 1,
            approval: row.approval === info.approval ? row.approval : "mixed",
        };
    }
    return rows;
}
