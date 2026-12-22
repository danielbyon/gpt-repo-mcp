#!/usr/bin/env python3
"""Prepare and qualify immutable native Skill releases with GitHub's own APIs."""
from __future__ import annotations

import argparse
import base64
import binascii
from dataclasses import dataclass
from datetime import datetime, timezone
import fnmatch
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
from typing import Any, Callable, Iterable
from urllib.parse import quote


OWNER_ID = 327737
PACKAGE = "plugins/gpt-repo-mcp"
CATALOG = ".agents/plugins/marketplace.json"
CLAUDE_CATALOG = ".claude-plugin/marketplace.json"
SKILLS = (
    "gpt-repo-mcp",
)
SKILL_REFERENCES = (
    "discovery-and-identity.md",
    "registration.md",
    "activation-and-recovery.md",
    "repository-operations.md",
    "troubleshooting.md",
)
METADATA_PATHS = (f"{PACKAGE}/plugin.json",) + tuple(
    f"{PACKAGE}/skills/{name}/SKILL.md" for name in SKILLS
)
# The server and Skill share releases. These root files carry the same version
# and are transformed only by their permitted field-level changes.
SERVER_METADATA_PATHS = ("package.json", "package-lock.json", "CHANGELOG.md")
FINAL_VERSION = re.compile(r"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$")
SHA = re.compile(r"^[0-9a-f]{40}$")
ATTESTATION_AVAILABILITY_BUDGET = 5 * 60
ATTESTATION_RETRY_INTERVAL = 10
NATIVE_VERIFY_COMMAND_TIMEOUT = 90


class _DuplicateJSONKey(ValueError):
    """Identify duplicate object keys in JSON that Python would otherwise accept."""


def _unique_json_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise _DuplicateJSONKey(key)
        result[key] = value
    return result


def _decode_json_without_duplicates(raw: bytes, label: str) -> Any:
    """Decode JSON while rejecting duplicate keys at every object depth."""
    try:
        return json.loads(raw.decode("utf-8"), object_pairs_hook=_unique_json_object)
    except _DuplicateJSONKey as error:
        raise ReleaseError(f"{label} contains duplicate JSON keys") from error
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ReleaseError(f"{label} is invalid JSON") from error


def _decode_json_object_without_duplicates(raw: bytes, label: str) -> dict[str, Any]:
    """Decode an unambiguous JSON object and reject other top-level shapes."""
    parsed = _decode_json_without_duplicates(raw, label)
    if not isinstance(parsed, dict):
        raise ReleaseError(f"{label} must be a JSON object")
    return parsed
RECORD_START = "<!-- native-skill-release-record-v1"
RECORD_END = "native-skill-release-record-v1 -->"
COMPATIBILITY_DISPOSITION = (
    "reused the initial gpt-repo-mcp host qualification; no affected host contract changed"
)
# Issue that records Owner-authored compatibility qualification evidence.
QUALIFICATION_ISSUE = 100
# Historical server tags that predate the plugin package. Verified at the
# b56152e6 baseline as lightweight commit tags and ancestors of main, with no
# native GitHub release. The controller re-verifies these identities at
# dispatch time and fails closed if observed history contradicts them.
# Historical server tags that predate the plugin package. Grandfathering is
# bound to the exact verified target identities at the b56152e6 baseline. A
# remote SemVer tag outside this verified name-and-target set fails closed.
GRANDFATHERED_TAGS = {
    "v0.1.0": "bbeca43b6b9b01a4ae631e7da888373811ed409f",
    "v0.2.0": "9c2c5cd55f55d7064ddba63ae45208523940b710",
}


def _grandfathered_match(git: "GitRepository", tag: str) -> bool:
    """True only when a historical tag matches its verified name and target."""
    expected = GRANDFATHERED_TAGS.get(tag)
    if expected is None:
        return False
    try:
        return git.resolve(f"refs/tags/{tag}") == expected
    except (ReleaseError, OSError, subprocess.SubprocessError):
        return False


class ReleaseError(RuntimeError):
    """A release operation cannot safely continue from the observed state."""


class GitHubAPIError(ReleaseError):
    """Report the failed operation without echoing CLI output or request data."""

    def __init__(self, method: str, path: str, token: str, status: int | None):
        self.status = status
        role = "App installation" if token == "app" else "GITHUB_TOKEN"
        endpoint = path.partition("?")[0].partition("#")[0]
        if not re.fullmatch(r"/[A-Za-z0-9_./-]+", endpoint) or any(
            os.environ.get(key) and os.environ[key] in endpoint
            for key in ("APP_TOKEN", "GITHUB_TOKEN", "GH_TOKEN")
        ):
            endpoint = "[redacted]"
        verb = method if method in {"GET", "POST", "PATCH", "PUT", "DELETE"} else "unknown"
        super().__init__(f"GitHub API {verb} {endpoint} (HTTP {status or 'unknown'}, role={role})")


@dataclass(frozen=True, order=True)
class Version:
    """A final semantic version used by the portable plugin package."""

    major: int
    minor: int
    patch: int

    @classmethod
    def parse(cls, value: str) -> "Version":
        match = FINAL_VERSION.fullmatch(value)
        if not match:
            raise ReleaseError(f"Expected a final SemVer value, received {value!r}")
        return cls(*(int(part) for part in match.groups()))

    @classmethod
    def from_tag(cls, tag: str) -> "Version | None":
        if not tag.startswith("v"):
            return None
        try:
            return cls.parse(tag[1:])
        except ReleaseError:
            return None

    def __str__(self) -> str:
        return f"{self.major}.{self.minor}.{self.patch}"


@dataclass(frozen=True)
class PreparedRevision:
    """The source, release candidate, protected base, and bridge identities."""

    source_sha: str
    source_tree: str
    candidate_sha: str
    candidate_tree: str
    bridge_sha: str
    bridge_tree: str
    base_sha: str
    base_tree: str
    previous_tag: str | None


class CommandRunner:
    """Run GitHub CLI and Git commands without exposing credentials in arguments."""

    def run(
        self,
        command: list[str],
        *,
        cwd: Path | None = None,
        env: dict[str, str] | None = None,
        input_data: str | bytes | None = None,
        check: bool = True,
        timeout: float | None = None,
        text: bool | None = None,
    ) -> subprocess.CompletedProcess[Any]:
        result = subprocess.run(
            command,
            cwd=cwd,
            env=env,
            input=input_data,
            text=(isinstance(input_data, str) or input_data is None)
            if text is None else text,
            capture_output=True,
            check=False,
            timeout=timeout,
        )
        if check and result.returncode:
            detail = result.stderr.strip() or result.stdout.strip()
            if isinstance(detail, bytes):
                detail = detail.decode("utf-8", errors="replace")
            raise ReleaseError(f"Command failed ({result.returncode}): {command[0]}: {detail}")
        return result


class GitRepository:
    """Read trusted Git history and construct metadata-only commits."""

    def __init__(self, root: Path, runner: CommandRunner | None = None):
        self.root = root
        self.runner = runner or CommandRunner()

    def run(self, *args: str, input_data: str | bytes | None = None,
            env: dict[str, str] | None = None, check: bool = True) -> str:
        command_env = os.environ.copy()
        if env:
            command_env.update(env)
        result = self.runner.run(
            ["git", *args], cwd=self.root, env=command_env,
            input_data=input_data, check=check,
        )
        return result.stdout.strip()

    def resolve(self, reference: str) -> str:
        if not reference or reference.startswith("-") or "\x00" in reference:
            raise ReleaseError("Source reference is empty or malformed")
        result = self.run("rev-parse", "--verify", "--end-of-options",
                          f"{reference}^{{commit}}", check=False)
        if not SHA.fullmatch(result):
            raise ReleaseError(f"Source reference does not resolve to a full commit: {reference!r}")
        return result

    def tree(self, commit: str) -> str:
        return self.run("rev-parse", "--verify", f"{commit}^{{tree}}")

    def first_parent_contains(self, commit: str, head: str) -> bool:
        chain = self.run("rev-list", "--first-parent", head).splitlines()
        return commit in chain

    def is_ancestor(self, ancestor: str, descendant: str) -> bool:
        return self.runner.run(
            ["git", "merge-base", "--is-ancestor", ancestor, descendant],
            cwd=self.root, check=False,
        ).returncode == 0

    def parents(self, commit: str) -> list[str]:
        line = self.run("rev-list", "--parents", "-n", "1", commit)
        return line.split()[1:]

    def show(self, commit: str, path: str) -> bytes:
        result = self.runner.run(
            ["git", "show", f"{commit}:{path}"], cwd=self.root,
            text=False,
        )
        if isinstance(result.stdout, bytes):
            return result.stdout
        return result.stdout.encode("utf-8")

    def blob_id(self, commit: str, path: str) -> str:
        """Return the Git object identity for a file without text conversion."""
        return self.run("rev-parse", f"{commit}:{path}")

    def tags(self) -> list[tuple[str, str]]:
        lines = self.run("for-each-ref", "--format=%(refname:strip=2)", "refs/tags").splitlines()
        return [(tag, self.resolve(f"refs/tags/{tag}")) for tag in lines if tag]

    def write_tree(self, base: str, files: dict[str, bytes]) -> str:
        with tempfile.TemporaryDirectory(prefix="native-skill-release-index-") as directory:
            index = Path(directory) / "index"
            env = {"GIT_INDEX_FILE": str(index)}
            self.run("read-tree", base, env=env)
            for path, content in sorted(files.items()):
                blob = self.runner.run(
                    ["git", "hash-object", "-w", "--stdin"], cwd=self.root,
                    input_data=content,
                ).stdout.strip()
                if isinstance(blob, bytes):
                    blob = blob.decode("ascii")
                self.run("update-index", "--add", "--cacheinfo", f"100644,{blob},{path}", env=env)
            return self.run("write-tree", env=env)

    def commit_tree(self, tree: str, parents: Iterable[str], message: str) -> str:
        command = ["git", "commit-tree", tree]
        for parent in parents:
            command.extend(["-p", parent])
        command.extend(["-m", message])
        env = os.environ.copy()
        env.update({
            "GIT_AUTHOR_NAME": "github-actions[bot]",
            "GIT_AUTHOR_EMAIL": "41898282+github-actions[bot]@users.noreply.github.com",
            "GIT_COMMITTER_NAME": "github-actions[bot]",
            "GIT_COMMITTER_EMAIL": "41898282+github-actions[bot]@users.noreply.github.com",
        })
        return self.runner.run(command, cwd=self.root, env=env).stdout.strip()


def _decode_json(data: bytes, description: str) -> dict[str, Any]:
    try:
        parsed = json.loads(data)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ReleaseError(f"{description} is not valid JSON") from error
    if not isinstance(parsed, dict):
        raise ReleaseError(f"{description} must be a JSON object")
    return parsed


def _active_links(text, repository, old_version, replacement=None):
    """Rewrite the active Skill identity references to the release tag.

    The development identity links canonical documentation to the default
    branch. The release transformation rewrites that active link to the release
    tag. Only the active identity line is rewritten; historical examples and
    unrelated links are preserved.
    """
    prefix = f"https://github.com/{repository}/blob/"
    lines = text.splitlines(keepends=True)
    active = [i for i, line in enumerate(lines)
              if line.startswith("Canonical documentation: ") and prefix in line]
    if len(active) != 1:
        raise ReleaseError("Missing or ambiguous active canonical documentation reference")
    if replacement:
        # Replace whatever revision segment the active link carries with the tag.
        # Fail when the substitution does not match so a released candidate can
        # never ship an unpinned or slashed-revision documentation link.
        replaced, count = re.subn(
            prefix + r"[^/\s)]+/docs/", prefix + "v" + str(replacement) + "/docs/",
            lines[active[0]])
        if count != 1:
            raise ReleaseError("Active canonical documentation link did not rewrite")
        lines[active[0]] = replaced
    return "".join(lines)


def _is_release_app_authored_pr(pr: dict[str, Any], expected_login: str) -> bool:
    """Match a recovery candidate to the configured release App author."""
    if not expected_login:
        raise ReleaseError("Release App identity is unavailable for PR recovery")
    user = pr.get("user")
    if not isinstance(user, dict) or not isinstance(user.get("login"), str):
        raise ReleaseError("GitHub returned a pull request without an author identity")
    return user["login"] == expected_login


def _json_object_member_span(text: str, object_start: int, key: str,
                             label: str) -> tuple[int, int, Any]:
    """Return one direct JSON member's source span without rewriting its object."""
    if object_start >= len(text) or text[object_start] != "{":
        raise ReleaseError(f"{label} is not a JSON object")
    decoder = json.JSONDecoder()
    cursor = object_start + 1
    while cursor < len(text):
        while cursor < len(text) and text[cursor].isspace():
            cursor += 1
        if cursor >= len(text) or text[cursor] == "}":
            break
        try:
            member, cursor = decoder.raw_decode(text, cursor)
        except json.JSONDecodeError as error:
            raise ReleaseError(f"{label} contains an invalid object key") from error
        if not isinstance(member, str):
            raise ReleaseError(f"{label} contains a non-string object key")
        while cursor < len(text) and text[cursor].isspace():
            cursor += 1
        if cursor >= len(text) or text[cursor] != ":":
            raise ReleaseError(f"{label} contains an invalid object member")
        cursor += 1
        while cursor < len(text) and text[cursor].isspace():
            cursor += 1
        value_start = cursor
        try:
            value, cursor = decoder.raw_decode(text, cursor)
        except json.JSONDecodeError as error:
            raise ReleaseError(f"{label} contains an invalid object value") from error
        if member == key:
            return value_start, cursor, value
        while cursor < len(text) and text[cursor].isspace():
            cursor += 1
        if cursor < len(text) and text[cursor] == ",":
            cursor += 1
        elif cursor < len(text) and text[cursor] != "}":
            raise ReleaseError(f"{label} contains an invalid object separator")
    raise ReleaseError(f"{label} is missing the {key!r} field")


def update_package_metadata(
    files: dict[str, bytes], version: Version, repository: str,
) -> dict[str, bytes]:
    """Change only the manifest version and each Skill's pinned release references."""
    manifest_path = f"{PACKAGE}/plugin.json"
    if manifest_path not in files:
        raise ReleaseError(f"Source is missing {manifest_path}")
    manifest = _decode_json_object_without_duplicates(
        files[manifest_path], "Plugin manifest",
    )
    old_version = manifest.get("version")
    if manifest.get("name") != "gpt-repo-mcp" or not isinstance(old_version, str):
        raise ReleaseError("Plugin manifest identity or version is invalid")
    Version.parse(old_version)
    manifest_text = files[manifest_path].decode("utf-8")
    object_start = len(manifest_text) - len(manifest_text.lstrip())
    version_start, version_end, source_version = _json_object_member_span(
        manifest_text, object_start, "version", "Plugin manifest"
    )
    if source_version != old_version:
        raise ReleaseError("Plugin manifest root version does not match its parsed value")
    manifest_text = (
        manifest_text[:version_start]
        + json.dumps(str(version), ensure_ascii=False)
        + manifest_text[version_end:]
    )
    updated_manifest = _decode_json_object_without_duplicates(
        manifest_text.encode("utf-8"), "Plugin manifest"
    )
    if updated_manifest.get("version") != str(version):
        raise ReleaseError("Manifest version field is missing, duplicated, or unchanged")
    result = {manifest_path: manifest_text.encode("utf-8")}

    for skill in SKILLS:
        path = f"{PACKAGE}/skills/{skill}/SKILL.md"
        if path not in files:
            raise ReleaseError(f"Source is missing {path}")
        content = files[path].decode("utf-8")
        if len(files[path]) > 1_000_000:
            raise ReleaseError(f"Skill source is too large to qualify safely: {path}")
        semver_line = re.compile(
            r"(?m)^Release SemVer: " + re.escape(old_version)
            + r"(?: \(unreleased[^)\r\n]*\))?(\r?)$")
        content, count = semver_line.subn(
            lambda match: f"Release SemVer: {version}{match.group(1)}", content,
        )
        if count != 1:
            raise ReleaseError(f"Expected one active SemVer declaration in {path}")
        content = _active_links(content, repository, old_version, version)
        result[path] = content.encode("utf-8")

    # The server and Skill share releases. Only the intended version fields may
    # change in the root package metadata; dependencies, scripts, and unrelated
    # lockfile entries must remain byte-identical.
    package_path = "package.json"
    if package_path in files:
        package = _decode_json_object_without_duplicates(
            files[package_path], "Root package manifest",
        )
        if package.get("version") != old_version:
            raise ReleaseError("Root package version does not match the development version")
        package_text = files[package_path].decode("utf-8")
        decoder = json.JSONDecoder()
        depth = 0
        index = 0
        replaced = False
        while index < len(package_text):
            character = package_text[index]
            if character == '"':
                key, end = decoder.raw_decode(package_text, index)
                if depth == 1 and key == "version":
                    colon = end
                    while colon < len(package_text) and package_text[colon].isspace():
                        colon += 1
                    if colon < len(package_text) and package_text[colon] == ":":
                        value_start = colon + 1
                        while value_start < len(package_text) and package_text[value_start].isspace():
                            value_start += 1
                        value, value_end = decoder.raw_decode(package_text, value_start)
                        if value != old_version:
                            raise ReleaseError("Root package version field has an unexpected value")
                        package_text = (
                            package_text[:value_start]
                            + json.dumps(str(version), ensure_ascii=False)
                            + package_text[value_end:]
                        )
                        replaced = True
                        break
                index = end
                continue
            if character == "{":
                depth += 1
            elif character == "}":
                depth -= 1
            index += 1
        if not replaced:
            raise ReleaseError("Root package version field is missing or duplicated")
        result[package_path] = package_text.encode("utf-8")

    lock_path = "package-lock.json"
    if lock_path in files:
        lock = _decode_json_object_without_duplicates(files[lock_path], "Root lockfile")
        packages = lock.get("packages")
        if not isinstance(packages, dict):
            raise ReleaseError("Root lockfile packages field must be an object")
        root_entry = packages.get("")
        if not isinstance(root_entry, dict):
            raise ReleaseError("Root lockfile root package entry must be an object")
        if any(not isinstance(name, str) or not isinstance(entry, dict)
               for name, entry in packages.items()):
            raise ReleaseError("Root lockfile package entries must be objects")
        top = lock.get("version")
        root_version = root_entry.get("version")
        if top != old_version or root_version != old_version:
            raise ReleaseError("Lockfile version fields do not match the development version")
        dependency_before = {
            name: entry.get("version") for name, entry in packages.items() if name
        }
        lock_text = files[lock_path].decode("utf-8")
        object_start = len(lock_text) - len(lock_text.lstrip())
        top_span = _json_object_member_span(
            lock_text, object_start, "version", "Root lockfile",
        )
        packages_span = _json_object_member_span(
            lock_text, object_start, "packages", "Root lockfile",
        )
        root_span = _json_object_member_span(
            lock_text, packages_span[0], "", "Root lockfile packages",
        )
        root_version_span = _json_object_member_span(
            lock_text, root_span[0], "version", "Root lockfile root package",
        )
        if top_span[2] != old_version or root_version_span[2] != old_version:
            raise ReleaseError("Lockfile version fields do not match the development version")
        replacement = json.dumps(str(version), ensure_ascii=False)
        for start, end in sorted((top_span[:2], root_version_span[:2]), reverse=True):
            lock_text = lock_text[:start] + replacement + lock_text[end:]
        rewritten = _decode_json_object_without_duplicates(
            lock_text.encode("utf-8"), "Rewritten lockfile",
        )
        rewritten_packages = rewritten.get("packages")
        rewritten_root = rewritten_packages.get("") if isinstance(rewritten_packages, dict) else None
        if (rewritten.get("version") != str(version)
                or not isinstance(rewritten_root, dict)
                or rewritten_root.get("version") != str(version)):
            raise ReleaseError("Lockfile rewrite did not update both exact root version fields")
        dependency_after = {
            name: entry.get("version") for name, entry in rewritten_packages.items() if name
        }
        if dependency_before != dependency_after:
            raise ReleaseError("Lockfile dependency versions changed during rewrite")
        result[lock_path] = lock_text.encode("utf-8")

    # The changelog gains one deterministic version heading. The heading text is
    # fixed so recovery rebuilds the same bytes instead of regenerating notes.
    changelog_path = "CHANGELOG.md"
    if changelog_path in files:
        changelog = files[changelog_path].decode("utf-8")
        heading = f"## [{version}]"
        heading_pattern = re.compile(
            rf"{re.escape(heading)}(?: - \d{{4}}-\d{{2}}-\d{{2}})?"
        )
        if any(heading_pattern.fullmatch(line.removesuffix("\r"))
               for line in changelog.split("\n")):
            raise ReleaseError("Changelog already contains the release heading")
        title = "# Changelog"
        if not changelog.startswith(title):
            raise ReleaseError("Changelog is missing its title")
        newline = "\r\n" if "\r\n" in changelog else "\n"
        insert_at = changelog.index(title) + len(title)
        changelog = (
            changelog[:insert_at] + newline + newline + heading + newline
            + changelog[insert_at:]
        )
        result[changelog_path] = changelog.encode("utf-8")

    return result


def _skill_frontmatter(text: str, skill: str) -> dict[str, Any]:
    """Parse Skill frontmatter and require the description used for discovery."""
    import yaml

    match = re.match(r"\A---\r?\n(.*?)\r?\n---(?=\r?\n|\Z)", text, re.DOTALL)
    if match is None:
        raise ReleaseError(f"Skill frontmatter is invalid: {skill}")
    try:
        frontmatter = yaml.safe_load(match[1])
    except yaml.YAMLError as error:
        raise ReleaseError(f"Skill frontmatter is invalid: {skill}") from error
    if not isinstance(frontmatter, dict):
        raise ReleaseError(f"Skill frontmatter is invalid: {skill}")
    description = frontmatter.get("description")
    if not isinstance(description, str) or not description.strip():
        raise ReleaseError(f"Skill description must be nonblank: {skill}")
    return frontmatter


def validate_package_metadata(files: dict[str, bytes], version: Version,
                              repository: str) -> None:
    """Check all current package identities against the requested immutable tag."""
    manifest = _decode_json_object_without_duplicates(
        files[f"{PACKAGE}/plugin.json"], "Plugin manifest",
    )
    if manifest.get("name") != "gpt-repo-mcp" or manifest.get("version") != str(version):
        raise ReleaseError("Package manifest does not match the requested release")
    for skill in SKILLS:
        path = f"{PACKAGE}/skills/{skill}/SKILL.md"
        text = files[path].decode("utf-8")
        _skill_frontmatter(text, skill)
        if re.findall(r"(?m)^Release SemVer: ([^\r\n]*)\r?$", text) != [str(version)]:
            raise ReleaseError(f"Skill version does not match the manifest: {skill}")
        expected_link = f"https://github.com/{repository}/blob/v{version}/docs/"
        active = [line for line in text.splitlines()
                  if line.startswith("Canonical documentation: ")]
        if len(active) != 1 or expected_link not in active[0]:
            raise ReleaseError(
                f"Skill canonical documentation link is not pinned to v{version}: {skill}")


def select_previous_tag(git: GitRepository, source_sha: str) -> str | None:
    """Choose the highest applicable final release tag on the selected source history."""
    applicable: list[tuple[Version, str]] = []
    for tag, commit in git.tags():
        version = Version.from_tag(tag)
        if version is None or not git.is_ancestor(commit, source_sha):
            continue
        try:
            manifest = _decode_json_object_without_duplicates(
                git.show(commit, f"{PACKAGE}/plugin.json"), "Tagged plugin manifest",
            )
        except ReleaseError:
            continue
        if manifest.get("name") == "gpt-repo-mcp" and manifest.get("version") == str(version):
            applicable.append((version, tag))
    return max(applicable)[1] if applicable else None


def prepare_revisions(git: GitRepository, source_ref: str, base_sha: str,
                      version_text: str, repository: str) -> PreparedRevision:
    """Build the release commit and the mechanical bridge without changing source files."""
    version = Version.parse(version_text)
    source_sha = git.resolve(source_ref)
    base_sha = git.resolve(base_sha)
    if not git.first_parent_contains(source_sha, base_sha):
        raise ReleaseError("Selected source is not on main's first-parent history")
    source_tree = git.tree(source_sha)
    base_tree = git.tree(base_sha)
    all_metadata_paths = sorted(set(METADATA_PATHS) | set(SERVER_METADATA_PATHS))
    source_files = {path: git.show(source_sha, path) for path in all_metadata_paths}
    base_files = {path: git.show(base_sha, path) for path in all_metadata_paths}
    candidate_files = update_package_metadata(source_files, version, repository)
    bridge_files = update_package_metadata(base_files, version, repository)
    validate_package_metadata(candidate_files, version, repository)
    validate_package_metadata(bridge_files, version, repository)

    candidate_tree = git.write_tree(source_sha, candidate_files)
    candidate_sha = git.commit_tree(
        candidate_tree, [source_sha], f"chore(release): prepare v{version}",
    )
    bridge_tree = git.write_tree(base_sha, bridge_files)
    bridge_sha = git.commit_tree(
        bridge_tree, [candidate_sha, base_sha],
        f"chore(release): bridge v{version} from {source_sha[:12]}",
    )
    prepared = PreparedRevision(
        source_sha, source_tree, candidate_sha, candidate_tree,
        bridge_sha, bridge_tree, base_sha, base_tree,
        select_previous_tag(git, source_sha),
    )
    validate_prepared_lineage(git, prepared, version, repository)
    return prepared


def rebuild_bridge(git: GitRepository, prepared: PreparedRevision, base_sha: str,
                   version: Version, repository: str) -> PreparedRevision:
    """Refresh the bridge parent and tree after protected main advances."""
    base_sha = git.resolve(base_sha)
    base_tree = git.tree(base_sha)
    all_metadata_paths = sorted(set(METADATA_PATHS) | set(SERVER_METADATA_PATHS))
    files = update_package_metadata(
        {path: git.show(base_sha, path) for path in all_metadata_paths},
        version, repository,
    )
    tree = git.write_tree(base_sha, files)
    bridge = git.commit_tree(
        tree, [prepared.candidate_sha, base_sha],
        f"chore(release): bridge v{version} from {prepared.source_sha[:12]}",
    )
    refreshed = PreparedRevision(
        prepared.source_sha, prepared.source_tree,
        prepared.candidate_sha, prepared.candidate_tree,
        bridge, tree, base_sha, base_tree,
        select_previous_tag(git, prepared.source_sha),
    )
    validate_prepared_lineage(git, refreshed, version, repository)
    return refreshed


def validate_prepared_lineage(git: GitRepository, prepared: PreparedRevision,
                              version: Version, repository: str) -> None:
    """Reject any candidate or bridge whose parent, tree, or file diff is unexpected."""
    if (git.tree(prepared.source_sha) != prepared.source_tree
            or git.tree(prepared.base_sha) != prepared.base_tree):
        raise ReleaseError("Recorded source or protected-base tree does not match its commit")
    if git.parents(prepared.candidate_sha) != [prepared.source_sha]:
        raise ReleaseError("Release candidate must have the exact selected source as its parent")
    if git.parents(prepared.bridge_sha) != [prepared.candidate_sha, prepared.base_sha]:
        raise ReleaseError("Bridge parents do not preserve candidate and protected-base lineage")
    if not git.first_parent_contains(prepared.source_sha, prepared.base_sha):
        raise ReleaseError("Selected source is not on the bridge base's first-parent history")
    if git.tree(prepared.candidate_sha) != prepared.candidate_tree:
        raise ReleaseError("Release candidate tree changed after preparation")
    if git.tree(prepared.bridge_sha) != prepared.bridge_tree:
        raise ReleaseError("Bridge tree changed after preparation")
    candidate_paths = git.run(
        "diff", "--name-only", prepared.source_sha, prepared.candidate_sha,
    ).splitlines()
    bridge_paths = git.run(
        "diff", "--name-only", prepared.base_sha, prepared.bridge_sha,
    ).splitlines()
    allowed_paths = sorted(set(METADATA_PATHS) | set(SERVER_METADATA_PATHS))
    if candidate_paths != allowed_paths or bridge_paths != allowed_paths:
        raise ReleaseError("Candidate or bridge changes paths outside the release metadata contract")
    expected_candidate = update_package_metadata(
        {path: git.show(prepared.source_sha, path) for path in allowed_paths},
        version, repository,
    )
    expected_bridge = update_package_metadata(
        {path: git.show(prepared.base_sha, path) for path in allowed_paths},
        version, repository,
    )
    actual_candidate = {path: git.show(prepared.candidate_sha, path) for path in allowed_paths}
    actual_bridge = {path: git.show(prepared.bridge_sha, path) for path in allowed_paths}
    if (git.write_tree(prepared.source_sha, expected_candidate) != prepared.candidate_tree
            or git.write_tree(prepared.base_sha, expected_bridge) != prepared.bridge_tree
            or actual_candidate != expected_candidate or actual_bridge != expected_bridge):
        raise ReleaseError("Prepared changes differ from deterministic metadata-only transformation")
    validate_package_metadata(actual_candidate, version, repository)
    validate_package_metadata(actual_bridge, version, repository)


def ruleset_targets_branch(ruleset: dict[str, Any], branch: str, default_branch: str) -> bool:
    """Return whether a GitHub ruleset's ref conditions include the target branch."""
    ref_name = ruleset.get("conditions", {}).get("ref_name", {})
    includes = ref_name.get("include", ["~ALL"])
    excludes = ref_name.get("exclude", [])

    def matches(pattern: str) -> bool:
        if pattern == "~ALL":
            return True
        if pattern == "~DEFAULT_BRANCH":
            return branch == default_branch
        candidate = f"refs/heads/{branch}" if pattern.startswith("refs/") else branch
        return fnmatch.fnmatchcase(candidate, pattern)

    return any(matches(pattern) for pattern in includes) and not any(matches(p) for p in excludes)


