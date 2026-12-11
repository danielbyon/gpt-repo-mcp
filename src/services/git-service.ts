import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { delegationControlArtifactGitExcludes, isDelegationControlArtifact } from "../policies/delegation-control-artifacts.js";
import { isNotFoundError } from "../runtime/fs-helpers.js";
import { RepoReaderError } from "../runtime/errors.js";
import { PathSandbox, decodeDiscoveredPathBytes, validateDiscoveredRepoPath, validateRepoPath } from "./path-sandbox.js";
import { runGitBounded } from "./git-exec.js";

const STATUS_LIMIT = 16 * 1024 * 1024;
const SMALL_GIT_LIMIT = 1024 * 1024;

export type GitPathState = {
  path: string;
  exists: boolean;
  kind: "file" | "symlink" | "missing" | "other";
  head_blob_sha256?: string;
  content_sha256: string;
};

export class GitService {
  constructor(private readonly root: string) {}

  /** Checks repository-relative paths before a diff or review reads their content. */
  async assertDiffPathsAllowed(paths: readonly string[]): Promise<void> {
    const sandbox = new PathSandbox(this.root);
    for (const path of paths) await this.assertDiffPathAllowed(validateRepoPath(path), sandbox);
  }

  /** Omits paths inside nested repositories while allowing filesystem errors to surface. */
  async filterDiffPathsAllowed(paths: readonly string[]): Promise<string[]> {
    const sandbox = new PathSandbox(this.root);
    const allowed: string[] = [];
    for (const path of new Set(paths)) {
      try {
        await this.assertDiffPathAllowed(validateRepoPath(path), sandbox);
        allowed.push(path);
      } catch (error) {
        if (error instanceof RepoReaderError && error.code === "NESTED_REPOSITORY_BOUNDARY_REJECTED") continue;
        throw error;
      }
    }
    return allowed;
  }

  async status() {
    const [branch, headSha, files] = await Promise.all([
      this.gitText(["rev-parse", "--abbrev-ref", "HEAD"], SMALL_GIT_LIMIT),
      this.gitText(["rev-parse", "HEAD"], SMALL_GIT_LIMIT),
      this.gitStatusFiles()
    ]);
    const counts: Record<string, number> = {};
    for (const file of files) {
      const key = `${file.index}${file.worktree}`.trim() || "clean";
      counts[key] = (counts[key] ?? 0) + 1;
    }
    return { branch: branch.trim(), head_sha: headSha.trim(), clean: files.length === 0, files, counts };
  }

  /** Bounds one Git diff command by the admitted byte limit; max_bytes may make it smaller. */
  async diff(options: {
    base?: string;
    compare?: string;
    staged?: boolean;
    unstaged?: boolean;
    paths?: string[];
    max_bytes?: number;
    context_lines?: number;
    max_files?: number;
  }, maxDiffBytes: number) {
    const requestedPaths = options.paths?.map(validateRepoPath);
    const sandbox = new PathSandbox(this.root);
    for (const path of requestedPaths ?? []) await this.assertDiffPathAllowed(path, sandbox);
    await this.assertDiffPathsetAllowed(options, requestedPaths, sandbox);
    const pathInventory = requestedPaths?.length === 0
      ? { candidatePaths: [], authorizedPaths: [] }
      : await this.diffPathNames(options, requestedPaths);
    for (const path of pathInventory.authorizedPaths) await this.assertDiffPathAllowed(path, sandbox);
    const candidatePaths = requestedPaths ?? pathInventory.candidatePaths;
    const totalFileCount = candidatePaths.length;
    const selectedPaths = options.max_files ? candidatePaths.slice(0, options.max_files) : candidatePaths;
    const fileLimitTruncated = selectedPaths.length < totalFileCount;
    if (selectedPaths.length === 0) {
      return {
        base: options.base, compare: options.compare, staged: options.staged, unstaged: options.unstaged,
        files: [], total_file_count: totalFileCount, truncated: fileLimitTruncated,
        truncation_reason: fileLimitTruncated ? "max_files" as const : undefined,
        warnings: fileLimitTruncated ? [`Diff limited to ${selectedPaths.length} of ${totalFileCount} changed paths by max_files.`] : []
      };
    }
    const args = this.diffArgs(options, false);
    if (requestedPaths || fileLimitTruncated) {
      const expandedPaths = await this.expandRenamePaths(selectedPaths);
      for (const path of expandedPaths) await this.assertDiffPathAllowed(path, sandbox);
      args.push("--", ...expandedPaths);
    } else {
      args.push("--", ".", ...delegationControlArtifactGitExcludes());
    }
    const maxBytes = Math.min(options.max_bytes ?? maxDiffBytes, maxDiffBytes);
    const result = await runGitBounded({
      root: this.root,
      args,
      max_stdout_bytes: maxBytes,
      allow_stdout_truncation: true
    });
    const files = parseDiff(result.stdout).filter(
      (file) => !isDelegationControlArtifact(file.path) && !isDelegationControlArtifact(file.original_path ?? "")
    );
    const truncated = fileLimitTruncated || result.stdout_truncated;
    const reasons = [fileLimitTruncated ? "max_files" : undefined, result.stdout_truncated ? "max_bytes" : undefined].filter(Boolean);
    return {
      base: options.base,
      compare: options.compare,
      staged: options.staged,
      unstaged: options.unstaged,
      files,
      total_file_count: totalFileCount,
      truncated,
      truncation_reason: reasons.length === 0 ? undefined : reasons.join("+") as "max_files" | "max_bytes" | "max_files+max_bytes",
      warnings: [
        ...(fileLimitTruncated ? [`Diff limited to ${selectedPaths.length} of ${totalFileCount} changed paths by max_files.`] : []),
        ...(result.stdout_truncated ? [`Diff content truncated by max_bytes (${maxBytes}); Git completed successfully.`] : [])
      ]
    };
  }

