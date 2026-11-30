# Batch glob and search completeness

`repo_read_many` glob expansion and `repo_search` enumerate files from the bounded result returned by the repository tree walk. When that result is truncated, files on later tree pages are not visited. The current behavior can therefore return a partial set of glob matches or search results.

Issue #9 preserves the established batch and search cursor, count, ordering, and response truncation semantics. Continuing across tree pages, adding a tree-level continuation signal, or changing those response fields would alter that compatibility surface. Pagination redesign is deferred to separate work. The active tree limits still bound each scan.
