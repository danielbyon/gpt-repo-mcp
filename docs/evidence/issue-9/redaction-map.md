# Evidence redaction map

The original local review records contain personal filesystem paths. The public copies keep the review findings, source anchors, timestamps, and results while replacing local paths and normalizing log line endings. The original manifest remains byte-for-byte unchanged and continues to record the raw original log sizes and digests. Raw unredacted copies remain in the task's local ignored evidence directory; they are not included in the PR.

`<LOCAL_HOME>` replaces a local home-directory prefix. `<TASK_WORKTREE>` replaces the absolute Issue #9 worktree root. `<LOCAL_COVERAGE_CONFIG>` replaces the ignored local coverage-config path shown by Vitest; the measured coverage scope is listed in [validation.md](validation.md). The bootstrap note was rewritten to retain its repository, branch, baseline, and enrollment disposition while omitting absolute paths and labeling observations whose raw response was not retained. Log copies have one trailing newline and no extra blank lines.

## Bootstrap and supplementary review records

| Record | Original local SHA-256 | Published copy SHA-256 |
|---|---|---|
| `bootstrap-enrollment.local.md` | `dfe357e4b22db10da3be93a1989e864eb1b9eefd6c01c40384097740af1aa623` | `dd761ad6b3e793d897db0ad5233d74e8841dad1cb9b535c09c43c37c7792226c` |
| `reviews/correction-cubic-review.log` | `3bfa68c0120d3413f1d62e98c316cfecd2be2c172e2c046562b0a6f4f009f76c` | `08098022531a25d94fb8718afb9f9a02761b698bdacd4f99778d86a17f7a4ee5` |
| `reviews/followup-cubic-review.log` | `62b3afa03535490d2839d34e91bb0ddea58d0392e6ef9e3ef406c1db66dd7728` | `28f6140422d0700f662ff907002ad87c09024011bfc3a79abc4dc2a4d223a71b` |
| `reviews/independent-review-Eevee.md` | `e2cbdf1881b690e150b52f84ffcfcf798d0575ba7053573fd36b1de0d5e71b41` | `7747f1d09eff95760fe48ba1afea4ff40bd0b9cccb8839cedb7f83d1fa4a4565` |

## Original Cubic log copies

The left column in [the original manifest](reviews/original/original-evidence-manifest.md) remains the SHA-256 of each raw original log. The right column is the digest of the path-redacted readable copy at the same relative path.

| Published copy | SHA-256 |
|---|---|
| `reviews/original/gpt-repo-mcp-issue9-cubic-review.log` | `5aff9e3d819e5c1f4695d1fa929e93aa9bb699573dddfa758c72319699fd9124` |
| `reviews/original/gpt-repo-mcp-issue9-cubic-review-bounded.log` | `b2ca165cc63104099f094e14259ba445b8f0cc10d39a2528e206fdfa12c58767` |
| `reviews/original/gpt-repo-mcp-issue9-cubic-review-pagination.log` | `21ed9040b275a71f751a46d737a4684dc155af40456c9244bad1f5aec107e246` |
| `reviews/original/gpt-repo-mcp-issue9-cubic-final.log` | `94bb57881c0e12da3e37eeb2a6f660baccd49d2d782ec8907792348c180e0379` |
| `reviews/original/gpt-repo-mcp-issue9-cubic-findings-final.log` | `30b4531fb600e85f6b9f7f6ad4f272fe3b1c0069d7dc07771b502d001cedb85f` |
| `reviews/original/gpt-repo-mcp-issue9-cubic-search-fix.log` | `e2be8aa86dad583ed180c83aa4c67aa6a3a7e13cb6f9f801f294dce45829117c` |
| `reviews/original/gpt-repo-mcp-issue9-cubic-findings-red.log` | `cc2dabe174c01d63a7d636589bbac7305ee583156030b0ddf0c82569263f33b0` |
| `reviews/original/gpt-repo-mcp-issue9-cubic-findings-green.log` | `70b5ca37ef7583dcc592146f44a08ac2218e6453f81a1de087d5e86440489d80` |
| `reviews/original/gpt-repo-mcp-issue9-cubic-review-final.log` | `6dabb924cf9fede155fc085189f977bd4c393266f987f1eb44ed5ca8c128ebea` |
| `reviews/original/gpt-repo-mcp-issue9-cubic-review-rerun.log` | `0c79229dd05d83eeb71ce44faf5e775e46fce5cf0764e6d9a45dee8196cb662b` |