  async pathStates(paths: readonly string[]): Promise<GitPathState[]> {
    const normalized = [...new Set(paths.map(validateRepoPath))].sort((a, b) => a.localeCompare(b));
    const states: GitPathState[] = [];
    for (const path of normalized) states.push(await this.pathState(path));
    return states;
  }

  async contentFingerprint(paths: readonly string[]): Promise<string> {
    const states = await this.pathStates(paths);
    if (states.length === 0) return "clean";
    const hash = createHash("sha256");
    for (const state of states) hash.update(JSON.stringify(state)).update("\0");
    return hash.digest("hex");
  }

  async reviewStateFingerprint(paths?: readonly string[]): Promise<string> {
    const selected = paths ? [...paths] : await this.reviewStatePaths();
    return this.contentFingerprint(selected);
  }

  /** Returns the changed paths included in the delegation review fingerprint. */
  async reviewStatePaths(): Promise<string[]> {
    return this.changedProjectPaths(true);
  }

  /** Fingerprints supplied, already-authorized paths or enumerates the changed project paths. */
  async worktreeFingerprint(paths?: readonly string[]): Promise<string> {
    return this.contentFingerprint(paths ?? await this.changedProjectPaths(true));
  }

  /** Classify untracked ignores in one query, including absent paths.
   * NUL framing preserves path boundaries; Git's index keeps tracked files visible.
   */
  async ignoredUntrackedPaths(paths: readonly string[]): Promise<string[]> {
    const selected = [...new Set(paths.map(validateRepoPath))];
    if (selected.length === 0) return [];
    try {
      const result = await runGitBounded({
        root: this.root,
        args: ["check-ignore", "--stdin", "-z"],
        stdin: `${selected.join("\0")}\0`,
        max_stdout_bytes: STATUS_LIMIT
      });
      return result.stdout.split("\0").filter(Boolean);
    } catch (error) {
      // check-ignore uses exit 1 for a nonmatch; repository/config errors must
      // still fail closed. Do not use --no-index, which would hide tracked files.
      if (error instanceof RepoReaderError && error.code === "GIT_ERROR" && error.diagnostics.exit_code === 1) return [];
      throw error;
    }
  }

  private async changedProjectPaths(excludeChatgpt: boolean): Promise<string[]> {
    const paths = await this.gitStatusPaths();
    return [...new Set(paths
      .filter((path) => !excludeChatgpt || !path.startsWith(".chatgpt/")))]
      .sort((a, b) => a.localeCompare(b));
  }

  /** Reads changed paths in NUL-delimited form so Git display quoting cannot change their identity. */
  private async gitStatusPaths(): Promise<string[]> {
    const files = await this.gitStatusFiles();
    return files.flatMap((file) => [file.path, ...(file.original_path ? [file.original_path] : [])]);
  }

  private async gitStatusFiles(): Promise<StatusFile[]> {
    const output = await this.gitBytes([
      "status", "--porcelain=v1", "--untracked-files=all", "-z", "--", ".", ...delegationControlArtifactGitExcludes()
    ], STATUS_LIMIT);
    const fields = splitNulFields(output);
    const files: StatusFile[] = [];
    for (let index = 0; index < fields.length; index += 1) {
      const record = fields[index]!;
      if (record.length < 4 || record[2] !== 0x20) {
        throw new RepoReaderError("GIT_ERROR", "Could not parse NUL-delimited Git status output.");
      }
      const status = record.subarray(0, 2).toString("ascii");
      const file: StatusFile = {
        index: status[0] ?? " ",
        worktree: status[1] ?? " ",
        path: decodeGitStatusPath(record.subarray(3))
      };
      if (status.includes("R") || status.includes("C")) {
        const sourcePath = fields[index + 1];
        if (sourcePath === undefined) {
          throw new RepoReaderError("GIT_ERROR", "Git status omitted a rename source path.");
        }
        file.original_path = decodeGitStatusPath(sourcePath);
        index += 1;
      }
      if (!isDelegationControlArtifact(file.path) && !isDelegationControlArtifact(file.original_path ?? "")) {
        files.push(file);
      }
    }
    return files;
  }

