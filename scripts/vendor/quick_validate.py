#!/usr/bin/env python3
"""
Quick validation script for skills - minimal version

Locally modified to read UTF-8 explicitly, reject blank names, require full-line
frontmatter delimiters, and distinguish Markdown fences from literal content.
See NOTICE.quick_validate for the upstream source and license.
"""

import re
import sys
from pathlib import Path

import yaml

MAX_SKILL_NAME_LENGTH = 64


def validate_skill(skill_path):
    """Basic validation of a skill"""
    skill_path = Path(skill_path)

    skill_md = skill_path / "SKILL.md"
    if not skill_md.exists():
        return False, "SKILL.md not found"

    content = skill_md.read_text(encoding="utf-8")
    if not content.startswith("---"):
        return False, "No YAML frontmatter found"

    match = re.match(r"^---\n(.*?)\n---(?=\n|$)", content, re.DOTALL)
    if not match:
        return False, "Invalid frontmatter format"

    frontmatter_text = match.group(1)

    try:
        frontmatter = yaml.safe_load(frontmatter_text)
        if not isinstance(frontmatter, dict):
            return False, "Frontmatter must be a YAML dictionary"
    except yaml.YAMLError as e:
        return False, f"Invalid YAML in frontmatter: {e}"

    allowed_properties = {"name", "description", "license", "allowed-tools", "metadata"}

    unexpected_keys = set(frontmatter.keys()) - allowed_properties
    if unexpected_keys:
        allowed = ", ".join(sorted(allowed_properties))
        unexpected = ", ".join(sorted(unexpected_keys))
        return (
            False,
            f"Unexpected key(s) in SKILL.md frontmatter: {unexpected}. Allowed properties are: {allowed}",
        )

    if "name" not in frontmatter:
        return False, "Missing 'name' in frontmatter"
    if "description" not in frontmatter:
        return False, "Missing 'description' in frontmatter"

    name = frontmatter.get("name", "")
    if not isinstance(name, str):
        return False, f"Name must be a string, got {type(name).__name__}"
    name = name.strip()
    if not name:
        return False, "Name must not be blank"
    if not re.match(r"^[a-z0-9-]+$", name):
        return (
            False,
            f"Name '{name}' should be hyphen-case (lowercase letters, digits, and hyphens only)",
        )
    if name.startswith("-") or name.endswith("-") or "--" in name:
        return (
            False,
            f"Name '{name}' cannot start/end with hyphen or contain consecutive hyphens",
        )
    if len(name) > MAX_SKILL_NAME_LENGTH:
        return (
            False,
            f"Name is too long ({len(name)} characters). "
            f"Maximum is {MAX_SKILL_NAME_LENGTH} characters.",
        )

    description = frontmatter.get("description", "")
    if not isinstance(description, str):
        return False, f"Description must be a string, got {type(description).__name__}"
    description = description.strip()
    if description.startswith("[TODO:"):
        return False, "Description contains an unfinished TODO placeholder"
    if description:
        if "<" in description or ">" in description:
            return False, "Description cannot contain angle brackets (< or >)"
        if len(description) > 1024:
            return (
                False,
                f"Description is too long ({len(description)} characters). Maximum is 1024 characters.",
            )

    body = content[match.end() :]
    fence_marker = None
    fence_length = 0
    fence_container_indent = 0
    # Keep list-item content columns so fences use indentation relative to their list.
    list_content_indents = []
    for line in body.splitlines():
        if fence_marker is not None:
            closing = re.fullmatch(r"([ \t]*)(`{3,}|~{3,})[ \t]*", line)
            if closing:
                whitespace, marker = closing.groups()
                indentation = len(whitespace.expandtabs(4))
                relative_indent = indentation - fence_container_indent
                if (0 <= relative_indent <= 3
                        and marker[0] == fence_marker and len(marker) >= fence_length):
                    fence_marker = None
                    continue

            indentation = len(re.match(r"^[ \t]*", line).group(0).expandtabs(4))
            if not line.strip() or indentation >= fence_container_indent:
                continue
            fence_marker = None

        if line.strip():
            # CommonMark resolves thematic breaks before list item markers.
            thematic_break = re.fullmatch(
                r" {0,3}(?:\*(?:[ \t]*\*){2,}[ \t]*|-(?:[ \t]*-){2,}[ \t]*|_(?:[ \t]*_){2,}[ \t]*)",
                line,
            )
            if thematic_break:
                break_indent = len(re.match(r"^[ \t]*", line).group(0).expandtabs(4))
                while list_content_indents and break_indent < list_content_indents[-1]:
                    list_content_indents.pop()
                continue
            list_item = re.match(r"^([ \t]*)([-+*]|\d+[.)])([ \t]+)", line)
            if list_item:
                marker_indent = len(list_item.group(1).expandtabs(4))
                marker = list_item.group(2)
                padding = len(list_item.group(0).expandtabs(4)) - marker_indent - len(marker)
                # CommonMark uses one padding space when the marker has five or more.
                content_indent = marker_indent + len(marker) + (1 if padding > 4 else padding)
                while list_content_indents and list_content_indents[-1] > marker_indent:
                    list_content_indents.pop()
                parent_indent = list_content_indents[-1] if list_content_indents else 0
                if 0 <= marker_indent - parent_indent <= 3:
                    list_content_indents.append(content_indent)
            else:
                indentation = len(re.match(r"^[ \t]*", line).group(0).expandtabs(4))
                while list_content_indents and indentation < list_content_indents[-1]:
                    list_content_indents.pop()

        container_indent = list_content_indents[-1] if list_content_indents else 0
        opening = re.match(r"^([ \t]*)(?:(?:[-+*]|\d+[.)])[ \t]+)?(`{3,}|~{3,})", line)
        if opening:
            whitespace, marker = opening.groups()
            prefix = line[:opening.start(2)]
            absolute_indent = len(prefix.expandtabs(4))
            relative_indent = absolute_indent - container_indent
            # A backtick in the suffix makes this inline code, not a valid fence opener.
            valid_fence_suffix = marker[0] != "`" or "`" not in line[opening.end(2):]
            if valid_fence_suffix and 0 <= relative_indent <= 3:
                fence_container_indent = container_indent
                fence_marker = marker[0]
                fence_length = len(marker)
                continue

        if re.fullmatch(
            r"[ ]{0,3}\[TODO:[^\n]*\][ \t]*", line
        ):
            return False, "Skill instructions contain an unfinished TODO placeholder"

    return True, "Skill is valid!"


if __name__ == "__main__":
    if len(sys.argv) != 2:
        print("Usage: python quick_validate.py <skill_directory>")
        sys.exit(1)

    valid, message = validate_skill(sys.argv[1])
    print(message)
    sys.exit(0 if valid else 1)
