import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// True when the module at metaUrl is the script node was asked to run. Both paths are compared
// after resolving symlinks: a plugin folder reached through a symlink gives argv[1] and
// import.meta.url different paths, and a plain comparison makes the script exit silently.
export function isMain(argv1, metaUrl) {
  if (!argv1) return false;
  try { return realpathSync(argv1) === realpathSync(fileURLToPath(metaUrl)); } catch { return false; }
}
