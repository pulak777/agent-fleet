import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Resolves `relPath` strictly inside `rootDir` and blocks `.git` metadata access,
 * `..` traversals, absolute paths, and symlink escapes.
 */
export function resolveSafePath(rootDir: string, relPath: string): string {
  if (!relPath || !relPath.trim()) {
    throw new Error('Path must be non-empty.');
  }
  if (path.isAbsolute(relPath)) {
    throw new Error(`Absolute path blocked: ${relPath}`);
  }

  const root = fs.realpathSync.native(path.resolve(rootDir));
  const candidate = path.resolve(root, relPath);

  // If the file or nearest existing ancestor exists, resolve symlinks to prevent symlink escapes
  let checkPath = candidate;
  while (!fs.existsSync(checkPath)) {
    const parent = path.dirname(checkPath);
    if (parent === checkPath) {
      break;
    }
    checkPath = parent;
  }
  const realExisting = fs.existsSync(checkPath)
    ? fs.realpathSync.native(checkPath)
    : checkPath;
  const suffix = path.relative(checkPath, candidate);
  const resolvedTarget = path.resolve(realExisting, suffix);

  const relative = path.relative(root, resolvedTarget);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Path escape blocked: ${relPath}`);
  }

  const segments = relative.split(path.sep).filter(Boolean);
  if (segments.includes('.git')) {
    throw new Error(`Access to .git metadata is blocked: ${relPath}`);
  }

  return resolvedTarget;
}

export function normalizePosixPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

/**
 * Matches a relative POSIX file path against an ownedPath entry (exact path, directory prefix,
 * or glob pattern containing `*` / `**`).
 */
export function matchesOwnedPath(relPosixPath: string, ownedPattern: string): boolean {
  const normFile = normalizePosixPath(relPosixPath);
  const normPattern = normalizePosixPath(ownedPattern);
  if (!normPattern) {
    return false;
  }
  if (normFile === normPattern) {
    return true;
  }
  // Directory prefix match (e.g. "src/api" owns "src/api/routes.ts")
  if (!normPattern.includes('*') && normFile.startsWith(`${normPattern}/`)) {
    return true;
  }
  // Convert simple glob (`**/`, `**`, `*`) to regex
  const escaped = normPattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '<<GLOBSTAR_DIR>>')
    .replace(/\*\*/g, '<<GLOBSTAR>>')
    .replace(/\*/g, '[^/]*')
    .replace(/<<GLOBSTAR_DIR>>/g, '(?:.*/)?')
    .replace(/<<GLOBSTAR>>/g, '.*');
  const regex = new RegExp(`^${escaped}$`);
  return regex.test(normFile);
}

export function isPathOwnedByWorker(relPath: string, ownedPaths: string[]): boolean {
  if (ownedPaths.length === 0) {
    return true;
  }
  const norm = normalizePosixPath(relPath);
  return ownedPaths.some((pattern) => matchesOwnedPath(norm, pattern));
}

export function assertOwnedByWorker(relPath: string, ownedPaths: string[]): void {
  if (ownedPaths.length === 0) {
    return;
  }
  const norm = normalizePosixPath(relPath);
  if (!isPathOwnedByWorker(norm, ownedPaths)) {
    throw new Error(
      `File ownership violation: "${norm}" is outside this worker's allowed paths [${ownedPaths.join(', ')}].`
    );
  }
}

/**
 * Checks whether two subtasks have overlapping owned paths (exact or prefix overlap).
 */
export function findOwnedPathOverlaps(
  subtasks: Array<{ id: string; ownedPaths: string[] }>
): string[] {
  const overlaps: string[] = [];
  for (let i = 0; i < subtasks.length; i++) {
    for (let j = i + 1; j < subtasks.length; j++) {
      const a = subtasks[i];
      const b = subtasks[j];
      for (const pa of a.ownedPaths) {
        for (const pb of b.ownedPaths) {
          const na = normalizePosixPath(pa);
          const nb = normalizePosixPath(pb);
          if (
            na === nb ||
            matchesOwnedPath(na, nb) ||
            matchesOwnedPath(nb, na)
          ) {
            overlaps.push(`${a.id} (${na}) overlaps with ${b.id} (${nb})`);
          }
        }
      }
    }
  }
  return overlaps;
}
