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
  checkArtifactsForRelease,
  dispatchWorkflow,
  getRelease,
  ReleaseWorkflowConfig,
  ReleaseWorkflowRun,
  recentWorkflowDurations,
  requirePublisher,
  triggerBuildWorkflows,
  waitForWorkflows,
  WORKFLOW_POLL_MS,
} from '../utils/github.js';
import { isValidVersion, sanitizeVersion } from '../utils/version.js';
import { releaseDraftError } from './publish.js';
import { startRelease } from './start.js';
import {
  branchExists,
  cleanReleaseBase,
  createAndCheckoutBranch,
  findReleaseRemote,
  pushReleaseBranch,
  requireNewReleaseBranch,
  requireReleaseBranch,
  validateReleaseRemote,
} from '../utils/git.js';
import { isPractice, repository } from '../utils/repository.js';
import { releaseSigning } from '../utils/signing.js';

/**
 * Reject unsupported release versions during CLI argument parsing.
 *
 * @param value Raw version argument, optionally prefixed with `v`.
 * @returns The validated version without surrounding whitespace or a tag prefix.
 */
function parseVersion(value: string): string {
  const version = sanitizeVersion(value);
  if (!isValidVersion(version))
    throw new InvalidArgumentError(`Invalid release version "${value}".`);
  return version;
}

/**
 * Require one to three distinct positive desktop build run IDs.
 *
 * @param value Comma-separated `--run-ids` argument.
 * @returns IDs in the supplied order with whitespace around each ID removed.
 */
function parseRunIds(value: string): string {
  const ids = value.split(',').map(id => id.trim());
  if (
    ids.length > 3 ||
    new Set(ids).size !== ids.length ||
    ids.some(id => !/^[1-9]\d*$/.test(id))
  ) {
    throw new InvalidArgumentError(
      'Supply one to three distinct positive build run IDs, separated by commas.'
    );
  }
  return ids.join(',');
}

const DRAFT_WORKFLOW = 'draft-release.yml';
const UPLOAD_WORKFLOW = 'push-release-assets.yml';

/**
 * Configure draft creation on the main branch.
 *
 * @param version Validated release version without the `v` prefix.
 * @returns The draft workflow and its `releaseName` input.
 */
function draftWorkflow(version: string): ReleaseWorkflowConfig {
  return {
    name: 'Create Release Draft',
    workflowId: DRAFT_WORKFLOW,
    inputs: { releaseName: version },
  };
}

/**
 * Request a draft upload on main without enabling force uploads or non-main signing.
 *
 * @param version Unprefixed version identifying the draft.
 * @param runIds Comma-separated build run IDs for the platforms in this batch.
 * @returns The upload workflow and its version and run ID inputs.
 */
function uploadWorkflow(version: string, runIds: string): ReleaseWorkflowConfig {
  return {
    name: 'Upload Release Assets',
    workflowId: UPLOAD_WORKFLOW,
    inputs: { release_name: version, run_ids: runIds },
  };
}

/**
 * Ask for confirmation and report cancellation before any release action.
 *
 * @param message Description of the proposed action.
 * @returns True only when the operator explicitly confirms.
 */
async function confirm(message: string): Promise<boolean> {
  const { confirmed } = await inquirer.prompt<{
    /** Operator's response, defaulting to cancellation. */
    confirmed: boolean;
  }>([
    {
      type: 'confirm',
      name: 'confirmed',
      message,
      default: false,
    },
  ]);
  if (!confirmed) console.log('Cancelled.');
  return confirmed;
}

/**
 * Dispatch on `main` and print the run link without waiting for completion.
 *
 * @param workflow Draft or upload request with its release inputs.
 * @returns The accepted run's label, GitHub ID and Actions URL for monitoring.
 */
async function dispatchMain(workflow: ReleaseWorkflowConfig): Promise<ReleaseWorkflowRun> {
  const runId = await dispatchWorkflow(workflow, 'main');
  const url = `https://github.com/${repository()}/actions/runs/${runId}`;
  console.log(chalk.green(`Dispatched ${workflow.name}: ${url}`));
  return { name: workflow.name, runId, url };
}

/**
 * Start a standalone draft or upload step and leave monitoring to the operator.
 *
 * @param workflow Main-branch workflow and inputs to submit.
 * @param force Skip confirmation only; practice repository checks still apply.
 */
async function dispatch(workflow: ReleaseWorkflowConfig, force: boolean): Promise<void> {
  if (
    !force &&
    !(await confirm(`Run "${workflow.name}" on main with ${JSON.stringify(workflow.inputs)}?`))
  )
    return;
  await requirePublisher();
  await dispatchMain(workflow);
  console.log('Wait for the workflow to succeed before continuing.');
}

/**
 * Validate an explicit remote or select a matching one for `--repo`.
 * Without either flag, `prepare` builds an already-pushed branch.
 *
 * @param command Commander subcommand whose `remote` option may be set before its action.
 */
