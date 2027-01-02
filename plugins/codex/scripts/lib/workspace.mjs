import { ensureGitRepository } from "./git.mjs";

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
    roots.set(cwd, cwd);
    return cwd;
  }
}
