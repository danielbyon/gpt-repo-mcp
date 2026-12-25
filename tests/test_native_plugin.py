"""Check the committed portable package and catalog references without installing it."""
from __future__ import annotations

import json
from pathlib import Path
import re
import runpy
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from jsonschema.exceptions import ValidationError
from jsonschema.validators import validator_for
import yaml

ROOT = Path(__file__).resolve().parents[1]
PACKAGE = Path('plugins/gpt-repo-mcp')
ACTIVE_VERSION = json.loads((ROOT / PACKAGE / 'plugin.json').read_text())['version']
SKILLS = ('gpt-repo-mcp',)
SKILL_REFERENCES = (
    'discovery-and-identity.md',
    'registration.md',
    'activation-and-recovery.md',
    'repository-operations.md',
    'troubleshooting.md',
)
CATALOGS = ('.agents/plugins/marketplace.json', '.claude-plugin/marketplace.json')
REPOSITORY = 'https://github.com/danielbyon/gpt-repo-mcp.git'
PLUGIN_SCHEMA_PATH = Path('tests/fixtures/agent-plugin-schema-1.0.0.json')
MARKETPLACE_NAME = 'danielbyon-gpt-repo-mcp'


def release_semver_markers(skill: str) -> list[str]:
    return [line for line in skill.splitlines() if line.lstrip().startswith('Release SemVer')]


def git(root: Path, *args: str) -> str:
    return subprocess.run(['git', *args], cwd=root, check=True, capture_output=True,
                          text=True).stdout.strip()


def validate_catalog_metadata(catalog: dict, surface: str) -> None:
    """Check the native catalog fields required by each host's format."""
    if catalog.get('name') != MARKETPLACE_NAME or not isinstance(catalog.get('plugins'), list):
        raise ValueError('Expected the stable marketplace name and a plugin list')
    if surface == 'codex':
        if catalog.get('interface', {}).get('displayName') != 'GPT Repo MCP':
            raise ValueError('Codex marketplace display name is missing or incorrect')
    elif surface == 'claude':
        if catalog.get('owner', {}).get('name') != 'danielbyon':
            raise ValueError('Claude marketplace owner is missing or incorrect')
    else:
        raise ValueError(f'Unsupported catalog surface: {surface}')

    for entry in catalog['plugins']:
        if not isinstance(entry, dict) or not isinstance(entry.get('name'), str) or not entry['name']:
            raise ValueError('Catalog plugin entry needs a name')
        if not isinstance(entry.get('source'), dict):
            raise ValueError('Catalog plugin entry needs a source object')
        if surface == 'codex':
            if entry['name'] != 'gpt-repo-mcp':
                raise ValueError('Codex catalog contains an unexpected plugin entry')
            source = entry['source']
            ref = source.get('ref')
            if not isinstance(ref, str) or re.fullmatch(
                r'v(0|[1-9][0-9]*)[.](0|[1-9][0-9]*)[.](0|[1-9][0-9]*)', ref
            ) is None:
                raise ValueError('Codex plugin source ref must be a final vX.Y.Z tag')
            expected_source = {
                'source': 'git-subdir',
                'url': REPOSITORY,
                'path': './plugins/gpt-repo-mcp',
                'ref': ref,
            }
            if source != expected_source:
                raise ValueError('Codex plugin source must use the canonical repository and package path')
            policy = entry.get('policy')
            if not isinstance(policy, dict) or not all(
                isinstance(policy.get(field), str) and policy[field]
                for field in ('installation', 'authentication')
            ):
                raise ValueError('Codex plugin entry needs installation and authentication policy')
            if not isinstance(entry.get('category'), str) or not entry['category']:
                raise ValueError('Codex plugin entry needs a category')


def skill_frontmatter(text: str) -> dict:
    """Discovery requires a description even when the vendor skips empty strings."""
    match = re.match(r'\A---\r?\n(.*?)\r?\n---(?=\r?\n|\Z)', text, re.DOTALL)
    data = yaml.safe_load(match[1]) if match else None
    description = data.get('description') if isinstance(data, dict) else None
    if not isinstance(description, str) or not description.strip():
        raise ValueError('Skill description must be nonblank')
    return data


