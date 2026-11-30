# Windows inheritance diagnosis

## Evidence source

The raw checkpoint observations are preserved in [windows-ntfs-inheritance-run-46234338225-node22.jsonl](windows-ntfs-inheritance-run-46234338225-node22.jsonl). The 33 records came from workflow run `46234338225`, on Windows Server 2025 Datacenter x64 with local NTFS. The corresponding Node 20 and Node 22 Windows jobs passed. The raw records include the descriptor queries, PowerShell SDDL observations, file identities, and parent ACE changes.

These records were produced by the temporary diagnostic publisher. Its diagnostic mode changed test-only security inspection and result handling, so this capture supports diagnosis and does not qualify production publication. Production qualification is covered separately by the Windows tests that invoke the normal publisher binary.

## Checkpoint observations

For the default unprotected fixture, the original file had identity `BAC00400000010000000000000000000` and descriptor control flags `0x8804`. Its DACL held three ordered `ACCESS_ALLOWED_ACE` entries, all with flags `0x00` and mask `0x001F01FF`, for SYSTEM (`S-1-5-18`), Administrators (`S-1-5-32-544`), and the runner account (`S-1-5-21-2315611937-1800655502-2561009274-500`).

Staging created a different file, identity `C0C00400000005000000000000000000`, with control flags `0x9804`, a protected DACL, and one full-access ACE for the runner account. Applying the original security metadata restored the original owner, group, ACE order, types, flags, masks, and SIDs. The control flags became `0x8C04`, adding `SE_DACL_AUTO_INHERITED` (`0x0400`).

The staged descriptor then remained stable at `0x8C04` and retained the same DACL through the pre-replacement checkpoint, replacement, closure of the original handle, closure of replacement handles, staging-directory removal, and helper exit. After replacement, the destination had the staging file identity. The two parent-ACE fixtures showed the same stability: the unprotected destination retained identity `D4C00400000004000000000000000000` and flags `0x8C04`; the protected destination retained identity `E9C00400000004000000000000000000` and flags `0x9C04`.

Before either parent change, the unprotected fixture already had an explicit Guests child ACE with flags `0x00`, mask `0x00100116`, and SID `S-1-5-32-546`. Its inherited Anonymous ACE had flags `0x10`, mask `0x001200A9`, and SID `S-1-5-7`; inherited SYSTEM, Administrators, and runner ACEs followed with flags `0x10` and mask `0x001F01FF`. The protected fixture preserved the same five ACEs and order with flags `0x00`; parent changes did not alter that destination.

The raw parent-change records show two separate Guests ACEs on the unprotected target after the parent addition: the existing explicit child ACE and a new inherited Guests ACE. Both appeared on the untouched sibling as expected. Removing the pre-existing inheritable Anonymous ACE from the parent removed that Anonymous ACE from the target and sibling; the newly added inherited Guests ACE remained. The protected target did not track either parent change, and the explicit child ACE stayed explicit. These observations come from the temporary diagnostic capture above; the production qualification fixtures separately invoke the packaged publisher binary.

## Diagnosis

The reported inherited-marker loss is not present in these tested fixtures. The native observations from `GetSecurityInfo`, `GetKernelObjectSecurity`, and `GetNamedSecurityInfo` agreed with one another. For the protected fixture, native observations listed Guests, Anonymous, SYSTEM, Administrators, and the runner ACE in that order both before and after publication. PowerShell's full SDDL returned the same ACEs in the order Anonymous, SYSTEM, Administrators, Guests, and runner at both checkpoints. This API-specific ordering difference was stable across publication. Native ACE types, flags, masks, SIDs, descriptor control flags, and file identities showed no later descriptor mutation or deferred filesystem change.

The inherited-marker discrepancy came from the PowerShell DACL-only SDDL observation. Before staging, it emitted `ID` markers for the three ACEs whose native flags were `0x00`; the native descriptor observations showed those ACEs as explicit. After security metadata was applied to staging, the DACL-only result stopped emitting those markers. The real descriptor change was the `SE_DACL_AUTO_INHERITED` control bit set while applying metadata. It was already present immediately after that operation and stayed present through helper exit. The separate protected-fixture ACE-order difference is also an inspection-view difference, not evidence of descriptor mutation or ACE loss.

The earlier temporary diagnostic findings remain valid for those fixtures. A later production-publisher run found a different descriptor shape that the current helper reports as published despite a post-exit mismatch. The current Windows qualification is blocked for that case. The `SE_DACL_AUTO_INHERITED` allowance does not permit changes to ACE inheritance flags.

## Production publisher regression

