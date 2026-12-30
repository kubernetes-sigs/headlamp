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

export {};

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { createCoverageMap } = require('istanbul-lib-coverage');
const { createInstrumenter } = require('istanbul-lib-instrument');
const { createContext } = require('istanbul-lib-report');
const reports = require('istanbul-reports');
const root = path.resolve(__dirname, '../..');
const { listCoverageTargets } = require(path.join(root, 'scripts', 'coverage-hook.cjs')) as {
  listCoverageTargets: (root: string) => string[];
};
const output = path.join(root, 'coverage');
const unitOutput = path.join(output, 'unit');
const unitRaw = path.join(output, 'raw-unit');
const combinedRaw = path.join(output, 'raw');
const hook = path.join(root, 'scripts', 'coverage-hook.cjs');
const rstestPackagePath = require.resolve('@rstest/core/package.json');
const rstestBin = require(rstestPackagePath).bin;
const rstest = path.resolve(
  path.dirname(rstestPackagePath),
  typeof rstestBin === 'string' ? rstestBin : rstestBin.rstest
);
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'pluginctl-coverage-'));

function run(args: string[], coverageDirectory: string, instrumentCommonJs = true): void {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TMPDIR: temporary,
    TMP: temporary,
    TEMP: temporary,
  };
  if (instrumentCommonJs) {
    const requireOption = `--require=${JSON.stringify(hook)}`;
    env.NODE_OPTIONS = process.env.NODE_OPTIONS
      ? `${process.env.NODE_OPTIONS} ${requireOption}`
      : requireOption;
    env.PLUGINCTL_COVERAGE_DIRECTORY = coverageDirectory;
  } else {
    delete env.PLUGINCTL_COVERAGE_DIRECTORY;
  }
  const result = spawnSync(process.execPath, args, {
    cwd: root,
    stdio: 'inherit',
    env,
  });
  if (result.error) throw result.error;
  if (result.signal || result.status === null)
    throw new Error('Coverage command terminated without an exit code.');
  if (result.status !== 0)
    throw new Error(`Coverage command failed with exit code ${result.status}.`);
}

function seedCoverageMap(targets: string[]) {
  const map = createCoverageMap({});
  const instrumenter = createInstrumenter({ compact: false });
  for (const file of targets) {
    const code = fs.readFileSync(file, 'utf8');
    instrumenter.instrumentSync(code, file);
    map.addFileCoverage(instrumenter.lastFileCoverage());
  }
  return map;
}

function mergeRawDirectory(
  map: ReturnType<typeof createCoverageMap>,
  directory: string,
  allowed: Set<string>
): void {
  if (!fs.existsSync(directory)) return;
  for (const file of fs.readdirSync(directory)) {
    if (!file.endsWith('.json')) continue;
    const rawData = JSON.parse(fs.readFileSync(path.join(directory, file), 'utf8'));
    const partial = createCoverageMap(rawData);
    partial.filter((filename: string) => allowed.has(filename));
    map.merge(partial);
  }
}

try {
  fs.rmSync(output, { recursive: true, force: true });
  fs.mkdirSync(unitRaw, { recursive: true });
  fs.mkdirSync(combinedRaw, { recursive: true });

  const targets = listCoverageTargets(root);
  const allowed = new Set(targets);

  run(
    [
      rstest,
      'run',
      '--exclude',
      'src/plugin-management.desktop.test.ts',
      '--coverage.enabled',
      '--coverage.provider',
      'istanbul',
      '--coverage.reporters',
      'json',
      '--coverage.reportsDirectory',
      unitRaw,
    ],
    unitRaw,
    false
  );

  const unitCoverage = seedCoverageMap(targets);
  mergeRawDirectory(unitCoverage, unitRaw, allowed);
  const unitContext = createContext({ dir: unitOutput, coverageMap: unitCoverage });
  reports.create('json').execute(unitContext);

  // Keep the existing live Artifact Hub integration in the combined report.
  run(['dist/src/plugin-management.e2e.js'], combinedRaw);
  run(['--test', 'dist/test/cli.integration.js'], combinedRaw);

  const combinedCoverage = seedCoverageMap(targets);
  mergeRawDirectory(combinedCoverage, unitRaw, allowed);
  mergeRawDirectory(combinedCoverage, combinedRaw, allowed);

  const context = createContext({ dir: output, coverageMap: combinedCoverage });
  for (const reporter of ['json', 'json-summary', 'html', 'text-summary']) {
    reports.create(reporter).execute(context);
  }

  const branches = combinedCoverage.getCoverageSummary().branches;
  if (branches.total === 0 || branches.covered * 100 < 90 * branches.total) {
    throw new Error(
      `Combined branch coverage ${branches.pct}% (${branches.covered}/${branches.total}) is below the required 90% threshold.`
    );
  }
} finally {
  fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 3 });
}
