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

import chalk from 'chalk';
import { Command, InvalidArgumentError } from 'commander';
import inquirer from 'inquirer';
import {
  checkArtifactsForRelease, dispatchWorkflow, getRelease, ReleaseWorkflowConfig, ReleaseWorkflowRun,
  requirePracticePublisher, triggerBuildWorkflows, waitForWorkflows
} from '../utils/github.js';
import { isValidVersion, sanitizeVersion } from '../utils/version.js';
import { releaseDraftError } from './publish.js';
import { findReleaseRemote, pushReleaseBranch, validateReleaseRemote } from '../utils/git.js';
import { repository } from '../utils/repository.js';

/** Normalize an optional tag prefix and reject unsupported versions before dispatch. */
function parseVersion(value: string): string {
  const version = sanitizeVersion(value);
  if (!isValidVersion(version)) throw new InvalidArgumentError(`Invalid release version "${value}".`);
  return version;
}

/** Validate and normalize one to three distinct comma-separated desktop build run IDs. */
function parseRunIds(value: string): string {
  const ids = value.split(',').map(id => id.trim());
  if (ids.length > 3 || new Set(ids).size !== ids.length || ids.some(id => !/^[1-9]\d*$/.test(id))) {
    throw new InvalidArgumentError('Supply one to three distinct positive build run IDs, separated by commas.');
  }
  return ids.join(',');
}

/** Build the main-branch draft request using the version without a leading v. */
function draftWorkflow(version: string): ReleaseWorkflowConfig {
  return {
    name: 'Create Release Draft',
    workflowId: 'draft-release.yml',
    inputs: { releaseName: version }
  };
}

/** Request a draft upload on main without enabling force uploads or non-main signing. */
function uploadWorkflow(version: string, runIds: string): ReleaseWorkflowConfig {
  return {
    name: 'Upload Release Assets',
    workflowId: 'push-release-assets.yml',
    inputs: { release_name: version, run_ids: runIds }
  };
}

/** Default to cancelling unless the operator confirms the dispatch. */
async function confirm(message: string): Promise<boolean> {
  const { confirmed } = await inquirer.prompt<{ confirmed: boolean }>([{
    type: 'confirm', name: 'confirmed', message, default: false
  }]);
  if (!confirmed) console.log('Cancelled.');
  return confirmed;
}

/** Dispatch on main and return the run to monitor, without waiting for completion. */
async function dispatchMain(workflow: ReleaseWorkflowConfig): Promise<ReleaseWorkflowRun> {
  const runId = await dispatchWorkflow(workflow, 'main');
  const url = `https://github.com/${repository()}/actions/runs/${runId}`;
  console.log(chalk.green(`Dispatched ${workflow.name}: ${url}`));
  return { name: workflow.name, runId, url };
}

/** Dispatch a standalone draft or upload step. --force skips confirmation only. */
async function dispatch(workflow: ReleaseWorkflowConfig, force: boolean): Promise<void> {
  if (!force && !await confirm(`Run "${workflow.name}" on main with ${JSON.stringify(workflow.inputs)}?`)) return;
  await requirePracticePublisher();
  await dispatchMain(workflow);
  console.log('Wait for the workflow to succeed before continuing.');
}

/** Only an explicit --repo opts prepare into a push without --remote. */
export function selectReleaseRemote(command: Command): void {
  const { remote, repo } = command.optsWithGlobals<{ remote?: string; repo?: string }>();
  if (remote !== undefined) {
    validateReleaseRemote(remote);
  } else if (repo !== undefined) {
    command.setOptionValue('remote', findReleaseRemote());
  }
}

/** GitHub assigns drafts an untagged URL that cannot be derived from the version. */
async function showDraftLink(version: string): Promise<boolean> {
  try {
    const release = await getRelease(version);
    if (release?.draft && release.tag_name === `v${version}` && release.html_url) {
      console.log(chalk.cyan(`Draft release: ${release.html_url}`));
      return true;
    }
    console.warn(`GitHub has not returned a draft link for v${version} on ${repository()} yet.`);
  } catch (error) {
    // A display-only lookup must not strand builds that GitHub already accepted.
    console.warn(`Could not read the draft link for v${version}: ${String(error)}. Continuing to monitor builds.`);
  }
  return false;
}

