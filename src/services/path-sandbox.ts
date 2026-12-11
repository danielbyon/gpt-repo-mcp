import { lstat, realpath } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { posix } from "node:path";
import { TextDecoder } from "node:util";
import { isAdoptionControlArtifact } from "../policies/adoption-artifacts.js";
import { isDelegationControlArtifact } from "../policies/delegation-control-artifacts.js";
import { RepoReaderError } from "../runtime/errors.js";
import { isPathWithinRoot } from "../runtime/fs-helpers.js";
import { normalizeRepoPath } from "./ignore-engine.js";

export type BoundaryClassification =
  | { kind: "normal"; path: string }
  | { kind: "nested_repo"; path: string }
  | { kind: "submodule"; path: string };

type ResolvedSandboxPath = {
  repoPath: string;
  absolutePath: string;
  stat: Awaited<ReturnType<typeof lstat>>;
};

export type TreePathResolution =
  | { kind: "path"; resolved: ResolvedSandboxPath }
  | { kind: "boundary"; boundary: Exclude<BoundaryClassification, { kind: "normal" }> };

type PathInspection = {
  kind: "resolved";
  boundary: { kind: "normal"; path: string };
  resolved: ResolvedSandboxPath;
} | {
  kind: "missing";
  boundary: { kind: "normal"; path: string };
  error: unknown;
} | {
  kind: "boundary";
  boundary: Exclude<BoundaryClassification, { kind: "normal" }>;
  exact: boolean;
};

type RepositoryBoundaryKind = "nested_repo" | "submodule";

type CanonicalPathInspection = {
  stat: Awaited<ReturnType<typeof lstat>>;
  markerKind: RepositoryBoundaryKind | undefined;
};

type CachedLexicalPath =
  | {
      kind: "path";
      stat: Awaited<ReturnType<typeof lstat>>;
      canonicalPath: string;
      canonicalPathIsDirectory: boolean;
    }
  | {
      kind: "boundary";
      stat: Awaited<ReturnType<typeof lstat>>;
      canonicalPath: string;
      boundary: { kind: RepositoryBoundaryKind; canonicalPath: string };
    };

/**
 * Create one sandbox for each tool operation. Its path facts are shared only
 * for that operation and discarded with the sandbox.
 */
export class PathSandbox {
  private rootRealPromise: Promise<string> | undefined;
  private readonly canonicalPathInspections = new Map<string, Promise<CanonicalPathInspection>>();
  private readonly lexicalPathInspections = new Map<string, CachedLexicalPath>();

  constructor(private readonly root: string) {}

  /** Starts an independent operation with fresh filesystem inspection caches. */
  createOperation(): PathSandbox {
    return new PathSandbox(this.root);
  }

  async resolve(repoPath: string): Promise<ResolvedSandboxPath> {
    const inspection = await this.inspectPath(repoPath);
    if (inspection.kind === "resolved") {
      return inspection.resolved;
    }
    if (inspection.kind === "boundary") {
      throw nestedRepositoryBoundaryBlocked(inspection.boundary.path);
    }
    throw inspection.error;
  }

  /** Checks containment and repository boundaries for a path and its existing ancestors. */
  async assertPathAllowed(repoPath: string): Promise<void> {
    const inspection = await this.inspectPath(repoPath);
    if (inspection.kind === "boundary") {
      throw nestedRepositoryBoundaryBlocked(inspection.boundary.path);
    }
  }

  /**
   * Confirms a symlink target stays inside the root without authorizing access through repository boundaries.
   * Call only after the symlink's parent has passed `assertPathAllowed`.
   */
  async assertSymlinkTargetContained(repoPath: string): Promise<void> {
    await this.inspectPath(repoPath);
  }

  /** Resolves a tree entry while exposing an exact repository boundary only as a marker. */
  async resolveForTree(repoPath: string): Promise<TreePathResolution> {
    const inspection = await this.inspectPath(repoPath);
    if (inspection.kind === "boundary") {
      if (!inspection.exact) {
        throw nestedRepositoryBoundaryBlocked(inspection.boundary.path);
      }
      return {
        kind: "boundary",
        boundary: inspection.boundary
      };
    }
    if (inspection.kind === "missing") {
      throw inspection.error;
    }
    return { kind: "path", resolved: inspection.resolved };
  }

  async classifyBoundary(repoPath: string): Promise<BoundaryClassification> {
    const inspection = await this.inspectPath(repoPath);
    if (inspection.kind === "boundary" && !inspection.exact) {
      throw nestedRepositoryBoundaryBlocked(inspection.boundary.path);
    }
    return inspection.boundary;
  }

