# Batch-glob and search completeness

`repo_read_many` glob expansion and `repo_search` enumerate files from the bounded repository-tree result. If the tree walk is truncated by its configured depth or entry limit, files on later tree pages are not visited. A glob or search can therefore return a partial set without indicating that more matches exist beyond the admitted tree.

Issue #9 preserves the established batch and search cursor formats, count fields, ordering, and response-truncation behavior. Continuing across tree pages or adding a tree-level continuation signal would change that compatibility surface. Pagination redesign is deferred to separate work; each scan remains bounded by the effective tree limits.
