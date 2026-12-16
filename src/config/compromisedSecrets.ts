import { createHash } from "crypto";

/**
 * SHA-256 fingerprints of JWT secrets that must never be used in production: values that were
 * committed to Git history or documentation, and the synthetic test secret. Only digests are stored
 * and compared; the values themselves are never printed or logged. A fingerprint cannot be
 * reversed, but it only protects against *known* values: it says nothing about the strength of
 * any other secret.
 *
 * To add a leaked secret, append `printf %s "$VALUE" | shasum -a 256` output.
 */
export const COMPROMISED_JWT_SECRET_SHA256: readonly string[] = [
  "18d38fefacbc8e71009b735bf92dcb6776fc4d63ac0308c8a7d50cc6ba0478e9", // .env.test (synthetic)
  "cff125a0d1835c148e8b45fabce78e059456e1a4b40cb5b63c5323144d0fcb96", // earlier docker-compose.yml
  "5906f93b26ee80461424a3efe65f89731e50c3228035db85a81439f9ba00a572", // earlier docker-compose.yml, README
  "ff71bbf69ef139e50480b382c9365917d93f8e40c57f7323c90aaa063b93152f", // earlier .env.example
];

export function isCompromisedJwtSecret(secret: string): boolean {
  const fingerprint = createHash("sha256").update(secret).digest("hex");
  return COMPROMISED_JWT_SECRET_SHA256.includes(fingerprint);
}
