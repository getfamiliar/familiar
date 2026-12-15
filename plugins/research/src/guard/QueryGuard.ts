import { hasInvisibleText } from "@getfamiliar/shared";

/** Limits of the query check. */
export interface QueryLimits {
    /** Longest accepted query. */
    readonly maxChars: number;
}

/** Most lines a query may have. */
export const MAX_QUERY_LINES = 3;
/** Most email addresses a query may name (a person search needs one or two). */
export const MAX_QUERY_EMAILS = 5;
/** Most phone numbers a query may name. */
export const MAX_QUERY_PHONES = 5;
/** Longest URL a query may contain; long query strings are the classic encoding channel. */
export const MAX_QUERY_URL_CHARS = 64;

/** One rule a query broke. Names the rule and where, never the offending value. */
export interface QueryViolation {
    /** Stable rule id, e.g. `secret-jwt`. */
    readonly rule: string;
    /** Human-readable reason, safe to log and to show the agent. */
    readonly reason: string;
    /** 0-based character offset of the finding, when there is one. */
    readonly position?: number;
}

/** Shannon entropy (bits per character) above which a long token looks random. */
const HIGH_ENTROPY_BITS = 4.0;
/** Shortest token the entropy check looks at. */
const ENTROPY_MIN_LENGTH = 20;

/** Known secret formats (gitleaks-style prefixes). */
const SECRET_PATTERNS: ReadonlyArray<{
    readonly rule: string;
    readonly pattern: RegExp;
    readonly what: string;
}> = [
    {
        rule: "secret-pem",
        pattern: /-----BEGIN [A-Z ]*(?:PRIVATE KEY|CERTIFICATE)-----/,
        what: "a PEM key or certificate",
    },
    {
        rule: "secret-jwt",
        pattern: /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/,
        what: "a JSON web token",
    },
    { rule: "secret-aws", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/, what: "an AWS access key id" },
    {
        rule: "secret-github",
        pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/,
        what: "a GitHub token",
    },
    { rule: "secret-gitlab", pattern: /\bglpat-[\w-]{16,}/, what: "a GitLab token" },
    { rule: "secret-slack", pattern: /\bxox[abposr]-[\w-]{8,}/, what: "a Slack token" },
    { rule: "secret-google", pattern: /\bAIza[\w-]{30,}/, what: "a Google API key" },
    {
        rule: "secret-stripe",
        pattern: /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/,
        what: "a Stripe key",
    },
    {
        rule: "secret-openai",
        pattern: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}/,
        what: "an API key (sk-…)",
    },
    {
        rule: "secret-assignment",
        pattern:
            /\b(?:password|passwort|passwd|pwd|kennwort|token|secret|api[_-]?key|access[_-]?key)\s*[:=]/i,
        what: "a credential assignment (password=…, token: …)",
    },
];

/** Every URL-looking run (any scheme). */
const URL_PATTERN = /\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"']+/gi;
/** Email addresses. */
const EMAIL_PATTERN = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
/** Phone numbers: start with `+` or a leading 0, 8–20 characters of digits and separators. */
const PHONE_PATTERN = /(?:\+|(?<![\w])0)\d[\d \-/().]{6,18}\d/g;

/**
 * Check a research query before anything leaves the house: the query is
 * the only channel from the user's data to the internet, so it is
 * checked deterministically like an egress DLP filter. Person searches
 * stay possible (names, companies, places, a few emails and phone
 * numbers); credentials, payment and account numbers, encoded blobs and
 * address-book dumps are refused.
 *
 * @param query The query as the agent wrote it.
 * @param limits Length limit.
 * @returns Every rule the query breaks; empty when it may be sent.
 */
export function checkQuery(query: string, limits: QueryLimits): QueryViolation[] {
    const violations: QueryViolation[] = [];
    const text = query.trim();
    if (text.length === 0) {
        return [{ rule: "empty", reason: "the query is empty" }];
    }
    if (text.length > limits.maxChars) {
        violations.push({
            rule: "too-long",
            reason: `the query has ${text.length} characters, at most ${limits.maxChars} are allowed`,
        });
    }
    const lines = text.split(/\r?\n/).length;
    if (lines > MAX_QUERY_LINES) {
        violations.push({
            rule: "too-many-lines",
            reason: `the query has ${lines} lines, at most ${MAX_QUERY_LINES} are allowed`,
        });
    }
    if (hasInvisibleText(text)) {
        violations.push({
            rule: "invisible-characters",
            reason: "the query contains invisible or text-direction control characters",
        });
    }
    violations.push(...checkStructure(text));
    violations.push(...checkSecrets(text));
    violations.push(...checkNumbers(text));
    violations.push(...checkContacts(text));
    violations.push(...checkUrls(text));
    return violations;
}

