import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/**
 * Return allowed local base directories from BAMBU_MCP_FILES_DIR (delimited by path.delimiter)
 * or fall back to the user's Downloads directory.
 */
export function getAllowedLocalRoots(): string[] {
  const configured = process.env.BAMBU_MCP_FILES_DIR?.trim();
  if (configured) {
    const parts = configured
      .split(path.delimiter)
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.length > 0) {
      return parts.map((p) => resolveRootRealpath(p));
    }
  }
  return [resolveRootRealpath(path.join(os.homedir(), "Downloads"))];
}

function resolveRootRealpath(dir: string): string {
  const abs = path.resolve(dir);
  try {
    return fs.realpathSync.native(abs);
  } catch {
    return abs;
  }
}

function resolveTargetWithSymlinkCheck(targetPath: string, mustExist: boolean): string {
  const abs = path.resolve(targetPath);
  if (mustExist) {
    return fs.realpathSync.native(abs);
  }
  // Walk up until we find an existing ancestor to defend against symlink traversal on write
  const missingSegments: string[] = [];
  let cursor = abs;
  while (true) {
    try {
      const realAncestor = fs.realpathSync.native(cursor);
      return path.join(realAncestor, ...missingSegments.reverse());
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return abs;
      }
      missingSegments.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function isWithinRoot(candidate: string, root: string): boolean {
  const normCandidate = process.platform === "win32" ? candidate.toLowerCase() : candidate;
  const normRoot = process.platform === "win32" ? root.toLowerCase() : root;
  const rel = path.relative(normRoot, normCandidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Validate and resolve a local filesystem path against the configured allowed root directories.
 * Relative paths are resolved against the first allowed root.
 */
export function resolveSafeLocalPath(
  localPath: string,
  options: { mustExist?: boolean } = {},
): string {
  if (!localPath || /[\x00-\x1f\x7f]/.test(localPath)) {
    throw new Error("Invalid local path.");
  }

  if (process.platform === "win32") {
    if (/^[A-Za-z]:(?![\\/])/.test(localPath)) {
      throw new Error("Drive-relative Windows paths are not allowed.");
    }
    if (/^(\\\\|\/\/)\?[\\/]|^(\\\\|\/\/)\.[\\/]|^(\\\\|\/\/)/.test(localPath)) {
      throw new Error("UNC and Windows device paths are not allowed.");
    }
  }

  const roots = getAllowedLocalRoots();
  const baseCandidate = path.isAbsolute(localPath)
    ? localPath
    : path.join(roots[0], localPath);

  let resolved: string;
  try {
    resolved = resolveTargetWithSymlinkCheck(baseCandidate, Boolean(options.mustExist));
  } catch {
    if (options.mustExist) {
      throw new Error(`Local file does not exist: ${localPath}`);
    }
    throw new Error(`Invalid local path: ${localPath}`);
  }

  if (!roots.some((root) => isWithinRoot(resolved, root))) {
    throw new Error(
      `Access denied: '${localPath}' is outside allowed BAMBU_MCP_FILES_DIR (${roots.join(", ")}).`,
    );
  }

  return resolved;
}

/**
 * Sanitize and normalize a remote printer SD card path (POSIX slashes, no traversal).
 */
export function sanitizeRemotePath(remotePath: string): string {
  if (!remotePath || /[\x00-\x1f\x7f]/.test(remotePath)) {
    throw new Error("Invalid remote path.");
  }

  if (remotePath.includes("%")) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(remotePath);
    } catch {
      throw new Error("Invalid percent-encoding in remote path.");
    }
    if (decoded !== remotePath || decoded.includes("%")) {
      throw new Error("Percent-encoded characters are not allowed in remote path.");
    }
  }

  const forward = remotePath.replace(/\\/g, "/");
  const rawSegments = forward.split("/").filter((s) => s.length > 0 && s !== ".");
  if (rawSegments.some((s) => s === "..")) {
    throw new Error("Path traversal not allowed in remote path.");
  }

  return "/" + rawSegments.join("/");
}
