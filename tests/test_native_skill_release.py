"""Exercise deterministic release preparation and fail-closed promotion guards."""
from __future__ import annotations

import base64
import contextlib
import importlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from dataclasses import replace
from unittest.mock import Mock, call, patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
release = importlib.import_module("native_skill_release")


def _native_attestation_evidence(
    target_sha: str,
    *,
    repository: str = "owner/repo",
    release_id: int = 71,
    tag: str = "v1.2.3",
    predicate_type: str = "https://in-toto.io/attestation/release/v0.2",
) -> str:
    purl = f"pkg:github/{repository}@{tag}"
    release_id_field = "releaseId" if predicate_type.endswith("/v0.1") else "databaseId"
    statement = {
        "_type": "https://in-toto.io/Statement/v1",
        "subject": [{"uri": purl, "digest": {"sha1": target_sha}}, {"name": "release-assets.zip", "digest": {"sha256": "b" * 64}}],
        "predicateType": predicate_type,
        "predicate": {
            "ownerId": "123456",
            "purl": purl,
            release_id_field: str(release_id),
            "repository": repository,
            "repositoryId": "987654321",
            "tag": tag,
        },
    }
    payload = base64.b64encode(json.dumps(statement).encode()).decode()
    return json.dumps({
        "attestation": {
            "bundle": {
                "dsseEnvelope": {
                    "payloadType": "application/vnd.in-toto+json",
                    "payload": payload,
                },
            },
        },
        "verificationResult": {
            "signature": {
                "certificate": {
                    "certificateIssuer": "CN=sigstore-intermediate,O=sigstore.dev",
                    "subjectAlternativeName": (
                        f"https://github.com/{repository}/.github/workflows/release.yml@refs/tags/{tag}"
                    ),
                    "issuer": "https://token.actions.githubusercontent.com",
                },
            },
            "verifiedTimestamps": [{
                "type": "Tlog",
                "uri": "https://rekor.sigstore.dev",
                "timestamp": "2026-12-14T12:00:00Z",
            }],
            "statement": statement,
        },
    })


def git(root: Path, *args: str) -> str:
    return subprocess.run(
        ["git", *args], cwd=root, check=True, capture_output=True, text=True,
    ).stdout.strip()


def configure_test_git(root: Path) -> None:
    """Pin line-ending and whitespace behavior inside a disposable repository."""
    empty_attributes = root / ".git" / "empty-global-attributes"
    empty_attributes.write_bytes(b"")
    git(root, "config", "core.autocrlf", "false")
    git(root, "config", "core.safecrlf", "false")
    git(root, "config", "core.attributesFile", str(empty_attributes.resolve()))
    git(root, "config", "core.whitespace",
        "blank-at-eol,blank-at-eof,space-before-tab")


class GitFixture:
    """Build a small first-parent history with a native package and catalogs."""

    def __init__(self, directory: str):
        self.root = Path(directory)
        git(self.root, "init", "-q", "-b", "main")
        configure_test_git(self.root)
        git(self.root, "config", "user.name", "Release contract test")
        git(self.root, "config", "user.email", "release-test@example.invalid")
        self.write_package("1.0.0")
        (self.root / release.CATALOG).parent.mkdir(parents=True)
        (self.root / release.CATALOG).write_text(json.dumps({
            "name": "danielbyon-gpt-repo-mcp",
            "interface": {"displayName": "GPT Repo MCP"},
            "plugins": [],
        }, indent=2) + "\n")
        (self.root / release.CLAUDE_CATALOG).parent.mkdir(parents=True)
        (self.root / release.CLAUDE_CATALOG).write_text(json.dumps({
            "name": "danielbyon-gpt-repo-mcp",
            "owner": {"name": "danielbyon"},
            "plugins": [],
        }, indent=2) + "\n")
        (self.root / "docs").mkdir()
        (self.root / "docs/PROCESS.md").write_text("policy\n")
        self.write_server_metadata("1.0.0")
        git(self.root, "add", ".")
        git(self.root, "-c", "commit.gpgsign=false", "commit", "-qm", "Initial release")
        self.initial = git(self.root, "rev-parse", "HEAD")
        git(self.root, "tag", "v1.0.0")
        (self.root / "unrelated.txt").write_text("preserve this file\n")
        git(self.root, "add", "unrelated.txt")
        git(self.root, "-c", "commit.gpgsign=false", "commit", "-qm", "Integrated content")
        self.main = git(self.root, "rev-parse", "HEAD")
        self.git = release.GitRepository(self.root)

    def write_server_metadata(self, version: str) -> None:
        (self.root / "package.json").write_text(json.dumps({
            "name": "gpt-repo-mcp", "version": version, "private": True,
        }, indent=2) + "\n")
        (self.root / "package-lock.json").write_text(json.dumps({
            "name": "gpt-repo-mcp",
            "version": version,
            "packages": {"": {"name": "gpt-repo-mcp", "version": version}},
        }, indent=2) + "\n")
        (self.root / "CHANGELOG.md").write_text("# Changelog\n")

    def write_package(self, version: str) -> None:
        package = self.root / release.PACKAGE
        package.mkdir(parents=True, exist_ok=True)
        (package / "plugin.json").write_text(json.dumps({
            "name": "gpt-repo-mcp", "version": version,
        }, indent=2) + "\n")
        for name in release.SKILLS:
            path = package / "skills" / name / "SKILL.md"
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(
                f"---\nname: {name}\ndescription: A useful Skill description\n---\n"
                f"Release SemVer: {version}\n"
                f"Canonical documentation: https://github.com/danielbyon/gpt-repo-mcp/blob/v{version}/docs/\n"
            )