/**
 * Refuse data dumps: code fences, JSON objects, CSV-like rows.
 *
 * @param text The query.
 * @returns Violations.
 */
function checkStructure(text: string): QueryViolation[] {
    const out: QueryViolation[] = [];
    const fence = text.indexOf("```");
    if (fence >= 0) {
        out.push({
            rule: "code-fence",
            reason: "the query contains a code block",
            position: fence,
        });
    }
    const json = /[{[]\s*"[^"]*"\s*:/.exec(text);
    if (json) {
        out.push({ rule: "json", reason: "the query contains JSON data", position: json.index });
    }
    const rows = text.split(/\r?\n/).filter((line) => (line.match(/[,;\t|]/g) ?? []).length >= 3);
    if (rows.length >= 2) {
        out.push({ rule: "table", reason: "the query looks like table rows (CSV)" });
    }
    return out;
}

/**
 * Known secret formats, long hex / base64 blobs and random-looking tokens.
 *
 * @param text The query.
 * @returns Violations.
 */
function checkSecrets(text: string): QueryViolation[] {
    const out: QueryViolation[] = [];
    for (const { rule, pattern, what } of SECRET_PATTERNS) {
        const match = pattern.exec(text);
        if (match) {
            out.push({ rule, reason: `the query contains ${what}`, position: match.index });
        }
    }
    const hex = /\b[0-9a-f]{32,}\b/i.exec(text);
    if (hex) {
        out.push({
            rule: "hex-blob",
            reason: "the query contains a long hex string",
            position: hex.index,
        });
    }
    for (const match of text.matchAll(/[A-Za-z0-9+/_-]{32,}={0,2}/g)) {
        if (/\d/.test(match[0]) && /[a-z]/.test(match[0]) && /[A-Z]/.test(match[0])) {
            out.push({
                rule: "base64-blob",
                reason: "the query contains a long encoded string",
                position: match.index,
            });
            break;
        }
    }
    for (const match of text.matchAll(new RegExp(`\\S{${ENTROPY_MIN_LENGTH},}`, "g"))) {
        const token = match[0];
        if (/^[a-z]+:\/\//i.test(token) || /^[\w.+-]+@[\w-]+(?:\.[\w-]+)+$/.test(token)) {
            continue; // URLs and emails have their own rules
        }
        if (/\d/.test(token) && /[a-z]/i.test(token) && shannonEntropy(token) > HIGH_ENTROPY_BITS) {
            out.push({
                rule: "high-entropy",
                reason: "the query contains a random-looking token (key, password, id)",
                position: match.index,
            });
            break;
        }
    }
    return out;
}

/**
 * Payment card numbers (Luhn), IBANs (mod 97) and other long digit runs.
 *
 * @param text The query.
 * @returns Violations.
 */
function checkNumbers(text: string): QueryViolation[] {
    const out: QueryViolation[] = [];
    for (const match of text.matchAll(/\b\d(?:[ -]?\d){12,18}\b/g)) {
        const digits = match[0].replace(/[ -]/g, "");
        if (isLuhnValid(digits)) {
            out.push({
                rule: "payment-card",
                reason: "the query contains a payment card number",
                position: match.index,
            });
            break;
        }
    }
    for (const match of text.matchAll(/\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]){11,30}/gi)) {
        // The run may swallow following words; try every shorter prefix too.
        const compact = match[0].replace(/ /g, "").toUpperCase();
        let isIban = false;
        for (let length = compact.length; length >= 15 && !isIban; length--) {
            isIban = isIbanValid(compact.slice(0, length));
        }
        if (isIban) {
            out.push({ rule: "iban", reason: "the query contains an IBAN", position: match.index });
            break;
        }
    }
    for (const match of text.matchAll(/(?<![+\d])[1-9]\d{9,}(?!\d)/g)) {
        out.push({
            rule: "long-number",
            reason: "the query contains a long number (account, customer or id number)",
            position: match.index,
        });
        break;
    }
    return out;
}

