import type { SecretApproval } from "@getfamiliar/shared";
import { generateMnemonic, mnemonicToEntropy, validateMnemonic } from "@scure/bip39";
import { wordlist as englishWordlist } from "@scure/bip39/wordlists/english.js";
import sodium from "libsodium-wrappers-sumo";

/**
 * Cryptographic building blocks of the secret store. Only compositions
 * of libsodium primitives — no own cryptography:
 *
 * - entries and wrapped data keys: XChaCha20-Poly1305 (IETF) with a
 *   random 24-byte nonce per write,
 * - passphrase → wrapping key: Argon2id (`crypto_pwhash`),
 * - recovery key: BIP39 mnemonic of 24 words (256 bits of entropy),
 *   turned into a wrapping key with keyed BLAKE2b (`crypto_generichash`).
 */

/** Byte length of the data key (DEK) and every wrapping key. */
export const DATA_KEY_BYTES = 32;

/** Byte length of an XChaCha20-Poly1305 nonce. */
export const NONCE_BYTES = 24;

/** Current encryption format of `secrets` rows (versions the format, not the plaintext). */
export const CURRENT_SECRET_FORMAT = 1;

/** Domain tag mixed into every entry AAD. */
const ENTRY_AAD_TAG = "familiar-secret-v1";

/** Domain tag mixed into every wrapped-DEK AAD. */
const WRAP_AAD_TAG = "familiar-dek-v1";

/** BLAKE2b key separating recovery-key derivation from any other use of the entropy. */
const RECOVERY_KDF_KEY = "familiar-recovery-v1";

/** Number of words of a recovery key. */
export const RECOVERY_KEY_WORDS = 24;

/** Argon2id parameters of a passphrase wrap, stored in `secret_keys.kdf_params`. */
export interface PassphraseKdfParams {
    readonly alg: "argon2id13";
    readonly opslimit: number;
    readonly memlimit: number;
    /** Base64 (standard, padded) of the 16-byte salt. */
    readonly salt: string;
}

/** Argon2id cost (`opslimit`, `memlimit`) without the salt. */
export interface PassphraseKdfCost {
    readonly opslimit: number;
    readonly memlimit: number;
}

/** A sealed entry: random nonce plus ciphertext (with the Poly1305 tag). */
export interface SealedEntry {
    readonly nonce: Uint8Array;
    readonly ciphertext: Uint8Array;
}

/** Columns of a `secrets` row bound into the AAD. */
export interface EntryBinding {
    readonly name: string;
    readonly format: number;
    readonly approval: SecretApproval;
}

/** Thrown when decryption fails: wrong key, or tampered ciphertext or AAD. */
export class SecretDecryptionError extends Error {
    /** @param what What failed to decrypt (for the message). */
    constructor(what: string) {
        super(`${what} could not be decrypted: wrong key, or the stored data was modified.`);
        this.name = "SecretDecryptionError";
    }
}

/**
 * Await libsodium's WASM initialization. Idempotent and cheap after the
 * first call; every exported function that touches sodium calls it.
 */
export async function readySodium(): Promise<typeof sodium> {
    await sodium.ready;
    return sodium;
}

/**
 * Argon2id cost of new passphrase wraps: libsodium's "moderate" preset
 * (3 passes, 256 MiB), slow enough to make guessing expensive and still
 * fine on a Raspberry Pi.
 */
export async function defaultPassphraseKdfCost(): Promise<PassphraseKdfCost> {
    const s = await readySodium();
    return {
        opslimit: s.crypto_pwhash_OPSLIMIT_MODERATE,
        memlimit: s.crypto_pwhash_MEMLIMIT_MODERATE,
    };
}

/** @returns A fresh random data key. */
export async function generateDataKey(): Promise<Uint8Array> {
    const s = await readySodium();
    return s.randombytes_buf(DATA_KEY_BYTES);
}

/** @returns `bytes.length` random bytes. */
export async function randomBytes(length: number): Promise<Uint8Array> {
    const s = await readySodium();
    return s.randombytes_buf(length);
}

/**
 * Canonical concatenation of length-prefixed UTF-8 parts. Unambiguous:
 * no choice of part contents can produce the same bytes for a different
 * sequence of parts.
 */
function canonicalAad(parts: readonly string[]): Uint8Array {
    const encoded = parts.map((part) => new TextEncoder().encode(part));
    const total = encoded.reduce((sum, bytes) => sum + 4 + bytes.length, 0);
    const out = new Uint8Array(total);
    const view = new DataView(out.buffer);
    let offset = 0;
    for (const bytes of encoded) {
        view.setUint32(offset, bytes.length);
        out.set(bytes, offset + 4);
        offset += 4 + bytes.length;
    }
    return out;
}