Production CI run [46268263380](https://github.com/danielbyon/gpt-repo-mcp/actions/runs/46268263380) is preserved in [windows-production-unmarked-inherited-run-46268263380.jsonl](windows-production-unmarked-inherited-run-46268263380.jsonl). It ran on Windows Server 2025 Datacenter x64, local NTFS, with Node 20.20.2 and 22.23.5. In both jobs, the publisher closed its first post-cleanup verification handle, opened a second fresh handle, read the DACL again, closed that handle, and returned `published`. Independent named-path and handle queries after helper exit observed control flags `0x8404` and all three `INHERITED_ACE` flags cleared. The second read did not establish preservation. The capture does not isolate when the change occurred.

The raw snapshots are preserved in [windows-production-unmarked-inherited-run-46265909496.jsonl](windows-production-unmarked-inherited-run-46265909496.jsonl). They came from the production publisher test on Windows Server 2025 Datacenter x64, local NTFS, with Node 20.20.2 and 22.23.5. The test uses an isolated registry under its temporary sandbox. The publisher returned `published` in both runs.

Before replacement, independent named-path and handle queries agreed on the original file identity, control flags `0x8004`, and an unprotected DACL with three ordered allow ACEs. Each ACE had `INHERITED_ACE` (`0x10`) set. The ACE types, masks, SIDs, and order were SYSTEM (`S-1-5-18`), Administrators (`S-1-5-32-544`), and the runner account (`S-1-5-21-2315611937-1800655502-2561009274-500`). PowerShell SDDL showed the same inherited markers.

After the helper exited, both query methods agreed on the replacement file identity, control flags `0x8404`, and the same three ACEs with their inheritance flags cleared to `0x00`. PowerShell SDDL also showed the change: the descriptor gained `AI`, and the ACEs no longer had `ID` markers. No ACE entry was lost or reordered, but the inheritance metadata changed. The helper's `published` result therefore did not establish preservation.

The helper closes the original, replacement, staging-file, staging-directory, and destination-parent handles before its final fresh-handle checks. Closing the destination-parent handle and adding a second descriptor read did not change this result. The production captures establish that the helper can report `published` while independent queries after helper exit observe changed ACE inheritance flags. They do not isolate when NTFS applies that change.

The older temporary diagnostic capture and the production captures answer different questions. The older capture showed no ACE loss in its protected and parent-change fixtures; its PowerShell ordering difference remained an inspection-view difference. The production fixtures demonstrate a separate unmarked inherited-DACL mismatch that the publisher did not detect after the second fresh-handle read. Windows qualification remains blocked until the approved preservation contract can be met for this case.

## Production root-cause checkpoint: run 46287919903

The Windows jobs in [workflow run 46287919903](https://github.com/danielbyon/gpt-repo-mcp/actions/runs/46287919903) ran the packaged production publisher on Windows Server 2025 Datacenter x64 with local NTFS. The runner image was `win25-vs2026`, version `20261123.321.1`; the jobs used Node `v20.20.2` and `v22.23.5`. The trace-only environment variables enabled read-only descriptor records in the production binary. They did not select the fault-injection helper or change the replacement path. The raw Node 20 and Node 22 records and their checksums are preserved in [the run 462879 trace bundles](windows-descriptor-traces-run-462879-node20/) and [the Node 22 bundle](windows-descriptor-traces-run-462879-node22/). Earlier raw captures and their findings remain unchanged.

### First observation divergence

For the unmarked inherited-DACL fixture, all three queries ran against the same original target handle before staging. In the Node 20 capture, that handle was `0xEC`, its granted access was `0x120081`, and its `FILE_ID_INFO` was `984CDB174CDAEECE:73EB130000000B000000000000000000`.

| Query | Request mask | Descriptor control flags | Ordered ACE inheritance flags |
| --- | --- | --- | --- |
| Production `GetSecurityInfo` | `0x1F7` | `0x8804` | `0, 0, 0` |
| `GetKernelObjectSecurity` owner/group/DACL query | `0x7` | `0x8004` | `0, 0, 0` |
| `GetSecurityInfo` owner/group/DACL query | `0x7` | `0x8004` | `0x10, 0x10, 0x10` |

Each ACE was an ordered allow ACE for SYSTEM (`S-1-5-18`), Administrators (`S-1-5-32-544`), and the runner account (`S-1-5-21-2315611937-1800655502-2561009274-500`), with access mask `0x001F01FF`. The independent PowerShell SDDL and named/handle observations retained the three `INHERITED_ACE` markers. The untouched sibling showed the same query-dependent result as the target.

The first difference in observations is therefore present before any staging or security-setting operation. The same `GetSecurityInfo` call returns different ACE flags when its request mask changes, and the two APIs return different ACE flags when they use the same `0x7` mask. The discrepancy depends on the API and request combination. The untouched control and independent path/handle readbacks show no evidence that inspection changed the stored descriptor.

The other source fixtures did not show this divergence. At `original-before-staging`, the production query, the independent query, the same-API `0x7` query, and external inspection agreed on ACE flags for the default fixture (`0,0,0,0,0x10,0x10,0x10`), protected fixture (`0,0,0,0,0`), mixed explicit/inherited fixture (`0,0x10,0x10,0x10,0x10`), and inherited-only fixture (`0x10,0x10,0x10,0x10`). The mismatch is isolated to the unprotected DACL without `SE_DACL_AUTO_INHERITED`.

### Descriptor mutation and replacement

The first actual descriptor change appears on the staging file after the successful `SetSecurityInfo` DACL operation. Its three ACEs have flags `0,0,0`; they remain that way immediately before replacement. The production code filters inherited ACEs by checking `INHERITED_ACE`. Because the combined source query had already returned the original inherited ACEs as explicit, the staging path treated and retained all three as explicit. The in-memory comparison reports no mismatch because both its source and staging descriptors contain that same, incomplete representation. Its `mismatchCategory: "other"` with a null mismatch is not evidence that the external DACLs match.

The `SE_DACL_AUTO_INHERITED` difference is separate. The independent source descriptor has control flags `0x8004`; the replacement reads back as `0x8404`, adding only the previously approved `0x0400` bit. That allowance does not cover the changed ACE flags and has not been widened.

The staging descriptor is already changed before replacement. The same explicit ACE flags remain immediately after replacement, after the original handle closes, after replacement and destination handles close, after staging-directory removal, and after helper exit. The helper nevertheless returns `published` with process status `0`. The destination has the staging file identity, and independent post-exit inspection still shows the three ACEs as explicit. This rules out deferred filesystem behavior as the first cause. It is an API/request representation discrepancy followed by a real staging-DACL mutation and successful replacement, not an inspection-only difference or a fixture setup error.

### Parent inheritance behavior

The corrected production fixture adds an inheritable Anonymous Logon ACE (`S-1-5-7`) to the parent. It appears as inherited on both the published file and untouched sibling, and disappears from both when removed. The fixture then converts the parent’s inherited entries to explicit entries and removes the pre-existing inheritable SYSTEM ACE. `icacls` reports successful processing, and the resulting parent SDDL contains no SYSTEM ACE.

After that removal, the untouched sibling has no SYSTEM ACE. The published target still has an explicit SYSTEM ACE (`flags: 0`), alongside inherited Administrators and runner ACEs. Its ACE list differs from the sibling. The raw trace therefore demonstrates a behavioral difference after the parent’s original SYSTEM ACE is actually removed. The fixture correction matters: `/inheritance:r` alone changes inheritance state but does not delete the SYSTEM ACE; this run also executes `/remove:g *S-1-5-18` and records the resulting parent descriptor.

The existing production matrix still covers the contrasting cases: protected DACLs do not track parent changes, mixed explicit/inherited DACLs preserve explicit child ACEs, and inherited-only DACLs track parent changes. Those cases passed in both Windows jobs. The unmarked inherited case fails the strict comparison and remains a qualification blocker.

### Separate CLI remove failure

The same Windows jobs also reproduce a different failure in `tests/connect-gpt-cli.test.ts`. In the add/list/remove/check flow, `config remove` exits `1`. Its stderr says the configuration was not saved and reports a DACL control difference from `0x9804` to `0x9C04`; stdout is empty. The registry JSON before and after is identical, and the original registration remains. The corresponding native publisher protocol result is `not-published` with helper exit `2`; the CLI test log does not retain the helper's JSON response separately. `handleRemove` returns on that persistence failure, before calling activation, so no activation request is dispatched.

This failure is distinct from the unmarked inherited-ACE case. Here the original DACL is protected, so the narrow `SE_DACL_AUTO_INHERITED` allowance does not apply. The publisher safely rejects the staged control-flag change, but ordinary removal is unavailable for this fixture until the source/staging control comparison can be satisfied. Do not widen the allowance to make this test pass.

### Evidence-supported correction and acceptance

The smallest correction supported by this run is to obtain the source owner/group/DACL through `GetSecurityInfo` with mask `0x7`, which preserved the inherited markers on the same handle. Keep required access-SACL fields in separately inspected data and fail closed if any required field cannot be read or preserved. Then use that intact source descriptor for the existing pre-replacement staging checks. This is a proposed correction to test, not a production change or qualification pass.

Acceptance still requires one of two outcomes for each descriptor class: publication whose pre-replacement checks establish preservation of owner, group, ordered ACE types, flags, masks, SIDs, and required control fields; or rejection before replacement with original contents, file identity, and access controls unchanged. Keep the ACE-marker comparison strict. The only control-bit allowance remains a clear-to-set `SE_DACL_AUTO_INHERITED` transition when the source DACL is unprotected and that bit was initially clear. The built production binary must pass independent descriptor readback and parent-addition/removal comparisons against an untouched sibling for protected, mixed, inherited-only, and unmarked fixtures. Any inability to establish the required fields before replacement is not a successful publication.

If the `0x7` source read cannot support those checks in the production path, the narrow fallback is to reject the positively identified unprotected, unmarked inherited-DACL class before replacement. That would preserve the original safely, but it would make add and remove unavailable for existing registries in that class; creation of a new registry is unaffected. This is a material Windows support restriction and needs owner adjudication before implementation. Postpublication ACL repair, rollback, another replacement API, broader metadata allowances, and additional speculative postpublication reads are not supported by this evidence.
