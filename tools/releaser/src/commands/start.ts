/*
 * Copyright 2025 The Kubernetes Authors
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

import chalk from 'chalk';
import path from 'path';
import fs from 'fs';
import { execSync } from 'child_process';
import {
  assertCleanReleasePreflight,
  getRepoRoot,
  commitVersionChange,
  branchExists,
  createAndCheckoutBranch,
  getCurrentBranch,
} from '../utils/git.js';
import { sanitizeVersion, isValidVersion } from '../utils/version.js';
import { isPractice } from '../utils/repository.js';
import type { ReleaseSigning } from '../utils/signing.js';

/** Local branch policy for the version commit. */
interface StartOptions {
  /** Set to false to stay on the current branch instead of using `hl-rc-<version>`. */
  branch?: boolean;
  /** Signer selected by prepare. Standalone start uses Git's own signing settings. */
  signing?: ReleaseSigning;
  runCommand?: (command: string, cwd: string) => void;
}

/**
 * Update the app and chart versions, regenerate Helm templates and commit locally.
 * An existing release branch must already be checked out to resume on it.
 *
 * @param releaseVersion Version to commit, optionally prefixed with `v`.
 * @param options Whether to use the release branch for the commit.
 */
export function startRelease(releaseVersion: string, options: StartOptions): void {
  const version = sanitizeVersion(releaseVersion);
  if (!isValidVersion(version)) {
    console.error(chalk.red(`Error: Invalid semantic version format "${version}".`));
    process.exit(1);
  }

  const branchName = `hl-rc-${version}`;
  let branchCreated = false;

  console.log(chalk.blue(`Starting release process for version ${version}...`));

  const repoRoot = getRepoRoot();
  const packageJsonPath = path.join(repoRoot, 'app', 'package.json');
  const runCommand =
    options.runCommand ??
    ((command: string, cwd: string) => {
      execSync(command, {
        stdio: 'inherit',
        cwd,
      });
    });

  try {
    assertCleanReleasePreflight(repoRoot);

    // Create branch unless --no-branch is specified
    if (options.branch !== false) {
      if (branchExists(`refs/heads/${branchName}`)) {
        const currentBranch = getCurrentBranch();
        if (currentBranch !== branchName) {
          throw new Error(
            `Release branch ${branchName} already exists, but the current branch is ${currentBranch}. ` +
              `Run 'git checkout ${branchName}' to resume, or use --no-branch to explicitly prepare the release on the current branch.`
          );
        }
        console.log(chalk.blue(`Continuing on release branch ${branchName}`));
      } else {
        console.log(chalk.blue(`Creating and checking out branch ${branchName}...`));
        createAndCheckoutBranch(branchName);
        branchCreated = true;
        console.log(chalk.green(`✅ Created and checked out branch ${branchName}`));
      }
    }

    // Update package.json with new version
    const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8'));
    packageJson.version = version;

    fs.writeFileSync(packageJsonPath, JSON.stringify(packageJson, null, 2) + '\n');
    console.log(chalk.green(`✅ Updated app/package.json with version ${version}`));

    // Update charts/headlamp/Chart.yaml with new version
    const chartYamlPath = path.join(repoRoot, 'charts', 'headlamp', 'Chart.yaml');
    if (!fs.existsSync(chartYamlPath)) {
      throw new Error(`Chart.yaml not found: ${chartYamlPath}`);
    }
    const originalChartYaml = fs.readFileSync(chartYamlPath, 'utf-8');
    const hasVersion = /^version:\s*.+$/m.test(originalChartYaml);
    const hasAppVersion = /^appVersion:\s*.+$/m.test(originalChartYaml);
    if (!hasVersion || !hasAppVersion) {
      throw new Error(`Expected 'version' and 'appVersion' keys in ${chartYamlPath}`);
    }
    const chartYaml = originalChartYaml
      .replace(/^version:\s*.+$/m, `version: ${version}`)
      .replace(/^appVersion:\s*.+$/m, `appVersion: ${version}`);
    fs.writeFileSync(chartYamlPath, chartYaml, 'utf-8');
    console.log(chalk.green(`✅ Updated charts/headlamp/Chart.yaml with version ${version}`));

    // Run npm install in app directory
    console.log(chalk.blue('Running npm install in app directory...'));
    runCommand('npm install --package-lock=true --lockfile-version=3', path.join(repoRoot, 'app'));
    const lockfilePath = path.join(repoRoot, 'app', 'package-lock.json');
    const lockfileStat = fs.lstatSync(lockfilePath, { throwIfNoEntry: false });
    if (!lockfileStat?.isFile()) {
      throw new Error(
        'npm did not produce a regular app/package-lock.json. Check npm configuration before retrying.'
      );
    }
    const lockfile = JSON.parse(fs.readFileSync(lockfilePath, 'utf8'));
    if (lockfile?.version !== version || lockfile?.packages?.['']?.version !== version) {
      throw new Error(
        `npm did not update app/package-lock.json to ${version}. Check npm dry-run and lockfile configuration before retrying.`
      );
    }
    console.log(chalk.green('✅ npm install completed'));

    // Regenerate expected templates
    console.log(
      chalk.blue('Running make helm-update-template-version to update expected templates...')
    );
    try {
      runCommand('make helm-update-template-version', repoRoot);
    } catch (err) {
      const e = new Error(
        'Failed to update Helm expected templates. Ensure ' +
          "'make', 'bash', and 'helm' are installed and available on PATH."
      ) as Error & { cause?: unknown };
      e.cause = err;
      throw e;
    }
    assertHelmFixturesUpdated(repoRoot, version);
    console.log(chalk.green('✅ Expected templates updated'));

    // Commit the changes
    console.log(chalk.blue('Committing changes...'));
    commitVersionChange(version, isPractice() ? undefined : options.signing ?? {});
    console.log(
      chalk.green(`✅ Changes committed with message "releaser: bump version to ${version}"`)
    );

    console.log(chalk.green(`\nRelease ${version} has been started successfully!`));
    if (branchCreated) {
      console.log(chalk.blue(`Branch: ${branchName}`));
    }
  } catch (error) {
    console.error(chalk.red('Error starting release:'));
    console.error(error);
    process.exit(1);
  }
}