/** @returns The AAD of a `secrets` row: tag, name, format and approval. */
function entryAad(binding: EntryBinding): Uint8Array {
    return canonicalAad([ENTRY_AAD_TAG, binding.name, String(binding.format), binding.approval]);
}

/**
 * Encrypt a secret value under the data key.
 *
 * @param dataKey The 32-byte DEK.
 * @param binding Name, format and approval — bound as AAD.
 * @param plaintext The opaque value.
 * @returns Fresh nonce and ciphertext.
 */
export async function sealEntry(
    dataKey: Uint8Array,
    binding: EntryBinding,
    plaintext: string,
): Promise<SealedEntry> {
    const s = await readySodium();
    const nonce = s.randombytes_buf(NONCE_BYTES);
    const ciphertext = s.crypto_aead_xchacha20poly1305_ietf_encrypt(
        new TextEncoder().encode(plaintext),
        entryAad(binding),
        null,
        nonce,
        dataKey,
    );
    return { nonce, ciphertext };
}

/**
 * Decrypt a `secrets` row.
 *
 * @param dataKey The 32-byte DEK.
 * @param binding The row's name, format and approval as stored.
 * @param sealed Nonce and ciphertext as stored.
 * @returns The plaintext.
 * @throws SecretDecryptionError on a wrong key or any modification of ciphertext, nonce or bound columns.
 */
export async function openEntry(
    dataKey: Uint8Array,
    binding: EntryBinding,
    sealed: SealedEntry,
): Promise<string> {
    if (binding.format !== CURRENT_SECRET_FORMAT) {
        throw new Error(
            `Secret "${binding.name}" uses unknown encryption format ${binding.format}.`,
        );
    }
    const s = await readySodium();
    try {
        const plaintext = s.crypto_aead_xchacha20poly1305_ietf_decrypt(
            null,
            sealed.ciphertext,
            entryAad(binding),
            sealed.nonce,
            dataKey,
        );
        return new TextDecoder().decode(plaintext);
    } catch {
        throw new SecretDecryptionError(`Secret "${binding.name}"`);
    }
}

/**
 * Wrap the data key under a wrapping key. The result is `nonce ‖ ciphertext`
 * so it fits the single `wrapped_dek` column.
 *
 * @param wrappingKey 32-byte key derived from a passphrase, recovery key or host secret.
 * @param dataKey The DEK.
 * @param wrapKind `secret_keys.wrap` (`host` / `passphrase` / `recovery`), bound as AAD.
 * @param keyId `secret_keys.id`, bound as AAD so rows can't be swapped.
 */
export async function wrapDataKey(
    wrappingKey: Uint8Array,
    dataKey: Uint8Array,
    wrapKind: string,
    keyId: string,
): Promise<Uint8Array> {
    const s = await readySodium();
    const nonce = s.randombytes_buf(NONCE_BYTES);
    const ciphertext = s.crypto_aead_xchacha20poly1305_ietf_encrypt(
        dataKey,
        canonicalAad([WRAP_AAD_TAG, wrapKind, keyId]),
        null,
        nonce,
        wrappingKey,
    );
    const out = new Uint8Array(NONCE_BYTES + ciphertext.length);
    out.set(nonce, 0);
    out.set(ciphertext, NONCE_BYTES);
    return out;
}

/**
 * Unwrap a data key wrapped by {@link wrapDataKey}.
 *
 * @throws SecretDecryptionError on a wrong wrapping key or modified data.
 */
export async function unwrapDataKey(
    wrappingKey: Uint8Array,
    wrapped: Uint8Array,
    wrapKind: string,
    keyId: string,
): Promise<Uint8Array> {
    const s = await readySodium();
    if (wrapped.length <= NONCE_BYTES) {
        throw new SecretDecryptionError("The wrapped data key");
    }
    try {
        const dataKey = s.crypto_aead_xchacha20poly1305_ietf_decrypt(
            null,
            wrapped.subarray(NONCE_BYTES),
            canonicalAad([WRAP_AAD_TAG, wrapKind, keyId]),
            wrapped.subarray(0, NONCE_BYTES),
            wrappingKey,
        );
        if (dataKey.length !== DATA_KEY_BYTES) {
            throw new Error("unexpected data key length");
        }
        return dataKey;
    } catch {
        throw new SecretDecryptionError("The wrapped data key");
    }
}

