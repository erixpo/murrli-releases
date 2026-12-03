// Cryptographic verification of an updater artifact against the public key the app ships with.
//
// The release used to compare minisign key ids, which is transported metadata: any signature can carry the id of the key
// it claims to be from. This verifies the real thing — the Ed25519 signature over the archive (BLAKE2b-512 of it, in the
// prehashed mode minisign uses by default), the global signature over the trusted comment, and the `version:` field of
// that comment, which is what `requireSignedVersion` compares on the client.
//
// Byte layout (minisign, and what `tauri signer sign` writes):
//   .sig file      base64 of the four-line box below
//   box line 1     "untrusted comment: signature from tauri secret key"
//   box line 2     base64( alg(2) || key id(8) || signature(64) )
//   box line 3     "trusted comment: <tab-separated fields>"
//   box line 4     base64( signature of (line-2 bytes || line-3 text after the prefix) )
//   public key     base64 of two lines: a comment, then base64( alg(2) || key id(8) || key(32) )
import { createHash, createPublicKey, verify as verifySignature } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** DER prefix of an Ed25519 SubjectPublicKeyInfo; Node needs it to turn 32 raw bytes into a key object. */
const ED25519_SPKI = Buffer.from("302a300506032b6570032100", "hex");
const PREFIX = "trusted comment: ";

const decode = (text, what) => {
  const bytes = Buffer.from(String(text).replace(/\s+/g, ""), "base64");
  if (bytes.length === 0) throw new Error(`${what} is not base64, or is empty.`);
  return bytes;
};

const keyObject = (raw) => createPublicKey({ key: Buffer.concat([ED25519_SPKI, raw]), format: "der", type: "spki" });

/**
 * The minisign text itself: the files the signer and the config carry are base64 of it, but a decoded copy is accepted
 * too, so a debugging run can pass either.
 */
function minisignText(text, what) {
  let value = String(text).trim();
  // One decode for the files as written, two when a value was already a base64 line (the config's `pubkey` is written as
  // the file's content, and a copy of it may be base64 again).
  for (let attempt = 0; attempt < 3 && !value.includes("untrusted comment:"); attempt += 1) {
    value = decode(value, what).toString("utf8").trim();
  }
  return value;
}

/** The signature box, from the `.sig` file the signer wrote. */
export function readSignatureBox(text) {
  const box = minisignText(text, "The signature")
    .split("\n")
    .map((line) => line.trimEnd());
  if (box.length < 4) throw new Error("The signature is not a four-line minisign box.");
  const packed = decode(box[1], "The signature line");
  if (packed.length !== 74) throw new Error(`The signature line is ${packed.length} bytes, not 74.`);
  const commentLine = box[2];
  if (!commentLine.startsWith(PREFIX)) throw new Error(`The third line of the signature is not a trusted comment.`);
  const trustedComment = commentLine.slice(PREFIX.length);
  const global = decode(box[3], "The global signature");
  if (global.length !== 64) throw new Error(`The global signature is ${global.length} bytes, not 64.`);
  return {
    algorithm: packed.subarray(0, 2).toString("ascii"),
    keyId: packed.subarray(2, 10),
    signature: packed.subarray(10, 74),
    trustedComment,
    global,
  };
}

/** The public key the app verifies against: `plugins.updater.pubkey`, base64 of the two-line minisign key. */
export function readPublicKey(text) {
  const lines = minisignText(text, "The updater public key")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("untrusted comment:"));
  if (lines.length === 0) throw new Error("The updater public key carries no key line.");
  const packed = decode(lines[lines.length - 1], "The public key line");
  if (packed.length !== 42) throw new Error(`The public key line is ${packed.length} bytes, not 42.`);
  return { algorithm: packed.subarray(0, 2).toString("ascii"), keyId: packed.subarray(2, 10), key: packed.subarray(10, 42) };
}

/** One tab-separated field of the trusted comment: `timestamp:…\tfile:…\tversion:…`. */
export function trustedField(trustedComment, name) {
  for (const field of trustedComment.split("\t")) {
    if (field.startsWith(`${name}:`)) return field.slice(name.length + 1);
  }
  return null;
}

/**
 * Verifies `bytes` against `signature` (the `.sig` file's text) with `pubkey` (the config's pubkey), and returns the
 * version the signature binds. Throws with the reason when anything does not hold: a signature from another key, a
 * corrupted archive, a tampered comment, or a version that is not the one being published.
 */
export function verifyArtifact({ bytes, signature, pubkey, expectedVersion }) {
  const box = readSignatureBox(signature);
  const key = readPublicKey(pubkey);
  if (box.algorithm !== "ED" && box.algorithm !== "Ed") {
    throw new Error(`The signature uses algorithm ${JSON.stringify(box.algorithm)}, which is not Ed25519 minisign.`);
  }
  if (!box.keyId.equals(key.keyId)) {
    throw new Error(`The signature was made by key ${box.keyId.toString("hex")}, but the app verifies with ${key.keyId.toString("hex")}.`);
  }
  // `ED` is minisign's prehashed mode, which `tauri signer sign` uses; `Ed` signs the bytes directly.
  const message = box.algorithm === "ED" ? createHash("blake2b512").update(bytes).digest() : bytes;
  if (!verifySignature(null, message, keyObject(key.key), box.signature)) {
    throw new Error("The signature does not verify against the committed public key, so this artifact is not ours.");
  }
  // Without this, the trusted comment — and with it the version `requireSignedVersion` reads — would be unauthenticated.
  const commented = Buffer.concat([box.signature, Buffer.from(box.trustedComment, "utf8")]);
  if (!verifySignature(null, commented, keyObject(key.key), box.global)) {
    throw new Error("The global signature over the trusted comment does not verify, so the version it names is not signed.");
  }
  const version = trustedField(box.trustedComment, "version");
  if (version === null) throw new Error("The signature's trusted comment carries no version, so requireSignedVersion would reject it.");
  if (expectedVersion !== undefined && version !== expectedVersion) {
    throw new Error(`The signature binds version ${version}, not ${expectedVersion}.`);
  }
  return { version, keyId: key.keyId.toString("hex"), algorithm: box.algorithm };
}

/** The same, for a file on disk. */
export function verifyArtifactFile({ archive, signature, pubkey, expectedVersion }) {
  return verifyArtifact({
    bytes: readFileSync(archive),
    signature: readFileSync(signature, "utf8"),
    pubkey,
    ...(expectedVersion === undefined ? {} : { expectedVersion }),
  });
}

function isMain(moduleUrl, argvPath) {
  if (argvPath === undefined) return false;
  try {
    return realpathSync(argvPath) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

if (isMain(import.meta.url, process.argv[1])) {
  try {
    const [archive, signature, pubkeyFile, version] = process.argv.slice(2);
    if (!archive || !signature || !pubkeyFile) {
      throw new Error("Usage: verify-updater-artifact.mjs <archive> <signature.sig> <public-key-file> [expected-version]");
    }
    const checked = verifyArtifactFile({
      archive,
      signature,
      pubkey: readFileSync(pubkeyFile, "utf8"),
      ...(version === undefined ? {} : { expectedVersion: version }),
    });
    process.stdout.write(`Signature verified: version ${checked.version}, key ${checked.keyId}.\n`);
  } catch (error) {
    process.stderr.write(`::error::${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