export function selectReleaseRemote(command: Command): void {
  const { remote, repo } = command.optsWithGlobals<{
    /** Explicit local remote name, taking precedence over automatic selection. */
    remote?: string;
    /** Global repository argument requesting automatic remote selection. */
    repo?: string;
  }>();
  if (remote !== undefined) {
    validateReleaseRemote(remote);
  } else if (repo !== undefined) {
    command.setOptionValue('remote', findReleaseRemote());
  }
}

/**
 * Print GitHub's draft URL only for an exact tag match. A lookup failure is nonfatal.
 *
 * @param version Unprefixed version whose draft was just created.
 */
async function showDraftLink(version: string): Promise<void> {
  try {
    const release = await getRelease(version);
    if (release?.draft && release.tag_name === `v${version}` && release.html_url) {
      console.log(
        chalk.cyan(
          `Draft release: ${release.html_url}\nEdit the notes here, but do not publish in the GitHub UI.`
        )
      );
      return;
    }
    console.warn(`GitHub has not returned a draft link for v${version} on ${repository()} yet.`);
  } catch (error) {
    // A display-only lookup must not strand builds that GitHub already accepted.
    console.warn(
      `Could not read the draft link for v${version}: ${String(
        error
      )}. Continuing to monitor builds.`
    );
  }
}

/**
 * Estimate the first wait from parallel builds and draft creation followed by serialized uploads.
 * Builds ready at the start of an upload share that batch.
 *
 * @param pending Runs still being monitored after the first poll, including any active upload.
 * @param builds All desktop builds dispatched for this release, including finished runs.
 * @param draft Draft creation run tracked alongside the builds.
 * @returns A wait estimate with its scope and basis, or the reason an estimate is unavailable.
 */
async function estimateWait(
  pending: ReleaseWorkflowRun[],
  builds: ReleaseWorkflowRun[],
  draft: ReleaseWorkflowRun
): Promise<string> {
  let history: Map<string, number>;
  try {
    history = await recentWorkflowDurations(
      new Set([...builds, draft, ...pending].map(run => run.runId))
    );
  } catch (error) {
    if (!(error instanceof Error && 'status' in error)) throw error;
    return `Wait estimate unavailable (GitHub history request failed: ${error.status}).`;
  }

  /**
   * Account for completions being observed only at poll boundaries.
   *
   * @param workflow Workflow filename relative to `.github/workflows/`.
   * @returns Median duration rounded up to a polling interval in milliseconds, or zero without history.
   */
  const duration = (workflow: string) => {
    const ms = history.get(`.github/workflows/${workflow}`);
    return ms === undefined ? 0 : Math.ceil(ms / WORKFLOW_POLL_MS) * WORKFLOW_POLL_MS;
  };
  const draftTime = pending.includes(draft) ? duration(DRAFT_WORKFLOW) : 0;
  const uploadTime = duration(UPLOAD_WORKFLOW);
  const pendingBuilds = pending.flatMap(run => (run.build ? [run.build.workflowId] : []));
  const buildTimes = pendingBuilds.map(duration).filter(time => time > 0);
  const uploading = pending.some(run => !run.build && run !== draft);
  if (pendingBuilds.length && !buildTimes.length)
    return 'Wait estimate unavailable (no recent successful builds).';

  const partial =
    buildTimes.length < pendingBuilds.length || (pending.includes(draft) && !draftTime);
  let batchStart = uploading ? 0 : -1;
  let finish = uploading ? uploadTime : 0;
  if (!uploading && pendingBuilds.length < builds.length) buildTimes.push(0);
  for (const time of buildTimes.sort((a, b) => a - b)) {
    const ready = Math.max(time, draftTime);
    if (ready <= batchStart) continue;
    batchStart = Math.max(ready, finish);
    finish = batchStart + uploadTime;
  }
  if (!finish) return 'Wait estimate unavailable (no recent successful runs).';
  const minutes = Math.ceil(finish / 60000);
  const scope = uploadTime ? 'total wait' : 'build wait (upload time unknown)';
  const basis = partial ? 'limited history' : 'recent successful runs';
  return `Estimated ${scope}: about ${minutes} min based on ${basis}.`;
}

/**
 * Upload successful builds as soon as the draft exists. Only one upload
 * at a time may replace the draft's shared checksums and provenance.
 *
 * @param version Validated version without `v`, used for the branch and draft.
 * @param options Confirmation and optional branch preparation settings.
 */
