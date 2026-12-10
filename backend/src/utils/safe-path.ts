import fs from 'fs';
import path from 'path';

export function getAllowedImportDir(): string {
  const configured = (process.env.ALLOWED_IMPORT_DIR || '').trim();
  if (configured) {
    return path.resolve(configured);
  }
  return path.resolve(__dirname, '..', '..', 'imports');
}

function isInsideDir(baseDir: string, targetPath: string): boolean {
  const rel = path.relative(baseDir, targetPath);
  if (!rel || rel === '') return false;
  if (rel.startsWith('..') || path.isAbsolute(rel)) return false;
  return true;
}

/**
 * Resolves a user-supplied file path strictly within ALLOWED_IMPORT_DIR.
 * Prevents path traversal (..) and arbitrary filesystem reads.
 */
export function resolveSafeImportPath(userPath: string): string {
  const trimmed = (userPath || '').trim();
  if (!trimmed) {
    throw new Error('File path is empty');
  }

  const baseDir = getAllowedImportDir();
  const baseReal = fs.existsSync(baseDir) ? fs.realpathSync(baseDir) : baseDir;
  const candidate = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(baseDir, trimmed);

  if (candidate === baseDir) {
    throw new Error(`Please select or enter a specific file name inside ${baseDir} (e.g. greater-london-261208.osm.pbf), not the folder path itself.`);
  }

  if (!isInsideDir(baseDir, candidate)) {
    throw new Error(`Access denied: import file path must reside inside configured import directory (${baseDir})`);
  }

  if (fs.existsSync(candidate)) {
    const stat = fs.statSync(candidate);
    if (stat.isDirectory()) {
      throw new Error(`The path "${trimmed}" is a directory. Please specify a file inside it.`);
    }
    const candidateReal = fs.realpathSync(candidate);
    if (!isInsideDir(baseReal, candidateReal)) {
      throw new Error('Access denied: symlink resolves outside configured import directory');
    }
    return candidateReal;
  }

  return candidate;
}

export function listAllowedImportFiles(): Array<{ name: string; sizeBytes: number }> {
  const baseDir = getAllowedImportDir();
  if (!fs.existsSync(baseDir)) return [];
  return fs
    .readdirSync(baseDir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => ({
      name: entry.name,
      sizeBytes: fs.statSync(path.join(baseDir, entry.name)).size
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

