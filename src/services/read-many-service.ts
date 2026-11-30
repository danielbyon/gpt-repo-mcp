import { RootRegistry } from "./root-registry.js";
import { PathSandbox } from "./path-sandbox.js";
import { FileReader } from "./file-reader.js";
import { RepoTreeService } from "./repo-tree-service.js";
import { isExcludedByGlob, matchesGlob } from "./glob-service.js";
import { RepoReaderError, toRepoReaderError } from "../runtime/errors.js";

export type ReadManyOptions = {
  paths?: string[];
  include_globs?: string[];
  exclude_globs?: string[];
  max_files?: number;
  max_bytes_per_file?: number;
  max_total_bytes?: number;
  cursor?: string;
};

type ReadManyCursor = {
  offset: number;
  treeCursor?: string;
};

export type ReadManyResult = {
  files: Array<Awaited<ReturnType<FileReader["read"]>>>;
  skipped: Array<{ path: string; reason: string }>;
  matched_count: number;
  returned_count: number;
  truncated: boolean;
  next_cursor?: string;
};

export class ReadManyService {
  constructor(
    private readonly sandbox: PathSandbox,
    private readonly limits: RootRegistry["limits"]
  ) {}

  async readMany(options: ReadManyOptions): Promise<ReadManyResult> {
    if ((options.paths?.length ?? 0) === 0 && (options.include_globs?.length ?? 0) === 0) {
      throw new RepoReaderError("VALIDATION_ERROR", "repo_read_many requires paths or include_globs.");
    }

    const reader = new FileReader(this.sandbox, this.limits.max_bytes_per_file);
    const cursor = parseCursor(options.cursor);
    const { paths, treeTruncated, treeNextCursor } = await this.expandPaths(options, cursor.treeCursor);
    const start = cursor.offset;
    const maxFiles = Math.min(options.max_files ?? this.limits.max_files, this.limits.max_files);
    const maxTotalBytes = Math.min(options.max_total_bytes ?? this.limits.max_total_bytes, this.limits.max_total_bytes);
    const window = paths.slice(start, start + maxFiles);
    const files: ReadManyResult["files"] = [];
    const skipped: ReadManyResult["skipped"] = [];
    let totalBytes = 0;

    for (const path of window) {
      try {
        const file = await reader.read({ path, max_bytes: options.max_bytes_per_file });
        if (totalBytes + file.size_bytes > maxTotalBytes) {
          skipped.push({ path, reason: "MAX_TOTAL_BYTES_EXCEEDED" });
          continue;
        }
        totalBytes += file.size_bytes;
        files.push(file);
      } catch (error) {
        const normalized = toRepoReaderError(error);
        if (normalized.code !== "INTERNAL_ARTIFACT_BLOCKED") {
          skipped.push({ path, reason: normalized.code });
        }
      }
    }

    const nextIndex = start + window.length;
    const hasMorePaths = nextIndex < paths.length;
    const truncated = treeTruncated || hasMorePaths;
    const nextCursor = hasMorePaths
      ? cursor.treeCursor
        ? encodeCursor(cursor.treeCursor, nextIndex)
        : String(nextIndex)
      : treeTruncated && treeNextCursor
        ? encodeCursor(treeNextCursor, 0)
        : undefined;
    return {
      files,
      skipped,
      matched_count: paths.length,
      returned_count: files.length,
      truncated,
      next_cursor: nextCursor
    };
  }

  private async expandPaths(
    options: ReadManyOptions,
    treeCursor?: string
  ): Promise<{ paths: string[]; treeTruncated: boolean; treeNextCursor?: string }> {
    const requestedPaths = options.paths ?? [];
    const continuingGlobs = Boolean(treeCursor && options.include_globs?.length);
    const explicitPaths = continuingGlobs ? [] : requestedPaths;
    const globPaths: string[] = [];
    let treeTruncated = false;
    let treeNextCursor: string | undefined;
    if (options.include_globs?.length) {
      const treeService = new RepoTreeService(this.sandbox, {
        max_tree_entries: this.limits.max_tree_entries,
        max_depth: this.limits.max_depth
      });
      const tree = await treeService.tree({
        include_files: true,
        respect_default_excludes: true,
        cursor: treeCursor
      });
      globPaths.push(...(options.include_globs ?? []).flatMap((glob) =>
        tree.entries
          .filter((entry) => entry.type === "file"
            && matchesGlob(entry.path, glob)
            && (!continuingGlobs || !requestedPaths.includes(entry.path)))
          .map((entry) => entry.path)
      ));
      treeTruncated = tree.truncated;
      treeNextCursor = tree.next_cursor;
    }
    return {
      paths: [...new Set([...explicitPaths, ...globPaths])]
        .filter((path) => !isExcludedByGlob(path, options.exclude_globs))
        .sort((a, b) => explicitPaths.includes(a) && explicitPaths.includes(b) ? 0 : a.localeCompare(b)),
      treeTruncated,
      ...(treeNextCursor ? { treeNextCursor } : {})
    };
  }
}

function parseCursor(cursor?: string): ReadManyCursor {
  if (!cursor) {
    return { offset: 0 };
  }
  if (cursor.startsWith("rm2:")) {
    try {
      const parsed = JSON.parse(Buffer.from(cursor.slice(4), "base64url").toString("utf8")) as {
        tree_cursor?: unknown;
        offset?: unknown;
      };
      if (
        typeof parsed.tree_cursor === "string"
        && parsed.tree_cursor.startsWith("v2:")
        && Number.isSafeInteger(parsed.offset)
        && (parsed.offset as number) >= 0
      ) {
        return { treeCursor: parsed.tree_cursor, offset: parsed.offset as number };
      }
    } catch {
      return { offset: 0 };
    }
    return { offset: 0 };
  }
  const parsed = Number.parseInt(cursor, 10);
  return { offset: Number.isFinite(parsed) && parsed > 0 ? parsed : 0 };
}

/** Keeps a tree page position and its file offset together for the next glob read. */
function encodeCursor(treeCursor: string, offset: number): string {
  const payload = Buffer.from(JSON.stringify({ tree_cursor: treeCursor, offset })).toString("base64url");
  return `rm2:${payload}`;
}