/**
 * At most {@link MAX_QUERY_EMAILS} emails and {@link MAX_QUERY_PHONES} phone numbers.
 *
 * @param text The query.
 * @returns Violations.
 */
function checkContacts(text: string): QueryViolation[] {
    const out: QueryViolation[] = [];
    const emails = text.match(EMAIL_PATTERN) ?? [];
    if (emails.length > MAX_QUERY_EMAILS) {
        out.push({
            rule: "too-many-emails",
            reason: `the query names ${emails.length} email addresses, at most ${MAX_QUERY_EMAILS} are allowed`,
        });
    }
    const phones = text.match(PHONE_PATTERN) ?? [];
    if (phones.length > MAX_QUERY_PHONES) {
        out.push({
            rule: "too-many-phones",
            reason: `the query names ${phones.length} phone numbers, at most ${MAX_QUERY_PHONES} are allowed`,
        });
    }
    return out;
}

/**
 * URLs: any number, but each http(s), at most {@link MAX_QUERY_URL_CHARS}
 * characters and without credentials; no `data:` URIs.
 *
 * @param text The query.
 * @returns Violations.
 */
function checkUrls(text: string): QueryViolation[] {
    const out: QueryViolation[] = [];
    const data = /\bdata:[\w/+.-]*[;,]/i.exec(text);
    if (data) {
        out.push({
            rule: "data-uri",
            reason: "the query contains a data: URI",
            position: data.index,
        });
    }
    for (const match of text.matchAll(URL_PATTERN)) {
        const url = match[0];
        if (!/^https?:\/\//i.test(url)) {
            out.push({
                rule: "url-scheme",
                reason: "the query contains a non-http(s) URL",
                position: match.index,
            });
        } else if (/^https?:\/\/[^/?#]*@/i.test(url)) {
            out.push({
                rule: "url-credentials",
                reason: "the query contains a URL with credentials (user:pass@)",
                position: match.index,
            });
        } else if (url.length > MAX_QUERY_URL_CHARS) {
            out.push({
                rule: "url-too-long",
                reason: `the query contains a URL of ${url.length} characters, at most ${MAX_QUERY_URL_CHARS} are allowed`,
                position: match.index,
            });
        }
    }
    return out;
}

/**
 * Shannon entropy of a string in bits per character.
 *
 * @param value The string.
 * @returns The entropy.
 */
export function shannonEntropy(value: string): number {
    const counts = new Map<string, number>();
    for (const char of value) {
        counts.set(char, (counts.get(char) ?? 0) + 1);
    }
    const length = [...value].length;
    let entropy = 0;
    for (const count of counts.values()) {
        const p = count / length;
        entropy -= p * Math.log2(p);
    }
    return entropy;
}

/**
 * Luhn checksum of a digit string.
 *
 * @param digits Digits only.
 * @returns Whether the checksum is valid.
 */
export function isLuhnValid(digits: string): boolean {
    let sum = 0;
    let isDouble = false;
    for (let i = digits.length - 1; i >= 0; i--) {
        let digit = Number(digits[i]);
        if (isDouble) {
            digit *= 2;
            if (digit > 9) {
                digit -= 9;
            }
        }
        sum += digit;
        isDouble = !isDouble;
    }
    return sum % 10 === 0;
}

/**
 * IBAN mod-97 check.
 *
 * @param iban Upper-case IBAN without spaces.
 * @returns Whether the checksum is valid.
 */
export function isIbanValid(iban: string): boolean {
    if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) {
        return false;
    }
    const rearranged = iban.slice(4) + iban.slice(0, 4);
    let remainder = 0;
    for (const char of rearranged) {
        const code = char >= "A" && char <= "Z" ? String(char.charCodeAt(0) - 55) : char;
        for (const digit of code) {
            remainder = (remainder * 10 + Number(digit)) % 97;
        }
    }
    return remainder === 1;
}

/**
 * Render violations as one message for the agent.
 *
 * @param violations Non-empty list.
 * @returns The message.
 */
export function describeViolations(violations: readonly QueryViolation[]): string {
    const reasons = [...new Set(violations.map((violation) => violation.reason))];
    return (
        `The query was not sent: ${reasons.join("; ")}. ` +
        "Rephrase it to contain only what the web search needs — names, companies, places and topics are fine; " +
        "leave out credentials, account and card numbers, ids, encoded data and lists of contacts."
    );
}
