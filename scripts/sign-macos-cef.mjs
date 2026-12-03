import { execFileSync } from "node:child_process";
import { cp, mkdtemp, open, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HELPER_SUFFIXES, requireSandboxLibrary } from "./cef-pane-macos.mjs";
import { isMain } from "./main-module.mjs";

const tauri = fileURLToPath(new URL("../apps/desktop/src-tauri/", import.meta.url));
const jit = join(tauri, "Entitlements.cef-jit.plist");
const utility = join(tauri, "Entitlements.cef-utility.plist");

export function helperEntitlements(name) {
  return / \((GPU|Renderer)\)\.app$/.test(name) ? jit : utility;
}

export async function validateSandboxInventory(framework, files) {
  const sandbox = await realpath(await requireSandboxLibrary(framework));
  if (!files.includes(sandbox)) throw new Error("CEF sandbox library must be bundled Mach-O code, not an external symlink");
}

export async function signingInventory(app) {
  const files = [];
  const bundles = [];
  const walk = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await walk(path);
        if (entry.name.endsWith(".app") || entry.name.endsWith(".framework")) bundles.push(path);
      } else if (entry.isFile()) {
        const file = await open(path, "r");
        try {
          const magic = Buffer.alloc(4);
          const { bytesRead } = await file.read(magic, 0, 4, 0);
          if (bytesRead === 4 && [0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xbebafeca].includes(magic.readUInt32BE()))
            files.push(path);
        } finally {
          await file.close();
        }
      }
    }
  };
  await walk(app);
  return { files, bundles };
}

export async function signMacosCef(appPath, identity = process.env.APPLE_SIGNING_IDENTITY) {
  if (!identity) throw new Error("Usage: node scripts/sign-macos-cef.mjs <app> <identity>; use '-' for ad-hoc");
  if (process.platform !== "darwin") throw new Error("codesign requires macOS");
  const app = await realpath(appPath);
  if (!app.endsWith(".app")) throw new Error("Expected an .app bundle");
  const frameworks = join(app, "Contents/Frameworks");
  const helpers = HELPER_SUFFIXES.map((suffix) => join(frameworks, `Murrli Helper${suffix}.app`));
  const framework = join(frameworks, "Chromium Embedded Framework.framework");
  const executable = execFileSync("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleExecutable", join(app, "Contents/Info.plist")], {
    encoding: "utf8",
  }).trim();
  const main = join(app, "Contents/MacOS", executable);
  const helperExecutables = await Promise.all(helpers.map((helper) => realpath(join(helper, "Contents/MacOS", basename(helper, ".app")))));
  await realpath(join(framework, "Chromium Embedded Framework"));
  const { files, bundles } = await signingInventory(app);
  await validateSandboxInventory(framework, files);
  const localEntitlements = new Map();
  const temporary = identity === "-" ? await mkdtemp(join(tmpdir(), "murrli-cef-sign-")) : undefined;
  if (temporary) {
    for (const source of [jit, utility, join(tauri, "Entitlements.plist")]) {
      const destination = join(temporary, basename(source));
      await cp(source, destination);
      // Ad-hoc signatures have no Team ID, so even our re-signed CEF cannot pass same-team validation.
      execFileSync("/usr/libexec/PlistBuddy", ["-c", "Add :com.apple.security.cs.disable-library-validation bool true", destination]);
      localEntitlements.set(source, destination);
    }
  }
  const sign = (path, entitlements) => {
    const args = ["--force", "--sign", identity, "--options", "runtime", identity === "-" ? "--timestamp=none" : "--timestamp"];
    if (process.env.APPLE_SIGNING_KEYCHAIN) args.push("--keychain", process.env.APPLE_SIGNING_KEYCHAIN);
    if (entitlements) args.push("--entitlements", localEntitlements.get(entitlements) || entitlements);
    execFileSync("codesign", [...args, path], { stdio: "inherit" });
  };
  try {
    for (const file of files) {
      if (file === main || helperExecutables.includes(file)) continue;
      sign(file, basename(file) === "node" ? jit : undefined);
    }
    bundles.sort((a, b) => b.split("/").length - a.split("/").length || Number(a.endsWith(".app")) - Number(b.endsWith(".app")));
    for (const bundle of bundles) {
      sign(bundle, helpers.includes(bundle) ? helperEntitlements(basename(bundle)) : undefined);
    }
    sign(app, join(tauri, "Entitlements.plist"));
    execFileSync("codesign", ["--verify", "--deep", "--strict", "--verbose=2", app], { stdio: "inherit" });
  } finally {
    if (temporary) await rm(temporary, { recursive: true, force: true });
  }
}

if (isMain(import.meta.url, process.argv[1])) {
  await signMacosCef(process.argv[2], process.argv[3]);
}