class VersionAndMetadataTests(unittest.TestCase):
    def test_frontmatter_delimiters_are_complete_lines(self):
        for newline in ("\n", "\r\n"):
            with self.subTest(newline=repr(newline)):
                text = newline.join(('---', 'name: sample-skill',
                                     'description: "Before --- after"', '---', 'Instructions'))
                self.assertEqual(release._skill_frontmatter(text, "sample-skill")["description"],
                                 "Before --- after")
        for text in ("note---\ndescription: text\n---\n",
                     "---\ndescription: text\n---suffix\n"):
            with self.subTest(text=text), self.assertRaisesRegex(release.ReleaseError, "frontmatter"):
                release._skill_frontmatter(text, "sample-skill")

    def test_final_semver_parser_rejects_prereleases_and_leading_zeroes(self):
        self.assertEqual(str(release.Version.parse("1.2.3")), "1.2.3")
        for invalid in ("v1.2.3", "01.2.3", "1.02.3", "1.2.03", "1.2", "1.2.3-rc.1", "1.2.3+build"):
            with self.subTest(value=invalid), self.assertRaises(release.ReleaseError):
                release.Version.parse(invalid)
        self.assertIsNone(release.Version.from_tag("v1.2.3-rc.1"))

    def test_metadata_transform_changes_only_the_allowlisted_files(self):
        files = {f"{release.PACKAGE}/plugin.json": (
            b'{\n  "name": "gpt-repo-mcp",\n  "version": "1.0.0"\n}\n'
        )}
        for name in release.SKILLS:
            files[f"{release.PACKAGE}/skills/{name}/SKILL.md"] = (
                b"---\nname: gpt-repo-mcp\ndescription: A useful Skill description\n---\n"
                b"Release SemVer: 1.0.0\n"
                b"Canonical documentation: https://github.com/danielbyon/gpt-repo-mcp/blob/v1.0.0/docs/\n"
            )
        files["package.json"] = b'{\n  "name": "gpt-repo-mcp",\n  "version": "1.0.0"\n}\n'
        files["package-lock.json"] = (
            b'{\n  "name": "gpt-repo-mcp",\n  "version": "1.0.0",\n'
            b'  "packages": {\n    "": {\n      "name": "gpt-repo-mcp",\n'
            b'      "version": "1.0.0"\n    }\n  }\n}\n'
        )
        files["CHANGELOG.md"] = b"# Changelog\n"
        files["unrelated.txt"] = b"untouched\n"
        transformed = release.update_package_metadata(
            files, release.Version.parse("1.1.0"), "danielbyon/gpt-repo-mcp",
        )
        self.assertEqual(
            set(transformed), set(release.METADATA_PATHS) | set(release.SERVER_METADATA_PATHS))
        release.validate_package_metadata(
            transformed, release.Version.parse("1.1.0"), "danielbyon/gpt-repo-mcp",
        )
        for name in release.SKILLS:
            text = transformed[f"{release.PACKAGE}/skills/{name}/SKILL.md"].decode()
            self.assertEqual(text.count("Release SemVer: 1.1.0"), 1)
            self.assertIn("blob/v1.1.0/docs/", text)
        # Unrelated files are never touched.
        self.assertNotIn("unrelated.txt", transformed)

    def test_metadata_transform_updates_only_root_package_version_preserving_crlf(self):
        newline = b"\r\n"
        package_before = newline.join((
            b'{',
            b'  "name": "gpt-repo-mcp",',
            b'  "config": {"version": "1.0.0", "keep": true},',
            b'  "description": "keep this metadata",',
            b'  "version" :  "1.0.0"',
            b'}',
            b'',
        ))
        files = {
            f"{release.PACKAGE}/plugin.json": (
                b'{\n  "name": "gpt-repo-mcp",\n  "version": "1.0.0"\n}\n'
            ),
            "package.json": package_before,
        }
        for name in release.SKILLS:
            files[f"{release.PACKAGE}/skills/{name}/SKILL.md"] = (
                b"---\nname: gpt-repo-mcp\ndescription: A useful Skill description\n---\n"
                b"Release SemVer: 1.0.0\n"
                b"Canonical documentation: https://github.com/danielbyon/gpt-repo-mcp/blob/v1.0.0/docs/\n"
            )

        transformed = release.update_package_metadata(
            files, release.Version.parse("1.1.0"), "danielbyon/gpt-repo-mcp",
        )

        expected_package = package_before.replace(
            b'"version" :  "1.0.0"', b'"version" :  "1.1.0"',
        )
        self.assertEqual(transformed["package.json"], expected_package)
        self.assertIn(b'"config": {"version": "1.0.0", "keep": true}', expected_package)
        self.assertEqual(expected_package.count(newline), package_before.count(newline))

        leading_space_plugin = b' \t {"name":"gpt-repo-mcp","version":"1.0.0","keep":true}'
        files[f"{release.PACKAGE}/plugin.json"] = leading_space_plugin
        leading_space_result = release.update_package_metadata(
            files, release.Version.parse("1.1.0"), "danielbyon/gpt-repo-mcp",
        )
        self.assertEqual(
            leading_space_result[f"{release.PACKAGE}/plugin.json"],
            leading_space_plugin.replace(b'"version":"1.0.0"', b'"version":"1.1.0"', 1),
        )

        leading_space_package = b' \t {"name":"gpt-repo-mcp","version":"1.0.0","keep":true}'
        files["package.json"] = leading_space_package
        leading_space_result = release.update_package_metadata(
            files, release.Version.parse("1.1.0"), "danielbyon/gpt-repo-mcp",
        )
        self.assertEqual(
            leading_space_result["package.json"],
            leading_space_package.replace(b'"version":"1.0.0"', b'"version":"1.1.0"', 1),
        )

        compact_package = (
            b'{"name":"gpt-repo-mcp","version":"1.0.0",'
            b'"config":{"version":"keep"},"description":"keep"}'
        )
        files["package.json"] = compact_package
        compact_transformed = release.update_package_metadata(
            files,
            release.Version.parse("1.1.1"),
            "danielbyon/gpt-repo-mcp",
        )
        self.assertEqual(
            compact_transformed["package.json"],
            compact_package.replace(b'"version":"1.0.0"', b'"version":"1.1.1"', 1),
        )

    def test_package_metadata_requires_a_nonblank_skill_description(self):
        manifest_path = f"{release.PACKAGE}/plugin.json"
        skill_path = f"{release.PACKAGE}/skills/{release.SKILLS[0]}/SKILL.md"
        manifest = b'{"name":"gpt-repo-mcp","version":"1.1.0"}\n'

        for label, description, accepted in (
            ("nonblank", "A useful description", True),
            ("empty", '""', False),
            ("whitespace only", '"   "', False),
        ):
            with self.subTest(description=label):
                files = {
                    manifest_path: manifest,
                    skill_path: (
                        "---\nname: gpt-repo-mcp\n"
                        f"description: {description}\n"
                        "---\nRelease SemVer: 1.1.0\n"
                        "Canonical documentation: https://github.com/danielbyon/gpt-repo-mcp/blob/v1.1.0/docs/\n"
                    ).encode(),
                }
                if accepted:
                    release.validate_package_metadata(
                        files, release.Version.parse("1.1.0"),
                        "danielbyon/gpt-repo-mcp",
                    )
                else:
                    with self.assertRaisesRegex(release.ReleaseError, "description must be nonblank"):
                        release.validate_package_metadata(
                            files, release.Version.parse("1.1.0"),
                            "danielbyon/gpt-repo-mcp",
                        )

    def test_unreleased_semver_suffix_preserves_lf_and_crlf_lines(self):
        for newline in (b"\n", b"\r\n"):
            with self.subTest(newline=repr(newline)):
                files = {
                    f"{release.PACKAGE}/plugin.json": (
                        b'{\n  "name": "gpt-repo-mcp",\n'
                        b'  "version": "1.0.0"\n}\n'
                    ),
                }
                for name in release.SKILLS:
                    files[f"{release.PACKAGE}/skills/{name}/SKILL.md"] = (
                        b"Release SemVer: 1.0.0 (unreleased)" + newline
                        + b"Notes (keep this line)" + newline
                        + b"Canonical documentation: https://github.com/danielbyon/gpt-repo-mcp/blob/v1.0.0/docs/"
                        + newline
                    )
                transformed = release.update_package_metadata(
                    files, release.Version.parse("1.1.0"), "danielbyon/gpt-repo-mcp",
                )
                skill_path = f"{release.PACKAGE}/skills/{release.SKILLS[0]}/SKILL.md"
                self.assertIn(b"Release SemVer: 1.1.0" + newline, transformed[skill_path])
                self.assertIn(b"Notes (keep this line)" + newline, transformed[skill_path])

    def test_unreleased_semver_suffix_cannot_consume_a_following_line(self):
        files = {
            f"{release.PACKAGE}/plugin.json": (
                b'{\n  "name": "gpt-repo-mcp",\n'
                b'  "version": "1.0.0"\n}\n'
            ),
        }
        for name in release.SKILLS:
            files[f"{release.PACKAGE}/skills/{name}/SKILL.md"] = (
                b"Release SemVer: 1.0.0\n"
                b"Canonical documentation: https://github.com/danielbyon/gpt-repo-mcp/blob/v1.0.0/docs/\n"
            )
        skill_path = f"{release.PACKAGE}/skills/{release.SKILLS[0]}/SKILL.md"
        files[skill_path] = (
            b"Release SemVer: 1.0.0 (unreleased\r\n"
            b"Notes (keep this)\r\n"
            b"Canonical documentation: https://github.com/danielbyon/gpt-repo-mcp/blob/v1.0.0/docs/\r\n"
        )
        with self.assertRaisesRegex(release.ReleaseError, "one active SemVer declaration"):
            release.update_package_metadata(
                files, release.Version.parse("1.1.0"), "danielbyon/gpt-repo-mcp",
            )

    def test_metadata_transform_rejects_duplicate_fields_and_missing_skill_files(self):
        skill_path = f"{release.PACKAGE}/skills/{release.SKILLS[0]}/SKILL.md"
        good_skill = (
            b"Release SemVer: 1.0.0\n"
            b"Canonical documentation: https://github.com/danielbyon/gpt-repo-mcp/blob/v1.0.0/docs/\n"
        )
        # Duplicate version fields on separate lines so the transform exercises
        # multiple replacements rather than failing on the first line.
        files = {path: good_skill for path in release.METADATA_PATHS}
        files[f"{release.PACKAGE}/plugin.json"] = (
            b'{\n  "name": "gpt-repo-mcp",\n'
            b'  "version": "1.0.0",\n'
            b'  "version": "1.0.0"\n}\n'
        )
        with self.assertRaisesRegex(release.ReleaseError, "duplicate JSON keys"):
            release.update_package_metadata(
                files, release.Version.parse("1.1.0"), "danielbyon/gpt-repo-mcp",
            )
        # A known-good manifest with one Skill file removed reaches the missing
        # file guard rather than failing an earlier version-field check.
        files = {path: good_skill for path in release.METADATA_PATHS}
        files[f"{release.PACKAGE}/plugin.json"] = (
            b'{\n  "name": "gpt-repo-mcp",\n  "version": "1.0.0"\n}\n'
        )
        del files[skill_path]
        with self.assertRaisesRegex(release.ReleaseError, "Source is missing"):
            release.update_package_metadata(
                files, release.Version.parse("1.1.0"), "danielbyon/gpt-repo-mcp",
            )

    def test_metadata_transform_rejects_duplicate_dated_and_undated_changelog_headings(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = GitFixture(directory)
            files = {
                path: fixture.git.show(fixture.main, path)
                for path in sorted(set(release.METADATA_PATHS) | set(release.SERVER_METADATA_PATHS))
            }
            for newline in (b"\n", b"\r\n"):
                for date_suffix in (b"", b" - 2026-07-31"):
                    with self.subTest(newline=repr(newline), date_suffix=date_suffix):
                        candidate = dict(files)
                        candidate["CHANGELOG.md"] = (
                            b"# Changelog" + newline + newline
                            + b"## [1.1.0]" + date_suffix + newline + newline
                            + b"## [Unreleased]" + newline
                        )
                        with self.assertRaisesRegex(
                            release.ReleaseError, "already contains the release heading",
                        ):
                            release.update_package_metadata(
                                candidate, release.Version.parse("1.1.0"),
                                "danielbyon/gpt-repo-mcp",
                            )

    def test_metadata_transform_preserves_other_dated_changelog_heading_bytes(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = GitFixture(directory)
            files = {
                path: fixture.git.show(fixture.main, path)
                for path in sorted(set(release.METADATA_PATHS) | set(release.SERVER_METADATA_PATHS))
            }
            for newline in (b"\n", b"\r\n"):
                with self.subTest(newline=repr(newline)):
                    candidate = dict(files)
                    old_heading = b"## [1.0.0] - 2026-07-31" + newline
                    candidate["CHANGELOG.md"] = (
                        b"# Changelog" + newline + newline + old_heading + newline
                        + b"Existing release notes." + newline
                    )

                    transformed = release.update_package_metadata(
                        candidate, release.Version.parse("1.1.0"),
                        "danielbyon/gpt-repo-mcp",
                    )

                    changelog = transformed["CHANGELOG.md"]
                    self.assertIn(old_heading, changelog)
                    self.assertEqual(changelog.count(old_heading), 1)
                    self.assertIn(b"## [1.1.0]" + newline, changelog)

    def test_committed_crlf_lockfile_diff_check_is_scoped_to_that_file(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            git(root, "init", "-q", "-b", "main")
            configure_test_git(root)
            git(root, "config", "user.name", "Release contract test")
            git(root, "config", "user.email", "release-test@example.invalid")
            lockfile = root / "package-lock.json"
            lockfile.write_bytes(b'{\r\n  "version": "1.0.0"\r\n}\r\n')
            nested_lockfile = root / "nested" / "package-lock.json"
            nested_lockfile.parent.mkdir()
            nested_lockfile.write_bytes(b'{\r\n  "version": "1.0.0"\r\n}\r\n')
            git(root, "add", "package-lock.json")
            git(root, "add", "nested/package-lock.json")
            git(root, "-c", "commit.gpgsign=false", "commit", "-qm", "CRLF lockfile baseline")
            base = git(root, "rev-parse", "HEAD")
            self.assertEqual(
                release.GitRepository(root).show(base, "package-lock.json"),
                b'{\r\n  "version": "1.0.0"\r\n}\r\n',
            )

            lockfile.write_bytes(b'{\r\n  "version": "1.0.1"\r\n}\r\n')
            git(root, "add", "package-lock.json")
            git(root, "-c", "commit.gpgsign=false", "commit", "-qm", "Change lockfile version")
            self.assertEqual(
                release.GitRepository(root).show("HEAD", "package-lock.json"),
                b'{\r\n  "version": "1.0.1"\r\n}\r\n',
            )
            unscoped = subprocess.run(
                ["git", "diff", "--check", base, "HEAD"], cwd=root,
                capture_output=True, text=True, check=False,
            )
            self.assertNotEqual(unscoped.returncode, 0)
            self.assertIn("package-lock.json", unscoped.stdout)

            (root / ".gitattributes").write_bytes((ROOT / ".gitattributes").read_bytes())
            git(root, "add", ".gitattributes")
            git(root, "-c", "commit.gpgsign=false", "commit", "-qm", "Scope CRLF whitespace rule")
            scoped = subprocess.run(
                ["git", "diff", "--check", base, "HEAD"], cwd=root,
                capture_output=True, text=True, check=False,
            )
            self.assertEqual(scoped.returncode, 0, scoped.stdout + scoped.stderr)

            nested_lockfile.write_bytes(b'{\r\n  "version": "1.0.1"\r\n}\r\n')
            git(root, "add", "nested/package-lock.json")
            git(root, "-c", "commit.gpgsign=false", "commit", "-qm", "Change nested lockfile version")
            nested_check = subprocess.run(
                ["git", "diff", "--check", "HEAD^", "HEAD"], cwd=root,
                capture_output=True, text=True, check=False,
            )
            self.assertNotEqual(nested_check.returncode, 0)
            self.assertIn("nested/package-lock.json:2: trailing whitespace", nested_check.stdout)

            (root / "ordinary.txt").write_text("bad \n", encoding="utf-8")
            git(root, "add", "ordinary.txt")
            git(root, "-c", "commit.gpgsign=false", "commit", "-qm", "Add unrelated trailing whitespace")
            other_file = subprocess.run(
                ["git", "diff", "--check", "HEAD^", "HEAD"], cwd=root,
                capture_output=True, text=True, check=False,
            )
            self.assertNotEqual(other_file.returncode, 0)
            self.assertIn("ordinary.txt:1: trailing whitespace", other_file.stdout)

    def test_metadata_transform_rejects_conflicting_duplicate_manifest_versions(self):
        good_skill = (
            b"Release SemVer: 1.0.0\n"
            b"Canonical documentation: https://github.com/danielbyon/gpt-repo-mcp/blob/v1.0.0/docs/\n"
        )
        plugin_path = f"{release.PACKAGE}/plugin.json"
        manifests = {
            plugin_path: (
                b'{\n  "name": "gpt-repo-mcp",\n'
                b'  "version": "0.9.0",\n'
                b'  "version": "1.0.0"\n}\n'
            ),
            "package.json": (
                b'{\n  "name": "gpt-repo-mcp",\n'
                b'  "version": "0.9.0",\n'
                b'  "version": "1.0.0"\n}\n'
            ),
        }
        for manifest_path, manifest in manifests.items():
            with self.subTest(manifest=manifest_path):
                files = {path: good_skill for path in release.METADATA_PATHS}
                files[plugin_path] = (
                    b'{\n  "name": "gpt-repo-mcp",\n  "version": "1.0.0"\n}\n'
                )
                files["package.json"] = (
                    b'{\n  "name": "gpt-repo-mcp",\n  "version": "1.0.0"\n}\n'
                )
                files[manifest_path] = manifest
                with self.assertRaisesRegex(release.ReleaseError, "duplicate JSON keys"):
                    release.update_package_metadata(
                        files, release.Version.parse("1.1.0"), "danielbyon/gpt-repo-mcp",
                    )


class GitLineageTests(unittest.TestCase):
    def test_candidate_and_bridge_have_exact_source_and_base_lineage(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = GitFixture(directory)
            prepared = release.prepare_revisions(
                fixture.git, fixture.initial, fixture.main, "1.1.0",
                "danielbyon/gpt-repo-mcp",
            )
            for change in ({"candidate_sha": fixture.initial}, {"bridge_sha": fixture.main},
                           {"candidate_tree": prepared.base_tree}, {"bridge_tree": prepared.source_tree}):
                with self.subTest(change=change), self.assertRaises(release.ReleaseError):
                    release.validate_prepared_lineage(
                        fixture.git, replace(prepared, **change), release.Version.parse("1.1.0"),
                        "danielbyon/gpt-repo-mcp")
            self.assertEqual(fixture.git.parents(prepared.candidate_sha), [fixture.initial])
            self.assertEqual(
                fixture.git.parents(prepared.bridge_sha),
                [prepared.candidate_sha, fixture.main],
            )
            self.assertEqual(prepared.previous_tag, "v1.0.0")
            self.assertEqual(
                fixture.git.run("diff", "--name-only", fixture.initial, prepared.candidate_sha).splitlines(),
                sorted(set(release.METADATA_PATHS) | set(release.SERVER_METADATA_PATHS)),
            )
            self.assertEqual(
                fixture.git.run("diff", "--name-only", fixture.main, prepared.bridge_sha).splitlines(),
                sorted(set(release.METADATA_PATHS) | set(release.SERVER_METADATA_PATHS)),
            )
            self.assertEqual(
                fixture.git.show(prepared.bridge_sha, "unrelated.txt"),
                b"preserve this file\n",
            )

    def test_prepare_revisions_preserves_crlf_metadata_and_changelog_style(self):
        for newline in (b"\n", b"\r\n"):
            with self.subTest(newline=newline), tempfile.TemporaryDirectory() as directory:
                fixture = GitFixture(directory)
                manifest_path = fixture.root / release.PACKAGE / "plugin.json"
                manifest_path.write_bytes((json.dumps({
                    "name": "gpt-repo-mcp",
                    "version": "1.0.0",
                    "description": "A following field keeps the version comma-terminated.",
                }, indent=2) + "\n").encode("utf-8"))
                (fixture.root / ".gitattributes").write_bytes(
                    (ROOT / ".gitattributes").read_bytes()
                )
                git(fixture.root, "add", ".gitattributes",
                    manifest_path.relative_to(fixture.root).as_posix())
                git(fixture.root, "-c", "commit.gpgsign=false", "commit", "-qm",
                    "Install metadata shape and line-ending rules")
                fixture.main = git(fixture.root, "rev-parse", "HEAD")
                paths = sorted(set(release.METADATA_PATHS) | set(release.SERVER_METADATA_PATHS))
                manifest_name = f"{release.PACKAGE}/plugin.json"
                files = {
                    path: fixture.git.show(fixture.main, path).replace(b"\r\n", b"\n").replace(b"\n", newline)
                    for path in paths
                }
                original_manifest = files[manifest_name]
                original_root_package = files["package.json"]
                self.assertIn(b'"version": "1.0.0",' + newline, original_manifest)
                files["CHANGELOG.md"] = (
                    b"# Changelog" + newline + newline
                    + b"## [1.0.0]" + newline + newline
                    + b"Existing release notes." + newline
                )

                source_tree = fixture.git.write_tree(fixture.main, files)
                source = fixture.git.commit_tree(
                    source_tree, [fixture.main], "Metadata source",
                )
                base = fixture.git.commit_tree(source_tree, [source], "Advance protected base")

                prepared = release.prepare_revisions(
                    fixture.git, source, base, "1.1.0", "danielbyon/gpt-repo-mcp",
                )
                candidate = {
                    path: fixture.git.show(prepared.candidate_sha, path)
                    for path in paths
                }
                release.validate_package_metadata(
                    candidate, release.Version.parse("1.1.0"), "danielbyon/gpt-repo-mcp",
                )

                manifest = candidate[manifest_name]
                expected_manifest = original_manifest.replace(
                    b'"version": "1.0.0"', b'"version": "1.1.0"', 1,
                )
                self.assertEqual(manifest, expected_manifest)
                self.assertIn(b'"version": "1.1.0",' + newline, manifest)
                root_package = candidate["package.json"]
                expected_root_package = original_root_package.replace(
                    b'"version": "1.0.0"', b'"version": "1.1.0"', 1,
                )
                self.assertEqual(root_package, expected_root_package)
                self.assertIn(b'"version": "1.1.0",' + newline, root_package)
                opposite_newline = b"\r\n" if newline == b"\n" else b"\n"
                for skill in release.SKILLS:
                    content = candidate[f"{release.PACKAGE}/skills/{skill}/SKILL.md"]
                    self.assertIn(b"Release SemVer: 1.1.0" + newline, content)
                    self.assertNotIn(b"Release SemVer: 1.1.0" + opposite_newline, content)
                changelog = candidate["CHANGELOG.md"]
                self.assertIn(b"## [1.1.0]" + newline, changelog)
                self.assertNotIn(b"## [1.1.0]" + opposite_newline, changelog)
                lockfile = candidate["package-lock.json"]
                self.assertIn(b'"version": "1.1.0"' + newline, lockfile)
                self.assertNotIn(b'"version": "1.1.0"' + opposite_newline, lockfile)

                bridge = {
                    path: fixture.git.show(prepared.bridge_sha, path)
                    for path in paths
                }
                self.assertEqual(
                    set(fixture.git.run(
                        "diff", "--name-only", base, prepared.bridge_sha,
                    ).splitlines()),
                    set(paths),
                )
                for path, content in bridge.items():
                    self.assertIn(newline, content, path)
                    if newline == b"\r\n":
                        self.assertNotIn(b"\n", content.replace(b"\r\n", b""), path)
                    else:
                        self.assertNotIn(b"\r", content, path)
                bridge_check = fixture.git.runner.run(
                    ["git", "diff", "--check", base, prepared.bridge_sha],
                    cwd=fixture.root, check=False,
                )
                self.assertEqual(
                    bridge_check.returncode, 0,
                    bridge_check.stdout + bridge_check.stderr,
                )

                heading = b"## [1.1.0]" + newline
                changed_changelog = bridge["CHANGELOG.md"].replace(
                    heading, b"## [1.1.0] " + newline, 1,
                )
                bad_tree = fixture.git.write_tree(base, {"CHANGELOG.md": changed_changelog})
                bad_bridge = fixture.git.commit_tree(bad_tree, [base], "Whitespace regression")
                metadata_whitespace = fixture.git.runner.run(
                    ["git", "diff", "--check", base, bad_bridge],
                    cwd=fixture.root, check=False,
                )
                self.assertNotEqual(metadata_whitespace.returncode, 0)
                self.assertIn("CHANGELOG.md", metadata_whitespace.stdout)
                self.assertIn("trailing whitespace", metadata_whitespace.stdout)

                bad_tree = fixture.git.write_tree(prepared.bridge_sha, {"ordinary.txt": b"bad \n"})
                bad_bridge = fixture.git.commit_tree(
                    bad_tree, [prepared.bridge_sha], "Unrelated whitespace regression",
                )
                unrelated_whitespace = fixture.git.runner.run(
                    ["git", "diff", "--check", base, bad_bridge],
                    cwd=fixture.root, check=False,
                )
                self.assertNotEqual(unrelated_whitespace.returncode, 0)
                self.assertIn("ordinary.txt", unrelated_whitespace.stdout)
                for path in paths:
                    self.assertNotIn(f"{path}:", unrelated_whitespace.stdout)

    def test_recorded_source_and_base_trees_must_match_their_commit_identities(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = GitFixture(directory)
            prepared = release.prepare_revisions(
                fixture.git, fixture.initial, fixture.main, "1.1.0",
                "danielbyon/gpt-repo-mcp",
            )
            version = release.Version.parse("1.1.0")
            for changed in (
                replace(prepared, source_tree="0" * 40),
                replace(prepared, base_tree="0" * 40),
            ):
                with self.subTest(source_tree=changed.source_tree, base_tree=changed.base_tree):
                    with self.assertRaisesRegex(release.ReleaseError, "source or protected-base tree"):
                        release.validate_prepared_lineage(
                            fixture.git, changed, version,
                            "danielbyon/gpt-repo-mcp",
                        )

    def test_refresh_bridge_preserves_candidate_and_uses_new_protected_base(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = GitFixture(directory)
            prepared = release.prepare_revisions(
                fixture.git, fixture.initial, fixture.main, "1.1.0",
                "danielbyon/gpt-repo-mcp",
            )
            (fixture.root / "later.txt").write_text("later main change\n")
            git(fixture.root, "add", "later.txt")
            git(fixture.root, "-c", "commit.gpgsign=false", "commit", "-qm", "Later main change")
            newer_base = git(fixture.root, "rev-parse", "HEAD")
            refreshed = release.rebuild_bridge(
                fixture.git, prepared, newer_base, release.Version.parse("1.1.0"),
                "danielbyon/gpt-repo-mcp",
            )
            self.assertEqual(refreshed.candidate_sha, prepared.candidate_sha)
            self.assertEqual(fixture.git.parents(refreshed.bridge_sha), [prepared.candidate_sha, newer_base])
            self.assertEqual(fixture.git.show(refreshed.bridge_sha, "later.txt"), b"later main change\n")

    def test_bridge_tampering_and_non_first_parent_sources_are_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = GitFixture(directory)
            prepared = release.prepare_revisions(
                fixture.git, fixture.initial, fixture.main, "1.1.0",
                "danielbyon/gpt-repo-mcp",
            )
            tree = fixture.git.write_tree(prepared.base_sha, {
                **{path: fixture.git.show(prepared.bridge_sha, path)
                   for path in release.METADATA_PATHS},
                "unauthorized.txt": b"unapproved\n",
            })
            changed = fixture.git.commit_tree(
                tree, [prepared.candidate_sha, prepared.base_sha], "tampered bridge",
            )
            tampered = release.PreparedRevision(
                prepared.source_sha, prepared.source_tree,
                prepared.candidate_sha, prepared.candidate_tree,
                changed, tree, prepared.base_sha, prepared.base_tree, prepared.previous_tag,
            )
            with self.assertRaisesRegex(release.ReleaseError, "outside"):
                release.validate_prepared_lineage(
                    fixture.git, tampered, release.Version.parse("1.1.0"),
                    "danielbyon/gpt-repo-mcp",
                )
            with self.assertRaisesRegex(release.ReleaseError, "first-parent"):
                release.prepare_revisions(
                    fixture.git, prepared.candidate_sha, fixture.main, "1.2.0",
                    "danielbyon/gpt-repo-mcp",
                )


class AuthorizationAndProtectionTests(unittest.TestCase):
    def setUp(self):
        self.ruleset = {
            "id": 1,
            "enforcement": "active",
            "created_at": "2025-12-01T00:00:00Z",
            "updated_at": "2025-12-01T00:00:00Z",
            "conditions": {"ref_name": {"include": ["~DEFAULT_BRANCH"], "exclude": []}},
            "bypass_actors": [],
            "rules": [
                {"type": "required_status_checks", "parameters": {
                    "strict_required_status_checks_policy": True,
                    "required_status_checks": [{"context": "Node 26.x / Release candidate validation"}],
                }},
                {"type": "pull_request", "parameters": {
                    "allowed_merge_methods": ["merge"],
                    "required_approving_review_count": 1,
                    "dismiss_stale_reviews_on_push": True,
                    "require_last_push_approval": True,
                }},
            ],
        }

    def test_protection_requires_active_checks_and_reviewed_merge_method(self):
        required = release.validate_protection([self.ruleset], "main", "main")
        self.assertEqual(required, ["Node 26.x / Release candidate validation"])
        for mutate in (
            lambda item: item["rules"][0]["parameters"].update(strict_required_status_checks_policy=False),
            lambda item: item["rules"][1]["parameters"].update(allowed_merge_methods=["squash"]),
            lambda item: item["rules"][1]["parameters"].update(required_approving_review_count=0),
            lambda item: item["rules"][1]["parameters"].update(dismiss_stale_reviews_on_push=False),
            lambda item: item["rules"][1]["parameters"].update(require_last_push_approval=False),
        ):
            invalid = json.loads(json.dumps(self.ruleset))
            mutate(invalid)
            with self.subTest(invalid=invalid), self.assertRaises(release.ReleaseError):
                release.validate_protection([invalid], "main", "main")
        self.assertFalse(release.ruleset_targets_branch(self.ruleset, "release", "main"))

    def test_historical_protection_requires_an_explicit_empty_bypass_list(self):
        for mutate in (
            lambda item: item.update(bypass_actors=None),
            lambda item: item.update(bypass_actors=[{"actor_id": 1}]),
            lambda item: item.pop("bypass_actors"),
        ):
            invalid = json.loads(json.dumps(self.ruleset))
            mutate(invalid)
            with self.subTest(invalid=invalid), self.assertRaises(release.ReleaseError):
                release.validate_protection(
                    [invalid], "main", "main", require_no_bypass_actors=True,
                )

    def test_source_protection_requires_verifiable_unchanged_ruleset(self):
        for changes in (
            {"bypass_actors": None},
            {"created_at": "2026-01-03T00:00:00Z"},
            {"updated_at": "2026-01-03T00:00:00Z"},
            {"created_at": None},
        ):
            invalid = json.loads(json.dumps(self.ruleset))
            invalid.update(changes)
            with self.subTest(changes=changes), self.assertRaises(release.ReleaseError):
                release.validate_protection(
                    [invalid], "main", "main", merged_at="2026-01-02T00:00:00Z",
                    require_no_bypass_actors=True,
                )

        with self.assertRaisesRegex(release.ReleaseError, "protection timestamp"):
            release.validate_protection(
                [self.ruleset], "main", "main", merged_at="2026-01-02",
            )

    def test_zero_approval_protection_matches_the_current_ruleset_shape(self):
        ruleset = json.loads(json.dumps(self.ruleset))
        ruleset["conditions"]["ref_name"] = {
            "include": ["refs/heads/main"], "exclude": [],
        }
        ruleset["bypass_actors"] = []
        ruleset["rules"][0]["parameters"].update(
            required_status_checks=[
                {"context": name, "integration_id": 15368}
                for name in (
                    "Node 26.x",
                    "Windows local IPC and cancellation / Node 26.x",
                    "macOS configuration IPC / Node 26.x",
                    "Node 26.x / Release candidate validation",
                    "Node 26.x / Skill release controller",
                )
            ],
        )
        ruleset["rules"][1]["parameters"].update(
            allowed_merge_methods=["merge", "squash", "rebase"],
            required_approving_review_count=0,
            dismiss_stale_reviews_on_push=False,
            require_last_push_approval=False,
            require_code_owner_review=False,
            required_reviewers=[],
            require_extra_approval_for_unattributed_changes=True,
        )
        expected = sorted(
            item["context"] for item in ruleset["rules"][0]["parameters"]["required_status_checks"]
        )
        self.assertEqual(
            release.validate_protection(
                [ruleset], "main", "main", require_no_bypass_actors=True,
                require_native_approval=False,
            ),
            expected,
        )
        for integration_id in ("missing", None, 15369):
            invalid = json.loads(json.dumps(ruleset))
            configured = invalid["rules"][0]["parameters"]["required_status_checks"][0]
            if integration_id == "missing":
                configured.pop("integration_id")
            else:
                configured["integration_id"] = integration_id
            with self.subTest(integration_id=integration_id), self.assertRaisesRegex(
                    release.ReleaseError, "integration ID"):
                release.validate_protection(
                    [invalid], "main", "main", require_no_bypass_actors=True,
                    require_native_approval=False,
                )
        for context_change in ("missing", "extra"):
            invalid = json.loads(json.dumps(ruleset))
            configured_checks = invalid["rules"][0]["parameters"]["required_status_checks"]
            if context_change == "missing":
                configured_checks.pop()
            else:
                configured_checks.append({"context": "Unapproved extra check", "integration_id": 15368})
            with self.subTest(context_change=context_change), self.assertRaisesRegex(
                    release.ReleaseError, "exact approved main CI contexts"):
                release.validate_protection(
                    [invalid], "main", "main", require_no_bypass_actors=True,
                    require_native_approval=False,
                )
        for changes in (
            {"required_approving_review_count": 1},
            {"require_last_push_approval": True},
            {"dismiss_stale_reviews_on_push": True},
            {"require_code_owner_review": True},
            {"required_reviewers": [{"id": 21}]},
            {"allowed_merge_methods": ["squash", "rebase"]},
        ):
            invalid = json.loads(json.dumps(ruleset))
            invalid["rules"][1]["parameters"].update(changes)
            with self.subTest(changes=changes), self.assertRaises(release.ReleaseError):
                release.validate_protection(
                    [invalid], "main", "main", require_no_bypass_actors=True,
                    require_native_approval=False,
                )
        bypassed = json.loads(json.dumps(ruleset))
        bypassed["bypass_actors"] = [{"actor_id": release.OWNER_ID}]
        with self.assertRaisesRegex(release.ReleaseError, "bypass authority"):
            release.validate_protection(
                [bypassed], "main", "main", require_no_bypass_actors=True,
                require_native_approval=False,
            )

    def test_zero_approval_merge_methods_are_intersected_independent_of_order(self):
        contexts = sorted(release.PROTECTED_MAIN_REQUIRED_CHECKS)

        def ruleset(ruleset_id, merge_methods):
            item = json.loads(json.dumps(self.ruleset))
            item["id"] = ruleset_id
            item["conditions"]["ref_name"] = {
                "include": ["refs/heads/main"], "exclude": [],
            }
            item["bypass_actors"] = []
            item["rules"][0]["parameters"]["required_status_checks"] = [
                {"context": context, "integration_id": 15368} for context in contexts
            ]
            item["rules"][1]["parameters"].update(
                allowed_merge_methods=merge_methods,
                required_approving_review_count=0,
                dismiss_stale_reviews_on_push=False,
                require_last_push_approval=False,
                require_code_owner_review=False,
                required_reviewers=[],
            )
            return item

        allows_merge = ruleset(1, ["merge", "squash"])
        also_allows_merge = ruleset(2, ["merge", "rebase"])
        expected = sorted(contexts)
        for ordered in ([allows_merge, also_allows_merge], [also_allows_merge, allows_merge]):
            with self.subTest(ordered=[item["id"] for item in ordered]):
                self.assertEqual(
                    release.validate_protection(
                        ordered, "main", "main", require_no_bypass_actors=True,
                        require_native_approval=False,
                    ),
                    expected,
                )

        disallows_merge = ruleset(3, ["squash", "rebase"])
        for ordered in ([allows_merge, disallows_merge], [disallows_merge, allows_merge]):
            with self.subTest(ordered=[item["id"] for item in ordered]):
                with self.assertRaisesRegex(release.ReleaseError, "merge commits"):
                    release.validate_protection(
                        ordered, "main", "main", require_no_bypass_actors=True,
                        require_native_approval=False,
                    )

    def test_reviewed_legacy_rules_keep_their_existing_merge_method_behavior(self):
        allows_merge = json.loads(json.dumps(self.ruleset))
        disallows_merge = json.loads(json.dumps(self.ruleset))
        disallows_merge["id"] = 2
        allows_merge["rules"][1]["parameters"]["allowed_merge_methods"] = ["merge"]
        disallows_merge["rules"][1]["parameters"]["allowed_merge_methods"] = ["squash"]

        with self.assertRaisesRegex(release.ReleaseError, "merge commits"):
            release.validate_protection([allows_merge, disallows_merge], "main", "main")
        self.assertEqual(
            release.validate_protection([disallows_merge, allows_merge], "main", "main"),
            ["Node 26.x / Release candidate validation"],
        )

    def test_rule_suite_listing_uses_recent_main_filter_and_all_pages(self):
        github = release.GitHub("danielbyon/gpt-repo-mcp")
        pages = []

        def api(path, *, token):
            self.assertEqual(token, "app")
            self.assertIn("ref=refs/heads/main", path)
            self.assertIn("time_period=month", path)
            self.assertIn("rule_suite_result=all", path)
            self.assertIn("evaluate_status=all", path)
            self.assertIn("per_page=100", path)
            page = int(path.rsplit("page=", 1)[1])
            pages.append(page)
            return ([{"id": identifier} for identifier in range(1, 101)]
                    if page == 1 else [{"id": 101}])

        with patch.object(github, "api", side_effect=api):
            summaries = github.rule_suites()
        self.assertEqual(pages, [1, 2])
        self.assertEqual(len(summaries), 101)

    def test_rule_suite_listing_rejects_incomplete_or_repeated_pages(self):
        github = release.GitHub("danielbyon/gpt-repo-mcp")
        with patch.object(github, "api", return_value=None), \
                self.assertRaisesRegex(release.ReleaseError, "incomplete rule-suite page"):
            github.rule_suites()
        with patch.object(github, "api", side_effect=[
            [{"id": identifier} for identifier in range(1, 101)], [{"id": 100}],
        ]), self.assertRaisesRegex(release.ReleaseError, "duplicate rule-suite IDs"):
            github.rule_suites()

    def test_sandbox_ruleset_explicit_refs_and_exclusions(self):
        refs = self.ruleset["conditions"]["ref_name"]
        refs["include"] = ["refs/heads/main"]
        params = self.ruleset["rules"][0]["parameters"]
        params["required_status_checks"] = [{"context": "qualification-required-ci", "integration_id": 15368}]
        self.assertEqual(release.validate_protection([self.ruleset], "main", "main"),
                         ["qualification-required-ci"])
        refs["exclude"] = ["refs/heads/main"]
        with self.assertRaisesRegex(release.ReleaseError, "No active"):
            release.validate_protection([self.ruleset], "main", "main")

    def test_owner_dispatch_is_exact_and_reruns_are_rejected(self):
        run = {
            "id": 23, "run_attempt": 1,
            "actor": {"id": release.OWNER_ID},
            "triggering_actor": {"id": release.OWNER_ID},
        }
        release.authorize_owner_run(run, "23", "1", "refs/heads/main")
        for changed, expected in (
            ({"run_attempt": 2}, "reruns"),
            ({"actor": {"id": 1}}, "Owner"),
        ):
            invalid = {**run, **changed}
            with self.subTest(changed=changed), self.assertRaisesRegex(release.ReleaseError, expected):
                release.authorize_owner_run(invalid, "23", str(invalid["run_attempt"]), "refs/heads/main")
        with self.assertRaisesRegex(release.ReleaseError, "from main"):
            release.authorize_owner_run(run, "23", "1", "refs/heads/feature")

    def test_persisted_dispatch_must_be_the_original_trusted_main_controller_run(self):
        run = {
            "id": 23, "run_attempt": 1, "event": "workflow_dispatch",
            "head_branch": "main",
            "path": ".github/workflows/native-skill-release-controller.yml",
            "actor": {"id": release.OWNER_ID},
            "triggering_actor": {"id": release.OWNER_ID},
        }
        release.validate_recorded_owner_dispatch(run, "23", "1")
        for changed in (
            {"event": "push"},
            {"head_branch": "feature"},
            {"path": ".github/workflows/other.yml"},
            {"triggering_actor": {"id": 1}},
        ):
            with self.subTest(changed=changed), self.assertRaises(release.ReleaseError):
                release.validate_recorded_owner_dispatch({**run, **changed}, "23", "1")

    def test_required_ci_rejects_skipped_missing_and_conflicting_duplicates(self):
        required = ["Node 26.x / Release candidate validation"]
        release.validate_required_checks([{"name": required[0], "bucket": "pass", "state": "SUCCESS"}], required)
        for checks in (
            [],
            [{"name": required[0], "bucket": "skipping"}],
            [{"name": required[0], "bucket": "pass"}, {"name": required[0], "bucket": "fail"}],
        ):
            with self.subTest(checks=checks), self.assertRaises(release.ReleaseError):
                release.validate_required_checks(checks, required)


@patch.dict(os.environ, {"GITHUB_TOKEN": "private-github", "APP_TOKEN": "private-app",
                         "RELEASE_APP_ID": "19"})
class AppCheckVisibilityTests(unittest.TestCase):
    def setUp(self):
        self.github = release.GitHub("owner/repo")
        self.run = self.enterContext(patch.object(subprocess, "run"))
        self.sleep = self.enterContext(patch.object(release.time, "sleep"))
        self.stderr = self.enterContext(patch.object(sys, "stderr"))
        self.sha = "a" * 40
        self.record = dict(operation_run_id="44", preparation_check_run="302",
                           candidate_sha=self.sha, version="v1.1.0", bridge_sha="b" * 40)
        self.check = dict(id=302, name=release.CHECK_NAME, head_sha=self.sha,
                          app={"id": 19}, status="completed", conclusion="success",
                          details_url=release._run_url("owner/repo", "44"),
                          external_id="release-preparation:44:v1.1.0:" + "b" * 40)

    def failure(self, status):
        return subprocess.CompletedProcess(
            [], 1, "private-github", f"gh: private-app (HTTP {status})\n",
        )

    def listing(self, *rows, total=None):
        value = {"total_count": len(rows) if total is None else total, "check_runs": rows}
        return subprocess.CompletedProcess([], 0, json.dumps(value), "")

    def test_pr_update_failure_reports_role_and_status_without_replay_or_credentials(self):
        for status in (403, 404):
            with self.subTest(status=status):
                self.run.reset_mock()
                self.run.return_value = self.failure(status)
                with self.assertRaises(release.GitHubAPIError) as caught:
                    self.github.update_pull_request_body(7, "private-body")
                self.assertEqual(str(caught.exception),
                                 f"GitHub API PATCH /repos/owner/repo/pulls/7 (HTTP {status}, role=App installation)")
                self.run.assert_called_once()
                self.assertFalse(self.run.call_args.kwargs["check"])
        self.sleep.assert_not_called()

    def test_api_errors_never_echo_query_credentials_or_cli_payload(self):
        for path in ("/safe?key=private-github", "/private-app", "/bad\nprivate-github"):
            for reply in (self.failure(500), subprocess.CompletedProcess([], 0, "private-app", "")):
                self.run.return_value = reply
                with self.assertRaises(release.GitHubAPIError) as caught:
                    self.github.api(path, token="github")
                self.assertNotIn("private", str(caught.exception))
                self.assertNotIn("\n", str(caught.exception))

    def test_fresh_get_404_requires_exact_id_and_all_preparation_predicates(self):
        wrong_id = dict(self.check, id=303)
        self.run.side_effect = [self.failure(404), self.listing(wrong_id),
                                self.listing(wrong_id, self.check)]
        release._app_check(self.github, self.record, False, created=True)
        self.assertEqual([c.args[0][3:] for c in self.run.call_args_list], [
            ["GET", "/repos/owner/repo/check-runs/302"],
            *[["GET", f"/repos/owner/repo/commits/{self.sha}/check-runs?filter=all&per_page=100"]] * 2,
        ])
        self.sleep.assert_called_once_with(1)
        self.assertIn("HTTP 404, role=GITHUB_TOKEN", str(self.stderr.write.call_args_list))
        for field in self.check.keys() - {"id"}:
            with self.subTest(field=field):
                self.run.side_effect = [self.failure(404), self.listing(dict(self.check, **{field: {}}))]
                with self.assertRaisesRegex(release.ReleaseError, "Contradictory"):
                    release._app_check(self.github, self.record, False, created=True)

        malformed_apps = (None, [], "not-an-app", {"id": "19"}, {"id": 20})
        for app in malformed_apps:
            with self.subTest(app=app):
                malformed_check = dict(self.check, app=app)
                self.run.side_effect = [self.failure(404), self.listing(malformed_check)]
                with self.assertRaisesRegex(release.ReleaseError, "Contradictory"):
                    release._app_check(self.github, self.record, False, created=True)
        missing_app_check = dict(self.check)
        missing_app_check.pop("app")
        self.run.side_effect = [self.failure(404), self.listing(missing_app_check)]
        with self.assertRaisesRegex(release.ReleaseError, "Contradictory"):
            release._app_check(self.github, self.record, False, created=True)

    def test_listing_is_bounded_and_rejects_ambiguous_or_incomplete_evidence(self):
        for reply in (self.listing(self.check, self.check), self.listing(self.check, total=101),
                      self.failure(404), self.failure(403)):
            self.run.side_effect = [self.failure(404), reply]
            with self.assertRaises(release.ReleaseError):
                release._app_check(self.github, self.record, False, created=True)
            self.sleep.assert_not_called()
        self.run.side_effect = [self.failure(404)] + [self.listing()] * 3
        with self.assertRaisesRegex(release.ReleaseError, "not visible"):
            release._app_check(self.github, self.record, False, created=True)
        self.assertEqual([c.args for c in self.sleep.call_args_list], [(1,), (2,)])

    def test_no_fallback_for_existing_check_or_other_errors(self):
        for status, created in ((404, False), (403, True), (410, True), (500, True), ("timeout", True)):
            self.run.reset_mock()
            self.run.return_value = self.failure(status)
            with self.assertRaises(release.GitHubAPIError):
                release._app_check(self.github, self.record, False, created=created)
            self.run.assert_called_once()
            self.sleep.assert_not_called()

    def test_publication_listing_cannot_substitute_contradictory_authority(self):
        data = dict(release_id=2, target=self.sha, tag="v1.1.0")
        actor = dict(authorization_check=402, run_id="44", controller_sha="c" * 40)
        proof = dict(self.check, id=402, name=release.PUBLICATION_CHECK,
                     external_id=release._publication_key(data) + "44:" + actor["controller_sha"])
        for field in proof.keys() - {"id"}:
            with self.subTest(field=field):
                wrong = {"id": 20} if field == "app" else "wrong"
                self.run.side_effect = [self.failure(404), self.listing(dict(proof, **{field: wrong}))]
                with self.assertRaisesRegex(release.ReleaseError, "Invalid App publication"):
                    release._verify_publication_check(self.github, data, actor, False, created=True)


@patch.dict(os.environ, {"GITHUB_TOKEN": "fixture"})
class NativeAttestationVerificationTests(unittest.TestCase):
    def setUp(self):
        self.github = release.GitHub("owner/repo")
        self.run = self.enterContext(patch.object(subprocess, "run"))
        self.clock = self.enterContext(patch.object(release, "time"))
        self.now = 100.0
        self.clock.monotonic.side_effect = lambda: self.now
        self.clock.sleep.side_effect = self.advance
        self.tag = "v1.2.3"
        self.release_id = 71
        self.target_sha = "a" * 40
        self.source_sha = "b" * 40

    def advance(self, seconds):
        self.now += seconds

    def _result(self, returncode=0, stdout=None, stderr=""):
        if stdout is None and returncode == 0:
            stdout = _native_attestation_evidence(
                self.target_sha, repository=self.github.repository,
                release_id=self.release_id, tag=self.tag,
            )
        return subprocess.CompletedProcess(["gh"], returncode, stdout, stderr)

    def _verify(self, *, retry=True, timeout_recovery="publish"):
        return self.github.verify_native_attestation(
            self.release_id, self.tag, self.target_sha, self.source_sha,
            retry_availability=retry,
            timeout_recovery=timeout_recovery if retry else None,
            preparation_pr=2,
            check_run_id=302,
        )

    def test_immediate_native_verification_succeeds_without_sleep(self):
        self.run.return_value = self._result()

        result = self._verify()

        self.assertIn("gh release verify passed", result)
        self.clock.sleep.assert_not_called()
        command, kwargs = self.run.call_args
        self.assertEqual(command[0], [
            "gh", "release", "verify", self.tag, "--repo", "owner/repo", "--format", "json",
        ])
        self.assertEqual(kwargs["env"]["GH_TOKEN"], "fixture")
        self.assertEqual(kwargs["timeout"], release.NATIVE_VERIFY_COMMAND_TIMEOUT)
        self.assertFalse(kwargs["check"])

    def test_exact_diagnostic_retries_then_succeeds_without_claiming_absence(self):
        diagnostic = f"no attestations for tag {self.tag} (sha1:{self.target_sha})\n"
        self.run.side_effect = [
            self._result(1, "", diagnostic),
            self._result(1, "", diagnostic),
            self._result(),
        ]
        log = io.StringIO()

        with contextlib.redirect_stderr(log):
            result = self._verify()

        self.assertIn("after 2 retry-eligible diagnostic(s)", result)
        self.assertIn("does not establish the underlying cause", result)
        self.assertEqual(log.getvalue().count("underlying cause is unknown"), 2)
        self.assertEqual([call.args[0] for call in self.clock.sleep.call_args_list], [10, 10])
        self.assertEqual([call.kwargs["timeout"] for call in self.run.call_args_list], [90, 90, 90])

    def test_nonmatching_process_results_are_terminal_and_sanitized(self):
        exact = f"no attestations for tag {self.tag} (sha1:{self.target_sha})\n"
        cases = (
            (2, "", exact),
            (1, "unexpected stdout", exact),
            (1, "", exact.replace(self.tag, "v9.9.9")),
            (1, "", exact.replace(self.target_sha, "c" * 40)),
            (1, "", exact + "extra\n"),
            (1, "", "authorization failed: secret-token\n"),
        )
        for returncode, stdout, stderr in cases:
            with self.subTest(returncode=returncode, stdout=stdout, stderr=stderr):
                self.run.reset_mock()
                self.run.return_value = self._result(returncode, stdout, stderr)
                with self.assertRaisesRegex(release.ReleaseError, "did not match") as raised:
                    self._verify()
                self.assertNotIn("secret-token", str(raised.exception))
                self.run.assert_called_once()
                self.clock.sleep.assert_not_called()

    def test_exact_diagnostic_at_independent_gate_does_not_retry(self):
        diagnostic = f"no attestations for tag {self.tag} (sha1:{self.target_sha})\n"
        self.run.return_value = self._result(1, "", diagnostic)

        with self.assertRaisesRegex(release.ReleaseError, "single-attempt gate"):
            self._verify(retry=False)

        self.run.assert_called_once()
        self.clock.sleep.assert_not_called()

    def test_invalid_release_and_retry_route_identities_are_rejected_before_cli(self):
        invalid_calls = (
            lambda: self.github.verify_native_attestation(
                0, self.tag, self.target_sha, self.source_sha,
                retry_availability=True, timeout_recovery="publish",
            ),
            lambda: self._verify(timeout_recovery=None),
            lambda: self.github.verify_native_attestation(
                self.release_id, self.tag, self.target_sha, self.source_sha,
                retry_availability=False, timeout_recovery="publish",
            ),
            lambda: self.github.verify_native_attestation(
                self.release_id, self.tag, self.target_sha, self.source_sha,
                retry_availability=True, timeout_recovery="reconcile",
            ),
        )
        messages = (
            "exact positive release ID",
            "authorized recovery route",
            "requires availability retries",
            "exact preparation PR and Check Run IDs",
        )
        for call, message in zip(invalid_calls, messages, strict=True):
            with self.subTest(message=message), self.assertRaisesRegex(release.ReleaseError, message):
                call()
        self.run.assert_not_called()

    def test_success_evidence_must_bind_each_native_release_identity_field(self):
        legacy_predicate = "https://in-toto.io/attestation/release/v0.1"
        cases = (
            ("missing repository", None, False, lambda statement: statement["predicate"].pop("repository")),
            ("contradictory repository", None, False, lambda statement: statement["predicate"].update(repository="attacker/repo")),
            ("missing v0.2 database ID", None, False, lambda statement: statement["predicate"].pop("databaseId")),
            ("contradictory v0.2 database ID", None, False, lambda statement: statement["predicate"].update(databaseId=str(self.release_id + 1))),
            ("missing current v0.1 database ID", legacy_predicate, True, lambda statement: statement["predicate"].pop("databaseId")),
            ("contradictory current v0.1 database ID", legacy_predicate, True, lambda statement: statement["predicate"].update(databaseId=str(self.release_id + 1))),
            ("missing legacy v0.1 release ID", legacy_predicate, False, lambda statement: statement["predicate"].pop("releaseId")),
            ("contradictory legacy v0.1 release ID", legacy_predicate, False, lambda statement: statement["predicate"].update(releaseId=str(self.release_id + 1))),
            ("missing final tag", None, False, lambda statement: statement["predicate"].pop("tag")),
            ("contradictory final tag", None, False, lambda statement: statement["predicate"].update(tag="v9.9.9")),
            ("missing PURL", None, False, lambda statement: statement["predicate"].pop("purl")),
            ("contradictory PURL", None, False, lambda statement: statement["predicate"].update(purl="pkg:github/attacker/repo@v9.9.9")),
            ("missing release-tag subject URI", None, False, lambda statement: statement["subject"][0].pop("uri")),
            ("contradictory release-tag subject URI", None, False, lambda statement: statement["subject"][0].update(uri="pkg:github/attacker/repo@v9.9.9")),
            ("missing target digest", None, False, lambda statement: statement["subject"][0]["digest"].pop("sha1")),
            ("truncated target digest", None, False, lambda statement: statement["subject"][0]["digest"].update(sha1=self.target_sha[:-1])),
            ("contradictory target digest", None, False, lambda statement: statement["subject"][0]["digest"].update(sha1="0" * 40 if self.target_sha != "0" * 40 else "1" * 40)),
        )
        for case, predicate_type, current_schema, corrupt in cases:
            with self.subTest(case=case):
                fixture_options = {} if predicate_type is None else {"predicate_type": predicate_type}
                evidence = _native_attestation_evidence(
                    self.target_sha, repository=self.github.repository,
                    release_id=self.release_id, tag=self.tag,
                    **fixture_options,
                )
                output = json.loads(evidence)
                envelope = output["attestation"]["bundle"]["dsseEnvelope"]
                statement = json.loads(base64.b64decode(envelope["payload"]))
                if current_schema:
                    repository_id = str(self.release_id + 1000)
                    statement["predicate"].update(
                        ownerId="398027", repositoryId=repository_id,
                        releaseId=repository_id, databaseId=str(self.release_id),
                    )
                corrupt(statement)
                envelope["payload"] = base64.b64encode(json.dumps(statement).encode("utf-8")).decode("ascii")
                self.run.return_value = self._result(0, json.dumps(output), "")
                with self.assertRaises(release.ReleaseError):
                    self._verify()
                self.run.assert_called_once()
                self.clock.sleep.assert_not_called()
                self.run.reset_mock()

    def test_unsupported_predicate_type_cannot_supply_release_identity(self):
        output = json.loads(self._result().stdout)
        envelope = output["attestation"]["bundle"]["dsseEnvelope"]
        statement = json.loads(base64.b64decode(envelope["payload"]))
        statement["predicateType"] = "https://attacker.invalid/attestation/release/v99"
        statement["predicate"]["databaseId"] = str(self.release_id)
        envelope["payload"] = base64.b64encode(json.dumps(statement).encode()).decode()
        self.run.return_value = self._result(0, json.dumps(output), "")

        with self.assertRaisesRegex(release.ReleaseError, "contradictory evidence"):
            self._verify()

        self.run.assert_called_once()
        self.clock.sleep.assert_not_called()



    def test_native_release_tag_and_asset_subjects_are_accepted(self):
        predicate_type = "https://in-toto.io/attestation/release/v0.1"
        evidence = _native_attestation_evidence(
            self.target_sha, repository=self.github.repository,
            release_id=self.release_id, tag=self.tag,
            predicate_type=predicate_type,
        )
        output = json.loads(evidence)
        statement = json.loads(base64.b64decode(
            output["attestation"]["bundle"]["dsseEnvelope"]["payload"],
        ))
        repository_id = str(self.release_id + 1000)
        statement["predicate"].update(
            ownerId="398027", repositoryId=repository_id,
            releaseId=repository_id, databaseId=str(self.release_id),
        )
        subjects = statement["subject"]
        self.assertEqual(len(subjects), 2)
        self.assertEqual(set(subjects[0]), {"uri", "digest"})
        self.assertEqual(set(subjects[1]), {"name", "digest"})
        self.assertEqual(subjects[0]["uri"], f"pkg:github/{self.github.repository}@{self.tag}")
        self.assertEqual(subjects[0]["digest"]["sha1"], self.target_sha)
        envelope = output["attestation"]["bundle"]["dsseEnvelope"]
        envelope["payload"] = base64.b64encode(json.dumps(statement).encode("utf-8")).decode("ascii")
        self.run.return_value = self._result(0, json.dumps(output), "")
        self.assertIn("gh release verify passed", self._verify())
        self.run.assert_called_once()


    def test_timestamp_parser_overflow_and_os_errors_fail_closed(self):
        for exception_type in (TypeError, OverflowError, OSError):
            with self.subTest(exception=exception_type.__name__):
                self.run.return_value = self._result()

                def fail_parse(_value):
                    raise exception_type("sensitive malformed timestamp")

                parser = type("TimestampParser", (), {"fromisoformat": staticmethod(fail_parse)})
                with patch.object(release, "datetime", parser):
                    with self.assertRaisesRegex(release.ReleaseError, "malformed or incomplete evidence") as raised:
                        self._verify()
                self.assertNotIn("sensitive malformed timestamp", str(raised.exception))
                self.run.assert_called_once()
                self.clock.sleep.assert_not_called()
                self.run.reset_mock()




    def test_bundle_payload_and_native_result_statement_each_bind_identity(self):
        output = json.loads(self._result().stdout)
        payload = output["attestation"]["bundle"]["dsseEnvelope"]["payload"]
        statement = json.loads(base64.b64decode(payload))
        statement["predicate"]["repository"] = "other/repo"
        output["verificationResult"]["statement"] = statement
        self.run.return_value = self._result(0, json.dumps(output), "")
        with self.assertRaisesRegex(release.ReleaseError, "expected release identity"):
            self._verify()

        output = json.loads(self._result().stdout)
        envelope = output["attestation"]["bundle"]["dsseEnvelope"]
        statement = json.loads(base64.b64decode(envelope["payload"]))
        statement["predicate"]["databaseId"] = "72"
        envelope["payload"] = base64.b64encode(json.dumps(statement).encode()).decode()
        self.run.return_value = self._result(0, json.dumps(output), "")
        with self.assertRaisesRegex(release.ReleaseError, "expected release identity"):
            self._verify()

    def test_success_requires_native_signature_and_timestamp_evidence(self):
        for failure in (
            "missing signature", "missing certificate",
            "missing verified timestamps", "empty verified timestamps",
        ):
            with self.subTest(failure=failure):
                output = json.loads(self._result().stdout)
                verification = output["verificationResult"]
                if failure == "missing signature":
                    verification.pop("signature")
                elif failure == "missing certificate":
                    verification["signature"].pop("certificate")
                elif failure == "missing verified timestamps":
                    verification.pop("verifiedTimestamps")
                else:
                    verification["verifiedTimestamps"] = []
                self.run.return_value = self._result(0, json.dumps(output), "")
                with self.assertRaisesRegex(release.ReleaseError, "malformed or incomplete evidence"):
                    self._verify()
                self.run.assert_called_once()
                self.clock.sleep.assert_not_called()
                self.run.reset_mock()

    def test_malformed_native_certificate_and_timestamp_evidence_fails_closed(self):
        malformed = {
            "certificate placeholder": lambda output: output["verificationResult"]["signature"].update(
                certificate={"placeholder": True}),
            "certificate issuer has wrong type": lambda output: output["verificationResult"]["signature"][
                "certificate"].update(certificateIssuer=None),
            "certificate SAN has wrong shape": lambda output: output["verificationResult"]["signature"][
                "certificate"].update(subjectAlternativeName={"value": "https://example.invalid"}),
            "certificate SAN is empty": lambda output: output["verificationResult"]["signature"][
                "certificate"].update(subjectAlternativeName=" "),
            "null timestamp": lambda output: output["verificationResult"]["verifiedTimestamps"].__setitem__(0, None),
            "timestamp without fields": lambda output: output["verificationResult"]["verifiedTimestamps"].__setitem__(
                0, {}),
            "timestamp with invalid date": lambda output: output["verificationResult"]["verifiedTimestamps"][
                0].update(timestamp="not a timestamp"),
            "timestamp without timezone": lambda output: output["verificationResult"]["verifiedTimestamps"][
                0].update(timestamp="2026-12-14T12:00:00"),
        }
        for case, corrupt in malformed.items():
            with self.subTest(case=case):
                output = json.loads(self._result().stdout)
                corrupt(output)
                self.run.return_value = self._result(0, json.dumps(output), "")
                with self.assertRaisesRegex(release.ReleaseError, "malformed or incomplete evidence"):
                    self._verify()
                self.run.assert_called_once()
                self.clock.sleep.assert_not_called()
                self.run.reset_mock()

    def test_legacy_release_predicate_binds_its_release_id_field(self):
        evidence = _native_attestation_evidence(
            self.target_sha, repository=self.github.repository,
            release_id=self.release_id, tag=self.tag,
            predicate_type="https://in-toto.io/attestation/release/v0.1",
        )
        self.run.return_value = self._result(0, evidence, "")
        self.assertIn("gh release verify passed", self._verify())

    def test_malformed_subprocess_json_text_fails_closed(self):
        self.run.return_value = self._result(0, "not JSON", "")
        with self.assertRaisesRegex(release.ReleaseError, "malformed or incomplete evidence"):
            self._verify()
        self.run.assert_called_once()
        self.clock.sleep.assert_not_called()

    def test_non_text_subprocess_output_fails_closed(self):
        self.run.return_value = subprocess.CompletedProcess(["gh"], 0, object(), "")
        with self.assertRaisesRegex(release.ReleaseError, "malformed or incomplete evidence"):
            self._verify()
        self.run.assert_called_once()
        self.clock.sleep.assert_not_called()

    def test_malformed_subprocess_text_decoding_fails_closed(self):
        self.run.side_effect = UnicodeDecodeError("utf-8", b"\xff", 0, 1, "invalid start byte")
        with self.assertRaisesRegex(release.ReleaseError, "malformed text output") as raised:
            self._verify()
        self.assertNotIn("invalid start byte", str(raised.exception))
        self.run.assert_called_once()
        self.clock.sleep.assert_not_called()

    def test_malformed_decoded_attestation_payload_fails_closed(self):
        output = json.loads(self._result().stdout)
        envelope = output["attestation"]["bundle"]["dsseEnvelope"]
        envelope["payload"] = base64.b64encode(b"\xff").decode()
        self.run.return_value = self._result(0, json.dumps(output), "")
        with self.assertRaisesRegex(release.ReleaseError, "malformed or incomplete evidence"):
            self._verify()
        self.run.assert_called_once()
        self.clock.sleep.assert_not_called()

    def test_non_object_decoded_attestation_payload_fails_closed(self):
        output = json.loads(self._result().stdout)
        envelope = output["attestation"]["bundle"]["dsseEnvelope"]
        envelope["payload"] = base64.b64encode(b"[]").decode()
        self.run.return_value = self._result(0, json.dumps(output), "")

        with self.assertRaisesRegex(release.ReleaseError, "malformed or incomplete evidence"):
            self._verify()

        self.run.assert_called_once()
        self.clock.sleep.assert_not_called()

    def test_malformed_base64_attestation_payload_fails_closed(self):
        output = json.loads(self._result().stdout)
        envelope = output["attestation"]["bundle"]["dsseEnvelope"]
        envelope["payload"] = "%%%"
        self.run.return_value = self._result(0, json.dumps(output), "")
        with self.assertRaisesRegex(release.ReleaseError, "malformed or incomplete evidence"):
            self._verify()
        self.run.assert_called_once()
        self.clock.sleep.assert_not_called()

    def test_success_return_after_deadline_is_rejected_before_evidence_processing(self):
        def late_success(*args, **kwargs):
            self.now = 400.0
            return self._result()

        self.run.side_effect = late_success
        with patch.object(
            release.GitHub, "_validate_native_attestation_evidence",
        ) as validate, self.assertRaisesRegex(release.ReleaseError, "five-minute availability budget"):
            self._verify()
        validate.assert_not_called()
        self.run.assert_called_once()

    def test_deadline_exhausted_during_evidence_processing_rejects_success(self):
        def process_evidence(*args):
            self.advance(200)

        self.run.return_value = self._result()
        with patch.object(
            release.GitHub, "_validate_native_attestation_evidence", side_effect=process_evidence,
        ) as validate:
            def respond(command, **kwargs):
                self.advance(199)
                return self._result()

            self.run.side_effect = respond
            with self.assertRaisesRegex(release.ReleaseError, "five-minute availability budget"):
                self._verify()
        validate.assert_called_once()
        self.run.assert_called_once()

    def test_retry_sleep_uses_deadline_remaining_after_diagnostic_logging(self):
        diagnostic = f"no attestations for tag {self.tag} (sha1:{self.target_sha})\n"
        self.run.return_value = self._result(1, "", diagnostic)

        def slow_log(*args, **kwargs):
            self.advance(295)

        with patch("builtins.print", side_effect=slow_log):
            with self.assertRaisesRegex(release.ReleaseError, "five-minute availability budget"):
                self._verify()

        self.assertEqual([call.args[0] for call in self.clock.sleep.call_args_list], [5])
        self.assertEqual(self.now, 400.0)
        self.run.assert_called_once()

    def test_retry_stops_when_diagnostic_logging_exhausts_deadline(self):
        diagnostic = f"no attestations for tag {self.tag} (sha1:{self.target_sha})\n"
        self.run.return_value = self._result(1, "", diagnostic)

        def slow_log(*args, **kwargs):
            self.advance(300)

        with patch("builtins.print", side_effect=slow_log):
            with self.assertRaisesRegex(release.ReleaseError, "five-minute availability budget"):
                self._verify()

        self.clock.sleep.assert_not_called()
        self.assertEqual(self.now, 400.0)
        self.run.assert_called_once()

    def test_subprocess_time_counts_toward_deadline_and_final_timeout_is_clamped(self):
        diagnostic = f"no attestations for tag {self.tag} (sha1:{self.target_sha})\n"
        durations = [80, 80, 70, 40]

        def respond(command, *, timeout, **kwargs):
            duration = durations[self.run.call_count - 1]
            if duration >= timeout:
                self.advance(timeout)
                raise subprocess.TimeoutExpired(command, timeout)
            self.advance(duration)
            return self._result(1, "", diagnostic)

        self.run.side_effect = respond

        with self.assertRaisesRegex(release.ReleaseError, "five-minute availability budget"):
            self._verify()

        self.assertEqual([call.kwargs["timeout"] for call in self.run.call_args_list], [90, 90, 90, 40])
        self.assertEqual([call.args[0] for call in self.clock.sleep.call_args_list], [10, 10, 10])
        self.assertEqual(self.now, 400.0)
        self.assertEqual(self.run.call_count, 4)

    def test_subprocess_timeout_before_deadline_is_terminal(self):
        def timed_out(command, *, timeout, **kwargs):
            self.advance(timeout)
            raise subprocess.TimeoutExpired(command, timeout)

        self.run.side_effect = timed_out

        with self.assertRaisesRegex(release.ReleaseError, "90-second command timeout"):
            self._verify()

        self.run.assert_called_once()
        self.clock.sleep.assert_not_called()

    def test_invalid_tag_or_target_is_rejected_before_native_command(self):
        for tag, target in (("v1.2.3-rc.1", self.target_sha), (self.tag, "a" * 39)):
            with self.subTest(tag=tag, target=target), self.assertRaises(release.ReleaseError):
                self.github.verify_native_attestation(
                    self.release_id, tag, target, self.source_sha,
                    retry_availability=True, timeout_recovery="publish",
                )
        self.run.assert_not_called()


@patch.dict(os.environ, {"GITHUB_TOKEN": "fixture"})
class RequiredCheckWaitTests(unittest.TestCase):
    def setUp(self):
        self.github = release.GitHub("owner/repo")
        self.missing = subprocess.CompletedProcess(
            [], 1, "", "no checks reported on the 'skill-release/prepare-v0.1.0-49185498327' branch\n",
        )
        self.passed = [{"name": "ci", "bucket": "pass", "state": "SUCCESS"}]
        self.run = self.enterContext(patch.object(subprocess, "run"))
        self.clock = self.enterContext(patch.object(release, "time"))
        self.now = 100.0
        self.clock.monotonic.side_effect = lambda: self.now
        self.clock.sleep.side_effect = self.advance

    def advance(self, seconds):
        self.now += seconds

    def test_delayed_registration_watches_then_verifies_with_remaining_budget(self):
        def respond(command, **kwargs):
            self.assertEqual(kwargs["env"]["GH_TOKEN"], "fixture")
            self.assertEqual(command[:7], ["gh", "pr", "checks", "5", "--repo", "owner/repo", "--required"])
            self.assertEqual(kwargs["timeout"], 580 - self.now)
            if self.run.call_count <= 2:
                return self.missing
            if self.run.call_count == 3:
                self.assertEqual(command[7:], ["--watch", "--fail-fast"])
                self.advance(75)
                return subprocess.CompletedProcess(command, 0, "", "")
            self.assertEqual(command[7:], ["--json", "name,state,bucket,link,workflow"])
            return subprocess.CompletedProcess(command, 0, json.dumps(self.passed), "")

        self.run.side_effect = respond
        self.assertEqual(self.github.wait_for_required_checks(5, ["ci"]), self.passed)
        self.assertEqual(self.run.call_count, 4)
        self.assertEqual(self.clock.sleep.call_count, 2)

    def test_registration_timeout_blocks_without_watching_forever(self):
        self.run.return_value = self.missing
        with self.assertRaisesRegex(release.ReleaseError, "register"):
            self.github.wait_for_required_checks(5, ["ci"])
        self.assertEqual(self.now, 160)
        self.assertEqual(self.run.call_count, 12)

    def test_watch_failure_or_api_error_is_not_retried(self):
        for detail in ("ci failed", "HTTP 403: forbidden"):
            with self.subTest(detail=detail):
                self.run.reset_mock()
                self.run.return_value = subprocess.CompletedProcess([], 1, "", detail)
                with self.assertRaisesRegex(release.ReleaseError, detail):
                    self.github.wait_for_required_checks(5, ["ci"])
                self.run.assert_called_once()
                self.clock.sleep.assert_not_called()

    def test_exhausted_watch_budget_blocks_before_final_query(self):
        def slow_watch(command, **kwargs):
            self.advance(kwargs["timeout"])
            return subprocess.CompletedProcess(command, 0, "", "")

        self.run.side_effect = slow_watch
        with self.assertRaisesRegex(release.ReleaseError, "timed out"):
            self.github.wait_for_required_checks(5, ["ci"])
        self.run.assert_called_once()

    def test_watch_success_cannot_override_skipped_final_check(self):
        skipped = [{"name": "ci", "state": "SKIPPED", "bucket": "skipping"}]
        self.run.side_effect = [
            subprocess.CompletedProcess([], 0, "", ""),
            subprocess.CompletedProcess([], 0, json.dumps(skipped), ""),
        ]
        with self.assertRaisesRegex(release.ReleaseError, "Required CI"):
            self.github.wait_for_required_checks(5, ["ci"])
        self.clock.sleep.assert_not_called()


@patch.dict(os.environ, {"RELEASE_APP_ID": "19", "RELEASE_APP_SLUG": "release-app", "OPERATION": "draft"})
class NativeEvidenceTests(unittest.TestCase):
    def _record(self, previous_tag="v1.0.0", qualification_mode="predecessor") -> tuple[
            release.PreparedRevision, release.Version, dict]:
        version = release.Version.parse("1.1.0")
        prepared = release.PreparedRevision(
            "a" * 40, "b" * 40, "c" * 40, "d" * 40,
            "e" * 40, "f" * 40, "1" * 40, "2" * 40, previous_tag,
        )
        run = {
            "id": 44, "run_attempt": 1,
            "actor": {"id": release.OWNER_ID},
            "triggering_actor": {"id": release.OWNER_ID},
            "event": "workflow_dispatch", "head_branch": "main",
            "path": ".github/workflows/native-skill-release-controller.yml",
            "head_sha": "3" * 40,
        }
        check_link = "https://github.com/danielbyon/gpt-repo-mcp/actions/runs/40"
        source_checks = [{
            "name": "CI", "state": "SUCCESS", "bucket": "pass",
            "link": check_link, "workflow": "CI",
        }]
        body = release.release_record_body(
            prepared, version, 50, 60, previous_tag, qualification_mode,
            release.COMPATIBILITY_DISPOSITION,
            40, [check_link], source_checks, source_checks, ["CI"], run, "pullrequestreview-40",
        )
        return prepared, version, release.parse_release_record(body)

    def test_initial_qualification_mode_is_persisted_with_no_predecessor(self):
        _, _, record = self._record(previous_tag=None, qualification_mode="initial")
        self.assertEqual(record["previous_tag"], "none")
        self.assertEqual(record["qualification_mode"], "initial")

    def test_durable_record_rejects_incomplete_or_contradictory_assurance(self):
        _, _, record = self._record()
        evidence = json.loads(record["qualification_evidence"])
        for value in ("invalid", "{}", json.dumps(dict(evidence, required=[])),
                      json.dumps(dict(evidence, prepared=[])),
                      json.dumps(dict(evidence, source=[dict(evidence["source"][0], state="SKIPPED")]))):
            with self.assertRaises(release.ReleaseError):
                release.validate_durable_qualification_evidence(dict(record, qualification_evidence=value))
        for key, value in (("extra", "1"), ("operation_triggering_actor_id", "1"),
                           ("version", "v1.2.3-rc"), ("candidate_sha", "short"),
                           ("qualification_mode", "initial"),
                           ("source_check_links", "https://github.com/wrong"),
                           ("source_check_links", "elsewhere"), ("operation_run_attempt", "2")):
            fields = [f"{k}={v}" for k, v in {**record, key: value}.items()]
            body = "\n".join([release.RECORD_START, *fields, release.RECORD_END])
            with self.subTest(field=key), self.assertRaises(release.ReleaseError):
                release.parse_release_record(body)

    def test_release_record_binds_exact_version_and_rejects_duplicates(self):
        prepared, version, record = self._record()
        self.assertEqual(record["candidate_sha"], prepared.candidate_sha)
        body = release.release_record_body(
            prepared, version, 50, 60, "v1.0.0", "predecessor",
            release.COMPATIBILITY_DISPOSITION,
            40, ["https://github.com/danielbyon/gpt-repo-mcp/actions/runs/40"],
            [{"name": "CI", "state": "SUCCESS", "bucket": "pass",
              "link": "https://github.com/danielbyon/gpt-repo-mcp/actions/runs/40",
              "workflow": "CI"}],
            [{"name": "CI", "state": "SUCCESS", "bucket": "pass",
              "link": "https://github.com/danielbyon/gpt-repo-mcp/actions/runs/41",
              "workflow": "CI"}], ["CI"],
            {"id": 44, "run_attempt": 1,
             "actor": {"id": release.OWNER_ID},
             "triggering_actor": {"id": release.OWNER_ID},
             "event": "workflow_dispatch", "head_branch": "main",
             "path": ".github/workflows/native-skill-release-controller.yml",
             "head_sha": "3" * 40}, "pullrequestreview-40",
        )
        with self.assertRaisesRegex(release.ReleaseError, "duplicate"):
            release.parse_release_record(body.replace("version=v1.1.0", "version=v1.1.0\nversion=v1.1.0"))
        with self.assertRaises(release.ReleaseError):
            release.parse_release_record(body.replace("v1.0.0", "v1.0.0-rc.1"))
        with self.assertRaisesRegex(release.ReleaseError, "compatibility"):
            release.parse_release_record(
                body.replace(release.COMPATIBILITY_DISPOSITION, "unreviewed compatibility claim"),
            )

    def test_release_record_preserves_passing_check_dispositions_for_t4(self):
        _, _, record = self._record()
        self.assertNotIn("record_schema", record)
        self.assertIn("source_acceptance", record)
        evidence = json.loads(record["qualification_evidence"])
        self.assertEqual(evidence["required"], ["CI"])
        self.assertEqual(evidence["source"][0]["bucket"], "pass")
        self.assertEqual(evidence["prepared"][0]["bucket"], "pass")

    def test_native_record_schema_is_explicit_and_never_inferred_from_missing_review(self):
        prepared, version, record = self._record()
        evidence = json.loads(record["qualification_evidence"])
        run = {
            "id": 44, "run_attempt": 1,
            "actor": {"id": release.OWNER_ID},
            "triggering_actor": {"id": release.OWNER_ID},
            "event": "workflow_dispatch", "head_branch": "main",
            "path": ".github/workflows/native-skill-release-controller.yml",
            "head_sha": "3" * 40,
        }
        common = (
            prepared, version, 50, 60, "v1.0.0", "predecessor",
            release.COMPATIBILITY_DISPOSITION, 40,
            record["source_check_links"].split("|"), evidence["source"],
            evidence["prepared"], evidence["required"], run, None,
        )
        for source_schema, provenance, message in (
            (None, {"rule_suite": {}}, "require native source"),
            ("3", {"rule_suite": {}}, "Schema 3 requires its historical approval"),
            ("4", {"rule_suite": {}, "review": {}}, "Schema 4 cannot carry"),
        ):
            with self.subTest(source_schema=source_schema), \
                    self.assertRaisesRegex(release.ReleaseError, message):
                release.release_record_body(
                    *common, source_provenance=provenance,
                    compatibility_evidence={}, source_schema=source_schema,
                )

    def test_version_three_record_keeps_merge_suite_and_initial_host_evidence(self):
        prepared, version, _ = self._record(previous_tag=None, qualification_mode="initial")
        source_checks = [{
            "name": "CI", "state": "SUCCESS", "bucket": "pass",
            "link": "https://github.com/danielbyon/gpt-repo-mcp/actions/runs/40",
            "workflow": "CI",
        }]
        source_provenance = {
            "pr": 41, "merge_sha": prepared.source_sha,
            "base_sha": prepared.source_tree, "head_sha": prepared.candidate_sha,
            "tree": prepared.bridge_sha, "author_id": 17,
            "merged_by_id": release.OWNER_ID,
            "review": {
                "id": 43, "user_id": 18, "state": "APPROVED",
                "commit_id": prepared.candidate_sha, "submitted_at": "2026-01-01T12:00:00Z",
            },
            "identity": f"pr:41:{prepared.source_sha}:{prepared.bridge_sha}",
            "checks": source_checks,
            "rule_suite": {
                "id": 301, "repository": "danielbyon/gpt-repo-mcp",
                "repository_id": 7300, "actor_id": release.OWNER_ID,
                "actor_name": "danielbyon", "ref": "refs/heads/main",
                "before_sha": prepared.source_tree, "after_sha": prepared.source_sha,
                "pushed_at": "2026-01-02T00:00:00Z", "result": "pass",
                "evaluation_result": "fail",
                "rule_evaluations": [
                    {"rule_source": {"type": "ruleset", "id": 1},
                     "enforcement": "active", "result": "pass", "rule_type": "pull_request",
                     "metadata": {"pull_request": {
                         "id": 9001, "number": 41, "user": {"id": 17},
                         "reviews": [{"id": 43, "user": {"id": 18}, "state": "APPROVED"}],
                     }}},
                    {"rule_source": {"type": "ruleset", "id": 1},
                     "enforcement": "active", "result": "pass",
                     "rule_type": "required_status_checks",
                     "metadata": {"checks": [{
                         "id": 203, "context": "CI", "state": "success",
                         "type": "check_run",
                         "app": {"id": 41898282, "slug": "github-actions"},
                     }]}},
                ],
            },
        }
        issue_url = "https://api.github.com/repos/danielbyon/gpt-repo-mcp/issues/100"
        compatibility = {
            "baseline_sha": None, "baseline_tag": None,
            "source_tree": prepared.bridge_sha,
            "affected_hosts": ["ChatGPT Workspace", "Codex"],
            "disposition": "focused-pass:issuecomment-42",
            "comment": {
                "id": 42, "user_id": release.OWNER_ID, "issue_url": issue_url,
                "body": f"Compatibility PASS {prepared.bridge_sha} ChatGPT Workspace and Codex\nChecked both hosts.",
            },
        }
        with patch.dict(os.environ, {"GITHUB_REPOSITORY": "danielbyon/gpt-repo-mcp"}):
            body = release.release_record_body(
                prepared, version, 50, 60, None, "initial",
                compatibility["disposition"], 41, [source_checks[0]["link"]],
                source_checks, source_checks, ["CI"],
                {"id": 44, "run_attempt": 1,
                 "actor": {"id": release.OWNER_ID},
                 "triggering_actor": {"id": release.OWNER_ID},
                 "event": "workflow_dispatch", "head_branch": "main",
                 "path": ".github/workflows/native-skill-release-controller.yml",
                 "head_sha": "3" * 40}, None,
                source_provenance=source_provenance,
                compatibility_evidence=compatibility,
                source_schema="3",
            )
            record = release.parse_release_record(body)
        self.assertEqual(record["record_schema"], "3")
        self.assertNotIn("source_acceptance", record)
        evidence = json.loads(record["qualification_evidence"])
        self.assertEqual(evidence["source_provenance"]["merged_by_id"], release.OWNER_ID)
        self.assertEqual(evidence["source_provenance"]["review"]["commit_id"],
                         source_provenance["head_sha"])
        self.assertEqual(evidence["compatibility_evidence"], compatibility)
        self.assertEqual(evidence["source_provenance"]["rule_suite"]["after_sha"],
                         prepared.source_sha)

        legacy_evidence = json.loads(record["qualification_evidence"])
        legacy_evidence["source_provenance"].pop("rule_suite")
        legacy_serialized = json.dumps(legacy_evidence, sort_keys=True, separators=(",", ":"))
        legacy_body = body.replace(record["qualification_evidence"], legacy_serialized)
        legacy_body = legacy_body.replace("record_schema=3", "record_schema=2")
        with patch.dict(os.environ, {"GITHUB_REPOSITORY": "danielbyon/gpt-repo-mcp"}):
            legacy = release.parse_release_record(legacy_body)
        self.assertEqual(legacy["record_schema"], "2")
        self.assertNotIn("rule_suite", json.loads(legacy["qualification_evidence"])
                         ["source_provenance"])

        altered = json.loads(record["qualification_evidence"])
        altered["compatibility_evidence"]["affected_hosts"] = ["Codex"]
        invalid = dict(record, qualification_evidence=json.dumps(altered))
        with patch.dict(os.environ, {"GITHUB_REPOSITORY": "danielbyon/gpt-repo-mcp"}), \
                self.assertRaisesRegex(release.ReleaseError, "both supported hosts"):
            release.validate_durable_qualification_evidence(invalid)
        with patch.dict(os.environ, {"GITHUB_REPOSITORY": "danielbyon/gpt-repo-mcp"}):
            self.assertEqual(evidence["app_check"]["sha"], record["candidate_sha"])
            self.assertEqual(evidence["app_check"]["tree"], record["candidate_tree"])
            self.assertEqual(evidence["app_check"]["conclusion"], "success")

            failed_source = json.loads(record["qualification_evidence"])
            failed_source["source"][0]["bucket"] = "fail"
            with self.assertRaisesRegex(release.ReleaseError, "failed source check"):
                release.validate_durable_qualification_evidence({
                    **record,
                    "qualification_evidence": json.dumps(failed_source),
                })

            failed_prepared = json.loads(record["qualification_evidence"])
            failed_prepared["prepared"][0]["bucket"] = "fail"
            with self.assertRaisesRegex(release.ReleaseError, "failed preparation PR check"):
                release.validate_durable_qualification_evidence({
                    **record,
                    "qualification_evidence": json.dumps(failed_prepared),
                })

            failed_preparation = json.loads(record["qualification_evidence"])
            failed_preparation["app_check"]["conclusion"] = "failure"
            with self.assertRaisesRegex(release.ReleaseError, "passing App Check Run"):
                release.validate_durable_qualification_evidence({
                    **record,
                    "qualification_evidence": json.dumps(failed_preparation),
                })

        # Schema 4 records the same source and rule-suite binding without any
        # review snapshot or review metadata.
        ci_only_provenance = json.loads(json.dumps(source_provenance))
        ci_only_provenance.pop("review")
        ci_only_provenance["rule_suite"]["rule_evaluations"][0]["metadata"][
            "pull_request"
        ].pop("reviews")
        with patch.dict(os.environ, {"GITHUB_REPOSITORY": "danielbyon/gpt-repo-mcp"}):
            ci_only_body = release.release_record_body(
                prepared, version, 50, 60, None, "initial",
                compatibility["disposition"], 41, [source_checks[0]["link"]],
                source_checks, source_checks, ["CI"],
                {"id": 44, "run_attempt": 1,
                 "actor": {"id": release.OWNER_ID},
                 "triggering_actor": {"id": release.OWNER_ID},
                 "event": "workflow_dispatch", "head_branch": "main",
                 "path": ".github/workflows/native-skill-release-controller.yml",
                 "head_sha": "3" * 40}, None,
                source_provenance=ci_only_provenance,
                compatibility_evidence=compatibility,
                source_schema="4",
            )
            ci_only_record = release.parse_release_record(ci_only_body)
            self.assertEqual(ci_only_record["record_schema"], "4")
            ci_only_evidence = json.loads(ci_only_record["qualification_evidence"])
            self.assertNotIn("review", ci_only_evidence["source_provenance"])
            ci_only_pull = ci_only_evidence["source_provenance"]["rule_suite"][
                "rule_evaluations"
            ][0]["metadata"]["pull_request"]
            self.assertEqual(set(ci_only_pull), {"id", "number", "user"})

            relabeled_historical = dict(record, record_schema="4")
            with self.assertRaisesRegex(release.ReleaseError, "invalid native source provenance"):
                release.validate_durable_qualification_evidence(relabeled_historical)
            downgraded_current = dict(ci_only_record, record_schema="3")
            with self.assertRaisesRegex(release.ReleaseError, "invalid native source provenance"):
                release.validate_durable_qualification_evidence(downgraded_current)

    def test_catalog_release_verification_uses_immutable_and_durable_checks(self):
        _, _, record = self._record()
        controller = release.ReleaseController.__new__(release.ReleaseController)
        controller.github = Mock()
        controller.github.release_by_tag.return_value = {"id": 99}
        controller.verify_published = Mock(return_value={"preparation_record": record})
        controller._verify_preparation_record = Mock(
            side_effect=AssertionError("PR CI must use the exact controller receipt"),
        )

        controller.git = Mock()
        controller._catalog_authority = Mock()
        controller.verify_catalog_release("v1.1.0", record["candidate_sha"])
        controller.git.resolve.assert_called_once_with("HEAD^2")
        controller._catalog_authority.assert_called_once_with(
            controller.verify_published.return_value, controller.git.resolve.return_value)

        controller.verify_published.assert_called_once_with(
            99, "v1.1.0", record["candidate_sha"],
        )
        controller._verify_preparation_record.assert_not_called()

    def test_catalog_release_verification_requires_positive_app_identity(self):
        _, _, record = self._record()
        for app_id in ("", "0", "not-numeric"):
            with self.subTest(app_id=app_id):
                controller = release.ReleaseController.__new__(release.ReleaseController)
                controller.github = Mock()
                controller.git = Mock()
                controller._catalog_authority = Mock()
                with patch.dict(os.environ, {"RELEASE_APP_ID": app_id,
                                             "RELEASE_APP_SLUG": "release-app"}):
                    with self.assertRaisesRegex(release.ReleaseError, "positive public release App ID"):
                        controller.verify_catalog_release("v1.1.0", record["candidate_sha"])
                controller.github.release_by_tag.assert_not_called()
                controller._catalog_authority.assert_not_called()


    def test_retention_distinguishes_native_absence_from_permission_and_transport_failures(self):
        runner = Mock()
        github = release.GitHub("danielbyon/gpt-repo-mcp", runner)
        with patch.dict(os.environ, {"GITHUB_TOKEN": "fixture"}):
            for status in (404, 410, 403, 500, 429, "timeout"):
                runner.run.return_value = subprocess.CompletedProcess([], 1, "", f"gh: error (HTTP {status})")
                if status in (404, 410):
                    self.assertIsNone(github.api("/fixture", token="github", check=False))
                else:
                    with self.assertRaises(release.ReleaseError):
                        github.api("/fixture", token="github", check=False)

    def test_published_release_requires_exact_immutable_final_identity(self):
        expected = {
            "id": 71, "tag_name": "v1.1.0", "draft": False,
            "immutable": True, "prerelease": False,
            "resolved_target_sha": "a" * 40,
        }
        release.validate_release_record(
            expected, release_id=71, tag="v1.1.0", target_sha="a" * 40,
        )
        for changed, message in (
            ({"id": 72}, "ID or tag"),
            ({"immutable": False}, "immutable"),
            ({"prerelease": True}, "final releases"),
            ({"resolved_target_sha": "b" * 40}, "different target"),
        ):
            with self.subTest(changed=changed), self.assertRaisesRegex(release.ReleaseError, message):
                release.validate_release_record(
                    {**expected, **changed}, release_id=71, tag="v1.1.0", target_sha="a" * 40,
                )

    def test_catalog_update_preserves_other_entries_and_only_forward_sources_promote(self):
        catalog = {
            "name": "danielbyon-gpt-repo-mcp",
            "interface": {"displayName": "GPT Repo MCP"},
            "plugins": [{"name": "other", "source": {"ref": "main"}}],
        }
        updated = release.catalog_with_release(
            catalog, "danielbyon/gpt-repo-mcp",
            release.Version.parse("1.1.0"), "v1.1.0",
        )
        self.assertEqual(updated["plugins"][0], catalog["plugins"][0])
        self.assertEqual(updated["plugins"][1]["source"]["ref"], "v1.1.0")
        self.assertEqual(len(catalog["plugins"]), 1)
        with self.assertRaisesRegex(release.ReleaseError, "duplicate"):
            release.catalog_with_release(
                {**catalog, "plugins": [
                    {"name": "gpt-repo-mcp", "source": {"source": "git-subdir", "url": "https://github.com/danielbyon/gpt-repo-mcp.git", "path": "./plugins/gpt-repo-mcp", "ref": "v1.0.0"}},
                    {"name": "gpt-repo-mcp", "source": {"source": "git-subdir", "url": "https://github.com/danielbyon/gpt-repo-mcp.git", "path": "./plugins/gpt-repo-mcp", "ref": "v1.0.0"}},
                ]}, "danielbyon/gpt-repo-mcp", release.Version.parse("1.1.0"), "v1.1.0",
            )
        with tempfile.TemporaryDirectory() as directory:
            fixture = GitFixture(directory)
            later = fixture.main
            self.assertTrue(release.promotion_is_forward(fixture.git, later, fixture.initial))
            self.assertFalse(release.promotion_is_forward(fixture.git, fixture.initial, later))

    def test_native_api_calls_bind_generated_notes_and_merge_head(self):
        github = release.GitHub("danielbyon/gpt-repo-mcp")
        github.api = Mock(side_effect=[
            {"name": "title", "body": "Generated notes"},
            {"id": 99, "draft": True, "body": "Generated notes\n\nrecord"},
        ])
        result = github.generate_draft("v1.1.0", "a" * 40, "v1.0.0", "record", lambda: None)
        self.assertEqual(result["id"], 99)
        payload = github.api.call_args_list[0].kwargs["body"]
        self.assertTrue(github.api.call_args_list[0].args[0].endswith("/releases/generate-notes"))
        self.assertNotIn("previous_tag_name", github.api.call_args_list[1].kwargs["body"])
        self.assertTrue(github.api.call_args_list[1].kwargs["body"]["draft"])
        self.assertEqual(payload["previous_tag_name"], "v1.0.0")
        github.api = Mock(return_value={"merged": True, "sha": "m" * 40})
        github.merge_pull_request(12, "a" * 40, "checked")
        self.assertEqual(github.api.call_args.kwargs["body"]["sha"], "a" * 40)

    def test_app_installation_is_exact_and_extra_permissions_fail_closed(self):
        github = release.GitHub("danielbyon/gpt-repo-mcp")
        expected = {"administration": "read", "checks": "write",
                    "pull_requests": "write", "metadata": "read"}
        github.api = Mock(return_value={"total_count": 1, "repositories": [{
            "full_name": github.repository, "permissions": expected,
        }]})
        with patch.dict(os.environ, {"RELEASE_INSTALLATION_PERMISSIONS": json.dumps(expected)}):
            self.assertEqual(github.app_permissions(), expected)
        github.api = Mock(return_value={"total_count": 2, "repositories": [
            {"full_name": github.repository, "permissions": expected},
            {"full_name": "other/repository", "permissions": expected},
        ]})
        with self.assertRaisesRegex(release.ReleaseError, "exactly one repository"):
            github.app_permissions()
        github.api = Mock(return_value={"total_count": 1, "repositories": [{
            "full_name": github.repository,
            "permissions": {**expected, "contents": "write"},
        }]})
        with patch.dict(os.environ, {"RELEASE_INSTALLATION_PERMISSIONS": json.dumps(
                {**expected, "contents": "write"})}), self.assertRaisesRegex(
                    release.ReleaseError, "outside its approved scope"):
            github.app_permissions()

    def test_check_run_reuse_is_bound_to_the_release_app(self):
        github = release.GitHub("danielbyon/gpt-repo-mcp")
        check = {"id": 81, "name": "Native Skill release qualification",
                 "external_id": "operation", "status": "completed",
                 "conclusion": "success", "app": {"id": 19}}
        with unittest.mock.patch.dict(os.environ, {"RELEASE_APP_ID": "19", "GITHUB_TOKEN": "t"}):
            github.api = Mock(return_value={"check_runs": [check]})
            self.assertEqual(github.create_check("a" * 40, "ready", "summary", "url", "operation"), (81, False))
            self.assertEqual(github.api.call_count, 1)
            github.api = Mock(side_effect=[{"check_runs": []}, {"id": 82, "app": {"id": 19}}])
            self.assertEqual(github.create_check("a" * 40, "ready", "summary", "url", "operation"), (82, True))
            self.assertEqual(github.api.call_count, 2)
            malformed_apps = (None, [], "not-an-app", {}, {"id": "19"}, {"id": 20})
            for app in malformed_apps:
                with self.subTest(app=app):
                    github.api = Mock(return_value={"check_runs": [dict(check, app=app)]})
                    with self.assertRaisesRegex(release.ReleaseError, "App-authored success"):
                        github.create_check(
                            "a" * 40, "ready", "summary", "url", "operation")
                    github.api = Mock(side_effect=[{"check_runs": []}, {"id": 82, "app": app}])
                    with self.assertRaisesRegex(release.ReleaseError, "authored by the installed"):
                        github.create_check(
                            "a" * 40, "ready", "summary", "url", "operation")
            missing_app = dict(check)
            missing_app.pop("app")
            github.api = Mock(return_value={"check_runs": [missing_app]})
            with self.assertRaisesRegex(release.ReleaseError, "App-authored success"):
                github.create_check("a" * 40, "ready", "summary", "url", "operation")
            github.api = Mock(side_effect=[{"check_runs": []}, {"id": 82}])
            with self.assertRaisesRegex(release.ReleaseError, "authored by the installed"):
                github.create_check("a" * 40, "ready", "summary", "url", "operation")

    def test_shared_verifier_checks_native_release_and_rejects_prerelease(self):
        prepared, version, _ = self._record()
        body = release.release_record_body(
            prepared, version, 50, 60, "v1.0.0", "predecessor",
            release.COMPATIBILITY_DISPOSITION,
            40, ["https://github.com/danielbyon/gpt-repo-mcp/actions/runs/40"],
            [{"name": "CI", "state": "SUCCESS", "bucket": "pass",
              "link": "https://github.com/danielbyon/gpt-repo-mcp/actions/runs/40",
              "workflow": "CI"}],
            [{"name": "CI", "state": "SUCCESS", "bucket": "pass",
              "link": "https://github.com/danielbyon/gpt-repo-mcp/actions/runs/41",
              "workflow": "CI"}], ["CI"],
            {"id": 44, "run_attempt": 1,
             "actor": {"id": release.OWNER_ID},
             "triggering_actor": {"id": release.OWNER_ID},
             "event": "workflow_dispatch", "head_branch": "main",
             "path": ".github/workflows/native-skill-release-controller.yml",
             "head_sha": "3" * 40}, "pullrequestreview-40",
        )
        controller = release.ReleaseController(Path("."), "danielbyon/gpt-repo-mcp")
        controller.github.release = Mock(return_value={
            "id": 71, "tag_name": "v1.1.0", "draft": False, "immutable": True,
            "prerelease": False, "assets": [], "body": body,
        })
        controller.github.resolve_tag = Mock(return_value=prepared.candidate_sha)
        controller.github.verify_native_attestation = Mock(return_value="verified")
        verified = controller.verify_published(
            71, "v1.1.0", prepared.candidate_sha,
            expected_preparation_pr=50, expected_check_run=60,
        )
        self.assertEqual(verified["preparation_record"]["candidate_sha"], prepared.candidate_sha)
        self.assertEqual(verified["attestation_result"], "verified")
        controller.github.release = Mock(return_value={
            "id": 71, "tag_name": "v1.1.0", "draft": False, "immutable": True,
            "prerelease": True, "assets": [], "body": body,
        })
        with self.assertRaisesRegex(release.ReleaseError, "final releases"):
            controller.verify_published(71, "v1.1.0", prepared.candidate_sha)

    def test_promotion_record_distinguishes_release_author_from_actual_publication_route(self):
        _, _, record = self._record()
        automated = release._promotion_pr_body(record, {
            "id": 71, "author": {"login": "github-actions[bot]"},
            "publication_actor": {
                "route": "GITHUB_TOKEN controller", "id": release.OWNER_ID,
                "run_id": "55", "run_attempt": 1,
            },
        }, "verified")
        self.assertIn("Release author: `github-actions[bot]`", automated)
        self.assertIn("publishing Owner dispatch `55`", automated)
        self.assertNotIn("Owner authorization run `44`", automated)

        d17 = release._promotion_pr_body(record, {
            "id": 72, "author": {"login": "danielbyon"},
            "publication_actor": {
                "route": "D17 Owner dispatch", "run_id": "56",
                "original_ui_actor": "not observed",
            },
        }, "verified")
        self.assertIn("original UI publisher not observed", d17)
        self.assertIn("reconciliation run `56`", d17)

    def test_draft_creation_is_checked_against_the_native_tag_and_record(self):
        prepared, version, record = self._record()
        body = release.release_record_body(
            prepared, version, 50, 60, "v1.0.0", "predecessor",
            release.COMPATIBILITY_DISPOSITION,
            40, ["https://github.com/danielbyon/gpt-repo-mcp/actions/runs/40"],
            [{"name": "CI", "state": "SUCCESS", "bucket": "pass",
              "link": "https://github.com/danielbyon/gpt-repo-mcp/actions/runs/40",
              "workflow": "CI"}],
            [{"name": "CI", "state": "SUCCESS", "bucket": "pass",
              "link": "https://github.com/danielbyon/gpt-repo-mcp/actions/runs/41",
              "workflow": "CI"}], ["CI"],
            {"id": 44, "run_attempt": 1,
             "actor": {"id": release.OWNER_ID},
             "triggering_actor": {"id": release.OWNER_ID},
             "event": "workflow_dispatch", "head_branch": "main",
             "path": ".github/workflows/native-skill-release-controller.yml",
             "head_sha": "3" * 40}, "pullrequestreview-40",
        )
        controller = release.ReleaseController(Path("."), "danielbyon/gpt-repo-mcp")
        controller.github.list_releases = Mock(return_value=[])
        controller.github.tag_exists = Mock(return_value=False)
        controller.github.generate_draft = Mock(return_value={
            "id": 72, "tag_name": "v1.1.0", "draft": True, "prerelease": False,
            "body": "notes\n" + body, "author": {"id": 41898282}, "assets": [],
            "target_commitish": prepared.candidate_sha,
        })
        controller.github.resolve_tag = Mock(side_effect=AssertionError("No draft tag exists"))
        draft = controller._create_or_resume_draft("v1.1.0", prepared.candidate_sha, "v1.0.0", body)
        self.assertEqual(draft["id"], 72)
        controller.github.generate_draft.return_value["target_commitish"] = "f" * 40
        with self.assertRaisesRegex(release.ReleaseError, "exact candidate"):
            controller._create_or_resume_draft("v1.1.0", prepared.candidate_sha, "v1.0.0", body)


class WorkflowBoundaryTests(unittest.TestCase):
    def test_controller_is_main_trusted_scoped_and_serialized(self):
        import yaml
        path = ROOT / ".github/workflows/native-skill-release-controller.yml"
        text = path.read_text()
        workflow = yaml.safe_load(text)
        triggers = workflow.get("on", workflow.get(True))
        self.assertIn("workflow_dispatch", triggers)
        self.assertIn("workflow_run", triggers)
        self.assertEqual(workflow["concurrency"]["queue"], "max")
        self.assertEqual(workflow["permissions"], {})
        jobs = workflow["jobs"]
        self.assertEqual(jobs["authorize"]["timeout-minutes"], 10)
        self.assertEqual(jobs["operate"]["timeout-minutes"], 55)
        self.assertEqual(jobs["operate"]["environment"], "release-administration")
        self.assertEqual(jobs["operate"]["permissions"]["contents"], "write")
        self.assertEqual(jobs["operate"]["permissions"]["pull-requests"], "read")
        steps = jobs["operate"]["steps"]
        runtime = steps[0]
        self.assertEqual(runtime["name"], "Provision the exact controller Python runtime")
        self.assertNotIn("env", runtime)
        runtime_script = runtime["run"]
        self.assertIn('sys.implementation.name != "cpython"', runtime_script)
        self.assertIn("sys.version_info[:2] != (3, 12)", runtime_script)
        self.assertIn('platform.machine() != "x86_64"', runtime_script)
        self.assertIn('venv="$RUNNER_TEMP/native-skill-release-controller"', runtime_script)
        self.assertIn('python3 -m venv "$venv"', runtime_script)
        self.assertIn(
            "https://files.pythonhosted.org/packages/8b/9d/b3589d3877982d4f2329302ef98a8026e7f4443c765c46cfecc8858c6b4b/pyyaml-6.0.3-cp312-cp312-manylinux2014_x86_64.manylinux_2_17_x86_64.manylinux_2_28_x86_64.whl",
            runtime_script,
        )
        self.assertIn(
            "--hash=sha256:ba1cc08a7ccde2d2ec775841541641e4548226580ab850948cbfda66a1befcdc",
            runtime_script,
        )
        for option in ("--no-index", "--no-deps", "--only-binary=:all:", "--require-hashes"):
            self.assertIn(option, runtime_script)
        self.assertIn('import yaml; assert yaml.__version__ == "6.0.3"', runtime_script)
        self.assertIn("CONTROLLER_PYTHON=%s/bin/python", runtime_script)
        for token_input in ("secrets.", "github.token", "GITHUB_TOKEN", "APP_TOKEN"):
            self.assertNotIn(token_input, runtime_script)

        checkout = next(step for step in steps if step.get("uses", "").startswith("actions/checkout@"))
        self.assertEqual(steps.index(runtime), 0)
        app = next(step for step in steps if step.get("id") == "app-token")
        self.assertLess(steps.index(runtime), steps.index(checkout))
        self.assertLess(steps.index(runtime), steps.index(app))
        self.assertEqual(checkout["with"]["ref"], "${{ github.workflow_sha }}")
        self.assertEqual(app["with"]["permission-administration"], "read")
        self.assertEqual(app["with"]["permission-checks"], "write")
        self.assertEqual(app["with"]["permission-pull-requests"], "write")
        self.assertNotIn("permission-contents", app["with"])

        controller_step = next(step for step in steps if "OPERATION" in step.get("env", {}))
        controller_run = controller_step["run"]
        interpreter = '"$CONTROLLER_PYTHON" scripts/native_skill_release.py'
        self.assertEqual(controller_run.count(interpreter), 3)
        self.assertIn(f"{interpreter} published-event", controller_run)
        self.assertIn(f"{interpreter} reconcile", controller_run)
        self.assertIn(f'{interpreter} "${{args[@]}}"', controller_run)
        self.assertEqual(
            sum(step.get("run", "").count("scripts/native_skill_release.py") for step in steps),
            3,
        )
        self.assertNotIn("$ENV", text)
        self.assertIn("WORKFLOW_SHA: ${{ github.workflow_sha }}", text)
        self.assertIn(".head_sha == $workflow_sha", text)
        self.assertIn(".commit.sha == $workflow_sha", text)
        self.assertIn(
            "Trusted controller revision is stale relative to protected main",
            (ROOT / "scripts/native_skill_release.py").read_text(),
        )
        for step in jobs["operate"]["steps"]:
            action = step.get("uses")
            if action:
                self.assertRegex(action.rsplit("@", 1)[1], r"^[0-9a-f]{40}$")

    def test_release_event_relay_has_no_credentials_or_checkout(self):
        import yaml
        path = ROOT / ".github/workflows/release-event-relay.yml"
        text = path.read_text()
        workflow = yaml.safe_load(text)
        self.assertEqual(workflow["permissions"], {})
        self.assertEqual(workflow["jobs"]["relay"]["permissions"], {})
        self.assertNotIn("secrets.", text)
        self.assertNotIn("actions/checkout", text)
        self.assertEqual(workflow.get("on", workflow.get(True))["release"]["types"], ["published"])


@patch.dict(os.environ, {"RELEASE_APP_ID": "19", "RELEASE_APP_SLUG": "release-app", "OPERATION": "draft"})
class RecoveryAndPromotionTests(unittest.TestCase):
    def _record_body(self, version_text="1.1.0", previous_tag="v1.0.0", *, prepared=None):
        if prepared is None:
            prepared = release.PreparedRevision(
                "a" * 40, "b" * 40, "c" * 40, "d" * 40,
                "e" * 40, "f" * 40, "1" * 40, "2" * 40, previous_tag,
            )
        version = release.Version.parse(version_text)
        run = {"id": 44, "run_attempt": 1,
               "actor": {"id": release.OWNER_ID},
               "triggering_actor": {"id": release.OWNER_ID},
               "event": "workflow_dispatch", "head_branch": "main",
               "path": ".github/workflows/native-skill-release-controller.yml",
               "head_sha": "3" * 40}
        check_link = "https://github.com/danielbyon/gpt-repo-mcp/actions/runs/40"
        source_checks = [{"name": "CI", "state": "SUCCESS", "bucket": "pass",
                          "link": check_link, "workflow": "CI"}]
        preparation_checks = [{"name": "CI", "state": "SUCCESS", "bucket": "pass",
                               "link": check_link + "/attempts/1", "workflow": "CI"}]
        body = release.release_record_body(
            prepared, version, 50, 60, previous_tag, "predecessor",
            release.COMPATIBILITY_DISPOSITION,
            40, [check_link], source_checks, preparation_checks, ["CI"], run, "pullrequestreview-40",
        )
        return prepared, body, release.parse_release_record(body)

    def test_open_preparation_pr_resumes_and_merges_only_its_recorded_head(self):
        with tempfile.TemporaryDirectory() as directory, unittest.mock.patch.dict(
            os.environ, {"RELEASE_APP_SLUG": "release-app"},
        ):
            fixture = GitFixture(directory)
            controller = release.ReleaseController(fixture.root, "danielbyon/gpt-repo-mcp")
            candidate = release.prepare_revisions(
                fixture.git, fixture.initial, fixture.main, "1.1.0", controller.repository,
            )
            prepared, body, record = self._record_body(prepared=candidate)
            pr = {"number": 50, "title": "chore(release): prepare v1.1.0",
                  "state": "open", "merged_at": None, "body": body,
                  "user": {"login": "release-app[bot]"},
                  "labels": [{"name": "release-administration"}]}
            controller.github.list_releases = Mock(return_value=[])
            unrelated = {
                **pr, "number": 98, "user": {"login": "contributor"},
                "body": "A contributor reuses the promotion title.",
            }
            controller.github.list_pull_requests = Mock(return_value=[unrelated, pr])
            controller._verify_preparation_record = Mock(return_value=True)
            controller.github.wait_for_required_checks = Mock()
            controller.github.required_pr_checks = Mock(return_value=json.loads(record["qualification_evidence"])["prepared"])
            controller.github.merge_pull_request = Mock(return_value={"merged": True, "sha": "9" * 40})
            controller.github.resolve_tag = Mock(return_value=prepared.candidate_sha)
            controller.github.rulesets = Mock(return_value=[])
            controller._create_or_resume_draft = Mock(return_value={"id": 72, "draft": True})
            pr_reads = 0
            def api(path, **kwargs):
                if path == f"/repos/{controller.repository}":
                    self.assertEqual(kwargs.get("token"), "github")
                    return {"full_name": controller.repository, "default_branch": "main"}
                if path.endswith("/branches/main"):
                    return {"commit": {"sha": record["base_sha"]}}
                nonlocal pr_reads
                if path.endswith("/pulls/50"):
                    pr_reads += 1
                    if pr_reads == 1:
                        return {**pr, "head": {"sha": prepared.bridge_sha},
                                "base": {"ref": "main", "sha": record["base_sha"]}}
                    return {**pr, "state": "closed", "merged_at": "2026-12-13T00:00:00Z"}
                return None
            controller.github.api = Mock(side_effect=api)
            original_run = controller.git.run
            controller.git.run = lambda *args, **kwargs: "" if args[:1] == ("fetch",) else original_run(*args, **kwargs)
            with unittest.mock.patch("native_skill_release.validate_protection", return_value=[]):
                recovered = controller._recover_preparation(
                    release.Version.parse("1.1.0"), record["source_sha"], [], "publish",
                )
            self.assertEqual(recovered[0]["id"], 72)
            controller.github.merge_pull_request.assert_called_once_with(50, prepared.bridge_sha, body)

    def test_unrelated_same_title_prs_do_not_block_app_recovery(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(
            os.environ, {"RELEASE_APP_SLUG": "release-app"},
        ):
            fixture = GitFixture(directory)
            controller = release.ReleaseController(fixture.root, "danielbyon/gpt-repo-mcp")
            version = release.Version.parse("1.1.0")
            prep_pr = {
                "number": 12, "title": "chore(release): prepare v1.1.0", "state": "open",
                "body": "unrelated contributor content", "user": {"login": "contributor"},
            }
            catalog_pr = {
                "number": 13, "title": "chore(catalog): promote v1.1.0", "state": "open",
                "body": "unrelated contributor content", "user": {"login": "contributor"},
            }
            controller.github.list_pull_requests = Mock(return_value=[prep_pr])
            self.assertIsNone(controller._recover_preparation(version, fixture.main, [], "prepare"))

            controller.github.list_pull_requests = Mock(return_value=[catalog_pr])
            record = {
                "version": "v1.1.0", "candidate_sha": "a" * 40,
                "candidate_tree": "b" * 40, "source_sha": "c" * 40,
                "source_tree": "d" * 40,
            }
            self.assertIsNone(controller._find_catalog_pr(
                version, {"id": 41}, record, fixture.main, {},
            ))
            controller.github.close_pull_request = Mock()
            controller._close_stale_catalog_pr(version, {"id": 41}, record)
            controller.github.close_pull_request.assert_not_called()

            app_prep_pr = {
                **prep_pr, "user": {"login": "release-app[bot]"},
                "body": f"Version: `v1.1.0`\nSelected source: `{('e' * 40)}`",
            }
            controller.github.list_pull_requests = Mock(return_value=[app_prep_pr])
            with self.assertRaisesRegex(release.ReleaseError, "different source"):
                controller._recover_preparation(version, fixture.main, [], "prepare")

            app_catalog_pr = {
                **catalog_pr, "user": {"login": "release-app[bot]"},
            }
            controller.github.list_pull_requests = Mock(return_value=[app_catalog_pr])
            with self.assertRaisesRegex(release.ReleaseError, "claims this catalog promotion"):
                controller._find_catalog_pr(version, {"id": 41}, record, fixture.main, {})

    def test_closed_preparation_without_record_skips_missing_author(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(
            os.environ, {"RELEASE_APP_SLUG": "release-app"},
        ):
            fixture = GitFixture(directory)
            controller = release.ReleaseController(fixture.root, "danielbyon/gpt-repo-mcp")
            version = release.Version.parse("1.1.0")
            closed_without_record = {
                "number": 14, "title": "chore(release): prepare v1.1.0",
                "state": "closed", "body": None, "user": None,
            }
            controller.github.list_pull_requests = Mock(return_value=[closed_without_record])
            with patch.object(release, "_is_release_app_authored_pr") as author_check:
                self.assertIsNone(controller._recover_preparation(
                    version, fixture.main, [], "prepare",
                ))
                author_check.assert_not_called()

            closed_with_record = {
                **closed_without_record, "body": release.RECORD_START,
            }
            controller.github.list_pull_requests = Mock(return_value=[closed_with_record])
            with self.assertRaisesRegex(release.ReleaseError, "without an author identity"):
                controller._recover_preparation(version, fixture.main, [], "prepare")

    def test_promotion_blocks_source_older_than_the_current_catalog(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = GitFixture(directory)
            catalog = json.loads((fixture.root / release.CATALOG).read_text())
            catalog["plugins"].append({
                "name": "gpt-repo-mcp",
                "source": {"source": "git-subdir",
                           "url": "https://github.com/danielbyon/gpt-repo-mcp.git",
                           "path": "./plugins/gpt-repo-mcp", "ref": "v2.0.0"},
                "policy": {"installation": "AVAILABLE", "authentication": "ON_INSTALL"},
                "category": "Developer Tools",
            })
            (fixture.root / release.CATALOG).write_text(json.dumps(catalog, indent=2) + "\n")
            git(fixture.root, "add", release.CATALOG)
            git(fixture.root, "-c", "commit.gpgsign=false", "commit", "-qm", "Promote v2.0.0")
            current = git(fixture.root, "rev-parse", "HEAD")
            git(fixture.root, "tag", "v2.0.0")
            git(fixture.root, "update-ref", "refs/remotes/origin/main", current)
            controller = release.ReleaseController(fixture.root, "danielbyon/gpt-repo-mcp")
            controller.github.ensure_label = Mock()
            controller.github.resolve_tag = Mock(return_value=current)
            controller.github.list_releases = Mock(return_value=[
                {"id": 81, "tag_name": "v1.1.0", "draft": False},
            ])
            controller.github.list_pull_requests = Mock(return_value=[])
            original_run = controller.git.run
            controller.git.run = lambda *args, **kwargs: "" if args[:1] == ("fetch",) else original_run(*args, **kwargs)
            prepared, _, record = self._record_body()
            result = controller.promote(
                {
                    "id": 81, "tag_name": "v1.1.0",
                    "resolved_target_sha": prepared.candidate_sha,
                    "author": {"login": "github-actions[bot]"},
                    "preparation_record": record, "attestation_result": "verified",
                },
                record["source_sha"], [], controller_run_id="test-run-81",
            )
            self.assertIn("BLOCKED", result["promotion"])
            controller.github.list_pull_requests.assert_called_once_with()

    def test_stale_source_closes_its_exact_open_app_promotion_pr(self):
        with tempfile.TemporaryDirectory() as directory, unittest.mock.patch.dict(
            os.environ, {"RELEASE_APP_SLUG": "release-app"},
        ):
            fixture = GitFixture(directory)
            catalog = json.loads((fixture.root / release.CATALOG).read_text())
            catalog["plugins"].append({
                "name": "gpt-repo-mcp",
                "source": {"source": "git-subdir",
                           "url": "https://github.com/danielbyon/gpt-repo-mcp.git",
                           "path": "./plugins/gpt-repo-mcp", "ref": "v2.0.0"},
                "policy": {"installation": "AVAILABLE", "authentication": "ON_INSTALL"},
                "category": "Developer Tools",
            })
            (fixture.root / release.CATALOG).write_text(json.dumps(catalog, indent=2) + "\n")
            git(fixture.root, "add", release.CATALOG)
            git(fixture.root, "-c", "commit.gpgsign=false", "commit", "-qm", "Promote v2.0.0")
            current = git(fixture.root, "rev-parse", "HEAD")
            git(fixture.root, "tag", "v2.0.0")
            git(fixture.root, "update-ref", "refs/remotes/origin/main", current)
            controller = release.ReleaseController(fixture.root, "danielbyon/gpt-repo-mcp")
            controller.github.ensure_label = Mock()
            controller.github.resolve_tag = Mock(return_value=current)
            controller.github.list_releases = Mock(return_value=[
                {"id": 81, "tag_name": "v2.1.0", "draft": False},
            ])
            prepared, _, record = self._record_body("2.1.0", "v2.0.0")
            release_record = {
                "id": 81, "tag_name": "v2.1.0",
                "resolved_target_sha": prepared.candidate_sha,
                "preparation_record": record, "attestation_result": "verified",
            }
            pr = {
                "number": 99, "title": "chore(catalog): promote v2.1.0", "state": "open",
                "user": {"login": "release-app[bot]"},
                "body": "\n".join((
                    "Release: `v2.1.0` (ID `81`)",
                    f"Target candidate: `{record['candidate_sha']}` / tree `{record['candidate_tree']}`",
                    f"Selected source: `{record['source_sha']}` / tree `{record['source_tree']}`",
                )),
            }
            unrelated = {
                **pr, "number": 98, "user": {"login": "contributor"},
                "body": "A contributor reuses the promotion title.",
            }
            controller.github.list_pull_requests = Mock(return_value=[unrelated, pr])
            controller.github.close_pull_request = Mock()
            original_run = controller.git.run
            controller.git.run = lambda *args, **kwargs: "" if args[:1] == ("fetch",) else original_run(*args, **kwargs)

            result = controller.promote(
                release_record, record["source_sha"], [], controller_run_id="test-run-99",
            )

            self.assertIn("source is behind or not descended", result["promotion"])
            controller.github.close_pull_request.assert_called_once_with(99)

    def test_catalog_merge_gate_rechecks_latest_published_release(self):
        controller = Mock(spec=release.ReleaseController)
        controller.github = Mock()
        controller.github.list_releases.return_value = [
            {"id": 81, "tag_name": "v2.1.0", "draft": False},
            {"id": 82, "tag_name": "v2.2.0", "draft": False},
        ]
        controller._close_stale_catalog_pr = Mock()
        candidate = {"id": 81, "tag_name": "v2.1.0"}
        record = {"version": "v2.1.0"}
        version = release.Version.parse("2.1.0")

        with self.assertRaisesRegex(release.ReleaseError, "no longer the latest"):
            release.ReleaseController._require_latest_published_release(
                controller, candidate, version, record,
            )

        controller._close_stale_catalog_pr.assert_called_once_with(
            version, candidate, record,
        )


class CatalogPromotionCITests(unittest.TestCase):
    def _catalogued_v1_base(self, fixture: GitFixture) -> str:
        catalog = json.loads(fixture.git.show(fixture.main, release.CATALOG))
        catalog = release.catalog_with_release(
            catalog, "danielbyon/gpt-repo-mcp",
            release.Version.parse("1.0.0"), "v1.0.0",
        )
        (fixture.root / release.CATALOG).write_text(json.dumps(catalog, indent=2) + "\n")
        git(fixture.root, "add", release.CATALOG)
        git(fixture.root, "-c", "commit.gpgsign=false", "commit", "-qm", "Catalog v1.0.0")
        return git(fixture.root, "rev-parse", "HEAD")

    def test_changed_selection_rejects_nonregular_codex_catalog(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = GitFixture(directory)
            catalogued = self._catalogued_v1_base(fixture)
            target = fixture.git.commit_tree(
                fixture.git.tree(catalogued), [catalogued], "Qualified v2.0.0 target",
            )
            fixture.git.run("tag", "v2.0.0", target)
            selected = release.catalog_with_release(
                release._load_catalog(fixture.git, target), "danielbyon/gpt-repo-mcp",
                release.Version.parse("2.0.0"), "v2.0.0",
            )
            normal_tree = fixture.git.write_tree(target, {
                release.CATALOG: (json.dumps(selected, indent=2, ensure_ascii=False) + "\n").encode(),
            })
            blob = fixture.git.blob_id(normal_tree, release.CATALOG)
            with tempfile.TemporaryDirectory() as index_dir:
                env = {"GIT_INDEX_FILE": str(Path(index_dir) / "index")}
                fixture.git.run("read-tree", target, env=env)
                fixture.git.run(
                    "update-index", "--cacheinfo", f"100755,{blob},{release.CATALOG}", env=env,
                )
                executable_tree = fixture.git.run("write-tree", env=env)
            integration = fixture.git.commit_tree(
                executable_tree, [target], "Promote v2.0.0 with executable catalog",
            )

            with self.assertRaisesRegex(release.ReleaseError, "regular file"):
                release.validate_catalog_promotion(
                    fixture.git, target, integration, Mock(), "danielbyon/gpt-repo-mcp",
                )

    def test_catalog_only_validation_uses_exact_claude_blob_identity(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = GitFixture(directory)
            original_base = fixture.main
            crlf_claude = fixture.git.show(original_base, release.CLAUDE_CATALOG).replace(
                b"\n", b"\r\n",
            )
            base_tree = fixture.git.write_tree(original_base, {
                release.CLAUDE_CATALOG: crlf_claude,
            })
            base = fixture.git.commit_tree(base_tree, [original_base], "CRLF Claude catalog")
            target = fixture.git.commit_tree(
                fixture.git.tree(base), [base], "Qualified v2.0.0 target",
            )
            fixture.git.run("tag", "v2.0.0", target)
            controller = release.ReleaseController(fixture.root, "danielbyon/gpt-repo-mcp")
            expected = release.catalog_with_release(
                release._load_catalog(fixture.git, target), "danielbyon/gpt-repo-mcp",
                release.Version.parse("2.0.0"), "v2.0.0",
            )
            proposed_tree = controller._catalog_tree(target, expected)
            controller._validate_catalog_only(target, proposed_tree, expected)

            changed_claude_tree = fixture.git.write_tree(target, {
                release.CATALOG: (json.dumps(expected, indent=2, ensure_ascii=False) + "\n").encode(),
                release.CLAUDE_CATALOG: crlf_claude + b"\r\n",
            })
            with self.assertRaisesRegex(release.ReleaseError, "Claude catalog changed"):
                controller._validate_catalog_only(target, changed_claude_tree, expected)

            bad_mode_tree = fixture.git.write_tree(target, {
                release.CATALOG: (json.dumps(expected, indent=2, ensure_ascii=False) + "\n").encode(),
            })
            blob = fixture.git.blob_id(bad_mode_tree, release.CLAUDE_CATALOG)
            with tempfile.TemporaryDirectory() as index_dir:
                env = {"GIT_INDEX_FILE": str(Path(index_dir) / "index")}
                fixture.git.run("read-tree", target, env=env)
                fixture.git.run(
                    "update-index", "--cacheinfo", f"100755,{blob},{release.CLAUDE_CATALOG}", env=env,
                )
                bad_mode_tree = fixture.git.run("write-tree", env=env)
            bad_mode_commit = fixture.git.commit_tree(
                bad_mode_tree, [target], "Invalid Claude catalog mode",
            )
            with self.assertRaisesRegex(release.ReleaseError, "regular file"):
                controller._validate_catalog_only(
                    bad_mode_commit, controller._catalog_tree(bad_mode_commit, expected), expected,
                )

    def test_catalog_promotion_rejects_line_ending_only_changes_to_unchanged_blobs(self):
        for path in (release.CATALOG, release.CLAUDE_CATALOG):
            with self.subTest(path=path), tempfile.TemporaryDirectory() as directory:
                fixture = GitFixture(directory)
                base = fixture.main
                original = fixture.git.show(base, path)
                crlf = original.replace(b"\n", b"\r\n")
                tree = fixture.git.write_tree(base, {path: crlf})
                integration = fixture.git.commit_tree(
                    tree, [base], "Change only catalog line endings",
                )

                with self.assertRaisesRegex(release.ReleaseError, "(?i)catalog"):
                    release.validate_catalog_promotion(
                        fixture.git, base, integration, Mock(),
                        repository="danielbyon/gpt-repo-mcp",
                    )

    def test_same_tag_catalog_metadata_changes_are_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = GitFixture(directory)
            base = self._catalogued_v1_base(fixture)
            catalog = json.loads(fixture.git.show(base, release.CATALOG))
            catalog["plugins"][0]["policy"]["installation"] = "ALWAYS"
            tree = fixture.git.write_tree(base, {
                release.CATALOG: json.dumps(catalog, indent=2).encode() + b"\n",
            })
            integration = fixture.git.commit_tree(tree, [base], "Change catalog policy")

            with self.assertRaisesRegex(release.ReleaseError, "without a new qualified selection"):
                release.validate_catalog_promotion(
                    fixture.git, base, integration, Mock(),
                )

    def test_claude_catalog_bytes_must_stay_unchanged_during_promotion(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = GitFixture(directory)
            base = self._catalogued_v1_base(fixture)
            claude = fixture.git.show(base, release.CLAUDE_CATALOG)
            tree = fixture.git.write_tree(base, {release.CLAUDE_CATALOG: claude + b"\n"})
            integration = fixture.git.commit_tree(tree, [base], "Change Claude catalog bytes")

            with self.assertRaisesRegex(release.ReleaseError, "Claude catalog changed"):
                release.validate_catalog_promotion(
                    fixture.git, base, integration, Mock(),
                )

    def test_forward_catalog_target_is_integrated_and_descends_from_previous_release(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = GitFixture(directory)
            base = self._catalogued_v1_base(fixture)
            fixture.write_package("1.1.0")
            git(fixture.root, "add", release.PACKAGE)
            git(fixture.root, "-c", "commit.gpgsign=false", "commit", "-qm", "Prepare v1.1.0")
            candidate = git(fixture.root, "rev-parse", "HEAD")
            git(fixture.root, "tag", "v1.1.0", candidate)
            catalog = json.loads((fixture.root / release.CATALOG).read_text())
            catalog = release.catalog_with_release(
                catalog, "danielbyon/gpt-repo-mcp",
                release.Version.parse("1.1.0"), "v1.1.0",
            )
            (fixture.root / release.CATALOG).write_text(json.dumps(catalog, indent=2) + "\n")
            git(fixture.root, "add", release.CATALOG)
            git(fixture.root, "-c", "commit.gpgsign=false", "commit", "-qm", "Promote v1.1.0")
            integration = git(fixture.root, "rev-parse", "HEAD")

            with self.assertRaisesRegex(release.ReleaseError, "PR base"):
                release.validate_catalog_promotion(fixture.git, base, integration, Mock())
            base = candidate
            verified: list[tuple[str, str]] = []
            release.validate_catalog_promotion(
                fixture.git, base, integration,
                lambda tag, sha: verified.append((tag, sha)),
            )
            self.assertEqual(verified, [("v1.1.0", candidate)])

            def reject_unqualified(tag: str, sha: str) -> None:
                raise release.ReleaseError(f"{tag} is not a verified native release at {sha}")

            with self.assertRaisesRegex(release.ReleaseError, "not a verified native release"):
                release.validate_catalog_promotion(
                    fixture.git, base, integration, reject_unqualified,
                )

    def test_first_selection_cannot_skip_immutable_verification(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = GitFixture(directory)
            integrated = self._catalogued_v1_base(fixture)
            verifier = Mock(side_effect=release.ReleaseError("not immutable"))
            with self.assertRaisesRegex(release.ReleaseError, "not immutable"):
                release.validate_catalog_promotion(fixture.git, fixture.main, integrated, verifier)
            verifier.assert_called_once_with("v1.0.0", fixture.initial)

    def test_catalog_ci_rejects_semver_downgrade(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = GitFixture(directory)
            base = self._catalogued_v1_base(fixture)
            git(fixture.root, "tag", "v0.9.0", fixture.initial)
            catalog = json.loads((fixture.root / release.CATALOG).read_text())
            catalog = release.catalog_with_release(
                catalog, "danielbyon/gpt-repo-mcp",
                release.Version.parse("0.9.0"), "v0.9.0",
            )
            (fixture.root / release.CATALOG).write_text(json.dumps(catalog, indent=2) + "\n")
            git(fixture.root, "add", release.CATALOG)
            git(fixture.root, "-c", "commit.gpgsign=false", "commit", "-qm", "Downgrade catalog")
            integration = git(fixture.root, "rev-parse", "HEAD")

            with self.assertRaisesRegex(release.ReleaseError, "increase"):
                release.validate_catalog_promotion(fixture.git, base, integration, lambda tag, sha: None)

    def test_catalog_ci_rejects_higher_semver_from_disconnected_history(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = GitFixture(directory)
            base = self._catalogued_v1_base(fixture)
            orphan = fixture.git.commit_tree(
                fixture.git.tree(fixture.initial), [], "Unrelated v2.0.0 candidate",
            )
            git(fixture.root, "tag", "v2.0.0", orphan)
            catalog = json.loads((fixture.root / release.CATALOG).read_text())
            catalog = release.catalog_with_release(
                catalog, "danielbyon/gpt-repo-mcp",
                release.Version.parse("2.0.0"), "v2.0.0",
            )
            catalog_bytes = (json.dumps(catalog, indent=2) + "\n").encode()
            bridge_tree = fixture.git.write_tree(base, {release.CATALOG: catalog_bytes})
            bridge = fixture.git.commit_tree(
                bridge_tree, [orphan, base], "Synthetic protected catalog bridge",
            )
            integration = fixture.git.commit_tree(
                bridge_tree, [base, bridge], "Synthetic protected integration",
            )

            with self.assertRaisesRegex(release.ReleaseError, "PR base"):
                release.validate_catalog_promotion(fixture.git, base, integration, lambda tag, sha: None)

    def test_preparation_rechecks_the_version_floor_after_main_advances(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = GitFixture(directory)
            fixture.write_package("2.0.0")
            git(fixture.root, "add", release.PACKAGE)
            git(fixture.root, "-c", "commit.gpgsign=false", "commit", "-qm", "Integrate v2.0.0")
            current = git(fixture.root, "rev-parse", "HEAD")
            git(fixture.root, "tag", "v2.0.0")
            git(fixture.root, "update-ref", "refs/remotes/origin/main", current)
            git(fixture.root, "remote", "add", "origin", str(fixture.root))
            controller = release.ReleaseController(fixture.root, "danielbyon/gpt-repo-mcp")
            def api(path, *, token):
                self.assertEqual(token, "github")
                if path == "/repos/danielbyon/gpt-repo-mcp":
                    return {"full_name": "danielbyon/gpt-repo-mcp", "default_branch": "main"}
                self.assertEqual(path, "/repos/danielbyon/gpt-repo-mcp/branches/main")
                return {"commit": {"sha": current}}

            controller.github.api = Mock(side_effect=api)
            controller.github.list_releases = Mock(return_value=[])
            controller.github.close_pull_request = Mock()

            prepared = Mock(source_sha=fixture.initial, candidate_sha=fixture.initial)

            with self.assertRaisesRegex(release.ReleaseError, "no longer newer than current v2.0.0"):
                controller._refresh_preparation_base(
                    prepared, release.Version.parse("1.5.0"), "predecessor",
                    {"number": 71},
                )

            controller.github.close_pull_request.assert_called_once_with(71)



class CorrectionRegressionTests(unittest.TestCase):
    """Cover release manifest, catalog, and source integrity regressions."""

    def _package_files_with_lockfile(self, lockfile: bytes) -> dict[str, bytes]:
        manifest = json.dumps(
            {"name": "gpt-repo-mcp", "version": "1.0.0"}, indent=2,
        ).encode() + b"\n"
        skills = {
            f"{release.PACKAGE}/skills/{name}/SKILL.md": (
                b"Release SemVer: 1.0.0\n"
                b"Canonical documentation: https://github.com/danielbyon/gpt-repo-mcp/blob/v1.0.0/docs/\n"
            )
            for name in release.SKILLS
        }
        return {
            f"{release.PACKAGE}/plugin.json": manifest,
            "package-lock.json": lockfile,
            **skills,
        }

    def _base_without_catalog(self, fixture: GitFixture) -> str:
        """Build a commit whose tree excludes the production catalog files."""
        names = fixture.git.run(
            "ls-tree", "-r", "--name-only", fixture.initial).splitlines()
        keep = [name for name in names
                if name not in (release.CATALOG, release.CLAUDE_CATALOG)]
        index = fixture.root / ".git" / "test-index"
        env = {"GIT_INDEX_FILE": str(index)}
        fixture.git.run("read-tree", fixture.initial, env=env)
        for name in (release.CATALOG, release.CLAUDE_CATALOG):
            fixture.git.run("update-index", "--force-remove", name, env=env)
        tree = fixture.git.run("write-tree", env=env)
        index.unlink(missing_ok=True)
        return fixture.git.commit_tree(tree, [fixture.initial], "Base without catalog")

    def test_catalog_promotion_accepts_only_guarded_empty_initial_catalog_pair(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = GitFixture(directory)
            base_sha = self._base_without_catalog(fixture)
            verify_release = Mock()
            release.validate_catalog_promotion(
                fixture.git, base_sha, fixture.main, verify_release,
                repository="danielbyon/gpt-repo-mcp",
            )
            verify_release.assert_not_called()

            def rejected(files, base=base_sha):
                tree = fixture.git.write_tree(fixture.main, files)
                integration = fixture.git.commit_tree(
                    tree, [fixture.main], "Invalid catalog introduction",
                )
                with self.assertRaises(release.ReleaseError):
                    release.validate_catalog_promotion(
                        fixture.git, base, integration, verify_release,
                        repository="danielbyon/gpt-repo-mcp",
                    )
                verify_release.assert_not_called()

            nonempty = json.loads(fixture.git.show(fixture.main, release.CATALOG))
            nonempty["plugins"] = [{"name": "unapproved"}]
            rejected({release.CATALOG: json.dumps(nonempty, sort_keys=True).encode() + b"\n"})
            selected = release.catalog_with_release(
                json.loads(fixture.git.show(fixture.main, release.CATALOG)),
                "danielbyon/gpt-repo-mcp", release.Version.parse("1.0.0"), "v1.0.0",
            )
            rejected({release.CATALOG: json.dumps(selected, sort_keys=True).encode() + b"\n"})
            wrong_identity = json.loads(fixture.git.show(fixture.main, release.CATALOG))
            wrong_identity["name"] = "unapproved-marketplace"
            rejected({release.CATALOG: json.dumps(wrong_identity, sort_keys=True).encode() + b"\n"})
            rejected({release.CATALOG: b"{not json"})
            rejected({release.CLAUDE_CATALOG: b"{not json"})
            wrong_owner = json.loads(fixture.git.show(fixture.main, release.CLAUDE_CATALOG))
            wrong_owner["owner"] = {"name": "unapproved"}
            rejected({release.CLAUDE_CATALOG: json.dumps(wrong_owner, sort_keys=True).encode() + b"\n"})
            partial_tree = fixture.git.write_tree(base_sha, {
                release.CATALOG: fixture.git.show(fixture.main, release.CATALOG),
            })
            partial_base = fixture.git.commit_tree(partial_tree, [base_sha], "Partial catalog base")
            with self.assertRaisesRegex(release.ReleaseError, "both catalog files"):
                release.validate_catalog_promotion(
                    fixture.git, partial_base, fixture.main, verify_release,
                    repository="danielbyon/gpt-repo-mcp",
                )
            verify_release.assert_not_called()

    def test_catalog_introduction_requires_absent_base_and_empty_catalog(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = GitFixture(directory)
            # A base that already carries a catalog is a promotion, not an
            # introduction, even when the integration catalog is empty.
            with self.assertRaisesRegex(release.ReleaseError, "promotion"):
                release.validate_catalog_introduction(
                    fixture.git, fixture.initial, fixture.main)

            # With a base that has no catalog, an empty valid catalog is the
            # accepted first introduction.
            base_sha = self._base_without_catalog(fixture)
            release.validate_catalog_introduction(fixture.git, base_sha, fixture.main)

    def test_catalog_introduction_rejects_malformed_or_selected_release(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = GitFixture(directory)
            base_sha = self._base_without_catalog(fixture)

            # A malformed catalog fails rather than passing as a bypass.
            malformed_tree = fixture.git.write_tree(fixture.main, {
                release.CATALOG: b"{not json"
            })
            malformed = fixture.git.commit_tree(malformed_tree, [fixture.main], "Malformed")
            with self.assertRaises(release.ReleaseError):
                release.validate_catalog_introduction(fixture.git, base_sha, malformed)

            # A catalog that already selects a release is a promotion.
            selected = json.loads(fixture.git.show(fixture.main, release.CATALOG))
            selected = release.catalog_with_release(
                selected, "danielbyon/gpt-repo-mcp",
                release.Version.parse("1.0.0"), "v1.0.0")
            selected_tree = fixture.git.write_tree(fixture.main, {
                release.CATALOG: json.dumps(selected, indent=2).encode() + b"\n"
            })
            selected_sha = fixture.git.commit_tree(selected_tree, [fixture.main], "Selected")
            with self.assertRaisesRegex(release.ReleaseError, "promotion"):
                release.validate_catalog_introduction(fixture.git, base_sha, selected_sha)

    def test_catalog_introduction_rejects_duplicate_plugins_keys(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = GitFixture(directory)
            base_sha = self._base_without_catalog(fixture)
            ambiguous = fixture.git.write_tree(fixture.main, {
                release.CATALOG: (
                    b'{"plugins":[{"name":"gpt-repo-mcp"}],"plugins":[]}\n'
                ),
            })
            integration = fixture.git.commit_tree(
                ambiguous, [fixture.main], "Duplicate plugin catalog keys",
            )

            with self.assertRaisesRegex(release.ReleaseError, "duplicate JSON keys"):
                release.validate_catalog_introduction(fixture.git, base_sha, integration)

    def test_lockfile_transform_leaves_dependency_versions_unchanged(self):
        lock = {
            "name": "gpt-repo-mcp",
            "version": "1.0.0",
            "packages": {
                "": {"name": "gpt-repo-mcp", "version": "1.0.0"},
                "node_modules/forwarded": {
                    "version": "1.0.0",
                    "resolved": "https://registry.npmjs.org/forwarded/-/forwarded-1.0.0.tgz",
                },
            },
        }
        files = {
            f"{release.PACKAGE}/plugin.json": json.dumps(
                {"name": "gpt-repo-mcp", "version": "1.0.0"}, indent=2).encode() + b"\n",
            "package-lock.json": json.dumps(lock, indent=2).encode(),
        }
        for name in release.SKILLS:
            files[f"{release.PACKAGE}/skills/{name}/SKILL.md"] = (
                b"Release SemVer: 1.0.0\n"
                b"Canonical documentation: https://github.com/danielbyon/gpt-repo-mcp/blob/v1.0.0/docs/\n"
            )
        transformed = release.update_package_metadata(
            files, release.Version.parse("1.1.0"), "danielbyon/gpt-repo-mcp")
        rewritten = json.loads(transformed["package-lock.json"])
        self.assertEqual(rewritten["version"], "1.1.0")
        self.assertEqual(rewritten["packages"][""]["version"], "1.1.0")
        # The dependency entry keeps its original version and resolved URL.
        self.assertEqual(rewritten["packages"]["node_modules/forwarded"]["version"], "1.0.0")
        self.assertIn("forwarded-1.0.0.tgz",
                      rewritten["packages"]["node_modules/forwarded"]["resolved"])

    def test_lockfile_transform_rejects_duplicate_root_version_keys(self):
        manifest = json.dumps({"name": "gpt-repo-mcp", "version": "1.0.0"}, indent=2).encode()
        skills = {
            f"{release.PACKAGE}/skills/{name}/SKILL.md": (
                b"Release SemVer: 1.0.0\n"
                b"Canonical documentation: https://github.com/danielbyon/gpt-repo-mcp/blob/v1.0.0/docs/\n"
            )
            for name in release.SKILLS
        }
        malformed_lockfiles = (
            b'{\n  "name": "gpt-repo-mcp",\n  "version": "1.0.0",\n'
            b'  "version": "1.0.0",\n  "packages": {"": {"version": "1.0.0"}}\n}\n',
            b'{\n  "name": "gpt-repo-mcp",\n  "version": "1.0.0",\n'
            b'  "packages": {"": {"version": "1.0.0", "version": "1.0.0"}}\n}\n',
        )
        for lockfile in malformed_lockfiles:
            with self.subTest(lockfile=lockfile):
                files = {
                    f"{release.PACKAGE}/plugin.json": manifest,
                    "package-lock.json": lockfile,
                    **skills,
                }
                with self.assertRaisesRegex(release.ReleaseError, "duplicate JSON keys"):
                    release.update_package_metadata(
                        files, release.Version.parse("1.1.0"), "danielbyon/gpt-repo-mcp",
                    )

    def test_lockfile_transform_rejects_non_object_shapes(self):
        malformed_lockfiles = (
            b"[]\n",
            b'{"version":"1.0.0","packages":[]}\n',
            b'{"version":"1.0.0","packages":{"":"invalid"}}\n',
            b'{"version":"1.0.0","packages":{"":{"version":"1.0.0"},'
            b'"node_modules/example":[]}}\n',
        )
        for lockfile in malformed_lockfiles:
            with self.subTest(lockfile=lockfile):
                with self.assertRaisesRegex(release.ReleaseError, "lockfile"):
                    release.update_package_metadata(
                        self._package_files_with_lockfile(lockfile),
                        release.Version.parse("1.1.0"), "danielbyon/gpt-repo-mcp",
                    )

    def test_lockfile_transform_updates_root_version_when_dependency_is_first(self):
        lock = {
            "name": "gpt-repo-mcp",
            "version": "1.0.0",
            "packages": {
                "node_modules/forwarded": {
                    "version": "1.0.0",
                    "resolved": "https://registry.npmjs.org/forwarded/-/forwarded-1.0.0.tgz",
                },
                "": {"name": "gpt-repo-mcp", "version": "1.0.0"},
            },
        }
        files = self._package_files_with_lockfile(
            json.dumps(lock, indent=2).encode() + b"\n",
        )

        transformed = release.update_package_metadata(
            files, release.Version.parse("1.1.0"), "danielbyon/gpt-repo-mcp",
        )
        rewritten = json.loads(transformed["package-lock.json"])

        self.assertEqual(rewritten["version"], "1.1.0")
        self.assertEqual(rewritten["packages"][""]["version"], "1.1.0")
        self.assertEqual(rewritten["packages"]["node_modules/forwarded"]["version"], "1.0.0")

    def test_grandfathered_tags_require_verified_target(self):
        with tempfile.TemporaryDirectory() as directory:
            fixture = GitFixture(directory)
            # A tag matching a verified name and target is grandfathered.
            fixture.git.run("tag", "v0.2.0", release.GRANDFATHERED_TAGS["v0.2.0"]
                            if False else fixture.initial)
            # The fixture tag points at the fixture commit, not the verified
            # target, so it must not be grandfathered.
            self.assertFalse(release._grandfathered_match(fixture.git, "v0.2.0"))
            # An unknown SemVer tag is never grandfathered.
            self.assertFalse(release._grandfathered_match(fixture.git, "v9.9.9"))

    def test_released_skill_documentation_link_must_be_pinned(self):
        skill = (
            b"---\nname: gpt-repo-mcp\ndescription: A useful Skill description\n---\n"
            b"Release SemVer: 1.1.0\n"
            b"Canonical documentation: https://github.com/danielbyon/gpt-repo-mcp/blob/feature/x/docs/\n"
        )
        files = {
            f"{release.PACKAGE}/plugin.json": json.dumps(
                {"name": "gpt-repo-mcp", "version": "1.1.0"}, indent=2).encode() + b"\n",
            f"{release.PACKAGE}/skills/{release.SKILLS[0]}/SKILL.md": skill,
        }
        with self.assertRaisesRegex(release.ReleaseError, "not pinned"):
            release.validate_package_metadata(
                files, release.Version.parse("1.1.0"), "danielbyon/gpt-repo-mcp")




class ReleaseStatePreparationTests(unittest.TestCase):
    """_release_state must only treat a trusted, labeled preparation PR with a
    durable record as the in-flight first release."""

    def setUp(self):
        patcher = patch.dict(os.environ, {"RELEASE_APP_SLUG": "release-app"})
        patcher.start()
        self.addCleanup(patcher.stop)

    def _controller(self, releases, prs, catalog_plugins=None):
        controller = Mock(spec=release.ReleaseController)
        controller.repository = "danielbyon/gpt-repo-mcp"
        controller.github = Mock()
        controller.github.list_releases.return_value = releases
        controller.github.list_pull_requests.return_value = prs
        controller.github.pull_request_details = {}

        def api(path, **_kwargs):
            if path.endswith("/branches/main"):
                return {"commit": {"sha": "b" * 40}}
            if "/pulls/" in path:
                number = int(path.rsplit("/", 1)[1])
                return controller.github.pull_request_details.get(number)
            raise AssertionError(f"Unexpected GitHub API path in release-state test: {path}")

        controller.github.api.side_effect = api
        controller.git = Mock()
        controller._load_catalog = None
        return controller

    def _patch_catalog(self, controller, plugins):
        catalog = {"name": "danielbyon-gpt-repo-mcp", "plugins": plugins}
        controller.github.api.side_effect = lambda path, **kw: (
            {"commit": {"sha": "b" * 40}} if path.endswith("branches/main") else
            controller.github.api_original(path, **kw))
        return catalog

    def test_stale_unlabeled_merged_pr_does_not_enable_initial_exception(self):
        controller = self._controller([], [], catalog_plugins=[])
        # A merged preparation PR without a durable record or label is stale.
        stale = {"title": "chore(release): prepare v9.9.9", "state": "closed",
                 "merged_at": "2026-01-01", "body": "no record", "labels": []}
        controller.github.list_pull_requests.return_value = [stale]
        controller.git.tags.return_value = []
        with patch.object(release, "_load_catalog", return_value={
                "name": "danielbyon-gpt-repo-mcp", "plugins": []}):
            state = release.ReleaseController._release_state(
                controller, release.Version.parse("9.9.9"))
        self.assertEqual(state, "historical-tags-only")

    def test_trusted_labeled_merged_pr_enables_initial_exception(self):
        controller = self._controller([], [], catalog_plugins=[])
        with patch.dict(os.environ, {"RELEASE_APP_ID": "12345", "OPERATION": "publish"}):
            return self._trusted_merged_pr_state(controller)

    def _trusted_merged_pr_state(self, controller):
        prepared = release.PreparedRevision(
            "a" * 40, "b" * 40, "c" * 40, "d" * 40,
            "e" * 40, "f" * 40, "1" * 40, "2" * 40, "v1.0.0",
        )
        version = release.Version.parse("1.1.0")
        run = {"id": 44, "run_attempt": 1,
               "actor": {"id": release.OWNER_ID},
               "triggering_actor": {"id": release.OWNER_ID},
               "event": "workflow_dispatch", "head_branch": "main",
               "path": ".github/workflows/native-skill-release-controller.yml",
               "head_sha": "3" * 40}
        check_link = "https://github.com/danielbyon/gpt-repo-mcp/actions/runs/40"
        source_checks = [{"name": "CI", "state": "SUCCESS", "bucket": "pass",
                          "link": check_link, "workflow": "CI"}]
        preparation_checks = [{"name": "CI", "state": "SUCCESS", "bucket": "pass",
                               "link": check_link + "/attempts/1", "workflow": "CI"}]
        body = release.release_record_body(
            prepared, version, 50, 60, "v1.0.0", "predecessor",
            release.COMPATIBILITY_DISPOSITION,
            40, [check_link], source_checks, preparation_checks, ["CI"], run,
            "pullrequestreview-40",
        )
        trusted = {
            "number": 71,
            "title": "chore(release): prepare v1.1.0", "state": "closed",
            "merged_at": "2026-01-01", "body": body,
            "labels": [{"name": "release-administration"}],
            "user": {"login": "release-app[bot]"},
            "merged_by": {"id": 41898282},
        }
        controller.github.list_pull_requests.return_value = [
            {key: value for key, value in trusted.items() if key != "merged_by"}
        ]
        controller.github.pull_request_details[71] = trusted
        controller.git.tags.return_value = []
        with patch.dict(os.environ, {"RELEASE_APP_SLUG": "release-app"}):
            with patch.object(release, "_load_catalog", return_value={
                    "name": "danielbyon-gpt-repo-mcp", "plugins": []}):
                state = release.ReleaseController._release_state(
                    controller, release.Version.parse("1.1.0"))
        self.assertEqual(state, "preparation-merged")

    def test_missing_detailed_merged_actor_fails_closed(self):
        controller = self._controller([], [], catalog_plugins=[])
        with patch.dict(os.environ, {"RELEASE_APP_ID": "12345", "OPERATION": "publish"}):
            self._trusted_merged_pr_state(controller)
        controller.github.pull_request_details[71].pop("merged_by")
        with patch.dict(os.environ, {"RELEASE_APP_ID": "12345", "OPERATION": "publish"}):
            with patch.object(release, "_load_catalog", return_value={
                    "name": "danielbyon-gpt-repo-mcp", "plugins": []}):
                with self.assertRaisesRegex(release.ReleaseError, "omitted the merged preparation actor"):
                    release.ReleaseController._release_state(
                        controller, release.Version.parse("1.1.0"))

    def test_detailed_merge_timestamp_must_match_list_response(self):
        controller = self._controller([], [], catalog_plugins=[])
        with patch.dict(os.environ, {"RELEASE_APP_ID": "12345", "OPERATION": "publish"}):
            self._trusted_merged_pr_state(controller)
            controller.github.pull_request_details[71]["merged_at"] = "2026-01-02"
            with patch.object(release, "_load_catalog", return_value={
                    "name": "danielbyon-gpt-repo-mcp", "plugins": []}):
                with self.assertRaisesRegex(release.ReleaseError, "merge facts changed"):
                    release.ReleaseController._release_state(
                        controller, release.Version.parse("1.1.0"))

    def test_malformed_record_does_not_enable_initial_exception(self):
        controller = self._controller([], [], catalog_plugins=[])
        malformed = {
            "title": "chore(release): prepare v1.1.0", "state": "closed",
            "merged_at": "2026-01-01",
            "body": "x" + release.RECORD_START + " not-a-record" + release.RECORD_END,
            "labels": [{"name": "release-administration"}],
        }
        controller.github.list_pull_requests.return_value = [malformed]
        controller.git.tags.return_value = []
        with patch.object(release, "_load_catalog", return_value={
                "name": "danielbyon-gpt-repo-mcp", "plugins": []}):
            state = release.ReleaseController._release_state(controller, release.Version.parse("1.1.0"))
        self.assertEqual(state, "historical-tags-only")



    def test_stale_trusted_pr_for_other_version_is_rejected(self):
        controller = self._controller([], [], catalog_plugins=[])
        with patch.dict(os.environ, {"RELEASE_APP_ID": "12345", "OPERATION": "publish"}):
            prepared = release.PreparedRevision(
                "a" * 40, "b" * 40, "c" * 40, "d" * 40,
                "e" * 40, "f" * 40, "1" * 40, "2" * 40, "v1.0.0",
            )
            version = release.Version.parse("1.1.0")
            run = {"id": 44, "run_attempt": 1,
                   "actor": {"id": release.OWNER_ID},
                   "triggering_actor": {"id": release.OWNER_ID},
                   "event": "workflow_dispatch", "head_branch": "main",
                   "path": ".github/workflows/native-skill-release-controller.yml",
                   "head_sha": "3" * 40}
            check_link = "https://github.com/danielbyon/gpt-repo-mcp/actions/runs/40"
            source_checks = [{"name": "CI", "state": "SUCCESS", "bucket": "pass",
                              "link": check_link, "workflow": "CI"}]
            preparation_checks = [{"name": "CI", "state": "SUCCESS", "bucket": "pass",
                                   "link": check_link + "/attempts/1", "workflow": "CI"}]
            # A trusted merged preparation for a different version.
            body = release.release_record_body(
                prepared, release.Version.parse("2.0.0"), 50, 60, "v1.0.0",
                "predecessor", release.COMPATIBILITY_DISPOSITION, 40, [check_link], source_checks,
                preparation_checks, ["CI"], run, "pullrequestreview-40",
            )
            stale = {
                "number": 72,
                "title": "chore(release): prepare v2.0.0", "state": "closed",
                "merged_at": "2026-01-01", "body": body,
                "labels": [{"name": "release-administration"}],
                "user": {"login": "release-app[bot]"},
                "merged_by": {"id": 41898282},
            }
            controller.github.list_pull_requests.return_value = [
                {key: value for key, value in stale.items() if key != "merged_by"}
            ]
            controller.github.pull_request_details[72] = stale
            controller.git.tags.return_value = []
            with patch.dict(os.environ, {"RELEASE_APP_SLUG": "release-app"}):
                with patch.object(release, "_load_catalog", return_value={
                        "name": "danielbyon-gpt-repo-mcp", "plugins": []}):
                    with self.assertRaisesRegex(release.ReleaseError, "No trusted merged preparation"):
                        release.ReleaseController._release_state(
                            controller, release.Version.parse("1.1.0"))



    def test_malformed_label_entries_do_not_crash_state_inspection(self):
        controller = self._controller([], [], catalog_plugins=[])
        # A preparation PR whose labels contain non-dict and name-less entries
        # must be ignored rather than raising AttributeError.
        malformed = {
            "title": "chore(release): prepare v1.1.0", "state": "closed",
            "merged_at": "2026-01-01",
            "body": "x" + release.RECORD_START + " not-a-record" + release.RECORD_END,
            "labels": [None, "release-administration", {"name": None}, 42],
        }
        controller.github.list_pull_requests.return_value = [malformed]
        controller.git.tags.return_value = []
        with patch.object(release, "_load_catalog", return_value={
                "name": "danielbyon-gpt-repo-mcp", "plugins": []}):
            state = release.ReleaseController._release_state(controller, release.Version.parse("1.1.0"))
        self.assertEqual(state, "historical-tags-only")



    def test_preparation_merged_state_skips_grandfathered_predecessor(self):
        controller = self._controller([], [], catalog_plugins=[])
        controller.git.resolve.return_value = release.GRANDFATHERED_TAGS["v0.2.0"]
        with patch.object(release, "select_previous_tag", return_value="v0.2.0"):
            state = "preparation-merged"
            result = release.ReleaseController._previous(controller, "a" * 40, state)
        self.assertIsNone(result)


    def test_subsequent_release_without_reachable_predecessor_fails_closed(self):
        controller = self._controller([], [], catalog_plugins=[])
        controller._initial_release.side_effect = lambda state: state in (
            "historical-tags-only", "preparation-merged",
        )
        with patch.object(release, "select_previous_tag", return_value=None):
            with self.assertRaisesRegex(release.ReleaseError, "No reachable immutable predecessor"):
                release.ReleaseController._previous(
                    controller, "a" * 40, "qualified-and-promoted",
                )




    def test_stale_open_preparation_for_other_version_is_rejected(self):
        controller = self._controller([], [], catalog_plugins=[])
        with patch.dict(os.environ, {"RELEASE_APP_ID": "12345", "OPERATION": "publish"}):
            prepared = release.PreparedRevision(
                "a" * 40, "b" * 40, "c" * 40, "d" * 40,
                "e" * 40, "f" * 40, "1" * 40, "2" * 40, "v1.0.0",
            )
            run = {"id": 44, "run_attempt": 1,
                   "actor": {"id": release.OWNER_ID},
                   "triggering_actor": {"id": release.OWNER_ID},
                   "event": "workflow_dispatch", "head_branch": "main",
                   "path": ".github/workflows/native-skill-release-controller.yml",
                   "head_sha": "3" * 40}
            check_link = "https://github.com/danielbyon/gpt-repo-mcp/actions/runs/40"
            source_checks = [{"name": "CI", "state": "SUCCESS", "bucket": "pass",
                              "link": check_link, "workflow": "CI"}]
            preparation_checks = [{"name": "CI", "state": "SUCCESS", "bucket": "pass",
                                   "link": check_link + "/attempts/1", "workflow": "CI"}]
            # An open preparation for a different version.
            body = release.release_record_body(
                prepared, release.Version.parse("2.0.0"), 50, 60, "v1.0.0",
                "predecessor", release.COMPATIBILITY_DISPOSITION, 40, [check_link], source_checks,
                preparation_checks, ["CI"], run, "pullrequestreview-40",
            )
            stale_open = {
                "title": "chore(release): prepare v2.0.0", "state": "open",
                "merged_at": None, "body": body,
                "labels": [{"name": "release-administration"}],
            }
            controller.github.list_pull_requests.return_value = [stale_open]
            controller.git.tags.return_value = []
            with patch.object(release, "_load_catalog", return_value={
                    "name": "danielbyon-gpt-repo-mcp", "plugins": []}):
                # A stale open preparation for another version does not enable
                # the initial-release exception; the state falls through to the
                # historical-tags-only classification.
                state = release.ReleaseController._release_state(
                    controller, release.Version.parse("1.1.0"))
            self.assertEqual(state, "historical-tags-only")



    def test_malformed_pr_payloads_do_not_crash_state_inspection(self):
        controller = self._controller([], [], catalog_plugins=[])
        # Non-dict entries and non-string titles must be ignored, not crash.
        controller.github.list_pull_requests.return_value = [
            None, "not-a-dict", 42,
            {"title": None}, {"title": 123},
            {"title": "chore(release): prepare v1.1.0", "state": "open"},
        ]
        controller.git.tags.return_value = []
        with patch.object(release, "_load_catalog", return_value={
                "name": "danielbyon-gpt-repo-mcp", "plugins": []}):
            state = release.ReleaseController._release_state(
                controller, release.Version.parse("1.1.0"))
        self.assertEqual(state, "historical-tags-only")



    def test_empty_app_slug_fails_closed(self):
        controller = self._controller([], [], catalog_plugins=[])
        trusted = {
            "title": "chore(release): prepare v1.1.0", "state": "closed",
            "merged_at": "2026-01-01", "body": "x",
            "labels": [{"name": "release-administration"}],
            "user": {"login": "[bot]"},
            "merged_by": {"id": 41898282},
        }
        controller.github.list_pull_requests.return_value = [trusted]
        controller.git.tags.return_value = []
        with patch.dict(os.environ, {"RELEASE_APP_SLUG": ""}):
            with patch.object(release, "_load_catalog", return_value={
                    "name": "danielbyon-gpt-repo-mcp", "plugins": []}):
                with self.assertRaisesRegex(release.ReleaseError, "RELEASE_APP_SLUG"):
                    release.ReleaseController._release_state(
                        controller, release.Version.parse("1.1.0"))


    def test_initial_candidate_qualification_survives_recovery_states(self):
        controller = self._controller([], [], catalog_plugins=[])
        prepared = release.PreparedRevision(
            "a" * 40, "b" * 40, "c" * 40, "d" * 40,
            "e" * 40, "f" * 40, "1" * 40, "2" * 40, None,
        )
        recovery_states = (
            "historical-tags-only", "preparation-interrupted", "preparation-merged",
            "draft-created", "published-not-promoted", "qualified-and-promoted",
        )
        disposition = "focused-pass:issuecomment-42"
        source = {
            "compatibility": disposition,
            "affected_hosts": ["ChatGPT Workspace", "Codex"],
            "substantive_tree": "f" * 40,
        }
        controller._initial_release = lambda state: release.ReleaseController._initial_release(
            controller, state)
        controller._initial_compatibility = Mock(return_value=disposition)

        for observed_state in recovery_states:
            with self.subTest(state=observed_state):
                controller._release_state.return_value = observed_state
                state = release.ReleaseController._release_state_for_preparation(
                    controller, release.Version.parse("1.0.0"), prepared, "initial",
                )
                self.assertEqual(state, "preparation-merged")
                self.assertEqual(
                    release.ReleaseController._compatibility(
                        controller, source, prepared.source_sha, state),
                    disposition,
                )

        self.assertEqual(controller._initial_compatibility.call_count, len(recovery_states))
        controller._initial_compatibility.assert_has_calls(
            [call(source, disposition) for _ in recovery_states],
        )
        later_preparation = release.PreparedRevision(
            "a" * 40, "b" * 40, "c" * 40, "d" * 40,
            "e" * 40, "f" * 40, "1" * 40, "2" * 40, "v1.0.0",
        )
        controller._release_state.return_value = "qualified-and-promoted"
        state = release.ReleaseController._release_state_for_preparation(
            controller, release.Version.parse("1.1.0"), later_preparation, "predecessor",
        )
        self.assertEqual(state, "qualified-and-promoted")
        baseline_sha = "9" * 40
        controller._first_qualified_compatibility_baseline.return_value = (
            baseline_sha, "v1.0.0", "baseline-acceptance", "baseline-tree",
        )
        controller._compatibility_contract.return_value = {
            "ChatGPT Workspace": ("unchanged",),
            "Codex": ("unchanged",),
        }
        empty_catalog = {"name": "danielbyon-gpt-repo-mcp", "plugins": []}
        promoted_catalog = release.catalog_with_release(
            empty_catalog, controller.repository, release.Version.parse("1.0.0"), "v1.0.0",
        )

        def catalog_for(commit):
            return empty_catalog if commit == baseline_sha else promoted_catalog

        controller.git.show.return_value = (
            b"## 5. Verification\n### ChatGPT Workspace\nworkspace\n"
            b"### Codex CLI and Desktop\ncodex\n### Claude Code\nclaude\n"
            b"### Owner-controlled migration\nmigration\n## 6. Recovery\n"
        )
        with patch.object(
                release, "_decode_json",
                side_effect=lambda *_args: {"name": "gpt-repo-mcp", "version": "1.0.0"}), \
                patch.object(
                    release, "_load_catalog",
                    side_effect=lambda _git, commit: catalog_for(commit),
                ):
            self.assertEqual(
                release.ReleaseController._compatibility(
                    controller, {"compatibility": "reuse", "affected_hosts": []},
                    later_preparation.source_sha, state,
                ),
                release.COMPATIBILITY_DISPOSITION,
            )
        controller._first_qualified_compatibility_baseline.assert_called_once_with()

        missing_predecessor = replace(later_preparation, previous_tag=None)
        with self.assertRaisesRegex(release.ReleaseError, "lacks a recorded predecessor"):
            release.ReleaseController._release_state_for_preparation(
                controller, release.Version.parse("1.1.0"), missing_predecessor,
                "predecessor",
            )

    def test_first_qualified_baseline_uses_exact_verified_initial_release(self):
        controller = self._controller([], [])
        initial_record = {
            "version": "v1.0.0",
            "source_sha": "a" * 40,
            "source_tree": "c" * 40,
            "candidate_sha": "b" * 40,
            "candidate_tree": "d" * 40,
            "bridge_sha": "e" * 40,
            "bridge_tree": "f" * 40,
            "base_sha": "1" * 40,
            "base_tree": "2" * 40,
            "preparation_pr": "51",
            "preparation_check_run": "61",
            "source_pr": "53",
            "source_check_links": "https://github.com/danielbyon/gpt-repo-mcp/actions/runs/40",
            "qualification_mode": "initial",
            "previous_tag": "none",
            "qualification_evidence": json.dumps({
                "required": ["CI"],
                "source": [{
                    "name": "CI", "state": "SUCCESS", "bucket": "pass",
                    "link": "https://github.com/danielbyon/gpt-repo-mcp/actions/runs/40",
                    "workflow": "CI",
                }],
                "prepared": [{
                    "name": "CI", "state": "SUCCESS", "bucket": "pass",
                    "link": "https://github.com/danielbyon/gpt-repo-mcp/actions/runs/40/attempts/1",
                    "workflow": "CI",
                }],
                "app_check": {
                    "id": "61", "sha": "b" * 40, "tree": "d" * 40,
                    "app_id": "12345", "status": "completed", "conclusion": "success",
                },
            }),
        }
        controller.github.list_releases.return_value = [
            {"id": 52, "tag_name": "v1.1.0", "draft": False},
            {"id": 50, "tag_name": "v1.0.0", "draft": False},
            {"id": 49, "tag_name": "v2.0.0", "draft": True},
        ]
        controller.github.resolve_tag.return_value = "b" * 40
        controller.verify_published.return_value = {
            "id": 50, "tag_name": "v1.0.0", "resolved_target_sha": "b" * 40,
            "preparation_record": initial_record,
        }
        controller._verify_preparation_record.return_value = {
            "acceptance": "initial-acceptance",
            "substantive_tree": "initial-substantive-tree",
        }

        with patch.dict(os.environ, {"RELEASE_APP_ID": "12345"}):
            baseline = release.ReleaseController._first_qualified_compatibility_baseline(
                controller,
            )

        self.assertEqual(
            baseline,
            ("a" * 40, "v1.0.0", "initial-acceptance", "initial-substantive-tree"),
        )
        controller.verify_published.assert_called_once_with(50, "v1.0.0", "b" * 40)
        controller._verify_preparation_record.assert_called_once_with(
            initial_record, 51, 61, ["CI"],
            allow_durable_evidence=True, return_source=True,
        )

    def test_first_qualified_baseline_rejects_release_without_initial_provenance(self):
        controller = self._controller([], [])
        record = {
            "version": "v1.0.0",
            "source_sha": "a" * 40,
            "candidate_sha": "b" * 40,
            "preparation_pr": "51",
            "preparation_check_run": "61",
            "qualification_mode": "predecessor",
            "previous_tag": "none",
            "qualification_evidence": json.dumps({"required": ["CI"]}),
        }
        controller.github.list_releases.return_value = [
            {"id": 50, "tag_name": "v1.0.0", "draft": False},
        ]
        controller.github.resolve_tag.return_value = "b" * 40
        controller.verify_published.return_value = {
            "id": 50, "tag_name": "v1.0.0", "resolved_target_sha": "b" * 40,
            "preparation_record": record,
        }

        with self.assertRaisesRegex(release.ReleaseError, "initial compatibility baseline"):
            release.ReleaseController._first_qualified_compatibility_baseline(controller)

    def test_initial_compatibility_is_bound_and_requires_both_advertised_hosts(self):
        with tempfile.TemporaryDirectory() as directory:
            controller = release.ReleaseController(
                Path(directory), "danielbyon/gpt-repo-mcp",
            )
            controller.github = Mock()
            disposition = "focused-pass:issuecomment-42"
            tree = "f" * 40
            controller.github.api.return_value = {
                "id": 42,
                "user": {"id": release.OWNER_ID},
                "issue_url": (
                    "https://api.github.com/repos/danielbyon/gpt-repo-mcp/issues/100"
                ),
                "body": (
                    f"Compatibility PASS {tree} ChatGPT Workspace and Codex\n"
                    "Checked initial discovery and invocation on both hosts"
                ),
            }
            source = {
                "substantive_tree": tree,
                "affected_hosts": ["ChatGPT Workspace", "Codex"],
            }

            self.assertEqual(
                controller._initial_compatibility(source, disposition), disposition,
            )
            controller.github.api.assert_called_once_with(
                "/repos/danielbyon/gpt-repo-mcp/issues/comments/42", token="github",
            )
            with self.assertRaisesRegex(release.ReleaseError, "both supported hosts"):
                controller._initial_compatibility(
                    {**source, "affected_hosts": ["Codex"]}, disposition,
                )




class CheckRunAppGuardTests(unittest.TestCase):
    """A check-run listing without a well-formed App id must never satisfy a
    publication gate, and must not raise while release state is inspected."""

    def setUp(self):
        app_id = patch.dict(os.environ, {"RELEASE_APP_ID": "12345"})
        app_id.start()
        self.addCleanup(app_id.stop)

    def test_fixture_restores_preexisting_release_app_id(self):
        with patch.dict(os.environ, {"RELEASE_APP_ID": "54321"}):
            probe = CheckRunAppGuardTests(
                methodName="test_fixture_restores_preexisting_release_app_id",
            )
            probe.setUp()
            self.assertEqual(os.environ["RELEASE_APP_ID"], "12345")
            probe.doCleanups()
            self.assertEqual(os.environ["RELEASE_APP_ID"], "54321")

    def _data(self):
        return {"release_id": 7, "tag": "v1.1.0", "target": "a" * 40}

    def _listing(self, *rows):
        return {"check_runs": list(rows), "total_count": len(rows)}

    def _github_with(self, listing):
        github = Mock()
        github.repository = "danielbyon/gpt-repo-mcp"
        github.api.return_value = listing
        return github

    def test_absent_app_field_is_not_publication_evidence(self):
        row = {"id": 1, "name": release.PUBLICATION_CHECK, "status": "completed",
               "conclusion": "success", "external_id": release._publication_key({"release_id": 7, "tag": "v1.1.0", "target": "a" * 40}) + "9:bbb"}
        github = self._github_with(self._listing(row))
        self.assertEqual(release._publication_checks(github, self._data()), [])

    def test_null_app_field_is_not_publication_evidence(self):
        row = {"id": 1, "name": release.PUBLICATION_CHECK, "app": None,
               "status": "completed", "conclusion": "success",
               "external_id": release._publication_key({"release_id": 7, "tag": "v1.1.0", "target": "a" * 40}) + "9:bbb"}
        github = self._github_with(self._listing(row))
        self.assertEqual(release._publication_checks(github, self._data()), [])

    def test_malformed_app_field_does_not_raise_and_is_not_evidence(self):
        for app in ("12345", {"id": "12345"}, {"id": None}, [], 7):
            row = {"id": 1, "name": release.PUBLICATION_CHECK, "app": app,
                   "status": "completed", "conclusion": "success",
                   "external_id": release._publication_key({"release_id": 7, "tag": "v1.1.0", "target": "a" * 40}) + "9:bbb"}
            github = self._github_with(self._listing(row))
            self.assertEqual(release._publication_checks(github, self._data()), [],
                             f"app={app!r} must not satisfy the gate")

    def test_well_formed_app_id_still_matches(self):
        key = release._publication_key(self._data())
        row = {"id": 1, "name": release.PUBLICATION_CHECK, "app": {"id": 12345},
               "status": "completed", "conclusion": "success",
               "external_id": key + "9:bbb"}
        github = self._github_with(self._listing(row))
        self.assertEqual(release._publication_checks(github, self._data()), [row])

    def test_unrelated_check_never_satisfies_the_gate(self):
        row = {"id": 1, "name": "Some other check", "app": {"id": 12345},
               "status": "completed", "conclusion": "success",
               "external_id": release._publication_key({"release_id": 7, "tag": "v1.1.0", "target": "a" * 40}) + "9:bbb"}
        github = self._github_with(self._listing(row))
        self.assertEqual(release._publication_checks(github, self._data()), [])




class ControlledGitHub(release.GitHub):
    """Model GitHub at the HTTP and CLI boundaries. Git commits and merges are real."""

    def __init__(self, root):
        import shutil
        super().__init__("danielbyon/fixture")
        self.root = root
        self.git = release.GitRepository(root)
        self.prs, self.releases, self.native, self.checks = {}, {}, {}, {}
        self.default_branch = "main"
        self.protected_checks = {}
        self.issued_check_run_ids = set()
        self.rule_suite_summaries = []
        self.rule_suite_details = {}
        self.compatibility_comments = []
        self.attestation_retry_modes = []
        self.attestation_recovery_modes = []
        self._attestation_release_id = None
        self.permissions = {"administration": "read", "checks": "write",
                            "pull_requests": "write", "metadata": "read"}
        self.owner = {"id": release.OWNER_ID}
        self.actions = {"id": 41898282, "login": "github-actions[bot]"}
        self.immutable = True
        self.read_only = False
        self.catalog_ci_job = False
        self.rules = AuthorizationAndProtectionTests()
        self.rules.setUp()
        self.rules.ruleset["rules"][0]["parameters"]["required_status_checks"] = [
            {"context": context, "integration_id": release.GITHUB_ACTIONS_INTEGRATION_ID}
            for context in sorted(release.PROTECTED_MAIN_REQUIRED_CHECKS)
        ]
        self.rules.ruleset["rules"][1]["parameters"].update(
            required_approving_review_count=0,
            dismiss_stale_reviews_on_push=False,
            require_last_push_approval=False,
            require_code_owner_review=False,
            required_reviewers=[],
            require_extra_approval_for_unattributed_changes=True,
        )
        git(root, "init", "-q", "-b", "main")
        git(root, "config", "user.name", "Fixture")
        git(root, "config", "user.email", "fixture@example.invalid")
        shutil.copytree(ROOT / release.PACKAGE, root / release.PACKAGE)
        for path in (release.CATALOG, release.CLAUDE_CATALOG,
                     "docs/RELEASE_CHECKLIST.md", "docs/SETUP.md",
                     "docs/skill-releases.md", *release.METADATA_PATHS):
            dest = root / path
            dest.parent.mkdir(exist_ok=True, parents=True)
            dest.write_text((ROOT / path).read_text().replace("danielbyon/gpt-repo-mcp", self.repository))
        # The exercise stays valid on the preparation and promotion PRs themselves.
        manifest = json.loads((root / release.METADATA_PATHS[0]).read_text())
        current = manifest["version"]
        for path in release.METADATA_PATHS:
            dest = root / path
            dest.write_text(dest.read_text().replace(f'"version": "{current}"', '"version": "1.0.0"')
                            .replace("Release SemVer: " + current, "Release SemVer: 1.0.0")
                            .replace("/blob/v" + current + "/", "/blob/v1.0.0/"))
        catalog = root / release.CATALOG
        data = json.loads(catalog.read_text())
        data["plugins"] = [{
            "name": "gpt-repo-mcp",
            "source": {
                "source": "git-subdir",
                "url": "https://github.com/" + self.repository + ".git",
                "path": "./" + release.PACKAGE,
                "ref": "v1.0.0",
            },
            "policy": {"installation": "AVAILABLE", "authentication": "ON_INSTALL"},
            "category": "Developer Tools",
        }]
        catalog.write_text(json.dumps(data, indent=2) + "\n")
        # Carry the shared server metadata at the qualified development version.
        (root / "package.json").write_text(json.dumps({
            "name": "gpt-repo-mcp", "version": "1.0.0"}, indent=2) + "\n")
        (root / "package-lock.json").write_text(json.dumps({
            "name": "gpt-repo-mcp", "version": "1.0.0",
            "packages": {"": {"name": "gpt-repo-mcp", "version": "1.0.0"}}}, indent=2) + "\n")
        (root / "CHANGELOG.md").write_text("# Changelog\n")
        git(root, "add", ".")
        git(root, "-c", "commit.gpgsign=false", "commit", "-qm", "Initial release")
        git(root, "tag", "v1.0.0")
        self.releases[1] = {"id": 1, "tag_name": "v1.0.0", "draft": False,
                            "immutable": True, "prerelease": False}
        base = self.git.resolve("main")
        tree = self.git.write_tree(base, {"feature.txt": b"reviewed\n"})
        head = self.git.commit_tree(tree, [base], "Substantive implementation")
        self.source = self.git.commit_tree(tree, [base, head], "Owner-approved integration")
        self.prs[1] = {"number": 1, "title": "Implementation",
                       "base": {"ref": "main", "sha": base,
                                "repo": {"id": 7300, "full_name": self.repository,
                                         "name": "fixture"}},
                       "head": {"sha": head}, "merge_commit_sha": self.source,
                       "state": "closed", "merged_at": "2026-01-02T00:00:00Z", "merged_by": self.owner,
                       "user": {"id": 17, "login": "maintainer"}, "body": "Substantive PR"}
        self.reviews = {1: [{
            "id": 70, "user": {"id": 18}, "state": "APPROVED",
            "commit_id": head, "submitted_at": "2026-01-01T12:00:00Z",
        }]}
        self.add_ci(1, head)
        suite_summary = {
            "id": 301, "actor_id": release.OWNER_ID, "actor_name": "danielbyon",
            "before_sha": base, "after_sha": self.source, "ref": "refs/heads/main",
            "repository_id": 7300, "repository_name": "fixture",
            "pushed_at": "2026-01-02T00:00:00Z", "result": "pass",
            "evaluation_result": "fail",
        }
        self.rule_suite_summaries = [suite_summary]
        self.rule_suite_details = {301: {
            **suite_summary,
            "rule_evaluations": [
                {"rule_source": {"type": "ruleset", "id": 1, "name": "PR policy"},
                 "enforcement": "active", "result": "pass", "rule_type": "pull_request",
                 "metadata": {"pull_request": {
                     "id": 9001, "number": 1, "user": {"id": 17},
                 }}},
                {"rule_source": {"type": "ruleset", "id": 1, "name": "CI policy"},
                 "enforcement": "active", "result": "pass",
                 "rule_type": "required_status_checks",
                 "metadata": {"checks": [
                     {"id": 203 + index, "context": context, "state": "success",
                      "type": "check_run",
                      "app": {"id": release.GITHUB_ACTIONS_INTEGRATION_ID,
                              "slug": "github-actions"}}
                     for index, context in enumerate(
                         sorted(release.PROTECTED_MAIN_REQUIRED_CHECKS))
                 ]}},
                {"rule_source": {"type": "ruleset", "id": 2, "name": "Advisory"},
                 "enforcement": "evaluate", "result": "fail",
                 "rule_type": "commit_message_pattern"},
            ],
        }}
        self.acceptance = {"verdict": "READY", "base": base, "head": head, "tree": tree,
                           "independent_review": "accepted", "orchestrator_inspection": "accepted",
                           "required_ci": "passed", "checks": self.checks[1], "compatibility": "reuse",
                           "compatibility_reference": self.git.resolve("v1.0.0")}
        git(root, "checkout", "-q", "--detach")
        git(root, "update-ref", "refs/heads/main", self.source)
        git(root, "remote", "add", "origin", str(root))
        self.start(44, "publish")

    def start(self, run, operation, event="workflow_dispatch"):
        main = self.git.resolve("main")
        path = ".github/workflows/native-skill-release-controller.yml"
        os.environ.update(GITHUB_REF="refs/heads/main", GITHUB_RUN_ID=str(run),
                          GITHUB_RUN_ATTEMPT="1", GITHUB_WORKFLOW_SHA=main,
                          GITHUB_WORKFLOW_REF=f"{self.repository}/{path}@refs/heads/main",
                          GITHUB_REPOSITORY=self.repository, OPERATION=operation,
                          RELEASE_APP_ID="19", RELEASE_APP_SLUG="fixture",
                          RELEASE_INSTALLATION_PERMISSIONS=json.dumps(self.permissions),
                          QUALIFIED_FIXTURE_SHA=self.source, RELEASE_COMPATIBILITY_HOLD="")
        self.native[f"actions/runs/{run}"] = {
            "id": run, "run_attempt": 1, "event": event, "head_branch": "main",
            "display_title": "Native Skill release " + operation,
            "head_sha": main, "actor": self.owner, "triggering_actor": self.owner, "path": path}

        if operation == "reconcile":
            item = self.releases[max(self.releases)]
            self.native[f"actions/runs/{run}"]["display_title"] = (
                f"Native Skill release reconcile {item['id']} {item['tag_name']} "
                f"{item['target_commitish']} 2 302")

    def add_ci(self, number, head):
        run = 100 + number
        common = {"head_sha": head, "status": "completed", "conclusion": "success", "run_attempt": 1}
        self.native[f"actions/runs/{run}"] = dict(common, id=run, event="pull_request",
                                                  path=".github/workflows/ci.yml")
        contexts = [release.CI_CONTEXT] + [
            context for context in sorted(release.PROTECTED_MAIN_REQUIRED_CHECKS)
            if context != release.CI_CONTEXT
        ]
        self.protected_checks[number] = []
        for index, context in enumerate(contexts):
            job = 200 + number if index == 0 else 200 + number * 10 + index
            steps = ([{"name": n, "conclusion": "success"} for n in (
                "Verify revision and check committed diff", "Validate exact release candidate")]
                if context == release.CI_CONTEXT else [])
            self.native[f"actions/jobs/{job}"] = dict(
                common, id=job, run_id=run, name=context, steps=steps,
            )
            self.native[f"check-runs/{job}"] = dict(
                common, id=job, name=context, app={"slug": "github-actions"},
            )
            self.protected_checks[number].append({
                "name": context, "state": "SUCCESS", "bucket": "pass", "workflow": "CI",
                "link": release._run_url(self.repository, f"{run}/job/{job}"),
            })
        self.checks[number] = [
            check for check in self.protected_checks[number]
            if check["name"] == release.CI_CONTEXT
        ]

    def required_pr_checks(self, number, required, *, timeout=None):
        checks = [check for check in self.protected_checks[number]
                  if check["name"] in required]
        release.validate_required_checks(checks, required)
        return checks

    def command(self, *args, token="app", **kwargs):
        assert token == "github"
        assert args[:2] == ("pr", "checks")
        return json.dumps(self.checks[int(args[2])])

    def _command_result(self, *args, token, timeout, check):
        assert token == "github"
        assert args == (
            "release", "verify", args[2], "--repo", self.repository, "--format", "json",
        )
        target_sha = self.git.resolve(args[2])
        return subprocess.CompletedProcess(
            ["gh", *args], 0,
            _native_attestation_evidence(
                target_sha, repository=self.repository,
                release_id=self._attestation_release_id, tag=args[2],
            ),
            "",
        )

    def verify_native_attestation(
        self, release_id, tag, target_sha, source_sha, *, retry_availability=False,
        timeout_recovery=None, preparation_pr=None, check_run_id=None,
    ):
        self.attestation_retry_modes.append(retry_availability)
        self.attestation_recovery_modes.append(timeout_recovery)
        self._attestation_release_id = release_id
        return super().verify_native_attestation(
            release_id, tag, target_sha, source_sha,
            retry_availability=retry_availability, timeout_recovery=timeout_recovery,
            preparation_pr=preparation_pr, check_run_id=check_run_id,
        )

    def api(self, path, *, method="GET", body=None, token="app", check=True):
        if self.catalog_ci_job:
            assert token == "github" and method == "GET", (method, path, token)
        if self.read_only:
            assert token in ("github", "app") and method == "GET", (method, path, token)
        if path == f"/repos/{self.repository}":
            assert token == "github" and method == "GET"
            return {"full_name": self.repository, "default_branch": self.default_branch}
        key = path.removeprefix(f"/repos/{self.repository}/").split("?")[0]
        if self.read_only and (key == "rulesets" or key.startswith("rulesets/")):
            assert token == "app", ("ruleset reads must use the App token", key, token)
        if self.read_only and key.startswith("pulls/") and key.endswith("/reviews"):
            assert token == "github", ("review reads must use the workflow token", key, token)
        if key in self.native:
            return self.native[key].copy()
        if key == "actions/runs":
            rows = [r for r in self.native.values() if r.get("event") == "release"]
            return {"workflow_runs": rows, "total_count": len(rows)}
        if key == "branches/main":
            return {"commit": {"sha": self.git.resolve("main")}}
        if key == "rulesets/rule-suites":
            return list(self.rule_suite_summaries)
        if key.startswith("rulesets/rule-suites/"):
            suite_id = int(key.rsplit("/", 1)[1])
            return self.rule_suite_details.get(suite_id)
        if key == "rulesets":
            return [{"id": 1}]
        if key == "rulesets/1":
            return self.rules.ruleset
        if key == "immutable-releases":
            return {"enabled": self.immutable}
        if key == "actions/permissions/workflow":
            return {"default_workflow_permissions": "read", "can_approve_pull_request_reviews": False}
        if key == "/installation/repositories":
            return {"total_count": 1, "repositories": [{"full_name": self.repository}]}
        if key.startswith("labels/"):
            return {"name": key.split("/")[1]}
        if key.startswith("issues/") and key.endswith("/labels"):
            self.prs[int(key.split("/")[1])]["labels"] = [{"name": body["labels"][0]}]
            return []
        if key.endswith("/pulls") and key.startswith("commits/"):
            return [pr for pr in self.prs.values() if pr.get("merge_commit_sha") == key.split("/")[1]]
        if key.startswith("pulls/") and key.endswith("/reviews"):
            return list(self.reviews.get(int(key.split("/")[1]), []))
        if key == f"issues/{release.QUALIFICATION_ISSUE}/comments":
            return list(self.compatibility_comments)
        if key == "issues/1/comments":
            return [{"id": 7, "user": self.owner,
                     "issue_url": f"https://api.github.com/repos/{self.repository}/issues/1",
                     "created_at": "2026-01-01", "updated_at": "2026-01-01",
                     "body": "Readiness\nAccepted integration: " + json.dumps(self.acceptance) + "\nREADY"}]
        if key == "pulls":
            if method == "GET":
                return list(self.prs.values())
            assert token == "app"
            head = self.git.resolve(body["head"])
            base = self.git.resolve("main")
            n = len(self.prs) + 1
            self.prs[n] = dict(body, number=n, state="open", user={"login": "fixture[bot]"},
                head={"sha": head, "ref": body["head"], "repo": {"full_name": self.repository}},
                base={"ref": "main", "sha": base}, labels=[])
            integration = self.git.commit_tree(self.git.tree(head), [base, head], "Synthetic PR CI")
            git(self.root, "checkout", "--detach", "-q", integration)
            if body["head"].startswith("skill-release/prepare-"):
                release.validate_candidate(self.git, base, head, self.repository)
            self.catalog_ci(base, integration)
            self.add_ci(n, head)
            return self.prs[n].copy()
        if key.startswith("pulls/"):
            pr = self.prs[int(key.split("/")[1])]
            if key.endswith("/merge"):
                head = pr["head"]["sha"]
                base = self.git.resolve("main")
                assert token == "github" and body["sha"] == head and base == pr["base"]["sha"]
                sha = self.git.commit_tree(self.git.tree(head), [base, head], body["commit_message"])
                git(self.root, "update-ref", "refs/heads/main", sha)
                pr.update(state="closed", merged_by=self.actions,
                          merged_at="2026-01-03T00:00:00Z", merge_commit_sha=sha)
                return {"merged": True, "sha": sha}
            if method == "PATCH":
                pr.update(body)
            return pr.copy()
        if key.endswith("/check-runs"):
            checks = [r for k, r in self.native.items() if k.startswith("check-runs/")
                      and r["head_sha"] == key.split("/")[1]]
            return {"total_count": len(checks), "check_runs": checks}
        if key == "check-runs" and method == "POST":
            assert token == "app"
            number = {release.PUBLICATION_CHECK: 400, "Native Skill catalog publication evidence": 500}.get(
                body["name"], 300) + len(self.prs)
            while number in self.issued_check_run_ids or f"check-runs/{number}" in self.native:
                number += 1
            self.issued_check_run_ids.add(number)
            self.native[f"check-runs/{number}"] = dict(body, id=number, app={"id": 19})
            return self.native[f"check-runs/{number}"]
        if key.startswith("git/ref/tags/"):
            return None
        if key.startswith("commits/refs/tags/"):
            return {"sha": self.git.resolve(key.removeprefix("commits/"))}
        if key.startswith("contents/"):
            return {"content": release.base64.b64encode(self.git.show("main", release.CATALOG))}
        if key == "releases/generate-notes":
            self.notes = body
            return {"name": "Native title", "body": "Native notes"}
        if key == "releases":
            if method == "GET":
                return list(self.releases.values())
            n = len(self.releases) + 1
            self.releases[n] = dict(body, id=n, author=self.actions, assets=[], immutable=False)
            return self.releases[n].copy()
        if key.startswith("releases/tags/"):
            return next(r for r in self.releases.values() if r["tag_name"] == key.split("/")[-1])
        if key.startswith("releases/"):
            n = int(key.split("/")[1])
            if method == "PATCH":
                # The publish PATCH carries the validated candidate target so the
                # published tag cannot depend on a draft target edited later.
                assert token == "github" and body.get("draft") is False
                assert body.get("prerelease") is False
                assert body.get("tag_name") == self.releases[n]["tag_name"]
                target_sha = body.get("target_commitish")
                assert target_sha == self.releases[n]["target_commitish"]
                self.releases[n].update(body)
                self.publish_fixture(n, target_sha)
            return self.releases[n].copy()
        if key.startswith(("actions/", "check-runs/")):
            if check:
                raise release.ReleaseError("Native evidence unavailable")
            return None
        raise AssertionError((method, key))

    def publish_fixture(self, number, target_sha=None):
        item = self.releases[number]
        target_sha = target_sha or item["target_commitish"]
        item["target_commitish"] = target_sha
        git(self.root, "tag", item["tag_name"], target_sha)
        item.update(immutable=True, draft=False, prerelease=False,
                    published_at="2026-01-04T00:00:00Z")


    def catalog_ci(self, base, integration):
        controller = release.ReleaseController(self.root, self.repository)
        controller.github = self
        controller._first_qualified_compatibility_baseline = lambda: (
            self.source, "v1.0.0",
            f"pr:1:{self.source}:{self.git.tree(self.source)}",
            self.git.tree(self.source),
        )
        previous_read_only = self.read_only
        previous_catalog_ci_job = self.catalog_ci_job
        self.read_only = True
        self.catalog_ci_job = True
        try:
            release.validate_catalog_promotion(self.git, base, integration,
                                               controller.verify_catalog_release, self.repository)
        finally:
            self.read_only = previous_read_only
            self.catalog_ci_job = previous_catalog_ci_job


class LifecycleTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        env = patch.dict(os.environ)
        env.start()
        self.addCleanup(env.stop)
        os.environ.pop("GITHUB_STEP_SUMMARY", None)
        self.root = Path(directory.name)
        self.hub = ControlledGitHub(self.root)
        self.controller = release.ReleaseController(self.root, self.hub.repository)
        self.controller.github = self.hub
        # Lifecycle tests model an already verified first release. The exact
        # baseline-record verifier is covered separately, so these tests do not
        # rebuild that full historical workflow for every recovery scenario.
        baseline = (
            self.hub.source, "v1.0.0",
            f"pr:1:{self.hub.source}:{self.hub.git.tree(self.hub.source)}",
            self.hub.git.tree(self.hub.source),
        )
        baseline_lookup = patch.object(
            self.controller, "_first_qualified_compatibility_baseline",
            return_value=baseline,
        )
        baseline_lookup.start()
        self.addCleanup(baseline_lookup.stop)

    def _advance_workflow_tree(self):
        hub = self.hub
        current = hub.git.resolve("main")
        tree = hub.git.write_tree(current, {".github/workflows/example.yml": b"name: Changed workflow\n"})
        advanced = hub.git.commit_tree(tree, [current], "Advance workflow tree")
        git(self.root, "update-ref", "refs/heads/main", advanced)
        return advanced

    def test_workflow_parity_preserves_historical_sources_with_an_identical_workflow_tree(self):
        hub = self.hub
        source_with_workflow = self._advance_workflow_tree()
        tree = hub.git.write_tree(source_with_workflow, {"readme-fixture.md": b"Updated docs\n"})
        newer_main = hub.git.commit_tree(tree, [source_with_workflow], "Only docs advance")
        self.assertNotEqual(source_with_workflow, newer_main)
        self.controller._require_workflow_parity(source_with_workflow, newer_main)

    def test_workflow_parity_fails_closed_for_unreadable_or_non_tree_entries(self):
        hub = self.hub
        with self.assertRaisesRegex(release.ReleaseError, "Could not read workflow tree"):
            self.controller._require_workflow_parity("0" * 40, hub.source)
        tree = hub.git.write_tree(hub.source, {".github/workflows": b"not a directory\n"})
        not_a_tree = hub.git.commit_tree(tree, [hub.source], "Unexpected workflows file")
        with self.assertRaisesRegex(release.ReleaseError, "Malformed workflow tree entry"):
            self.controller._require_workflow_parity(not_a_tree, not_a_tree)

    def test_workflow_parity_blocks_historical_source_before_writes(self):
        hub = self.hub
        self._advance_workflow_tree()
        hub.start(44, "draft")
        with patch.object(hub, "read_only", True):
            with self.assertRaisesRegex(release.ReleaseError, "workflow tree does not match"):
                self.controller.prepare("1.1.0", hub.source, "draft")
        self.assertEqual(list(hub.prs), [1])
        self.assertEqual(list(hub.releases), [1])
        self.assertEqual(hub.git.run("for-each-ref", "refs/heads/skill-release"), "")

    def test_workflow_parity_requires_authenticated_default_main_before_writes(self):
        hub = self.hub
        hub.default_branch = "different"
        hub.start(44, "publish")
        with patch.object(hub, "read_only", True):
            with self.assertRaisesRegex(release.ReleaseError, "authenticated repository default branch"):
                self.controller.prepare("1.1.0", None, "publish")
        self.assertEqual(list(hub.prs), [1])
        self.assertEqual(list(hub.releases), [1])

    def test_workflow_parity_rechecks_after_generating_draft_notes(self):
        hub = self.hub
        hub.start(44, "draft")
        api = hub.api

        def advance_after_notes(path, **kwargs):
            result = api(path, **kwargs)
            if path.endswith("/releases/generate-notes") and kwargs.get("method") == "POST":
                self._advance_workflow_tree()
            return result

        with patch.object(hub, "api", side_effect=advance_after_notes) as calls:
            with self.assertRaisesRegex(release.ReleaseError, "workflow tree does not match"):
                self.controller.prepare("1.1.0", None, "draft")
        self.assertEqual(list(hub.releases), [1])
        self.assertFalse(any(c.args[0].endswith("/releases") and c.kwargs.get("method") == "POST"
                             for c in calls.call_args_list))

    def test_workflow_parity_rechecks_publish_after_authorization_receipt(self):
        hub = self.hub
        hub.start(44, "draft")
        draft = self.controller.prepare("1.1.0", None, "draft")
        hub.start(45, "publish")
        api = hub.api

        def advance_after_receipt(path, **kwargs):
            result = api(path, **kwargs)
            if (path.endswith("/check-runs") and kwargs.get("method") == "POST"
                    and kwargs.get("body", {}).get("name") == release.PUBLICATION_CHECK):
                self._advance_workflow_tree()
            return result

        with patch.object(hub, "api", side_effect=advance_after_receipt) as calls:
            with self.assertRaisesRegex(release.ReleaseError, "workflow tree does not match"):
                self.controller.prepare("1.1.0", hub.source, "publish")
        self.assertTrue(hub.releases[draft["id"]]["draft"])
        self.assertFalse(any("/releases/" in c.args[0] and c.kwargs.get("method") == "PATCH"
                             for c in calls.call_args_list))

    def _protected_source(self):
        previously_read_only = self.hub.read_only
        self.hub.read_only = True
        try:
            return release._verify_source_eligibility(
                self.hub.git, self.hub, self.hub.source, self.hub.source,
                sorted(release.PROTECTED_MAIN_REQUIRED_CHECKS),
            )
        finally:
            self.hub.read_only = previously_read_only

    def test_protected_main_source_uses_exact_owner_merge_and_native_checks(self):
        original_api = self.hub.api

        def no_acceptance_comment(path, **kwargs):
            if f"/issues/1/comments" in path:
                raise AssertionError("New source eligibility must not read the old acceptance comment")
            return original_api(path, **kwargs)

        with patch.object(self.hub, "api", side_effect=no_acceptance_comment), \
                patch.object(self.hub, "pull_request_reviews", side_effect=AssertionError(
                    "Schema 4 source eligibility must not require native reviews")):
            source, checks = self._protected_source()
        self.assertEqual(source["source_mode"], "protected-main")
        self.assertEqual(source["merged_by_id"], release.OWNER_ID)
        self.assertEqual(source["source_identity"],
                         f"pr:1:{self.hub.source}:{self.hub.git.tree(self.hub.source)}")
        self.assertEqual(source["substantive_checks"], checks)
        self.assertNotIn("source_review", source)
        self.assertEqual(source["substantive_rule_suite"]["id"], 301)
        self.assertEqual(source["substantive_rule_suite"]["result"], "pass")
        self.assertEqual(source["substantive_rule_suite"]["evaluation_result"], "fail")
        pr_metadata = source["substantive_rule_suite"]["rule_evaluations"][0]["metadata"]["pull_request"]
        self.assertEqual(set(pr_metadata), {"id", "number", "user"})
        self.assertNotIn("acceptance", source)

    def test_ci_only_rule_suite_matches_current_five_check_policy(self):
        source, _ = self._protected_source()
        contexts = [
            "Node 26.x",
            "Windows local IPC and cancellation / Node 26.x",
            "macOS configuration IPC / Node 26.x",
            "Node 26.x / Release candidate validation",
            "Node 26.x / Skill release controller",
        ]
        self.assertEqual(set(contexts), release.PROTECTED_MAIN_REQUIRED_CHECKS)
        ruleset = json.loads(json.dumps(self.hub.rules.ruleset))
        ruleset["conditions"]["ref_name"] = {
            "include": ["refs/heads/main"], "exclude": [],
        }
        ruleset["rules"][0]["parameters"].update(
            strict_required_status_checks_policy=True,
            required_status_checks=[
                {"context": context, "integration_id": 15368} for context in contexts
            ],
        )
        receipt = json.loads(json.dumps(source["substantive_rule_suite"]))
        check_evaluation = next(
            item for item in receipt["rule_evaluations"]
            if item["rule_type"] == "required_status_checks"
        )
        check_evaluation["metadata"]["checks"] = [
            {"id": index, "context": context, "state": "success", "type": "check_run",
             "app": {"id": 15368, "slug": "github-actions"}}
            for index, context in enumerate(contexts, start=100)
        ]
        self.assertEqual(
            release.validate_protection(
                [ruleset], "main", "main", require_no_bypass_actors=True,
                require_native_approval=False,
            ),
            sorted(contexts),
        )
        release._validate_rule_suite_receipt(
            receipt, repository=self.hub.repository, repository_id=7300,
            before_sha=source["substantive_base_sha"],
            after_sha=source["substantive_merge_sha"], pr_number=1, author_id=17,
            review=None, rulesets=[ruleset], required=sorted(contexts),
            expected_integration_id=15368,
        )

        for required_contexts in (
            sorted(release.PROTECTED_MAIN_REQUIRED_CHECKS - {contexts[0]}),
            sorted(release.PROTECTED_MAIN_REQUIRED_CHECKS | {"Unapproved extra check"}),
        ):
            with self.subTest(required_contexts=required_contexts), self.assertRaisesRegex(
                    release.ReleaseError, "exact approved main CI contexts"):
                release._validate_rule_suite_receipt(
                    receipt, repository=self.hub.repository, repository_id=7300,
                    before_sha=source["substantive_base_sha"],
                    after_sha=source["substantive_merge_sha"], pr_number=1, author_id=17,
                    review=None, rulesets=[ruleset], required=required_contexts,
                    expected_integration_id=15368,
                )

        for evidence_id in ("missing", None, 15369):
            invalid_receipt = json.loads(json.dumps(receipt))
            observed_check_rule = next(
                item for item in invalid_receipt["rule_evaluations"]
                if item["rule_type"] == "required_status_checks"
            )
            observed_app = observed_check_rule["metadata"]["checks"][0]["app"]
            if evidence_id == "missing":
                observed_app.pop("id")
            else:
                observed_app["id"] = evidence_id
            with self.subTest(evidence_id=evidence_id), self.assertRaisesRegex(
                    release.ReleaseError, "GitHub Actions identity|exact source checks"):
                release._validate_rule_suite_receipt(
                    invalid_receipt, repository=self.hub.repository, repository_id=7300,
                    before_sha=source["substantive_base_sha"],
                    after_sha=source["substantive_merge_sha"], pr_number=1, author_id=17,
                    review=None, rulesets=[ruleset], required=sorted(contexts),
                    expected_integration_id=15368,
                )

    def test_rule_suite_requires_the_exact_non_bypassed_merge_event(self):
        # CI-only source eligibility requires both an empty bypass list and a non-bypass event.
        self.hub.rules.ruleset["bypass_actors"] = [{"actor_id": release.OWNER_ID}]
        with self.assertRaisesRegex(release.ReleaseError, "bypass authority"):
            self._protected_source()
        self.hub.rules.ruleset["bypass_actors"] = []

        original_summary = self.hub.rule_suite_summaries[0]
        original_detail = self.hub.rule_suite_details[301]
        mutations = (
            ("wrong ref", lambda summary, detail: summary.update(ref="refs/heads/release")),
            ("wrong before", lambda summary, detail: summary.update(before_sha="f" * 40)),
            ("wrong after", lambda summary, detail: summary.update(after_sha="e" * 40)),
            ("wrong repository", lambda summary, detail: summary.update(repository_id=7301)),
            ("wrong repository name", lambda summary, detail:
             summary.update(repository_name="other")),
            ("bypass result", lambda summary, detail: (summary.update(result="bypass"),
                                                        detail.update(result="bypass"))),
            ("bypass advisory aggregate", lambda summary, detail:
             (summary.update(evaluation_result="bypass"),
              detail.update(evaluation_result="bypass"))),
            ("failed active rule", lambda summary, detail: detail["rule_evaluations"][0]
             .update(result="fail")),
            ("advisory only", lambda summary, detail:
             [item.update(enforcement="evaluate") for item in detail["rule_evaluations"][:2]]),
            ("missing active check rule", lambda summary, detail:
             detail["rule_evaluations"].pop(1)),
            ("missing active metadata", lambda summary, detail:
             detail["rule_evaluations"][0].pop("metadata")),
            ("wrong PR identity", lambda summary, detail:
             detail["rule_evaluations"][0]["metadata"]["pull_request"].update(number=2)),
            ("missing PR number", lambda summary, detail:
             detail["rule_evaluations"][0]["metadata"]["pull_request"].pop("number")),
            ("wrong required context", lambda summary, detail:
             detail["rule_evaluations"][1]["metadata"]["checks"][0]
             .update(context="unrelated-check")),
            ("wrong check App", lambda summary, detail:
             detail["rule_evaluations"][1]["metadata"]["checks"][0]["app"]
             .update(slug="untrusted-app")),
            ("truncated rule evaluations", lambda summary, detail:
             detail.update(rule_evaluations=detail["rule_evaluations"] * 17)),
            ("truncated check metadata", lambda summary, detail:
             detail["rule_evaluations"][1]["metadata"].update(
                 checks=detail["rule_evaluations"][1]["metadata"]["checks"] * 50)),
        )
        for label, mutate in mutations:
            summary = json.loads(json.dumps(original_summary))
            detail = json.loads(json.dumps(original_detail))
            mutate(summary, detail)
            self.hub.rule_suite_summaries = [summary]
            self.hub.rule_suite_details = {301: detail}
            with self.subTest(label=label), self.assertRaises(release.ReleaseError):
                self._protected_source()

        self.hub.rule_suite_summaries = []
        with self.assertRaisesRegex(release.ReleaseError, "unique rule suite"):
            self._protected_source()
        self.hub.rule_suite_summaries = [original_summary, {**original_summary, "id": 302}]
        self.hub.rule_suite_details = {301: original_detail, 302: original_detail}
        with self.assertRaisesRegex(release.ReleaseError, "unique rule suite"):
            self._protected_source()

    def test_rule_suite_replay_uses_the_sealed_receipt_without_recent_history_lookup(self):
        source, checks = self._protected_source()
        provenance = {
            "pr": source["substantive_pr"],
            "merge_sha": source["substantive_merge_sha"],
            "base_sha": source["substantive_base_sha"],
            "head_sha": source["substantive_head_sha"],
            "tree": source["substantive_tree"],
            "author_id": source["author_id"],
            "merged_by_id": source["merged_by_id"],
            "identity": source["source_identity"],
            "checks": source["substantive_checks"],
            "rule_suite": source["substantive_rule_suite"],
        }
        with patch.object(self.hub, "rule_suites", side_effect=AssertionError(
                "record replay must not depend on the recent suite window")):
            replayed, replayed_checks = release._verify_source_eligibility(
                self.hub.git, self.hub, self.hub.source, self.hub.source,
                sorted(release.PROTECTED_MAIN_REQUIRED_CHECKS),
                source_provenance=provenance, source_schema="4",
            )
        self.assertEqual(replayed_checks, checks)
        self.assertEqual(replayed["substantive_rule_suite"], provenance["rule_suite"])
        with self.assertRaisesRegex(release.ReleaseError, "record schema"):
            release._verify_source_eligibility(
                self.hub.git, self.hub, self.hub.source, self.hub.source,
                sorted(release.PROTECTED_MAIN_REQUIRED_CHECKS),
                source_provenance={**provenance, "review": {}},
                source_schema="4",
            )

        # Historical schemas keep their exact review requirement and receipt shape.
        self.hub.rules.setUp()
        detail = json.loads(json.dumps(self.hub.rule_suite_details[301]))
        detail["rule_evaluations"][0]["metadata"]["pull_request"]["reviews"] = [{
            "id": 70, "user": {"id": 18}, "state": "APPROVED",
        }]
        check_evaluation = next(
            item for item in detail["rule_evaluations"]
            if item["rule_type"] == "required_status_checks"
        )
        check_evaluation["metadata"]["checks"] = [{
            "id": 203, "context": release.CI_CONTEXT, "state": "success",
            "type": "check_run", "app": {"id": 41898282, "slug": "github-actions"},
        }]
        self.hub.rule_suite_details = {301: detail}
        historical_source, _ = release._verify_source_eligibility(
            self.hub.git, self.hub, self.hub.source, self.hub.source,
            [release.CI_CONTEXT], source_schema="3",
        )
        historical = {
            **{key: value for key, value in provenance.items()
               if key not in ("checks", "rule_suite")},
            "checks": historical_source["substantive_checks"],
            "review": historical_source["source_review"],
            "rule_suite": historical_source["substantive_rule_suite"],
        }
        with patch.object(self.hub, "rule_suites", side_effect=AssertionError(
                "schema 3 replay must not depend on the recent suite window")):
            old_replay, _ = release._verify_source_eligibility(
                self.hub.git, self.hub, self.hub.source, self.hub.source,
                [release.CI_CONTEXT], source_provenance=historical, source_schema="3",
            )
        self.assertEqual(old_replay["source_review"], historical["review"])
        self.assertEqual(old_replay["substantive_rule_suite"], historical["rule_suite"])

        legacy = {key: value for key, value in historical.items() if key != "rule_suite"}
        with self.assertRaises(release.ReleaseError):
            release._verify_source_eligibility(
                self.hub.git, self.hub, self.hub.source, self.hub.source,
                [release.CI_CONTEXT], source_provenance=legacy, source_schema="3",
            )
        with patch.object(self.hub, "rule_suites", side_effect=AssertionError(
                "schema 2 replay must not invent a merge-suite receipt")):
            old_replay, _ = release._verify_source_eligibility(
                self.hub.git, self.hub, self.hub.source, self.hub.source,
                [release.CI_CONTEXT], source_provenance=legacy, source_schema="2",
            )
        self.assertIsNone(old_replay["substantive_rule_suite"])

        altered = json.loads(json.dumps(historical))
        altered["rule_suite"]["after_sha"] = "e" * 40
        with self.assertRaisesRegex(release.ReleaseError, "another source transition"):
            release._verify_source_eligibility(
                self.hub.git, self.hub, self.hub.source, self.hub.source,
                [release.CI_CONTEXT], source_provenance=altered, source_schema="3",
            )

    def test_protected_main_source_fails_closed_without_policy_owner_or_exact_ci(self):
        with patch.object(self.hub, "rulesets", return_value=[]), \
                self.assertRaisesRegex(release.ReleaseError, "No active ruleset"):
            self._protected_source()

        with patch.dict(self.hub.prs[1], {"merged_by": {"id": 17}}), \
                self.assertRaisesRegex(release.ReleaseError, "Owner merge"):
            self._protected_source()

        wrong_check = [{
            "name": release.CI_CONTEXT, "state": "SUCCESS", "bucket": "pass",
            "workflow": "CI", "link": release._run_url(self.hub.repository, "999/job/999"),
        }]
        with patch.object(self.hub, "required_pr_checks", return_value=wrong_check), \
                self.assertRaises(release.ReleaseError):
            self._protected_source()

        head = self.hub.prs[1]["head"]["sha"]
        for reviews in (
            [{"id": 71, "user": {"id": 18}, "state": "APPROVED",
              "commit_id": "f" * 40, "submitted_at": "2026-01-01T12:00:00Z"}],
            [{"id": 72, "user": {"id": 18}, "state": "APPROVED",
              "commit_id": head, "submitted_at": "2026-01-02T01:00:00Z"}],
            [{"id": 73, "user": {"id": 18}, "state": "APPROVED",
              "commit_id": head, "submitted_at": "2026-01-01T12:00:00Z"},
             {"id": 74, "user": {"id": 18}, "state": "CHANGES_REQUESTED",
              "commit_id": head, "submitted_at": "2026-01-01T13:00:00Z"}],
        ):
            with self.subTest(reviews=reviews), patch.object(self.hub, "reviews", {1: reviews}):
                source, _ = self._protected_source()
                self.assertNotIn("source_review", source)

    def test_initial_host_compatibility_remains_separate_from_source_trust(self):
        source, _ = self._protected_source()
        tree = source["substantive_tree"]
        issue_url = f"https://api.github.com/repos/{self.hub.repository}/issues/{release.QUALIFICATION_ISSUE}"
        self.hub.compatibility_comments = [{
            "id": 42, "user": self.hub.owner, "issue_url": issue_url,
            "body": f"Compatibility PASS {tree} ChatGPT Workspace and Codex\nChecked both hosts.",
        }]
        disposition = self.controller._compatibility(source, self.hub.source, "historical-tags-only")
        evidence = source["compatibility_evidence"]
        self.assertEqual(disposition, "focused-pass:issuecomment-42")
        self.assertEqual(evidence["affected_hosts"], ["ChatGPT Workspace", "Codex"])
        self.assertIsNone(evidence["baseline_sha"])

        self.hub.compatibility_comments[0]["body"] = f"Compatibility PASS {tree} Codex\nChecked one host."
        source.pop("compatibility_evidence")
        with self.assertRaisesRegex(release.ReleaseError, "missing or ambiguous"):
            self.controller._compatibility(source, self.hub.source, "historical-tags-only")

    def test_changed_and_unchanged_host_contracts_use_durable_exact_evidence(self):
        source, _ = self._protected_source()
        git = self.hub.git
        baseline_sha = self.hub.source
        baseline_tree = git.tree(baseline_sha)
        path = f"{release.PACKAGE}/skills/{release.SKILLS[0]}/agents/openai.yaml"
        changed_tree = git.write_tree(baseline_sha, {path: b"synthetic host discovery change\n"})
        changed_sha = git.commit_tree(changed_tree, [baseline_sha], "Change host discovery contract")
        source["substantive_tree"] = git.tree(changed_sha)
        issue_url = f"https://api.github.com/repos/{self.hub.repository}/issues/{release.QUALIFICATION_ISSUE}"
        self.hub.compatibility_comments = [{
            "id": 43, "user": self.hub.owner, "issue_url": issue_url,
            "body": f"Compatibility PASS {git.tree(changed_sha)} ChatGPT Workspace and Codex\nChecked both hosts.",
        }]
        baseline = (baseline_sha, "v1.0.0", "source-identity", baseline_tree)
        with patch.object(self.controller, "_first_qualified_compatibility_baseline", return_value=baseline):
            disposition = self.controller._compatibility(
                source, changed_sha, "qualified-and-promoted",
            )
        evidence = source["compatibility_evidence"]
        self.assertEqual(disposition, "focused-pass:issuecomment-43")
        self.assertEqual(evidence["affected_hosts"], ["ChatGPT Workspace", "Codex"])

        self.hub.compatibility_comments.clear()
        original_api = self.hub.api

        def no_comment_refetch(path, **kwargs):
            if f"/issues/{release.QUALIFICATION_ISSUE}/comments" in path:
                raise AssertionError("Replay must use the sealed compatibility snapshot")
            return original_api(path, **kwargs)

        with patch.object(self.controller, "_first_qualified_compatibility_baseline", return_value=baseline), \
                patch.object(self.hub, "api", side_effect=no_comment_refetch):
            self.assertEqual(
                self.controller._compatibility(
                    source, changed_sha, "qualified-and-promoted",
                    compatibility_evidence=evidence,
                ),
                disposition,
            )

        unchanged = dict(source, substantive_tree=git.tree(baseline_sha))
        with patch.object(self.controller, "_first_qualified_compatibility_baseline", return_value=baseline):
            self.assertEqual(
                self.controller._compatibility(unchanged, baseline_sha, "qualified-and-promoted"),
                release.COMPATIBILITY_DISPOSITION,
            )
        self.assertEqual(unchanged["compatibility_evidence"]["affected_hosts"], [])

    def _fail_first_catalog_check_for_hold(self, hub):
        wait_for_checks = hub.wait_for_required_checks
        failed_prs = []

        def fail_catalog_check(pr, required):
            if (hub.prs[pr].get("title") == "chore(catalog): promote v1.1.0"
                    and not failed_prs):
                self.assertIn(release.CI_CONTEXT, required)
                base = hub.prs[pr]["base"]["sha"]
                head = hub.prs[pr]["head"]["sha"]
                integration = hub.git.commit_tree(
                    hub.git.tree(head), [base, head], "Synthetic PR CI",
                )
                with patch.dict(
                    os.environ, {"RELEASE_COMPATIBILITY_HOLD": "synthetic emergency hold"},
                ):
                    with self.assertRaisesRegex(
                        release.ReleaseError,
                        "Outstanding host compatibility evidence blocks promotion",
                    ):
                        hub.catalog_ci(base, integration)
                failed_prs.append(pr)
                run_id, job_id = 100 + pr, 200 + pr
                hub.checks[pr][0].update(state="FAILURE", bucket="fail")
                hub.native[f"actions/runs/{run_id}"]["conclusion"] = "failure"
                hub.native[f"actions/jobs/{job_id}"]["conclusion"] = "failure"
                hub.native[f"check-runs/{job_id}"]["conclusion"] = "failure"
                raise release.ReleaseError(
                    "required check failed while compatibility hold was active",
                )
            return wait_for_checks(pr, required)

        return failed_prs, fail_catalog_check

    def _assert_catalog_pr_matches_release(self, hub, pr_number, release_item, record):
        pr = hub.prs[pr_number]
        self.assertEqual(pr["title"], "chore(catalog): promote v1.1.0")
        for expected in (
            f"Release: `{record['version']}` (ID `{release_item['id']}`)",
            f"Target candidate: `{record['candidate_sha']}` / tree `{record['candidate_tree']}`",
            f"Selected source: `{record['source_sha']}` / tree `{record['source_tree']}`",
            f"Preparation PR: #{record['preparation_pr']}; qualification Check Run `"
            f"{record['preparation_check_run']}`",
        ):
            self.assertIn(expected, pr["body"])
        return pr

    def _assert_failed_catalog_pr_matches_release(self, hub, pr_number, release_item, record):
        pr = self._assert_catalog_pr_matches_release(hub, pr_number, release_item, record)
        self.assertEqual(pr["state"], "open")
        run = hub.native[f"actions/runs/{100 + pr_number}"]
        self.assertEqual(run["run_attempt"], 1)
        self.assertEqual(run["conclusion"], "failure")

    def _close_failed_catalog_pr(self, hub, pr_number):
        hub.close_pull_request(pr_number)
        self.assertEqual(hub.prs[pr_number]["state"], "closed")

    def _fixed_git_commit_timestamps(self):
        return patch.dict(os.environ, {
            "GIT_AUTHOR_DATE": "@1797645000 +0000",
            "GIT_COMMITTER_DATE": "@1797645000 +0000",
        })

    def _assert_fresh_catalog_pr(self, hub, failed_pr_number, release_item, record):
        self.assertEqual(hub.prs[failed_pr_number]["state"], "closed")
        self.assertEqual(hub.checks[failed_pr_number][0]["state"], "FAILURE")
        failed_check_run = hub.native[f"check-runs/{200 + failed_pr_number}"]
        self.assertEqual(failed_check_run["conclusion"], "failure")
        replacements = [
            pr for pr in hub.prs.values()
            if pr.get("title") == "chore(catalog): promote v1.1.0"
            and pr["number"] != failed_pr_number
        ]
        self.assertEqual(len(replacements), 1)
        replacement = replacements[0]
        self.assertTrue(replacement.get("merged_at"))
        failed_head = hub.prs[failed_pr_number]["head"]["sha"]
        replacement_head = replacement["head"]["sha"]
        self.assertNotEqual(replacement_head, failed_head)
        self.assertEqual(hub.git.tree(replacement_head), hub.git.tree(failed_head))
        self.assertEqual(hub.git.parents(replacement_head), hub.git.parents(failed_head))
        self._assert_catalog_pr_matches_release(
            hub, replacement["number"], release_item, record,
        )
        check = hub.checks[replacement["number"]][0]
        self.assertEqual(check["state"], "SUCCESS")
        failed_run_id = 100 + failed_pr_number
        fresh_run_id = 100 + replacement["number"]
        self.assertNotEqual(fresh_run_id, failed_run_id)
        fresh_run = hub.native[f"actions/runs/{fresh_run_id}"]
        self.assertEqual(fresh_run["run_attempt"], 1)
        self.assertEqual(fresh_run["head_sha"], replacement["head"]["sha"])
        return replacement





    def test_new_app_checks_can_lag_without_repeating_any_write(self):
        api = self.hub.api
        verify_command = self.hub._command_result
        posts, missed = [], []
        diagnostics = []

        def diagnostic_once(*args, **kwargs):
            if args[:2] == ("release", "verify") and not diagnostics:
                tag = args[2]
                target_sha = self.hub.git.resolve(tag)
                diagnostic = f"no attestations for tag {tag} (sha1:{target_sha})\n"
                diagnostics.append(diagnostic)
                return subprocess.CompletedProcess(["gh", *args], 1, "", diagnostic)
            return verify_command(*args, **kwargs)

        def delayed(path, **kwargs):
            if path.endswith(("/check-runs/302", "/check-runs/402")) and path not in missed:
                missed.append(path)
                raise release.GitHubAPIError("GET", path, kwargs["token"], 404)
            result = api(path, **kwargs)
            if path.endswith("/check-runs") and kwargs.get("method") == "POST":
                posts.append(result["id"])
            if "check-runs?filter=all" in path and len(missed) == 2 and len(posts) == 3:
                if any(row["id"] == 502 for row in result["check_runs"]):
                    missed.append(path)
                    return {"total_count": 0, "check_runs": []}
            return result

        with (patch.object(self.hub, "api", side_effect=delayed),
              patch.object(self.hub, "_command_result", side_effect=diagnostic_once) as native_verify,
              patch.object(release.time, "sleep") as sleep,
              patch.object(self.hub, "publish", wraps=self.hub.publish) as publish,
              contextlib.redirect_stderr(io.StringIO())):
            result = self.controller.prepare("1.1.0", None, "publish")
        self.assertEqual(posts, [302, 402, 502])
        self.assertEqual(len(missed), 3)
        self.assertEqual([call.args[0] for call in sleep.call_args_list], [10, 1])
        self.assertEqual(len(diagnostics), 1)
        self.assertEqual(native_verify.call_count, 4)
        publish.assert_called_once()
        self.assertEqual(result["publication_actor"]["authorization_check"], 402)
        self.assertTrue(self.hub.prs[3]["merged_at"])
        self.assertEqual(self.hub.attestation_retry_modes, [True, False, False])

    def test_attestation_timeout_preserves_release_and_catalog_then_fresh_dispatch_recovers(self):
        hub = self.hub
        now = 100.0
        diagnostic_tag = "v1.1.0"
        catalog_before = (self.root / release.CATALOG).read_bytes()

        def monotonic():
            return now

        def advance(seconds):
            nonlocal now
            now += seconds

        def unavailable(*args, **kwargs):
            tag = args[2]
            target_sha = hub.git.resolve(tag)
            diagnostic = f"no attestations for tag {tag} (sha1:{target_sha})\n"
            return subprocess.CompletedProcess(["gh", *args], 1, "", diagnostic)

        with (patch.object(release.time, "monotonic", side_effect=monotonic),
              patch.object(release.time, "sleep", side_effect=advance),
              patch.object(hub, "publish", wraps=hub.publish) as publish):
            with (patch.object(hub, "_command_result", side_effect=unavailable) as native_calls,
                  contextlib.redirect_stderr(io.StringIO())):
                with self.assertRaisesRegex(
                    release.ReleaseError, "five-minute availability budget",
                ) as raised:
                    self.controller.prepare("1.1.0", None, "publish")

                published = next(item for item in hub.releases.values()
                                 if item.get("tag_name") == diagnostic_tag)
                record = release.parse_release_record(published["body"])
                self.assertFalse(published["draft"])
                self.assertTrue(published["immutable"])
                self.assertIn("fresh Owner-authorized publish dispatch from trusted main", str(raised.exception))
                self.assertIn(f"operation=publish, source_ref={record['source_sha']}", str(raised.exception))
                self.assertIn("version=1.1.0", str(raised.exception))
                self.assertNotIn("operation=reconcile", str(raised.exception))
                self.assertNotIn("no attestations for tag", str(raised.exception))
                self.assertEqual(native_calls.call_count, 30)
                self.assertEqual(now, 400.0)
                self.assertEqual(hub.attestation_retry_modes, [True])
                self.assertEqual((self.root / release.CATALOG).read_bytes(), catalog_before)
                self.assertFalse(any(
                    pr.get("title") == "chore(catalog): promote v1.1.0"
                    for pr in hub.prs.values()
                ))

            hub.start(45, "publish")
            recovered = self.controller.prepare("1.1.0", record["source_sha"], "publish")

        publish.assert_called_once()
        self.assertEqual(recovered["publication_actor"]["route"], "promotion recovery")
        self.assertEqual(hub.attestation_retry_modes, [True, True, False, False])
        self.assertEqual(len([item for item in hub.releases.values()
                              if item.get("tag_name") == diagnostic_tag]), 1)
        self.assertEqual(
            release._catalog_tag(json.loads((self.root / release.CATALOG).read_text())),
            diagnostic_tag,
        )

    def test_readiness_must_match_exact_premerge_orchestrator_comment(self):
        hub = self.hub
        pr = hub.prs[1]
        args = (hub.git, hub, pr, pr["base"]["sha"], pr["head"]["sha"], hub.git.tree(hub.source))
        comment, = hub.api("issues/1/comments")
        for change in ({"user": {"id": 1}}, {"issue_url": "elsewhere"}, {"updated_at": "2026-01-03"},
                       {"body": "READY"}, {"body": comment["body"].replace("READY", "BLOCKED")},
                       {"body": comment["body"].replace(pr["head"]["sha"], hub.source)}):
            with patch.object(hub, "api", return_value=[dict(comment, **change)]):
                with self.assertRaises(release.ReleaseError):
                    release._accepted_review(*args)
        with patch.object(hub, "api", return_value=[comment, comment]):
            with self.assertRaisesRegex(release.ReleaseError, "ambiguous"):
                release._accepted_review(*args)
        with patch.object(hub, "api", side_effect=[[{"user": {"id": 1}}] * 100, [comment]]):
            self.assertEqual(release._accepted_review(*args)["checks"], hub.checks[1])
        with patch.dict(pr, merged_by={"id": 1}), self.assertRaisesRegex(release.ReleaseError, "Owner"):
            release._accepted_review(*args)

    def test_catalog_ci_requires_exact_receipt_with_only_read_only_job_token(self):
        hub = self.hub
        result = self.controller.prepare("1.1.0", None, "publish")
        self.assertTrue(hub.releases[2]["immutable"])
        self.assertEqual(result["publication_actor"]["authorization_check"], 402)
        self.assertTrue(hub.prs[3]["merged_at"])
        base, integration = hub.prs[3]["base"]["sha"], hub.git.resolve("HEAD")
        pr_head = hub.prs[3]["head"]["sha"]
        receipt = hub.native["check-runs/502"]
        summary = json.loads(receipt["output"]["summary"])
        self.assertEqual(hub.git.parents(integration), [base, pr_head])
        self.assertEqual(receipt["head_sha"], pr_head)
        self.assertEqual(summary["head"], pr_head)
        self.assertNotEqual(receipt["head_sha"], integration)

        with patch.dict(os.environ, {"APP_TOKEN": "", "GITHUB_TOKEN": "read-only-job"}):
            mutations = (
                ("check-runs/502", None),
                ("check-runs/502", {"app": {"id": 3}}),
                ("check-runs/502", {"app": None}),
                ("check-runs/502", {"external_id": "wrong"}),
                ("check-runs/502", {"head_sha": base}),
                ("check-runs/502", {"conclusion": "failure"}),
                ("check-runs/402", None),
                ("check-runs/402", {"conclusion": "failure"}),
                ("check-runs/402", {"head_sha": base}),
                ("actions/runs/44", {"triggering_actor": {"id": 1}}),
                ("actions/runs/44", {"display_title": "Native Skill release draft"}),
            )
            for key, change in mutations:
                with self.subTest(key=key, change=change), patch.dict(hub.native):
                    if change is None:
                        del hub.native[key]
                    else:
                        hub.native[key] = dict(hub.native[key], **change)
                    with self.assertRaisesRegex(
                            release.ReleaseError, "publication|Native evidence|Owner"):
                        hub.catalog_ci(base, integration)

            for field, changed in (
                ("release_id", 999), ("tag", "v1.2.0"), ("target", "b" * 40),
                ("preparation_pr", 999), ("preparation_check", 999),
                ("head", integration),
            ):
                with self.subTest(receipt_field=field), patch.dict(hub.native):
                    changed_data = dict(summary, **{field: changed})
                    changed_summary = json.dumps(changed_data, sort_keys=True, separators=(",", ":"))
                    hub.native["check-runs/502"] = dict(
                        receipt,
                        external_id="catalog:" + release._digest(changed_summary),
                        output={"title": "Verified publication authority", "summary": changed_summary},
                    )
                    with self.assertRaisesRegex(release.ReleaseError, "conflicts with the immutable release"):
                        hub.catalog_ci(base, integration)

            with self.subTest(receipt="duplicate"), patch.dict(hub.native):
                hub.native["check-runs/503"] = dict(receipt, id=503)
                with self.assertRaisesRegex(release.ReleaseError, "Missing or ambiguous"):
                    hub.catalog_ci(base, integration)

            original_api = hub.api

            def incomplete_listing(path, **kwargs):
                result = original_api(path, **kwargs)
                if path.endswith("/check-runs?filter=all&per_page=100"):
                    return {**result, "total_count": result["total_count"] + 1}
                return result

            with patch.object(hub, "api", side_effect=incomplete_listing):
                with self.assertRaisesRegex(release.ReleaseError, "Incomplete commit Check Run history"):
                    hub.catalog_ci(base, integration)

            hub.catalog_ci(base, integration)

    def test_controller_identity_and_preflight_refuse_untrusted_mutation(self):
        hub, controller = self.hub, self.controller
        for variable, value in (("GITHUB_RUN_ID", ""), ("GITHUB_WORKFLOW_REF", "wrong"),
                                ("GITHUB_RUN_ATTEMPT", "2"), ("GITHUB_WORKFLOW_SHA", "stale")):
            with patch.dict(os.environ, {variable: value}), self.assertRaises(release.ReleaseError):
                controller.authorize_dispatch()
        with patch.dict(hub.native["actions/runs/44"], event="push"), self.assertRaises(release.ReleaseError):
            controller.authorize_dispatch()
        for variable in ("GITHUB_REF", "GITHUB_WORKFLOW_SHA", "RELEASE_APP_ID", "RELEASE_APP_SLUG"):
            with patch.dict(os.environ, {variable: ""}), self.assertRaises(release.ReleaseError):
                controller.preflight()
        for path, value in (("branches/main", {}), ("immutable-releases", {"enabled": False}),
                            ("actions/permissions/workflow", {"default_workflow_permissions": "write"})):
            with patch.dict(hub.native, {path: value}), self.assertRaises(release.ReleaseError):
                controller.preflight()
        hub.start(45, "", "workflow_run")
        with patch.dict(os.environ, GITHUB_WORKFLOW_REF="fork/" + os.environ["GITHUB_WORKFLOW_REF"]):
            with self.assertRaises(release.ReleaseError):
                controller.authorize_controller_workflow()
        for field in ("triggering_actor", "actor"):
            with patch.dict(hub.native["actions/runs/45"], {field: {"id": 0}}):
                with self.assertRaises(release.ReleaseError):
                    controller.authorize_controller_workflow()
        self.assertEqual(len(hub.prs), 1)

    def test_open_preparation_resumes_only_after_rechecking_evidence(self):
        hub = self.hub
        hub.start(44, "draft")
        with patch.object(hub, "merge_pull_request", side_effect=release.ReleaseError("interruption")):
            with self.assertRaisesRegex(release.ReleaseError, "interruption"):
                self.controller.prepare("1.1.0", "main", "draft")
        self.assertEqual(hub.prs[2]["state"], "open")
        hub.start(45, "draft")
        for change in ({"user": hub.owner}, {"body": "untrusted"},
                       {"head": dict(hub.prs[2]["head"], sha=hub.source)}):
            with patch.dict(hub.prs[2], change), self.assertRaises(release.ReleaseError):
                self.controller.prepare("1.1.0", hub.source, "draft")
        with patch.dict(hub.prs, {3: hub.prs[2]}), self.assertRaisesRegex(release.ReleaseError, "Multiple"):
            self.controller.prepare("1.1.0", hub.source, "draft")
        hub.prs[2]["labels"] = []
        draft = self.controller.prepare("1.1.0", hub.source, "draft")
        self.assertTrue(hub.prs[2]["merged_at"])
        hub.start(46, "draft")
        self.assertEqual(self.controller.prepare("1.1.0", hub.source, "draft")["id"], draft["id"])
        with self.assertRaisesRegex(release.ReleaseError, "different source"):
            self.controller.prepare("1.1.0", None, "draft")
        self.assertEqual(len(hub.prs), 2)

    def test_publish_after_protected_base_race_and_recover_open_catalog(self):
        hub = self.hub
        wait = hub.wait_for_required_checks

        def race(number, required):
            if number == 2:
                tree = hub.git.write_tree(hub.source, {"concurrent": b"later"})
                later = hub.git.commit_tree(tree, [hub.source], "Concurrent work")
                git(self.root, "update-ref", "refs/heads/main", later)
                raise release.ReleaseError("stale base")
            if number == 4:
                raise release.ReleaseError("stopped after catalog opened")
            return wait(number, required)

        with patch.object(hub, "wait_for_required_checks", side_effect=race):
            with self.assertRaisesRegex(release.ReleaseError, "stopped after catalog"):
                self.controller.prepare("1.1.0", None, "publish")
        self.assertEqual(hub.prs[2]["state"], "closed")
        self.assertTrue(hub.prs[3]["merged_at"])
        self.assertEqual(hub.prs[4]["state"], "open")
        hub.start(45, "publish")
        with patch.object(hub, "publish", side_effect=AssertionError("Republished")):
            self.controller.prepare("1.1.0", hub.source, "publish")
        self.assertTrue(hub.prs[4]["merged_at"])
        self.assertEqual(len(hub.prs), 4)
        self.assertNotIn("concurrent", git(self.root, "ls-tree", "-r", "v1.1.0"))

    def test_publish_replaces_catalog_pr_after_hold_fails_original_ci(self):
        hub = self.hub
        failed_prs, fail_check = self._fail_first_catalog_check_for_hold(hub)
        publisher = Mock(wraps=hub.publish)

        with patch.object(hub, "publish", publisher):
            with self._fixed_git_commit_timestamps():
                with (patch.object(hub, "wait_for_required_checks", side_effect=fail_check),
                      self.assertRaisesRegex(
                          release.ReleaseError,
                          "required check failed while compatibility hold was active",
                      )):
                    self.controller.prepare("1.1.0", None, "publish")

            self.assertEqual(len(failed_prs), 1)
            failed_number = failed_prs[0]
            published = next(
                item for item in hub.releases.values()
                if item.get("tag_name") == "v1.1.0"
            )
            record = release.parse_release_record(published["body"])
            self._assert_failed_catalog_pr_matches_release(
                hub, failed_number, published, record,
            )
            self.assertEqual(hub.checks[failed_number][0]["state"], "FAILURE")
            self._close_failed_catalog_pr(hub, failed_number)
            failed_head = hub.prs[failed_number]["head"]["sha"]

            hub.start(45, "publish")
            publisher.side_effect = AssertionError("Recovery must not republish")
            with self._fixed_git_commit_timestamps():
                self.controller.prepare("1.1.0", record["source_sha"], "publish")

            self.assertEqual(hub.prs[failed_number]["state"], "closed")
            replacement = self._assert_fresh_catalog_pr(hub, failed_number, published, record)
            self.assertEqual(
                git(self.root, "show", "-s", "--format=%s", failed_head),
                "chore(catalog): promote v1.1.0 run=44",
            )
            self.assertEqual(
                git(self.root, "show", "-s", "--format=%s", replacement["head"]["sha"]),
                "chore(catalog): promote v1.1.0 run=45",
            )
            publisher.assert_called_once()

        published_again = [
            item for item in hub.releases.values()
            if item.get("tag_name") == "v1.1.0"
        ]
        self.assertEqual([item["id"] for item in published_again], [published["id"]])

    def test_publish_recovers_after_catalog_check_run_response_is_lost(self):
        hub = self.hub
        api = hub.api
        app_posts = []

        def lose_first_catalog_response(path, **kwargs):
            result = api(path, **kwargs)
            body = kwargs.get("body") or {}
            if (path.endswith("/check-runs") and kwargs.get("method") == "POST"
                    and body.get("name") == "Native Skill catalog publication evidence"):
                app_posts.append({"id": result["id"], "head": body["head_sha"]})
                if len(app_posts) == 1:
                    raise release.GitHubAPIError("POST", path, "app", 502)
            return result

        publisher = Mock(wraps=hub.publish)
        with (patch.object(hub, "publish", publisher),
              self._fixed_git_commit_timestamps(),
              patch.object(hub, "api", side_effect=lose_first_catalog_response)):
            with self.assertRaisesRegex(release.GitHubAPIError, "HTTP 502"):
                self.controller.prepare("1.1.0", None, "publish")

            published = next(
                item for item in hub.releases.values()
                if item.get("tag_name") == "v1.1.0"
            )
            self.assertFalse(published["draft"])
            self.assertTrue(published["immutable"])
            record = release.parse_release_record(published["body"])
            self.assertEqual(
                git(self.root, "show", "-s", "--format=%s", app_posts[0]["head"]),
                "chore(catalog): promote v1.1.0 run=44",
            )
            self.assertEqual(
                hub.native[f"check-runs/{app_posts[0]['id']}"]["head_sha"],
                app_posts[0]["head"],
            )
            self.assertFalse(any(
                pr.get("title") == "chore(catalog): promote v1.1.0"
                for pr in hub.prs.values()
            ))

            duplicate_id = 999_999
            duplicate = dict(
                hub.native[f"check-runs/{app_posts[0]['id']}"],
                id=duplicate_id,
                external_id="catalog:conflicting-receipt",
            )
            hub.native[f"check-runs/{duplicate_id}"] = duplicate
            try:
                with self.assertRaisesRegex(
                    release.ReleaseError,
                    "Missing or ambiguous App publication evidence",
                ):
                    self.controller._catalog_authority(
                        {**published, "preparation_record": record}, app_posts[0]["head"],
                    )
            finally:
                del hub.native[f"check-runs/{duplicate_id}"]

            hub.start(45, "publish")
            self.controller.prepare("1.1.0", record["source_sha"], "publish")
            publisher.assert_called_once()

        self.assertEqual(len(app_posts), 2)
        self.assertNotEqual(app_posts[0]["id"], app_posts[1]["id"])
        self.assertNotEqual(app_posts[0]["head"], app_posts[1]["head"])
        self.assertEqual(
            git(self.root, "show", "-s", "--format=%s", app_posts[1]["head"]),
            "chore(catalog): promote v1.1.0 run=45",
        )
        for post in app_posts:
            matching = [
                row for row in hub.native.values()
                if row.get("name") == "Native Skill catalog publication evidence"
                and row.get("head_sha") == post["head"]
                and release._check_app_id(row) == 19
            ]
            self.assertEqual([row["id"] for row in matching], [post["id"]])

        catalog_prs = [
            pr for pr in hub.prs.values()
            if pr.get("title") == "chore(catalog): promote v1.1.0"
        ]
        self.assertEqual(len(catalog_prs), 1)
        replacement = catalog_prs[0]
        self.assertTrue(replacement.get("merged_at"))
        self.assertEqual(replacement["head"]["sha"], app_posts[1]["head"])
        fresh_run = hub.native[f"actions/runs/{100 + replacement['number']}"]
        self.assertEqual(fresh_run["run_attempt"], 1)
        self.assertEqual(fresh_run["head_sha"], replacement["head"]["sha"])
        self.assertEqual(hub.checks[replacement["number"]][0]["state"], "SUCCESS")
        published_again = [
            item for item in hub.releases.values()
            if item.get("tag_name") == "v1.1.0"
        ]
        self.assertEqual([item["id"] for item in published_again], [published["id"]])

    def test_cli_requires_repository_and_reports_failed_authority(self):
        hub = self.hub
        args = ["validate-catalog-promotion", "--base-sha", hub.source,
                "--integration-sha", hub.source]
        with patch("sys.stderr"), patch.object(Path, "cwd", return_value=hub.root):
            with patch.dict(os.environ, GITHUB_REPOSITORY=""):
                self.assertEqual(release.main(args), 1)
                self.assertEqual(release.main(["published-event", "--source-run-id", "1"]), 2)
            self.assertEqual(release.main(args), 0)
            self.assertEqual(release.main(args[:-1] + ["missing"]), 1)
            with patch.object(release, "ReleaseController", return_value=self.controller):
                self.assertEqual(release.main(["published-event", "--source-run-id", "1"]), 1)
                self.assertEqual(release.main(["reconcile", "--release-id", "2", "--tag", "v1.1.0",
                                               "--target-sha", hub.source, "--preparation-pr", "2",
                                               "--check-run-id", "302"]), 1)
                self.assertEqual(release.main(["prepare", "--version", "1.0.0", "--operation", "draft"]), 1)
                hub.start(44, "draft")
                self.assertEqual(release.main(["prepare", "--version", "1.1.0", "--operation", "draft"]), 0)
                self.assertTrue(hub.releases[2]["draft"])
                self.assertEqual(release.main(["validate-candidate", "--base-sha", hub.source,
                                               "--bridge", hub.prs[2]["head"]["sha"]]), 0)

    def test_catalog_receipt_reads_use_only_the_read_only_job_token(self):
        runner = Mock()
        runner.run.return_value = subprocess.CompletedProcess(
            [], 0, '{"total_count":0,"check_runs":[]}', "",
        )
        client = release.GitHub("danielbyon/fixture", runner)
        repository = client.repository
        head = "a" * 40
        paths = (
            f"/repos/{repository}/commits/{head}/check-runs?filter=all&per_page=100",
            f"/repos/{repository}/check-runs/502",
            f"/repos/{repository}/actions/runs/44",
            f"/repos/{repository}/releases/tags/v1.1.0",
        )
        with patch.dict(os.environ, {"APP_TOKEN": "", "GITHUB_TOKEN": "read-only-job"}):
            for path in paths:
                client.api(path, token="github")

            self.assertEqual(runner.run.call_count, len(paths))
            for call, path in zip(runner.run.call_args_list, paths, strict=True):
                command = call.args[0]
                self.assertEqual(command[:4], ["gh", "api", "--method", "GET"])
                self.assertEqual(command[4], path)
                self.assertNotIn("read-only-job", repr(command))
                self.assertEqual(call.kwargs["env"]["GH_TOKEN"], "read-only-job")
                self.assertIsNone(call.kwargs["input_data"])

            runner.run.return_value = subprocess.CompletedProcess(
                [], 1, "", "gh: error (HTTP 403)",
            )
            with patch.dict(os.environ, {"APP_TOKEN": "unused-app-token"}):
                with self.assertRaises(release.GitHubAPIError):
                    client.api(paths[0], token="github")
            self.assertEqual(runner.run.call_count, len(paths) + 1)
            self.assertEqual(runner.run.call_args.kwargs["env"]["GH_TOKEN"], "read-only-job")

    def test_transport_and_app_credentials_fail_closed(self):
        runner = Mock()
        client = release.GitHub(self.hub.repository, runner)
        with patch.dict(os.environ, APP_TOKEN="", GITHUB_TOKEN=""):
            with self.assertRaises(release.ReleaseError):
                client.api("/installation/repositories")
            with self.assertRaises(release.ReleaseError):
                client.verify_native_attestation(1, "v1.0.0", "a" * 40, "b" * 40)
            runner.run.assert_not_called()
        with patch.dict(os.environ, APP_TOKEN="app-test", GITHUB_TOKEN="job-test"):
            for response in ("", "invalid", "[]"):
                runner.run.return_value = subprocess.CompletedProcess([], 0, response, "")
                with self.assertRaises(release.ReleaseError):
                    client.release(1)
                self.assertEqual(runner.run.call_args.kwargs["env"]["GH_TOKEN"], "job-test")
            with self.assertRaises(release.ReleaseError):
                client.verify_native_attestation(1, "v1.0.0", "a" * 40, "b" * 40)
            runner.run.return_value = subprocess.CompletedProcess([], 0, "null", "")
            for call in (client.rulesets, client.list_releases, client.list_pull_requests,
                         lambda: client.resolve_tag("v1.0.0"),
                         lambda: client.create_pull_request("title", "body", "branch"),
                         lambda: client.update_pull_request_body(1, "body"),
                         lambda: client.merge_pull_request(1, self.hub.source, "evidence"),
                         lambda: client.release_by_tag("v1.0.0")):
                with self.assertRaises(release.ReleaseError):
                    call()
            with self.assertRaises(release.ReleaseError):
                client.generate_draft("v1.1.0", self.hub.source, None, "record", self.fail)
            self.assertEqual(runner.run.call_args.kwargs["env"]["GH_TOKEN"], "job-test")
            client.api("/installation/repositories")
            self.assertEqual(runner.run.call_args.kwargs["env"]["GH_TOKEN"], "app-test")
        for permissions in ({"checks": "read"}, {"contents": "write"}):
            with patch.dict(os.environ, RELEASE_INSTALLATION_PERMISSIONS=json.dumps(
                    {**self.hub.permissions, **permissions})), self.assertRaises(release.ReleaseError):
                self.hub.app_permissions()

    def test_relay_missing_ambiguous_or_not_owner(self):
        hub = self.hub
        data = {"id": 55, "head_sha": hub.source, "event": "release", "head_branch": "v1.1.0",
                "path": ".github/workflows/release-event-relay.yml", "run_attempt": 1,
                "display_title": "release-id=2 tag=v1.1.0", "head_repository": {"full_name": hub.repository},
                "actor": hub.owner, "triggering_actor": hub.owner}
        hub.native["actions/runs/55"] = data
        for change in ({"actor": {"id": 1}}, {"triggering_actor": {"id": 1}},
                       {"run_attempt": 2}, {"display_title": "other"}):
            with patch.dict(data, change), self.assertRaises(release.ReleaseError):
                self.controller._relay(2, "v1.1.0", hub.source)
        with patch.dict(hub.native, {"actions/runs/56": dict(data, id=56)}):
            with self.assertRaisesRegex(release.ReleaseError, "Conflicting"):
                self.controller._relay(2, "v1.1.0", hub.source)
        with patch.dict(hub.native, {"actions/runs": {"total_count": 1, "workflow_runs": []}}):
            with self.assertRaisesRegex(release.ReleaseError, "Incomplete"):
                self.controller._relay(2, "v1.1.0", hub.source)

    def test_rollback_is_blocked_after_publication_and_retry_is_idempotent(self):
        hub = self.hub
        os.environ["GITHUB_STEP_SUMMARY"] = str(self.root / "result")
        self.controller.prepare("1.1.0", None, "publish")
        hub.start(45, "publish")
        self.controller.prepare("1.1.0", hub.source, "publish")
        self.assertIn("already promoted", (self.root / "result").read_text())
        with self.assertRaisesRegex(release.ReleaseError, "original full source"):
            self.controller.prepare("1.1.0", None, "publish")
        hub.start(46, "publish")
        self.controller.prepare("1.2.0", hub.source, "publish")
        self.assertTrue(hub.releases[3]["immutable"])
        self.assertIn("BLOCKED", (self.root / "result").read_text())
        self.assertEqual(release._catalog_tag(release._load_catalog(hub.git, "main")), "v1.1.0")
        self.assertEqual(len(hub.prs), 4)

    def test_source_and_candidate_metadata_fail_closed_before_integration(self):
        hub, controller = self.hub, self.controller
        self.assertEqual(controller.resolve_source("refs/heads/main", hub.source), hub.source)
        with self.assertRaises(release.ReleaseError):
            controller.resolve_source("invalid branch", hub.source)
        with self.assertRaises(release.ReleaseError):
            controller.prepare("1.1.0", None, "unknown")
        with self.assertRaises(release.ReleaseError):
            controller.prepare("1.1.0", hub.prs[1]["head"]["sha"], "publish")
        manifest, skill, *_ = release.METADATA_PATHS
        files = {p: hub.git.show(hub.source, p)
                 for p in sorted(set(release.METADATA_PATHS) | set(release.SERVER_METADATA_PATHS))}
        version = release.Version.parse("1.1.0")
        for change in ({}, {manifest: b"[]"}, {manifest: b"invalid"}, {manifest: b"{}"},
                       {manifest: files[manifest]}, dict(files, **{skill: b" " * 1000001}),
                       dict(files, **{skill: b"missing"})):
            with self.assertRaises(release.ReleaseError):
                release.update_package_metadata(change, version, hub.repository)
        for item in (None, {}, {"ref": 2}):
            with self.assertRaises(release.ReleaseError):
                release._catalog_tag({"plugins": [{"name": "gpt-repo-mcp", "source": item}]})
        for plugins in (None, [{"name": "gpt-repo-mcp"}] * 2):
            with self.assertRaises(release.ReleaseError):
                release._catalog_tag({"plugins": plugins})

    def test_ci_identity_and_retained_publication_conflicts(self):
        hub = self.hub
        head = hub.prs[1]["head"]["sha"]
        for change in ({"link": "https://github.com/other/actions/runs/101/job/201"},
                       {"workflow": "other"}):
            with patch.dict(hub.checks[1][0], change), self.assertRaises(release.ReleaseError):
                release._ci_evidence(hub, hub.checks[1], [release.CI_CONTEXT], head, retained=True)
        for path, change in (("actions/jobs/201", {"run_attempt": 2}),):
            with patch.dict(hub.native[path], change), self.assertRaises(release.ReleaseError):
                release._ci_evidence(hub, hub.checks[1], [release.CI_CONTEXT], head, retained=True)
        check_run_path = "check-runs/201"
        check_run = hub.native[check_run_path]
        release._ci_evidence(hub, hub.checks[1], [release.CI_CONTEXT], head, retained=True)
        malformed_apps = (None, [], "github-actions", {}, {"slug": "other"})
        for app in malformed_apps:
            with self.subTest(app=app):
                malformed_check_run = dict(check_run, app=app)
                with patch.dict(hub.native, {check_run_path: malformed_check_run}):
                    with self.assertRaisesRegex(release.ReleaseError, "not authored by GitHub Actions"):
                        release._ci_evidence(
                            hub, hub.checks[1], [release.CI_CONTEXT], head, retained=True)
        missing_app_check_run = dict(check_run)
        missing_app_check_run.pop("app")
        with patch.dict(hub.native, {check_run_path: missing_app_check_run}):
            with self.assertRaisesRegex(release.ReleaseError, "not authored by GitHub Actions"):
                release._ci_evidence(
                    hub, hub.checks[1], [release.CI_CONTEXT], head, retained=True)
        actor = {"route": "promotion recovery", "id": release.OWNER_ID,
                 "triggering_actor_id": release.OWNER_ID, "run_attempt": 1, "prior_relay": None,
                 "original_authorization": None}
        for change in ({"id": 1}, {"route": "unknown"}, {},
                       {"prior_relay": 55, "original_authorization": {"run_id": 3}}):
            with self.assertRaises(release.ReleaseError):
                release._publication_evidence(hub, {"publication": dict(actor, **change)})

    def test_recovered_preparation_cannot_redirect_native_publication(self):
        hub = self.hub
        hub.start(44, "draft")
        with patch.object(hub, "generate_draft", side_effect=release.ReleaseError("interrupted")):
            with self.assertRaisesRegex(release.ReleaseError, "interrupted"):
                self.controller.prepare("1.1.0", None, "draft")
        hub.start(45, "draft")
        with self.assertRaisesRegex(release.ReleaseError, "different source"):
            self.controller.prepare("1.1.0", None, "draft")
        draft = self.controller.prepare("1.1.0", hub.source, "draft")
        record = release.parse_release_record(draft["body"])
        for pr, check, required, options in ((2, 0, [], {}), (2, 302, ["other"], {}),
                                            (2, 302, [], {"require_merged": False}),
                                            (2, 302, [], {"require_merged": False,
                                                          "allow_durable_evidence": True})):
            self.assertFalse(self.controller._verify_preparation_record(record, pr, check, required, **options))
        with patch.dict(hub.prs[2], merged_by=hub.owner):
            self.assertFalse(self.controller._verify_preparation_record(record, 2, 302, []))
        hub.publish_fixture(2)
        args = (2, "v1.1.0", record["candidate_sha"])
        for change in ({"expected_check_run": 999}, {"expected_preparation_pr": 3}):
            with self.assertRaises(release.ReleaseError):
                self.controller.verify_published(*args, **change)
        with patch.dict(hub.releases[2], assets=["unexpected"]), self.assertRaises(release.ReleaseError):
            self.controller.verify_published(*args)
        with patch.object(hub, "verify_native_attestation", return_value=""):
            with self.assertRaises(release.ReleaseError):
                self.controller.verify_published(*args)
        with patch.dict(hub.releases[2], body="Owner"), patch.dict(hub.prs, {3: hub.prs[2]}):
            with self.assertRaisesRegex(release.ReleaseError, "unique"):
                self.controller.verify_published(*args)
        hub.start(46, "publish")
        with self.assertRaisesRegex(release.ReleaseError, "original publication authorization"):
            self.controller.prepare("1.1.0", hub.source, "publish")

    def test_automated_historical_release_and_next_promotion_merge_as_source(self):
        hub = self.hub
        new_tree = hub.git.write_tree(hub.source, {"later.txt": b"not released\n"})
        later = hub.git.commit_tree(new_tree, [hub.source], "Later work")
        git(self.root, "update-ref", "refs/heads/main", later)
        hub.start(45, "publish")
        first = self.controller.prepare("1.1.0", hub.source, "publish")
        self.assertEqual(hub.notes["previous_tag_name"], "v1.0.0")
        self.assertEqual(first["preparation_record"]["source_sha"], hub.source)
        self.assertNotIn("later.txt", git(self.root, "ls-tree", "-r", "v1.1.0"))
        self.assertIn("later.txt", git(self.root, "ls-tree", "-r", "main"))
        self.assertEqual(release._catalog_tag(release._load_catalog(hub.git, "main")), "v1.1.0")

    def test_candidate_ci_rejects_historical_package_damage_hidden_by_current_main(self):
        hub = self.hub
        source = hub.source
        repository = hub.git
        broken = repository.write_tree(source, {
            f"{release.PACKAGE}/skills/gpt-repo-mcp/agents/openai.yaml":
            b'interface: {short_description: ""}\n'})
        historical = repository.commit_tree(broken, [source], "Bad historical discovery metadata")
        base = repository.commit_tree(repository.tree(source), [historical], "Restored discovery")
        prepared = release.prepare_revisions(repository, historical, base, "1.2.0", hub.repository)
        git(self.root, "checkout", "--detach", "-q", prepared.bridge_sha)
        with self.assertRaisesRegex(release.ReleaseError, "Invalid candidate Skill"):
            release.validate_candidate(repository, base, prepared.bridge_sha, hub.repository)

    def test_sandbox_context_rejects_placeholder_and_accepts_real_candidate_ci(self):
        hub = self.hub
        hub.repository = release.SANDBOX
        context = "qualification-required-ci"
        hub.native["actions/runs/101"]["path"] = ".github/workflows/qualification-ci.yml"
        for path in ("actions/jobs/201", "check-runs/201"):
            hub.native[path]["name"] = context
        checks = [{"name": context, "workflow": "Qualification CI", "bucket": "pass",
                   "state": "SUCCESS", "link": release._run_url(hub.repository, "101/job/201")}]
        head = hub.prs[1]["head"]["sha"]
        with patch.dict(hub.native["actions/jobs/201"], steps=[
                {"name": "Record the App-created PR check", "conclusion": "success"}]):
            with self.assertRaisesRegex(release.ReleaseError, "candidate validation"):
                release._ci_evidence(hub, checks, [context], head, retained=False, candidate=True)
        release._ci_evidence(hub, checks, [context], head, retained=False, candidate=True)


    def test_catalog_recovery_rejects_stale_parent_extra_parent_and_equivalent_bytes(self):
        hub = self.hub
        version = release.Version.parse("1.1.0")
        base = hub.source
        expected = release.catalog_with_release(release._load_catalog(hub.git, base),
                                                hub.repository, version, "v1.1.0")
        tree = self.controller._catalog_tree(base, expected)
        altered = hub.git.write_tree(base, {release.CATALOG: json.dumps(expected).encode()})
        branch = "skill-release/catalog-v1.1.0-44"
        record = {"version": "v1.1.0", "candidate_sha": "a", "candidate_tree": "b",
                  "source_sha": "c", "source_tree": "d"}
        pr = {"number": 5, "state": "open", "title": "chore(catalog): promote v1.1.0",
              "user": {"login": "fixture[bot]"}, "base": {"sha": base},
              "labels": [{"name": "catalog-promotion"}],
              "body": "Release: `v1.1.0` (ID `2`) Target candidate: `a` / tree `b` Selected source: `c` / tree `d`"}
        hub.prs[5] = pr
        with patch.dict(pr, user={"login": "repository-owner"}):
            self.assertIsNone(
                self.controller._find_catalog_pr(version, {"id": 2}, record, base, expected),
            )
        for change in ({"body": "different"}, {"head": {"ref": "fork"}}):
            with patch.dict(pr, change), self.assertRaises(release.ReleaseError):
                self.controller._find_catalog_pr(version, {"id": 2}, record, base, expected)
        with patch.dict(hub.prs, {6: pr}), self.assertRaisesRegex(release.ReleaseError, "Multiple"):
            self.controller._find_catalog_pr(version, {"id": 2}, record, base, expected)
        old = hub.git.parents(base)[0]
        with patch.dict(pr, base={"sha": old}, labels=[]):
            self.assertIsNone(self.controller._find_catalog_pr(version, {"id": 2}, record, base, expected))
            self.assertEqual(pr["state"], "closed")
        for content, parents in ((tree, [old]), (tree, [base, old]), (altered, [base])):
            head = hub.git.commit_tree(content, parents, "Unexpected recovery head")
            git(self.root, "update-ref", f"refs/heads/{branch}", head)
            pr["head"] = {"ref": branch, "sha": head, "repo": {"full_name": hub.repository}}
            with self.assertRaisesRegex(release.ReleaseError, "unexpected parents"):
                self.controller._find_catalog_pr(version, {"id": 2}, record, base, expected)

    def test_deferred_documentation_does_not_invalidate_supported_integrations(self):
        hub = self.hub
        guide = "docs/skill-releases.md"
        original = hub.git.show(hub.source, guide)
        for section in (b"### Claude Code", b"### Grok Build"):
            updated = original.replace(section, section + b"\nChanged deferred instructions")
            self.assertNotEqual(updated, original)
            sha = hub.git.write_tree(hub.source, {guide: updated})
            self.assertEqual(self.controller._compatibility({"compatibility": "reuse", "compatibility_reference": hub.git.resolve("v1.0.0")}, sha, "qualified-and-promoted"),
                             release.COMPATIBILITY_DISPOSITION)
        updated = original.replace(b"### Owner-controlled migration", b"### Owner-controlled migration changed")
        with self.assertRaisesRegex(release.ReleaseError, "Host integration"):
            self.controller._compatibility({"compatibility": "reuse", "compatibility_reference": hub.git.resolve("v1.0.0")}, hub.git.write_tree(
                hub.source, {guide: updated}), "qualified-and-promoted")

    def test_recovery_inspects_prior_relay_even_when_recovery_dispatch_expired(self):
        hub = self.hub
        data = {"publication": {"route": "promotion recovery", "prior_relay": 55,
                                "original_authorization": None, "run_attempt": 1,
                                "id": 327737, "triggering_actor_id": 327737, "run_id": "56"},
                "release_id": 2, "target": hub.source, "tag": "v1.1.0"}
        release._publication_evidence(hub, data)
        hub.native["actions/runs/55"] = {"id": 55, "run_attempt": 1, "actor": hub.owner,
                                       "triggering_actor": {"id": 0}}
        with self.assertRaises(release.ReleaseError):
            release._publication_evidence(hub, data)

    def test_interrupted_later_publish_dispatch_recovers_with_separate_authority(self):
        hub = self.hub
        hub.start(42, "draft")
        self.controller.prepare("1.1.0", None, "draft")
        hub.start(43, "publish")
        with patch.object(self.controller, "promote", side_effect=release.ReleaseError("interrupted")):
            with self.assertRaisesRegex(release.ReleaseError, "interrupted"):
                self.controller.prepare("1.1.0", hub.source, "publish")
        hub.start(45, "publish")
        with patch.object(hub, "publish", side_effect=AssertionError("Must not republish")):
            result = self.controller.prepare("1.1.0", hub.source, "publish")
        actor = result["publication_actor"]
        self.assertEqual(actor["original_authorization"]["run_id"], "43")
        self.assertEqual(result["preparation_record"]["operation"], "draft")
        data = {"publication": actor, "release_id": 2, "target": result["resolved_target_sha"],
                "tag": "v1.1.0"}
        del hub.native["actions/runs/45"]
        with patch.dict(hub.native["actions/runs/43"], display_title="Native Skill release draft"):
            with self.assertRaisesRegex(release.ReleaseError, "controller identity"):
                release._publication_evidence(hub, data)
        del hub.native["actions/runs/43"]
        with patch.dict(hub.native["check-runs/402"], conclusion="failure"):
            with self.assertRaisesRegex(release.ReleaseError, "App publication"):
                release._publication_evidence(hub, data)
        del hub.native["check-runs/402"]
        release._publication_evidence(hub, data)

    def test_interrupted_automated_promotion_resumes_without_d17_or_republication(self):
        hub = self.hub
        with patch.object(self.controller, "promote", side_effect=release.ReleaseError("interrupted")):
            with self.assertRaisesRegex(release.ReleaseError, "interrupted"):
                self.controller.prepare("1.1.0", None, "publish")
        hub.start(45, "publish")
        with patch.object(hub, "publish", side_effect=AssertionError("Must not republish")):
            result = self.controller.prepare("1.1.0", hub.source, "publish")
        self.assertEqual(result["publication_actor"]["route"], "promotion recovery")
        self.assertEqual(release._catalog_tag(release._load_catalog(hub.git, "main")), "v1.1.0")

    def test_consecutive_release_uses_actual_catalog_merge_as_source(self):
        hub = self.hub
        self.controller.prepare("1.1.0", None, "publish")
        main = hub.git.resolve("main")
        self.assertEqual(main, hub.prs[3]["merge_commit_sha"])
        hub.start(45, "publish")
        second = self.controller.prepare("1.2.0", None, "publish")
        self.assertEqual(second["preparation_record"]["source_sha"], main)
        self.assertEqual(hub.notes["previous_tag_name"], "v1.1.0")
        self.assertEqual(release._catalog_tag(release._load_catalog(hub.git, "main")), "v1.2.0")

    def test_first_catalog_promotion_reuses_only_verified_initial_fallback_shape(self):
        hub = self.hub
        git = hub.git
        repository = "danielbyon/gpt-repo-mcp"
        hub.repository = repository
        self.controller.repository = repository
        initial_catalog = json.loads(json.dumps(release._load_catalog(git, "main")))
        initial_catalog["plugins"] = [
            plugin for plugin in initial_catalog["plugins"]
            if plugin.get("name") != "gpt-repo-mcp"
        ]
        initial_catalog["plugins"].append({
            "name": "unrelated-plugin",
            "source": {
                "source": "git-subdir",
                "url": "https://github.com/example/unrelated.git",
                "path": "./plugins/unrelated",
                "ref": "v1.0.0",
            },
        })

        def commit_catalog(parent, catalog, message):
            content = (json.dumps(catalog, indent=2, ensure_ascii=False) + "\n").encode()
            tree = git.write_tree(parent, {release.CATALOG: content})
            return git.commit_tree(tree, [parent], message)

        initial_content = (json.dumps(initial_catalog, indent=2, ensure_ascii=False) + "\n").encode()
        initial_tree = git.write_tree(git.resolve("main"), {release.CATALOG: initial_content})
        initial_source = git.commit_tree(initial_tree, [], "initial release source")
        promoted_catalog = release.catalog_with_release(
            initial_catalog, hub.repository, release.Version.parse("1.0.0"), "v1.0.0",
        )
        first_promoted_source = commit_catalog(
            initial_source, promoted_catalog, "first catalog promotion",
        )
        self.assertEqual(hub.repository, "danielbyon/gpt-repo-mcp")
        self.assertNotEqual(hub.repository, release.SANDBOX)
        self.assertEqual(git.parents(initial_source), [])
        self.assertEqual(git.parents(first_promoted_source), [initial_source])
        self.assertIsNone(release._catalog_tag(release._load_catalog(git, initial_source)))
        self.assertEqual(
            release._catalog_tag(release._load_catalog(git, first_promoted_source)),
            "v1.0.0",
        )

        initial_tree = git.tree(initial_source)
        initial_acceptance = "initial-ready-acceptance"
        initial_compatibility = {
            "compatibility": "focused-pass:issuecomment-901",
            "acceptance": initial_acceptance,
            "substantive_tree": initial_tree,
        }
        initial_comment = {
            "user": {"id": release.OWNER_ID},
            "id": 901,
            "issue_url": (
                f"https://api.github.com/repos/{repository}/issues/"
                f"{release.QUALIFICATION_ISSUE}"
            ),
            "body": (
                f"Compatibility PASS {initial_tree} ChatGPT Workspace and Codex\n"
                "Both first-release host integrations passed."
            ),
        }
        with patch.object(
                self.controller, "_first_qualified_compatibility_baseline",
                return_value=(initial_source, "v1.0.0", initial_acceptance, initial_tree)):
            with patch.object(hub, "api", return_value=initial_comment):
                self.assertEqual(
                    self.controller._compatibility(
                        initial_compatibility, first_promoted_source,
                        "qualified-and-promoted",
                    ),
                    initial_compatibility["compatibility"],
                )

        unrelated_acceptance = dict(
            initial_compatibility, acceptance="different-ready-acceptance",
        )
        with patch.object(
                self.controller, "_first_qualified_compatibility_baseline",
                return_value=(initial_source, "v1.0.0", initial_acceptance, initial_tree)):
            with patch.object(hub, "api", return_value=initial_comment) as comment_api:
                with self.assertRaisesRegex(
                        release.ReleaseError, "applicable compatibility disposition"):
                    self.controller._compatibility(
                        unrelated_acceptance, first_promoted_source,
                        "qualified-and-promoted",
                    )
                comment_api.assert_not_called()

        changed_guide = git.show(
            first_promoted_source, "docs/skill-releases.md",
        ).replace(
            b"Successful release qualification does not install or activate this Skill.",
            b"Successful release qualification installs this Skill.",
            1,
        )
        changed_source = git.commit_tree(
            git.write_tree(
                first_promoted_source,
                {"docs/skill-releases.md": changed_guide},
            ),
            [first_promoted_source], "Change the host integration contract",
        )
        changed_compatibility = dict(
            initial_compatibility,
            substantive_tree=git.tree(changed_source),
        )
        with patch.object(
                self.controller, "_first_qualified_compatibility_baseline",
                return_value=(initial_source, "v1.0.0", initial_acceptance, initial_tree)):
            with patch.object(hub, "api", return_value=initial_comment):
                with self.assertRaisesRegex(
                        release.ReleaseError, "Focused compatibility result"):
                    self.controller._compatibility(
                        changed_compatibility, changed_source,
                        "qualified-and-promoted",
                    )

        def accepted_reuse_source(candidate):
            # Reuse the exact accepted-review shape, including a later acceptance
            # identity and the parser's default empty affected-host list.
            base = initial_source
            head = candidate
            candidate_tree = git.tree(candidate)
            evidence = {
                "head": head,
                "base": base,
                "tree": candidate_tree,
                "independent_review": "accepted",
                "orchestrator_inspection": "accepted",
                "required_ci": "passed",
                "checks": {"required": "passed"},
                "verdict": "READY",
                "compatibility": "reuse",
            }
            comment_id = 902
            comment = {
                "user": {"id": release.OWNER_ID},
                "id": comment_id,
                "issue_url": (
                    f"https://api.github.com/repos/{repository}/issues/{comment_id}"
                ),
                "body": "Accepted integration: " + json.dumps(evidence),
                "created_at": "2025-01-01T00:00:00Z",
                "updated_at": "2025-01-02T00:00:00Z",
            }
            github = Mock()
            github.repository = repository
            github.api.return_value = [comment]
            pr = {
                "number": comment_id,
                "merged_by": {"id": release.OWNER_ID},
                "merged_at": "2025-01-03T00:00:00Z",
            }
            source = release._accepted_review(
                git, github, pr, base, head, candidate_tree,
            )
            self.assertEqual(source["affected_hosts"], [])
            self.assertNotEqual(source["acceptance"], initial_acceptance)
            self.assertEqual(source["substantive_tree"], candidate_tree)
            return source

        def reuse_from_initial_fallback(candidate):
            with patch.object(
                    self.controller, "_first_qualified_compatibility_baseline",
                    return_value=(initial_source, "v1.0.0", initial_acceptance, initial_tree)) as baseline:
                result = self.controller._compatibility(
                    accepted_reuse_source(candidate), candidate,
                    "qualified-and-promoted",
                )
                baseline.assert_called_once_with()
                return result

        self.assertEqual(
            reuse_from_initial_fallback(first_promoted_source),
            release.COMPATIBILITY_DISPOSITION,
        )

        def crlf(content):
            return content.replace(b"\r\n", b"\n").replace(b"\n", b"\r\n")

        crlf_files = {}
        for skill in release.SKILLS:
            skill_path = f"{release.PACKAGE}/skills/{skill}"
            crlf_files[f"{skill_path}/SKILL.md"] = crlf(
                git.show(first_promoted_source, f"{skill_path}/SKILL.md"),
            )
            crlf_files[f"{skill_path}/agents/openai.yaml"] = crlf(
                git.show(first_promoted_source, f"{skill_path}/agents/openai.yaml"),
            )
        guide = git.show(first_promoted_source, "docs/skill-releases.md")
        guide_before, guide_section = guide.split(b"## 5. ", 1)
        compatibility_section, guide_after = guide_section.split(b"## 6. ", 1)
        crlf_files["docs/skill-releases.md"] = (
            guide_before + b"## 5. " + crlf(compatibility_section)
            + b"## 6. " + guide_after
        )
        crlf_candidate = git.commit_tree(
            git.write_tree(first_promoted_source, crlf_files),
            [first_promoted_source], "Convert compared release text to CRLF",
        )
        self.assertNotEqual(git.tree(crlf_candidate), git.tree(first_promoted_source))
        self.assertEqual(
            reuse_from_initial_fallback(crlf_candidate),
            release.COMPATIBILITY_DISPOSITION,
        )

        with patch.object(
                self.controller, "_first_qualified_compatibility_baseline",
                return_value=(initial_source, "v1.0.0", initial_acceptance, initial_tree)):
            with self.assertRaisesRegex(release.ReleaseError, "applicable compatibility disposition"):
                self.controller._compatibility(
                    {"compatibility": "reuse"}, initial_source, "qualified-and-promoted",
                )

            altered_self_catalog = json.loads(json.dumps(promoted_catalog))
            own_entry = next(
                plugin for plugin in altered_self_catalog["plugins"]
                if plugin["name"] == "gpt-repo-mcp"
            )
            own_entry["source"]["path"] = "./plugins/altered"
            altered_self = commit_catalog(
                first_promoted_source, altered_self_catalog, "altered self catalog entry",
            )
            with self.assertRaisesRegex(release.ReleaseError, "applicable compatibility disposition"):
                self.controller._compatibility(
                    {"compatibility": "reuse"}, altered_self, "qualified-and-promoted",
                )

            altered_unrelated_catalog = json.loads(json.dumps(promoted_catalog))
            unrelated_entry = next(
                plugin for plugin in altered_unrelated_catalog["plugins"]
                if plugin["name"] == "unrelated-plugin"
            )
            unrelated_entry["source"]["ref"] = "v1.1.0"
            altered_unrelated = commit_catalog(
                first_promoted_source, altered_unrelated_catalog,
                "altered unrelated catalog entry",
            )
            with self.assertRaisesRegex(release.ReleaseError, "applicable compatibility disposition"):
                self.controller._compatibility(
                    {"compatibility": "reuse"}, altered_unrelated, "qualified-and-promoted",
                )

        with patch.object(self.controller, "_first_qualified_compatibility_baseline") as fallback:
            with self.assertRaisesRegex(release.ReleaseError, "applicable compatibility disposition"):
                self.controller._compatibility(
                    {
                        "compatibility": "reuse",
                        "compatibility_reference": initial_source,
                    },
                    first_promoted_source, "qualified-and-promoted",
                )
            fallback.assert_not_called()

    def test_catalog_promotion_rejects_mode_changes_with_unchanged_blob(self):
        git = self.hub.git
        repository = self.hub.repository
        base = git.resolve("main")

        for path in (release.CATALOG, release.CLAUDE_CATALOG):
            with self.subTest(path=path):
                blob = git.blob_id(base, path)
                with tempfile.TemporaryDirectory() as directory:
                    env = {"GIT_INDEX_FILE": str(Path(directory) / "index")}
                    git.run("read-tree", base, env=env)
                    git.run(
                        "update-index", "--cacheinfo", f"100755,{blob},{path}",
                        env=env,
                    )
                    tree = git.run("write-tree", env=env)
                integration = git.commit_tree(
                    tree, [base], f"Change catalog mode for {path}",
                )

                self.assertEqual(blob, git.blob_id(integration, path))
                with self.assertRaises(release.ReleaseError):
                    release.validate_catalog_promotion(
                        git, base, integration, lambda *_: None, repository,
                    )

    def test_catalog_promotion_allows_codex_selection_when_claude_is_unchanged(self):
        git = self.hub.git
        repository = self.hub.repository
        base = git.resolve("main")
        target = git.commit_tree(git.tree(base), [base], "Qualified release target")
        tag = "v99.0.0"
        git.run("tag", tag, target)
        git.run("update-ref", "refs/heads/main", target)
        base = target
        catalog = release.catalog_with_release(
            release._load_catalog(git, base), repository,
            release.Version.parse("99.0.0"), tag,
        )
        content = (json.dumps(catalog, indent=2, ensure_ascii=False) + "\n").encode()
        integration_tree = git.write_tree(base, {release.CATALOG: content})
        integration = git.commit_tree(
            integration_tree, [base], "Promote qualified Codex release",
        )

        self.assertEqual(
            git.blob_id(base, release.CLAUDE_CATALOG),
            git.blob_id(integration, release.CLAUDE_CATALOG),
        )
        release.validate_catalog_promotion(
            git, base, integration, lambda *_: None, repository,
        )

    def test_prepare_revisions_preserves_crlf_lockfile_blobs(self):
        git = self.hub.git
        base = git.resolve("main")
        lock_path = "package-lock.json"
        original = git.runner.run(
            ["git", "cat-file", "blob", git.blob_id(base, lock_path)],
            cwd=git.root, input_data=b"",
        ).stdout
        crlf_lock = original.replace(b"\r\n", b"\n").replace(b"\n", b"\r\n")
        lock_blob = git.runner.run(
            ["git", "hash-object", "-w", "--stdin"],
            cwd=git.root, input_data=crlf_lock,
        ).stdout.strip().decode("ascii")
        with tempfile.TemporaryDirectory() as directory:
            env = {"GIT_INDEX_FILE": str(Path(directory) / "index")}
            git.run("read-tree", base, env=env)
            git.run(
                "update-index", "--cacheinfo",
                f"100644,{lock_blob},{lock_path}", env=env,
            )
            source_tree = git.run("write-tree", env=env)
        source = git.commit_tree(source_tree, [base], "CRLF lockfile source")
        current_main = git.commit_tree(source_tree, [source], "Advance main")
        git.run("update-ref", "refs/heads/main", current_main)

        def raw_file(commit, path):
            return git.runner.run(
                ["git", "cat-file", "blob", git.blob_id(commit, path)],
                cwd=git.root, input_data=b"",
            ).stdout

        self.assertIn(b"\r\n", raw_file(source, lock_path))
        metadata_paths = sorted(
            set(release.METADATA_PATHS) | set(release.SERVER_METADATA_PATHS)
        )
        source_files = {path: raw_file(source, path) for path in metadata_paths}
        base_files = {path: raw_file(current_main, path) for path in metadata_paths}
        new_version = "99.0.0"
        expected_candidate = release.update_package_metadata(
            source_files, release.Version.parse(new_version), self.hub.repository,
        )[lock_path]
        expected_bridge = release.update_package_metadata(
            base_files, release.Version.parse(new_version), self.hub.repository,
        )[lock_path]

        prepared = release.prepare_revisions(
            git, source, current_main, new_version, self.hub.repository,
        )

        self.assertEqual(raw_file(prepared.candidate_sha, lock_path), expected_candidate)
        self.assertEqual(raw_file(prepared.bridge_sha, lock_path), expected_bridge)
        self.assertIn(b"\r\n", raw_file(prepared.candidate_sha, lock_path))
        self.assertIn(b"\r\n", raw_file(prepared.bridge_sha, lock_path))

    def test_manual_draft_d17_retention_and_surviving_native_conflicts(self):
        hub = self.hub
        later = hub.git.commit_tree(hub.git.tree(hub.source), [hub.source], "Later main")
        git(self.root, "update-ref", "refs/heads/main", later)
        hub.start(44, "draft")
        draft = self.controller.prepare("1.1.0", hub.source, "draft")
        self.assertTrue(draft["draft"])
        self.assertFalse(draft["immutable"])
        self.assertEqual(release._catalog_tag(release._load_catalog(hub.git, "main")), "v1.0.0")
        record = release.parse_release_record(draft["body"])
        preparation = (record, int(record["preparation_pr"]),
                       int(record["preparation_check_run"]), [])
        self.assertIs(self.controller._verify_preparation_record(*preparation), True)
        mutations = (
            ("actions/runs/44", "head_sha", "Preparation controller SHA conflicts"),
            ("actions/jobs/201", "conclusion", "Contradictory native CI evidence at actions/jobs/201"),
            ("actions/runs/102", "event", "Contradictory native CI evidence at actions/runs/102"),
            ("check-runs/302", "head_sha", "Contradictory App candidate Check Run"),
            ("check-runs/202", "conclusion", "Contradictory native CI evidence at check-runs/202"),
        )
        for key, field, reason in mutations:
            with self.subTest(record=key), patch.dict(hub.native[key], {field: "conflict"}):
                with self.assertRaisesRegex(release.ReleaseError, reason):
                    self.controller._verify_preparation_record(*preparation)
        self.assertIs(self.controller._verify_preparation_record(*preparation), True)
        hub.publish_fixture(2)
        hub.start(46, "reconcile")
        hub.native = {"actions/runs/46": hub.native["actions/runs/46"]}
        args = (2, "v1.1.0", draft["target_commitish"], 2, 302)

        now = 100.0

        def monotonic():
            return now

        def advance(seconds):
            nonlocal now
            now += seconds

        def unavailable(*command, **kwargs):
            target_sha = hub.git.resolve(command[2])
            diagnostic = f"no attestations for tag {command[2]} (sha1:{target_sha})\n"
            return subprocess.CompletedProcess(["gh", *command], 1, "", diagnostic)

        catalog_before = (self.root / release.CATALOG).read_bytes()
        with (patch.object(release.time, "monotonic", side_effect=monotonic),
              patch.object(release.time, "sleep", side_effect=advance),
              patch.object(hub, "_command_result", side_effect=unavailable) as native_calls,
              patch.object(hub, "publish", side_effect=AssertionError("Must not republish")),
              contextlib.redirect_stderr(io.StringIO())):
            with self.assertRaisesRegex(
                release.ReleaseError, "five-minute availability budget",
            ) as raised:
                self.controller.reconcile_published(*args)

        message = str(raised.exception)
        self.assertIn("fresh Owner-authorized D17 reconcile dispatch from trusted main", message)
        self.assertIn(
            f"operation=reconcile, release_id=2, tag=v1.1.0, target_sha={draft['target_commitish']}, "
            "preparation_pr=2, check_run_id=302",
            message,
        )
        self.assertNotIn("operation=publish", message)
        self.assertEqual(native_calls.call_count, 30)
        self.assertEqual(now, 400.0)
        self.assertEqual(hub.attestation_retry_modes[-1:], [True])
        self.assertFalse(hub.releases[2]["draft"])
        self.assertTrue(hub.releases[2]["immutable"])
        self.assertEqual((self.root / release.CATALOG).read_bytes(), catalog_before)
        self.assertFalse(any(pr.get("title") == "chore(catalog): promote v1.1.0"
                             for pr in hub.prs.values()))

        hub.start(47, "reconcile")
        with patch.object(hub, "merge_pull_request", side_effect=release.ReleaseError("interrupted")):
            with self.assertRaisesRegex(release.ReleaseError, "interrupted"):
                self.controller.reconcile_published(*args)
        self.assertEqual(hub.prs[3]["state"], "open")
        original_head = hub.prs[3]["head"]["sha"]
        hub.start(48, "reconcile")
        for number in (47, 48):
            with patch.dict(hub.native[f"actions/runs/{number}"], display_title="wrong preparation"):
                with self.assertRaisesRegex(release.ReleaseError, "controller identity"):
                    self.controller.reconcile_published(*args)
        self.assertEqual(hub.prs[3]["state"], "open")
        result = self.controller.reconcile_published(*args)
        self.assertEqual(result["promotion"], "PASS")
        self.assertEqual(hub.attestation_retry_modes[-2:], [True, False])
        self.assertEqual(len(hub.prs), 3)
        sealed = json.loads(hub.prs[3]["body"].split(release.PROMOTION_MARKER)[-1])
        self.assertEqual(sealed["head"], original_head)
        self.assertEqual(sealed["catalog_dispatch"]["run_id"], "47")
        self.assertEqual(sealed["publication"]["run_id"], "48")
        with patch.dict(sealed["catalog_dispatch"], preparation_check=999):
            with self.assertRaisesRegex(release.ReleaseError, "recovery conflicts"):
                release._publication_evidence(hub, sealed)
        run = hub.native["actions/runs/47"]
        with patch.dict(hub.native):
            del hub.native["actions/runs/48"]
            with patch.dict(run, triggering_actor={"id": 1}), self.assertRaises(release.ReleaseError):
                release._publication_evidence(hub, sealed)
        with patch.dict(hub.native):
            del hub.native["actions/runs/47"]
            release._publication_evidence(hub, sealed)
        self.assertIs(hub.native["actions/runs/47"], run)
        hub.catalog_ci(hub.prs[3]["base"]["sha"], hub.git.resolve("HEAD"))
        invalid_dispatches = (
            ({"display_title": run["display_title"] + "0"}, "Contradictory publication controller identity"),
            ({"run_attempt": 2}, "Workflow run identity or attempt does not match its event"),
            ({"actor": {"id": 1}}, "Only the recorded Owner can authorize this operation"),
            ({"triggering_actor": {"id": 1}}, "Only the recorded Owner can authorize this operation"),
        )
        for change, reason in invalid_dispatches:
            with self.subTest(change=change), patch.dict(run, change):
                with self.assertRaisesRegex(release.ReleaseError, reason):
                    hub.catalog_ci(hub.prs[3]["base"]["sha"], hub.git.resolve("HEAD"))

    def test_d17_replaces_catalog_pr_after_hold_fails_original_ci(self):
        hub = self.hub
        later = hub.git.commit_tree(hub.git.tree(hub.source), [hub.source], "Later main")
        git(self.root, "update-ref", "refs/heads/main", later)
        hub.start(44, "draft")
        draft = self.controller.prepare("1.1.0", hub.source, "draft")
        hub.publish_fixture(2)
        record = release.parse_release_record(draft["body"])
        args = (
            2, "v1.1.0", draft["target_commitish"],
            int(record["preparation_pr"]), int(record["preparation_check_run"]),
        )
        hub.start(46, "reconcile")

        failed_prs, fail_check = self._fail_first_catalog_check_for_hold(hub)
        with (patch.object(hub, "wait_for_required_checks", side_effect=fail_check),
              self._fixed_git_commit_timestamps(),
              patch.object(hub, "publish", side_effect=AssertionError("D17 must not publish")),
              self.assertRaisesRegex(
                  release.ReleaseError,
                  "required check failed while compatibility hold was active",
              )):
            self.controller.reconcile_published(*args)

        self.assertEqual(len(failed_prs), 1)
        failed_number = failed_prs[0]
        published = hub.releases[2]
        self._assert_failed_catalog_pr_matches_release(
            hub, failed_number, published, record,
        )
        self.assertEqual(hub.checks[failed_number][0]["state"], "FAILURE")
        self._close_failed_catalog_pr(hub, failed_number)
        failed_head = hub.prs[failed_number]["head"]["sha"]

        hub.start(47, "reconcile")
        with (self._fixed_git_commit_timestamps(),
              patch.object(hub, "publish", side_effect=AssertionError("D17 must not republish"))):
            result = self.controller.reconcile_published(*args)

        self.assertIn("PASS", result["promotion"])
        self.assertEqual(hub.prs[failed_number]["state"], "closed")
        replacement = self._assert_fresh_catalog_pr(hub, failed_number, published, record)
        self.assertEqual(
            git(self.root, "show", "-s", "--format=%s", failed_head),
            "chore(catalog): promote v1.1.0 run=46",
        )
        self.assertEqual(
            git(self.root, "show", "-s", "--format=%s", replacement["head"]["sha"]),
            "chore(catalog): promote v1.1.0 run=47",
        )
        self.assertEqual(hub.releases[2]["id"], published["id"])
        self.assertEqual(hub.releases[2]["tag_name"], "v1.1.0")
        self.assertFalse(hub.releases[2]["draft"])
        self.assertTrue(hub.releases[2]["immutable"])

    def test_owner_direct_ui_with_native_notes_and_no_controller_record_in_body(self):
        hub = self.hub
        hub.start(44, "draft")
        api = hub.api

        def interrupt(path, **kwargs):
            if path.endswith("/releases") and kwargs.get("method") == "POST":
                raise release.ReleaseError("Stopped before draft creation")
            return api(path, **kwargs)

        with patch.object(hub, "api", side_effect=interrupt):
            with self.assertRaisesRegex(release.ReleaseError, "Stopped before draft"):
                self.controller.prepare("1.1.0", None, "draft")
        self.assertEqual(list(hub.releases), [1])
        self.assertTrue(hub.prs[2]["merged_at"])
        record = release.parse_release_record(hub.prs[2]["body"])
        draft = {"id": 9, "tag_name": "v1.1.0", "target_commitish": record["candidate_sha"],
                 "author": hub.owner, "assets": [], "draft": True, "immutable": False,
                 "prerelease": False, "name": "Owner release", "body": "Owner notes"}
        hub.releases[9] = draft
        hub.publish_fixture(9)
        hub.start(47, "", "workflow_run")
        hub.native["actions/runs/46"] = {
            "id": 46, "event": "release", "conclusion": "success", "run_attempt": 1,
            "path": ".github/workflows/release-event-relay.yml", "actor": hub.owner,
            "triggering_actor": hub.owner, "head_branch": "v1.1.0", "head_sha": draft["target_commitish"],
            "display_title": "release-id=9 tag=v1.1.0", "head_repository": {"full_name": hub.repository}}
        event = self.root / "event.json"
        event.write_text(json.dumps({"workflow_run": {"id": 46}}))
        os.environ["GITHUB_EVENT_PATH"] = str(event)
        hub.start(48, "reconcile")
        with self.assertRaisesRegex(release.ReleaseError, "historical source"):
            self.controller.reconcile_published(9, "v1.1.0", draft["target_commitish"], 2, 302)
        hub.start(47, "", "workflow_run")
        with self.assertRaisesRegex(release.ReleaseError, "workflow_run event"):
            self.controller.handle_release_event("45")
        for change in ({"event": "push"}, {"path": "wrong"}, {"conclusion": "skipped"},
                       {"actor": {"id": 2}}, {"triggering_actor": {"id": 2}},
                       {"head_branch": "latest"}, {"head_repository": {"full_name": "other/repo"}},
                       {"display_title": "invalid"}, {"display_title": "release-id=8 tag=v1.1.0"},
                       {"head_sha": hub.source}):
            with patch.dict(hub.native["actions/runs/46"], change), self.assertRaises(release.ReleaseError):
                self.controller.handle_release_event("46")
        self.assertEqual(self.controller.handle_release_event("46")["promotion"], "PASS")
        self.assertEqual(hub.attestation_retry_modes[-3:], [True, False, False])
        for key, change in (("actions/runs/46", {"triggering_actor": {"id": 1}}),
                            ("actions/runs/46", {"conclusion": "failure"}),
                            ("actions/runs/47", {"event": "push"})):
            with patch.dict(hub.native[key], change), self.assertRaises(release.ReleaseError):
                hub.catalog_ci(hub.prs[3]["base"]["sha"], hub.git.resolve("HEAD"))
        self.assertEqual(hub.releases[9]["body"], "Owner notes")

    def test_retired_acceptance_fields_do_not_bypass_changed_host_compatibility(self):
        for field in ("independent_review", "orchestrator_inspection", "tree", "compatibility"):
            with self.subTest(field=field), patch.dict(self.hub.acceptance, {field: "unknown"}):
                source, _ = self._protected_source()
                self.assertEqual(source["source_mode"], "protected-main")
        git_repo = self.hub.git
        changed = git_repo.write_tree(self.hub.source, {
            f"{release.PACKAGE}/skills/gpt-repo-mcp/agents/openai.yaml": b"changed"})
        with self.assertRaisesRegex(release.ReleaseError, "Host integration"):
            self.controller._compatibility({"compatibility": "reuse", "compatibility_reference": self.hub.git.resolve("v1.0.0")}, changed, "qualified-and-promoted")
        with patch.dict(os.environ, {"RELEASE_COMPATIBILITY_HOLD": "broken refresh"}):
            with self.assertRaisesRegex(release.ReleaseError, "compatibility"):
                self.controller.verify_catalog_release("v1.1.0", self.hub.source)
        self.assertEqual(len(self.hub.prs), 1)

    def test_publication_rechecks_capability_collision_and_state_before_patch(self):
        hub = self.hub
        required = sorted(release.PROTECTED_MAIN_REQUIRED_CHECKS)
        hub.start(44, "draft")
        draft = self.controller.prepare("1.1.0", None, "draft")
        record = release.parse_release_record(draft["body"])
        hub.start(45, "publish")
        for changes in ({"target_commitish": hub.source}, {"assets": [{"name": "unexpected"}]},
                        {"draft": False}, {"author": hub.owner}, {"body": "rewritten"}):
            with self.subTest(changes=changes), patch.dict(hub.releases[2], changes):
                with self.assertRaises(release.ReleaseError):
                    self.controller._publish_and_promote(draft, "v1.1.0", record, required,
                                                         hub.native["actions/runs/45"])
        with patch.dict(hub.releases, {3: dict(draft, id=3)}):
            with self.assertRaisesRegex(release.ReleaseError, "Multiple releases"):
                self.controller._release_by_tag("v1.1.0")
        with patch.object(hub, "publish", side_effect=release.ReleaseError("lost before PATCH")):
            with self.assertRaisesRegex(release.ReleaseError, "lost before PATCH"):
                self.controller.prepare("1.1.0", hub.source, "publish")
        with self.assertRaisesRegex(release.ReleaseError, "already has a publication authorization"):
            self.controller.prepare("1.1.0", hub.source, "publish")
        hub.immutable = False
        with self.assertRaisesRegex(release.ReleaseError, "capability"):
            self.controller._publish_and_promote(draft, "v1.1.0", record, required,
                                                 hub.native["actions/runs/45"])
        self.assertTrue(hub.releases[2]["draft"])

    def test_publish_patch_restores_checked_body_after_draft_edit_race(self):
        hub = self.hub
        hub.start(44, "draft")
        draft = self.controller.prepare("1.1.0", None, "draft")
        checked_body = draft["body"]
        hub.start(45, "publish")
        original_publish = hub.publish

        def edit_then_publish(release_id, tag, target_sha, body):
            hub.releases[release_id]["body"] = "concurrent UI edit"
            return original_publish(release_id, tag, target_sha, body)

        with patch.object(hub, "publish", side_effect=edit_then_publish):
            published = self.controller.prepare("1.1.0", hub.source, "publish")

        self.assertEqual(published["body"], checked_body)
        self.assertEqual(hub.releases[2]["body"], checked_body)


    def test_focus_requires_all_affected_host_paths(self):
        hub = self.hub
        changed = hub.git.write_tree(hub.source, {
            f"{release.PACKAGE}/skills/gpt-repo-mcp/agents/openai.yaml": b"changed"})
        evidence = {"compatibility": "focused-pass:issuecomment-42", "substantive_tree": changed, "compatibility_reference": hub.git.resolve("v1.0.0")}
        result = {"id": 42, "user": hub.owner,
                  "issue_url": f"https://api.github.com/repos/{hub.repository}/issues/{release.QUALIFICATION_ISSUE}",
                  "body": f"Compatibility PASS {changed} Codex\nChecked discovery"}
        hub.native["issues/comments/42"] = result
        with self.assertRaisesRegex(release.ReleaseError, "affected paths"):
            self.controller._compatibility(evidence, changed, "qualified-and-promoted")
        result["body"] = f"Compatibility PASS {changed} ChatGPT Workspace and Codex\nChecked both"
        self.assertEqual(self.controller._compatibility(evidence, changed, "qualified-and-promoted"), evidence["compatibility"])
        evidence.update(affected_hosts=["Codex"], substantive_tree=hub.git.tree(hub.source))
        result["body"] = f"Compatibility PASS {evidence['substantive_tree']} Codex\nChecked refresh"
        self.assertEqual(self.controller._compatibility(evidence, hub.source, "qualified-and-promoted"), evidence["compatibility"])


if __name__ == "__main__":
    unittest.main()