/**
 * Upload successful builds as soon as the draft exists. Only one upload
 * at a time may replace the draft's shared checksums and provenance.
 * --force only skips the prompt; it never replaces an existing release.
 */
async function prepare(version: string, options: { force: boolean; remote?: string }): Promise<void> {
  const branch = `hl-rc-${version}`;
  const push = options.remote !== undefined ? `Push ${branch} to ${options.remote} (${repository()}). ` : '';
  if (!options.force && !await confirm(`${push}Build all desktop apps from ${branch}, create the draft and upload its assets?`)) {
    return;
  }
  await requirePracticePublisher();
  const existing = await getRelease(version);
  if (existing) {
    const status = existing.draft ? 'Draft release' : 'Published release';
    const recovery = existing.draft ? '\nUse the individual build and upload commands for this draft.' : '';
    throw new Error(`${status} v${version} already exists on ${repository()}: ${existing.html_url}${recovery}`);
  }

  const pushed = options.remote === undefined ? undefined : pushReleaseBranch(version, options.remote);
  const builds = await triggerBuildWorkflows(branch, 'all', pushed);
  const draft = await dispatchMain(draftWorkflow(version));
  const remaining = new Set(builds.map(build => ({ ...build, deferFailure: true })));
  let linkShown: boolean | undefined;
  let upload: ReleaseWorkflowRun | undefined;
  await waitForWorkflows([...remaining, draft], async succeeded => {
    if (!succeeded.has(draft.runId)) return;
    if (linkShown === undefined) linkShown = await showDraftLink(version);
    if (upload && !succeeded.has(upload.runId)) return;

    const ready = [...remaining].filter(build => succeeded.has(build.runId));
    if (!ready.length) return;
    const runIds = ready.map(build => build.runId).join(',');
    const platforms = ready.map(build => build.name).join(', ');
    upload = await dispatchMain({
      ...uploadWorkflow(version, runIds),
      name: `Upload ${platforms} assets`
    });
    for (const build of ready) remaining.delete(build);
    return upload;
  });

  const release = await getRelease(version);
  if (!release) throw new Error(`Release v${version} was not found after upload.`);
  const error = releaseDraftError(version, release, await checkArtifactsForRelease(release));
  if (error) throw new Error(error);
  if (!linkShown) console.log(chalk.cyan(`Draft release: ${release.html_url}`));
  console.log(chalk.green(`Draft v${version} is ready for testing. Review the release notes and test the downloads before tagging.`));
}

/** Register the blocking prepare command and the dispatch-only draft and upload commands. */
export function registerReleaseWorkflows(program: Command): void {
  program.command('prepare')
    .description('Create the draft and upload desktop builds from hl-rc-<version> as they finish')
    .argument('<release-version>', 'App version (e.g. 0.47.0-rc.1)', parseVersion)
    .option('--remote <name>', 'Push the release branch before building (auto-selected with --repo)')
    .option('--force', 'Skip confirmation prompt', false)
    .hook('preAction', selectReleaseRemote)
    .action(prepare);

  program.command('draft')
    .description('Run Create Release Draft from main')
    .argument('<release-version>', 'App version (e.g. 0.47.0-rc.1)', parseVersion)
    .option('--force', 'Skip confirmation prompt', false)
    .action((version: string, options: { force: boolean }) =>
      dispatch(draftWorkflow(version), options.force));

  program.command('upload')
    .description('Run Upload Release Assets from main using tested desktop builds')
    .argument('<release-version>', 'App version (e.g. 0.47.0-rc.1)', parseVersion)
    .requiredOption('--run-ids <ids>', 'Comma-separated build run IDs, one per platform', parseRunIds)
    .option('--force', 'Skip confirmation prompt (does not allow modifying a published release)', false)
    .action((version: string, options: { runIds: string; force: boolean }) =>
      dispatch(uploadWorkflow(version, options.runIds), options.force));
}
