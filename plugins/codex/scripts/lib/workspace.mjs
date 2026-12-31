import { ensureGitRepository } from "./git.mjs";

// Every state update needs the root, so ask Git only once for each directory.
const roots = new Map();

export function resolveWorkspaceRoot(cwd) {
  const known = roots.get(cwd);
  if (known) {
    return known;
  }
  try {
    const root = ensureGitRepository(cwd);
    roots.set(cwd, root);
    return root;
  } catch {
    return cwd;
  }
}