def validate_protection(rulesets: list[dict[str, Any]], branch: str,
                        default_branch: str, *, merged_at: str | None = None,
                        require_no_bypass_actors: bool = False,
                        require_native_approval: bool = True) -> list[str]:
    """Require the selected PR approval policy and strict checks under active rulesets."""
    active = [rule for rule in rulesets
              if rule.get("enforcement") == "active"
              and ruleset_targets_branch(rule, branch, default_branch)]
    if not active:
        raise ReleaseError(f"No active ruleset protects {branch}")
    if require_no_bypass_actors and any(
            not isinstance(rule.get("bypass_actors"), list) or rule["bypass_actors"]
            for rule in active):
        raise ReleaseError(f"A protecting ruleset grants bypass authority on {branch}")
    merge_time = None
    if merged_at is not None:
        try:
            merge_time = datetime.fromisoformat(merged_at.replace("Z", "+00:00"))
            if merge_time.tzinfo is None:
                raise ValueError("missing timezone")
            merge_time = merge_time.astimezone(timezone.utc)
        except (AttributeError, TypeError, ValueError) as error:
            raise ReleaseError("Source merge has an invalid protection timestamp") from error
    required: set[str] = set()
    check_rules: list[dict[str, Any]] = []
    merge_allowed = False
    merge_method_intersection: set[str] | None = None
    reviewed_latest_push = False
    zero_approval_rules: list[bool] = []
    for ruleset in active:
        if merge_time is not None:
            try:
                created = datetime.fromisoformat(ruleset["created_at"].replace("Z", "+00:00"))
                updated = datetime.fromisoformat(ruleset["updated_at"].replace("Z", "+00:00"))
                if created.tzinfo is None or updated.tzinfo is None:
                    raise ValueError("missing timezone")
            except (KeyError, AttributeError, TypeError, ValueError) as error:
                raise ReleaseError("Main protection history is incomplete for the source merge") from error
            if (created.astimezone(timezone.utc) > merge_time
                    or updated.astimezone(timezone.utc) > merge_time):
                raise ReleaseError("Source merge predates the effective main protection")
        for rule in ruleset.get("rules", []):
            parameters = rule.get("parameters") or {}
            if rule.get("type") == "required_status_checks":
                check_rules.append(parameters)
                configured_checks = parameters.get("required_status_checks", [])
                if not require_native_approval and (
                        not isinstance(configured_checks, list)
                        or any(
                            not isinstance(item, dict)
                            or not isinstance(item.get("context"), str)
                            or not item["context"]
                            or type(item.get("integration_id")) is not int
                            or item["integration_id"] != GITHUB_ACTIONS_INTEGRATION_ID
                            for item in configured_checks
                        )):
                    raise ReleaseError(
                        f"{branch} has a required check without the exact GitHub Actions integration ID"
                    )
                required.update(
                    item.get("context", "")
                    for item in configured_checks
                    if item.get("context")
                )
            if rule.get("type") == "pull_request":
                if require_native_approval:
                    merge_allowed = "merge" in parameters.get("allowed_merge_methods", [])
                    reviewed_latest_push = (
                        type(parameters.get("required_approving_review_count")) is int
                        and parameters["required_approving_review_count"] >= 1
                        and parameters.get("dismiss_stale_reviews_on_push") is True
                        and parameters.get("require_last_push_approval") is True
                    ) or reviewed_latest_push
                else:
                    allowed_methods = parameters.get("allowed_merge_methods", [])
                    rule_methods = (
                        set(allowed_methods)
                        if isinstance(allowed_methods, list)
                        and all(isinstance(method, str) for method in allowed_methods)
                        else set()
                    )
                    merge_method_intersection = (
                        rule_methods if merge_method_intersection is None
                        else merge_method_intersection & rule_methods
                    )
                    reviewers = parameters.get("required_reviewers")
                    zero_approval_rules.append(
                        type(parameters.get("required_approving_review_count")) is int
                        and parameters["required_approving_review_count"] == 0
                        and parameters.get("dismiss_stale_reviews_on_push") is False
                        and parameters.get("require_last_push_approval") is False
                        and parameters.get("require_code_owner_review") is False
                        and isinstance(reviewers, list) and not reviewers
                    )
    if not require_native_approval:
        merge_allowed = (
            merge_method_intersection is not None
            and "merge" in merge_method_intersection
        )
    if (not check_rules
            or any(item.get("strict_required_status_checks_policy") is not True
                   for item in check_rules)
            or not required):
        raise ReleaseError(f"{branch} does not require strict up-to-date status checks")
    if not require_native_approval and required != PROTECTED_MAIN_REQUIRED_CHECKS:
        raise ReleaseError(f"{branch} does not require the exact approved main CI contexts")
    if not merge_allowed:
        raise ReleaseError(f"{branch} does not allow protected merge commits")
    if require_native_approval and not reviewed_latest_push:
        raise ReleaseError(f"{branch} does not require an independent approval of the latest push")
    if not require_native_approval and (not zero_approval_rules or not all(zero_approval_rules)):
        raise ReleaseError(f"{branch} does not enforce the exact zero-approval PR policy")
    return sorted(required)


RULE_SUITE_REF = "refs/heads/main"
GITHUB_ACTIONS_INTEGRATION_ID = 15368
PROTECTED_MAIN_REQUIRED_CHECKS = frozenset({
    "Node 26.x",
    "Node 26.x / Release candidate validation",
    "Node 26.x / Skill release controller",
    "Windows local IPC and cancellation / Node 26.x",
    "macOS configuration IPC / Node 26.x",
})


def _suite_timestamp(value: Any) -> datetime:
    if not isinstance(value, str):
        raise ReleaseError("Rule-suite timestamp is missing or malformed")
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as error:
        raise ReleaseError("Rule-suite timestamp is missing or malformed") from error
    if parsed.tzinfo is None:
        raise ReleaseError("Rule-suite timestamp has no timezone")
    return parsed.astimezone(timezone.utc)


def _normalize_rule_suite_metadata(metadata: Any, rule_type: str,
                                   enforcement: str, *,
                                   include_reviews: bool = True) -> dict[str, Any] | None:
    if enforcement != "active" or rule_type not in ("pull_request", "required_status_checks"):
        return None
    if not isinstance(metadata, dict):
        raise ReleaseError("Active source rule evaluation is missing its metadata")
    if rule_type == "pull_request":
        item = metadata.get("pull_request")
        user = item.get("user") if isinstance(item, dict) else None
        reviews = item.get("reviews") if include_reviews and isinstance(item, dict) else None
        if (not isinstance(item, dict) or type(item.get("id")) is not int or item["id"] < 1
                or type(item.get("number")) is not int or item["number"] < 1
                or not isinstance(user, dict) or type(user.get("id")) is not int or user["id"] < 1
                or (include_reviews and not isinstance(reviews, list))):
            raise ReleaseError("Active pull-request evaluation has incomplete metadata")
        if include_reviews and len(reviews) >= 50:
            raise ReleaseError("Pull-request rule metadata reached GitHub's 50-entry limit")
        pull_request = {
            "id": item["id"], "number": item["number"], "user": {"id": user["id"]},
        }
        if include_reviews:
            normalized_reviews = []
            for review in reviews:
                reviewer = review.get("user") if isinstance(review, dict) else None
                if (not isinstance(review, dict) or type(review.get("id")) is not int
                        or review["id"] < 1 or not isinstance(reviewer, dict)
                        or type(reviewer.get("id")) is not int or reviewer["id"] < 1
                        or not isinstance(review.get("state"), str) or not review["state"]):
                    raise ReleaseError("Pull-request evaluation contains malformed review metadata")
                normalized_reviews.append({
                    "id": review["id"], "user": {"id": reviewer["id"]},
                    "state": review["state"],
                })
            pull_request["reviews"] = normalized_reviews
        return {"pull_request": pull_request}

    checks = metadata.get("checks")
    if not isinstance(checks, list):
        raise ReleaseError("Active required-check evaluation is missing its check metadata")
    if len(checks) >= 50:
        raise ReleaseError("Required-check metadata reached GitHub's 50-entry limit")
    normalized_checks = []
    for check in checks:
        app = check.get("app") if isinstance(check, dict) else None
        if (not isinstance(check, dict) or type(check.get("id")) is not int or check["id"] < 1
                or not isinstance(check.get("context"), str) or not check["context"]
                or not isinstance(check.get("state"), str) or not check["state"]
                or not isinstance(check.get("type"), str) or not check["type"]):
            raise ReleaseError("Required-check evaluation contains malformed check metadata")
        normalized_app = None
        if app is not None:
            if not isinstance(app, dict):
                raise ReleaseError("Required-check evaluation contains malformed App metadata")
            app_id = app.get("id")
            slug = app.get("slug")
            if app_id is not None and (type(app_id) is not int or app_id < 1):
                raise ReleaseError("Required-check evaluation contains an invalid App ID")
            if slug is not None and not isinstance(slug, str):
                raise ReleaseError("Required-check evaluation contains an invalid App slug")
            normalized_app = {"id": app_id, "slug": slug}
        normalized_checks.append({
            "id": check["id"], "context": check["context"], "state": check["state"],
            "type": check["type"], "app": normalized_app,
        })
    return {"checks": normalized_checks}


def _normalize_rule_suite_summary(response: Any, repository: str,
                                  repository_id: int) -> dict[str, Any]:
    if not isinstance(response, dict):
        raise ReleaseError("GitHub did not return a rule-suite summary")
    repository_name = repository.rsplit("/", 1)[-1]
    response_repository_name = response.get("repository_name")
    if (type(response.get("id")) is not int or response["id"] < 1
            or type(response.get("repository_id")) is not int
            or response["repository_id"] != repository_id
            or not isinstance(response_repository_name, str)
            or response_repository_name.casefold() != repository_name.casefold()
            or not isinstance(response.get("ref"), str)
            or not isinstance(response.get("before_sha"), str)
            or not SHA.fullmatch(response["before_sha"])
            or not isinstance(response.get("after_sha"), str)
            or not SHA.fullmatch(response["after_sha"])
            or response.get("result") not in ("pass", "fail", "bypass")):
        raise ReleaseError("GitHub returned an incomplete or misbound rule-suite summary")
    pushed_at = response.get("pushed_at")
    _suite_timestamp(pushed_at)
    evaluation_result = response.get("evaluation_result")
    if evaluation_result not in (None, "pass", "fail"):
        raise ReleaseError("GitHub returned an invalid aggregate rule-evaluation result")
    actor_id = response.get("actor_id")
    actor_name = response.get("actor_name")
    if actor_id is not None and (type(actor_id) is not int or actor_id < 1):
        raise ReleaseError("GitHub returned an invalid rule-suite actor ID")
    if actor_name is not None and not isinstance(actor_name, str):
        raise ReleaseError("GitHub returned an invalid rule-suite actor name")
    return {
        "id": response["id"], "repository_id": repository_id,
        "repository_name": response_repository_name, "actor_id": actor_id,
        "actor_name": actor_name, "ref": response["ref"],
        "before_sha": response["before_sha"], "after_sha": response["after_sha"],
        "pushed_at": pushed_at, "result": response["result"],
        "evaluation_result": evaluation_result,
    }


def _normalize_rule_suite_response(response: Any, repository: str,
                                   repository_id: int, *,
                                   include_reviews: bool = True) -> dict[str, Any]:
    if not isinstance(response, dict):
        raise ReleaseError("GitHub did not return a rule-suite object")
    repository_name = repository.rsplit("/", 1)[-1]
    response_repository_name = response.get("repository_name")
    if (type(response.get("id")) is not int or response["id"] < 1
            or type(response.get("repository_id")) is not int
            or response["repository_id"] != repository_id
            or not isinstance(response_repository_name, str)
            or response_repository_name.casefold() != repository_name.casefold()
            or not isinstance(response.get("ref"), str)
            or not isinstance(response.get("before_sha"), str)
            or not SHA.fullmatch(response["before_sha"])
            or not isinstance(response.get("after_sha"), str)
            or not SHA.fullmatch(response["after_sha"])
            or response.get("result") not in ("pass", "fail", "bypass")):
        raise ReleaseError("GitHub returned an incomplete or misbound rule-suite identity")
    _suite_timestamp(response.get("pushed_at"))
    evaluation_result = response.get("evaluation_result")
    if evaluation_result not in (None, "pass", "fail"):
        raise ReleaseError("GitHub returned an invalid aggregate rule-evaluation result")
    evaluations = response.get("rule_evaluations")
    if not isinstance(evaluations, list) or not evaluations or len(evaluations) >= 50:
        raise ReleaseError("GitHub returned missing or potentially truncated rule evaluations")
    normalized_evaluations = []
    for item in evaluations:
        source = item.get("rule_source") if isinstance(item, dict) else None
        source_type = source.get("type") if isinstance(source, dict) else None
        source_id = source.get("id") if isinstance(source, dict) else None
        enforcement = item.get("enforcement") if isinstance(item, dict) else None
        result = item.get("result") if isinstance(item, dict) else None
        rule_type = item.get("rule_type") if isinstance(item, dict) else None
        if (not isinstance(source_type, str) or not source_type
                or (source_id is not None and (type(source_id) is not int or source_id < 1))
                or enforcement not in ("active", "evaluate", "deleted ruleset")
                or result not in ("pass", "fail")
                or not isinstance(rule_type, str) or not rule_type):
            raise ReleaseError("GitHub returned a malformed individual rule evaluation")
        normalized_evaluations.append({
            "rule_source": {"type": source_type, "id": source_id},
            "enforcement": enforcement, "result": result, "rule_type": rule_type,
            "metadata": _normalize_rule_suite_metadata(
                item.get("metadata"), rule_type, enforcement,
                include_reviews=include_reviews,
            ),
        })
    actor_id = response.get("actor_id")
    actor_name = response.get("actor_name")
    if actor_id is not None and (type(actor_id) is not int or actor_id < 1):
        raise ReleaseError("GitHub returned an invalid rule-suite actor ID")
    if actor_name is not None and not isinstance(actor_name, str):
        raise ReleaseError("GitHub returned an invalid rule-suite actor name")
    return {
        "id": response["id"], "repository": repository, "repository_id": repository_id,
        "actor_id": actor_id, "actor_name": actor_name, "ref": response["ref"],
        "before_sha": response["before_sha"], "after_sha": response["after_sha"],
        "pushed_at": response["pushed_at"], "result": response["result"],
        "evaluation_result": evaluation_result, "rule_evaluations": normalized_evaluations,
    }


def _validate_rule_suite_receipt(receipt: Any, *, repository: str, repository_id: int,
                                 before_sha: str, after_sha: str, pr_number: int,
                                 author_id: int, review: dict[str, Any] | None,
                                 rulesets: list[dict[str, Any]], required: list[str],
                                 expected_integration_id: int | None = None) -> None:
    expected_fields = {
        "id", "repository", "repository_id", "actor_id", "actor_name", "ref",
        "before_sha", "after_sha", "pushed_at", "result", "evaluation_result",
        "rule_evaluations",
    }
    if (not isinstance(receipt, dict) or set(receipt) != expected_fields
            or type(receipt["id"]) is not int or receipt["id"] < 1
            or receipt["repository"] != repository
            or type(receipt["repository_id"]) is not int or receipt["repository_id"] != repository_id
            or receipt["ref"] != RULE_SUITE_REF
            or receipt["before_sha"] != before_sha or receipt["after_sha"] != after_sha
            or receipt["result"] != "pass"
            or receipt["evaluation_result"] not in (None, "pass", "fail")
            or (receipt["actor_id"] is not None
                and (type(receipt["actor_id"]) is not int or receipt["actor_id"] < 1))
            or (receipt["actor_name"] is not None and not isinstance(receipt["actor_name"], str))
            or not isinstance(required, list) or not required or len(set(required)) != len(required)):
        raise ReleaseError("Rule-suite receipt is incomplete or bound to another source transition")
    _suite_timestamp(receipt["pushed_at"])
    if (expected_integration_id is not None
            and set(required) != PROTECTED_MAIN_REQUIRED_CHECKS):
        raise ReleaseError("Rule-suite receipt does not bind the exact approved main CI contexts")
    evaluations = receipt["rule_evaluations"]
    if not isinstance(evaluations, list) or not evaluations:
        raise ReleaseError("Rule-suite receipt has no individual rule evaluations")

    applicable = [ruleset for ruleset in rulesets
                  if ruleset.get("enforcement") == "active"
                  and ruleset_targets_branch(ruleset, "main", "main")]
    expected: dict[tuple[int, str], dict[str, Any]] = {}
    expected_contexts: set[str] = set()
    for ruleset in applicable:
        ruleset_id = ruleset.get("id")
        rules = ruleset.get("rules")
        if type(ruleset_id) is not int or ruleset_id < 1 or not isinstance(rules, list):
            raise ReleaseError("Active ruleset has incomplete rule identities")
        for rule in rules:
            rule_type = rule.get("type") if isinstance(rule, dict) else None
            if rule_type not in ("pull_request", "required_status_checks"):
                continue
            key = (ruleset_id, rule_type)
            if key in expected:
                raise ReleaseError("Active ruleset has ambiguous source rule definitions")
            expected[key] = rule
            if rule_type == "required_status_checks":
                parameters = rule.get("parameters")
                checks = parameters.get("required_status_checks") if isinstance(parameters, dict) else None
                if not isinstance(checks, list) or not checks:
                    raise ReleaseError("Active required-check rule has no exact check contexts")
                for check in checks:
                    context = check.get("context") if isinstance(check, dict) else None
                    if not isinstance(context, str) or not context:
                        raise ReleaseError("Active required-check rule has a malformed context")
                    expected_contexts.add(context)
    if (not any(rule_type == "pull_request" for _, rule_type in expected)
            or not any(rule_type == "required_status_checks" for _, rule_type in expected)
            or expected_contexts != set(required)):
        raise ReleaseError("Active rulesets do not define the exact expected PR and check rules")

    observed: dict[tuple[int, str], dict[str, Any]] = {}
    seen: set[tuple[str, int | None, str, str]] = set()
    active_pr_evaluations = []
    active_check_evaluations = []
    for item in evaluations:
        if (not isinstance(item, dict)
                or set(item) != {"rule_source", "enforcement", "result", "rule_type", "metadata"}):
            raise ReleaseError("Rule-suite receipt contains a malformed evaluation")
        source = item["rule_source"]
        if (not isinstance(source, dict) or set(source) != {"type", "id"}
                or not isinstance(source.get("type"), str)
                or (source["id"] is not None
                    and (type(source["id"]) is not int or source["id"] < 1))
                or item["enforcement"] not in ("active", "evaluate", "deleted ruleset")
                or item["result"] not in ("pass", "fail")
                or not isinstance(item["rule_type"], str) or not item["rule_type"]):
            raise ReleaseError("Rule-suite receipt contains invalid evaluation fields")
        key = (source["type"], source["id"], item["rule_type"], item["enforcement"])
        if key in seen:
            raise ReleaseError("Rule-suite receipt contains duplicate evaluations")
        seen.add(key)
        if item["enforcement"] == "active" and item["result"] != "pass":
            raise ReleaseError("An active source rule failed on the merge event")
        relevant = item["rule_type"] in ("pull_request", "required_status_checks")
        if item["enforcement"] == "deleted ruleset" and relevant:
            raise ReleaseError("A required source rule was deleted or unavailable in the suite")
        if item["enforcement"] != "active" or not relevant:
            if item["metadata"] is not None:
                raise ReleaseError("Non-active rule evaluation cannot supply source evidence")
            continue
        if source["type"] != "ruleset" or type(source["id"]) is not int:
            raise ReleaseError("Active source rule evaluation has the wrong policy source")
        expected_key = (source["id"], item["rule_type"])
        if expected_key not in expected:
            raise ReleaseError("Active source rule evaluation does not match current policy")
        if expected_key in observed:
            raise ReleaseError("Rule-suite contains ambiguous active source evaluations")
        observed[expected_key] = item
        if item["rule_type"] == "pull_request":
            active_pr_evaluations.append(item)
        else:
            active_check_evaluations.append(item)
    if set(observed) != set(expected):
        raise ReleaseError("Rule-suite is missing an expected active PR or required-check evaluation")

    matching_pr_evaluations = 0
    for item in active_pr_evaluations:
        metadata = item["metadata"]
        pull = metadata.get("pull_request") if isinstance(metadata, dict) else None
        user = pull.get("user") if isinstance(pull, dict) else None
        reviews = pull.get("reviews") if isinstance(pull, dict) else None
        expected_pull_fields = {"id", "number", "user"}
        if review is not None:
            expected_pull_fields.add("reviews")
        if (not isinstance(metadata, dict) or set(metadata) != {"pull_request"}
                or not isinstance(pull, dict)
                or set(pull) != expected_pull_fields
                or type(pull.get("id")) is not int or pull["id"] < 1
                or pull.get("number") != pr_number
                or not isinstance(user, dict) or set(user) != {"id"}
                or user.get("id") != author_id
                or (review is not None and not isinstance(reviews, list))):
            raise ReleaseError("Active PR rule evaluation does not identify the exact source PR")
        if review is not None:
            matches = [row for row in reviews
                       if isinstance(row, dict) and set(row) == {"id", "user", "state"}
                       and row.get("id") == review.get("id")
                       and isinstance(row.get("user"), dict)
                       and set(row["user"]) == {"id"}
                       and row["user"].get("id") == review.get("user_id")
                       and isinstance(row.get("state"), str)
                       and row["state"].upper() == review.get("state")]
            if len(matches) != 1:
                raise ReleaseError("Rule-suite PR evaluation lacks the exact accepted review")
        matching_pr_evaluations += 1
    if not matching_pr_evaluations:
        raise ReleaseError("Rule-suite has no active passing PR evaluation")

    for key, rule in expected.items():
        if key[1] != "required_status_checks":
            continue
        parameters = rule["parameters"]
        configured = parameters["required_status_checks"]
        if expected_integration_id is not None and any(
                not isinstance(item, dict)
                or type(item.get("integration_id")) is not int
                or item["integration_id"] != expected_integration_id
                for item in configured):
            raise ReleaseError(
                "Required-check rule is not bound to the exact expected integration ID"
            )
        check_evaluation = observed[key]
        metadata = check_evaluation["metadata"]
        checks = metadata.get("checks") if isinstance(metadata, dict) else None
        if not isinstance(metadata, dict) or set(metadata) != {"checks"} or not isinstance(checks, list):
            raise ReleaseError("Required-check rule evaluation has no complete check metadata")
        expected_checks = {item["context"]: item.get("integration_id") for item in configured}
        if len(expected_checks) != len(configured):
            raise ReleaseError("Required-check rule has duplicate contexts")
        actual_checks = {}
        for check in checks:
            if (not isinstance(check, dict)
                    or set(check) != {"id", "context", "state", "type", "app"}
                    or type(check.get("id")) is not int or check["id"] < 1
                    or not isinstance(check.get("context"), str)
                    or check["context"] in actual_checks
                    or check.get("state") != "success"
                    or not isinstance(check.get("type"), str) or not check["type"]):
                raise ReleaseError("Required-check rule evaluation has failed or ambiguous metadata")
            app = check.get("app")
            if (not isinstance(app, dict) or set(app) != {"id", "slug"}
                    or type(app.get("id")) is not int or app["id"] < 1
                    or app.get("slug") != "github-actions"):
                raise ReleaseError("Required-check result has no authentic GitHub Actions identity")
            expected_app = expected_checks.get(check["context"])
            if (check["context"] not in expected_checks
                    or (expected_integration_id is not None
                        and app["id"] != expected_integration_id)
                    or (expected_app is not None and app["id"] != expected_app)):
                raise ReleaseError("Rule-suite required-check metadata differs from exact source checks")
            actual_checks[check["context"]] = check
        if set(actual_checks) != set(expected_checks):
            raise ReleaseError("Rule-suite required-check metadata is missing a protected context")


def _capture_rule_suite(github, rulesets: list[dict[str, Any]], pr: dict[str, Any],
                        before_sha: str, merge_sha: str, review: dict[str, Any] | None,
                        required: list[str], *,
                        expected_integration_id: int | None = None) -> dict[str, Any]:
    repository_id = _source_repository_id(github, pr)
    summaries = github.rule_suites()
    if not isinstance(summaries, list):
        raise ReleaseError("GitHub returned incomplete rule-suite pagination")
    normalized = [(_normalize_rule_suite_summary(item, github.repository, repository_id), item)
                  for item in summaries]
    matches = [(identity, raw) for identity, raw in normalized
               if identity["ref"] == RULE_SUITE_REF
               and identity["before_sha"] == before_sha
               and identity["after_sha"] == merge_sha]
    if len(matches) != 1:
        raise ReleaseError("GitHub has no unique rule suite for the exact main merge transition")
    summary, raw_summary = matches[0]
    detail = github.rule_suite(summary["id"])
    detail_summary = _normalize_rule_suite_summary(detail, github.repository, repository_id)
    if any(detail_summary[field] != value for field, value in summary.items()
           if field in raw_summary or field in {"id", "repository_id", "repository_name",
                                                "before_sha", "after_sha", "ref",
                                                "pushed_at", "result"}):
            raise ReleaseError("Rule-suite details differ from the matched main transition")
    receipt = _normalize_rule_suite_response(
        detail, github.repository, repository_id, include_reviews=review is not None,
    )
    _validate_rule_suite_receipt(
        receipt, repository=github.repository, repository_id=repository_id,
        before_sha=before_sha, after_sha=merge_sha, pr_number=pr["number"],
        author_id=pr["user"]["id"], review=review, rulesets=rulesets,
        required=required, expected_integration_id=expected_integration_id,
    )
    return receipt


def _source_repository_id(github, pr: dict[str, Any]) -> int:
    """Bind source evidence to the repository identified by the merged PR base."""
    base = pr.get("base")
    base_repo = base.get("repo") if isinstance(base, dict) else None
    repository_id = base_repo.get("id") if isinstance(base_repo, dict) else None
    repository_name = base_repo.get("full_name") if isinstance(base_repo, dict) else None
    if (type(repository_id) is not int or repository_id < 1
            or not isinstance(repository_name, str)
            or repository_name.casefold() != github.repository.casefold()):
        raise ReleaseError("Source pull request does not identify the exact base repository")
    return repository_id


def authorize_owner_run(run: dict[str, Any], expected_run_id: str,
                        expected_attempt: str, branch_ref: str) -> None:
    """Require the original, non-rerun Owner operation on the trusted main ref."""
    if branch_ref != "refs/heads/main":
        raise ReleaseError("Privileged release work must run from main")
    if str(run.get("id")) != str(expected_run_id) or run.get("run_attempt") != int(expected_attempt):
        raise ReleaseError("Workflow run identity or attempt does not match its event")
    if run.get("run_attempt") != 1:
        raise ReleaseError("Workflow reruns cannot authorize a release mutation")
    actor = run.get("actor") or {}
    triggering = run.get("triggering_actor") or {}
    if actor.get("id") != OWNER_ID or triggering.get("id") != OWNER_ID:
        raise ReleaseError("Only the recorded Owner can authorize this operation")


def validate_recorded_owner_dispatch(run: dict[str, Any], run_id: str,
                                     attempt: str) -> None:
    """Verify persisted preparation evidence against its original trusted run."""
    authorize_owner_run(run, run_id, attempt, "refs/heads/main")
    if (run.get("event") != "workflow_dispatch"
            or run.get("head_branch") != "main"
            or run.get("path") != ".github/workflows/native-skill-release-controller.yml"):
        raise ReleaseError("Recorded preparation did not come from the trusted Owner controller dispatch")


def validate_required_checks(checks: list[dict[str, Any]], required: list[str]) -> None:
    """Require every protected status context to have a completed passing check."""
    missing = []
    for name in required:
        rows = [item for item in checks if item.get("name") == name]
        if len(rows) != 1 or rows[0].get("bucket") != "pass" or rows[0].get("state") != "SUCCESS":
            missing.append(name)
    if missing:
        raise ReleaseError("Required CI is missing, skipped, pending, or failed: " + ", ".join(missing))


