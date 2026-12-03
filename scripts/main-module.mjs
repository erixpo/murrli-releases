// "Is this file the program, or was it imported?" — compared by real path, because `resolve(argv[1]) ===
// fileURLToPath(import.meta.url)` is false whenever the checkout is reached through a symlink, and the script then
// exits successfully having done nothing. A build step that silently does nothing is worse than one that fails.
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export function isMain(moduleUrl, argvPath) {
  if (argvPath === undefined || argvPath === "") return false;
  try {
    return realpathSync(argvPath) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}
