#!/usr/bin/env node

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

import { Command, InvalidArgumentError } from 'commander';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { checkRelease } from './commands/check.js';
import { startRelease } from './commands/start.js';
import { tagRelease } from './commands/tag.js';
import { publishQueuedDraft, publishRelease } from './commands/publish.js';
import { buildArtifacts } from './commands/build.js';
import { getAppRuns } from './commands/get-app-runs.js';
import { securityCheck } from './commands/security-check.js';
import { verifyAssets } from './commands/verify-assets.js';
import { registerReleaseWorkflows, selectReleaseRemote } from './commands/release-workflows.js';
import { repository, selectRepository } from './utils/repository.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Read version from package.json
const packageJsonPath = join(__dirname, '..', 'package.json');
const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
const version = packageJson.version;

const program = new Command();

program
  .name('releaser')
  .description('Headlamp release management tool')
  .option(
    '--repo <owner/name>',
    'Select a GitHub repository and its matching Git remote for prepare and publish',
    (value: string, previous?: string) => {
      if (previous !== undefined) throw new InvalidArgumentError('Specify --repo only once.');
      return value;
    }
  )
  .hook('preAction', (_, command) => {
    selectRepository(program.opts().repo);
    if (command.opts().output !== 'json') console.error(`Release repository: ${repository()}`);
  })
  .version(version, '-v, --version', 'display version number');

program
  .command('check')
  .description('Check if a release exists and verify all artifacts are present')
  .argument('<release-version>', 'Version to check (e.g., 0.30.0)')
  .action(checkRelease);

program
  .command('security-check')
  .description(
    'Scan the backend for known vulnerabilities (govulncheck) and Dockerfiles for security issues (hadolint)'
  )
  .action(securityCheck);

program
  .command('start')
  .description('Update package.json with new version and commit changes')
  .argument('<release-version>', 'New version number (e.g., 0.30.0)')
  .option('--no-branch', 'Do not create a release branch (stay on current branch)')
  .action(startRelease);

registerReleaseWorkflows(program);

program
  .command('tag')
  .description('Create a signed git tag for the release (uses your git signing configuration)')
  .option('--no-sign', 'Create an unsigned annotated tag instead')
  .action(tagRelease);

program
  .command('publish')
  .description('Push tag, assign to release draft, and publish the release')
  .argument('<release-version>', 'Version to publish (e.g., 0.30.0)')
  .option('--remote <name>', 'Tag push destination (auto-selected with --repo, otherwise origin)')
  .option('--force', 'Skip confirmation prompt')
  .option(
    '--allow-unsigned',
    "Publish even if the release tag is not signed or GitHub can't verify its signature"
  )
  .hook('preAction', selectReleaseRemote)
  .action(publishRelease);

// CI command with subcommands
const ci = program.command('ci').description('CI-related commands');

ci.command('publish-draft', { hidden: true }).action(publishQueuedDraft);

ci.command('verify-assets')
  .description('Check that files are attached to a release and match the local copies')
  .option('--release-id <id>', 'GitHub release ID used for the upload')
  .argument('<release-version>', 'Release to check (e.g., 0.30.0)')
  .argument('<files...>', 'Local files to compare with the release assets')
  .action(verifyAssets);

ci.command('app')
  .description('Manage app build workflows')
  .option(
    '--build <git-ref>',
    'Trigger build artifact workflows for the specified git ref/branch/tag (e.g., main, v0.30.0)'
  )
  .option('--list', 'List the latest app build workflow runs')
  .option('-p, --platform <platform>', 'Platform filter: all, windows, mac, or linux', 'all')
  .option('--latest <number>', 'Number of recent runs to fetch when listing', '1')
  .option('-o, --output <format>', 'Output format when listing: simple or json')
  .option('--force', 'Skip confirmation prompt when building')
  .action(async options => {
    // Check if both --build and --list are provided
    if (options.build && options.list) {
      console.error('Error: Cannot use both --build and --list options together');
      process.exit(1);
    }

    // Check if neither --build nor --list are provided
    if (!options.build && !options.list) {
      console.error('Error: Must specify either --build <git-ref> or --list');
      process.exit(1);
    }

    if (options.build) {
      // Build artifacts
      await buildArtifacts(options.build, {
        platform: options.platform,
        force: options.force,
      });
    } else if (options.list) {
      // List app runs
      const latestNum = parseInt(options.latest, 10);
      if (isNaN(latestNum) || !Number.isInteger(latestNum) || latestNum <= 0) {
        console.error(`Error: --latest must be a valid positive integer (got "${options.latest}")`);
        process.exit(1);
      }
      await getAppRuns({
        platform: options.platform,
        latest: latestNum,
        output: options.output,
      });
    }
  });

program.parseAsync().catch((error: unknown) => {
  console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