async function prepare(
  version: string,
  options: {
    /** Skip the prompt, never the check for an existing release. */
    force: boolean;
    /** Push to this Git remote before building; omit to build the existing remote branch. */
    remote?: string;
  }
): Promise<void> {
  const branch = `hl-rc-${version}`;
  const { remote } = options;
  let base: string | undefined;
  if (remote) {
    if (branchExists(`refs/heads/${branch}`)) requireReleaseBranch(version);
    else base = cleanReleaseBase();
  }
  const start = base
    ? `Create ${branch} from ${base.slice(0, 12)} and ${
        isPractice() ? 'commit' : 'sign'
      } the version bump. `
    : '';
  const push = remote ? `Push ${branch} to ${remote} (${repository()}). ` : '';
  if (
    !options.force &&
    !(await confirm(
      `${start}${push}Build all desktop apps from ${branch}, create the draft and upload its assets?`
    ))
  ) {
    return;
  }
  const existing = await getRelease(version);
  if (existing) {
    if (existing.draft && (!existing.tag_name || existing.tag_name.startsWith('untagged-'))) {
      throw new Error(
        `Legacy draft ${existing.id} already exists on ${repository()}: ${existing.html_url}\n` +
          `Edit this same draft, keep its notes, select v${version} in the tag field and choose Save draft. ` +
          'Do not publish, push a Git tag or create a second draft. ' +
          `Once the release branch is on ${repository()}, use releaser ci app --build ${branch} --repo ${repository()} and ` +
          `releaser upload ${version} --run-ids <tested-ids> --repo ${repository()}.`
      );
    }
    const status = existing.draft ? 'Draft release' : 'Published release';
    const recovery = existing.draft
      ? '\nUse the individual build and upload commands for this draft.'
      : '';
    throw new Error(
      `${status} v${version} already exists on ${repository()}: ${existing.html_url}${recovery}`
    );
  }

  await requirePublisher();
  if (base && remote) {
    requireNewReleaseBranch(branch, remote, base);
    createAndCheckoutBranch(branch);
    // Git's includeIf.onbranch can select a different signer on the release branch.
    const signing = isPractice() ? undefined : await releaseSigning();
    requireReleaseBranch(version);
    if (cleanReleaseBase() !== base) {
      throw new Error(
        'The release base changed during signing key selection. Check your worktree.'
      );
    }
    startRelease(version, { branch: false, signing });
  }
  const pushed = remote ? pushReleaseBranch(version, remote, base !== undefined) : undefined;
  const builds = await triggerBuildWorkflows(branch, 'all', pushed, !isPractice());
  const draft = await dispatchMain(draftWorkflow(version));
  const remaining = new Set(builds);
  let checkedDraftLink = false;
  let upload: ReleaseWorkflowRun | undefined;
  await waitForWorkflows(
    [...remaining, draft],
    async succeeded => {
      if (!succeeded.has(draft.runId)) return;
      if (!checkedDraftLink) {
        await showDraftLink(version);
        checkedDraftLink = true;
      }
      if (upload && !succeeded.has(upload.runId)) return;

      const ready = [...remaining].filter(build => succeeded.has(build.runId));
      if (!ready.length) return;
      const runIds = ready.map(build => build.runId).join(',');
      const platforms = ready.map(build => build.name).join(', ');
      upload = await dispatchMain({
        ...uploadWorkflow(version, runIds),
        name: `Upload ${platforms} assets`,
      });
      for (const build of ready) remaining.delete(build);
      return upload;
    },
    pending => estimateWait(pending, builds, draft)
  );

  const release = await getRelease(version);
  if (!release) throw new Error(`Release v${version} was not found after upload.`);
  const error = releaseDraftError(version, release, await checkArtifactsForRelease(release));
  if (error) throw new Error(error);
  console.log(
    chalk.green(
      `Draft v${version} is ready for testing. Review the notes and test the downloads.\n` +
        `Draft release: ${release.html_url}\n` +
        `Do not publish in the GitHub UI. From ${branch}, sign and publish with:\n` +
        `releaser publish ${version} --repo ${repository()}${remote ? ` --remote ${remote}` : ''}`
    )
  );
}

/**
 * Register the blocking prepare command and the dispatch-only draft and upload commands.
 *
 * @param program Root Commander program to extend with the release subcommands.
 */
export function registerReleaseWorkflows(program: Command): void {
  program
    .command('prepare')
    .description(
      'Start a missing release branch with --repo, create the draft and upload desktop builds as they finish'
    )
    .argument('<release-version>', 'App version (e.g. 0.47.0-rc.1)', parseVersion)
    .option(
      '--remote <name>',
      'Push the release branch before building (auto-selected with --repo)'
    )
    .option('--force', 'Skip confirmation prompt', false)
    .hook('preAction', selectReleaseRemote)
    .action(prepare);

  program
    .command('draft')
    .description('Run Create Release Draft from main')
    .argument('<release-version>', 'App version (e.g. 0.47.0-rc.1)', parseVersion)
    .option('--force', 'Skip confirmation prompt', false)
    .action(
      (
        version: string,
        options: {
          /** Skip the draft creation prompt. */
          force: boolean;
        }
      ) => dispatch(draftWorkflow(version), options.force)
    );

  program
    .command('upload')
    .description('Run Upload Release Assets from main using tested desktop builds')
    .argument('<release-version>', 'App version (e.g. 0.47.0-rc.1)', parseVersion)
    .requiredOption(
      '--run-ids <ids>',
      'Comma-separated build run IDs, one per platform',
      parseRunIds
    )
    .option(
      '--force',
      'Skip confirmation prompt (does not allow modifying a published release)',
      false
    )
    .action(
      (
        version: string,
        options: {
          /** Validated, comma-separated desktop build run IDs. */
          runIds: string;
          /** Skip the upload prompt without enabling uploads to published releases. */
          force: boolean;
        }
      ) => dispatch(uploadWorkflow(version, options.runIds), options.force)
    );
}
