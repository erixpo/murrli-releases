// The public signer treats everything a dispatch tells it as hostile. This module owns those checks so they can be
// tested without GitHub: strict formats for every field, the provenance rules that tie the handoff to one run of the
// source workflow, and the channel rules that stop a released version being signed twice. The workflow itself only
// reads state with `gh` and calls these functions; it never interpolates a dispatch value into a shell program.
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** The repository a stable handoff must come from. A dispatch cannot choose it. */
export const SOURCE_REPO = "erixpo/murrli";

/** The only workflow allowed to hand a stable release over. */
export const SOURCE_WORKFLOW = ".github/workflows/release.yml";

// Strict shapes, not "contains no quotes": every one of these is also written to `$GITHUB_ENV` and compared later, so it
// must be safe to place in a file that GitHub then parses.
const VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const SHA = /^[0-9a-f]{40}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const RUN_URL = new RegExp(`^https://github\\.com/${SOURCE_REPO}/actions/runs/([1-9][0-9]*)$`);

const PAYLOAD_FIELDS = ["version", "tag", "digest", "engine_ref", "source_commit", "source_run", "source_repo"];

/** Parse the dispatch body. Anything that is not a flat object of the seven expected strings is refused. */
export function validatePayload(payload) {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("The dispatch payload must be an object.");
  }
  const keys = Object.keys(payload).sort();
  const unexpected = keys.filter((key) => !PAYLOAD_FIELDS.includes(key));
  const missing = PAYLOAD_FIELDS.filter((key) => !keys.includes(key));
  if (unexpected.length > 0) throw new Error(`The dispatch payload carries fields this workflow does not use: ${unexpected.join(", ")}.`);
  if (missing.length > 0) throw new Error(`The dispatch payload is missing ${missing.join(", ")}.`);
  for (const key of PAYLOAD_FIELDS) {
    if (typeof payload[key] !== "string") throw new Error(`The dispatch payload field ${key} must be a string.`);
  }
  const {
    version,
    tag,
    digest,
    engine_ref: engineRef,
    source_commit: sourceCommit,
    source_run: sourceRun,
    source_repo: sourceRepo,
  } = payload;
  if (!VERSION.test(version)) throw new Error(`version must be X.Y.Z; got ${JSON.stringify(version)}.`);
  if (tag !== `v${version}`) throw new Error(`tag must be v${version}; got ${JSON.stringify(tag)}.`);
  if (!DIGEST.test(digest)) throw new Error("digest must be a lowercase SHA-256 hex digest.");
  if (!SHA.test(engineRef)) throw new Error("engine_ref must be a full lowercase commit SHA.");
  if (!SHA.test(sourceCommit)) throw new Error("source_commit must be a full lowercase commit SHA.");
  if (sourceRepo !== SOURCE_REPO) throw new Error(`source_repo must be ${SOURCE_REPO}; got ${JSON.stringify(sourceRepo)}.`);
  const run = RUN_URL.exec(sourceRun);
  if (run === null)
    throw new Error(`source_run must be https://github.com/${SOURCE_REPO}/actions/runs/<id>; got ${JSON.stringify(sourceRun)}.`);
  return { version, tag, digest, engineRef, sourceCommit, sourceRun, sourceRepo, runId: run[1] };
}

/** The `KEY=VALUE` lines the workflow appends to `$GITHUB_ENV`, built only from validated values. */
export function envLines(handoff) {
  return [
    `HANDOFF_VERSION=${handoff.version}`,
    `HANDOFF_TAG=${handoff.tag}`,
    `HANDOFF_DIGEST=${handoff.digest}`,
    `HANDOFF_ENGINE_REF=${handoff.engineRef}`,
    `HANDOFF_SOURCE_COMMIT=${handoff.sourceCommit}`,
    `HANDOFF_SOURCE_RUN=${handoff.sourceRun}`,
    `HANDOFF_SOURCE_REPO=${handoff.sourceRepo}`,
    `HANDOFF_RUN_ID=${handoff.runId}`,
  ].join("\n");
}