function assertHelmFixturesUpdated(repoRoot: string, version: string): void {
  const expectedTemplatesDir = path.join(
    repoRoot,
    'charts',
    'headlamp',
    'tests',
    'expected_templates'
  );
  const dirStat = fs.lstatSync(expectedTemplatesDir, { throwIfNoEntry: false });
  if (!dirStat?.isDirectory()) {
    throw new Error(
      'Helm expected templates directory is missing after running make helm-update-template-version.'
    );
  }

  const entries = fs
    .readdirSync(expectedTemplatesDir, { withFileTypes: true })
    .filter(entry => !entry.name.startsWith('.'));
  if (entries.length === 0) {
    throw new Error(
      'No Helm expected templates were found after running make helm-update-template-version.'
    );
  }

  const expectedNames = new Set(entries.map(entry => entry.name));
  if (
    fs.existsSync(path.join(repoRoot, 'charts', 'headlamp', 'values.yaml')) &&
    !expectedNames.has('default.yaml')
  ) {
    throw new Error(
      'Helm expected template charts/headlamp/tests/expected_templates/default.yaml is missing after running make helm-update-template-version.'
    );
  }

  const testCasesDir = path.join(repoRoot, 'charts', 'headlamp', 'tests', 'test_cases');
  if (fs.lstatSync(testCasesDir, { throwIfNoEntry: false })?.isDirectory()) {
    for (const testCase of fs.readdirSync(testCasesDir, { withFileTypes: true })) {
      if (
        !testCase.name.startsWith('.') &&
        testCase.isFile() &&
        !expectedNames.has(testCase.name)
      ) {
        throw new Error(
          `Helm expected template charts/headlamp/tests/expected_templates/${testCase.name} is missing after running make helm-update-template-version.`
        );
      }
    }
  }

  const escapedVersion = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const versionPattern = new RegExp(`(?:^|[^0-9.])${escapedVersion}(?:$|[^0-9A-Za-z.+-])`);

  for (const entry of entries) {
    if (!entry.isFile()) {
      throw new Error(
        `Expected charts/headlamp/tests/expected_templates/${entry.name} to be a regular file.`
      );
    }
    const content = fs.readFileSync(path.join(expectedTemplatesDir, entry.name), 'utf8');
    if (!versionPattern.test(content)) {
      throw new Error(
        `Helm expected template charts/headlamp/tests/expected_templates/${entry.name} was not updated to ${version}. Check MAKEFLAGS (such as -n/--dry-run) and Helm configuration before retrying.`
      );
    }
  }
}
