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