/**
 * The source run must exist, be the release workflow, have run from the tag being released, and have succeeded. The
 * commit is what the tag points at, checked separately, so together these say: this run built this commit's code.
 */
export function checkSourceRun({ run, tagName, commit, runId }) {
  if (run === null || typeof run !== "object") throw new Error("No source run was read; the handoff names a run the API does not return.");
  if (String(run.id) !== String(runId)) throw new Error(`The source run is ${run.id}, but the handoff names ${runId}.`);
  if (run.path !== SOURCE_WORKFLOW) throw new Error(`The source run ran ${run.path}, not ${SOURCE_WORKFLOW}.`);
  if (run.event !== "push") throw new Error(`The source run was a ${run.event} run, not a push of a tag.`);
  if (run.status !== "completed" || run.conclusion !== "success") {
    throw new Error(`The source run is ${run.status}/${run.conclusion}; a handoff comes from a run that completed successfully.`);
  }
  if (run.head_sha !== commit) throw new Error(`The source run built ${run.head_sha}, but the handoff names ${commit}.`);
  // For a tag push GitHub reports the tag as the head branch; a null there is not a claim to contradict.
  if (run.head_branch !== null && run.head_branch !== undefined && run.head_branch !== tagName) {
    throw new Error(`The source run is on ${run.head_branch}, not ${tagName}.`);
  }
  if (run.head_repository !== undefined && run.head_repository !== null && run.head_repository.full_name !== SOURCE_REPO) {
    throw new Error(`The source run is from ${run.head_repository.full_name}, not ${SOURCE_REPO}.`);
  }
}

/** The tag being released must point at the commit the run built, whether it is annotated or not. */
export function checkTag({ ref, tagObject, tagName, commit }) {
  if (ref === null || typeof ref !== "object") throw new Error(`The source repository has no ${tagName} tag.`);
  if (ref.ref !== `refs/tags/${tagName}`) throw new Error(`The tag read is ${ref.ref}, not refs/tags/${tagName}.`);
  if (ref.object === undefined || ref.object === null) throw new Error(`${tagName} has no object.`);
  if (ref.object.type === "commit") {
    if (ref.object.sha !== commit) throw new Error(`${tagName} points at ${ref.object.sha}, but the handoff names ${commit}.`);
    return;
  }
  if (ref.object.type !== "tag") throw new Error(`${tagName} points at a ${ref.object.type}; a release tag points at a commit.`);
  if (tagObject === null || typeof tagObject !== "object" || tagObject.object === undefined) {
    throw new Error(`${tagName} is an annotated tag and its object was not read.`);
  }
  if (tagObject.object.type !== "commit" || tagObject.object.sha !== commit) {
    throw new Error(`${tagName} is an annotated tag for ${tagObject.object.sha}, but the handoff names ${commit}.`);
  }
}

/** Exactly one unexpired `murrli-app` artifact, and it belongs to this run. */
export function checkArtifacts({ artifacts, runId }) {
  const list = (artifacts?.artifacts ?? []).filter((artifact) => artifact.name === "murrli-app");
  if (list.length !== 1)
    throw new Error(`The source run has ${list.length} murrli-app artifacts; a handoff names the run that produced one.`);
  const [artifact] = list;
  if (artifact.expired === true) throw new Error("The source run's murrli-app artifact has expired.");
  const owner = artifact.workflow_run?.id;
  if (owner !== undefined && String(owner) !== String(runId)) throw new Error(`The artifact belongs to run ${owner}, not ${runId}.`);
  return artifact;
}

/** The handoff's own file must agree with the dispatch it arrived with, field for field. */
export function checkHandoff({ handoff, expected }) {
  if (handoff === null || typeof handoff !== "object" || Array.isArray(handoff)) throw new Error("handoff.json is not an object.");
  const fields = ["version", "tag", "digest", "engineRef", "sourceCommit", "sourceRun", "sourceRepo"];
  const wrong = fields.filter((field) => handoff[field] !== expected[field]);
  if (wrong.length > 0) {
    const detail = wrong.map((field) => `${field} is ${JSON.stringify(handoff[field])}, not ${JSON.stringify(expected[field])}`).join("; ");
    throw new Error(`handoff.json does not describe this handoff: ${detail}.`);
  }
}