  private async pathState(path: string): Promise<GitPathState> {
    const absolute = join(this.root, path);
    let exists = true;
    let kind: GitPathState["kind"] = "file";
    let contentSha: string;
    try {
      const stat = await lstat(absolute);
      if (stat.isSymbolicLink()) {
        kind = "symlink";
        contentSha = createHash("sha256").update(await readlink(absolute)).digest("hex");
      } else if (stat.isFile()) {
        contentSha = await hashFile(absolute);
      } else {
        kind = "other";
        contentSha = createHash("sha256").update(`other:${stat.mode}:${stat.size}`).digest("hex");
      }
    } catch (error) {
      if (!isNotFoundError(error)) throw error;
      exists = false;
      kind = "missing";
      contentSha = createHash("sha256").update("missing").digest("hex");
    }
    return {
      path,
      exists,
      kind,
      content_sha256: contentSha
    };
  }

  private async expandRenamePaths(paths: readonly string[]): Promise<string[]> {
    const selected = new Set(paths);
    const status = await this.status();
    return [...new Set(status.files.flatMap((entry) => {
      if (selected.has(entry.path) || (entry.original_path && selected.has(entry.original_path))) {
        return [entry.original_path, entry.path].filter((path): path is string => Boolean(path));
      }
      return selected.has(entry.path) ? [entry.path] : [];
    }).concat([...selected]))].sort((left, right) => left.localeCompare(right));
  }

  private async assertDiffPathsetAllowed(
    options: { base?: string; compare?: string; staged?: boolean },
    requestedPaths: readonly string[] | undefined,
    sandbox: PathSandbox
  ): Promise<void> {
    if (requestedPaths?.length === 0) return;
    const paths: string[] = [];
    if (options.base && options.compare) {
      const mergeBase = (await this.gitText(["merge-base", options.base, options.compare], SMALL_GIT_LIMIT)).trim();
      paths.push(...await this.treePaths(mergeBase, requestedPaths));
      paths.push(...await this.treePaths(options.compare, requestedPaths));
    } else if (options.base) {
      paths.push(...await this.treePaths(options.base, requestedPaths));
      paths.push(...await this.indexPaths(requestedPaths));
    } else if (options.staged) {
      paths.push(...await this.treePaths("HEAD", requestedPaths));
      paths.push(...await this.indexPaths(requestedPaths));
    } else {
      paths.push(...await this.indexPaths(requestedPaths));
    }
    for (const path of new Set(paths)) await this.assertDiffPathAllowed(path, sandbox);
  }

  private async assertDiffPathAllowed(path: string, sandbox: PathSandbox): Promise<void> {
    const parent = dirname(path);
    if (parent !== ".") await sandbox.assertPathAllowed(parent);
    try {
      const stat = await lstat(join(this.root, path));
      if (stat.isSymbolicLink()) return;
    } catch (error) {
      if (!isNotFoundError(error)) throw error;
    }
    await sandbox.assertPathAllowed(path);
  }

  private async indexPaths(paths?: readonly string[]): Promise<string[]> {
    const args = ["ls-files", "--stage", "-z"];
    if (paths) args.push("--", ...paths);
    const fields = splitNulFields(await this.gitBytes(args, STATUS_LIMIT));
    return fields.map((entry) => {
      const separator = entry.indexOf(0x09);
      if (separator < 0) throw new RepoReaderError("GIT_ERROR", "Could not parse NUL-delimited Git index output.");
      return decodeGitStatusPath(entry.subarray(separator + 1));
    }).filter((path) => !isDelegationControlArtifact(path));
  }

  private async treePaths(treeish: string, paths?: readonly string[]): Promise<string[]> {
    const args = ["ls-tree", "-r", "-z", "--name-only", treeish];
    if (paths) args.push("--", ...paths);
    const fields = splitNulFields(await this.gitBytes(args, STATUS_LIMIT));
    return fields.map((path) => decodeGitStatusPath(path))
      .filter((path) => !isDelegationControlArtifact(path));
  }

