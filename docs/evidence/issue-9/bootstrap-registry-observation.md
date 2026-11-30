# Read-only bootstrap registry check

Date: 2026-11-30

A read-only `repo_list_roots` query returned 33 approved repository roots. The list contained the canonical `gpt-repo-mcp` primary checkout and did not contain the Issue #9 task worktree `issue-9-effective-read-limits/gpt-repo-mcp`. The published record omits all absolute local paths.

This query only read the registry. It did not enroll the worktree or change the repository registry, Codex connection settings, or MCP server lifecycle. It corroborates the task's `never-enrolled` disposition; it is separate from the original bootstrap observation, whose raw response was not retained.