function parseStable(text, what) {
  const match = VERSION.exec(text);
  if (match === null) throw new Error(`${what} must be X.Y.Z; got ${JSON.stringify(text)}.`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Stable versions only move forward, and a released one is never signed again. */
export function checkMonotonic({ published, candidate }) {
  const next = parseStable(candidate, "the candidate version");
  if (published === undefined || published === null || published === "") return;
  const current = parseStable(published, "the published version");
  for (let index = 0; index < next.length; index += 1) {
    if (next[index] === current[index]) continue;
    if (next[index] < current[index]) {
      throw new Error(`${candidate} is older than the published stable build ${published}.`);
    }
    return;
  }
  throw new Error(`${candidate} is already published; a released version number is never signed again.`);
}

/** A run is spent once one of its releases is published: seeing the same run again is a replay. */
export function checkReplay({ releases, sourceRun }) {
  const replay = (releases ?? []).find(
    (release) => release.draft !== true && typeof release.body === "string" && release.body.includes(sourceRun),
  );
  if (replay !== undefined) throw new Error(`Source run ${sourceRun} is already published as ${replay.tag_name}.`);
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
    const [command, ...rest] = process.argv.slice(2);
    const flags = new Map();
    for (let at = 0; at < rest.length; at += 2) flags.set(rest[at].replace(/^--/, ""), rest[at + 1]);
    const need = (name) => {
      const value = flags.get(name);
      if (value === undefined) throw new Error(`--${name} is required.`);
      return value;
    };
    const json = (name) => {
      const text = readFileSync(need(name), "utf8");
      try {
        return JSON.parse(text);
      } catch {
        throw new Error(`--${name} is not JSON.`);
      }
    };
    switch (command) {
      case "validate": {
        const handoff = validatePayload(JSON.parse(need("payload-json")));
        process.stdout.write(`${envLines(handoff)}\n`);
        break;
      }
      // The values the check job passed on are re-read against the same shapes here: another job producing them is not
      // a reason to trust them.
      case "values": {
        validatePayload({
          version: need("version"),
          tag: need("tag"),
          digest: need("digest"),
          engine_ref: need("engine-ref"),
          source_commit: need("source-commit"),
          source_run: need("source-run"),
          source_repo: need("source-repo"),
        });
        break;
      }
      case "handoff": {
        checkHandoff({
          handoff: json("handoff"),
          expected: {
            version: need("version"),
            tag: need("tag"),
            digest: need("digest"),
            engineRef: need("engine-ref"),
            sourceCommit: need("source-commit"),
            sourceRun: need("source-run"),
            sourceRepo: need("source-repo"),
          },
        });
        break;
      }
      case "run": {
        checkSourceRun({
          run: json("run"),
          tagName: need("tag"),
          commit: need("commit"),
          runId: need("run-id"),
        });
        break;
      }
      case "tag": {
        checkTag({
          ref: json("ref"),
          ...(flags.get("tag-object") === undefined ? {} : { tagObject: json("tag-object") }),
          tagName: need("tag"),
          commit: need("commit"),
        });
        break;
      }
      case "artifacts": {
        const artifact = checkArtifacts({ artifacts: json("artifacts"), runId: need("run-id") });
        process.stdout.write(`${artifact.id}\n`);
        break;
      }
      case "published": {
        checkMonotonic({ published: flags.get("published") ?? "", candidate: need("candidate") });
        break;
      }
      case "replay": {
        checkReplay({ releases: json("releases"), sourceRun: need("source-run") });
        break;
      }
      default:
        throw new Error(
          `Unknown command ${JSON.stringify(command)}; expected validate, values, handoff, run, tag, artifacts, published or replay.`,
        );
    }
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