  private async diffPathNames(
    options: { base?: string; compare?: string; staged?: boolean },
    paths?: readonly string[]
  ): Promise<{ candidatePaths: string[]; authorizedPaths: string[] }> {
    const args = this.diffArgs(options, true);
    args.push("--", ...(paths ?? [".", ...delegationControlArtifactGitExcludes()]));
    const fields = splitNulFields(await this.gitBytes(args, STATUS_LIMIT));
    const candidatePaths: string[] = [];
    const authorizedPaths: string[] = [];
    for (let index = 0; index < fields.length;) {
      const status = fields[index]!.toString("ascii");
      index += 1;
      const rename = status.startsWith("R") || status.startsWith("C");
      const sourceBytes = fields[index];
      if (!sourceBytes) throw new RepoReaderError("GIT_ERROR", "Git diff omitted a changed path.");
      const sourcePath = decodeGitStatusPath(sourceBytes);
      index += 1;
      const targetPath = rename ? fields[index] : undefined;
      if (rename && !targetPath) throw new RepoReaderError("GIT_ERROR", "Git diff omitted a rename destination.");
      const target = targetPath ? decodeGitStatusPath(targetPath) : sourcePath;
      if (targetPath) index += 1;
      if (isDelegationControlArtifact(sourcePath) || isDelegationControlArtifact(target)) continue;
      candidatePaths.push(target);
      authorizedPaths.push(sourcePath, target);
    }
    return {
      candidatePaths: [...new Set(candidatePaths)].sort((a, b) => a.localeCompare(b)),
      authorizedPaths: [...new Set(authorizedPaths)].sort((a, b) => a.localeCompare(b))
    };
  }

  private diffArgs(options: { base?: string; compare?: string; staged?: boolean; context_lines?: number }, namesOnly: boolean): string[] {
    const args = ["diff", "--find-renames"];
    if (namesOnly) args.push("--name-status", "-z");
    else args.push(`--unified=${options.context_lines ?? 3}`);
    if (options.staged) args.push("--cached");
    if (options.base && options.compare) args.push(`${options.base}...${options.compare}`);
    else if (options.base) args.push(options.base);
    return args;
  }

  private async gitText(args: string[], maxBytes: number): Promise<string> {
    const result = await runGitBounded({ root: this.root, args, max_stdout_bytes: maxBytes });
    return result.stdout;
  }

  private async gitBytes(args: string[], maxBytes: number): Promise<Buffer> {
    const result = await runGitBounded({
      root: this.root,
      args,
      max_stdout_bytes: maxBytes,
      capture_stdout_bytes: true
    });
    if (!result.stdout_bytes) {
      throw new RepoReaderError("GIT_ERROR", "Git path output was not captured as bytes.");
    }
    return result.stdout_bytes;
  }

}

async function hashFile(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(path);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}


type StatusFile = { path: string; original_path?: string; index: string; worktree: string };
type DiffFile = { path: string; original_path?: string; status?: string; hunks: string[] };

function splitNulFields(output: Buffer): Buffer[] {
  const fields: Buffer[] = [];
  let start = 0;
  while (start < output.length) {
    const end = output.indexOf(0, start);
    if (end < 0 || end === start) {
      throw new RepoReaderError("GIT_ERROR", "Git status output is not correctly NUL-delimited.");
    }
    fields.push(output.subarray(start, end));
    start = end + 1;
  }
  return fields;
}

function decodeGitStatusPath(pathBytes: Buffer): string {
  const pathWithoutDirectoryMarker = pathBytes[pathBytes.length - 1] === 0x2f
    ? pathBytes.subarray(0, pathBytes.length - 1)
    : pathBytes;
  return validateDiscoveredRepoPath(decodeDiscoveredPathBytes(pathWithoutDirectoryMarker));
}

function parseDiff(diff: string): DiffFile[] {
  const files: DiffFile[] = [];
  let current: DiffFile | undefined;
  let currentHunk: string[] = [];
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      if (current) {
        if (currentHunk.length) current.hunks.push(currentHunk.join("\n"));
        files.push(current);
      }
      const match = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
      current = { path: match?.[2] ?? "unknown", hunks: [] };
      currentHunk = [];
      continue;
    }
    if (!current) continue;
    if (line.startsWith("rename from ")) { current.original_path = line.slice(12); current.status = "renamed"; continue; }
    if (line.startsWith("rename to ")) { current.path = line.slice(10); current.status = "renamed"; continue; }
    if (line.startsWith("new file mode ")) { current.status = "added"; continue; }
    if (line.startsWith("deleted file mode ")) { current.status = "deleted"; continue; }
    if (line.startsWith("@@")) {
      current.status ??= "modified";
      if (currentHunk.length) current.hunks.push(currentHunk.join("\n"));
      currentHunk = [line];
      continue;
    }
    if (currentHunk.length) currentHunk.push(line);
  }
  if (current) {
    if (currentHunk.length) current.hunks.push(currentHunk.join("\n"));
    files.push(current);
  }
  return files;
}
