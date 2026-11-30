import { readFile } from "node:fs/promises";
import { DEFAULT_LIMITS } from "../policies/limits.js";
import { RepoReaderError } from "../runtime/errors.js";
import { FileClassifier } from "./file-classifier.js";
import { isExcludedByGlob, matchesGlob } from "./glob-service.js";
import { IgnoreEngine } from "./ignore-engine.js";
import { PathSandbox } from "./path-sandbox.js";
import { DEFAULT_REPO_TREE_LIMITS, RepoTreeService, type RepoTreeLimits } from "./repo-tree-service.js";

export type SearchOptions = {
  query: string;
  mode?: "literal" | "regex";
  include_globs?: string[];
  exclude_globs?: string[];
  context_lines?: number;
  max_results?: number;
  cursor?: string;
};

type SearchCursor = {
  offset: number;
  treeCursor?: string;
};

export class SearchService {
  private readonly ignoreEngine = new IgnoreEngine();
  private readonly classifier = new FileClassifier(this.ignoreEngine);

  constructor(
    private readonly sandbox: PathSandbox,
    private readonly treeLimits: RepoTreeLimits = DEFAULT_REPO_TREE_LIMITS
  ) {}

  async search(options: SearchOptions) {
    const maxResults = Math.min(options.max_results ?? DEFAULT_LIMITS.max_search_results, DEFAULT_LIMITS.max_search_results);
    const contextLines = Math.min(options.context_lines ?? 0, 5);
    const cursor = parseCursor(options.cursor);
    const warnings: string[] = [];
    const tree = await new RepoTreeService(this.sandbox, this.treeLimits).tree({
      include_files: true,
      respect_default_excludes: true,
      cursor: cursor.treeCursor
    });
    if (tree.truncated) warnings.push("TREE_TRUNCATED");
    const matcher = createMatcher(options);
    const matches: Array<{
      path: string;
      line: number;
      column: number;
      text: string;
      before: string[];
      after: string[];
    }> = [];
    for (const entry of tree.entries) {
      if (entry.type !== "file") {
        continue;
      }
      if (!isIncluded(entry.path, options.include_globs) || isExcludedByGlob(entry.path, options.exclude_globs)) {
        continue;
      }
      if (this.ignoreEngine.isSensitiveCandidate(entry.path)) {
        continue;
      }
      const resolved = await this.sandbox.resolve(entry.path);
      const classification = await this.classifier.classify(entry.path, resolved.absolutePath);
      if (classification.is_binary) {
        continue;
      }
      const text = await readFile(resolved.absolutePath, "utf8");
      const lines = text.split(/\r?\n/);
      lines.forEach((lineText, index) => {
        const column = matcher.column(lineText);
        if (column === undefined) {
          return;
        }
        matches.push({
          path: entry.path,
          line: index + 1,
          column,
          text: lineText,
          before: lines.slice(Math.max(0, index - contextLines), index),
          after: lines.slice(index + 1, index + 1 + contextLines)
        });
      });
    }

    matches.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.column - b.column);
    const results = matches.slice(cursor.offset, cursor.offset + maxResults);
    const nextIndex = cursor.offset + results.length;
    const hasMoreMatches = nextIndex < matches.length;
    const truncated = tree.truncated || hasMoreMatches;
    const nextCursor = hasMoreMatches
      ? cursor.treeCursor
        ? encodeCursor(cursor.treeCursor, nextIndex)
        : String(nextIndex)
      : tree.truncated && tree.next_cursor
        ? encodeCursor(tree.next_cursor, 0)
        : undefined;
    return {
      results,
      matched_count: matches.length,
      returned_count: results.length,
      truncated,
      next_cursor: nextCursor,
      warnings
    };
  }
}

function createMatcher(options: SearchOptions): { column: (line: string) => number | undefined } {
  if (options.mode === "regex") {
    try {
      const regex = new RegExp(options.query, "i");
      return {
        column: (line: string) => {
          const index = line.search(regex);
          return index >= 0 ? index + 1 : undefined;
        }
      };
    } catch {
      throw new RepoReaderError("VALIDATION_ERROR", "Invalid regex query.");
    }
  }

  const query = options.query.toLowerCase();
  return {
    column: (line: string) => {
      const index = line.toLowerCase().indexOf(query);
      return index >= 0 ? index + 1 : undefined;
    }
  };
}

function isIncluded(path: string, includeGlobs: string[] = []): boolean {
  if (includeGlobs.length === 0) {
    return true;
  }
  return includeGlobs.some((glob) => matchesGlob(path, glob));
}

function parseCursor(cursor?: string): SearchCursor {
  if (!cursor) {
    return { offset: 0 };
  }
  if (cursor.startsWith("sr2:")) {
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

/** Keeps the scanned tree page and match offset together for the next search request. */
function encodeCursor(treeCursor: string, offset: number): string {
  const payload = Buffer.from(JSON.stringify({ tree_cursor: treeCursor, offset })).toString("base64url");
  return `sr2:${payload}`;
}