  private async inspectPath(repoPath: string): Promise<PathInspection> {
    const normalized = validateRepoPath(repoPath);
    if (isDelegationControlArtifact(normalized) || isAdoptionControlArtifact(normalized)) {
      throw internalArtifactBlocked();
    }

    const absolutePath = join(this.root, normalized);
    const rootReal = await this.resolveRoot();
    const boundary = { kind: "normal" as const, path: normalized };
    if (normalized === ".") {
      const stat = await lstat(absolutePath);
      return { kind: "resolved", boundary, resolved: { repoPath: normalized, absolutePath: rootReal, stat } };
    }

    const parts = normalized.split("/");
    let resolved: ResolvedSandboxPath | undefined;
    let previousPathIsDirectory = true;

    for (let index = 0; index < parts.length; index += 1) {
      const lexicalPrefix = parts.slice(0, index + 1).join("/");
      const lexicalAbsolutePath = join(this.root, lexicalPrefix);
      const cachedPath = this.lexicalPathInspections.get(lexicalPrefix);
      if (cachedPath) {
        if (cachedPath.kind === "boundary") {
          const exactBoundary = index === parts.length - 1
            && cachedPath.canonicalPath === cachedPath.boundary.canonicalPath;
          const boundaryPath = exactBoundary
            ? normalized
            : toCanonicalRepoPath(rootReal, cachedPath.boundary.canonicalPath);
          return {
            kind: "boundary",
            boundary: { kind: cachedPath.boundary.kind, path: boundaryPath },
            exact: exactBoundary
          };
        }
        previousPathIsDirectory = cachedPath.canonicalPathIsDirectory;
        resolved = {
          repoPath: normalized,
          absolutePath: cachedPath.canonicalPath,
          stat: cachedPath.stat
        };
        continue;
      }

      let stat: Awaited<ReturnType<typeof lstat>>;
      try {
        stat = await lstat(lexicalAbsolutePath);
      } catch (error) {
        if ((isErrorCode(error, "ENOENT") || isErrorCode(error, "ENOTDIR")) && !previousPathIsDirectory) {
          const parentPath = parts.slice(0, index).join("/");
          throw new RepoReaderError("UNSUPPORTED_FILE_TYPE", `Parent path is not a directory: ${parentPath}`);
        }
        if (isErrorCode(error, "ENOENT")) {
          // A missing component cannot have an existing suffix to inspect.
          return { kind: "missing", boundary, error };
        }
        throw error;
      }

      let canonicalPath: string;
      try {
        canonicalPath = await realpathLosslessly(lexicalAbsolutePath);
      } catch (error) {
        if (stat.isSymbolicLink() && isErrorCode(error, "ENOENT")) {
          throw new RepoReaderError("SYMLINK_ESCAPE_REJECTED", `Cannot authorize an unresolved symlink: ${lexicalPrefix}`);
        }
        throw error;
      }
      if (!isPathWithinRoot(rootReal, canonicalPath)) {
        throw new RepoReaderError("SYMLINK_ESCAPE_REJECTED", `Path escapes approved repository: ${lexicalPrefix}`);
      }

      const canonicalRepoPath = toCanonicalRepoPath(rootReal, canonicalPath);
      if (isDelegationControlArtifact(canonicalRepoPath) || isAdoptionControlArtifact(canonicalRepoPath)) {
        throw internalArtifactBlocked();
      }

      const canonicalParts = canonicalRepoPath === "." ? [] : canonicalRepoPath.split("/");
      let canonicalPrefix = rootReal;
      let canonicalPathIsDirectory = canonicalPath === rootReal;
      for (const canonicalPart of canonicalParts) {
        canonicalPrefix = join(canonicalPrefix, canonicalPart);
        const canonicalInspection = await this.inspectCanonicalPath(
          canonicalPrefix,
          canonicalPrefix === canonicalPath && lexicalAbsolutePath === canonicalPath ? stat : undefined
        );
        if (canonicalInspection.markerKind) {
          const exactBoundary = index === parts.length - 1 && canonicalPrefix === canonicalPath;
          const boundaryPath = exactBoundary
            ? normalized
            : toCanonicalRepoPath(rootReal, canonicalPrefix);
          this.lexicalPathInspections.set(lexicalPrefix, {
            kind: "boundary",
            stat,
            canonicalPath,
            boundary: { kind: canonicalInspection.markerKind, canonicalPath: canonicalPrefix }
          });
          return {
            kind: "boundary",
            boundary: { kind: canonicalInspection.markerKind, path: boundaryPath },
            exact: exactBoundary
          };
        }
        if (canonicalPrefix === canonicalPath) {
          canonicalPathIsDirectory = canonicalInspection.stat.isDirectory();
        }
      }

      previousPathIsDirectory = canonicalPathIsDirectory;
      if (index === parts.length - 1 && (
        stat.isBlockDevice() || stat.isCharacterDevice() || stat.isFIFO() || stat.isSocket()
      )) {
        throw new RepoReaderError("UNSUPPORTED_FILE_TYPE", `Unsupported file type: ${normalized}`);
      }
      this.lexicalPathInspections.set(lexicalPrefix, {
        kind: "path",
        stat,
        canonicalPath,
        canonicalPathIsDirectory
      });
      resolved = { repoPath: normalized, absolutePath: canonicalPath, stat };
    }

    if (resolved && (resolved.stat.isBlockDevice() || resolved.stat.isCharacterDevice() || resolved.stat.isFIFO() || resolved.stat.isSocket())) {
      throw new RepoReaderError("UNSUPPORTED_FILE_TYPE", `Unsupported file type: ${normalized}`);
    }

    if (!resolved) {
      throw new Error("Path inspection finished without a resolved path or missing component.");
    }
    return { kind: "resolved", boundary, resolved };
  }