def normalize_check_evidence(checks: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Keep the result fields needed to verify a check after Actions retention expires."""
    result = [
        {
            "name": item.get("name"),
            "state": item.get("state"),
            "bucket": item.get("bucket"),
            "link": item.get("link"),
            "workflow": item.get("workflow"),
        }
        for item in checks
    ]
    return sorted(result, key=lambda item: (str(item["name"]), str(item["link"])))


def validate_release_record(release: dict[str, Any], *, release_id: int,
                            tag: str, target_sha: str, require_published: bool = True) -> None:
    """Bind a native release record to the exact immutable tag and commit."""
    if release.get("id") != release_id or release.get("tag_name") != tag:
        raise ReleaseError("Release ID or tag does not match the authorized identity")
    expected_draft = not require_published
    if release.get("draft") is not expected_draft:
        raise ReleaseError("Release is not in the required draft or published state")
    if require_published and release.get("immutable") is not True:
        raise ReleaseError("GitHub does not report this release as immutable")
    if require_published and release.get("prerelease") is not False:
        raise ReleaseError("Published native Skill releases must be final releases")
    if release.get("resolved_target_sha" if require_published else "target_commitish") != target_sha:
        raise ReleaseError("Release tag resolves to a different target commit")


def release_record_body(prepared: PreparedRevision, version: Version,
                        preparation_pr: int, check_run_id: int,
                        previous_tag: str | None, qualification_mode: str,
                        compatibility: str,
                        source_pr: int, source_check_links: list[str],
                        source_checks: list[dict[str, Any]],
                        preparation_checks: list[dict[str, Any]],
                        required_checks: list[str],
                        operation_run: dict[str, Any], source_acceptance: str | None,
                        source_provenance: dict[str, Any] | None = None,
                        compatibility_evidence: dict[str, Any] | None = None,
                        source_schema: str | None = None) -> str:
    """Render release provenance and its qualification path."""
    if (qualification_mode not in ("initial", "predecessor")
            or previous_tag != prepared.previous_tag
            or (qualification_mode == "initial") != (previous_tag is None)):
        raise ReleaseError("Release qualification mode conflicts with its predecessor")
    if len(set(required_checks)) != len(required_checks) or not required_checks:
        raise ReleaseError("Durable release evidence requires unique protected check names")
    validate_required_checks(source_checks, required_checks)
    validate_required_checks(preparation_checks, required_checks)
    qualification = {
        "required": sorted(required_checks),
        "source": normalize_check_evidence(source_checks),
        "prepared": normalize_check_evidence(preparation_checks),
        "app_check": {
            "id": str(check_run_id),
            "sha": prepared.candidate_sha,
            "tree": prepared.candidate_tree,
            "app_id": os.environ["RELEASE_APP_ID"],
            "status": "completed",
            "conclusion": "success",
        },
    }
    if source_acceptance is None:
        if (not isinstance(source_provenance, dict)
                or not isinstance(source_provenance.get("rule_suite"), dict)
                or not isinstance(compatibility_evidence, dict)
                or source_schema not in ("3", "4")):
            raise ReleaseError("New release records require native source and compatibility evidence")
        qualification["source_provenance"] = {
            **{key: value for key, value in source_provenance.items() if key != "checks"},
            "checks": normalize_check_evidence(source_provenance.get("checks", [])),
        }
        qualification["compatibility_evidence"] = compatibility_evidence
        if source_schema == "3" and not isinstance(source_provenance.get("review"), dict):
            raise ReleaseError("Schema 3 requires its historical approval snapshot")
        if source_schema == "4" and "review" in source_provenance:
            raise ReleaseError("Schema 4 cannot carry or infer native approval evidence")
        record_version = int(source_schema)
    else:
        if (source_provenance is not None or compatibility_evidence is not None
                or source_schema is not None):
            raise ReleaseError("Legacy source acceptance cannot be mixed with native source evidence")
        record_version = 1
    qualification_evidence = json.dumps(qualification, sort_keys=True, separators=(",", ":"))
    fields = [
        RECORD_START,
        f"version=v{version}",
        f"source_sha={prepared.source_sha}",
        f"source_tree={prepared.source_tree}",
        f"candidate_sha={prepared.candidate_sha}",
        f"candidate_tree={prepared.candidate_tree}",
        f"bridge_sha={prepared.bridge_sha}",
        f"bridge_tree={prepared.bridge_tree}",
        f"base_sha={prepared.base_sha}",
        f"base_tree={prepared.base_tree}",
        f"preparation_pr={preparation_pr}",
        f"preparation_check_run={check_run_id}",
        f"qualification_evidence={qualification_evidence}",
        f"source_pr={source_pr}",
        f"source_check_links={'|'.join(sorted(source_check_links))}",
        f"operation={os.environ['OPERATION']}",
        f"operation_run_id={operation_run['id']}",
        f"operation_run_attempt={operation_run['run_attempt']}",
        f"operation_actor_id={operation_run['actor']['id']}",
        f"operation_triggering_actor_id={operation_run['triggering_actor']['id']}",
        f"operation_event={operation_run['event']}",
        f"operation_head_branch={operation_run['head_branch']}",
        f"operation_workflow_path={operation_run['path']}",
        f"operation_workflow_sha={operation_run['head_sha']}",
        f"previous_tag={previous_tag or 'none'}",
        f"qualification_mode={qualification_mode}",
        f"compatibility={compatibility}",
    ]
    if record_version == 1:
        fields.insert(fields.index(f"source_check_links={'|'.join(sorted(source_check_links))}"),
                      f"source_acceptance={source_acceptance}")
    else:
        fields.insert(1, f"record_schema={record_version}")
    fields.extend((
        RECORD_END,
    ))
    return "\n\n".join(fields)


def parse_release_record(body: str) -> dict[str, str]:
    """Read only the controller's bounded provenance block from a release body."""
    if body.count(RECORD_START) != 1 or body.count(RECORD_END) != 1:
        raise ReleaseError("Release is missing one complete preparation record")
    block = body.split(RECORD_START, 1)[1].split(RECORD_END, 1)[0]
    result: dict[str, str] = {}
    for line in block.splitlines():
        line = line.strip()
        if not line:
            continue
        if "=" not in line:
            raise ReleaseError("Preparation record contains an invalid line")
        key, value = line.split("=", 1)
        if key in result or not value:
            raise ReleaseError("Preparation record contains a duplicate or empty field")
        result[key] = value
    legacy_required = {
        "version", "source_sha", "source_tree", "candidate_sha", "candidate_tree",
        "bridge_sha", "bridge_tree", "base_sha", "base_tree", "preparation_pr",
        "preparation_check_run", "source_pr", "source_acceptance", "source_check_links", "operation", "operation_run_id",
        "operation_run_attempt", "operation_actor_id", "operation_triggering_actor_id",
        "operation_event", "operation_head_branch", "operation_workflow_path",
        "operation_workflow_sha", "qualification_evidence", "previous_tag",
        "qualification_mode", "compatibility",
    }
    version2_required = (legacy_required - {"source_acceptance"}) | {"record_schema"}
    if result.get("record_schema") in ("2", "3", "4"):
        required = version2_required
    elif "record_schema" not in result:
        required = legacy_required
    else:
        raise ReleaseError("Preparation record has an unsupported schema version")
    if result.keys() != required:
        raise ReleaseError("Preparation record fields are incomplete or unexpected")
    for field in ("source_sha", "source_tree", "candidate_sha", "candidate_tree",
                  "bridge_sha", "bridge_tree", "base_sha", "base_tree",
                  "operation_workflow_sha"):
        if not SHA.fullmatch(result[field]):
            raise ReleaseError(f"Preparation record has an invalid {field}")
    if (result["operation"] not in ("publish", "draft") or not result["preparation_pr"].isdigit()
            or not result["preparation_check_run"].isdigit()
            or not result["source_pr"].isdigit()
            or not result["operation_run_id"].isdigit()
            or result["operation_run_attempt"] != "1"
            or result["operation_actor_id"] != str(OWNER_ID)
            or result["operation_triggering_actor_id"] != str(OWNER_ID)
            or result["operation_event"] != "workflow_dispatch"
            or result["operation_head_branch"] != "main"
            or result["operation_workflow_path"] != ".github/workflows/native-skill-release-controller.yml"):
        raise ReleaseError("Preparation record has incomplete authorization identities")
    if (result["compatibility"] != COMPATIBILITY_DISPOSITION
            and not re.fullmatch(r"focused-pass:issuecomment-[1-9][0-9]*", result["compatibility"])):
        raise ReleaseError("Preparation record has an unapproved compatibility disposition")
    if Version.from_tag(result["version"]) is None:
        raise ReleaseError("Preparation record does not identify a final SemVer release")
    if (result["previous_tag"] != "none"
            and Version.from_tag(result["previous_tag"]) is None):
        raise ReleaseError("Preparation record has an invalid previous release tag")
    if (result["qualification_mode"] not in ("initial", "predecessor")
            or (result["qualification_mode"] == "initial") != (result["previous_tag"] == "none")):
        raise ReleaseError("Preparation record has an inconsistent qualification mode")
    check_links = result["source_check_links"].split("|")
    if (not check_links or any(not value.startswith("https://github.com/")
                               for value in check_links)):
        raise ReleaseError("Preparation record has invalid source check links")
    validate_durable_qualification_evidence(result)
    return result




def _validate_stored_rule_suite(receipt: Any, provenance: dict[str, Any],
                                required: list[str], repository: str, *,
                                require_approval: bool = True) -> None:
    """Check the sealed merge-event receipt's shape and source binding."""
    fields = {
        "id", "repository", "repository_id", "actor_id", "actor_name", "ref",
        "before_sha", "after_sha", "pushed_at", "result", "evaluation_result",
        "rule_evaluations",
    }
    if (not isinstance(receipt, dict) or set(receipt) != fields
            or type(receipt["id"]) is not int or receipt["id"] < 1
            or not isinstance(repository, str) or not repository
            or not isinstance(receipt["repository"], str)
            or receipt["repository"].casefold() != repository.casefold()
            or type(receipt["repository_id"]) is not int or receipt["repository_id"] < 1
            or receipt["ref"] != RULE_SUITE_REF
            or receipt["before_sha"] != provenance["base_sha"]
            or receipt["after_sha"] != provenance["merge_sha"]
            or receipt["result"] != "pass"
            or receipt["evaluation_result"] not in (None, "pass", "fail")
            or (receipt["actor_id"] is not None
                and (type(receipt["actor_id"]) is not int or receipt["actor_id"] < 1))
            or (receipt["actor_name"] is not None
                and not isinstance(receipt["actor_name"], str))):
        raise ReleaseError("Preparation record has invalid sealed rule-suite identity")
    _suite_timestamp(receipt["pushed_at"])
    evaluations = receipt["rule_evaluations"]
    if not isinstance(evaluations, list) or not evaluations or len(evaluations) >= 50:
        raise ReleaseError("Preparation record has missing or potentially truncated rule evaluations")
    seen = set()
    observed_contexts = set()
    found_pull_request = False
    found_required_checks = False
    for item in evaluations:
        if (not isinstance(item, dict)
                or set(item) != {"rule_source", "enforcement", "result", "rule_type", "metadata"}):
            raise ReleaseError("Preparation record has malformed rule-suite evaluation")
        source = item["rule_source"]
        if (not isinstance(source, dict) or set(source) != {"type", "id"}
                or not isinstance(source["type"], str)
                or (source["id"] is not None
                    and (type(source["id"]) is not int or source["id"] < 1))
                or item["enforcement"] not in ("active", "evaluate", "deleted ruleset")
                or item["result"] not in ("pass", "fail")
                or not isinstance(item["rule_type"], str) or not item["rule_type"]):
            raise ReleaseError("Preparation record has invalid rule-suite evaluation fields")
        key = (source["type"], source["id"], item["rule_type"], item["enforcement"])
        if key in seen:
            raise ReleaseError("Preparation record has duplicate rule-suite evaluations")
        seen.add(key)
        if item["enforcement"] == "active" and item["result"] != "pass":
            raise ReleaseError("Preparation record contains a failed active merge rule")
        relevant = item["rule_type"] in ("pull_request", "required_status_checks")
        metadata = item["metadata"]
        if item["enforcement"] == "deleted ruleset" and relevant:
            raise ReleaseError("Preparation record references a deleted required rule")
        if item["enforcement"] != "active" or not relevant:
            if metadata is not None:
                raise ReleaseError("Non-active rule metadata cannot supply merge evidence")
            continue
        if source["type"] != "ruleset" or type(source["id"]) is not int:
            raise ReleaseError("Preparation record has an unbound active rule source")
        if item["rule_type"] == "pull_request":
            pull = metadata.get("pull_request") if isinstance(metadata, dict) else None
            user = pull.get("user") if isinstance(pull, dict) else None
            reviews = pull.get("reviews") if isinstance(pull, dict) else None
            expected_pull_fields = {"id", "number", "user"}
            if require_approval:
                expected_pull_fields.add("reviews")
            if (not isinstance(metadata, dict) or set(metadata) != {"pull_request"}
                    or not isinstance(pull, dict)
                    or set(pull) != expected_pull_fields
                    or type(pull["id"]) is not int or pull["id"] < 1
                    or pull["number"] != provenance["pr"]
                    or not isinstance(user, dict) or set(user) != {"id"}
                    or user["id"] != provenance["author_id"]
                    or (require_approval
                        and (not isinstance(reviews, list) or len(reviews) >= 50))):
                raise ReleaseError("Preparation record has incomplete active PR metadata")
            if require_approval:
                review = provenance["review"]
                matches = [row for row in reviews
                           if isinstance(row, dict) and set(row) == {"id", "user", "state"}
                           and row.get("id") == review["id"]
                           and isinstance(row.get("user"), dict)
                           and set(row["user"]) == {"id"}
                           and row["user"].get("id") == review["user_id"]
                           and row.get("state") == review["state"]]
                if len(matches) != 1:
                    raise ReleaseError("Preparation record does not bind the accepted PR review")
            found_pull_request = True
            continue
        checks = metadata.get("checks") if isinstance(metadata, dict) else None
        if (not isinstance(metadata, dict) or set(metadata) != {"checks"}
                or not isinstance(checks, list) or len(checks) >= 50):
            raise ReleaseError("Preparation record has incomplete active required-check metadata")
        contexts = set()
        for check in checks:
            app = check.get("app") if isinstance(check, dict) else None
            if (not isinstance(check, dict)
                    or set(check) != {"id", "context", "state", "type", "app"}
                    or type(check["id"]) is not int or check["id"] < 1
                    or not isinstance(check["context"], str) or not check["context"]
                    or check["state"] != "success"
                    or not isinstance(check["type"], str) or not check["type"]
                    or check["context"] in contexts
                    or not isinstance(app, dict) or set(app) != {"id", "slug"}
                    or type(app["id"]) is not int or app["id"] < 1
                    or app["slug"] != "github-actions"):
                raise ReleaseError("Preparation record has invalid required-check metadata")
            contexts.add(check["context"])
        observed_contexts.update(contexts)
        found_required_checks = True
    if (not found_pull_request or not found_required_checks
            or observed_contexts != set(required)):
        raise ReleaseError("Preparation record does not cover active PR and required-check rules")


def validate_durable_qualification_evidence(record: dict[str, str]) -> None:
    """Require persisted passing check outcomes bound to the prepared revisions."""
    try:
        evidence = json.loads(record["qualification_evidence"])
    except (KeyError, json.JSONDecodeError) as error:
        raise ReleaseError("Preparation record has invalid durable qualification evidence") from error
    schema = record.get("record_schema")
    if schema is not None and schema not in ("2", "3", "4"):
        raise ReleaseError("Preparation record has an unsupported source policy schema")
    version2 = schema in ("2", "3", "4")
    version3 = schema in ("3", "4")
    version4 = schema == "4"
    expected_evidence_fields = {"required", "source", "prepared", "app_check"}
    if version2:
        expected_evidence_fields |= {"source_provenance", "compatibility_evidence"}
    if not isinstance(evidence, dict) or set(evidence) != expected_evidence_fields:
        raise ReleaseError("Preparation record has incomplete durable qualification evidence")
    required = evidence["required"]
    source = evidence["source"]
    prepared = evidence["prepared"]
    app_check = evidence["app_check"]
    if (not isinstance(required, list) or not required
            or any(not isinstance(name, str) or not name for name in required)
            or len(set(required)) != len(required)
            or not isinstance(source, list) or not isinstance(prepared, list)):
        raise ReleaseError("Preparation record has invalid durable source-check evidence")
    expected_fields = {"name", "state", "bucket", "link", "workflow"}
    def validate_check_set(items: list[Any], label: str) -> list[str]:
        names: list[str] = []
        for item in items:
            if (not isinstance(item, dict) or set(item) != expected_fields
                    or not isinstance(item["name"], str) or not item["name"]
                    or item["bucket"] != "pass"
                    or not isinstance(item["link"], str)
                    or not item["link"].startswith("https://github.com/")
                    or item["state"] != "SUCCESS"
                    or item["workflow"] not in ("CI", "Qualification CI")):
                raise ReleaseError(f"Preparation record contains missing or failed {label} check evidence")
            names.append(item["name"])
        if sorted(names) != sorted(required):
            raise ReleaseError(f"Preparation record {label} checks do not match the accepted required set")
        return names

    validate_check_set(source, "source")
    validate_check_set(prepared, "preparation PR")
    recorded_links = record["source_check_links"].split("|")
    source_links = [item["link"] for item in source]
    if sorted(source_links) != sorted(recorded_links):
        raise ReleaseError("Preparation record source checks do not match the accepted required set")
    if version2:
        provenance = evidence["source_provenance"]
        provenance_fields = {
            "pr", "merge_sha", "base_sha", "head_sha", "tree", "author_id",
            "merged_by_id", "identity", "checks",
        }
        if not version4:
            provenance_fields.add("review")
        if version3:
            provenance_fields.add("rule_suite")
        if (not isinstance(provenance, dict) or set(provenance) != provenance_fields
                or type(provenance["pr"]) is not int or provenance["pr"] < 1
                or type(provenance["author_id"]) is not int or provenance["author_id"] < 1
                or provenance["merged_by_id"] != OWNER_ID
                or any(not isinstance(provenance[field], str) or not SHA.fullmatch(provenance[field])
                       for field in ("merge_sha", "base_sha", "head_sha", "tree"))
                or provenance["identity"] != (
                    f"pr:{provenance['pr']}:{provenance['merge_sha']}:{provenance['tree']}"
                ) or not isinstance(provenance["checks"], list)):
            raise ReleaseError("Preparation record has invalid native source provenance")
        if not version4:
            review_fields = {"id", "user_id", "state", "commit_id", "submitted_at"}
            review = provenance["review"]
            if (not isinstance(review, dict) or set(review) != review_fields
                    or type(review["id"]) is not int or review["id"] < 1
                    or type(review["user_id"]) is not int or review["user_id"] < 1
                    or review["user_id"] == provenance["author_id"]
                    or review["state"] != "APPROVED"
                    or review["commit_id"] != provenance["head_sha"]
                    or not isinstance(review["submitted_at"], str)):
                raise ReleaseError("Preparation record has invalid exact-head approval evidence")
            _review_timestamp(review["submitted_at"], "review")
        validate_check_set(provenance["checks"], "substantive source PR")
        if version3:
            _validate_stored_rule_suite(
                provenance["rule_suite"], provenance, required,
                os.environ.get("GITHUB_REPOSITORY", ""),
                require_approval=not version4,
            )
        compatibility = evidence["compatibility_evidence"]
        compatibility_fields = {
            "baseline_sha", "baseline_tag", "source_tree", "affected_hosts", "disposition", "comment",
        }
        if (not isinstance(compatibility, dict) or set(compatibility) != compatibility_fields
                or compatibility["source_tree"] != provenance["tree"]
                or compatibility["disposition"] != record["compatibility"]
                or not isinstance(compatibility["affected_hosts"], list)
                or any(not isinstance(host, str) for host in compatibility["affected_hosts"])
                or compatibility["affected_hosts"] != sorted(set(compatibility["affected_hosts"]))
                or not set(compatibility["affected_hosts"]) <= {"ChatGPT Workspace", "Codex"}):
            raise ReleaseError("Preparation record has invalid compatibility evidence")
        baseline_sha = compatibility["baseline_sha"]
        baseline_tag = compatibility["baseline_tag"]
        if record["qualification_mode"] == "initial":
            if baseline_sha is not None or baseline_tag is not None:
                raise ReleaseError("Initial compatibility evidence must not invent a baseline")
            if compatibility["affected_hosts"] != ["ChatGPT Workspace", "Codex"]:
                raise ReleaseError("Initial compatibility evidence must cover both supported hosts")
        elif (not isinstance(baseline_sha, str) or not SHA.fullmatch(baseline_sha)
              or not isinstance(baseline_tag, str) or Version.from_tag(baseline_tag) is None):
            raise ReleaseError("Compatibility evidence lacks its exact verified baseline")
        comment = compatibility["comment"]
        affected = compatibility["affected_hosts"]
        if not affected:
            if compatibility["disposition"] != COMPATIBILITY_DISPOSITION or comment is not None:
                raise ReleaseError("Unchanged host contracts cannot claim a focused compatibility pass")
        else:
            repository = os.environ.get("GITHUB_REPOSITORY", "")
            if (not isinstance(comment, dict)
                    or set(comment) != {"id", "user_id", "issue_url", "body"}
                    or type(comment["id"]) is not int or comment["id"] < 1
                    or comment["user_id"] != OWNER_ID
                    or comment["issue_url"] != (
                        f"https://api.github.com/repos/{repository}/issues/{QUALIFICATION_ISSUE}"
                    )
                    or not isinstance(comment["body"], str)):
                raise ReleaseError("Focused host evidence is incomplete")
            header, _, details = comment["body"].partition("\n")
            scope = " and ".join(affected)
            if (header != f"Compatibility PASS {compatibility['source_tree']} {scope}"
                    or not details.strip()
                    or compatibility["disposition"] != f"focused-pass:issuecomment-{comment['id']}"):
                raise ReleaseError("Focused host evidence does not bind its exact tree and scope")
    if app_check != {
        "id": record["preparation_check_run"],
        "sha": record["candidate_sha"],
        "tree": record["candidate_tree"],
        "app_id": os.environ["RELEASE_APP_ID"],
        "status": "completed",
        "conclusion": "success",
    }:
        raise ReleaseError("Preparation record does not preserve a passing App Check Run for the candidate SHA")


def catalog_with_release(catalog: dict[str, Any], repository: str,
                         version: Version, tag: str) -> dict[str, Any]:
    """Promote only the OpenAI/Codex entry while retaining other catalog content."""
    updated = json.loads(json.dumps(catalog))
    if updated.get("name") != "danielbyon-gpt-repo-mcp" or not isinstance(updated.get("plugins"), list):
        raise ReleaseError("OpenAI/Codex catalog identity is invalid")
    matches = [entry for entry in updated["plugins"]
               if isinstance(entry, dict) and entry.get("name") == "gpt-repo-mcp"]
    if len(matches) > 1:
        raise ReleaseError("OpenAI/Codex catalog contains duplicate gpt-repo-mcp entries")
    source = {
        "source": "git-subdir",
        "url": f"https://github.com/{repository}.git",
        "path": "./plugins/gpt-repo-mcp",
        "ref": tag,
    }
    if matches:
        entry = matches[0]
        current_source = entry.get("source")
        if not isinstance(current_source, dict) or any(
            current_source.get(key) != source[key]
            for key in ("source", "url", "path")
        ):
            raise ReleaseError("Existing catalog entry does not use the approved package source")
        entry["source"]["ref"] = tag
    else:
        updated["plugins"].append({
            "name": "gpt-repo-mcp",
            "source": source,
            "policy": {"installation": "AVAILABLE", "authentication": "ON_INSTALL"},
            "category": "Developer Tools",
        })
    return updated


def promotion_is_forward(git: GitRepository, source_sha: str,
                         current_tag_sha: str | None) -> bool:
    """Prevent a release based before or outside the currently promoted source."""
    return current_tag_sha is None or git.is_ancestor(current_tag_sha, source_sha)


def _catalog_file_entry(git: GitRepository, rev: str,
                        path: str) -> tuple[str, str, str] | None:
    """Return a catalog file's mode, object type, and blob identity."""
    result = git.runner.run(
        ["git", "ls-tree", "-z", rev, "--", path], cwd=git.root, check=False,
    )
    if result.returncode != 0:
        raise ReleaseError(
            f"Unable to query catalog path {path} at {rev}: "
            f"{result.stderr.strip()}"
        )
    entries = [entry for entry in result.stdout.split("\0") if entry]
    if len(entries) > 1:
        raise ReleaseError(f"Catalog path {path} resolved to multiple tree entries")
    if not entries:
        return None
    metadata, separator, listed_path = entries[0].partition("\t")
    fields = metadata.split()
    if not separator or listed_path != path or len(fields) != 3:
        raise ReleaseError(f"Catalog path {path} has a malformed Git tree entry")
    mode, object_type, object_id = fields
    if mode != "100644" or object_type != "blob":
        raise ReleaseError(f"Catalog path {path} must be a regular file")
    return mode, object_type, object_id


def catalog_file_exists(git: GitRepository, rev: str,
                        path: str = CATALOG) -> bool:
    """Report whether a regular catalog file is present at a revision."""
    return _catalog_file_entry(git, rev, path) is not None


def validate_catalog_introduction(git: GitRepository, base_sha: str,
                                  integration_sha: str) -> None:
    """Allow only a valid, empty pair of first-time production catalogs."""
    base_sha = git.resolve(base_sha)
    integration_sha = git.resolve(integration_sha)
    base_paths = (
        catalog_file_exists(git, base_sha, CATALOG),
        catalog_file_exists(git, base_sha, CLAUDE_CATALOG),
    )
    if any(base_paths):
        raise ReleaseError(
            "Catalog introduction requires both base catalogs absent; use promotion"
        )
    integration_paths = (
        catalog_file_exists(git, integration_sha, CATALOG),
        catalog_file_exists(git, integration_sha, CLAUDE_CATALOG),
    )
    if not all(integration_paths):
        raise ReleaseError("Initial catalog introduction must add both catalog files")
    catalog = _load_catalog(git, integration_sha)
    if catalog.get("name") != "danielbyon-gpt-repo-mcp":
        raise ReleaseError("Introduced catalog identity invalid")
    plugins = catalog.get("plugins")
    if not isinstance(plugins, list):
        raise ReleaseError("Introduced catalog is missing its plugin list")
    if plugins:
        raise ReleaseError(
            "Catalog introduction must add empty catalogs; selected releases use promotion"
        )
    claude = _decode_json_object_without_duplicates(
        git.show(integration_sha, CLAUDE_CATALOG), "Claude catalog",
    )
    if (claude.get("name") != "danielbyon-gpt-repo-mcp"
            or claude.get("owner") != {"name": "danielbyon"}):
        raise ReleaseError("Introduced Claude catalog identity invalid")
    claude_plugins = claude.get("plugins")
    if not isinstance(claude_plugins, list):
        raise ReleaseError("Introduced Claude catalog is missing its plugin list")
    if claude_plugins:
        raise ReleaseError(
            "Catalog introduction must add empty catalogs; selected releases use promotion"
        )


def validate_catalog_promotion(git: GitRepository, base_sha: str,
                               integration_sha: str,
                               verify_release: Callable[[str, str], None],
                               repository: str | None = None) -> None:
    """Validate an empty first catalog or a forward-only release promotion."""
    base_sha = git.resolve(base_sha)
    integration_sha = git.resolve(integration_sha)
    base_agents = catalog_file_exists(git, base_sha, CATALOG)
    base_claude = catalog_file_exists(git, base_sha, CLAUDE_CATALOG)
    if base_agents != base_claude:
        raise ReleaseError("Production catalog base must contain both catalog files")
    if not base_agents:
        validate_catalog_introduction(git, base_sha, integration_sha)
        return
    if _catalog_file_entry(git, integration_sha, CATALOG) is None:
        raise ReleaseError("OpenAI/Codex promotion catalog is missing")
    if (_catalog_file_entry(git, base_sha, CLAUDE_CATALOG)
            != _catalog_file_entry(git, integration_sha, CLAUDE_CATALOG)):
        raise ReleaseError("Claude catalog changed during Codex catalog promotion")
    previous = _catalog_tag(_load_catalog(git, base_sha))
    selected = _catalog_tag(_load_catalog(git, integration_sha))
    if selected == previous:
        if (_catalog_file_entry(git, base_sha, CATALOG)
                != _catalog_file_entry(git, integration_sha, CATALOG)):
            raise ReleaseError("Catalog changed without a new qualified selection")
        return
    if selected is None:
        raise ReleaseError("A catalog PR cannot remove the qualified release entry")
    selected_version = Version.from_tag(selected)
    if selected_version is None:
        raise ReleaseError("Catalog promotion must select a final SemVer release tag")
    selected_sha = git.resolve(f"refs/tags/{selected}")
    if not git.is_ancestor(selected_sha, base_sha):
        raise ReleaseError("Catalog release target is not integrated into the PR base history")
    if repository:
        expected = catalog_with_release(_load_catalog(git, base_sha),
                                        repository, selected_version, selected)
        if _load_catalog(git, integration_sha) != expected:
            raise ReleaseError("Catalog selection changed fields outside the qualified source")
    if previous is None:
        verify_release(selected, selected_sha)
        return
    previous_version = Version.from_tag(previous)
    if previous_version is None or selected_version <= previous_version:
        raise ReleaseError("Catalog promotion must increase the current final SemVer version")
    previous_sha = git.resolve(f"refs/tags/{previous}")
    if not git.is_ancestor(previous_sha, selected_sha):
        raise ReleaseError("Catalog release target does not descend from the current production tag")
    verify_release(selected, selected_sha)


class GitHub:
    """Use scoped GitHub CLI tokens for API operations and native release checks."""

    def __init__(self, repository: str, runner: CommandRunner | None = None):
        self.repository = repository
        self.runner = runner or CommandRunner()

    def api(self, path: str, *, method: str = "GET", body: dict[str, Any] | None = None,
            token: str = "app", check: bool = True) -> Any:
        token_value = os.environ.get("APP_TOKEN" if token == "app" else "GITHUB_TOKEN")
        if not token_value:
            raise ReleaseError(f"Missing {token} token for GitHub API operation")
        command = ["gh", "api", "--method", method, path]
        if body is not None:
            command.extend(["--input", "-"])
        env = os.environ.copy()
        env["GH_TOKEN"] = token_value
        result = self.runner.run(
            command, env=env,
            input_data=json.dumps(body) if body is not None else None,
            # Handle failures here so the generic runner never logs the response.
            check=False,
        )
        if result.returncode:
            match = re.search(r"\(HTTP ([1-5]\d\d)\)\s*$", result.stderr)
            status = int(match[1]) if match else None
            if method == "GET" and not check and status in (404, 410):
                return None
            raise GitHubAPIError(method, path, token, status)
        if not result.stdout.strip():
            raise GitHubAPIError(method, path, token, None)
        try:
            return json.loads(result.stdout)
        except json.JSONDecodeError:
            raise GitHubAPIError(method, path, token, None) from None

    def command(self, *args: str, token: str = "app", timeout: float | None = None,
                check: bool = True) -> str:
        result = self._command_result(*args, token=token, timeout=timeout, check=check)
        return result.stdout.strip()

    def _command_result(self, *args: str, token: str, timeout: float | None,
                        check: bool) -> subprocess.CompletedProcess[str]:
        """Run a scoped CLI command while retaining its status and captured output."""
        token_value = os.environ.get("APP_TOKEN" if token == "app" else "GITHUB_TOKEN")
        if not token_value:
            raise ReleaseError(f"Missing {token} token for GitHub CLI operation")
        env = os.environ.copy()
        env["GH_TOKEN"] = token_value
        return self.runner.run(["gh", *args], env=env, timeout=timeout, check=check)

    def current_run(self, run_id: str) -> dict[str, Any]:
        return self.api(f"/repos/{self.repository}/actions/runs/{run_id}", token="github")

    def rulesets(self) -> list[dict[str, Any]]:
        summaries = []
        page = 1
        while True:
            result = self.api(
                f"/repos/{self.repository}/rulesets?includes_parents=true&per_page=100&page={page}",
                token="app",
            )
            if not isinstance(result, list) or any(
                    not isinstance(item, dict) or type(item.get("id")) is not int
                    for item in result):
                raise ReleaseError("GitHub did not return a complete repository ruleset list")
            summaries.extend(result)
            if len(result) < 100:
                break
            page += 1
        ids = [item["id"] for item in summaries]
        if len(set(ids)) != len(ids):
            raise ReleaseError("GitHub returned duplicate repository rulesets")
        return [self.api(f"/repos/{self.repository}/rulesets/{item['id']}", token="app")
                for item in summaries]

    def rule_suites(self) -> list[dict[str, Any]]:
        """Read all recent main-ref rule-suite summaries through GitHub pagination."""
        summaries = []
        page = 1
        while True:
            result = self.api(
                f"/repos/{self.repository}/rulesets/rule-suites?ref={RULE_SUITE_REF}"
                f"&time_period=month&rule_suite_result=all&evaluate_status=all"
                f"&per_page=100&page={page}",
                token="app",
            )
            if (not isinstance(result, list) or len(result) > 100
                    or any(not isinstance(item, dict)
                           or type(item.get("id")) is not int or item["id"] < 1
                           for item in result)):
                raise ReleaseError("GitHub returned an incomplete rule-suite page")
            summaries.extend(result)
            if len(result) < 100:
                ids = [item["id"] for item in summaries]
                if len(ids) != len(set(ids)):
                    raise ReleaseError("GitHub returned duplicate rule-suite IDs")
                return summaries
            if page >= 100:
                raise ReleaseError("GitHub rule-suite pagination exceeded its safety bound")
            page += 1

    def rule_suite(self, suite_id: int) -> dict[str, Any]:
        """Read one suite with the PR and required-check metadata enabled."""
        if type(suite_id) is not int or suite_id < 1:
            raise ReleaseError("Invalid rule-suite ID")
        result = self.api(
            f"/repos/{self.repository}/rulesets/rule-suites/{suite_id}?include_metadata=true",
            token="app",
        )
        if not isinstance(result, dict):
            raise ReleaseError("GitHub did not return rule-suite detail")
        return result

    def immutable_releases_enabled(self) -> bool:
        result = self.api(f"/repos/{self.repository}/immutable-releases")
        return isinstance(result, dict) and result.get("enabled") is True

    def workflow_token_defaults_are_read_only(self) -> bool:
        result = self.api(
            f"/repos/{self.repository}/actions/permissions/workflow",
        )
        return (isinstance(result, dict)
                and result.get("default_workflow_permissions") == "read"
                and result.get("can_approve_pull_request_reviews") is False)

    def app_permissions(self) -> dict[str, str]:
        result = self.api("/installation/repositories?per_page=100")
        repositories = result.get("repositories", []) if isinstance(result, dict) else []
        if (not isinstance(result, dict) or result.get("total_count") != 1
                or len(repositories) != 1):
            raise ReleaseError("The release App installation must be restricted to exactly one repository")
        matches = [item for item in repositories if item.get("full_name", "").casefold()
                   == self.repository.casefold()]
        if len(matches) != 1:
            raise ReleaseError("The release App is not installed on exactly this repository")
        # Repository permissions on this response describe Git access roles.
        # The App-authenticated preflight obtains granular installation permissions.
        permissions = json.loads(os.environ["RELEASE_INSTALLATION_PERMISSIONS"])
        expected = {"administration": "read", "checks": "write", "pull_requests": "write"}
        for name, level in expected.items():
            if permissions.get(name) != level:
                raise ReleaseError(f"The release App permission {name}:{level} is unavailable")
        allowed = {**expected, "metadata": "read"}
        unexpected = {
            name: level for name, level in permissions.items()
            if name not in allowed or level != allowed[name]
        }
        if unexpected:
            raise ReleaseError(f"The release App has permissions outside its approved scope: {unexpected}")
        return permissions

    def ensure_label(self, name: str, description: str, color: str) -> None:
        encoded = quote(name, safe="")
        current = self.api(f"/repos/{self.repository}/labels/{encoded}", check=False)
        if current is not None:
            return
        self.api(f"/repos/{self.repository}/labels", method="POST", body={
            "name": name, "description": description, "color": color,
        })

    def add_label(self, issue_number: int, name: str) -> None:
        self.api(f"/repos/{self.repository}/issues/{issue_number}/labels",
                 method="POST", body={"labels": [name]})

    def create_check(self, sha: str, title: str, summary: str,
                     run_url: str, external_id: str) -> tuple[int, bool]:
        """Return the check ID and whether this request created it."""
        existing = self.api(
            f"/repos/{self.repository}/commits/{sha}/check-runs?per_page=100",
            token="github",
        )
        check_runs = existing.get("check_runs", []) if isinstance(existing, dict) else []
        matches = [item for item in check_runs
                   if item.get("external_id") == external_id
                   and item.get("name") == "Native Skill release qualification"]
        app_id = os.environ.get("RELEASE_APP_ID", "")
        if not app_id.isdigit():
            raise ReleaseError("Release App identity is unavailable or malformed")
        expected_app_id = int(app_id)
        if len(matches) > 1:
            raise ReleaseError("Multiple preparation Check Runs share the same operation identity")
        if matches:
            check_run = matches[0]
            if (check_run.get("status") != "completed"
                    or check_run.get("conclusion") != "success"
                    or _check_app_id(check_run) != expected_app_id):
                raise ReleaseError("Existing preparation Check Run is not an App-authored success")
            return int(check_run["id"]), False
        result = self.api(f"/repos/{self.repository}/check-runs", method="POST", body={
            "name": "Native Skill release qualification",
            "head_sha": sha,
            "status": "completed",
            "conclusion": "success",
            "details_url": run_url,
            "external_id": external_id,
            "output": {"title": title, "summary": summary},
        })
        if not isinstance(result, dict) or not isinstance(result.get("id"), int):
            raise ReleaseError("GitHub did not create the native qualification Check Run")
        if _check_app_id(result) != expected_app_id:
            raise ReleaseError("Preparation Check Run was not authored by the installed release App")
        return result["id"], True

    def list_releases(self) -> list[dict[str, Any]]:
        result: list[dict[str, Any]] = []
        page = 1
        while True:
            batch = self.api(f"/repos/{self.repository}/releases?per_page=100&page={page}", token="github")
            if not isinstance(batch, list):
                raise ReleaseError("GitHub did not return the release list")
            result.extend(batch)
            if len(batch) < 100:
                return result
            page += 1

    def create_pull_request(self, title: str, body: str, branch: str) -> dict[str, Any]:
        result = self.api(f"/repos/{self.repository}/pulls", method="POST", token="app", body={
            "title": title, "body": body, "head": branch, "base": "main", "draft": False,
        })
        if not isinstance(result, dict) or not isinstance(result.get("number"), int):
            raise ReleaseError("GitHub did not create the protected mechanical pull request")
        return result

    def update_pull_request_body(self, pr: int, body: str) -> dict[str, Any]:
        result = self.api(f"/repos/{self.repository}/pulls/{pr}", method="PATCH",
                          token="app", body={"body": body})
        if not isinstance(result, dict) or result.get("number") != pr:
            raise ReleaseError("GitHub did not preserve the preparation PR identity")
        return result

    def close_pull_request(self, pr: int) -> None:
        self.api(f"/repos/{self.repository}/pulls/{pr}", method="PATCH", token="app",
                 body={"state": "closed"})

    def list_pull_requests(self) -> list[dict[str, Any]]:
        result: list[dict[str, Any]] = []
        page = 1
        while True:
            batch = self.api(
                f"/repos/{self.repository}/pulls?state=all&base=main&per_page=100&page={page}",
                token="github",
            )
            if not isinstance(batch, list):
                raise ReleaseError("GitHub did not return the repository pull requests")
            result.extend(batch)
            if len(batch) < 100:
                return result
            page += 1

    def pull_request_reviews(self, pr: int) -> list[dict[str, Any]]:
        """Read the complete native review history for one source PR."""
        result: list[dict[str, Any]] = []
        page = 1
        while True:
            batch = self.api(
                f"/repos/{self.repository}/pulls/{pr}/reviews?per_page=100&page={page}",
                token="github",
            )
            if not isinstance(batch, list) or any(not isinstance(item, dict) for item in batch):
                raise ReleaseError("GitHub returned incomplete source review evidence")
            result.extend(batch)
            if len(batch) < 100:
                return result
            page += 1

    def wait_for_required_checks(self, pr: int, required: list[str]) -> list[dict[str, Any]]:
        """Allow one minute for registration within the eight-minute CI budget."""
        start = time.monotonic()
        registration_deadline = start + 60
        deadline = start + 8 * 60
        while time.monotonic() < registration_deadline:
            try:
                self.command("pr", "checks", str(pr), "--repo", self.repository,
                             "--required", "--watch", "--fail-fast", token="github",
                             timeout=deadline - time.monotonic())
                break
            except ReleaseError as error:
                # Before Actions registers a check, gh exits instead of watching.
                # Retry only that diagnostic. A failed check or API error is final.
                if not re.fullmatch(
                    r"Command failed \(1\): gh: no (?:required )?checks reported on the '[^'\r\n]+' branch",
                    str(error),
                ):
                    raise
                time.sleep(max(0, min(5, registration_deadline - time.monotonic())))
        else:
            raise ReleaseError(f"Required checks did not register for PR #{pr} within 60 seconds")
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise ReleaseError(f"Required CI wait timed out for PR #{pr}")
        return self.required_pr_checks(pr, required, timeout=remaining)

    def required_pr_checks(self, pr: int, required: list[str], *,
                           timeout: float | None = None) -> list[dict[str, Any]]:
        result = self.command("pr", "checks", str(pr), "--repo", self.repository,
                              "--required", "--json", "name,state,bucket,link,workflow",
                              token="github", timeout=timeout)
        try:
            checks = json.loads(result)
        except json.JSONDecodeError as error:
            raise ReleaseError("GitHub CLI returned invalid required-check data") from error
        validate_required_checks(checks, required)
        return checks

    def merge_pull_request(self, pr: int, expected_head_sha: str, evidence: str) -> dict[str, Any]:
        result = self.api(f"/repos/{self.repository}/pulls/{pr}/merge", method="PUT",
                          token="github", body={"merge_method": "merge",
                                                 "sha": expected_head_sha,
                                                 "commit_message": _seal(evidence)})
        if not isinstance(result, dict) or result.get("merged") is not True:
            raise ReleaseError("Protected merge did not complete")
        return result

    def tag_exists(self, tag: str) -> bool:
        return self.api(f"/repos/{self.repository}/git/ref/tags/{quote(tag, safe='')}",
                        token="github", check=False) is not None

    def resolve_tag(self, tag: str) -> str:
        result = self.api(f"/repos/{self.repository}/commits/refs/tags/{quote(tag, safe='')}", token="github")
        sha = result.get("sha") if isinstance(result, dict) else None
        if not isinstance(sha, str) or not SHA.fullmatch(sha):
            raise ReleaseError("Release tag does not resolve to one commit")
        return sha

    def generate_draft(self, tag: str, target_sha: str, previous_tag: str | None,
                       record: str, before_create: Callable[[], None]) -> dict[str, Any]:
        request = {"tag_name": tag, "target_commitish": target_sha}
        notes = self.api(f"/repos/{self.repository}/releases/generate-notes",
                         method="POST", token="github", body={
                             **request, "configuration_file_path": ".github/release.yml",
                             **({"previous_tag_name": previous_tag} if previous_tag else {}),
                         })
        if (not isinstance(notes, dict) or not isinstance(notes.get("body"), str)
                or not notes["body"].strip() or RECORD_START in notes["body"]
                or RECORD_END in notes["body"]):
            raise ReleaseError("Native generated release notes are unavailable or ambiguous")
        body = notes["body"] + "\n\n" + record
        before_create()
        draft = self.api(f"/repos/{self.repository}/releases", method="POST",
                         token="github", body={**request, "draft": True, "prerelease": False,
                                               "name": tag, "body": body})
        if not isinstance(draft, dict) or draft.get("body") != body:
            raise ReleaseError("Native draft did not preserve generated notes and evidence")
        return draft

    def publish(self, release_id: int, tag: str, target_sha: str,
                checked_body: str) -> dict[str, Any]:
        # Restore the exact body checked before PATCH if a UI edit races publication.
        return self.api(f"/repos/{self.repository}/releases/{release_id}", method="PATCH",
                        token="github", body={
                            "draft": False, "prerelease": False,
                            "tag_name": tag, "target_commitish": target_sha,
                            "body": checked_body,
                        })

    def release(self, release_id: int) -> dict[str, Any]:
        result = self.api(f"/repos/{self.repository}/releases/{release_id}", token="github")
        if not isinstance(result, dict):
            raise ReleaseError("GitHub did not return the requested release")
        return result

    def release_by_tag(self, tag: str) -> dict[str, Any]:
        result = self.api(
            f"/repos/{self.repository}/releases/tags/{quote(tag, safe='')}", token="github",
        )
        if not isinstance(result, dict):
            raise ReleaseError("GitHub did not return a published release for the catalog tag")
        return result

    @staticmethod
    def _validate_native_attestation_evidence(
        stdout: str,
        expected_repository: str,
        expected_release_id: int,
        expected_tag: str,
        expected_sha: str,
    ) -> None:
        """Bind native verification output to the exact published release identity."""
        try:
            if not isinstance(stdout, str):
                raise TypeError
            evidence = json.loads(stdout)
            attestation = evidence.get("attestation") if isinstance(evidence, dict) else None
            verification = evidence.get("verificationResult") if isinstance(evidence, dict) else None
            signature = verification.get("signature") if isinstance(verification, dict) else None
            certificate = signature.get("certificate") if isinstance(signature, dict) else None
            verified_timestamps = verification.get("verifiedTimestamps") if isinstance(verification, dict) else None
            bundle = attestation.get("bundle") if isinstance(attestation, dict) else None
            envelope = bundle.get("dsseEnvelope") if isinstance(bundle, dict) else None
            payload = envelope.get("payload") if isinstance(envelope, dict) else None
            payload_type = envelope.get("payloadType") if isinstance(envelope, dict) else None
            def valid_timestamp_record(value: Any) -> bool:
                if not isinstance(value, dict):
                    return False
                if any(not isinstance(value.get(field), str) or not value[field].strip()
                       for field in ("type", "uri", "timestamp")):
                    return False
                timestamp_text = value["timestamp"]
                try:
                    timestamp = datetime.fromisoformat(timestamp_text.replace("Z", "+00:00"))
                except (TypeError, ValueError, OverflowError, OSError):
                    return False
                return timestamp.tzinfo is not None

            if (not isinstance(verification, dict) or not verification
                    or not isinstance(certificate, dict) or not certificate
                    or not isinstance(certificate.get("certificateIssuer"), str)
                    or not certificate["certificateIssuer"].strip()
                    or not isinstance(certificate.get("subjectAlternativeName"), str)
                    or not certificate["subjectAlternativeName"].strip()
                    or not isinstance(verified_timestamps, list) or not verified_timestamps
                    or not all(valid_timestamp_record(item) for item in verified_timestamps)
                    or not isinstance(payload, str)
                    or payload_type != "application/vnd.in-toto+json"):
                raise ValueError
            statement = json.loads(base64.b64decode(payload, validate=True))
            verified_statement = verification.get("statement")
            if not isinstance(statement, dict) or not isinstance(verified_statement, dict):
                raise TypeError
        except (binascii.Error, json.JSONDecodeError, TypeError, ValueError):
            raise ReleaseError(
                "Native release verification returned malformed or incomplete evidence"
            ) from None

        expected_purl = f"pkg:github/{expected_repository}@{expected_tag}"
        def validate_statement(candidate: dict[str, Any]) -> None:
            predicate_type = candidate.get("predicateType")
            predicate = candidate.get("predicate")
            subjects = candidate.get("subject")
            supported_predicate_types = {
                "https://in-toto.io/attestation/release/v0.1",
                "https://in-toto.io/attestation/release/v0.2",
            }
            if (not isinstance(predicate_type, str)
                    or predicate_type not in supported_predicate_types
                    or candidate.get("_type") != "https://in-toto.io/Statement/v1"
                    or not isinstance(predicate, dict)
                    or not isinstance(subjects, list) or not subjects):
                raise ReleaseError("Native release verification returned contradictory evidence")

            if predicate_type == "https://in-toto.io/attestation/release/v0.2":
                release_id_field = "databaseId"
            elif "databaseId" in predicate:
                # Current GitHub v0.1 uses releaseId for the stable repository ID.
                release_id_field = "databaseId"
            else:
                # Accept the legacy v0.1 field only when the release-specific ID
                # field introduced for current statements is absent.
                release_id_field = "releaseId"

            if (predicate.get("repository") != expected_repository
                    or predicate.get(release_id_field) != str(expected_release_id)
                    or predicate.get("tag") != expected_tag
                    or predicate.get("purl") != expected_purl):
                raise ReleaseError(
                    "Native release verification evidence does not match the expected release identity"
                )

            release_subjects = []
            for subject in subjects:
                digest = subject.get("digest") if isinstance(subject, dict) else None
                if not isinstance(subject, dict) or not isinstance(digest, dict):
                    raise ReleaseError("Native release verification returned contradictory evidence")
                if subject.get('uri') == expected_purl:
                    release_subjects.append(subject)
            if len(release_subjects) != 1:
                raise ReleaseError("Native release verification evidence does not match the expected target")
            target_digest = release_subjects[0]["digest"].get("sha1")
            if (not isinstance(target_digest, str) or not SHA.fullmatch(target_digest)
                    or target_digest != expected_sha):
                raise ReleaseError("Native release verification evidence does not match the expected target")

        # gh release verify remains the cryptographic boundary. Check both its
        # parsed result and the signed bundle payload against the release identity.
        validate_statement(statement)
        validate_statement(verified_statement)

    @staticmethod
    def _is_exact_missing_attestation(result: subprocess.CompletedProcess[str],
                                      tag: str, target_sha: str) -> bool:
        diagnostic = f"no attestations for tag {tag} (sha1:{target_sha})"
        return (result.returncode == 1 and result.stdout == ""
                and result.stderr in {diagnostic, diagnostic + "\n"})

    def verify_native_attestation(
        self,
        release_id: int,
        tag: str,
        target_sha: str,
        source_sha: str,
        *,
        retry_availability: bool = False,
        timeout_recovery: str | None = None,
        preparation_pr: int | None = None,
        check_run_id: int | None = None,
    ) -> str:
        """Use gh's native verifier, retrying only its exact initial-gate diagnostic."""
        if Version.from_tag(tag) is None or not SHA.fullmatch(target_sha):
            raise ReleaseError("Native attestation verification needs an exact final tag and full target SHA")
        if not SHA.fullmatch(source_sha):
            raise ReleaseError("Native attestation verification needs the full preparation source SHA")
        if type(release_id) is not int or release_id < 1:
            raise ReleaseError("Native attestation verification needs the exact positive release ID")
        if retry_availability and timeout_recovery not in {"publish", "reconcile"}:
            raise ReleaseError("Native attestation retry needs its authorized recovery route")
        if not retry_availability and timeout_recovery is not None:
            raise ReleaseError("A native attestation recovery route requires availability retries")
        if (retry_availability and timeout_recovery == "reconcile"
                and (type(preparation_pr) is not int or preparation_pr < 1
                     or type(check_run_id) is not int or check_run_id < 1)):
            raise ReleaseError("D17 attestation retry needs the exact preparation PR and Check Run IDs")

        deadline = (time.monotonic() + ATTESTATION_AVAILABILITY_BUDGET
                    if retry_availability else None)
        attempts = 0
        retry_count = 0

        def availability_timeout() -> ReleaseError:
            if timeout_recovery == "reconcile":
                recovery = (
                    "Recover only with a fresh Owner-authorized D17 reconcile dispatch from trusted main using "
                    f"operation=reconcile, release_id={release_id}, tag={tag}, target_sha={target_sha}, "
                    f"preparation_pr={preparation_pr}, check_run_id={check_run_id}."
                )
            else:
                recovery = (
                    "Recover with a fresh Owner-authorized publish dispatch from trusted main using "
                    f"operation=publish, source_ref={source_sha}, version={tag[1:]}."
                )
            return ReleaseError(
                f"Native attestation verification exceeded its five-minute availability budget for "
                f"{self.repository} tag {tag} target {target_sha} after {attempts} attempts; "
                f"{retry_count} exact retry-eligible diagnostic(s) were observed. That diagnostic "
                "may conceal retrieval failures and does not prove attestation absence. The published "
                f"release remains intact and catalog promotion was not performed. {recovery} "
                "A workflow job rerun is not recovery."
            )

        while True:
            remaining = deadline - time.monotonic() if deadline is not None else None
            if remaining is not None and remaining <= 0:
                raise availability_timeout()
            command_timeout = (min(NATIVE_VERIFY_COMMAND_TIMEOUT, remaining)
                               if remaining is not None else NATIVE_VERIFY_COMMAND_TIMEOUT)
            attempts += 1
            try:
                result = self._command_result(
                    "release", "verify", tag, "--repo", self.repository,
                    "--format", "json", token="github", timeout=command_timeout,
                    check=False,
                )
            except subprocess.TimeoutExpired:
                if deadline is not None and time.monotonic() >= deadline:
                    raise availability_timeout() from None
                raise ReleaseError(
                    f"Native gh release verification exceeded its {command_timeout:g}-second command timeout "
                    f"for {self.repository} tag {tag} target {target_sha}"
                ) from None
            except UnicodeError:
                raise ReleaseError(
                    f"Native gh release verification returned malformed text output for "
                    f"{self.repository} tag {tag} target {target_sha}"
                ) from None
            except OSError:
                raise ReleaseError(
                    f"Unable to start native gh release verification for {self.repository} "
                    f"tag {tag} target {target_sha}"
                ) from None
            if not isinstance(result, subprocess.CompletedProcess):
                raise ReleaseError("Native gh release verification returned an invalid process result")
            if result.returncode == 0:
                if deadline is not None and time.monotonic() >= deadline:
                    raise availability_timeout()
                self._validate_native_attestation_evidence(
                    result.stdout, self.repository, release_id, tag, target_sha,
                )
                summary = f"gh release verify passed for {self.repository} {tag} at {target_sha}"
                if retry_count:
                    summary += (
                        f" after {retry_count} retry-eligible diagnostic(s); the diagnostic does not "
                        "establish the underlying cause"
                    )
                if deadline is not None and time.monotonic() >= deadline:
                    raise availability_timeout()
                return summary

            if self._is_exact_missing_attestation(result, tag, target_sha):
                if deadline is None:
                    raise ReleaseError(
                        f"Native verification returned the exact missing-attestation diagnostic at a "
                        f"single-attempt gate for {self.repository} tag {tag} target {target_sha}; "
                        "no availability retry is permitted at this gate. The diagnostic does not "
                        "establish the underlying cause."
                    )
                retry_count += 1
                print(
                    f"Native attestation check {attempts} for {self.repository} tag {tag} target "
                    f"{target_sha} returned the exact retry-eligible CLI diagnostic. Its underlying "
                    "cause is unknown; retrying within the bounded availability window.",
                    file=sys.stderr,
                )
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise availability_timeout()
                time.sleep(min(ATTESTATION_RETRY_INTERVAL, remaining))
                if time.monotonic() >= deadline:
                    raise availability_timeout()
                continue

            raise ReleaseError(
                f"Native attestation verification failed for {self.repository} tag {tag} target "
                f"{target_sha} (exit status {result.returncode}); the result did not match the "
                "exact retry-eligible diagnostic"
            )


CI_CONTEXT = "Node 26.x / Release candidate validation"
SANDBOX = None


def ci_identity(repository):
    if repository == SANDBOX:
        return "qualification-required-ci", "Qualification CI", ".github/workflows/qualification-ci.yml"
    return CI_CONTEXT, "CI", ".github/workflows/ci.yml"



BASELINE = "f11fd839354468b545db82606eb8a7d863916880"
CHECK_NAME = "Native Skill release qualification"
PROMOTION_MARKER = "Catalog qualification: "


def _digest(text: str) -> str:
    return hashlib.sha256(text.replace("\r\n", "\n").strip().encode()).hexdigest()


def _seal(body: str) -> str:
    return "Release evidence SHA-256: " + _digest(body)


def _ci_evidence(github, checks, required, head, *, retained, candidate=False):
    """Check each surviving run, job and GitHub Actions check independently."""
    validate_required_checks(checks, required)
    context, workflow, workflow_path = ci_identity(github.repository)
    if sorted(c["name"] for c in checks) != sorted(required) or context not in required:
        raise ReleaseError("Wrong required contexts for native qualification")
    repo = github.repository
    for check in checks:
        match = re.fullmatch(re.escape(_run_url(repo, "")) + r"([1-9]\d*)/job/([1-9]\d*)",
                             check["link"])
        if not match or check["workflow"] != workflow:
            raise ReleaseError("CI evidence must identify an exact repository run and job")
        run_id, job_id = map(int, match.groups())
        common = {"head_sha": head, "status": "completed", "conclusion": "success"}
        for path, fields in (
            (f"actions/runs/{run_id}", {"id": run_id, "event": "pull_request",
                                        "path": workflow_path}),
            (f"actions/jobs/{job_id}", {"id": job_id, "run_id": run_id, "name": check["name"]}),
            (f"check-runs/{job_id}", {"id": job_id, "name": check["name"]}),
        ):
            row = github.api(f"/repos/{repo}/{path}", token="github", check=not retained)
            if row is None and retained:
                continue
            if not isinstance(row, dict) or any(row.get(k) != v for k, v in {**common, **fields}.items()):
                raise ReleaseError(f"Contradictory native CI evidence at {path}")
            if path.startswith("actions/") and row.get("run_attempt") != 1:
                raise ReleaseError("CI attempt differs from the accepted original")
            if path.startswith("check-runs/"):
                app = row.get("app")
                if not isinstance(app, dict) or app.get("slug") != "github-actions":
                    raise ReleaseError("Required check was not authored by GitHub Actions")
            if path.startswith("actions/jobs/") and check["name"] == context:
                names = ["Verify revision and check committed diff"]
                if candidate:
                    names.append("Validate exact release candidate")
                steps = row.get("steps", [])
                if any([s["conclusion"] for s in steps if s["name"] == n] != ["success"] for n in names):
                    raise ReleaseError("Required integration or candidate validation step did not pass")


def _commit_checks(github, sha, *, created_id=None):
    """Wait only for a known POST result missing from a complete commit listing."""
    path = f"/repos/{github.repository}/commits/{sha}/check-runs?filter=all&per_page=100"
    for delay in (0, 1, 2):
        if delay:
            time.sleep(delay)
        result = github.api(path, token="github")
        rows = result.get("check_runs") if isinstance(result, dict) else None
        if (not isinstance(rows, list) or result.get("total_count") != len(rows)
                or any(not isinstance(row, dict) or type(row.get("id")) is not int for row in rows)):
            raise ReleaseError("Incomplete commit Check Run history")
        if created_id is None:
            return rows
        count = sum(row["id"] == created_id for row in rows)
        if count == 1:
            return rows
        if count > 1:
            raise ReleaseError("Duplicate App Check Run ID in commit history")
    raise ReleaseError(f"New App Check Run {created_id} was not visible on its commit")


def _read_app_check(github, sha, check_id, retained, created):
    """A fresh check may be visible by commit before its individual GET resolves."""
    if type(check_id) is not int or check_id <= 0:
        raise ReleaseError("Invalid App Check Run ID")
    try:
        return github.api(f"/repos/{github.repository}/check-runs/{check_id}",
                          token="github", check=not retained)
    except GitHubAPIError as error:
        if retained or not created or error.status != 404:
            raise
        print(f"{error}. Verifying the new ID through the commit listing.", file=sys.stderr)
    rows = _commit_checks(github, sha, created_id=check_id)
    return next(row for row in rows if row["id"] == check_id)


def _app_check(github, record, retained, *, created=False):
    run = record["operation_run_id"]
    check_id = int(record["preparation_check_run"])
    check = _read_app_check(github, record["candidate_sha"], check_id, retained, created)
    if check is None and retained:
        return
    app_id = os.environ.get("RELEASE_APP_ID", "")
    if not app_id.isdigit():
        raise ReleaseError("Release App identity is unavailable or malformed")
    if (not isinstance(check, dict) or check.get("id") != check_id
            or check.get("name") != CHECK_NAME or check.get("head_sha") != record["candidate_sha"]
            or _check_app_id(check) != int(app_id)
            or check.get("status") != "completed" or check.get("conclusion") != "success"
            or check.get("details_url") != _run_url(github.repository, run)
            or check.get("external_id") != f"release-preparation:{run}:{record['version']}:{record['bridge_sha']}"):
        raise ReleaseError("Contradictory App candidate Check Run")


def _accepted_review(git, github, pr, base, head, tree):
    """Read the existing Orchestrator disposition for this exact integration."""
    repo = github.repository
    number = pr["number"]
    if pr.get("merged_by", {}).get("id") != OWNER_ID:
        raise ReleaseError("Missing Owner merge authorization for substantive source")
    # The Orchestrator publishes this line with its normal readiness report.
    # A later edit cannot establish a missing pre-merge acceptance.
    matches = []
    page = 1
    while True:
        comments = github.api(f"/repos/{repo}/issues/{number}/comments?per_page=100&page={page}",
                              token="github")
        if not isinstance(comments, list):
            raise ReleaseError("Missing Orchestrator readiness records")
        for comment in comments:
            if (comment["user"]["id"] != OWNER_ID
                    or comment["issue_url"] != f"https://api.github.com/repos/{repo}/issues/{number}"):
                continue
            for line in (comment.get("body") or "").splitlines():
                if not line.startswith("Accepted integration: "):
                    continue
                evidence = _decode_json(line.removeprefix("Accepted integration: ").encode(),
                                        "Orchestrator readiness")
                if evidence.get("head") == head and evidence.get("base") == base:
                    matches.append((comment, evidence))
        if len(comments) < 100:
            break
        page += 1
    if len(matches) != 1:
        raise ReleaseError("Missing or ambiguous Orchestrator readiness for the exact PR")
    comment, evidence = matches[0]
    if (not comment["created_at"] <= comment["updated_at"] <= pr["merged_at"]
            or evidence.get("tree") != tree or evidence.get("independent_review") != "accepted"
            or evidence.get("orchestrator_inspection") != "accepted"
            or evidence.get("required_ci") != "passed" or not evidence.get("checks")
            or evidence.get("verdict") != "READY"):
        raise ReleaseError("Readiness does not establish the checked integration tree")
    return {"acceptance": f"issuecomment-{comment['id']}:{_digest(comment['body'])}",
            "checks": evidence["checks"],
            "compatibility": evidence.get("compatibility"),
            "affected_hosts": evidence.get("affected_hosts", []),
            "compatibility_reference": evidence.get("compatibility_reference"),
            "substantive_tree": tree}


def _source_pr(git, github, sha):
    repo = github.repository
    associated = github.api(f"/repos/{repo}/commits/{sha}/pulls", token="github")
    matches = [pr for pr in associated if pr.get("merge_commit_sha") == sha and pr.get("merged_at")
               and pr["base"]["ref"] == "main"]
    if len(matches) != 1:
        raise ReleaseError("Missing unique main integration PR for selected first-parent commit")
    pr = github.api(f"/repos/{repo}/pulls/{matches[0]['number']}", token="github")
    parents = git.parents(sha)
    if (len(parents) != 2 or pr["base"]["ref"] != "main" or pr["merge_commit_sha"] != sha
            or not pr["merged_at"] or pr["state"] != "closed"
            or pr["head"]["sha"] != parents[1] or git.tree(sha) != git.tree(parents[1])
            or not git.is_ancestor(parents[0], parents[1])):
        raise ReleaseError("Source merge does not preserve the reviewed up-to-date head tree")
    return (pr, *parents)


def _review_timestamp(value: Any, label: str) -> datetime:
    if not isinstance(value, str):
        raise ReleaseError(f"Source {label} timestamp is unavailable")
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as error:
        raise ReleaseError(f"Source {label} timestamp is invalid") from error
    if parsed.tzinfo is None:
        raise ReleaseError(f"Source {label} timestamp has no timezone")
    return parsed.astimezone(timezone.utc)


def _validate_source_review_snapshot(pr, head: str, review: Any) -> dict[str, Any]:
    """Bind one submitted approval to the merged head, author, and merge time."""
    fields = {"id", "user_id", "state", "commit_id", "submitted_at"}
    author = pr.get("user")
    merged_by = pr.get("merged_by")
    if (not isinstance(author, dict) or type(author.get("id")) is not int
            or author["id"] <= 0 or not isinstance(merged_by, dict)
            or merged_by.get("id") != OWNER_ID
            or not isinstance(review, dict) or set(review) != fields
            or type(review["id"]) is not int or review["id"] <= 0
            or type(review["user_id"]) is not int or review["user_id"] <= 0
            or review["user_id"] == author["id"]
            or review["state"] != "APPROVED"
            or review["commit_id"] != head or not SHA.fullmatch(review["commit_id"])):
        raise ReleaseError("Source approval does not identify an independent review of the merged head")
    submitted = _review_timestamp(review["submitted_at"], "review")
    merged = _review_timestamp(pr.get("merged_at"), "merge")
    if submitted > merged:
        raise ReleaseError("Source approval was submitted after the merge")
    return dict(review)


def _approved_source_review(pr, head: str, reviews: list[dict[str, Any]]) -> dict[str, Any]:
    """Select the latest valid native approval for the exact merged head."""
    author = pr.get("user")
    if not isinstance(author, dict) or type(author.get("id")) is not int or author["id"] <= 0:
        raise ReleaseError("Source pull request does not identify its author")
    merged = _review_timestamp(pr.get("merged_at"), "merge")
    latest: dict[int, tuple[datetime, dict[str, Any]]] = {}
    states = {"APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED"}
    for item in reviews:
        state = item.get("state")
        if state == "PENDING":
            continue
        user = item.get("user")
        if (state not in states or not isinstance(user, dict)
                or type(user.get("id")) is not int or user["id"] <= 0
                or type(item.get("id")) is not int or item["id"] <= 0
                or not isinstance(item.get("commit_id"), str)
                or not SHA.fullmatch(item["commit_id"])):
            raise ReleaseError("GitHub returned malformed submitted source review evidence")
        submitted = _review_timestamp(item.get("submitted_at"), "review")
        if submitted > merged:
            continue
        normalized = {
            "id": item["id"],
            "user_id": user["id"],
            "state": state,
            "commit_id": item["commit_id"],
            "submitted_at": item["submitted_at"],
        }
        prior = latest.get(user["id"])
        if prior is None or (submitted, item["id"]) > (prior[0], prior[1]["id"]):
            latest[user["id"]] = (submitted, normalized)
    eligible = [review for _, review in latest.values()
                if review["user_id"] != author["id"]
                and review["state"] == "APPROVED"
                and review["commit_id"] == head]
    if not eligible:
        raise ReleaseError("No independent approval covers the exact merged source head")
    selected = max(eligible, key=lambda review: (_review_timestamp(review["submitted_at"], "review"),
                                                  review["id"]))
    return _validate_source_review_snapshot(pr, head, selected)


def _verify_source_eligibility(git, github, source_sha, main_sha, required, *,
                               legacy_record: bool = False,
                               source_provenance: dict[str, Any] | None = None,
                               source_schema: str = "4"):
    """Verify protected source merges and their native check evidence."""
    if legacy_record:
        source_schema = "1"
    if source_schema not in ("1", "2", "3", "4"):
        raise ReleaseError("Source evidence has an unsupported record schema")
    if not git.first_parent_contains(source_sha, main_sha):
        raise ReleaseError("Selected source is not on authenticated main's first-parent history")
    rulesets = None if source_schema == "1" else github.rulesets()
    sha = source_sha
    selected = None
    source_review = None
    while True:
        pr, base, head = _source_pr(git, github, sha)
        tree = git.tree(sha)
        if source_schema != "1":
            if rulesets is None:
                raise ReleaseError("Effective main protection is unavailable for source verification")
            required_at_merge = validate_protection(
                rulesets, "main", "main", merged_at=pr["merged_at"],
                require_no_bypass_actors=(source_schema == "4" or
                                          (source_provenance is not None
                                           and "rule_suite" not in source_provenance)),
                require_native_approval=source_schema in ("2", "3"),
            )
            if required_at_merge != sorted(required):
                raise ReleaseError("Source merge used a different required CI set")
        mechanical = pr["user"]["login"] == os.environ["RELEASE_APP_SLUG"] + "[bot]"
        retained_checks = False
        if not mechanical:
            if source_schema == "1":
                acceptance = _accepted_review(git, github, pr, base, head, tree)
                checks = acceptance["checks"]
                retained_checks = True
            else:
                merged_by = pr.get("merged_by")
                if not isinstance(merged_by, dict) or merged_by.get("id") != OWNER_ID:
                    raise ReleaseError("Missing Owner merge authorization for substantive source")
                if source_provenance is not None:
                    provenance_fields = {
                        "pr", "merge_sha", "base_sha", "head_sha", "tree", "author_id",
                        "merged_by_id", "identity", "checks",
                    }
                    if source_schema in ("2", "3"):
                        provenance_fields.add("review")
                    if source_schema in ("3", "4"):
                        provenance_fields.add("rule_suite")
                    if set(source_provenance) != provenance_fields:
                        raise ReleaseError("Stored source provenance does not match its record schema")
                    expected_identity = f"pr:{pr['number']}:{sha}:{tree}"
                    recorded_review = source_provenance.get("review")
                    source_author = pr.get("user")
                    if (source_provenance.get("pr") != pr["number"]
                            or source_provenance.get("merge_sha") != sha
                            or source_provenance.get("base_sha") != base
                            or source_provenance.get("head_sha") != head
                            or source_provenance.get("tree") != tree
                            or not isinstance(source_author, dict)
                            or source_provenance.get("author_id") != source_author.get("id")
                            or source_provenance.get("merged_by_id") != OWNER_ID
                            or source_provenance.get("identity") != expected_identity
                            or not isinstance(source_provenance.get("checks"), list)):
                        raise ReleaseError("Stored source provenance does not match the exact integration")
                    if source_schema in ("2", "3"):
                        _validate_source_review_snapshot(pr, head, recorded_review)
                    rule_suite = None
                    if source_schema in ("3", "4"):
                        rule_suite = source_provenance["rule_suite"]
                        _validate_rule_suite_receipt(
                            rule_suite, repository=github.repository,
                            repository_id=_source_repository_id(github, pr),
                            before_sha=base, after_sha=sha, pr_number=pr["number"],
                            author_id=source_author["id"], review=recorded_review,
                            rulesets=rulesets, required=required,
                            expected_integration_id=(GITHUB_ACTIONS_INTEGRATION_ID
                                                     if source_schema == "4" else None),
                        )
                    checks = source_provenance["checks"]
                    retained_checks = True
                else:
                    checks = github.required_pr_checks(pr["number"], required)
                    recorded_review = None
                    if source_schema in ("2", "3"):
                        recorded_review = _approved_source_review(
                            pr, head, github.pull_request_reviews(pr["number"]),
                        )
                    rule_suite = None
                    if source_schema in ("3", "4"):
                        rule_suite = _capture_rule_suite(
                            github, rulesets, pr, base, sha, recorded_review, required,
                            expected_integration_id=(GITHUB_ACTIONS_INTEGRATION_ID
                                                     if source_schema == "4" else None),
                        )
                source_review = {
                    "pr": pr["number"],
                    "merge_sha": sha,
                    "base_sha": base,
                    "head_sha": head,
                    "tree": tree,
                    "author_id": pr["user"]["id"],
                    "merged_by_id": merged_by["id"],
                    "identity": f"pr:{pr['number']}:{sha}:{tree}",
                    "checks": checks,
                    "rule_suite": rule_suite,
                }
                if recorded_review is not None:
                    source_review["review"] = recorded_review
        else:
            body = pr["body"]
            if (pr.get("merged_by", {}).get("id") != 41898282
                    or _seal(body) not in git.run("log", "-1", "--format=%B", sha).splitlines()):
                raise ReleaseError("Missing protected mechanical merge evidence")
            if RECORD_START in body:
                record = parse_release_record(body)
                prepared = _prepared(record)
                if (record["bridge_sha"] != head or record["base_sha"] != base
                        or int(record["preparation_pr"]) != pr["number"]):
                    raise ReleaseError("Preparation source does not match its protected merge")
                validate_prepared_lineage(git, prepared, Version.parse(record["version"][1:]), github.repository)
                _app_check(github, record, True)
                _operation_evidence(github, record, True)
                checks = json.loads(record["qualification_evidence"])["prepared"]
            else:
                data = json.loads(body.split(PROMOTION_MARKER)[-1])
                version = Version.from_tag(data["tag"])
                expected = catalog_with_release(_load_catalog(git, base), github.repository, version, data["tag"])
                blob = (json.dumps(expected, indent=2, ensure_ascii=False) + "\n").encode()
                if (not version or data["head"] != head or data["base"] != base or data["tree"] != tree
                        or git.parents(head) != [base] or git.write_tree(base, {CATALOG: blob}) != tree
                        or data["target"] != github.resolve_tag(data["tag"])):
                    raise ReleaseError("Catalog merge exceeds its mechanical authorization")
                native = github.release(data["release_id"])
                validate_release_record({**native, "resolved_target_sha": data["target"]},
                                        release_id=data["release_id"], tag=data["tag"], target_sha=data["target"])
                _publication_evidence(github, data)
                checks = data["checks"]
        _ci_evidence(github, checks, required, head, retained=retained_checks or mechanical,
                     candidate=mechanical and RECORD_START in pr["body"])
        if selected is None:
            selected = {**pr, "checked_tree": tree}, checks
        if not mechanical:
            selected[0]["substantive_tree"] = tree
            if source_schema == "1":
                selected[0]["acceptance"] = acceptance["acceptance"]
                selected[0]["compatibility"] = acceptance["compatibility"]
                selected[0]["compatibility_reference"] = acceptance.get("compatibility_reference")
                selected[0]["affected_hosts"] = acceptance.get("affected_hosts", [])
            else:
                if source_review is None:
                    raise ReleaseError("Native source evidence was not retained")
                selected[0]["source_mode"] = "protected-main"
                selected[0]["substantive_pr"] = source_review["pr"]
                selected[0]["substantive_merge_sha"] = source_review["merge_sha"]
                selected[0]["substantive_base_sha"] = source_review["base_sha"]
                selected[0]["substantive_head_sha"] = source_review["head_sha"]
                selected[0]["author_id"] = source_review["author_id"]
                selected[0]["merged_by_id"] = source_review["merged_by_id"]
                if "review" in source_review:
                    selected[0]["source_review"] = source_review["review"]
                selected[0]["source_identity"] = source_review["identity"]
                selected[0]["substantive_checks"] = source_review["checks"]
                selected[0]["substantive_rule_suite"] = source_review["rule_suite"]
            return selected
        sha = base


PUBLICATION_CHECK = "Native Skill publication authorization"


def _check_app_id(check):
    """Return the creating App id, or None when the listing does not carry one.

    The Checks API documents the check-run app field as an object, but real
    responses can omit it or return it null, and a malformed listing must not
    raise while state is inspected. A check without a well-formed App id is
    never treated as release App evidence; the fail-closed gates reject it.
    """
    app = check.get("app") if isinstance(check, dict) else None
    if not isinstance(app, dict):
        return None
    app_id = app.get("id")
    return app_id if type(app_id) is int else None


def _configured_release_app_id() -> int:
    """Return the configured positive numeric ID for the release App."""
    value = os.environ.get("RELEASE_APP_ID", "")
    if not re.fullmatch(r"[0-9]+", value) or int(value) <= 0:
        raise ReleaseError("Catalog evidence needs a positive public release App ID")
    return int(value)

def _publication_key(data):
    return f"publish:{data['release_id']}:{data['tag']}:{data['target']}:"


def _verify_publication_check(github, data, actor, retained, *, created=False):
    check_id = actor["authorization_check"]
    check = _read_app_check(github, data["target"], check_id, retained, created)
    if check is None and retained:
        return
    run_id = actor["run_id"]
    if (check["id"] != check_id or check["head_sha"] != data["target"]
            or check["name"] != PUBLICATION_CHECK
            or _check_app_id(check) != int(os.environ["RELEASE_APP_ID"])
            or check["status"] != "completed" or check["conclusion"] != "success"
            or check["external_id"] != _publication_key(data) + run_id + ":" + actor["controller_sha"]
            or check["details_url"] != _run_url(github.repository, run_id)):
        raise ReleaseError("Invalid App publication authorization")


def _publication_checks(github, data):
    return [c for c in _commit_checks(github, data["target"])
            if c.get("name") == PUBLICATION_CHECK
            and _check_app_id(c) == int(os.environ["RELEASE_APP_ID"])
            and (c.get("external_id") or "").startswith(_publication_key(data))]


def _original_publication(github, data):
    """Recover the dispatch from independent App evidence, even for a draft prepared earlier."""
    checks = _publication_checks(github, data)
    if len(checks) != 1:
        raise ReleaseError("Missing or ambiguous original publication authorization")
    check, = checks
    run_id, sha = check["external_id"].removeprefix(_publication_key(data)).split(":")
    if not run_id.isdigit() or not SHA.fullmatch(sha):
        raise ReleaseError("Invalid original publication dispatch")
    actor = {"route": "GITHUB_TOKEN controller", "run_id": run_id, "controller_sha": sha,
             "id": OWNER_ID, "triggering_actor_id": OWNER_ID, "run_attempt": 1,
             "authorization_check": check["id"]}
    _publication_evidence(github, {**data, "publication": actor}, retained=False)
    return actor


def _verify_relay(github, data, run_id, retained):
    run = github.api(f"/repos/{github.repository}/actions/runs/{run_id}",
                     token="github", check=not retained)
    if run is None and retained:
        return
    authorize_owner_run(run, run_id, "1", "refs/heads/main")
    if (run["path"] != ".github/workflows/release-event-relay.yml"
            or run["conclusion"] != "success" or run["event"] != "release"
            or run["head_repository"]["full_name"] != github.repository
            or run["head_sha"] != data["target"] or run["head_branch"] != data["tag"]
            or run["display_title"] != f"release-id={data['release_id']} tag={data['tag']}"):
        raise ReleaseError("Contradictory publication relay evidence")


def _publication_evidence(github, data, retained=True, *, created=False):
    actor = data["publication"]
    if (actor["id"] != OWNER_ID or actor["triggering_actor_id"] != OWNER_ID
            or actor["run_attempt"] != 1):
        raise ReleaseError("Missing original publication authority")
    if actor["route"] not in ("release-event", "D17 Owner dispatch", "GITHUB_TOKEN controller", "promotion recovery"):
        raise ReleaseError("Unknown publication authority")
    relay = actor["route"] == "release-event"
    if relay:
        controller_id = actor["controller_run_id"]
        controller = github.api(f"/repos/{github.repository}/actions/runs/{controller_id}",
                                token="github", check=not retained)
        if controller is not None:
            authorize_owner_run(controller, str(controller_id), "1", "refs/heads/main")
            if (controller["event"] != "workflow_run" or controller["head_branch"] != "main"
                    or controller["head_sha"] != actor["controller_sha"]
                    or controller["path"] != ".github/workflows/native-skill-release-controller.yml"):
                raise ReleaseError("Contradictory release-event controller record")
        _verify_relay(github, data, actor["relay_run_id"], retained)
        return
    if actor["route"] == "promotion recovery":
        if actor["prior_relay"] is not None:
            if actor["original_authorization"] is not None:
                raise ReleaseError("Conflicting publication recovery routes")
            _verify_relay(github, data, actor["prior_relay"], retained)
        else:
            original = actor["original_authorization"]
            if not original or original.get("route") != "GITHUB_TOKEN controller":
                raise ReleaseError("Missing original automated authorization")
            _publication_evidence(github, {**data, "publication": original}, retained)
    if actor["route"] == "GITHUB_TOKEN controller":
        _verify_publication_check(github, data, actor, retained, created=created)
    title = "Native Skill release publish"
    if actor["route"] == "D17 Owner dispatch":
        title = (f"Native Skill release reconcile {data['release_id']} {data['tag']} {data['target']} "
                 f"{actor['preparation_pr']} {actor['preparation_check']}")
        if (str(actor["preparation_pr"]) != str(data.get("preparation_pr"))
                or str(actor["preparation_check"]) != str(data.get("preparation_check"))):
            raise ReleaseError("D17 preparation identity is inconsistent")
    if "catalog_dispatch" in data:
        # An open catalog PR can outlive the D17 run that qualified its head.
        # Only the fresh dispatch ID may differ on this unchanged base.
        prior = data["catalog_dispatch"]
        if (actor["route"] != "D17 Owner dispatch" or prior["run_id"] == actor["run_id"]
                or prior != {**actor, "run_id": prior["run_id"]}):
            raise ReleaseError("D17 recovery conflicts with the catalog dispatch")
        original = dict(data, publication=prior)
        del original["catalog_dispatch"]
        _publication_evidence(github, original, retained)
    run_id = actor["run_id"]
    run = github.api(f"/repos/{github.repository}/actions/runs/{run_id}",
                     token="github", check=not retained)
    if run is None and retained:
        return
    validate_recorded_owner_dispatch(run, run_id, "1")
    if run["head_sha"] != actor["controller_sha"] or run["display_title"] != title:
        raise ReleaseError("Contradictory publication controller identity")


def _operation_evidence(github, record, retained):
    run_id = record["operation_run_id"]
    run = github.api(f"/repos/{github.repository}/actions/runs/{run_id}",
                     token="github", check=not retained)
    if run is None and retained:
        return
    validate_recorded_owner_dispatch(run, run_id, record["operation_run_attempt"])
    if run.get("head_sha") != record["operation_workflow_sha"]:
        raise ReleaseError("Preparation controller SHA conflicts with accepted evidence")


def _prepared(record):
    return PreparedRevision(*(record[k] for k in (
        "source_sha", "source_tree", "candidate_sha", "candidate_tree",
        "bridge_sha", "bridge_tree", "base_sha", "base_tree")),
        None if record["previous_tag"] == "none" else record["previous_tag"])


def _load_catalog(git: GitRepository, main_sha: str) -> dict[str, Any]:
    """Load one unambiguous catalog object for introduction and promotion checks."""
    parsed = _decode_json_without_duplicates(
        git.show(main_sha, CATALOG), "OpenAI/Codex catalog",
    )
    if not isinstance(parsed, dict):
        raise ReleaseError("OpenAI/Codex catalog must be a JSON object")
    return parsed


def _catalog_tag(catalog: dict[str, Any]) -> str | None:
    plugins = catalog.get("plugins")
    if not isinstance(plugins, list):
        raise ReleaseError("OpenAI/Codex catalog is malformed")
    matches = [entry for entry in plugins if isinstance(entry, dict)
               and entry.get("name") == "gpt-repo-mcp"]
    if len(matches) > 1:
        raise ReleaseError("OpenAI/Codex catalog has duplicate plugin entries")
    if not matches:
        return None
    source = matches[0].get("source")
    if not isinstance(source, dict):
        raise ReleaseError("Current catalog entry has no immutable release source")
    tag = source.get("ref")
    if not isinstance(tag, str):
        raise ReleaseError("Current catalog entry has no immutable release tag")
    return tag


def _version_floor(git: GitRepository, github: GitHub, source_sha: str,
                   main_sha: str, catalog: dict[str, Any]) -> Version:
    versions: list[Version] = []
    for commit in (source_sha, main_sha):
        manifest = _decode_json_object_without_duplicates(
            git.show(commit, f"{PACKAGE}/plugin.json"), "Plugin manifest",
        )
        versions.append(Version.parse(manifest.get("version", "")))
    tag = _catalog_tag(catalog)
    if tag:
        version = Version.from_tag(tag)
        if version is None:
            raise ReleaseError("Current production catalog tag is not a final SemVer release")
        versions.append(version)
    for release in github.list_releases():
        version = Version.from_tag(str(release.get("tag_name", "")))
        if version:
            versions.append(version)
    for existing, _ in git.tags():
        version = Version.from_tag(existing)
        if version:
            versions.append(version)
    return max(versions)


def _run_url(repository: str, run_id: str) -> str:
    return f"https://github.com/{repository}/actions/runs/{run_id}"


def _prepare_pr_body(prepared: PreparedRevision, version: Version, source_pr: int,
                     operation: str, previous_tag: str | None) -> str:
    return "\n".join((
        "Automated native Skill release preparation.",
        "",
        "This PR contains only the deterministic package version and immutable documentation-reference update.",
        "The release tag will point to the separately recorded candidate commit; this bridge keeps current main content.",
        "",
        f"- Operation: `{operation}`",
        f"- Version: `v{version}`",
        f"- Selected source: `{prepared.source_sha}` ({prepared.source_tree})",
        f"- Source integration PR: #{source_pr}",
        f"- Release candidate: `{prepared.candidate_sha}` ({prepared.candidate_tree})",
        f"- Bridge: `{prepared.bridge_sha}` ({prepared.bridge_tree})",
        f"- Protected base: `{prepared.base_sha}` ({prepared.base_tree})",
        f"- Previous applicable SemVer tag: `{previous_tag or 'none'}`",
        "- The qualification record identifies the applicable host evidence.",
    ))


def _promotion_pr_body(record: dict[str, str], release: dict[str, Any],
                       attestation: str) -> str:
    release_author = (release.get("author") or {}).get("login", "unknown")
    publication_actor = release.get("publication_actor") or {}
    if publication_actor.get("route") == "release-event":
        actor_line = (
            f"- Publication event actor: `{publication_actor.get('login', 'unknown')}` "
            f"(ID `{publication_actor.get('id', 'unobserved')}`), relay run `"
            f"{publication_actor.get('relay_run_id', 'not observed')}`."
        )
    elif publication_actor.get("route") == "promotion recovery":
        actor_line = f"- Promotion recovery by Owner dispatch {publication_actor['run_id']}. No new publication."
    elif publication_actor.get("route") == "D17 Owner dispatch":
        actor_line = (
            "- Publication route: `D17 Owner dispatch`; original UI publisher not observed; "
            f"reconciliation run `{publication_actor.get('run_id', 'not recorded')}`."
        )
    else:
        actor_line = (
            f"- Publication route: `{publication_actor.get('route', 'GITHUB_TOKEN controller')}`; "
            f"publishing Owner dispatch `{publication_actor.get('run_id', 'not recorded')}` "
            f"(actor ID `{publication_actor.get('id', 'unobserved')}`)."
        )
    return "\n".join((
        "Automated OpenAI/Codex catalog promotion for a verified immutable native release.",
        "",
        f"- Release: `{record['version']}` (ID `{release['id']}`)",
        f"- Target candidate: `{record['candidate_sha']}` / tree `{record['candidate_tree']}`",
        f"- Selected source: `{record['source_sha']}` / tree `{record['source_tree']}`",
        f"- Preparation PR: #{record['preparation_pr']}; qualification Check Run `{record['preparation_check_run']}`",
        f"- Release author: `{release_author}`",
        actor_line,
        f"- Native attestation: {attestation}",
        f"- Previous applicable tag: `{record['previous_tag']}`",
        f"- Compatibility disposition: `{record['compatibility']}`",
        "- Claude catalog: unchanged.",
        "",
        "This PR changes only `.agents/plugins/marketplace.json`. The controller rechecks source ancestry, release identity, immutable status, attestation, catalog state, and required CI before protected merge.",
    ))


class ReleaseController:
    """Coordinate preparation, native publication verification, and catalog promotion."""

    def __init__(self, root: Path, repository: str, runner: CommandRunner | None = None):
        self.runner = runner or CommandRunner()
        self.git = GitRepository(root, self.runner)
        self.github = GitHub(repository, self.runner)
        self.repository = repository
        self.owner, self.repo = repository.split("/", 1)

    def authorize_dispatch(self) -> dict[str, Any]:
        run_id = os.environ.get("GITHUB_RUN_ID", "")
        attempt = os.environ.get("GITHUB_RUN_ATTEMPT", "")
        if not run_id.isdigit() or not attempt.isdigit():
            raise ReleaseError("Workflow run identity is unavailable")
        run = self.github.current_run(run_id)
        authorize_owner_run(run, run_id, attempt, os.environ.get("GITHUB_REF", ""))
        if run.get("event") != "workflow_dispatch" or run.get("head_branch") != "main":
            raise ReleaseError("This controller operation requires a direct Owner dispatch")
        expected_path = ".github/workflows/native-skill-release-controller.yml"
        expected_ref = f"{self.repository}/{expected_path}@refs/heads/main"
        if (run.get("path") != expected_path
                or run.get("head_sha") != os.environ.get("GITHUB_WORKFLOW_SHA")
                or os.environ.get("GITHUB_WORKFLOW_REF") != expected_ref):
            raise ReleaseError("Release dispatch did not execute the trusted controller from main")
        return run

    def preflight(self) -> tuple[str, list[str]]:
        if os.environ.get("GITHUB_REF") != "refs/heads/main":
            raise ReleaseError("Release controller must execute from main")
        current = self.github.api(f"/repos/{self.repository}/branches/main", token="github")
        main_sha = current.get("commit", {}).get("sha") if isinstance(current, dict) else None
        if not isinstance(main_sha, str) or not SHA.fullmatch(main_sha):
            raise ReleaseError("Could not resolve the protected main commit")
        workflow_sha = os.environ.get("GITHUB_WORKFLOW_SHA", "")
        if workflow_sha != main_sha:
            raise ReleaseError("Trusted controller revision is stale relative to protected main")
        self.git.run("fetch", "origin", "+refs/heads/main:refs/remotes/origin/main", "--tags")
        local_main = self.git.resolve("refs/remotes/origin/main")
        if local_main != main_sha:
            raise ReleaseError("Checked-out main is stale; no release mutation was attempted")
        required = validate_protection(
            self.github.rulesets(), "main", "main",
            require_no_bypass_actors=True, require_native_approval=False,
        )
        if not self.github.immutable_releases_enabled():
            raise ReleaseError("Immutable releases are not enabled for this repository")
        if not self.github.workflow_token_defaults_are_read_only():
            raise ReleaseError("Repository Actions default token permissions are not read-only")
        app_id = os.environ.get("RELEASE_APP_ID", "")
        app_slug = os.environ.get("RELEASE_APP_SLUG", "")
        if not app_id.isdigit() or not re.fullmatch(r"[A-Za-z0-9-]+", app_slug):
            raise ReleaseError("Release App identity is unavailable or malformed")
        self.github.app_permissions()
        return main_sha, required

    def _require_workflow_parity(self, candidate_sha: str, main_sha: str) -> None:
        """Reject automated release mutations unsupported by the workflow token."""
        repository = self.github.api(f"/repos/{self.repository}", token="github")
        if (not isinstance(repository, dict) or repository.get("full_name") != self.repository
                or repository.get("default_branch") != "main"):
            raise ReleaseError("The authenticated repository default branch must be main")

        def workflow_entry(commit: str) -> str:
            if not SHA.fullmatch(commit):
                raise ReleaseError("Workflow parity requires an exact resolved commit")
            result = self.git.runner.run(
                ["git", "ls-tree", "--full-tree", "-z", commit, "--", ".github/workflows"],
                cwd=self.git.root, check=False,
            )
            if result.returncode:
                raise ReleaseError("Could not read workflow tree for release qualification")
            entry = result.stdout
            if not isinstance(entry, str) or (
                    entry != "" and not re.fullmatch(r"040000 tree [0-9a-f]{40}\t\.github/workflows\x00", entry)):
                raise ReleaseError("Malformed workflow tree entry for release qualification")
            return entry

        if workflow_entry(candidate_sha) != workflow_entry(main_sha):
            raise ReleaseError("Selected release workflow tree does not match the authenticated default main")

    def _refresh_preparation_base(self, prepared: PreparedRevision, version: Version,
                                  qualification_mode: str,
                                  stale_pr: dict[str, Any]) -> tuple[str, str | None]:
        """Refresh the main base and recheck the version floor before replacement."""
        current = self.github.api(f"/repos/{self.repository}/branches/main", token="github")
        main_sha = current.get("commit", {}).get("sha") if isinstance(current, dict) else None
        if not isinstance(main_sha, str) or not SHA.fullmatch(main_sha):
            raise ReleaseError("Could not resolve the updated protected main commit")
        self.git.run("fetch", "origin", "+refs/heads/main:refs/remotes/origin/main", "--tags")
        if self.git.resolve("refs/remotes/origin/main") != main_sha:
            self.github.close_pull_request(stale_pr["number"])
            raise ReleaseError("Protected main advanced while refreshing the preparation base")
        self._require_workflow_parity(prepared.candidate_sha, main_sha)
        floor = _version_floor(
            self.git, self.github, prepared.source_sha, main_sha,
            _load_catalog(self.git, main_sha),
        )
        if version <= floor:
            self.github.close_pull_request(stale_pr["number"])
            raise ReleaseError(
                f"Requested version v{version} is no longer newer than current v{floor}"
            )
        state = self._release_state_for_preparation(version, prepared, qualification_mode)
        return main_sha, self._previous(prepared.source_sha, state)

    def resolve_source(self, source_ref: str | None, main_sha: str) -> str:
        """Resolve a full SHA or branch name once, without checking out selected source."""
        if not source_ref or source_ref == "main":
            return main_sha
        if SHA.fullmatch(source_ref):
            return self.git.resolve(source_ref)
        branch = source_ref.removeprefix("refs/heads/")
        checked = self.git.run("check-ref-format", "--branch", branch, check=False)
        if not checked:
            raise ReleaseError("Selected source must be a branch name or full commit SHA")
        remote_ref = f"refs/remotes/origin/{branch}"
        self.git.run("fetch", "origin", f"+refs/heads/{branch}:{remote_ref}")
        return self.git.resolve(remote_ref)

    def prepare(self, version_text: str, source_ref: str | None,
                operation: str) -> dict[str, Any]:
        if operation not in {"draft", "publish"}:
            raise ReleaseError("Preparation operation must be draft or publish")
        run = self.authorize_dispatch()
        main_sha, required = self.preflight()
        source_sha = self.resolve_source(source_ref, main_sha)
        version = Version.parse(version_text)
        tag = f"v{version}"

        existing = self._release_by_tag(tag)
        if existing is not None and existing.get("draft") is False:
            if operation != "publish" or source_ref != source_sha:
                raise ReleaseError("Published recovery requires the original full source SHA and publish request")
            return self._resume_publication(existing, source_sha, tag, required, run)

        # Preparation transforms no workflow files; check the selected source before any recovery writes.
        self._require_workflow_parity(source_sha, main_sha)
        if existing is not None:
            try:
                record = parse_release_record(existing.get("body", ""))
            except ReleaseError:
                recovered = self._recover_preparation(version, source_sha, required, operation)
                if recovered is None:
                    raise ReleaseError("Existing release has no recoverable exact preparation record")
                draft, record = recovered
                if operation == "draft":
                    self._summary({"release_id": draft["id"], "tag": tag,
                                   "target_sha": record["candidate_sha"], "draft": True,
                                   "recovered": True})
                    return draft
                return self._publish_and_promote(draft, tag, record, required, run)
            if record["source_sha"] != source_sha or record["version"] != tag:
                raise ReleaseError("Existing version belongs to a different source or preparation")
            if not self._verify_preparation_record(
                record, int(record["preparation_pr"]),
                int(record["preparation_check_run"]), required, allow_durable_evidence=True,
            ):
                raise ReleaseError("Existing preparation evidence is incomplete or inconsistent")
            if existing.get("draft") is True:
                existing = self._create_or_resume_draft(
                    tag, record["candidate_sha"],
                    None if record["previous_tag"] == "none" else record["previous_tag"],
                    existing.get("body", ""),
                )
                if operation == "draft":
                    self._summary({"release_id": existing["id"], "tag": tag,
                                   "target_sha": record["candidate_sha"], "draft": True,
                                   "recovered": True})
                    return existing
                return self._publish_and_promote(existing, tag, record, required, run)
            raise ReleaseError("Existing release state conflicts with the requested operation")

        recovered = self._recover_preparation(version, source_sha, required, operation)
        if recovered is not None:
            draft, record = recovered
            if operation == "draft":
                self._summary({"release_id": draft["id"], "tag": tag,
                               "target_sha": record["candidate_sha"], "draft": True,
                               "recovered": True})
                return draft
            return self._publish_and_promote(draft, tag, record, required, run)

        source_pr, source_checks = _verify_source_eligibility(
            self.git, self.github, source_sha, main_sha, required, source_schema="4",
        )
        state = self._release_state(version)
        qualification_mode = "initial" if self._initial_release(state) else "predecessor"
        compatibility = self._compatibility(source_pr, source_sha, state)
        catalog = _load_catalog(self.git, main_sha)
        floor = _version_floor(self.git, self.github, source_sha, main_sha, catalog)
        if version <= floor:
            raise ReleaseError(f"Requested version v{version} must be newer than v{floor}")

        prepared = prepare_revisions(self.git, source_sha, main_sha, str(version), self.repository)
        if self._previous(source_sha, state) != prepared.previous_tag:
            raise ReleaseError("Release predecessor changed before preparation")
        # Recheck the API-owned source and main identities immediately before creating a branch.
        current = self.github.api(f"/repos/{self.repository}/branches/main", token="github")
        if current.get("commit", {}).get("sha") != main_sha:
            raise ReleaseError("Protected main advanced during preparation; retry from a new Owner dispatch")
        self._require_workflow_parity(prepared.candidate_sha, main_sha)
        source_check_links = [item["link"] for item in source_checks
                              if isinstance(item.get("link"), str)]
        source_provenance = None
        compatibility_evidence = None
        if source_pr.get("source_mode") == "protected-main":
            source_provenance = {
                "pr": source_pr["substantive_pr"],
                "merge_sha": source_pr["substantive_merge_sha"],
                "base_sha": source_pr["substantive_base_sha"],
                "head_sha": source_pr["substantive_head_sha"],
                "tree": source_pr["substantive_tree"],
                "author_id": source_pr["author_id"],
                "merged_by_id": source_pr["merged_by_id"],
                "identity": source_pr["source_identity"],
                "checks": source_pr["substantive_checks"],
                "rule_suite": source_pr["substantive_rule_suite"],
            }
            if "source_review" in source_pr:
                source_provenance["review"] = source_pr["source_review"]
            compatibility_evidence = source_pr["compatibility_evidence"]
        prepared, pr, check_run_id, record_text = self._integrate_preparation(
            prepared, version, source_pr["number"], required, operation,
            prepared.previous_tag, qualification_mode, run,
            source_check_links, source_checks, source_pr.get("acceptance"), compatibility,
            source_provenance=source_provenance,
            compatibility_evidence=compatibility_evidence,
        )
        self._verify_integrated_candidate(prepared, pr)
        record = parse_release_record(record_text)
        self.git.run("fetch", "--tags", "origin")
        if any(existing_tag == tag for existing_tag, _ in self.git.tags()):
            raise ReleaseError("A Git tag already occupies the requested release version")
        draft = self._create_or_resume_draft(
            tag, prepared.candidate_sha, prepared.previous_tag, record_text,
        )
        if operation == "draft":
            self._summary({"release_id": draft["id"], "tag": tag,
                           "target_sha": prepared.candidate_sha, "draft": True,
                           "preparation_pr": pr["number"], "check_run_id": check_run_id})
            return draft
        return self._publish_and_promote(draft, tag, record, required, run)

    def _recover_preparation(self, version: Version, source_sha: str,
                             required: list[str], operation: str
                             ) -> tuple[dict[str, Any], dict[str, str]] | None:
        """Resume one exact App-authored preparation PR after an interrupted run."""
        title = f"chore(release): prepare v{version}"
        candidates = [pr for pr in self.github.list_pull_requests()
                      if pr.get("title") == title]
        matching: list[tuple[dict[str, Any], dict[str, str]]] = []
        app_slug = os.environ.get("RELEASE_APP_SLUG", "")
        expected_login = f"{app_slug}[bot]" if app_slug else ""
        for pr in candidates:
            body = pr.get("body") or ""
            if pr.get("state") == "closed" and RECORD_START not in body:
                continue
            if not _is_release_app_authored_pr(pr, expected_login):
                continue
            if RECORD_START not in body:
                if pr.get("state") == "open":
                    if f"Version: `v{version}`" not in body:
                        raise ReleaseError("An open preparation PR has no trustworthy recovery identity")
                    if f"Selected source: `{source_sha}`" not in body:
                        raise ReleaseError("The requested version is already prepared for a different source")
                    self.github.close_pull_request(pr["number"])
                continue
            record = parse_release_record(body)
            if record["version"] != f"v{version}":
                continue
            if record["source_sha"] != source_sha:
                if pr.get("state") == "open" or pr.get("merged_at"):
                    raise ReleaseError("The requested version is already prepared for a different source")
                continue
            labels = {item.get("name") for item in pr.get("labels", [])
                      if isinstance(item, dict)}
            if "release-administration" not in labels:
                self.github.add_label(pr["number"], "release-administration")
            matching.append((pr, record))
        merged = [(pr, record) for pr, record in matching if pr.get("merged_at")]
        open_prs = [(pr, record) for pr, record in matching
                    if pr.get("state") == "open" and not pr.get("merged_at")]
        if len(merged) > 1 or len(open_prs) > 1 or (merged and open_prs):
            raise ReleaseError("Multiple preparation PRs claim the same source and version")
        selected = merged[0] if merged else (open_prs[0] if open_prs else None)
        if selected is None:
            return None
        pr, record = selected
        if not self._verify_preparation_record(
            record, int(record["preparation_pr"]), int(record["preparation_check_run"]),
            required, require_merged=bool(pr.get("merged_at")), allow_durable_evidence=bool(pr.get("merged_at")),
        ):
            raise ReleaseError("Interrupted preparation PR does not have complete verifiable evidence")
        if not pr.get("merged_at"):
            current = self.github.api(f"/repos/{self.repository}/branches/main", token="github")
            if current.get("commit", {}).get("sha") != record["base_sha"]:
                self.github.close_pull_request(pr["number"])
                return None
            self.github.wait_for_required_checks(pr["number"], required)
            current = self.github.api(f"/repos/{self.repository}/branches/main", token="github")
            if current.get("commit", {}).get("sha") != record["base_sha"]:
                self.github.close_pull_request(pr["number"])
                return None
            self._require_workflow_parity(record["candidate_sha"], record["base_sha"])
            latest_pr = self.github.api(
                f"/repos/{self.repository}/pulls/{pr['number']}", token="github",
            )
            if (latest_pr.get("body") != pr["body"]
                    or latest_pr.get("head", {}).get("sha") != record["bridge_sha"]
                    or latest_pr.get("base", {}).get("ref") != "main"
                    or latest_pr.get("base", {}).get("sha") != record["base_sha"]):
                raise ReleaseError("Recovered preparation PR head changed after verification")
            if validate_protection(
                    self.github.rulesets(), "main", "main",
                    require_no_bypass_actors=True, require_native_approval=False) != required:
                raise ReleaseError("Main protection changed during recovered preparation")
            if normalize_check_evidence(self.github.required_pr_checks(pr["number"], required)) != json.loads(
                    record["qualification_evidence"])["prepared"]:
                raise ReleaseError("Recovered preparation CI changed before merge")
            merged_record = self.github.merge_pull_request(
                pr["number"], record["bridge_sha"], pr["body"],
            )
            if merged_record.get("merged") is not True:
                raise ReleaseError("Recovered preparation PR did not merge under current protection")
            pr = self.github.api(
                f"/repos/{self.repository}/pulls/{pr['number']}", token="github",
            )
            if not pr.get("merged_at"):
                raise ReleaseError("Recovered preparation merge has no durable merged PR record")
            self.git.run("fetch", "origin", "+refs/heads/main:refs/remotes/origin/main", "--tags")
            if not self._verify_preparation_record(
                record, int(record["preparation_pr"]),
                int(record["preparation_check_run"]), required,
            ):
                raise ReleaseError("Recovered preparation PR failed post-merge verification")
        tag = record["version"]
        existing_release = self._release_by_tag(tag)
        if existing_release is None:
            self.git.run("fetch", "--tags", "origin")
            if any(existing_tag == tag for existing_tag, _ in self.git.tags()):
                raise ReleaseError("An unassociated Git tag occupies the recovered release version")
        draft = self._create_or_resume_draft(
            tag, record["candidate_sha"],
            None if record["previous_tag"] == "none" else record["previous_tag"],
            pr.get("body", ""),
        )
        return draft, record

    def _before_release(self, record, required, draft=None):
        """Recheck live authority after our own merge, including resumed operations."""
        self.git.run("fetch", "origin", "+refs/heads/main:refs/remotes/origin/main", "--tags")
        main = self.git.resolve("refs/remotes/origin/main")
        current = self.github.api(f"/repos/{self.repository}/branches/main", token="github")
        branch_commit = current.get("commit") if isinstance(current, dict) else None
        if not isinstance(branch_commit, dict) or branch_commit.get("sha") != main:
            raise ReleaseError("Protected main advanced before release mutation")
        self._require_workflow_parity(record["candidate_sha"], main)
        if (not self.git.first_parent_contains(os.environ["GITHUB_WORKFLOW_SHA"], main)
                or self.git.run("diff", "--name-only", os.environ["GITHUB_WORKFLOW_SHA"], main,
                                "--", ".github/workflows", "scripts", ".github/release.yml")):
            raise ReleaseError("Trusted controller changed before release mutation")
        if not self._verify_preparation_record(
                record, int(record["preparation_pr"]), int(record["preparation_check_run"]),
                required, allow_durable_evidence=True):
            raise ReleaseError("Release lacks accepted protected preparation")
        tag = record["version"]
        version = Version.parse(tag[1:])
        floor = _version_floor(
            self.git, self.github, record["source_sha"], main,
            _load_catalog(self.git, main),
        )
        prepared = _prepared(record)
        if version != floor:
            raise ReleaseError("Stale version or release-note predecessor")
        state = self._release_state_for_preparation(
            version, prepared, record["qualification_mode"],
        )
        if self._previous(record["source_sha"], state) != prepared.previous_tag:
            raise ReleaseError("Stale version or release-note predecessor")
        self.github.app_permissions()
        if (validate_protection(
                self.github.rulesets(), "main", "main",
                require_no_bypass_actors=True, require_native_approval=False) != required
                or not self.github.workflow_token_defaults_are_read_only()
                or not self.github.immutable_releases_enabled()
                or self.github.api(f"/repos/{self.repository}/branches/main",
                                   token="github")["commit"]["sha"] != main):
            raise ReleaseError("Release capability, protection or main changed")
        current = self._release_by_tag(tag)
        if draft is None:
            if current or self.github.tag_exists(tag):
                raise ReleaseError("Requested tag or draft is occupied")
            return
        if not current or current["id"] != draft["id"]:
            raise ReleaseError("Draft identity changed before publication")
        observed = self.github.release(draft["id"])
        if any(observed.get(key) != draft.get(key) for key in ("id", "body", "name", "updated_at")):
            raise ReleaseError("Draft metadata changed during publication")
        self._validate_draft(observed, tag, record["candidate_sha"], record)
        if not self.github.immutable_releases_enabled():
            raise ReleaseError("Immutable release capability changed before publication")

    def _publish_and_promote(self, draft: dict[str, Any], tag: str,
                             record: dict[str, str], required: list[str],
                             publication_run: dict[str, Any]) -> dict[str, Any]:
        run = self.authorize_dispatch()
        if (run["id"] != publication_run["id"] or os.environ.get("OPERATION") != "publish"
                or run.get("display_title") != "Native Skill release publish"):
            raise ReleaseError("Missing original publication authorization")
        if tag != record["version"]:
            raise ReleaseError("Publication tag differs from the authorized preparation")
        release_id = draft["id"]
        data = {"release_id": release_id, "tag": tag, "target": record["candidate_sha"]}
        # Do not record authorization for an ineligible or already published draft.
        self._before_release(record, required, draft)
        if _publication_checks(self.github, data):
            raise ReleaseError(
                "Draft already has a publication authorization but is not published. "
                "Automated recovery for this state is unsupported; the Owner must "
                "resolve the draft through an authorized publication path before retrying")
        # Bind a later publish dispatch independently of the sealed draft preparation.
        proof = self.github.api(f"/repos/{self.repository}/check-runs", method="POST", body={
            "name": PUBLICATION_CHECK, "head_sha": data["target"], "status": "completed",
            "conclusion": "success", "details_url": _run_url(self.repository, str(run["id"])),
            "external_id": _publication_key(data) + str(run["id"]) + ":" + run["head_sha"],
        })
        actor = {"route": "GITHUB_TOKEN controller", "authorization_check": proof["id"],
                 "id": run["actor"]["id"], "triggering_actor_id": run["triggering_actor"]["id"],
                 "run_id": str(run["id"]), "controller_sha": run["head_sha"],
                 "run_attempt": run["run_attempt"]}
        _publication_evidence(self.github, {**data, "publication": actor}, retained=False, created=True)
        self._before_release(record, required, draft)
        published = self.github.publish(
            release_id, record["version"], record["candidate_sha"], draft["body"])
        if published.get("id") != release_id or published.get("draft") is not False:
            raise ReleaseError("Publication outcome uncertain. Reconcile the exact release ID")
        verified = self.verify_published(
            release_id, tag, record["candidate_sha"],
            expected_preparation_pr=int(record["preparation_pr"]),
            expected_check_run=int(record["preparation_check_run"]),
            retry_attestation_availability=True,
            timeout_recovery="publish",
        )
        if verified["preparation_record"] != record:
            raise ReleaseError("Publication differs from the authorized preparation")
        verified["publication_actor"] = actor
        disposition = self.promote(
            verified, record["source_sha"], required,
            controller_run_id=str(run["id"]),
        )
        self._summary(disposition)
        return verified

    def _release_by_tag(self, tag: str) -> dict[str, Any] | None:
        matches = [r for r in self.github.list_releases() if r.get("tag_name") == tag]
        if len(matches) > 1:
            raise ReleaseError("Multiple releases or drafts claim the requested version")
        return matches[0] if matches else None

    def _integrate_preparation(self, prepared: PreparedRevision, version: Version,
                               source_pr_number: int, required: list[str],
                               operation: str, previous_tag: str | None,
                               qualification_mode: str,
                               run: dict[str, Any], source_check_links: list[str],
                               source_checks: list[dict[str, Any]],
                               acceptance: str | None, compatibility: str, *,
                               source_provenance: dict[str, Any] | None = None,
                               compatibility_evidence: dict[str, Any] | None = None,
                               ) -> tuple[PreparedRevision, dict[str, Any], int, str]:
        run_id = str(run["id"])
        self.github.ensure_label(
            "release-administration",
            "Mechanical native Skill version preparation and release administration.",
            "1d76db",
        )
        title = f"chore(release): prepare v{version}"
        current_prepared = prepared
        prior_pr: dict[str, Any] | None = None
        for refresh in range(2):
            suffix = "" if refresh == 0 else f"-refresh-{refresh}"
            branch = f"skill-release/prepare-v{version}-{run_id}{suffix}"
            self.git.run("push", "origin",
                         f"{current_prepared.bridge_sha}:refs/heads/{branch}")
            body = _prepare_pr_body(
                current_prepared, version, source_pr_number, operation, previous_tag,
            )
            pr = self.github.create_pull_request(title, body, branch)
            self.github.add_label(pr["number"], "release-administration")
            if prior_pr:
                self.github.close_pull_request(prior_pr["number"])
            try:
                self.github.wait_for_required_checks(pr["number"], required)
            except ReleaseError:
                latest_sha, latest_previous_tag = self._refresh_preparation_base(
                    current_prepared, version, qualification_mode, pr,
                )
                if refresh == 0 and latest_sha != current_prepared.base_sha:
                    prior_pr = pr
                    current_prepared = rebuild_bridge(
                        self.git, current_prepared, latest_sha, version, self.repository,
                    )
                    previous_tag = latest_previous_tag
                    continue
                raise
            preparation_checks = self.github.required_pr_checks(pr["number"], required)
            summary = "\n".join((
                f"Source SHA/tree: {current_prepared.source_sha} / {current_prepared.source_tree}",
                f"Candidate SHA/tree: {current_prepared.candidate_sha} / {current_prepared.candidate_tree}",
                f"Bridge SHA/tree: {current_prepared.bridge_sha} / {current_prepared.bridge_tree}",
                f"Protected base SHA/tree: {current_prepared.base_sha} / {current_prepared.base_tree}",
                f"Source integration PR: #{source_pr_number}",
                f"Preparation PR: #{pr['number']}",
                f"Previous applicable tag: {previous_tag or 'none'}",
                "Only four package metadata files were transformed.",
            ))
            _ci_evidence(self.github, preparation_checks, required, current_prepared.bridge_sha,
                         retained=False, candidate=True)
            check_run_id, created = self.github.create_check(
                current_prepared.candidate_sha, f"Prepared v{version}", summary,
                _run_url(self.repository, run_id),
                f"release-preparation:{run_id}:v{version}:{current_prepared.bridge_sha}",
            )
            record_text = release_record_body(
                current_prepared, version, pr["number"], check_run_id,
                previous_tag, qualification_mode, compatibility,
                source_pr_number, source_check_links, source_checks,
                preparation_checks, required, run, acceptance,
                source_provenance=source_provenance,
                compatibility_evidence=compatibility_evidence,
                source_schema="4" if source_provenance is not None else None,
            )
            _app_check(self.github, parse_release_record(record_text), False, created=created)
            body = pr.get("body", "")
            if body.count(RECORD_START) == 0:
                body = f"{body.rstrip()}\n\n{record_text}\n"
            elif parse_release_record(body) != parse_release_record(record_text):
                raise ReleaseError("Existing preparation PR has a conflicting durable record")
            self.github.update_pull_request_body(pr["number"], body)
            latest_sha, latest_previous_tag = self._refresh_preparation_base(
                current_prepared, version, qualification_mode, pr,
            )
            if latest_previous_tag != current_prepared.previous_tag:
                self.github.close_pull_request(pr["number"])
                raise ReleaseError("Applicable previous SemVer tag changed during preparation")
            if latest_sha != current_prepared.base_sha:
                if refresh == 1:
                    raise ReleaseError("Protected base advanced twice; bounded replacement limit reached")
                prior_pr = pr
                current_prepared = rebuild_bridge(
                    self.git, current_prepared, latest_sha, version, self.repository,
                )
                previous_tag = latest_previous_tag
                continue
            latest_pr = self.github.api(
                f"/repos/{self.repository}/pulls/{pr['number']}", token="github",
            )
            if (latest_pr.get("body", "").strip() != body.strip()
                    or latest_pr.get("head", {}).get("sha") != current_prepared.bridge_sha
                    or latest_pr.get("base", {}).get("ref") != "main"
                    or latest_pr.get("base", {}).get("sha") != current_prepared.base_sha):
                raise ReleaseError("Preparation PR head changed after its deterministic diff was verified")
            if validate_protection(
                self.github.rulesets(), "main", "main",
                require_no_bypass_actors=True, require_native_approval=False) != required:
                raise ReleaseError("Main protection changed during release preparation")
            if normalize_check_evidence(self.github.required_pr_checks(pr["number"], required)) != normalize_check_evidence(preparation_checks):
                raise ReleaseError("Preparation checks changed before merge")
            merged = self.github.merge_pull_request(
                pr["number"], current_prepared.bridge_sha, body,
            )
            if merged.get("sha") is None:
                raise ReleaseError("GitHub did not return the protected merge commit")
            return current_prepared, pr, check_run_id, record_text
        raise ReleaseError("Protected release preparation did not integrate")

    def _verify_integrated_candidate(self, prepared: PreparedRevision,
                                    pr: dict[str, Any]) -> None:
        self.git.run("fetch", "origin", "+refs/heads/main:refs/remotes/origin/main", "--tags")
        details = self.github.api(f"/repos/{self.repository}/pulls/{pr['number']}", token="github")
        merge_sha = details.get("merge_commit_sha") if isinstance(details, dict) else None
        if not merge_sha or not self.git.is_ancestor(prepared.candidate_sha, merge_sha):
            raise ReleaseError("Protected main integration does not contain the exact candidate")
        tag_sha = self.git.tree(prepared.candidate_sha)
        if tag_sha != prepared.candidate_tree:
            raise ReleaseError("Integrated candidate tree changed after protected merge")

    def _create_or_resume_draft(self, tag: str, target_sha: str,
                                previous_tag: str | None, record: str) -> dict[str, Any]:
        requested = parse_release_record(record)
        draft = self._release_by_tag(tag)
        if draft is None:
            if self.github.tag_exists(tag):
                raise ReleaseError("An existing Git tag occupies the requested release version")
            draft = self.github.generate_draft(
                tag, target_sha, previous_tag, record,
                lambda: self._before_release(requested, json.loads(requested["qualification_evidence"])["required"]),
            )
        self._validate_draft(draft, tag, target_sha, requested)
        return draft

    def _validate_draft(self, draft, tag, target_sha, record):
        if (type(draft.get("id")) is not int or draft.get("draft") is not True
                or draft.get("tag_name") != tag or draft.get("target_commitish") != target_sha
                or draft.get("prerelease") is not False or draft.get("assets") != []
                or draft.get("author", {}).get("id") != 41898282
                or self.github.tag_exists(tag)):
            raise ReleaseError("Native draft is not an owned, untagged draft for the exact candidate")
        if (record["version"] != tag or record["candidate_sha"] != target_sha
                or not draft.get("body", "").split(RECORD_START)[0].strip()
                or parse_release_record(draft["body"]) != record):
            raise ReleaseError("Native draft has a conflicting preparation record or missing notes")

    def verify_published(self, release_id: int, tag: str, target_sha: str,
                         *, expected_preparation_pr: int | None = None,
                         expected_check_run: int | None = None,
                         retry_attestation_availability: bool = False,
                         timeout_recovery: str | None = None) -> dict[str, Any]:
        """Validate a published release; only its operation's first gate may retry availability."""
        release = self.github.release(release_id)
        release["resolved_target_sha"] = self.github.resolve_tag(tag)
        if Version.from_tag(tag) is None:
            raise ReleaseError("Published tag is not a final SemVer release")
        validate_release_record(release, release_id=release_id, tag=tag,
                                target_sha=target_sha, require_published=True)
        if release.get("assets") != []:
            raise ReleaseError("Native Skill releases must not contain custom release assets")
        body = release.get("body") or ""
        if RECORD_START in body or RECORD_END in body:
            record = parse_release_record(body)
        else:
            # Native direct UI creation does not copy the controller draft body.
            matches = []
            for pr in self.github.list_pull_requests():
                if (pr.get("merged_at") and pr.get("title") == f"chore(release): prepare {tag}"
                        and pr["user"]["login"] == os.environ["RELEASE_APP_SLUG"] + "[bot]"):
                    item = parse_release_record(pr["body"])
                    if (item["version"] == tag and item["candidate_sha"] == target_sha
                            and int(item["preparation_pr"]) == pr["number"]):
                        matches.append(item)
            if len(matches) != 1:
                raise ReleaseError("Direct UI publication has no unique qualified preparation")
            record, = matches
        if record["candidate_sha"] != target_sha or record["version"] != tag:
            raise ReleaseError("Release body does not bind the published target to its preparation")
        if expected_preparation_pr is not None and int(record["preparation_pr"]) != expected_preparation_pr:
            raise ReleaseError("Published release preparation PR differs from this authorized run")
        if expected_check_run is not None and int(record["preparation_check_run"]) != expected_check_run:
            raise ReleaseError("Published release Check Run differs from this authorized run")
        attestation = self.github.verify_native_attestation(
            release_id, tag, target_sha, record["source_sha"],
            retry_availability=retry_attestation_availability,
            timeout_recovery=timeout_recovery,
            preparation_pr=int(record["preparation_pr"]),
            check_run_id=int(record["preparation_check_run"]),
        )
        if not attestation:
            raise ReleaseError("Native release attestation verification returned no evidence")
        release["preparation_record"] = record
        release["attestation_result"] = attestation
        return release

    def _check_hold(self):
        if os.environ.get("RELEASE_COMPATIBILITY_HOLD"):
            raise ReleaseError("Outstanding host compatibility evidence blocks promotion")

    def _catalog_authority(self, release, head, *, create=False):
        """Bind publication authority before PR CI. No PR text supplies authority."""
        record = release["preparation_record"]
        identity = {
            "release_id": release["id"], "tag": record["version"],
            "target": record["candidate_sha"], "preparation_pr": record["preparation_pr"],
            "preparation_check": record["preparation_check_run"], "head": head,
        }
        name = "Native Skill catalog publication evidence"
        repo = f"/repos/{self.repository}"
        app_id = _configured_release_app_id()
        if create:
            data = {**identity, "publication": release["publication_actor"]}
            _publication_evidence(self.github, data, retained=False)
            summary = json.dumps(data, sort_keys=True, separators=(",", ":"))
            posted = self.github.api(f"{repo}/check-runs", method="POST", body={
                "name": name, "head_sha": head, "status": "completed", "conclusion": "success",
                "external_id": "catalog:" + _digest(summary),
                "output": {"title": "Verified publication authority", "summary": summary},
            })

        created_id = posted["id"] if create else None
        if create and (type(created_id) is not int or created_id <= 0):
            raise ReleaseError("Invalid catalog Check Run ID")
        rows = _commit_checks(self.github, head, created_id=created_id)
        matches = [row for row in rows if row.get("name") == name
                   and _check_app_id(row) == app_id]
        if len(matches) != 1 or (create and matches[0]["id"] != created_id):
            raise ReleaseError("Missing or ambiguous App publication evidence for catalog head")
        proof, = matches
        summary = proof["output"]["summary"]
        data = _decode_json(summary.encode(), "Catalog publication evidence")
        if (proof["head_sha"] != head or proof["status"] != "completed"
                or proof["conclusion"] != "success" or proof["external_id"] != "catalog:" + _digest(summary)
                or any(data.get(key) != value for key, value in identity.items())
                or not isinstance(data.get("publication"), dict)):
            raise ReleaseError("Catalog publication evidence conflicts with the immutable release")
        actor = data["publication"]
        _publication_evidence(self.github, data, retained=False)
        if not self.git.first_parent_contains(actor["controller_sha"], self.git.parents(head)[0]):
            raise ReleaseError("Publication controller is outside the protected history")

        # The UI can race a dispatch. A known conflicting publisher must block
        # even if an App check exists for an attempted publication.
        relay = self._relay(release["id"], record["version"], record["candidate_sha"])
        route = actor["route"]
        relay_id = actor.get("relay_run_id") or actor.get("prior_relay")
        checks = _publication_checks(self.github, data)
        if route == "D17 Owner dispatch":
            if (record["source_sha"] == record["base_sha"] or checks
                    or (record["operation"] != "draft" and release["author"]["id"] != OWNER_ID)
                    or (relay and all((relay.get(field) or {}).get("id") == OWNER_ID
                                     for field in ("actor", "triggering_actor")))):
                raise ReleaseError("D17 is not applicable to this publication")
        elif relay_id:
            if checks or not relay or str(relay["id"]) != str(relay_id):
                raise ReleaseError("Release relay conflicts with catalog authorization")
        else:
            original = actor.get("original_authorization") or actor
            if (relay or [check["id"] for check in checks] != [original["authorization_check"]]
                    or release.get("author", {}).get("id") != 41898282
                    or parse_release_record(release.get("body") or "") != record):
                raise ReleaseError("Automated publication conflicts with native provenance")
        return actor

    def verify_catalog_release(self, tag: str, target_sha: str) -> None:
        """Require the exact controller receipt for a verified native release."""
        _configured_release_app_id()
        if not os.environ.get("RELEASE_APP_SLUG"):
            raise ReleaseError("Catalog CI needs the public release App ID and slug")
        self._check_hold()
        release = self.github.release_by_tag(tag)
        release_id = release.get("id")
        if not isinstance(release_id, int):
            raise ReleaseError("Catalog tag does not resolve to a native release identity")
        verified = self.verify_published(release_id, tag, target_sha)
        # The controller issued this exact-head receipt only after its full
        # preparation and publication checks. PR CI uses its read-only token to
        # verify that receipt; the privileged controller repeats the full checks
        # before integrating the catalog.
        self._catalog_authority(verified, self.git.resolve("HEAD^2"))

    def _relay(self, release_id, tag, target):
        result = self.github.api(
            f"/repos/{self.repository}/actions/runs?event=release&head_sha={target}&per_page=100",
            token="github")
        rows = result["workflow_runs"]
        if result["total_count"] != len(rows):
            raise ReleaseError("Incomplete native release-event history")
        matches = [r for r in rows if r.get("head_sha") == target and r.get("head_branch") == tag
                   and r.get("path") == ".github/workflows/release-event-relay.yml"]
        if not matches:
            return None
        if len(matches) != 1:
            raise ReleaseError("Conflicting release-event records")
        relay = self.github.current_run(str(matches[0]["id"]))
        if (relay["event"] != "release" or relay["run_attempt"] != 1
                or relay["head_sha"] != target or relay["head_branch"] != tag
                or relay["path"] != ".github/workflows/release-event-relay.yml"
                or relay["head_repository"]["full_name"] != self.repository
                or relay["display_title"] != f"release-id={release_id} tag={tag}"):
            raise ReleaseError("Release-event identity conflicts with the exact publication")
        for field in ("actor", "triggering_actor"):
            actor = (relay.get(field) or {}).get("id")
            if actor is not None and actor != OWNER_ID:
                raise ReleaseError("Release event has a non-Owner actor")
        return relay

    def _resume_publication(self, existing, source_sha, tag, required, run):
        """Resume promotion only. Never republish or infer the original UI actor."""
        target = self.github.resolve_tag(tag)
        native = self.verify_published(
            existing["id"], tag, target, retry_attestation_availability=True,
            timeout_recovery="publish",
        )
        record = native["preparation_record"]
        if (os.environ["OPERATION"] != "publish" or record["source_sha"] != source_sha
                or not self._verify_preparation_record(
                    record, int(record["preparation_pr"]), int(record["preparation_check_run"]),
                    required, allow_durable_evidence=True)):
            raise ReleaseError("Missing exact publication recovery authority")
        relay = self._relay(existing["id"], tag, target)
        if relay:
            authorize_owner_run(relay, str(relay["id"]), "1", "refs/heads/main")
            if relay.get("conclusion") != "success":
                raise ReleaseError("Release-event provenance is incomplete")
        elif (native["author"]["id"] != 41898282
              or not native.get("body") or parse_release_record(native["body"]) != record):
            raise ReleaseError("No prior automated publication authority or verified Owner relay")
        native["publication_actor"] = {
            "route": "promotion recovery", "run_id": str(run["id"]),
            "controller_sha": run["head_sha"], "id": run["actor"]["id"],
            "triggering_actor_id": run["triggering_actor"]["id"], "run_attempt": run["run_attempt"],
            "prior_relay": relay["id"] if relay else None,
            "original_authorization": None if relay else _original_publication(self.github, {
                "release_id": existing["id"], "tag": tag, "target": target}),

        }
        self._summary(self.promote(
            native, source_sha, required,
            controller_run_id=str(run["id"]),
        ))
        return native

    def reconcile_published(self, release_id: int, tag: str, target_sha: str,
                            preparation_pr: int, check_run_id: int) -> dict[str, Any]:
        run = self.authorize_dispatch()
        if (os.environ.get("OPERATION") != "reconcile" or not SHA.fullmatch(target_sha)
                or Version.from_tag(tag) is None or min(release_id, preparation_pr, check_run_id) < 1):
            raise ReleaseError("D17 requires one exact existing final release and preparation")
        main_sha, required = self.preflight()
        release = self.verify_published(release_id, tag, target_sha,
                                        expected_preparation_pr=preparation_pr,
                                        expected_check_run=check_run_id,
                                        retry_attestation_availability=True,
                                        timeout_recovery="reconcile")
        record = release["preparation_record"]
        if not self._verify_preparation_record(
            record, preparation_pr, check_run_id, required, allow_durable_evidence=True,
        ):
            raise ReleaseError("D17 preparation evidence is incomplete or inconsistent")
        if record["source_sha"] == record["base_sha"]:
            raise ReleaseError("D17 is restricted to historical source preparations")
        relay = self._relay(release_id, tag, target_sha)
        if relay is not None and all((relay.get(field) or {}).get("id") == OWNER_ID
                                     for field in ("actor", "triggering_actor")):
            raise ReleaseError("Owner relay provenance exists. D17 does not apply")
        if (_publication_checks(self.github, {"release_id": release_id, "tag": tag, "target": target_sha})
                or (record["operation"] != "draft" and release["author"]["id"] != OWNER_ID)):
            raise ReleaseError("D17 cannot replace automated publication recovery")
        release["publication_actor"] = {
            "preparation_pr": preparation_pr, "preparation_check": check_run_id,
            "reason": "missing historical relay" if relay is None else "missing publisher provenance",
            "route": "D17 Owner dispatch",
            "triggering_actor_id": run["triggering_actor"]["id"],
            "id": run["actor"]["id"],
            "run_id": str(run["id"]),
            "controller_sha": run["head_sha"],
            "run_attempt": run["run_attempt"],
            "original_ui_actor": "not observed",
        }
        disposition = self.promote(
            release, record["source_sha"], required,
            controller_run_id=str(run["id"]),
        )
        disposition.update({"d17_run_id": run["id"], "d17_run_attempt": run["run_attempt"],
                            "release_id": release_id, "tag": tag,
                            "target_sha": target_sha, "preparation_pr": preparation_pr,
                            "preparation_check_run": check_run_id})
        self._summary(disposition)
        return disposition

    def handle_release_event(self, source_run_id: str) -> dict[str, Any]:
        current = self.authorize_controller_workflow()
        _, required = self.preflight()
        event_path = os.environ.get("GITHUB_EVENT_PATH", "")
        try:
            event = json.loads(Path(event_path).read_text())
        except (OSError, json.JSONDecodeError) as error:
            raise ReleaseError("Controller workflow event payload is unavailable") from error
        workflow_run = event.get("workflow_run") if isinstance(event, dict) else None
        event_source_id = workflow_run.get("id") if isinstance(workflow_run, dict) else None
        if str(event_source_id) != str(source_run_id):
            raise ReleaseError("Release relay identity does not match the trusted workflow_run event")
        source = self.github.current_run(source_run_id)
        if source.get("event") != "release" or source.get("run_attempt") != 1:
            raise ReleaseError("Release relay run is not an original published-release event")
        if source.get("path") != ".github/workflows/release-event-relay.yml":
            raise ReleaseError("Release event did not originate from the secretless relay")
        if source.get("conclusion") != "success":
            raise ReleaseError("Release event relay did not complete successfully")
        source_actor = source.get("actor", {}).get("id")
        source_trigger = source.get("triggering_actor", {}).get("id")
        if source_actor != OWNER_ID or source_trigger != OWNER_ID:
            raise ReleaseError("Published release event was not triggered by the Owner")
        tag = source.get("head_branch")
        if not isinstance(tag, str) or not Version.from_tag(tag):
            raise ReleaseError("Release relay did not identify a final SemVer tag")
        source_repo = (source.get("head_repository") or {}).get("full_name", "")
        if source_repo.casefold() != self.repository.casefold():
            raise ReleaseError("Release relay run belongs to another repository")
        title = source.get("display_title", "")
        match = re.fullmatch(r"release-id=([0-9]+) tag=(v[0-9]+\.[0-9]+\.[0-9]+)", title)
        if not match or match.group(2) != tag:
            raise ReleaseError("Release relay title does not bind the native release identity")
        release = self.github.api(f"/repos/{self.repository}/releases/tags/{quote(tag, safe='')}",
                                  token="github")
        if not isinstance(release, dict):
            raise ReleaseError("Published release record could not be resolved from the relay tag")
        if release.get("id") != int(match.group(1)):
            raise ReleaseError("Release relay identity differs from the native release record")
        target_sha = self.github.resolve_tag(tag)
        if source.get("head_sha") != target_sha:
            raise ReleaseError("Release relay ran from a different commit than the published tag")
        verified = self.verify_published(
            release["id"], tag, target_sha, retry_attestation_availability=True,
            timeout_recovery="publish",
        )
        record = verified["preparation_record"]
        if not self._verify_preparation_record(record, int(record["preparation_pr"]),
                                               int(record["preparation_check_run"]), required,
                                               allow_durable_evidence=True):
            raise ReleaseError("Published release preparation evidence is incomplete")
        verified["publication_actor"] = {
            "route": "release-event",
            "id": source_actor,
            "triggering_actor_id": source_trigger,
            "login": source.get("actor", {}).get("login"),
            "relay_run_id": source_run_id,
            "controller_run_id": current["id"],
            "controller_sha": current["head_sha"],
            "run_attempt": source["run_attempt"],
        }
        disposition = self.promote(
            verified, record["source_sha"], required,
            controller_run_id=str(current["id"]),
        )
        disposition.update({"relay_run_id": source_run_id,
                            "relay_run_attempt": source["run_attempt"],
                            "controller_run_id": current["id"]})
        self._summary(disposition)
        return disposition

    def authorize_controller_workflow(self) -> dict[str, Any]:
        run_id = os.environ.get("GITHUB_RUN_ID", "")
        attempt = os.environ.get("GITHUB_RUN_ATTEMPT", "")
        workflow_ref = os.environ.get("GITHUB_WORKFLOW_REF", "")
        expected = f"{self.repository}/.github/workflows/native-skill-release-controller.yml@refs/heads/main"
        if (not run_id.isdigit() or not attempt.isdigit()
                or os.environ.get("GITHUB_REF") != "refs/heads/main" or workflow_ref != expected):
            raise ReleaseError("Privileged controller workflow is not running from trusted main")
        run = self.github.current_run(run_id)
        workflow_sha = os.environ.get("GITHUB_WORKFLOW_SHA", "")
        if (run.get("id") != int(run_id) or run.get("event") != "workflow_run"
                or run.get("run_attempt") != int(attempt) or run.get("run_attempt") != 1
                or run.get("head_branch") != "main"
                or run.get("head_sha") != workflow_sha
                or (run.get("actor") or {}).get("id") != OWNER_ID
                or (run.get("triggering_actor") or {}).get("id") != OWNER_ID
                or run.get("path") != ".github/workflows/native-skill-release-controller.yml"):
            raise ReleaseError("Controller workflow run identity is not trusted")
        return run

    def _verify_preparation_record(self, record: dict[str, str], preparation_pr: int,
                                   check_run_id: int, required: list[str],
                                   *, require_merged: bool = True,
                                   allow_durable_evidence: bool = False,
                                   return_source: bool = False) -> bool | dict[str, Any]:
        if int(record["preparation_pr"]) != preparation_pr or int(record["preparation_check_run"]) != check_run_id:
            return False
        if allow_durable_evidence and not require_merged:
            return False
        evidence = json.loads(record["qualification_evidence"])
        if required and sorted(required) != evidence["required"]:
            return False
        required = evidence["required"]
        _operation_evidence(self.github, record, allow_durable_evidence)
        _app_check(self.github, record, allow_durable_evidence)
        prepared = _prepared(record)
        version = Version.parse(record["version"][1:])
        validate_prepared_lineage(self.git, prepared, version, self.repository)
        state = self._release_state_for_preparation(
            version, prepared, record["qualification_mode"],
        )
        if self._previous(prepared.source_sha, state) != prepared.previous_tag:
            return False
        main_sha = self.github.api(f"/repos/{self.repository}/branches/main",
                                   token="github")["commit"]["sha"]
        if not self.git.first_parent_contains(record["operation_workflow_sha"], prepared.base_sha):
            return False
        record_schema = record.get("record_schema", "1")
        version2 = record_schema in ("2", "3", "4")
        version3 = record_schema in ("3", "4")
        version4 = record_schema == "4"
        source_provenance = evidence.get("source_provenance") if version2 else None
        source, checks = _verify_source_eligibility(
            self.git, self.github, prepared.source_sha, main_sha, required,
            legacy_record=not version2, source_provenance=source_provenance,
            source_schema=record_schema,
        )
        if (source["number"] != int(record["source_pr"])
                or normalize_check_evidence(checks) != evidence["source"]):
            return False
        if version2:
            if (source.get("source_mode") != "protected-main"
                    or source.get("substantive_pr") != source_provenance["pr"]
                    or source.get("substantive_merge_sha") != source_provenance["merge_sha"]
                    or source.get("substantive_base_sha") != source_provenance["base_sha"]
                    or source.get("substantive_head_sha") != source_provenance["head_sha"]
                    or source.get("substantive_tree") != source_provenance["tree"]
                    or source.get("author_id") != source_provenance["author_id"]
                    or source.get("merged_by_id") != source_provenance["merged_by_id"]
                    or (not version4
                        and source.get("source_review") != source_provenance["review"])
                    or (version4 and "source_review" in source)
                    or source.get("source_identity") != source_provenance["identity"]
                    or normalize_check_evidence(source.get("substantive_checks", []))
                    != source_provenance["checks"]):
                return False
            if version3 and source.get("substantive_rule_suite") != source_provenance["rule_suite"]:
                return False
            compatibility = self._compatibility(
                source, prepared.source_sha, state,
                compatibility_evidence=evidence["compatibility_evidence"],
            )
        else:
            if source["acceptance"] != record["source_acceptance"]:
                return False
            compatibility = self._compatibility(source, prepared.source_sha, state)
        if compatibility != record["compatibility"]:
            return False
        pr = self.github.api(f"/repos/{self.repository}/pulls/{preparation_pr}", token="github")
        branch = f"skill-release/prepare-v{version}-{record['operation_run_id']}"
        slug = os.environ.get("RELEASE_APP_SLUG")
        if (not slug or pr["user"]["login"] != slug + "[bot]"
                or pr["number"] != preparation_pr or pr["base"]["ref"] != "main"
                or pr["head"]["sha"] != prepared.bridge_sha
                or pr["head"]["ref"] not in (branch, branch + "-refresh-1")
                or pr["head"]["repo"]["full_name"] != self.repository
                or "release-administration" not in {item["name"] for item in pr["labels"]}
                or parse_release_record(pr["body"]) != record):
            return False
        if require_merged:
            merge = pr.get("merge_commit_sha")
            if (not pr.get("merged_at") or pr["state"] != "closed"
                    or pr["merged_by"]["id"] != 41898282
                    or not self.git.first_parent_contains(merge, main_sha)
                    or self.git.parents(merge) != [prepared.base_sha, prepared.bridge_sha]
                    or self.git.tree(merge) != prepared.bridge_tree
                    or _seal(pr["body"]) not in self.git.run("log", "-1", "--format=%B", merge).splitlines()):
                return False
        elif pr["state"] != "open" or pr.get("merged_at"):
            return False
        _ci_evidence(self.github, evidence["prepared"], required, prepared.bridge_sha,
                     retained=allow_durable_evidence, candidate=True)
        if not allow_durable_evidence:
            checks = self.github.required_pr_checks(preparation_pr, required)
            if normalize_check_evidence(checks) != evidence["prepared"]:
                return False
        return source if return_source else True

    def _previous(self, source, state):
        """A reachable SemVer-shaped Git ref alone is not a published predecessor.

        Historical server tags contribute to the version floor, but do not
        qualify as native plugin release predecessors. With no applicable
        predecessor on the initial transition, the notes request omits a
        previous tag and GitHub uses its default. After the first qualified
        release, normal immutable-predecessor guarantees apply.
        """
        tag = select_previous_tag(self.git, source)
        if not tag:
            if self._initial_release(state):
                return None
            raise ReleaseError("No reachable immutable predecessor exists for this release")
        # Both initial-release states require no qualified predecessor: the
        # historical-tags-only state has none yet, and a merged first-release
        # preparation is still establishing the first qualified release.
        if state in ("historical-tags-only", "preparation-merged") \
                and _grandfathered_match(self.git, tag):
            return None
        previous = self.github.release_by_tag(tag)
        if (previous.get("draft") is not False or previous.get("prerelease") is not False
                or previous.get("immutable") is not True or previous.get("tag_name") != tag
                or self.github.resolve_tag(tag) != self.git.resolve("refs/tags/" + tag)):
            raise ReleaseError("Missing or ambiguous published SemVer predecessor")
        return tag


    def _initial_compatibility(self, source, disposition):
        """Qualify the first plugin release without fabricating a baseline.

        The initial qualification evidence is an Owner-authored comment whose
        first line binds the exact substantive tree and every advertised host.
        controller never synthesizes a baseline SHA for this repository.
        """
        supported = {"ChatGPT Workspace", "Codex"}
        affected = set(source.get("affected_hosts", []))
        if not affected:
            affected = set(supported)
        if affected != supported:
            raise ReleaseError("Initial qualification must cover both supported hosts")
        if not isinstance(disposition, str) or not re.fullmatch(
                r"focused-pass:issuecomment-[1-9][0-9]*", disposition):
            raise ReleaseError("Initial release lacks bound qualification evidence")
        comment_id = disposition.split("-")[-1]
        result = self.github.api(f"/repos/{self.repository}/issues/comments/{comment_id}",
                                 token="github")
        header, _, details = result["body"].partition(chr(10))
        scope = " and ".join(sorted(affected))
        if (result["user"]["id"] != OWNER_ID or result["id"] != int(comment_id)
                or result["issue_url"] != f"https://api.github.com/repos/{self.repository}/issues/{QUALIFICATION_ISSUE}"
                or header != f"Compatibility PASS {source['substantive_tree']} {scope}"
                or not details.strip()):
            raise ReleaseError("Initial qualification evidence does not cover the affected paths")
        return disposition

    def _first_qualified_compatibility_baseline(self) -> tuple[str, str, str, str]:
        """Load the first release's verified source and initial host evidence identity."""
        published = []
        for item in self.github.list_releases():
            if not isinstance(item, dict):
                raise ReleaseError("GitHub returned a malformed release inventory")
            draft = item.get("draft")
            if type(draft) is not bool:
                raise ReleaseError("GitHub returned a release without a valid draft state")
            if draft:
                continue
            tag = item.get("tag_name")
            if not isinstance(tag, str):
                raise ReleaseError("Published release is missing its exact tag")
            version = Version.from_tag(tag)
            if version is not None:
                published.append((version, item))
        if not published:
            raise ReleaseError("No published initial compatibility baseline exists")

        first_version = min(version for version, _ in published)
        first_releases = [item for version, item in published if version == first_version]
        if len(first_releases) != 1:
            raise ReleaseError("The first published compatibility baseline is ambiguous")
        release = first_releases[0]
        release_id = release.get("id")
        tag = release.get("tag_name")
        if type(release_id) is not int or release_id <= 0 or not isinstance(tag, str):
            raise ReleaseError("The first published compatibility baseline has invalid identity")
        target_sha = self.github.resolve_tag(tag)
        if not isinstance(target_sha, str) or not SHA.fullmatch(target_sha):
            raise ReleaseError("The first published compatibility baseline tag is unresolved")
        verified = self.verify_published(release_id, tag, target_sha)
        if (verified.get("id") != release_id or verified.get("tag_name") != tag
                or verified.get("resolved_target_sha") != target_sha):
            raise ReleaseError("The first published compatibility baseline changed during verification")
        record = verified.get("preparation_record")
        if (not isinstance(record, dict) or record.get("version") != tag
                or record.get("candidate_sha") != target_sha
                or record.get("qualification_mode") != "initial"
                or record.get("previous_tag") != "none"
                or not isinstance(record.get("source_sha"), str)
                or not SHA.fullmatch(record["source_sha"])):
            raise ReleaseError("The first published release lacks initial compatibility baseline provenance")
        validate_durable_qualification_evidence(record)
        evidence = json.loads(record["qualification_evidence"])
        required = evidence["required"]
        verified_source = self._verify_preparation_record(
                record, int(record["preparation_pr"]),
                int(record["preparation_check_run"]), required,
                allow_durable_evidence=True, return_source=True)
        if not isinstance(verified_source, dict):
            raise ReleaseError("The first published compatibility baseline evidence is incomplete")
        source_identity = verified_source.get("source_identity", verified_source.get("acceptance"))
        if not isinstance(source_identity, str) or not source_identity:
            raise ReleaseError("The first published compatibility baseline lacks source identity")
        return (
            record["source_sha"], tag,
            source_identity, verified_source["substantive_tree"],
        )

    def _compatibility_contract(self, commit, *, first_promotion_tag: str | None = None):
        """Return the existing per-host distribution contract at one Git revision."""
        supported = {"ChatGPT Workspace", "Codex"}
        manifest = _decode_json(self.git.show(commit, METADATA_PATHS[0]), "Plugin manifest")
        manifest.pop("version")

        def compared_text(path):
            """Treat CRLF and LF as equivalent in text contract comparisons."""
            return self.git.show(commit, path).replace(b"\r\n", b"\n")

        discovery = []
        for skill in SKILLS:
            path = f"{PACKAGE}/skills/{skill}"
            discovery.append(compared_text(path + "/SKILL.md").split(b"\n---\n", 1)[0])
            discovery.append(compared_text(path + "/agents/openai.yaml"))
        guide = self.git.show(commit, "docs/skill-releases.md")
        instructions = guide.split(b"## 5. ", 1)[1].split(b"## 6. ", 1)[0]
        instructions = instructions.replace(b"\r\n", b"\n")
        catalog = _load_catalog(self.git, commit)
        if self.repository == SANDBOX:
            # The synthetic qualification repository starts empty.
            if _catalog_tag(catalog) is None:
                catalog = catalog_with_release(
                    catalog, self.repository, Version.parse("0.0.0"), "v0.0.0",
                )
        elif first_promotion_tag is not None and _catalog_tag(catalog) is None:
            # A verified production baseline can predate its first catalog
            # promotion. Normalize only that baseline; candidates stay raw.
            first_version = Version.from_tag(first_promotion_tag)
            if first_version is None:
                raise ReleaseError("Initial compatibility baseline has an invalid release tag")
            catalog = catalog_with_release(
                catalog, self.repository, first_version, first_promotion_tag,
            )
        for plugin in catalog["plugins"]:
            if plugin["name"] == "gpt-repo-mcp":
                plugin["source"].pop("ref")
        common, chat = instructions.split(b"### ChatGPT Workspace", 1)
        chat, codex = chat.split(b"### Codex CLI and Desktop", 1)
        codex, other = codex.split(b"### Claude Code", 1)
        migration = other.split(b"### Owner-controlled migration", 1)[1]
        shared = (manifest, discovery, catalog, common, migration)
        return {"ChatGPT Workspace": (shared, chat), "Codex": (shared, codex)}

    def _find_compatibility_comment(self, tree: str, hosts: set[str]) -> dict[str, Any]:
        """Capture the unique Owner compatibility result for one tree and host scope."""
        scope = " and ".join(sorted(hosts))
        expected_header = f"Compatibility PASS {tree} {scope}"
        issue_url = f"https://api.github.com/repos/{self.repository}/issues/{QUALIFICATION_ISSUE}"
        matches = []
        page = 1
        while True:
            comments = self.github.api(
                f"/repos/{self.repository}/issues/{QUALIFICATION_ISSUE}/comments?per_page=100&page={page}",
                token="github",
            )
            if not isinstance(comments, list):
                raise ReleaseError("Compatibility evidence comments are unavailable")
            for comment in comments:
                if not isinstance(comment, dict) or not isinstance(comment.get("body"), str):
                    continue
                header = comment["body"].partition("\n")[0]
                user = comment.get("user")
                if (header == expected_header and isinstance(user, dict)
                        and user.get("id") == OWNER_ID and comment.get("issue_url") == issue_url
                        and type(comment.get("id")) is int and comment["id"] > 0
                        and comment["body"].partition("\n")[2].strip()):
                    matches.append(comment)
            if len(comments) < 100:
                break
            page += 1
        if len(matches) != 1:
            raise ReleaseError("Compatibility evidence is missing or ambiguous for the exact host scope")
        comment = matches[0]
        return {
            "id": comment["id"],
            "user_id": OWNER_ID,
            "issue_url": issue_url,
            "body": comment["body"],
        }

    def _protected_main_compatibility(self, source, sha, state, stored=None) -> str:
        """Keep initial and changed-host evidence separate from protected source trust."""
        supported = {"ChatGPT Workspace", "Codex"}
        tree = source.get("substantive_tree")
        if not isinstance(tree, str) or not SHA.fullmatch(tree):
            raise ReleaseError("Protected source lacks its exact substantive tree")
        initial = isinstance(stored, dict) and stored.get("baseline_sha") is None
        if stored is None and self._initial_release(state):
            baseline_sha = None
            baseline_tag = None
            affected = set(supported)
        elif initial:
            baseline_sha = None
            baseline_tag = None
            affected = set(supported)
        else:
            baseline_sha, baseline_tag, _, _ = self._first_qualified_compatibility_baseline()
            if stored is not None and (
                    stored.get("baseline_sha") != baseline_sha
                    or stored.get("baseline_tag") != baseline_tag):
                raise ReleaseError("Stored compatibility baseline is no longer the first verified release")
            accepted = self._compatibility_contract(baseline_sha, first_promotion_tag=baseline_tag)
            proposed = self._compatibility_contract(sha)
            affected = {host for host in supported if accepted[host] != proposed[host]}

        if initial and (stored.get("baseline_tag") is not None):
            raise ReleaseError("Initial compatibility evidence must not invent a baseline tag")
        if stored is not None:
            affected_value = stored.get("affected_hosts")
            if (not isinstance(affected_value, list)
                    or any(not isinstance(host, str) for host in affected_value)
                    or affected_value != sorted(affected)
                    or stored.get("source_tree") != tree):
                raise ReleaseError("Stored compatibility evidence does not match the exact source contract")
            disposition = stored.get("disposition")
            comment = stored.get("comment")
        else:
            comment = self._find_compatibility_comment(tree, affected) if affected else None
            disposition = (f"focused-pass:issuecomment-{comment['id']}"
                           if comment else COMPATIBILITY_DISPOSITION)
            stored = {
                "baseline_sha": baseline_sha,
                "baseline_tag": baseline_tag,
                "source_tree": tree,
                "affected_hosts": sorted(affected),
                "disposition": disposition,
                "comment": comment,
            }

        if not affected:
            if disposition != COMPATIBILITY_DISPOSITION or comment is not None:
                raise ReleaseError("Unchanged host contracts cannot claim focused qualification")
        else:
            if (not isinstance(comment, dict)
                    or set(comment) != {"id", "user_id", "issue_url", "body"}
                    or type(comment.get("id")) is not int or comment["id"] < 1
                    or comment.get("user_id") != OWNER_ID
                    or comment.get("issue_url") != (
                        f"https://api.github.com/repos/{self.repository}/issues/{QUALIFICATION_ISSUE}"
                    ) or not isinstance(comment.get("body"), str)):
                raise ReleaseError("Focused host evidence is incomplete")
            header, _, details = comment["body"].partition("\n")
            scope = " and ".join(sorted(affected))
            if (header != f"Compatibility PASS {tree} {scope}" or not details.strip()
                    or disposition != f"focused-pass:issuecomment-{comment['id']}"):
                raise ReleaseError("Focused host evidence does not cover the exact affected paths")
        if stored.get("baseline_sha") != baseline_sha or stored.get("baseline_tag") != baseline_tag:
            raise ReleaseError("Compatibility evidence has a mismatched baseline")
        source["compatibility_evidence"] = stored
        return disposition

    def _compatibility(self, source, sha, state, *, compatibility_evidence=None):
        """Compare distribution contracts, ignoring version pins and ordinary Skill prose."""
        if source.get("source_mode") == "protected-main":
            return self._protected_main_compatibility(
                source, sha, state, stored=compatibility_evidence,
            )
        disposition = source["compatibility"]
        supported = {"ChatGPT Workspace", "Codex"}
        affected = set(source.get("affected_hosts", []))
        if not affected <= supported:
            raise ReleaseError("Unsupported host compatibility scope")

        # Initial-release transition for legacy records. New records preserve
        # this same host evidence in their versioned compatibility snapshot.
        if self._initial_release(state):
            return self._initial_compatibility(source, disposition)

        reference = source.get("compatibility_reference")
        first_promotion_tag = None
        initial_acceptance = None
        initial_substantive_tree = None
        using_initial_fallback = False
        if not reference:
            (
                reference, first_promotion_tag,
                initial_acceptance, initial_substantive_tree,
            ) = self._first_qualified_compatibility_baseline()
            using_initial_fallback = True
        if not isinstance(reference, str) or not SHA.fullmatch(reference):
            raise ReleaseError("Missing exact compatibility baseline")
        accepted = self._compatibility_contract(reference, first_promotion_tag=first_promotion_tag)
        proposed = self._compatibility_contract(sha)
        affected.update(host for host in supported if accepted[host] != proposed[host])
        if (using_initial_fallback and accepted == proposed
                and source.get("source_identity", source.get("acceptance")) == initial_acceptance
                and source.get("substantive_tree") == initial_substantive_tree):
            affected.update(supported)
        if disposition == "reuse" and not affected:
            return COMPATIBILITY_DISPOSITION
        if (not affected or not isinstance(disposition, str)
                or not re.fullmatch(r"focused-pass:issuecomment-[1-9][0-9]*", disposition)):
            raise ReleaseError("Host integration lacks an applicable compatibility disposition")
        comment_id = disposition.split("-")[-1]
        result = self.github.api(f"/repos/{self.repository}/issues/comments/{comment_id}",
                                 token="github")
        header, _, details = result["body"].partition(chr(10))
        scope = " and ".join(sorted(affected))
        if (result["user"]["id"] != OWNER_ID or result["id"] != int(comment_id)
                or result["issue_url"] != f"https://api.github.com/repos/{self.repository}/issues/{QUALIFICATION_ISSUE}"
                or header != f"Compatibility PASS {source['substantive_tree']} {scope}"
                or not details.strip()):
            raise ReleaseError("Focused compatibility result does not cover the affected paths")
        return disposition



    def _release_state(self, requested_version):
        """Classify the repository from existing GitHub records.

        Preparation, publication, compatibility, and promotion are independent
        observable facts. An incomplete transition never erases an established
        successful operation. The result feeds the compatibility transition and
        the predecessor check; it is derived only from native releases,
        preparation records, and the production catalog.
        """
        releases = self.github.list_releases()
        plugin_releases = [
            release for release in releases
            if Version.from_tag(str(release.get("tag_name", ""))) is not None
        ]
        main_sha = self.github.api(
            f"/repos/{self.repository}/branches/main", token="github")["commit"]["sha"]
        catalog = _load_catalog(self.git, main_sha)
        catalog_tag = _catalog_tag(catalog)

        if not plugin_releases:
            preparation_prs = [
                pr for pr in self.github.list_pull_requests()
                if isinstance(pr, dict) and isinstance(pr.get("title"), str)
                and pr["title"].startswith("chore(release): prepare v")
            ]
            # Only a preparation PR carrying a parseable durable record and the
            # release-administration label is evidence of a real in-flight first
            # release. A stale or unrelated merged PR with a similar title must
            # not enable the initial-release exception.
            def durable_record(pr):
                if not isinstance(pr, dict) or not isinstance(pr.get("title"), str):
                    return None
                if not pr["title"].startswith("chore(release): prepare v"):
                    return None
                labels = pr.get("labels") or []
                if not isinstance(labels, list) or "release-administration" not in {
                        item.get("name") for item in labels
                        if isinstance(item, dict) and isinstance(item.get("name"), str)}:
                    return None
                body = pr.get("body") or ""
                if not isinstance(body, str) or RECORD_START not in body:
                    return None
                try:
                    return parse_release_record(body)
                except ReleaseError:
                    return None

            trusted_preparations = []
            for listed_pr in preparation_prs:
                if not isinstance(listed_pr, dict) or not isinstance(listed_pr.get("title"), str):
                    continue
                pr = listed_pr
                listed_record = durable_record(listed_pr)
                if listed_pr.get("state") == "closed":
                    number = listed_pr.get("number")
                    if type(number) is not int:
                        if listed_record is None:
                            continue
                        raise ReleaseError("GitHub returned a closed preparation without its PR number")
                    pr = self.github.api(
                        f"/repos/{self.repository}/pulls/{number}", token="github",
                    )
                    if not isinstance(pr, dict) or pr.get("number") != number:
                        raise ReleaseError("GitHub did not return the exact preparation PR details")
                    detailed_record = durable_record(pr)
                    if detailed_record is None:
                        if listed_record is not None:
                            raise ReleaseError("Merged preparation lost its durable record or label")
                        continue
                    if listed_record is not None and listed_record != detailed_record:
                        raise ReleaseError("Preparation record changed during state inspection")
                    listed_merged_at = listed_pr.get("merged_at")
                    detail_merged_at = pr.get("merged_at")
                    if (listed_merged_at is not None
                            and not isinstance(listed_merged_at, str)):
                        raise ReleaseError("GitHub returned malformed preparation merge facts")
                    if (detail_merged_at is not None
                            and (pr.get("state") != "closed"
                                 or not isinstance(detail_merged_at, str)
                                 or not detail_merged_at)):
                        raise ReleaseError("GitHub returned malformed preparation merge facts")
                    if listed_merged_at and detail_merged_at != listed_merged_at:
                        raise ReleaseError("GitHub's preparation merge facts changed during inspection")
                    merged_at = pr.get("merged_at")
                    if pr.get("state") == "closed" and merged_at is not None:
                        if not isinstance(merged_at, str) or not merged_at:
                            raise ReleaseError("GitHub returned malformed preparation merge facts")
                        merged_by = pr.get("merged_by")
                        if (not isinstance(merged_by, dict)
                                or type(merged_by.get("id")) is not int):
                            raise ReleaseError(
                                "GitHub omitted the merged preparation actor identity")
                        user = pr.get("user")
                        if (not isinstance(user, dict)
                                or not isinstance(user.get("login"), str)):
                            raise ReleaseError(
                                "GitHub omitted the preparation author identity")
                elif listed_record is None:
                    continue
                trusted_preparations.append(pr)
            # A merged preparation is durable evidence only when the App merged
            # it through protected main. Title and body metadata alone are not
            # proof of an authentic release preparation. Fail closed when the
            # configured App slug is absent or invalid so an empty slug cannot
            # authenticate a malformed preparation PR.
            app_slug = os.environ.get("RELEASE_APP_SLUG", "")
            if not re.fullmatch(r"[A-Za-z0-9-](?:[A-Za-z0-9-]{0,36}[A-Za-z0-9])?", app_slug):
                raise ReleaseError(
                    "RELEASE_APP_SLUG is absent or invalid; cannot verify preparation App")
            app_login = (app_slug + "[bot]").lower()
            merged_preparations = []
            for pr in trusted_preparations:
                if pr.get("state") != "closed" or not pr.get("merged_at"):
                    continue
                merged_by = pr.get("merged_by")
                user = pr.get("user")
                if (merged_by.get("id") != 41898282
                        or not isinstance(user, dict)
                        or not isinstance(user.get("login"), str)
                        or user["login"].lower() != app_login):
                    continue
                merged_preparations.append(pr)
            open_preparations = []
            for pr in trusted_preparations:
                if pr.get("state") != "open" or pr.get("merged_at"):
                    continue
                try:
                    record = parse_release_record(pr.get("body") or "")
                except ReleaseError:
                    continue
                if record["version"] == f"v{requested_version}":
                    open_preparations.append(pr)
            if open_preparations:
                # An interrupted preparation for the requested version exists.
                # prepare() chooses the exact recovery path from the durable
                # record. A stale open preparation for another version does not
                # enable the initial-release exception.
                return "preparation-interrupted"
            if merged_preparations:
                # A merged preparation with no release yet is the in-flight first
                # release. Preserve its bound initial qualification only when its
                # durable record names the version being prepared. A stale trusted
                # PR for a different version must not keep the exception enabled.
                matching = []
                for pr in merged_preparations:
                    try:
                        record = parse_release_record(pr.get("body") or "")
                    except ReleaseError:
                        continue
                    if record["version"] == f"v{requested_version}":
                        matching.append(pr)
                if not matching:
                    raise ReleaseError(
                        f"No trusted merged preparation exists for v{requested_version}")
                return "preparation-merged"
            historical = dict(self.git.tags())
            unexpected = [
                tag for tag in historical
                if Version.from_tag(tag) is not None and not _grandfathered_match(self.git, tag)
            ]
            if unexpected:
                raise ReleaseError("Unverified SemVer tags exist without native releases")
            return "historical-tags-only"

        published = [r for r in plugin_releases if r.get("draft") is False]
        if not published:
            return "draft-created"
        if catalog_tag:
            return "qualified-and-promoted"
        return "published-not-promoted"

    def _release_state_for_preparation(self, version: Version,
                                       prepared: PreparedRevision,
                                       qualification_mode: str) -> str:
        """Use the qualification mode selected for this preparation.

        An initial release keeps its approved path as the preparation advances.
        A later release must record and retain a reachable predecessor.
        """
        state = self._release_state(version)
        if qualification_mode == "initial":
            if prepared.previous_tag is not None:
                raise ReleaseError("Initial qualification cannot record a predecessor")
            if state not in (
                    "historical-tags-only", "preparation-interrupted", "preparation-merged",
                    "draft-created", "published-not-promoted", "qualified-and-promoted"):
                raise ReleaseError("Initial qualification no longer matches the release state")
            return "preparation-merged"
        if qualification_mode != "predecessor" or prepared.previous_tag is None:
            raise ReleaseError("Subsequent release lacks a recorded predecessor")
        return state

    def _initial_release(self, state):
        """True while the first plugin release has no qualified predecessor.

        Both the historical-tags-only state and an in-flight merged preparation
        belong to the initial transition. Once a plugin release exists, the
        ordinary baseline comparison governs.
        """
        return state in ("historical-tags-only", "preparation-merged")


    def _find_catalog_pr(self, version: Version, release: dict[str, Any],
                         record: dict[str, str], base_sha: str,
                         expected_catalog: dict[str, Any]) -> tuple[dict[str, Any], str] | None:
        """Resume one exact App-authored catalog PR if a prior run stopped mid-promotion."""
        title = f"chore(catalog): promote v{version}"
        candidates = [pr for pr in self.github.list_pull_requests()
                      if pr.get("title") == title and pr.get("state") == "open"]
        app_slug = os.environ.get("RELEASE_APP_SLUG", "")
        expected_login = f"{app_slug}[bot]" if app_slug else ""
        matching: list[dict[str, Any]] = []
        for pr in candidates:
            if not _is_release_app_authored_pr(pr, expected_login):
                continue
            body = pr.get("body") or ""
            expected_fields = (
                f"Release: `{record['version']}` (ID `{release['id']}`)",
                f"Target candidate: `{record['candidate_sha']}` / tree `{record['candidate_tree']}`",
                f"Selected source: `{record['source_sha']}` / tree `{record['source_tree']}`",
            )
            if not all(field in body for field in expected_fields):
                raise ReleaseError("Another release already claims this catalog promotion version")
            labels = {item.get("name") for item in pr.get("labels", [])
                      if isinstance(item, dict)}
            if "catalog-promotion" not in labels:
                self.github.add_label(pr["number"], "catalog-promotion")
            matching.append(pr)
        if len(matching) > 1:
            raise ReleaseError("Multiple open catalog PRs claim the same immutable release")
        if not matching:
            return None
        pr = matching[0]
        if pr.get("base", {}).get("sha") != base_sha:
            self.github.close_pull_request(pr["number"])
            return None
        head = pr.get("head") or {}
        branch = head.get("ref", "")
        head_repo = (head.get("repo") or {}).get("full_name", "")
        if (not branch.startswith(f"skill-release/catalog-v{version}-")
                or head_repo.casefold() != self.repository.casefold()
                or not SHA.fullmatch(str(head.get("sha", "")))):
            raise ReleaseError("Catalog recovery PR has an unexpected source branch identity")
        remote_ref = f"refs/remotes/origin/{branch}"
        self.git.run("fetch", "origin", f"+refs/heads/{branch}:{remote_ref}")
        head_sha = self.git.resolve(remote_ref)
        if head_sha != head["sha"]:
            raise ReleaseError("Catalog recovery branch moved while it was being inspected")
        if (self.git.parents(head_sha) != [base_sha]
                or self.git.tree(head_sha) != self._catalog_tree(base_sha, expected_catalog)):
            raise ReleaseError("Recovered catalog head has unexpected parents or catalog tree")
        self._validate_catalog_only(base_sha, self.git.tree(head_sha), expected_catalog)
        return pr, head_sha

    def _close_stale_catalog_pr(self, version: Version, release: dict[str, Any],
                                record: dict[str, str]) -> None:
        """Close only an open App-authored promotion PR for this exact stale release."""
        title = f"chore(catalog): promote v{version}"
        expected_login = f"{os.environ.get('RELEASE_APP_SLUG', '')}[bot]"
        expected_fields = (
            f"Release: `{record['version']}` (ID `{release['id']}`)",
            f"Target candidate: `{record['candidate_sha']}` / tree `{record['candidate_tree']}`",
            f"Selected source: `{record['source_sha']}` / tree `{record['source_tree']}`",
        )
        candidates = [pr for pr in self.github.list_pull_requests()
                      if pr.get("title") == title and pr.get("state") == "open"]
        for pr in candidates:
            if not _is_release_app_authored_pr(pr, expected_login):
                continue
            if not all(field in (pr.get("body") or "") for field in expected_fields):
                raise ReleaseError("A conflicting open catalog PR prevents stale-release cleanup")
            self.github.close_pull_request(pr["number"])

    def _require_latest_published_release(self, release: dict[str, Any],
                                          version: Version,
                                          record: dict[str, str]) -> None:
        """Keep a catalog PR from selecting a release superseded during its checks."""
        release_id = release.get("id")
        tag = release.get("tag_name")
        if (type(release_id) is not int or release_id <= 0 or not isinstance(tag, str)
                or Version.from_tag(tag) != version):
            raise ReleaseError("Catalog promotion has an invalid published release identity")

        published = []
        for item in self.github.list_releases():
            if not isinstance(item, dict):
                raise ReleaseError("GitHub returned a malformed release inventory")
            draft = item.get("draft")
            if type(draft) is not bool:
                raise ReleaseError("GitHub returned a release without a valid draft state")
            if draft:
                continue
            item_tag = item.get("tag_name")
            if not isinstance(item_tag, str):
                raise ReleaseError("Published release is missing its exact tag")
            item_version = Version.from_tag(item_tag)
            if item_version is not None:
                item_id = item.get("id")
                if type(item_id) is not int or item_id <= 0:
                    raise ReleaseError("Published release is missing its exact identity")
                published.append((item_version, item))
        if not published:
            self._close_stale_catalog_pr(version, release, record)
            raise ReleaseError("Catalog release is no longer the latest published release")

        latest_version = max(item_version for item_version, _ in published)
        latest = [item for item_version, item in published if item_version == latest_version]
        if (len(latest) != 1 or latest[0].get("id") != release_id
                or latest[0].get("tag_name") != tag):
            self._close_stale_catalog_pr(version, release, record)
            raise ReleaseError("Catalog release is no longer the latest published release")

    def promote(self, release: dict[str, Any], source_sha: str,
                required: list[str], *, controller_run_id: str) -> dict[str, Any]:
        self._check_hold()
        record = release["preparation_record"]
        version = Version.parse(record["version"].removeprefix("v"))
        body = _promotion_pr_body(
            record, release, release.get("attestation_result", "verified"),
        )
        run_id = controller_run_id
        prior_pr: dict[str, Any] | None = None
        for refresh in range(2):
            self.git.run("fetch", "origin", "+refs/heads/main:refs/remotes/origin/main", "--tags")
            base_sha = self.git.resolve("refs/remotes/origin/main")
            catalog = _load_catalog(self.git, base_sha)
            current_tag = _catalog_tag(catalog)
            current_tag_sha = self.github.resolve_tag(current_tag) if current_tag else None
            # A release can publish while its catalog PR waits. Only the latest
            # native release remains eligible for promotion.
            published = [
                item for item in self.github.list_releases()
                if item.get("draft") is False
                and Version.from_tag(str(item.get("tag_name", ""))) is not None
            ]
            exact = [
                item for item in published
                if item.get("id") == release.get("id")
                and item.get("tag_name") == release.get("tag_name")
            ]
            if len(exact) != 1:
                raise ReleaseError("Published release list lacks exact promotion identity")
            latest = max(
                published,
                key=lambda item: Version.from_tag(item["tag_name"]),
            )
            if latest.get("tag_name") != release["tag_name"]:
                self._close_stale_catalog_pr(version, release, record)
                return {
                    "promotion": "BLOCKED newer published release supersedes candidate",
                    "release_id": release["id"], "tag": release["tag_name"],
                    "target_sha": release["resolved_target_sha"],
                }
            if current_tag == release["tag_name"]:
                if current_tag_sha != release["resolved_target_sha"]:
                    raise ReleaseError("Current catalog tag resolves to a different release target")
                return {
                    "promotion": "PASS — already promoted",
                    "release_id": release["id"], "tag": release["tag_name"],
                    "target_sha": release["resolved_target_sha"],
                    "previous_catalog_tag": current_tag,
                }
            if current_tag and Version.parse(current_tag.removeprefix("v")) >= version:
                self._close_stale_catalog_pr(version, release, record)
                return {"promotion": "BLOCKED — production already selects a newer version"}
            if not promotion_is_forward(self.git, source_sha, current_tag_sha):
                self._close_stale_catalog_pr(version, release, record)
                result = {
                    "promotion": "BLOCKED — source is behind or not descended from the current production tag",
                    "release_id": release["id"], "tag": release["tag_name"],
                    "target_sha": release["resolved_target_sha"],
                    "source_sha": source_sha, "current_catalog_tag": current_tag,
                }
                self._summary(result)
                return result
            self.github.ensure_label(
                "catalog-promotion",
                "Mechanical OpenAI/Codex catalog advancement for a verified native release.",
                "5319e7",
            )
            updated = catalog_with_release(catalog, self.repository, version, release["tag_name"])
            tree = self._catalog_tree(base_sha, updated)
            self._validate_catalog_only(base_sha, tree, updated)
            recovered_pr = self._find_catalog_pr(
                version, release, record, base_sha, updated,
            )
            if recovered_pr is not None:
                pr, commit = recovered_pr
            else:
                # A new controller run must have its own commit when tree and timestamp match.
                commit = self.git.commit_tree(
                    tree, [base_sha], f"chore(catalog): promote v{version} run={run_id}",
                )
                suffix = "" if refresh == 0 else f"-refresh-{refresh}"
                branch = f"skill-release/catalog-v{version}-{run_id}{suffix}"
                self.git.run("push", "origin", f"{commit}:refs/heads/{branch}")
                self._catalog_authority(release, commit, create=True)
                pr = self.github.create_pull_request(
                    f"chore(catalog): promote v{version}", body, branch,
                )
                self.github.add_label(pr["number"], "catalog-promotion")
            if prior_pr:
                self.github.close_pull_request(prior_pr["number"])
            try:
                self.github.wait_for_required_checks(pr["number"], required)
            except ReleaseError:
                current_main = self.github.api(
                    f"/repos/{self.repository}/branches/main", token="github",
                )
                if refresh == 0 and current_main.get("commit", {}).get("sha") != base_sha:
                    prior_pr = pr
                    continue
                raise
            current_main = self.github.api(
                f"/repos/{self.repository}/branches/main", token="github",
            )
            if current_main.get("commit", {}).get("sha") != base_sha:
                if refresh == 1:
                    raise ReleaseError("Catalog base advanced twice; bounded replacement limit reached")
                prior_pr = pr
                continue
            latest_pr = self.github.api(
                f"/repos/{self.repository}/pulls/{pr['number']}", token="github",
            )
            if (latest_pr.get("user", {}).get("login") != os.environ["RELEASE_APP_SLUG"] + "[bot]"
                    or latest_pr.get("head", {}).get("sha") != commit
                    or latest_pr.get("base", {}).get("ref") != "main"
                    or latest_pr.get("base", {}).get("sha") != base_sha):
                raise ReleaseError("Catalog PR head changed after its single-file diff was verified")
            if validate_protection(
                self.github.rulesets(), "main", "main",
                require_no_bypass_actors=True, require_native_approval=False) != required:
                raise ReleaseError("Main protection changed during catalog promotion")
            checks = self.github.required_pr_checks(pr["number"], required)
            _ci_evidence(self.github, checks, required, commit, retained=False)
            data = {"base": base_sha, "head": commit, "tree": tree, "checks": checks,
                    "release_id": release["id"], "tag": record["version"],
                    "preparation_pr": record["preparation_pr"],
                    "preparation_check": record["preparation_check_run"],
                    "target": record["candidate_sha"], "publication": release["publication_actor"]}
            checked_actor = self._catalog_authority(release, commit)
            if checked_actor != data["publication"]:
                if recovered_pr and data["publication"]["route"] == "D17 Owner dispatch":
                    data["catalog_dispatch"] = checked_actor
                elif data["publication"]["route"] != "promotion recovery":
                    raise ReleaseError("Catalog PR belongs to a different publication operation")
            _publication_evidence(self.github, data, retained=False)
            accepted = body + "\n\n" + PROMOTION_MARKER + json.dumps(data, sort_keys=True)
            saved = self.github.update_pull_request_body(pr["number"], accepted)
            if _digest(saved["body"]) != _digest(accepted):
                raise ReleaseError("Promotion PR does not retain the checked evidence")
            latest_release = self.verify_published(
                int(release["id"]), release["tag_name"],
                release["resolved_target_sha"],
                expected_preparation_pr=int(record["preparation_pr"]),
                expected_check_run=int(record["preparation_check_run"]),
            )
            if latest_release["preparation_record"] != record:
                raise ReleaseError("Published release evidence changed during catalog promotion")
            if not self._verify_preparation_record(
                record, int(record["preparation_pr"]),
                int(record["preparation_check_run"]), required,
                allow_durable_evidence=True,
            ):
                raise ReleaseError("Preparation evidence changed before protected catalog merge")
            if not promotion_is_forward(self.git, source_sha, current_tag_sha):
                raise ReleaseError("Catalog source is no longer a forward move")
            self._check_hold()
            if (self.git.parents(commit) != [base_sha] or self.git.tree(commit) != tree
                    or validate_protection(
                        self.github.rulesets(), "main", "main",
                        require_no_bypass_actors=True, require_native_approval=False) != required
                    or self.github.api(f"/repos/{self.repository}/branches/main",
                                       token="github")["commit"]["sha"] != base_sha):
                raise ReleaseError("Protected promotion base changed")
            self._require_latest_published_release(release, version, record)
            merged = self.github.merge_pull_request(pr["number"], commit, accepted)
            self.git.run("fetch", "origin", "+refs/heads/main:refs/remotes/origin/main", "--tags")
            after = self.github.api(
                f"/repos/{self.repository}/contents/{CATALOG}?ref=main", token="github",
            )
            actual = json.loads(base64.b64decode(after["content"]).decode("utf-8"))
            if (actual != updated or self.git.parents(merged["sha"]) != [base_sha, commit]
                    or self.git.tree(merged["sha"]) != tree
                    or _seal(accepted) not in self.git.run("log", "-1", "--format=%B", merged["sha"]).splitlines()):
                raise ReleaseError("Protected catalog merge did not select the verified release")
            return {
                "promotion": "PASS",
                "release_id": release["id"], "tag": release["tag_name"],
                "target_sha": release["resolved_target_sha"],
                "catalog_pr": pr["number"], "catalog_merge_sha": merged.get("sha"),
                "previous_catalog_tag": current_tag,
            }
        raise ReleaseError("Protected catalog promotion did not integrate")

    def _catalog_tree(self, base_sha: str, catalog: dict[str, Any]) -> str:
        changed = json.dumps(catalog, indent=2, ensure_ascii=False) + "\n"
        blob = self.runner.run(
            ["git", "hash-object", "-w", "--stdin"], cwd=self.git.root,
            input_data=changed,
        ).stdout.strip()
        with tempfile.TemporaryDirectory(prefix="native-skill-catalog-index-") as directory:
            env = {"GIT_INDEX_FILE": str(Path(directory) / "index")}
            self.git.run("read-tree", base_sha, env=env)
            self.git.run("update-index", "--cacheinfo", f"100644,{blob},{CATALOG}", env=env)
            return self.git.run("write-tree", env=env)

    def _validate_catalog_only(self, base_sha: str, tree: str,
                               expected: dict[str, Any]) -> None:
        base_agents = _catalog_file_entry(self.git, base_sha, CATALOG)
        actual_agents = _catalog_file_entry(self.git, tree, CATALOG)
        if base_agents is None or actual_agents is None:
            raise ReleaseError("OpenAI/Codex catalog must be a regular file on both sides of promotion")
        actual = _decode_json(
            self.git.show(tree, CATALOG), "Prepared OpenAI/Codex catalog",
        )
        if actual != expected:
            raise ReleaseError("Prepared catalog does not match the authorized target entry")
        claude_before = _catalog_file_entry(self.git, base_sha, CLAUDE_CATALOG)
        claude_after = _catalog_file_entry(self.git, tree, CLAUDE_CATALOG)
        if claude_before is None or claude_before != claude_after:
            raise ReleaseError("Claude catalog changed during OpenAI/Codex promotion")
        # The tree is based on main and only the OpenAI catalog blob was replaced.
        diff = self.git.run("diff", "--name-only", base_sha, tree).splitlines()
        if diff != [CATALOG]:
            raise ReleaseError("Catalog promotion changes paths outside the OpenAI/Codex catalog")

    def _summary(self, values: dict[str, Any]) -> None:
        summary_path = os.environ.get("GITHUB_STEP_SUMMARY")
        if summary_path:
            lines = ["## Native Skill release result", ""]
            for key, value in values.items():
                lines.append(f"- {key.replace('_', ' ')}: `{value}`")
            with open(summary_path, "a", encoding="utf-8") as summary:
                summary.write("\n".join(lines) + "\n")


def validate_candidate(git: GitRepository, base: str, bridge: str, repository: str) -> None:
    """Run only in read-only PR CI. Read selected Git blobs using current validators."""
    import runpy
    import yaml
    import jsonschema

    candidate, parent = git.parents(bridge)
    source, = git.parents(candidate)
    if parent != base or git.tree("HEAD") != git.tree(bridge):
        raise ReleaseError("Candidate CI is not testing the proposed bridge on its protected base")
    prepared = PreparedRevision(source, git.tree(source), candidate, git.tree(candidate),
                                bridge, git.tree(bridge), base, git.tree(base), None)
    manifest = _decode_json_object_without_duplicates(
        git.show(candidate, METADATA_PATHS[0]), "Candidate manifest",
    )
    version = Version.parse(manifest["version"])
    validate_prepared_lineage(git, prepared, version, repository)
    root = Path(__file__).resolve().parents[1]
    schema = json.loads((root / "tests/fixtures/agent-plugin-schema-1.0.0.json").read_text())
    if manifest.get("$schema") != schema["$id"]:
        raise ReleaseError("Candidate has the wrong manifest schema")
    jsonschema.validate(manifest, schema)
    validate = runpy.run_path(str(root / "scripts/vendor/quick_validate.py"))["validate_skill"]
    paths = set(METADATA_PATHS) | {f"{PACKAGE}/skills/{name}/agents/openai.yaml" for name in SKILLS}
    paths |= {f"{PACKAGE}/skills/{name}/references/{reference}"
              for name in SKILLS for reference in SKILL_REFERENCES}
    entries = git.run("ls-tree", "-r", candidate, "--", PACKAGE).splitlines()
    if (any(not line.startswith("100644 blob ") for line in entries)
            or {line.split("\t", 1)[1] for line in entries} != paths):
        raise ReleaseError("Unexpected candidate package contents or file modes")
    for doc in ("docs/RELEASE_CHECKLIST.md", "docs/SETUP.md", "docs/skill-releases.md"):
        if not git.show(candidate, doc).strip():
            raise ReleaseError("Missing candidate documentation contract")
    with tempfile.TemporaryDirectory() as directory:
        for name in SKILLS:
            path = f"{PACKAGE}/skills/{name}"
            content = git.show(candidate, path + "/SKILL.md")
            (Path(directory) / "SKILL.md").write_bytes(content)
            ok, reason = validate(directory)
            frontmatter = _skill_frontmatter(content.decode(), name) if ok else {}
            metadata = yaml.safe_load(git.show(candidate, path + "/agents/openai.yaml"))
            if (not ok or frontmatter.get("name") != name
                    or not metadata["interface"]["short_description"]
                    or re.search(rb"(?m)^(Source|Policy|Builder) revision:|\{\{(?:release_tag|source_revision|policy_revision|builder_revision)", content)):
                raise ReleaseError(f"Invalid candidate Skill {name}: {reason}")
    print(f"Validated exact candidate {candidate} tree {prepared.candidate_tree} via bridge {bridge}")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    prepare = sub.add_parser("prepare", help="prepare a release draft and optionally publish it")
    prepare.add_argument("--version", required=True)
    prepare.add_argument("--source-ref", default=None)
    prepare.add_argument("--operation", choices=("draft", "publish"), required=True)
    event = sub.add_parser("published-event", help="verify an Owner-published release from the relay")
    event.add_argument("--source-run-id", required=True)
    reconcile = sub.add_parser("reconcile", help="verify and promote an exact D17 release")
    reconcile.add_argument("--release-id", type=int, required=True)
    reconcile.add_argument("--tag", required=True)
    reconcile.add_argument("--target-sha", required=True)
    reconcile.add_argument("--preparation-pr", type=int, required=True)
    reconcile.add_argument("--check-run-id", type=int, required=True)
    candidate = sub.add_parser("validate-candidate")
    candidate.add_argument("--base-sha", required=True)
    candidate.add_argument("--bridge", required=True)
    catalog = sub.add_parser(
        "validate-catalog-promotion",
        help="enforce forward-only catalog changes in the protected PR CI check",
    )
    catalog.add_argument("--base-sha", required=True)
    catalog.add_argument("--integration-sha", required=True)
    introduction = sub.add_parser(
        "validate-catalog-introduction",
        help="validate the first catalog introduction without a promotion bypass",
    )
    introduction.add_argument("--base-sha", required=True)
    introduction.add_argument("--integration-sha", required=True)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    if args.command == "validate-candidate":
        repository = os.environ.get("GITHUB_REPOSITORY", "")
        if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repository):
            print("::error::GITHUB_REPOSITORY is required for native candidate qualification.", file=sys.stderr)
            return 1
        try:
            validate_candidate(GitRepository(Path.cwd()), args.base_sha, args.bridge, repository)
        except (ReleaseError, OSError, subprocess.SubprocessError, ValueError, KeyError) as error:
            print(f"::error::{error}", file=sys.stderr)
            return 1
        return 0
    if args.command == "validate-catalog-introduction":
        try:
            validate_catalog_introduction(GitRepository(Path.cwd()), args.base_sha,
                                           args.integration_sha)
        except (ReleaseError, OSError, subprocess.SubprocessError, ValueError, KeyError) as error:
            print(f"::error::{error}", file=sys.stderr)
            return 1
        return 0
    if args.command == "validate-catalog-promotion":
        repository = os.environ.get("GITHUB_REPOSITORY", "")
        if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repository):
            print("::error::GITHUB_REPOSITORY is required for native catalog qualification.", file=sys.stderr)
            return 1
        controller = ReleaseController(Path.cwd(), repository, CommandRunner())
        try:
            validate_catalog_promotion(
                GitRepository(Path.cwd()), args.base_sha, args.integration_sha,
                controller.verify_catalog_release, repository,
            )
        except (ReleaseError, OSError, subprocess.SubprocessError, ValueError, KeyError) as error:
            print(f"::error::{error}", file=sys.stderr)
            return 1
        return 0
    repository = os.environ.get("GITHUB_REPOSITORY", "")
    if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repository):
        print("GITHUB_REPOSITORY is invalid", file=sys.stderr)
        return 2
    controller = ReleaseController(Path.cwd(), repository)
    try:
        if args.command == "prepare":
            controller.prepare(args.version, args.source_ref, args.operation)
        elif args.command == "published-event":
            controller.handle_release_event(args.source_run_id)
        else:
            controller.reconcile_published(
                args.release_id, args.tag, args.target_sha,
                args.preparation_pr, args.check_run_id,
            )
    except (ReleaseError, OSError, subprocess.SubprocessError, ValueError, KeyError) as error:
        print(f"::error::{error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
