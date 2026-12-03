// The version a signed update really carries: `CFBundleShortVersionString` inside the unpacked updater archive.
//
// The release writes the version into config files, signs with `--app-version` and publishes that version in the
// manifest, but nothing so far proved the app inside the archive *is* that version. `tauri signer sign --app-version`
// signs whatever bytes it is given — it does not check the payload — so a build/config mistake could ship a validly
// signed "new" update containing an older app. This reads the archive the client would download and refuses the release
// before anything is signed or uploaded when the two disagree.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { realpathSync } from "node:fs";

const PLIST = "Murrli.app/Contents/Info.plist";
const BLOCK = 512;
const octal = (slice) => Number.parseInt(slice.toString("ascii").replace(/\0.*$/, "").trim() || "0", 8);

/** Entries of a gzipped tar as `{ name, size, offset }`, enough to find one file without unpacking anything to disk. */
export function readTarGz(buffer) {
  const tar = gunzipSync(buffer);
  const entries = new Map();
  let at = 0;
  while (at + BLOCK <= tar.length) {
    const header = tar.subarray(at, at + BLOCK);
    if (header.every((byte) => byte === 0)) break;
    const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const prefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
    const size = octal(header.subarray(124, 136));
    const type = String.fromCharCode(header[156] ?? 48);
    const full = prefix === "" ? name : `${prefix}/${name}`;
    const offset = at + BLOCK;
    // `x`/`g` are pax metadata blocks, `L` a GNU long name: none of them is the file this needs.
    if (type === "0" || type === "\0") entries.set(full, { size, offset });
    at = offset + Math.ceil(size / BLOCK) * BLOCK;
  }
  return { entries, tar };
}

/** The plist as text, converted through `plutil` when the build wrote a binary one (macOS only, and only then). */
export function plistText(bytes) {
  if (bytes.subarray(0, 8).toString("latin1") !== "bplist00") return bytes.toString("utf8");
  const dir = mkdtempSync(join(tmpdir(), "murrli-plist-"));
  const path = join(dir, "Info.plist");
  writeFileSync(path, bytes);
  return execFileSync("plutil", ["-convert", "xml1", "-o", "-", path], { encoding: "utf8" });
}

/** `CFBundleShortVersionString` out of an Info.plist in XML form. */
export function shortVersion(plist) {
  const match = /<key>\s*CFBundleShortVersionString\s*<\/key>\s*<string>([^<]*)<\/string>/.exec(plist);
  if (match === null) throw new Error(`${PLIST} carries no CFBundleShortVersionString.`);
  return match[1].trim();
}

/** The version the archive's app reports. */
export function appVersionFromArchive(buffer) {
  const { entries, tar } = readTarGz(buffer);
  const entry = entries.get(PLIST);
  if (entry === undefined) throw new Error(`The archive has no ${PLIST}, so it does not hold a macOS app.`);
  return shortVersion(plistText(tar.subarray(entry.offset, entry.offset + entry.size)));
}

/** Refuses an archive whose app is not the version being released, before anything is signed or published. */
export function assertAppVersion(buffer, expected) {
  const actual = appVersionFromArchive(buffer);
  if (actual !== expected) {
    throw new Error(`The app inside the archive reports ${actual}, but this release publishes ${expected}.`);
  }
  return actual;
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
    const [archive, expected] = process.argv.slice(2);
    if (!archive || !expected) throw new Error("Usage: check-app-version.mjs <Murrli.app.tar.gz> <expected-version>");
    const version = assertAppVersion(readFileSync(archive), expected);
    process.stdout.write(`The archive's app reports version ${version}.\n`);
  } catch (error) {
    process.stderr.write(`::error::${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
