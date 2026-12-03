// Verification of what a client would actually receive, not of what this run wrote: the manifest a release publishes and
// the archive that manifest names.
//
// It checks that the manifest names the expected version and archive URL, that the archive's SHA-256 is the local
// build's, that the archive verifies cryptographically against the channel's committed public key, that the signature
// binds the published version, and that the app inside the archive reports that version. Used before a channel goes live
// (from the uploaded files) and again after it does (from the public URLs), so a mismatch found at either point stops
// the release or withdraws it.
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { assertAppVersion } from "./check-app-version.mjs";
import { verifyArtifact } from "./verify-updater-artifact.mjs";

const PLATFORM = "darwin-aarch64";
const TIMEOUT_MS = 120_000;

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function fetchBytes(url) {
  const response = await fetch(url, {
    redirect: "follow",
    headers: { "cache-control": "no-cache", pragma: "no-cache" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Fetching ${url} answered ${response.status}.`);
  return Buffer.from(await response.arrayBuffer());
}

/**
 * The checks, in the order a client experiences them. `manifest` is either a local file's text or fetched bytes; the
 * archive is taken from `archive` when given, otherwise from the URL the manifest names.
 */
export async function verifyPublishedUpdate({ manifest, manifestUrl, archive, matches, pubkey, version, expectUrl }) {
  const manifestBytes = manifestUrl === undefined ? manifest : await fetchBytes(manifestUrl);
  let parsed;
  try {
    parsed = JSON.parse(manifestBytes.toString("utf8"));
  } catch {
    throw new Error("The published manifest is not JSON.");
  }
  if (parsed.version !== version) {
    throw new Error(`The published manifest says version ${parsed.version}, but this release is ${version}.`);
  }
  const platform = parsed.platforms?.[PLATFORM];
  if (platform === undefined || typeof platform.url !== "string" || typeof platform.signature !== "string") {
    throw new Error(`The published manifest carries no ${PLATFORM} entry with a URL and a signature.`);
  }
  if (platform.url !== expectUrl) {
    throw new Error(`The published manifest points at ${platform.url}, not at ${expectUrl}.`);
  }
  const archiveBytes = archive === undefined ? await fetchBytes(platform.url) : archive;
  const digest = sha256(archiveBytes);
  if (matches !== undefined) {
    const local = sha256(readFileSync(matches));
    if (digest !== local) {
      throw new Error(`The published archive is ${digest}, but this run built ${local}.`);
    }
  }
  // The signature in the manifest is the one a client verifies; the `.sig` artefact is a copy of it.
  verifyArtifact({ bytes: archiveBytes, signature: platform.signature, pubkey, expectedVersion: version });
  assertAppVersion(archiveBytes, version);
  return { version, digest };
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
    const flags = new Map();
    const argv = process.argv.slice(2);
    for (let at = 0; at < argv.length; at += 2) flags.set(argv[at].replace(/^--/, ""), argv[at + 1]);
    const need = (name) => {
      const value = flags.get(name);
      if (value === undefined) throw new Error(`--${name} is required.`);
      return value;
    };
    const pubkey = readFileSync(need("pubkey"), "utf8");
    const manifestPath = flags.get("manifest");
    const manifestUrl = flags.get("manifest-url");
    if (manifestPath === undefined && manifestUrl === undefined) {
      throw new Error("Pass --manifest or --manifest-url.");
    }
    const checked = await verifyPublishedUpdate({
      ...(manifestPath === undefined ? {} : { manifest: readFileSync(manifestPath) }),
      ...(manifestUrl === undefined ? {} : { manifestUrl }),
      ...(flags.get("archive") === undefined ? {} : { archive: readFileSync(flags.get("archive")) }),
      ...(flags.get("matches") === undefined ? {} : { matches: flags.get("matches") }),
      pubkey,
      version: need("version"),
      expectUrl: need("expect-url"),
    });
    process.stdout.write(`Published update verified: version ${checked.version}, archive ${checked.digest}.\n`);
  } catch (error) {
    process.stderr.write(`::error::${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
