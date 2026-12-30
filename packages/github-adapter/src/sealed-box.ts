import nacl from "tweetnacl";
import { blake2b } from "blakejs";
import { LaunchFlowError } from "@launchflow/core";

/**
 * Encrypts a plaintext secret payload for a recipient Curve25519 public key using
 * Libsodium-compatible sealed-box encryption (crypto_box_seal).
 *
 * Algorithm:
 * 1. Generates ephemeral Curve25519 keypair.
 * 2. Derives 24-byte nonce using BLAKE2b(ephemeralPublicKey || recipientPublicKey).
 * 3. Encrypts payload via NaCl crypto_box(plaintext, nonce, recipientPublicKey, ephemeralSecretKey).
 * 4. Prepends ephemeralPublicKey to ciphertext.
 * 5. Returns Base64-encoded sealed box.
 */
export function sealSecretPayload(
  secretBuffer: Uint8Array,
  recipientPublicKeyBase64: string
): string {
  const recipientPublicKey = Buffer.from(recipientPublicKeyBase64, "base64");
  if (recipientPublicKey.length !== 32) {
    throw new LaunchFlowError(
      `Invalid GitHub Actions public key length: expected 32 bytes, received ${recipientPublicKey.length} bytes.`,
      "INVALID_PUBLIC_KEY",
      "Ensure the public key retrieved from the GitHub Actions API is valid."
    );
  }

  const ephemeralKeyPair = nacl.box.keyPair();

  try {
    // Nonce: 24-byte BLAKE2b of (ephemeral_pk || recipient_pk)
    const nonceInput = new Uint8Array(ephemeralKeyPair.publicKey.length + recipientPublicKey.length);
    nonceInput.set(ephemeralKeyPair.publicKey, 0);
    nonceInput.set(recipientPublicKey, ephemeralKeyPair.publicKey.length);
    const nonce = blake2b(nonceInput, undefined, 24);

    // Encrypt
    const box = nacl.box(secretBuffer, nonce, recipientPublicKey, ephemeralKeyPair.secretKey);
    if (!box) {
      throw new LaunchFlowError(
        "Sealed box encryption failed.",
        "ENCRYPTION_FAILED"
      );
    }

    // Sealed box: ephemeral_pk || box
    const sealed = new Uint8Array(ephemeralKeyPair.publicKey.length + box.length);
    sealed.set(ephemeralKeyPair.publicKey, 0);
    sealed.set(box, ephemeralKeyPair.publicKey.length);

    return Buffer.from(sealed).toString("base64");
  } finally {
    // Zeroize ephemeral secret key
    ephemeralKeyPair.secretKey.fill(0);
  }
}

/**
 * For verification tests: Decrypts a Libsodium sealed box using recipient key pair.
 * Returns Uint8Array if successful, or null if decryption fails (e.g. tampering or invalid key).
 */
export function openSealedBoxForTesting(
  sealedBoxBase64: string,
  recipientPublicKey: Uint8Array,
  recipientSecretKey: Uint8Array
): Uint8Array | null {
  const sealed = Buffer.from(sealedBoxBase64, "base64");
  if (sealed.length < 32 + 16) {
    return null;
  }
  const ephemeralPk = sealed.subarray(0, 32);
  const box = sealed.subarray(32);

  const nonceInput = new Uint8Array(32 + recipientPublicKey.length);
  nonceInput.set(ephemeralPk, 0);
  nonceInput.set(recipientPublicKey, 32);
  const nonce = blake2b(nonceInput, undefined, 24);

  return nacl.box.open(box, nonce, ephemeralPk, recipientSecretKey);
}

/**
 * Generates a Curve25519 key pair for testing sealed box operations.
 */
export function generateKeyPairForTesting(): { publicKey: Uint8Array; secretKey: Uint8Array } {
  return nacl.box.keyPair();
}

