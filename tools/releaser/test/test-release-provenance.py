#!/usr/bin/env python3
"""Run the release workflows in temporary workspaces with `npm run test:integration`."""

import base64
import hashlib
import itertools
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import tempfile
import textwrap
import unittest


ROOT = Path(__file__).resolve().parents[3]
WORKFLOWS = ROOT / ".github/workflows"
WORKFLOW = (WORKFLOWS / "push-release-assets.yml").read_text()


def step_command(name, workflow=WORKFLOW, indent=6):
    """Extract a named workflow step and reproduce its Bash error and pipe handling."""
    prefix = " " * indent
    step = workflow.split(f"{prefix}- name: {name}\n", 1)[1]
    header, script = step.split(f"{prefix}  run: |\n", 1)
    lines = itertools.takewhile(
        lambda line: not line.strip() or line.startswith(f"{prefix}    "), script.splitlines()
    )
    script = textwrap.dedent("\n".join(lines))
    # Run the same compiled steps in the test's temporary Git and artifact directories.
    dist = ROOT / "tools/releaser/dist"
    for path in ("tools/releaser/dist/", "./tools/releaser/dist/"):
        script = script.replace(f"node {path}", f"node {shlex.quote(str(dist))}/")
    bash = shutil.which("bash")
    if f"{prefix}  shell: bash\n" in header:
        return [bash, "--noprofile", "--norc", "-eo", "pipefail", "-c", script]
    return [bash, "-e", "-c", script]


def digest(contents):
    return hashlib.sha256(contents).hexdigest()


def release_row(tag, draft=False, prerelease=False):
    return json.dumps({"tag_name": tag, "draft": draft, "prerelease": prerelease,
                       "published_at": None if draft else "2026-01-01T00:00:00Z"})


def bundle(contents, trusted=True, source="source-a", repository="kubernetes-sigs/headlamp"):
    """Build a test attestation with independent payload, source and trust controls."""
    statement = {
        "subject": [{"digest": {"sha256": digest(contents)}}],
        "predicate": {
            "buildDefinition": {
                "resolvedDependencies": [
                    {
                        "uri": f"git+https://github.com/{repository}@refs/heads/main",
                        "digest": {"gitCommit": source},
                    }
                ]
            }
        },
    }
    return {
        "trusted": trusted,
        "dsseEnvelope": {
            "payload": base64.b64encode(json.dumps(statement).encode()).decode()
        },
    }


class ReleaseChannelTests(unittest.TestCase):
    """Run version selection steps in isolation, without dispatching a release."""

    def run_step(self, workflow, step, success=True, chart=None, tags=None, **inputs):
        """Return the GitHub outputs of one step in an isolated workspace."""
        source = (WORKFLOWS / f"{workflow}.yml").read_text()
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "output"
            output.touch()
            if step == "Get headlamp latest tag":
                if tags:
                    subprocess.run(["git", "init", "-q"], cwd=directory, check=True)
                    subprocess.run([
                        "git", "-c", "user.name=Test", "-c", "user.email=test@example.com",
                        "commit", "--no-gpg-sign", "--allow-empty", "-qm", "fixture"
                    ], cwd=directory, check=True)
                    for tag in tags:
                        subprocess.run(["git", "tag", "--no-sign", tag], cwd=directory, check=True)
            if chart is not None:
                path = Path(directory) / "charts/headlamp/Chart.yaml"
                path.parent.mkdir(parents=True)
                path.write_text("name: headlamp\n" + chart)
            result = subprocess.run(
                step_command(step, source), cwd=directory, capture_output=True, text=True,
                env={**os.environ, "GITHUB_ENV": str(output), "GITHUB_OUTPUT": str(output),
                     "GITHUB_REPOSITORY": "kubernetes-sigs/headlamp", **inputs},
            )
            self.assertEqual(result.returncode == 0, success, result.stdout + result.stderr)
            if not success:
                self.assertIn("::error::", result.stdout)
            return output.read_text().strip()

    def test_draft_display_names(self):
        """Only valid prereleases receive the prefix recognized by older desktop clients."""
        for suffix in ("", "-alpha.1", "-beta.1", "-rc.0", "-rc.1"):
            version = "0.47.0" + suffix
            expected = "headlamp-" + version if suffix else version
            with self.subTest(version=version):
                self.assertEqual(self.run_step(
                    "draft-release", "Select release display name", RELEASE_NAME=version
                ), f"name={expected}")
        for version in ("", "v0.47.0", "0.47.0rc1", "0.47.0-rc.01", "0.47.0-01", "0.47.0+build"):
            with self.subTest(version=version):
                self.run_step("draft-release", "Select release display name",
                              success=False, RELEASE_NAME=version)

    def test_chart_waits_for_both_image_and_app_publication_in_either_order(self):
        chart = 'version: 0.47.1\nappVersion: "0.47.0"\n'
        tag = "v0.47.0"
        published = release_row(tag)
        with tempfile.TemporaryDirectory() as tools:
            gh = Path(tools) / "gh"
            gh.write_text(textwrap.dedent("""\
                #!/bin/sh
                case "$*" in
                  *branch=v0.47.0*) echo "$RUNS";;
                  *--paginate*headlamp/releases*) echo "$RELEASES";;
                  *) exit 1;;
                esac
            """))
            gh.chmod(0o755)
            self.run_step("helm-chart-release", "Check chart image build", success=False, chart=chart,
                          PATH=tools + os.pathsep + os.environ["PATH"], RUNS="unknown",
                          GITHUB_EVENT_NAME="push", RELEASES=published)
            for event, requested, runs, releases, expected in (
                ("push", "", "1", "", ""),
                ("push", "", "1", release_row("v0.46.0"), ""),
                ("push", "", "1", json.dumps({"tag_name": tag, "draft": False,
                                              "prerelease": False, "published_at": None}), ""),
                ("workflow_run", tag, "1", release_row(tag, draft=True), ""),
                ("workflow_run", tag, "1", release_row(tag, prerelease=True), ""),
                ("workflow_run", tag, "1", release_row("v0.46.0"), ""),
                ("workflow_dispatch", tag, "1", published, "ready=true"),
                ("workflow_dispatch", tag, "0", published, ""),
                ("workflow_run", tag, "0", published, "ready=true"),
                ("workflow_run", "v0.46.1", "1", published, ""),
                ("workflow_dispatch", "v0.46.1", "1", published, ""),
                ("workflow_dispatch", "", "1", published, "ready=true"),
            ):
                with self.subTest(event=event, tag=requested, runs=runs, releases=releases):
                    self.assertEqual(self.run_step(
                        "helm-chart-release", "Check chart image build", chart=chart,
                        PATH=tools + os.pathsep + os.environ["PATH"], RUNS=runs,
                        GITHUB_EVENT_NAME=event, TRIGGERED_TAG=requested, RELEASES=releases,
                    ), expected)

    def test_stable_chart_and_app_versions(self):
        """Check both YAML scalars, including quoted versions and embedded whitespace."""
        for version, app_version, blocked in (
            ('"0.47.0"', "'0.47.0'", "false"),
            ("0.47.0-beta.1", "0.47.0", "true"),
            ("0.47.0", '"0.47.0-rc.1"', "true"),
            ("0.47.0", '"0.47.0 candidate"', "true"),
            ("0.47.0", "", "true"),
        ):
            with self.subTest(version=version, app_version=app_version):
                result = self.run_step(
                    "helm-chart-release", "Validate stable chart versions",
                    chart=f"version: {version}\nappVersion: {app_version}\n",
                )
                self.assertEqual(result, f"has-unstable-version={blocked}")


class ReleaseProvenanceTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        for directory in ("bin", "flattened-artifacts", "provenance", "remote"):
            (self.root / directory).mkdir()
        self.assets = []
        self.add_asset("checksums.txt", b"")
        self.add_asset("headlamp-1.2.3.intoto.jsonl", b"")
        self.add_asset("checksums.txt.sigstore.json", b"signature")
        (self.root / "flattened-artifacts/new.exe").write_bytes(b"new")
        self.write_bundles("provenance/new.intoto.jsonl", [bundle(b"new")])
        self.write_tool("gh", """
            import json, os, pathlib, shutil, sys
            root = pathlib.Path.cwd()
            if sys.argv[1:3] == ["run", "download"]:
                assert sys.argv[sys.argv.index("--repo") + 1] == os.environ["EXPECTED_REPOSITORY"]
                shutil.copytree(root / ("run-" + sys.argv[3]), sys.argv[sys.argv.index("--dir") + 1])
                sys.exit(0)
            failure_path = root / "api-failure.json"
            failure = json.loads(failure_path.read_text()) if failure_path.exists() else {}
            endpoint = next(arg for arg in sys.argv if arg.startswith("repos/"))
            assert endpoint.startswith("repos/" + os.environ["GITHUB_REPOSITORY"] + "/")
            if endpoint == failure.get("endpoint") and "status" in failure:
                assert sys.argv[1:4] == ["api", "--method", "GET"]
                counter = root / "reads"
                attempts = int(counter.read_text()) + 1 if counter.exists() else 1
                counter.write_text(str(attempts))
                if attempts <= failure["failures"]:
                    print("incomplete page")
                    sys.exit(f'gh: interrupted (HTTP {failure["status"]})')
                failure = {}
            if "/actions/runs/" in endpoint:
                if "/jobs?" in endpoint:
                    print((root / "successful-jobs").read_text())
                else:
                    print((root / (endpoint.split("/")[-1] + ".json")).read_text())
            elif endpoint.endswith("/releases"):
                print(json.dumps(failure.get("releases", [
                    {"id": 122, "name": "1.2.3", "tag_name": "v1.2.2"},
                    {"id": 123, "name": "1.2.3", "tag_name": "v1.2.3"},
                ])))
            elif endpoint.endswith("/123/assets"):
                assets = json.loads((root / "assets.json").read_text())
                delayed = root / "delay-manifest"
                if delayed.exists():
                    delayed.unlink()
                    assets = [item for item in assets if item["name"] != "checksums.txt"]
                for asset in assets[:failure.get("asset_count", len(assets))]:
                    print(json.dumps(asset))
            else:
                sys.stdout.buffer.write((root / "remote" / endpoint.rsplit("/", 1)[1]).read_bytes())
            if endpoint == failure.get("endpoint"):
                print("API request failed", file=sys.stderr)
                sys.exit(1)
        """)
        # Only external signing and verification are stubbed; hashing is real.
        self.write_tool("cosign", """
            import hashlib, json, os, pathlib, sys
            args = sys.argv
            path = pathlib.Path(args[args.index("--bundle") + 1])
            if args[1] == "sign-blob":
                path.write_text(hashlib.sha256(pathlib.Path(args[-1]).read_bytes()).hexdigest())
                sys.exit(0)
            bundle = json.loads(path.read_text())
            required = {
                "--type": "https://slsa.dev/provenance/v1",
                "--certificate-identity-regexp": "^https://github\\\\.com/" + os.environ["GITHUB_REPOSITORY"] + "/\\\\.github/workflows/app-artifacts-(linux|mac|win)\\\\.yml@",
                "--certificate-oidc-issuer": "https://token.actions.githubusercontent.com",
                "--digestAlg": "sha256",
            }
            assert args[1] == "verify-blob-attestation"
            for flag, value in required.items():
                assert args[args.index(flag) + 1] == value
            sys.exit(0 if bundle["trusted"] else 1)
        """)

    def write_tool(self, name, source):
        tool = self.root / "bin" / name
        tool.write_text("#!/usr/bin/env python3\n" + textwrap.dedent(source))
        tool.chmod(0o755)

    def add_asset(self, name, contents):
        asset_id = str(len(self.assets) + 1)
        self.assets.append({"id": int(asset_id), "name": name})
        (self.root / "remote" / asset_id).write_bytes(contents)
        return asset_id

    def write_bundles(self, path, bundles):
        (self.root / path).write_text("".join(json.dumps(b) + "\n" for b in bundles))

    def retained_asset(
        self, manifest=True, trusted=True, contents=b"retained", source="source-a"
    ):
        """Seed a retained DMG and its provenance, optionally omitting its checksum."""
        self.add_asset("retained.dmg", contents)
        if manifest:
            (self.root / "remote/1").write_text(f"{digest(b'retained')}  retained.dmg\n")
        self.write_bundles("remote/2", [bundle(b"retained", trusted, source)])

    def run_checks(self, success=True, version="1.2.3"):
        """Run collection and verification in order, returning diagnostics from the last step."""
        (self.root / "assets.json").write_text(json.dumps(self.assets))
        env = {
            **os.environ,
            "PATH": str(self.root / "bin") + os.pathsep + os.environ["PATH"],
            "GITHUB_REPOSITORY": "kubernetes-sigs/headlamp",
            "GITHUB_ENV": str(self.root / "env"),
            "RELEASE_NAME": version,
            "EXPECTED_SOURCE_SHA": "source-a",
        }
        for name in ("Collect build provenance", "Verify build provenance"):
            result = subprocess.run(
                step_command(name),
                cwd=self.root, env=env, text=True, capture_output=True,
            )
            if result.returncode:
                break
        self.assertEqual(result.returncode == 0, success, result.stdout + result.stderr)
        return result.stdout + result.stderr

    def test_builds_to_signed_draft_round_trip(self):
        self.signed_draft("kubernetes-sigs/headlamp")

    def signed_draft(self, repository):
        """Exercise the real uploader and verify-assets CLI, using only local GitHub fixtures."""
        uploader = ROOT / "app/scripts/push-release-assets"
        self.assertTrue((uploader / "node_modules/octokit").exists(), "Install uploader dependencies first")
        (self.root / "app/scripts").mkdir(parents=True)
        (self.root / "app/scripts/push-release-assets").symlink_to(uploader, target_is_directory=True)
        (self.root / "flattened-artifacts/new.exe").unlink()
        (self.root / "provenance/new.intoto.jsonl").unlink()
        (self.root / "assets.json").write_text(json.dumps(self.assets))
        self.write_tool("git", """
            import sys
            assert sys.argv[1] == "ls-remote"
            if "refs/heads/hl-rc-1.2.3" in sys.argv:
                print("source-a\\trefs/heads/hl-rc-1.2.3")
        """)
        payloads = {
            "mac": "Headlamp-1.2.3-mac-arm64.dmg",
            "win": "Headlamp-1.2.3-win-x64.exe",
            "linux": "Headlamp-1.2.3-linux-x64.tar.gz",
        }
        for run_id, (platform, name) in enumerate(payloads.items(), 1):
            (self.root / f"{run_id}.json").write_text(json.dumps({
                "conclusion": "success", "event": "workflow_dispatch",
                "path": f".github/workflows/app-artifacts-{platform}.yml",
                "head_branch": "hl-rc-1.2.3", "head_sha": "source-a",
            }))
            folder = self.root / f"run-{run_id}/bundle"
            folder.mkdir(parents=True)
            (folder / name).write_bytes(platform.encode())
            (folder / f"{name}.blockmap").write_bytes(b"not a release asset")
            self.write_bundles(folder / f"{platform}.intoto.jsonl",
                               [bundle(platform.encode(), repository=repository)])

        github_env = self.root / "env"
        preload = Path(__file__).resolve().parent / "fixtures/release-api.mjs"
        env = {
            **os.environ, "PATH": str(self.root / "bin") + os.pathsep + os.environ["PATH"],
            "GITHUB_ENV": str(github_env), "GITHUB_REPOSITORY": repository,
            "EXPECTED_REPOSITORY": repository, "GITHUB_ACTIONS": "true",
            "GITHUB_TOKEN": "test", "NODE_OPTIONS": f"--import={preload.as_uri()}",
            "RELEASE_NAME": "1.2.3", "RUN_IDS": "1,2,3", "FORCE": "false",
        }

        def execute(step, success=True):
            result = subprocess.run(step_command(step), cwd=self.root, env=env,
                                    text=True, capture_output=True)
            self.assertEqual(result.returncode == 0, success, step + result.stdout + result.stderr)
            if github_env.exists():
                env.update(line.split("=", 1) for line in github_env.read_text().splitlines())
            return result.stdout + result.stderr

        if repository == "kubernetes-sigs/headlamp":
            jobs = self.root / "successful-jobs"
            jobs.write_text("verify-notarization (x86)\n")
            self.assertIn("notarization", execute("Validate source build runs", success=False))
            self.assertFalse(github_env.exists())
            jobs.write_text("verify-notarization (x86)\nverify-notarization (arm64)\n")
        for step in (
            "Validate source build runs", "Download artifacts from workflow runs",
            "Prepare artifacts for upload", "Collect build provenance", "Verify build provenance",
            "Upload assets to release", "Download checksums.txt",
            "Sign checksums.txt with cosign (keyless)", "Upload signature and provenance to release",
            "Verify signature and provenance were attached",
        ):
            diagnostics = execute(step)
            if step == "Upload assets to release":
                self.assertIn("Confirmed upload of checksums.txt by SHA-256", diagnostics)
                (self.root / "delay-manifest").touch()

        changes = (self.root / "changes").read_text().splitlines()
        self.assertEqual(changes.count("upload checksums.txt"), 1)
        self.assertEqual(changes[0], "delete checksums.txt.sigstore.json")
        self.assertEqual(changes[-2:], ["upload headlamp-1.2.3.intoto.jsonl", "upload checksums.txt.sigstore.json"])
        attached = {item["name"]: (self.root / "remote" / str(item["id"])).read_bytes()
                    for item in json.loads((self.root / "assets.json").read_text())}
        self.assertEqual(set(attached), set(payloads.values()) | {
            "checksums.txt", "checksums.txt.sigstore.json", "headlamp-1.2.3.intoto.jsonl"
        })
        expected = sorted(f"{digest(data.encode())}  {name}" for data, name in payloads.items())
        self.assertEqual(sorted(attached["checksums.txt"].decode().splitlines()), expected)
        self.assertEqual(attached["checksums.txt.sigstore.json"].decode(), digest(attached["checksums.txt"]))
        self.assertEqual(len(attached["headlamp-1.2.3.intoto.jsonl"].splitlines()), 3)

    def test_ambiguous_manifest_is_not_signed(self):
        self.add_asset("checksums.txt", b"another manifest")
        (self.root / "assets.json").write_text(json.dumps(self.assets))
        result = subprocess.run(
            step_command("Download checksums.txt"), cwd=self.root, text=True, capture_output=True,
            env={**os.environ, "PATH": str(self.root / "bin") + os.pathsep + os.environ["PATH"],
                 "GITHUB_REPOSITORY": "kubernetes-sigs/headlamp", "RELEASE_ID": "123"})
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Expected one uploaded checksum manifest", result.stdout)
        self.assertFalse((self.root / "temp-checksums/checksums.txt").exists())

    def test_existing_draft_is_not_overwritten(self):
        workflow = (WORKFLOWS / "draft-release.yml").read_text()
        self.write_tool("gh", """
            import os, sys
            assert '--paginate' in sys.argv
            assert 'env.RELEASE_DISPLAY_NAME' in sys.argv[-1] and 'env.RELEASE_TAG' in sys.argv[-1]
            print(os.environ['MATCH'])
        """)
        for match in ("", "123"):
            result = subprocess.run(
                step_command("Refuse to overwrite an existing release", workflow),
                cwd=self.root, text=True, capture_output=True, env={
                    **os.environ, "PATH": str(self.root / "bin") + os.pathsep + os.environ["PATH"],
                    "MATCH": match, "RELEASE_TAG": "v1.2.3", "RELEASE_DISPLAY_NAME": "1.2.3",
                    "GITHUB_REPOSITORY": "kubernetes-sigs/headlamp",
                })
            self.assertEqual(result.returncode == 0, not match, result.stdout + result.stderr)
            if match:
                self.assertIn("Refusing to overwrite", result.stdout)

    def test_annotated_tag_takes_precedence_over_moved_or_deleted_branch(self):
        """Repairs must follow the peeled tag commit even after the release branch changes."""
        branch = "hl-rc-0.47.0-rc.1"

        def git(*args):
            """Run Git in the isolated release repository, never against GitHub."""
            return subprocess.check_output(
                ["git", "-c", "user.name=Test", "-c", "user.email=test@example.com",
                 "-c", "commit.gpgsign=false", *args], cwd=self.root, text=True,
            ).strip()

        git("init", "-q", "-b", branch)
        git("remote", "add", "origin", ".")
        git("commit", "-q", "--allow-empty", "-m", "tested")
        tested = git("rev-parse", "HEAD")
        self.write_tool("gh", """
            import json, os
            print(json.dumps({
                "conclusion": "success", "event": "workflow_dispatch",
                "path": ".github/workflows/app-artifacts-linux.yml",
                "head_branch": os.environ["BUILD_BRANCH"], "head_sha": os.environ["BUILD_SHA"],
            }))
        """)

        def validate(sha, force=False, success=True, runs="27"):
            """Check the selected source commit emitted for provenance verification."""
            output = self.root / "env"
            output.unlink(missing_ok=True)
            result = subprocess.run(
                step_command("Validate source build runs"), cwd=self.root,
                env={
                    **os.environ, "PATH": str(self.root / "bin") + os.pathsep + os.environ["PATH"],
                    "GITHUB_ENV": str(output), "RELEASE_NAME": "0.47.0-rc.1", "RUN_IDS": runs,
                    "GITHUB_REPOSITORY": "kubernetes-sigs/headlamp",
                    "BUILD_BRANCH": branch, "BUILD_SHA": sha, "FORCE": str(force).lower(),
                },
                capture_output=True, text=True,
            )
            self.assertEqual(result.returncode == 0, success, result.stdout + result.stderr)
            if success:
                self.assertIn(f"EXPECTED_SOURCE_SHA={tested}", output.read_text())
            else:
                self.assertFalse(output.exists())

        validate(tested)
        validate(tested, runs="27,28", success=False)
        validate(tested, force=True, success=False)
        git("tag", "-a", "v0.47.0-rc.1", "-m", "release")
        git("commit", "-q", "--allow-empty", "-m", "later")
        validate(git("rev-parse", "HEAD"), force=True, success=False)
        validate(tested, force=True)
        git("branch", "-m", "unrelated")
        validate(tested, force=True)

    def test_rejected_build_metadata_never_exports_download_ids(self):
        self.write_tool("git", 'print("source-a\\trefs/heads/hl-rc-1.2.3")')
        build = {"event": "workflow_dispatch", "conclusion": "success", "head_sha": "source-a",
                 "path": ".github/workflows/app-artifacts-linux.yml", "head_branch": "hl-rc-1.2.3"}
        for ids, changes, error in (
            ("1,2,3,4", {}, "numeric workflow run IDs"),
            ("1,unknown", {}, "numeric workflow run IDs"),
            ("1", {"event": "push"}, "successful workflow dispatch"),
            ("1", {"conclusion": "failure"}, "successful workflow dispatch"),
            ("1", {"path": ".github/workflows/app.yml"}, "Unexpected workflow"),
            ("1", {"head_branch": "main"}, "same release ref"),
            ("1", {"head_branch": "v1.2.3"}, "matching remote release ref"),
            ("1,2", {"head_branch": "rc-1.2.3", "path": ".github/workflows/app-artifacts-win.yml"},
             "same release ref"),
        ):
            with self.subTest(ids=ids, changes=changes):
                (self.root / "1.json").write_text(json.dumps(build))
                (self.root / f"{ids.split(',')[-1]}.json").write_text(json.dumps({**build, **changes}))
                result = subprocess.run(step_command("Validate source build runs"), cwd=self.root,
                                        capture_output=True, text=True, env={
                                            **os.environ, "PATH": str(self.root / "bin") + os.pathsep + os.environ["PATH"],
                                            "GITHUB_ENV": str(self.root / "env"), "GITHUB_REPOSITORY": "kubernetes-sigs/headlamp",
                                            "RELEASE_NAME": "1.2.3", "RUN_IDS": ids, "FORCE": "false",
                                        })
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(error, result.stdout)
                self.assertFalse((self.root / "env").exists())

    def test_prerelease_staging_excludes_msis_and_hidden_files_and_requires_a_payload(self):
        folder = self.root / "artifacts/windows"
        folder.mkdir(parents=True)
        (self.root / "flattened-artifacts/new.exe").unlink()
        (folder / "installer.MSI").touch()
        (folder / ".metadata").touch()
        (folder / ".hidden").mkdir()
        (folder / ".hidden/extra.exe").touch()
        installer = "Headlamp-1.2.3-rc.1-win-x64.exe"
        for has_exe in (False, True):
            if has_exe:
                (folder / installer).touch()
            result = subprocess.run(step_command("Prepare artifacts for upload"), cwd=self.root,
                                    env={**os.environ, "RELEASE_NAME": "1.2.3-rc.1"},
                                    capture_output=True, text=True)
            self.assertEqual(result.returncode == 0, has_exe, result.stdout + result.stderr)
            self.assertEqual([p.name for p in (self.root / "flattened-artifacts").iterdir()],
                             [installer] if has_exe else [])

    def test_staging_refuses_the_wrong_release_and_reserved_metadata(self):
        folder = self.root / "artifacts/linux"
        folder.mkdir(parents=True)
        for name in ("Headlamp-1.2.2-linux-x64.AppImage", "headlamp_1.2.3-1_amd64.deb", "checksums.txt"):
            with self.subTest(name=name):
                (folder / name).touch()
                result = subprocess.run(step_command("Prepare artifacts for upload"), cwd=self.root,
                                        env={**os.environ, "RELEASE_NAME": "1.2.3-rc.1"},
                                        capture_output=True, text=True)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(f"Unexpected desktop artifact for v1.2.3-rc.1: {name}", result.stdout)
                self.assertFalse((self.root / "flattened-artifacts" / name).exists())
                (folder / name).unlink()

    def test_duplicate_artifact_names_are_not_overwritten(self):
        for run in ("a", "b"):
            folder = self.root / "artifacts" / run
            folder.mkdir(parents=True)
            (folder / "Headlamp-1.2.3-win-x64.exe").write_text(run)
        result = subprocess.run(step_command("Prepare artifacts for upload"), cwd=self.root,
                                env={**os.environ, "RELEASE_NAME": "1.2.3"}, text=True, capture_output=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Duplicate artifact filename: Headlamp-1.2.3-win-x64.exe", result.stdout)

    def test_retained_msi_blocks_prerelease_repair(self):
        (self.root / "api-failure.json").write_text(json.dumps({
            "releases": [{"id": 123, "tag_name": "v1.2.3-rc.1"}]
        }))
        self.assets[1]["name"] = "headlamp-1.2.3-rc.1.intoto.jsonl"
        self.add_asset("old.MSI", b"old")
        self.assertIn("Remove prerelease MSI", self.run_checks(False, "1.2.3-rc.1"))

    def test_first_upload_to_empty_draft(self):
        self.assets.clear()
        self.run_checks()
        self.assertEqual((self.root / "env").read_text().strip(), "RELEASE_ID=123")

    def test_first_upload_ignores_release_metadata(self):
        self.run_checks()

    def test_missing_or_ambiguous_tag_stops_upload(self):
        for count in (0, 2):
            with self.subTest(count=count):
                (self.root / "api-failure.json").write_text(json.dumps({
                    "releases": [{"id": i + 1, "tag_name": "v1.2.3"} for i in range(count)]
                }))
                self.assertIn("exactly one release", self.run_checks(success=False))
                self.assertFalse((self.root / "env").exists())

    def test_partial_upload_preserves_retained_provenance(self):
        self.retained_asset()
        self.run_checks()
        combined = (self.root / "temp-checksums/headlamp-1.2.3.intoto.jsonl").read_text()
        self.assertEqual(len(combined.splitlines()), 2)

    def test_retained_asset_without_manifest_is_rejected(self):
        self.retained_asset(manifest=False)
        self.assertIn("Retained asset retained.dmg", self.run_checks(success=False))

    def test_interrupted_replacement_requires_the_missing_payload(self):
        self.retained_asset()
        self.assets = [
            asset for asset in self.assets
            if asset["name"] not in ("retained.dmg", "checksums.txt.sigstore.json")
        ]
        for ending in ("\n", ""):
            with self.subTest(ending=ending):
                (self.root / "remote/1").write_text(f"{digest(b'retained')}  retained.dmg{ending}")
                self.assertIn("retained.dmg listed in checksums.txt is missing",
                              self.run_checks(success=False))

        (self.root / "flattened-artifacts/retained.dmg").write_bytes(b"retained")
        self.run_checks()

    def test_incomplete_manifest_is_rejected(self):
        self.retained_asset()
        self.add_asset("unlisted.msi", b"unlisted")
        self.assertIn("Retained asset unlisted.msi", self.run_checks(success=False))

    def test_retained_asset_with_wrong_digest_is_rejected(self):
        self.retained_asset(contents=b"changed")
        self.assertIn("different digest", self.run_checks(success=False))

    def test_replacing_unlisted_asset_repairs_manifest(self):
        self.retained_asset(manifest=False)
        (self.root / "flattened-artifacts/retained.dmg").write_bytes(b"retained")
        self.run_checks()

    def test_untrusted_retained_provenance_is_rejected(self):
        self.retained_asset(trusted=False)
        self.assertIn("No verified build provenance", self.run_checks(success=False))

    def test_retained_asset_from_another_source_commit_is_rejected(self):
        """A trusted signature alone cannot authorize payloads built from a different commit."""
        self.retained_asset(source="source-b")
        self.assertIn("does not identify source source-a", self.run_checks(success=False))

    def test_missing_new_provenance_is_rejected(self):
        (self.root / "provenance/new.intoto.jsonl").write_text("")
        self.assertIn("No verified build provenance", self.run_checks(success=False))

    def test_retained_download_failure_is_rejected(self):
        self.retained_asset()
        (self.root / "remote/4").unlink()
        self.run_checks(success=False)

    def test_transient_page_retries_discard_partial_output_and_stop_at_the_limit(self):
        self.write_tool("sleep", """
            import sys
            with open("delays", "a") as log:
                log.write(sys.argv[1])
        """)
        for status, failures, delays in ((503, 1, "1"), (502, 5, "124"), (403, 1, "")):
            with self.subTest(status=status):
                (self.root / "reads").unlink(missing_ok=True)
                (self.root / "delays").write_text("")
                (self.root / "api-failure.json").write_text(json.dumps({
                    "endpoint": "repos/kubernetes-sigs/headlamp/releases/123/assets",
                    "status": status, "failures": failures,
                }))
                diagnostics = self.run_checks(success=status == 503)
                if status != 503:
                    self.assertIn(f"HTTP {status}", diagnostics)
                self.assertEqual(int((self.root / "reads").read_text()), len(delays) + 1)
                self.assertEqual((self.root / "delays").read_text(), delays)

    def test_unavailable_github_cli_is_not_an_empty_release_listing(self):
        tools = self.root / "node-only"
        tools.mkdir()
        (tools / "node").symlink_to(shutil.which("node"))
        result = subprocess.run(
            step_command("Collect build provenance"), cwd=self.root, text=True, capture_output=True,
            env={**os.environ, "PATH": str(tools), "RELEASE_NAME": "1.2.3",
                 "GITHUB_REPOSITORY": "kubernetes-sigs/headlamp", "GITHUB_ENV": str(self.root / "env")})
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("ENOENT", result.stdout)
        self.assertFalse((self.root / "env").exists())

    def test_failed_empty_asset_listing_stops_collection(self):
        (self.root / "api-failure.json").write_text(json.dumps({
            "endpoint": "repos/kubernetes-sigs/headlamp/releases/123/assets",
            "asset_count": 0,
        }))
        self.assertIn("API request failed", self.run_checks(success=False))
        self.assertFalse((self.root / "temp-checksums/headlamp-1.2.3.intoto.jsonl").exists())

    def test_failed_partial_asset_listing_stops_collection(self):
        self.retained_asset()
        (self.root / "api-failure.json").write_text(json.dumps({
            "endpoint": "repos/kubernetes-sigs/headlamp/releases/123/assets",
            "asset_count": 3,
        }))
        self.assertIn("API request failed", self.run_checks(success=False))
        self.assertFalse((self.root / "temp-checksums/headlamp-1.2.3.intoto.jsonl").exists())

    def test_failed_download_with_matching_digest_is_rejected(self):
        self.retained_asset()
        (self.root / "api-failure.json").write_text(json.dumps({
            "endpoint": "repos/kubernetes-sigs/headlamp/releases/assets/4",
        }))
        self.assertIn("API request failed", self.run_checks(success=False))


class ChartVerificationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        (self.root / "bin").mkdir()
        self.workflow = (WORKFLOWS / "helm-chart-release.yml").read_text()
        self.config = {
            "commit": "current",
            "package": "published-chart",
            "signature": "published-chart",
            "provenance": "published-chart",
            "identity": "https://github.com/kubernetes-sigs/headlamp/"
                        ".github/workflows/helm-chart-release.yml@refs/heads/main",
        }
        self.write_tool("helm", """
            print("name: headlamp\\nversion: 1.2.3")
        """)
        self.write_tool("gh", """
            import json, pathlib, sys
            root = pathlib.Path.cwd()
            config = json.loads((root / "config.json").read_text())
            args = sys.argv[1:]
            if args[0] == "api":
                if config.get("api_failure"):
                    sys.exit("API request failed")
                print(config["commit"])
            elif args[:2] == ["release", "download"]:
                asset = args[args.index("--pattern") + 1]
                directory = pathlib.Path(args[args.index("--dir") + 1])
                with (root / "downloads").open("a") as log:
                    log.write(asset + "\\n")
                if asset == config.get("missing"):
                    sys.exit("Asset unavailable: " + asset)
                if asset.endswith(".sigstore.json"):
                    contents = json.dumps({"digest_of": config["signature"], "identity": config["identity"]})
                elif asset.endswith(".intoto.jsonl"):
                    contents = json.dumps({"digest_of": config["provenance"], "identity": config["identity"]})
                else:
                    contents = config["package"]
                (directory / asset).write_text(contents)
            else:
                sys.exit("Unexpected gh command")
        """)
        self.write_tool("cosign", """
            import json, pathlib, sys
            args = sys.argv[1:]
            bundle = json.loads(pathlib.Path(args[args.index("--bundle") + 1]).read_text())
            assert args[args.index("--certificate-identity") + 1] == bundle["identity"], "Wrong identity"
            assert args[args.index("--certificate-oidc-issuer") + 1] == "https://token.actions.githubusercontent.com"
            assert pathlib.Path(args[1]).read_text() == bundle["digest_of"], "Digest mismatch"
            if args[0] == "verify-blob-attestation":
                assert args[args.index("--type") + 1] == "https://slsa.dev/provenance/v1"
            else:
                assert args[0] == "verify-blob"
            with pathlib.Path("verified").open("a") as log:
                log.write(args[0] + "\\n")
        """)

    def write_tool(self, name, source):
        tool = self.root / "bin" / name
        tool.write_text("#!/usr/bin/env python3\n" + textwrap.dedent(source))
        tool.chmod(0o755)

    def verify(self, success=True):
        (self.root / "config.json").write_text(json.dumps(self.config))
        result = subprocess.run(
            step_command("Verify published chart signatures and provenance", self.workflow),
            cwd=self.root, text=True, capture_output=True,
            env={
                **os.environ,
                "PATH": str(self.root / "bin") + os.pathsep + os.environ["PATH"],
                "GITHUB_REPOSITORY": "kubernetes-sigs/headlamp",
                "GITHUB_SHA": "current",
                "CHANGED_CHARTS": "charts/headlamp",
            },
        )
        self.assertEqual(result.returncode == 0, success, result.stdout + result.stderr)
        return result.stdout + result.stderr

    def test_image_retry_packages_the_unpublished_chart_after_main_advances(self):
        def git(*args):
            return subprocess.check_output([
                "git", "-c", "user.name=Test", "-c", "user.email=test@example.com", *args
            ], cwd=self.root, text=True).strip()

        chart = self.root / "charts/headlamp/Chart.yaml"
        chart.parent.mkdir(parents=True)
        chart.write_text("name: headlamp\nversion: 1.2.3\nappVersion: 1.2.3\n")
        git("init", "-q", "-b", "main")
        git("add", "charts")
        git("commit", "--no-gpg-sign", "-qm", "bump")
        git("tag", "--no-sign", "v1.2.3")
        git("commit", "--no-gpg-sign", "--allow-empty", "-qm", "unrelated change")
        self.assertEqual(git("diff", "--name-only", "v1.2.3", "--", "charts"), "")
        self.write_tool("gh", """
            import os
            print(os.environ["PUBLISHED"])
        """)
        self.write_tool("cr", """
            import os, pathlib, sys
            assert sys.argv[1:3] == ["package", "charts/headlamp"]
            for suffix in (".tgz", ".tgz.prov"):
                data = "" if suffix == os.environ["EMPTY"] else "new"
                pathlib.Path(".cr-release-packages/headlamp-1.2.3" + suffix).write_text(data)
        """)

        def package(published, empty="", app=release_row("v1.2.3")):
            output = self.root / "output"
            output.write_text("")
            releases = [app]
            if published:
                releases.append(release_row(published))
            subprocess.run(step_command("Package unpublished charts", self.workflow),
                           cwd=self.root, check=True, capture_output=True, env={
                               **os.environ, "PATH": str(self.root / "bin") + os.pathsep + os.environ["PATH"],
                               "PUBLISHED": "\n".join(releases), "GITHUB_OUTPUT": str(output), "EMPTY": empty,
                               "GITHUB_SHA": git("rev-parse", "HEAD"),
                               "GITHUB_REPOSITORY": "kubernetes-sigs/headlamp",
                           })
            return output.read_text().splitlines()

        archive = self.root / ".cr-release-packages/headlamp-1.2.3.tgz"
        for app in (release_row("v1.2.2"), release_row("v1.2.3", draft=True),
                    release_row("v1.2.3", prerelease=True)):
            with self.assertRaises(subprocess.CalledProcessError) as unpublished:
                package("", app=app)
            self.assertIn(b"not a published stable app release", unpublished.exception.stdout)
            self.assertEqual((self.root / "output").read_text(), "")
            self.assertFalse(archive.exists())
        for suffix in (".tgz", ".tgz.prov"):
            with self.assertRaises(subprocess.CalledProcessError) as interrupted:
                package("", empty=suffix)
            self.assertIn(b"Empty chart artifact", interrupted.exception.stdout)
            self.assertEqual((self.root / "output").read_text(), "")
        self.assertEqual(package(""), ["pending=charts/headlamp", "verify=charts/headlamp"])
        self.assertEqual(archive.read_text(), "new")
        archive.unlink()
        git("tag", "--no-sign", "headlamp-helm-1.2.3")
        self.assertEqual(package("headlamp-helm-1.2.3"), ["pending=", "verify=charts/headlamp"])
        self.assertFalse(archive.exists())
        git("commit", "--no-gpg-sign", "--allow-empty", "-qm", "later")
        self.assertEqual(package("headlamp-helm-1.2.3"), ["pending=", "verify="])
        self.assertFalse(archive.exists())
        with self.assertRaises(subprocess.CalledProcessError) as failure:
            package("")
        self.assertIn(b"points to another commit", failure.exception.stdout)
        self.assertFalse(archive.exists())

    def test_chart_tag_verification_precedes_upload_and_retry_skips_existing_tags(self):
        chart = self.root / "charts/headlamp/Chart.yaml"
        chart.parent.mkdir(parents=True)
        chart.write_text("name: headlamp\nversion: 1.2.4\nappVersion: 1.2.3\n")
        self.write_tool("git", """
            import pathlib, sys
            args = sys.argv[1:]
            if args[0] == "rev-parse":
                assert args[-1] == "refs/tags/v1.2.3^{commit}"
                print("source")
            elif args[:2] == ["tag", "--list"]:
                if pathlib.Path("pushed").exists():
                    print("headlamp-helm-1.2.4")
            elif args[0] == "-c":
                assert "user.signingkey=ABC123" in args
                assert args[-5:-2] == ["tag", "-s", "headlamp-helm-1.2.4"]
                pathlib.Path("signed").touch()
            elif args[:2] == ["tag", "-v"]:
                assert pathlib.Path("signed").exists()
                pathlib.Path("verified-tag").touch()
            else:
                assert args == ["push", "origin", "refs/tags/headlamp-helm-1.2.4"]
                assert pathlib.Path("verified-tag").exists()
                pathlib.Path("pushed").touch(exist_ok=False)
        """)
        self.write_tool("gpg", """
            import os, sys
            if '--list-secret-keys' in sys.argv:
                if os.environ["GPG_SIGNING_KEY_NAME"] == "fixture":
                    print('fpr:::::::::ABC123:')
            else:
                assert '--import' in sys.argv
        """)
        self.write_tool("cosign", """
            import sys
            assert sys.argv[1:3] == ["verify", "ghcr.io/headlamp-k8s/headlamp:v1.2.3"]
            assert sys.argv[sys.argv.index("--certificate-github-workflow-sha") + 1] == "source"
        """)
        self.write_tool("cr", """
            import pathlib, sys
            assert pathlib.Path("pushed").exists()
            assert sys.argv[1] == "upload" and "--make-release-latest=false" in sys.argv
            assert sys.argv[sys.argv.index("-c") + 1] == "current"
            pathlib.Path("uploaded").touch()
        """)
        output = self.root / "output"
        failure = subprocess.run(
            step_command("Create signed chart tags", self.workflow), cwd=self.root,
            capture_output=True, text=True, env={
                **os.environ, "PATH": str(self.root / "bin") + os.pathsep + os.environ["PATH"],
                "PENDING": "charts/headlamp", "GITHUB_OUTPUT": str(output),
                "CR_KEYRING": "fixture", "GPG_SIGNING_KEY_NAME": "missing",
                "GNUPGHOME": str(self.root / "existing-home"),
            })
        self.assertNotEqual(failure.returncode, 0)
        self.assertIn("Failed to resolve GPG signing key", failure.stdout)
        self.assertFalse((self.root / "pushed").exists())
        output.unlink()
        for step in ("Verify chart image revisions", "Create signed chart tags",
                     "Publish new chart releases", "Create signed chart tags"):
            result = subprocess.run(step_command(step, self.workflow), cwd=self.root,
                                    capture_output=True, text=True, env={
                                        **os.environ, "PATH": str(self.root / "bin") + os.pathsep + os.environ["PATH"],
                                        "PENDING": "charts/headlamp", "GITHUB_REPOSITORY": "kubernetes-sigs/headlamp",
                                        "GITHUB_OUTPUT": str(output), "GITHUB_SHA": "current",
                                        "CR_KEYRING": "fixture", "GPG_SIGNING_KEY_NAME": "fixture",
                                    })
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertTrue((self.root / "uploaded").exists())
        self.assertEqual(output.read_text().splitlines(), ["created_tags=headlamp-helm-1.2.4", "created_tags="])

    def test_retry_repairs_index_and_oci_independently_from_release_bytes(self):
        chart = self.root / "charts/headlamp/Chart.yaml"
        chart.parent.mkdir(parents=True)
        chart.write_text("name: headlamp\nversion: 1.2.3\nappVersion: 1.2.3\n")
        self.write_tool("gh", """
            import json, os, pathlib, sys
            if sys.argv[1] == "api":
                print(json.dumps({"entries": {"headlamp": [
                    {"version": "1.2.3", "digest": os.environ["INDEX"]}
                ] if os.environ["INDEX"] else []}}))
            else:
                assert sys.argv[1:4] == ["release", "download", "headlamp-helm-1.2.3"]
                for name in ("headlamp-1.2.3.tgz", "headlamp-1.2.3.tgz.prov"):
                    assert name in sys.argv
                    (pathlib.Path(sys.argv[-1]) / name).write_text("released:" + name)
        """)
        self.write_tool("docker", """
            import json, os, sys
            if os.environ["OCI"] == "missing":
                sys.exit("manifest unknown")
            if os.environ["OCI"] == "error":
                sys.exit("unauthorized")
            print(json.dumps({"layers": [
                {"mediaType":"application/vnd.cncf.helm.chart.content.v1.tar+gzip",
                 "digest":"sha256:" + os.environ["OCI"]},
                {"mediaType":"application/vnd.cncf.helm.chart.provenance.v1.prov",
                 "digest":"sha256:" + os.environ["PROV"]}
            ]}))
        """)
        for name in ("helm", "cr"):
            self.write_tool(name, """
                import pathlib, sys
                assert sys.argv[1] in ("verify", "push", "index")
                for name in ("headlamp-1.2.3.tgz", "headlamp-1.2.3.tgz.prov"):
                    assert (pathlib.Path(".cr-delivery") / name).read_text() == "released:" + name
                print(sys.argv[1])
            """)
        sha = digest(b"released:headlamp-1.2.3.tgz")
        for index, oci, expected in (
            ("", "missing", ["verify", "index", "push"]),
            (sha, "missing", ["verify", "push"]),
            ("", sha, ["verify", "index"]),
            (sha, sha, ["verify"]),
            (sha, "error", None),
            (sha, "different", None),
            ("different", sha, None),
        ):
            with self.subTest(index=index, oci=oci):
                result = subprocess.run(
                    step_command("Deliver released charts to Pages and GHCR", self.workflow),
                    cwd=self.root, text=True, capture_output=True, env={
                        **os.environ, "PATH": str(self.root / "bin") + os.pathsep + os.environ["PATH"],
                        "CHANGED_CHARTS": "charts/headlamp", "GITHUB_REPOSITORY": "kubernetes-sigs/headlamp",
                        "INDEX": index, "OCI": oci, "CR_KEYRING": "fixture",
                        "PROV": digest(b"released:headlamp-1.2.3.tgz.prov")
                    })
                if expected is None:
                    self.assertNotEqual(result.returncode, 0)
                    self.assertNotIn("push", result.stdout.splitlines())
                else:
                    self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                    self.assertEqual(result.stdout.splitlines(), expected)

    def test_published_assets_are_downloaded_and_both_signatures_checked(self):
        self.verify()
        self.assertEqual((self.root / "verified").read_text().splitlines(),
                         ["verify-blob", "verify-blob-attestation"])
        self.assertEqual(len((self.root / "downloads").read_text().splitlines()), 3)

    def test_missing_signature_or_provenance_fails(self):
        for suffix in (".sigstore.json", ".intoto.jsonl"):
            with self.subTest(suffix=suffix):
                self.config["missing"] = "headlamp-1.2.3.tgz" + suffix
                self.assertIn("Asset unavailable", self.verify(success=False))

    def test_changed_package_or_untrusted_identity_fails(self):
        for field in ("signature", "provenance", "identity"):
            with self.subTest(field=field):
                original = self.config[field]
                self.config[field] = "untrusted-or-different"
                self.verify(success=False)
                self.config[field] = original

    def test_api_failure_stops_verification(self):
        self.config["api_failure"] = True
        self.assertIn("API request failed", self.verify(success=False))
        self.assertFalse((self.root / "downloads").exists())

    def test_historical_release_is_not_downloaded_or_changed(self):
        self.config["commit"] = "older"
        output = self.verify()
        self.assertIn("::notice::Verification skipped for headlamp-helm-1.2.3", output)
        self.assertIn("release commit older differs from workflow commit current", output)
        self.assertFalse((self.root / "downloads").exists())
        self.assertFalse((self.root / "verified").exists())

    def test_release_checklist_requires_published_chart_verification(self):
        generator = ROOT / ".github/scripts/generate-release-issue-body.js"
        output = subprocess.check_output(
            ["node", str(generator), "issue", "1.2.3", "v1.2.2", "tester"], text=True
        )
        self.assertIn("Chart: Verify published signatures and provenance", output)
        self.assertIn("fresh directory", output)


if __name__ == "__main__":
    unittest.main()
