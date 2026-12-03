import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, cp, mkdir, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isMain } from "./main-module.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
export const HELPER_SUFFIXES = ["", " (GPU)", " (Renderer)", " (Plugin)", " (Alerts)"];

const xml = (value) => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

export function helperPlist(name, id, version) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleName</key><string>${xml(name)}</string>
<key>CFBundleExecutable</key><string>${xml(name)}</string>
<key>CFBundleIdentifier</key><string>${xml(id)}</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
<key>CFBundleVersion</key><string>${xml(version)}</string>
<key>CFBundleShortVersionString</key><string>${xml(version)}</string>
<key>LSMinimumSystemVersion</key><string>13.0</string>
<key>LSUIElement</key><true/>
<key>NSSupportsAutomaticGraphicsSwitching</key><true/>
</dict></plist>\n`;
}

export async function stageFramework(source, destination) {
  await rm(destination, { recursive: true, force: true });
  if (
    await access(join(source, "Versions")).then(
      () => true,
      () => false,
    )
  ) {
    await cp(source, destination, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
    return;
  }
  // Xcode 26 requires a versioned framework; keep resources and dylibs in that same version.
  const version = join(destination, "Versions", "A");
  await mkdir(version, { recursive: true });
  for (const entry of await readdir(source)) {
    await cp(join(source, entry), join(version, entry), { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
    await symlink(join("Versions", "Current", entry), join(destination, entry));
  }
  await symlink("A", join(destination, "Versions", "Current"));
}

/**
 * Copies the CEF framework and helpers from the staged development layout into a dev app bundle.
 * The dev layout symlinks the framework into the build output, but the Chromium sandbox only reads
 * paths under the app's own bundle, so the bundle needs real files inside its own tree. Returns
 * false when no staged layout exists yet (the pane then reports the missing framework honestly).
 */
export async function stageCefIntoDevBundle(stagedFrameworks, targetFrameworks) {
  const frameworkName = "Chromium Embedded Framework.framework";
  const stagedFramework = join(stagedFrameworks, frameworkName);
  if (
    !(await access(stagedFramework).then(
      () => true,
      () => false,
    ))
  )
    return false;
  await mkdir(targetFrameworks, { recursive: true });
  await stageFramework(await realpath(stagedFramework), join(targetFrameworks, frameworkName));
  for (const suffix of HELPER_SUFFIXES) {
    const name = `Murrli Helper${suffix}.app`;
    const source = join(stagedFrameworks, name);
    if (
      await access(source).then(
        () => true,
        () => false,
      )
    ) {
      await rm(join(targetFrameworks, name), { recursive: true, force: true });
      await cp(source, join(targetFrameworks, name), {
        recursive: true,
        verbatimSymlinks: true,
        mode: constants.COPYFILE_FICLONE,
      });
    }
  }
  return true;
}

export async function requireSandboxLibrary(framework) {
  const library = join(framework, "Libraries/libcef_sandbox.dylib");
  try {
    await access(library);
  } catch (cause) {
    throw new Error(`CEF sandbox library is required: ${library}`, { cause });
  }
  return library;
}

/**
 * Resolves the macOS Chromium Embedded Framework bundle to stage.
 * When `override` (e.g. `MURRLI_CEF_FRAMEWORK`) is set, it accepts either the
 * `.framework` bundle itself or a parent directory containing it, and fails loud
 * if missing so a broken override never silently falls back to stock CEF.
 */
export async function resolveFrameworkSource(distribution, override = process.env.MURRLI_CEF_FRAMEWORK) {
  const frameworkName = "Chromium Embedded Framework.framework";
  const trimmed = typeof override === "string" ? override.trim() : "";
  if (!trimmed) return join(distribution, frameworkName);
  const candidate = trimmed.endsWith(frameworkName) ? trimmed : join(trimmed, frameworkName);
  try {
    await access(join(candidate, "Chromium Embedded Framework"));
  } catch (cause) {
    throw new Error(`MURRLI_CEF_FRAMEWORK does not contain a valid ${frameworkName}: ${trimmed}`, { cause });
  }
  await requireSandboxLibrary(candidate);
  return await realpath(candidate);
}

export async function prepareCefPaneMacos({ release = false } = {}) {
  if (process.platform !== "darwin") throw new Error("CEF macOS bundles require macOS");
  const tauri = join(root, "apps/desktop/src-tauri");
  const manifest = join(tauri, "Cargo.toml");
  const helperConfig = JSON.parse(process.env.TAURI_CONFIG || "{}");
  if (helperConfig.bundle?.macOS) {
    helperConfig.bundle.macOS.frameworks = [];
    helperConfig.bundle.macOS.files = {};
  }
  const messages = await new Promise((accept, reject) => {
    const child = spawn(
      "cargo",
      [
        "build",
        "--manifest-path",
        manifest,
        ...(release ? ["--release"] : []),
        "--features",
        "cef-pane",
        "--bin",
        "murrli-cef-helper",
        "--message-format=json",
      ],
      { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, TAURI_CONFIG: JSON.stringify(helperConfig) } },
    );
    let output = "";
    child.stdout.on("data", (data) => {
      output += data;
    });
    child.on("error", reject);
    child.on("exit", (code) =>
      code === 0
        ? accept(
            output
              .trim()
              .split("\n")
              .map((line) => JSON.parse(line)),
          )
        : reject(new Error(`CEF helper build exited ${code}\n${output}`)),
    );
  });
  const artifact = messages.find(
    (entry) => entry.reason === "compiler-artifact" && entry.target.name === "murrli-cef-helper" && entry.executable,
  );
  const cef = messages.find((entry) => entry.reason === "build-script-executed" && entry.package_id.includes("cef-dll-sys"));
  if (!artifact || !cef) throw new Error("Missing CEF build artifacts");
  let distribution;
  for (const path of cef.linked_paths) {
    const candidate = path.replace(/^native=/, "");
    if (
      await access(join(candidate, "Chromium Embedded Framework.framework")).then(
        () => true,
        () => false,
      )
    ) {
      distribution = candidate;
      break;
    }
  }
  if (!distribution) throw new Error("CEF build did not export a framework directory");
  const config = JSON.parse(await readFile(join(tauri, "tauri.conf.json"), "utf8"));
  const bundle = release ? join(tauri, "target/cef-pane-release/Murrli.app") : join(dirname(artifact.executable), "cef-pane", "Murrli.app");
  const contents = join(bundle, "Contents");
  const frameworks = join(contents, "Frameworks");
  await mkdir(frameworks, { recursive: true });
  await mkdir(join(contents, "MacOS"), { recursive: true });
  const frameworkSource = await resolveFrameworkSource(distribution);
  const framework = join(frameworks, "Chromium Embedded Framework.framework");
  if (release) await stageFramework(frameworkSource, framework);
  else {
    await rm(framework, { recursive: true, force: true });
    await symlink(frameworkSource, framework);
  }
  await requireSandboxLibrary(framework);
  await writeFile(
    join(contents, "Info.plist"),
    helperPlist("Murrli", `${config.identifier}.cef.dev`, config.version).replace(
      "<key>CFBundleExecutable</key><string>Murrli</string>",
      "<key>CFBundleExecutable</key><string>murrli</string>",
    ),
  );
  const main = join(contents, "MacOS", "murrli");
  await rm(main, { force: true });
  if (!release) await symlink(join(dirname(artifact.executable), "murrli"), main);
  for (const suffix of HELPER_SUFFIXES) {
    const name = `Murrli Helper${suffix}`;
    const helper = join(frameworks, `${name}.app`, "Contents");
    await mkdir(join(helper, "MacOS"), { recursive: true });
    await cp(artifact.executable, join(helper, "MacOS", name));
    await writeFile(
      join(helper, "Info.plist"),
      helperPlist(name, `${config.identifier}.helper${suffix.replace(/[^a-zA-Z]/g, "").toLowerCase()}`, config.version),
    );
  }
  console.log(`CEF ${release ? "release staging" : "development bundle"}: ${bundle}`);
}

if (isMain(import.meta.url, process.argv[1])) {
  await prepareCefPaneMacos({ release: process.argv.includes("--release") });
}