/**
 * Fresh Argon2id parameters for a new passphrase wrap.
 *
 * @param cost Override for tests; defaults to {@link defaultPassphraseKdfCost}.
 */
export async function newPassphraseKdfParams(
    cost?: PassphraseKdfCost,
): Promise<PassphraseKdfParams> {
    const s = await readySodium();
    const effective = cost ?? (await defaultPassphraseKdfCost());
    return {
        alg: "argon2id13",
        opslimit: effective.opslimit,
        memlimit: effective.memlimit,
        salt: s.to_base64(s.randombytes_buf(s.crypto_pwhash_SALTBYTES), s.base64_variants.ORIGINAL),
    };
}

/**
 * Derive the wrapping key of a passphrase wrap.
 *
 * @throws Error when `params` aren't valid Argon2id parameters.
 */
export async function derivePassphraseKey(
    passphrase: string,
    params: PassphraseKdfParams,
): Promise<Uint8Array> {
    const s = await readySodium();
    if (params.alg !== "argon2id13") {
        throw new Error(`Unsupported passphrase KDF "${String(params.alg)}".`);
    }
    return s.crypto_pwhash(
        DATA_KEY_BYTES,
        passphrase,
        s.from_base64(params.salt, s.base64_variants.ORIGINAL),
        params.opslimit,
        params.memlimit,
        s.crypto_pwhash_ALG_ARGON2ID13,
    );
}

/**
 * Validate stored `kdf_params` of a passphrase wrap.
 *
 * @throws Error when the shape is wrong.
 */
export function parsePassphraseKdfParams(raw: unknown): PassphraseKdfParams {
    if (typeof raw !== "object" || raw === null) {
        throw new Error("passphrase wrap has no kdf_params");
    }
    const record = raw as Record<string, unknown>;
    if (
        record.alg !== "argon2id13" ||
        typeof record.opslimit !== "number" ||
        typeof record.memlimit !== "number" ||
        typeof record.salt !== "string"
    ) {
        throw new Error("passphrase wrap has malformed kdf_params");
    }
    return {
        alg: "argon2id13",
        opslimit: record.opslimit,
        memlimit: record.memlimit,
        salt: record.salt,
    };
}

/** @returns A new 24-word recovery key (BIP39, English word list). */
export function generateRecoveryKey(): string {
    return generateMnemonic(englishWordlist, 256);
}

/**
 * Normalize user input of a recovery key: lowercase, single spaces.
 *
 * @returns The normalized mnemonic.
 */
export function normalizeRecoveryKey(input: string): string {
    return input.trim().toLowerCase().split(/\s+/).join(" ");
}

/** @returns Whether `input` is a valid 24-word recovery key (after normalization). */
export function isRecoveryKey(input: string): boolean {
    const normalized = normalizeRecoveryKey(input);
    return (
        normalized.split(" ").length === RECOVERY_KEY_WORDS &&
        validateMnemonic(normalized, englishWordlist)
    );
}

/**
 * Derive the wrapping key of a recovery wrap.
 *
 * @throws Error when `mnemonic` is not a valid 24-word recovery key.
 */
export async function deriveRecoveryKey(mnemonic: string): Promise<Uint8Array> {
    if (!isRecoveryKey(mnemonic)) {
        throw new Error(`Not a valid ${RECOVERY_KEY_WORDS}-word recovery key.`);
    }
    const s = await readySodium();
    const entropy = mnemonicToEntropy(normalizeRecoveryKey(mnemonic), englishWordlist);
    return s.crypto_generichash(
        DATA_KEY_BYTES,
        entropy,
        new TextEncoder().encode(RECOVERY_KDF_KEY),
    );
}

/** Overwrite a key buffer we own with zeros. */
export async function wipe(bytes: Uint8Array): Promise<void> {
    const s = await readySodium();
    s.memzero(bytes);
}

/** @returns Constant-time equality of two byte arrays. */
export async function isEqualBytes(left: Uint8Array, right: Uint8Array): Promise<boolean> {
    const s = await readySodium();
    return left.length === right.length && s.memcmp(left, right);
}

/** Standard padded base64 encoding. */
export async function toBase64(bytes: Uint8Array): Promise<string> {
    const s = await readySodium();
    return s.to_base64(bytes, s.base64_variants.ORIGINAL);
}

/** Decode standard padded base64. */
export async function fromBase64(text: string): Promise<Uint8Array> {
    const s = await readySodium();
    return s.from_base64(text.trim(), s.base64_variants.ORIGINAL);
}
