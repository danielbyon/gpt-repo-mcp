# Validation output manifest

These path-redacted transcripts were produced from source and test tree `b25a9658c7d098287066c9e7becc42e3d6416ec0` on 2026-11-30. The raw local transcripts and their SHA-256 values are retained in ignored task evidence; the published copies below replace the local worktree path with `<TASK_WORKTREE>`, replace the ignored coverage-config path with `<LOCAL_COVERAGE_CONFIG>`, and normalize trailing blank lines. The commands and results are summarized in [validation.md](../validation.md).

| Result | Local raw transcript SHA-256 | Published transcript SHA-256 |
|---|---|---|
| Focused semantic-review, failure-diagnose, and symbol-context suites | `44860c1ee80120476b4fed30d0856f7dff6cec94ce738ae1ad20c77b0d29b080` | `f3b61321dfb97222c8acbad4f1ae5c607c0931ea5d52c984581e92d5e6e8919e` |
| 14 affected suites with V8 coverage | `4a0e7939a78af7643694ce41c2b7fa3047f2b34bd1c56e50aa13916bb2d6c498` | `2e94ccbae22c608e3b75b4ef8ddd9685a7889a5b40a8671d7efaab4287fbb809` |
| Full repository suite | `38ffc4f849c85b4157a2ceb50175aff213ef4c878ea5ec76e39f8ccea3a0d6ac` | `7b220a399a79f3be1f409e6fc24c53df9b8a7dc0f2ce4bff51c9122df9d33686` |
| `npm run typecheck` | `c12ed439e70407420baa3b460a2ee18a88ec0acb87db687667d1337f8625e377` | `f0a5932095a3b5f08e790c01527b5e2b01cc60fb83530f3eb724839aef279f21` |
| `npm run lint` | `7c4d8eebe8a3bddc5bba6b5246e60efbbb645b9fc6e70bd2fd22d3c17892871e` | `a8a2738cba2119167e13fa088a858ede85f9ec8eba825e9cd8807468842e73fd` |
| `npm run check:public` | Final passing output; no local path was present in the raw output. | `a8b51aa4303cecdfc839dda3eb78e6ff058247882b47431b64f00cca860455d3` |
| `npm run test:issue-readiness` | `89e209f6599172778ec8630afdc1753dd4f727de6a74bc9aedb658916d5ff829` | `89e209f6599172778ec8630afdc1753dd4f727de6a74bc9aedb658916d5ff829` |
| `npm run build` | `9e7cb7308c9ae81ab597335c9286354bf40242d02f8885520e750694a151a722` | `9e7cb7308c9ae81ab597335c9286354bf40242d02f8885520e750694a151a722` |
| `actionlint .github/workflows/ci.yml` | Successful with no output. | No transcript file. |

The original local Cubic evidence manifest remains unchanged at SHA-256 `ab0efd9d419c467485d175c1b0ff4a7cdf3d4eecb7e36312b476caf86d3eab7e`.
