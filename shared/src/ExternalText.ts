/**
 * Characters that render invisibly (or reorder text) and can hide
 * instructions from a human reviewer while the model still reads them:
 * C0/C1 controls except tab and newline, soft hyphen, zero-width and
 * bidi controls, word joiners / invisible operators, BOM, variation
 * selectors, and Unicode tag characters.
 */
const INVISIBLE_PATTERN =
    // biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the purpose.
    /[\u{0}-\u{8}\u{B}-\u{1F}\u{7F}-\u{9F}\u{AD}\u{200B}-\u{200F}\u{202A}-\u{202E}\u{2060}-\u{2064}\u{2066}-\u{2069}\u{FEFF}\u{E0000}-\u{E007F}]|[\u{FE00}-\u{FE0F}]|[\u{E0100}-\u{E01EF}]/gu;

/**
 * Remove invisible and bidi-control characters (see {@link INVISIBLE_PATTERN})
 * and normalize line endings to `\n`.
 *
 * @param text Untrusted text.
 * @returns The text without invisible characters.
 */
export function stripInvisibleText(text: string): string {
    return text.replace(/\r\n?/g, "\n").replace(INVISIBLE_PATTERN, "");
}

/**
 * Whether the text contains a character {@link stripInvisibleText} would
 * remove (CR excepted). For inputs where hidden characters are a sign of
 * an attack and should be refused rather than silently cleaned.
 *
 * @param text Untrusted text.
 * @returns `true` when an invisible or bidi-control character is present.
 */
export function hasInvisibleText(text: string): boolean {
    const withoutLineEndings = text.replace(/\r\n?/g, "\n");
    return stripInvisibleText(withoutLineEndings) !== withoutLineEndings;
}
