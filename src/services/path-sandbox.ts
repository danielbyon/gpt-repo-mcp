import { lstat, realpath } from "node:fs/promises";
import { join, relative } from "node:path";
import { posix } from "node:path";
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

export class PathSandbox {
  constructor(private readonly root: string) {}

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
    const rootReal = await realpath(this.root);
    const boundary = { kind: "normal" as const, path: normalized };
    if (normalized === ".") {
      const stat = await lstat(absolutePath);
      return { kind: "resolved", boundary, resolved: { repoPath: normalized, absolutePath: rootReal, stat } };
    }

    const parts = normalized.split("/");
    const checkedCanonicalPaths = new Map<string, Awaited<ReturnType<typeof lstat>>>();
    let resolved: ResolvedSandboxPath | undefined;
    let previousPathIsDirectory = true;

    for (let index = 0; index < parts.length; index += 1) {
      const lexicalPrefix = parts.slice(0, index + 1).join("/");
      const lexicalAbsolutePath = join(this.root, lexicalPrefix);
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
        canonicalPath = await realpath(lexicalAbsolutePath);
      } catch (error) {
        if (stat.isSymbolicLink() && isErrorCode(error, "ENOENT")) {
          throw new RepoReaderError("SYMLINK_ESCAPE_REJECTED", `Cannot authorize an unresolved symlink: ${lexicalPrefix}`);
        }
        throw error;
      }
      if (!isPathWithinRoot(rootReal, canonicalPath)) {
        throw new RepoReaderError("SYMLINK_ESCAPE_REJECTED", `Path escapes approved repository: ${lexicalPrefix}`);
      }

      const canonicalRepoPath = normalizeRepoPath(relative(rootReal, canonicalPath) || ".");
      if (isDelegationControlArtifact(canonicalRepoPath) || isAdoptionControlArtifact(canonicalRepoPath)) {
        throw internalArtifactBlocked();
      }

      const canonicalParts = canonicalRepoPath === "." ? [] : canonicalRepoPath.split("/");
      let canonicalPrefix = rootReal;
      let canonicalPathIsDirectory = canonicalPath === rootReal;
      for (const canonicalPart of canonicalParts) {
        canonicalPrefix = join(canonicalPrefix, canonicalPart);
        let canonicalStat = checkedCanonicalPaths.get(canonicalPrefix);
        if (!canonicalStat) {
          canonicalStat = await lstat(canonicalPrefix);
          checkedCanonicalPaths.set(canonicalPrefix, canonicalStat);
          if (canonicalStat.isDirectory()) {
            const markerKind = await this.markerKind(canonicalPrefix);
            if (markerKind) {
              const exactBoundary = index === parts.length - 1 && canonicalPrefix === canonicalPath;
              const boundaryPath = exactBoundary
                ? normalized
                : normalizeRepoPath(relative(rootReal, canonicalPrefix));
              return {
                kind: "boundary",
                boundary: { kind: markerKind, path: boundaryPath },
                exact: exactBoundary
              };
            }
          }
        }
        if (canonicalPrefix === canonicalPath) {
          canonicalPathIsDirectory = canonicalStat.isDirectory();
        }
      }

      previousPathIsDirectory = canonicalPathIsDirectory;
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

  private async markerKind(path: string): Promise<"nested_repo" | "submodule" | undefined> {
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
    return undefined;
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
