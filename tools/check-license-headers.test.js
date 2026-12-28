/*
 * Copyright 2026 The Kubernetes Authors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const script = path.join(__dirname, "check-license-headers.js");
const copyright = "Copyright 2026 The Kubernetes Authors";
const spdx = "SPDX-License-Identifier: Apache-2.0";
const header = `${copyright}

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.`;
const withPrefix = prefix => header.replace(/^/gm, prefix);

// Runs the check from a subdirectory of a new repository that tracks the given
// files. The change function can then edit the working tree.
function check(t, files, change = () => {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "headlamp-license-headers-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  }
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  execFileSync("git", ["add", "."], { cwd: root });
  change(root);
  const cwd = path.join(root, "subdirectory");
  fs.mkdirSync(cwd);
  const result = spawnSync(process.execPath, [script], { cwd, encoding: "utf8" });
  return { ...result, reported: result.stderr.match(/^.+: missing .+$/gm) };
}

test("accepts a full notice or an SPDX line in the comments above the code", t => {
  const result = check(t, {
    "block.go": `/*\n${header}\n*/\n\n//go:build linux\n\npackage main\n`,
    "shebang.mjs": `#!/usr/bin/env node\n\n/*\n${withPrefix(" * ")}\n */\n\nrun();\n`,
    "doctype.html": `<!DOCTYPE html>\n<!--\n${header}\n-->\n<html></html>\n`,
    "Dockerfile": `# syntax=docker/dockerfile:1\n\n${withPrefix("# ")}\n\nFROM scratch\n`,
    "windows.sh": `#!/bin/sh\n\n${withPrefix("# ")}\n\nrun\n`.replaceAll("\n", "\r\n"),
    "bom.ps1": `\uFEFF<#\n${header}\n#>\n\nExit\n`,
    "capitals.go": `/*\n${header.replace("You may", "you may")}\n*/\n\npackage main\n`,
    "spdx.ts": `// ${copyright}\n// ${spdx}\n// @ts-check\n\nrun();\n`,
    "spdx.css": `/* ${copyright} */\n/* ${spdx} */\n\na {}\n`,
  });
  assert.equal(result.status, 0, result.stderr);
});

test("reports headers that are missing, incomplete or not above the code", t => {
  const result = check(t, {
    "Dockerfile.dev": "FROM scratch\n",
    "Makefile": `# ${copyright}\n\nall:\n`,
    "below.css": `#root { color: red }\n/*\n${header}\n*/\n`,
    "no copyright é.sh": `#!/bin/sh\n# ${spdx}\n`,
    "or.ts": `// ${copyright}\n// ${spdx} OR MIT\n`,
    "string.js": `/** Adds headers. */\nconst header = \`\n// ${copyright}\n// ${spdx}\n\`;\n`,
    "truncated.go": `/*\n${header.split("\n").slice(0, -1).join("\n")}\n*/\n\npackage main\n`,
  });
  assert.equal(result.status, 1);
  assert.deepEqual(result.reported, [
    "Dockerfile.dev: missing copyright and full license notice",
    "Makefile: missing full license notice",
    "below.css: missing copyright and full license notice",
    "no copyright é.sh: missing copyright",
    "or.ts: missing full license notice",
    "string.js: missing copyright and full license notice",
    "truncated.go: missing full license notice",
  ]);
});

test("checks files that are new, but not those exempt, empty, deleted or linked", t => {
  const files = {
    "deleted/file.js": "run();\n",
    "empty.css": "",
    "frontend/public/mockServiceWorker.js": "run();\n",
    "frontend/src/mockServiceWorker.js": "run();\n",
  };
  const result = check(t, files, root => {
    fs.rmSync(path.join(root, "deleted"), { recursive: true });
    fs.writeFileSync(path.join(root, "deleted"), "A file replaces the directory.\n");
    fs.symlinkSync("frontend/src/mockServiceWorker.js", path.join(root, "link.js"));
    fs.writeFileSync(path.join(root, "new.js"), "run();\n");
  });
  assert.deepEqual(result.reported, [
    "frontend/src/mockServiceWorker.js: missing copyright and full license notice",
    "new.js: missing copyright and full license notice",
  ]);
});