class NativePluginTests(unittest.TestCase):
    def test_discovery_description_is_required(self):
        for field in ('', 'description: ""', 'description: "   "', 'description: null'):
            with self.subTest(field=field), self.assertRaisesRegex(ValueError, 'nonblank'):
                skill_frontmatter(f'---\nname: example\n{field}\n---\n')
        self.assertEqual(skill_frontmatter('---\ndescription: Valid\n---\n')['description'], 'Valid')

    def test_vendored_validator_uses_utf8_and_rejects_blank_names(self):
        validate = runpy.run_path(
            str(ROOT / 'scripts/vendor/quick_validate.py'))['validate_skill']
        with tempfile.TemporaryDirectory() as directory:
            skill = Path(directory) / 'SKILL.md'
            skill.write_text('---\nname: valid-skill\ndescription: Café\n---\n', encoding='utf-8')
            with patch.object(Path, 'read_text', autospec=True, return_value=skill.read_text(encoding='utf-8')) as read:
                self.assertTrue(validate(skill.parent)[0])
                read.assert_called_once_with(skill, encoding='utf-8')
            for blank_name in ('""', '"   "'):
                skill.write_text(
                    f'---\nname: {blank_name}\ndescription: Present\n---\n', encoding='utf-8',
                )
                self.assertFalse(validate(skill.parent)[0])

    def test_vendored_validator_closes_only_matching_fences(self):
        validate = runpy.run_path(
            str(ROOT / 'scripts/vendor/quick_validate.py'))['validate_skill']
        with tempfile.TemporaryDirectory() as directory:
            skill = Path(directory) / 'SKILL.md'
            prefix = '---\nname: valid-skill\ndescription: Present\n---\n'
            cases = (
                ('````\n- ````\n[TODO: example]\n````\n', True),
                ('````\n```\n[TODO: example]\n````\n', True),
                ('~~~\n```\n[TODO: example]\n~~~\n', True),
                ('```\n- ```\n```\n[TODO: real]\n', False),
                ('- ~~~\n  content\n  ~~~\n[TODO: real]\n', False),
                ('- item\n\n  ```\n  example\n    ```\n\n[TODO: real]\n', False),
                ('- item\n\n    ```\n    [TODO: example]\n    ```\n', True),
                ('- item\n\n    ```\n    example\n  ```\n\n[TODO: real]\n', False),
                ('    - ```\n[TODO: real]\n', False),
                ('- item\n\n    ```\n    example\n\n[TODO: real]\n', False),
                ('- item\n\n  ```\n  [TODO: example]\n\n  content\n  ```\n', True),
                ('-     code\n\n  ```\n  example\n\n[TODO: real]\n', False),
                ('-    code\n\n  ```\n  example\n\n[TODO: real]\n', True),
                ('1.     code\n\n   ```\n   example\n\n[TODO: real]\n', False),
                ('1.    code\n\n   ```\n   example\n\n[TODO: real]\n', True),
                ('- outer\n  - inner\n\n    ```\n    [TODO: example]\n    ```\n', True),
                ('```\ncode\n\n[TODO: example]\n', True),
                ('```text\n[TODO: fenced example]\n```\n', True),
                ('```[TODO: inline example]```\n[TODO: real]\n', False),
                ('`[TODO: inline example]`\n', True),

            (
                "- - -\n\n   ```\n   example\n   ```\n[TODO: real]\n",
                False,
            ),
            (
                "- item\n\n  - - -\n\n    ```\n    [TODO: example]\n    ```\n",
                True,
            ),
            (
                "- outer\n  - inner\n  - - -\n\n    ```\n    [TODO: example]\n    ```\n",
                True,
            ),
            )
            for body, accepted in cases:
                with self.subTest(body=body):
                    skill.write_text(prefix + body, encoding='utf-8')
                    result, message = validate(skill.parent)
                    self.assertEqual(result, accepted, message)

    def test_vendored_skill_validator_keeps_description_length_limit(self):
        validate = runpy.run_path(
            str(ROOT / 'scripts/vendor/quick_validate.py'))['validate_skill']
        with tempfile.TemporaryDirectory() as directory:
            skill_path = Path(directory) / 'SKILL.md'
            for length, accepted in ((1024, True), (1025, False)):
                with self.subTest(description_length=length):
                    skill_path.write_text(
                        f'---\nname: sample-skill\ndescription: {"x" * length}\n---\n')
                    valid, message = validate(Path(directory))
                    self.assertEqual(valid, accepted, message)

    def test_portable_package_contains_only_manifest_skills_and_presentation_metadata(self):
        package = ROOT / PACKAGE
        self.assertTrue((package / 'plugin.json').is_file(), 'Portable manifest is missing')
        manifest = json.loads((package / 'plugin.json').read_text())
        self.assertEqual(manifest['name'], 'gpt-repo-mcp')
        self.assertRegex(manifest['version'], r'^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$')
        schema = json.loads((ROOT / PLUGIN_SCHEMA_PATH).read_text())
        self.assertEqual(manifest['$schema'], schema['$id'])
        validator = validator_for(schema)
        validator.check_schema(schema)
        manifest_validator = validator(schema)
        manifest_validator.validate(manifest)
        invalid_manifest = dict(manifest, unexpected='not allowed by the standard schema')
        with self.assertRaises(ValidationError):
            manifest_validator.validate(invalid_manifest)
        expected = {'plugin.json'} | {
            f'skills/{name}/{file}' for name in SKILLS
            for file in ('SKILL.md', 'agents/openai.yaml')
        } | {
            f'skills/{name}/references/{reference}'
            for name in SKILLS for reference in SKILL_REFERENCES
        }
        self.assertEqual(
            {p.relative_to(package).as_posix() for p in package.rglob('*') if p.is_file()},
            expected,
        )
        self.assertFalse(any(p.is_symlink() for p in package.rglob('*')))

    def test_skill_identity_matches_manifest_and_preserves_stable_ids(self):
        package = ROOT / PACKAGE
        self.assertTrue(package.is_dir(), 'Canonical plugin package is missing')
        for name in SKILLS:
            with self.subTest(skill=name):
                paths = [ROOT / path for path in git(
                    ROOT, 'ls-files', '--cached', '--others', '--exclude-standard',
                    f'*/{name}/SKILL.md',
                ).splitlines() if (ROOT / path).is_file()]
                self.assertEqual(paths, [package / 'skills' / name / 'SKILL.md'])
                skill = paths[0].read_text()
                valid, message = runpy.run_path(
                    str(ROOT / 'scripts/vendor/quick_validate.py'))['validate_skill'](paths[0].parent)
                self.assertTrue(valid, message)
                self.assertEqual(skill_frontmatter(skill)['name'], name)
                markers = release_semver_markers(skill)
                self.assertEqual(len(markers), 1)
                identity = f'Release SemVer: {ACTIVE_VERSION}'
                self.assertIn(markers[0], (identity, identity + ' (unreleased — skill not yet released)'))
                self.assertNotRegex(skill, r'\{\{(?:release_tag|source_revision|policy_revision|builder_revision)\}\}')
                self.assertNotRegex(skill, r'(?m)^(?:Source|Policy|Builder) revision:')
                metadata = yaml.safe_load((paths[0].parent / 'agents/openai.yaml').read_text())
                self.assertTrue(metadata['interface']['short_description'])

    def test_release_marker_count_includes_indented_duplicate(self):
        skill = (ROOT / PACKAGE / 'skills' / 'gpt-repo-mcp' / 'SKILL.md').read_text()
        markers = release_semver_markers(f'{skill}\n  Release SemVer: {ACTIVE_VERSION}')
        self.assertEqual(len(markers), 2)

    def test_skill_references_resolve_and_stay_compact(self):
        package = ROOT / PACKAGE
        skill = (package / 'skills' / 'gpt-repo-mcp' / 'SKILL.md').read_text()
        for reference in SKILL_REFERENCES:
            with self.subTest(reference=reference):
                self.assertIn(f'references/{reference}', skill)
                self.assertTrue((package / 'skills' / 'gpt-repo-mcp' / 'references' / reference).is_file())
        # The entry point stays compact; operational detail lives in references.
        self.assertLess(len(skill.splitlines()), 140)

    def test_catalogs_stay_empty_before_promotion(self):
        for path in CATALOGS:
            with self.subTest(path=path):
                catalog = json.loads((ROOT / path).read_text())
                validate_catalog_metadata(catalog, 'claude' if path.startswith('.claude-plugin') else 'codex')
                self.assertEqual(catalog['plugins'], [])

    def test_codex_catalog_requires_canonical_source_metadata(self):
        source = {
            'source': 'git-subdir',
            'url': REPOSITORY,
            'path': './plugins/gpt-repo-mcp',
            'ref': 'v1.2.3',
        }

        def make_catalog(plugin_source):
            return {
                'name': MARKETPLACE_NAME,
                'interface': {'displayName': 'GPT Repo MCP'},
                'plugins': [{
                    'name': 'gpt-repo-mcp',
                    'source': plugin_source,
                    'policy': {'installation': 'manual', 'authentication': 'required'},
                    'category': 'developer-tools',
                }],
            }

        validate_catalog_metadata(make_catalog(source), 'codex')

        invalid_sources = [
            'git-subdir',
            {**source, 'source': 'github'},
            {**source, 'url': 'https://example.invalid/other.git'},
            {**source, 'path': './other-package'},
            {**source, 'ref': 'v1.2.3\n'},
        ]
        for invalid_source in invalid_sources:
            with self.subTest(source=invalid_source):
                with self.assertRaisesRegex(ValueError, 'source|final vX.Y.Z'):
                    validate_catalog_metadata(make_catalog(invalid_source), 'codex')

    def test_manifest_version_matches_package_version(self):
        manifest = json.loads((ROOT / PACKAGE / 'plugin.json').read_text())
        package = json.loads((ROOT / 'package.json').read_text())
        self.assertEqual(manifest['version'], package['version'])


if __name__ == '__main__':
    unittest.main()