  private async resolveRoot(): Promise<string> {
    const pending = this.rootRealPromise ?? (this.rootRealPromise = realpathLosslessly(this.root));
    try {
      return await pending;
    } catch (error) {
      if (this.rootRealPromise === pending) {
        this.rootRealPromise = undefined;
      }
      throw error;
    }
  }

  private async inspectCanonicalPath(
    path: string,
    lexicalStat?: Awaited<ReturnType<typeof lstat>>
  ): Promise<CanonicalPathInspection> {
    let pending = this.canonicalPathInspections.get(path);
    if (!pending) {
      pending = (async () => {
        const stat = lexicalStat ?? await lstat(path);
        const markerKind = stat.isDirectory() ? await this.markerKind(path) : undefined;
        return { stat, markerKind };
      })();
      this.canonicalPathInspections.set(path, pending);
    }

    try {
      return await pending;
    } catch (error) {
      if (this.canonicalPathInspections.get(path) === pending) {
        this.canonicalPathInspections.delete(path);
      }
      throw error;
    }
  }

  private async markerKind(path: string): Promise<RepositoryBoundaryKind | undefined> {
    let marker: Awaited<ReturnType<typeof lstat>>;
    try {
      marker = await lstat(join(path, ".git"));
    } catch (error) {
      if (isMissingPathError(error)) {
        return undefined;
      }
      throw error;
    }
    if (marker.isDirectory()) {
      return "nested_repo";
    }
    if (marker.isFile()) {
      return "submodule";
    }
    // Treat symlinks and unusual marker types as boundaries without resolving their targets.
    return "nested_repo";
  }
}

function nestedRepositoryBoundaryBlocked(path: string): RepoReaderError {
  return new RepoReaderError(
    "NESTED_REPOSITORY_BOUNDARY_REJECTED",
    `Access crosses a nested repository boundary: ${path}`
  );
}

function isMissingPathError(error: unknown): boolean {
  return isErrorCode(error, "ENOENT");
}

function isErrorCode(error: unknown, code: string): boolean {
  return Boolean(
    error
      && typeof error === "object"
      && "code" in error
      && (error as { code?: unknown }).code === code
  );
}

function internalArtifactBlocked(): RepoReaderError {
  return new RepoReaderError("INTERNAL_ARTIFACT_BLOCKED", "Internal delegation control artifact blocked.");
}

export function validateRepoPath(repoPath: string): string {
  if (repoPath.length === 0) {
    return ".";
  }
  if (repoPath.startsWith("/") || /^[A-Za-z]:[\\/]/.test(repoPath)) {
    throw new RepoReaderError("ABSOLUTE_PATH_REJECTED", `Absolute paths are not allowed: ${repoPath}`);
  }

  const normalized = posix.normalize(normalizeRepoPath(repoPath));
  if (normalized === ".." || normalized.startsWith("../") || normalized.includes("/../")) {
    throw new RepoReaderError("PATH_TRAVERSAL_REJECTED", `Path traversal is not allowed: ${repoPath}`);
  }
  return normalized === "." ? "." : normalized.replace(/^\.\//, "");
}

/** Decodes a discovered path without replacing invalid UTF-8 bytes. */
export function decodeDiscoveredPathBytes(pathBytes: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(pathBytes);
  } catch {
    throw new RepoReaderError("PATH_IDENTITY_REJECTED", "A discovered path contains bytes that are not valid UTF-8.");
  }
}

/** Rejects undecodable canonical paths before string-based containment checks. */
async function realpathLosslessly(path: string): Promise<string> {
  const pathBytes = await realpath(path, { encoding: "buffer" });
  return decodeDiscoveredPathBytes(pathBytes);
}

/** Rejects discovered paths that change under the public repository path rules. */
export function validateDiscoveredRepoPath(repoPath: string): string {
  let normalized: string;
  try {
    normalized = validateRepoPath(repoPath);
  } catch {
    throw new RepoReaderError("PATH_IDENTITY_REJECTED", "A discovered path cannot be represented as a safe repository path.");
  }
  if (normalized !== repoPath) {
    throw new RepoReaderError("PATH_IDENTITY_REJECTED", "A discovered path changes under the public repository path rules.");
  }
  return repoPath;
}

function toCanonicalRepoPath(rootReal: string, absolutePath: string): string {
  const fromRoot = relative(rootReal, absolutePath);
  return fromRoot === "" ? "." : fromRoot.split(sep).join("/");
}
