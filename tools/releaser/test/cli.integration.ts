// Copyright 2026 The Kubernetes Authors
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { existsSync, realpathSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { dist, root, workflow, Workspace } from './workspace.js';
const upstream = 'kubernetes-sigs/headlamp';
const fork = 'example-org/headlamp';
/** Actions concurrency settings used to serialize release mutations. */
interface Queue {
  /** Lock key shared by writers. */
  group: string;
  /** Pending-run retention policy. */
  queue: string;
}

/** Workflow job fields relevant to routing, signing and distribution policy. */
interface Job {
  /** Upstream jobs whose success gates this job. */
  needs?: string | string[];
  /** Job-level repository and trigger guard. */
  if?: string;
  /** Lock for a single job rather than the complete workflow. */
  concurrency?: Queue;
  /** Steps whose action settings and conditions are inspected. */
  steps?: {
    /** Display name used to locate the relevant command. */
    name?: string;
    /** Versioned action identifier. */
    uses?: string;
    /** Step-level eligibility expression. */
    if?: string;
    /** Inputs passed to the action. */
    with?: Record<string, string>;
    /** Environment passed to the step's shell or action. */
    env?: Record<string, string>;
  }[];
}

/**
 * @param w Workspace running the same Ruby YAML parser as the chart steps.
 * @param name Workflow basename without `.yml`.
 * @returns The workflow lock and jobs keyed by their Actions IDs.
 */
function readWorkflow(
  w: Workspace,
  name: string
): {
  /** Repository-wide lock, if present. */
  concurrency?: Queue;
  /** Triggered and dependent jobs. */
  jobs: Record<string, Job>;
} {
  const result = w.run(
    'ruby',
    ['-ryaml', '-rjson', '-e', 'puts JSON.generate(YAML.safe_load(STDIN.read))'],
    {},
    true,
    workflow(name)
  );
  return JSON.parse(result.stdout);
}

test('push filters accept real stable and prerelease branch names without broadening ordinary pushes', t => {
  const w = new Workspace(t);
  const branches = [
    'hl-rc-1.2.3',
    'hl-rc-1.2.3-rc.1',
    'main',
    'rc-1.2.3',
    'testing-rc-1.2.3',
    'topic',
    'hl-rc-1/x',
  ];
  for (const name of [
    'app',
    'backend-embed-test',
    'backend-test',
    'build-container',
    'build-other-arch',
    'dex-oauth2-proxy-e2e',
    'frontend',
    'helm-chart-lint-test',
    'helm-chart-template-test',
  ]) {
    const matched = w.run(
      'ruby',
      [
        '-ryaml',
        '-rjson',
        '-e',
        `
      config = YAML.safe_load(STDIN.read)
      filters = (config["on"] || config.fetch(true)).fetch("push").fetch("branches")
      puts JSON.generate(ARGV.select { |b| filters.any? { |p| File.fnmatch?(p, b, File::FNM_PATHNAME) } })
    `,
        ...branches,
      ],
      {},
      true,
      workflow(name)
    );
    assert.deepEqual(JSON.parse(matched.stdout), branches.slice(0, 5), name);
  }
});

test('RBAC upgrades use an available image before a candidate image exists', t => {
  const w = new Workspace(t);
  const steps = readWorkflow(w, 'helm-chart-lint-test').jobs['lint-test'].steps;
  const overrides = steps?.find(step => step.name === 'Test RBAC upgrades on a real cluster')?.env
    ?.E2E_HELM_SET_ARGS;
  assert.ok(overrides);
  const result = w.run('helm', [
    'template',
    'candidate',
    join(root, 'charts/headlamp'),
    '--set',
    'image.tag=0.47.0-rc.1',
    ...overrides.split(/\s+/),
  ]);
  assert.match(result.stdout, /headlamp:latest/);
  assert.match(result.stdout, /imagePullPolicy: IfNotPresent/);
  assert.doesNotMatch(result.stdout, /headlamp:0\.47\.0-rc\.1/);
});

test('desktop workflows keep signing credentials upstream and check out the selected repository', t => {
  const w = new Workspace(t);
  const mac = readWorkflow(w, 'app-artifacts-mac').jobs;
  const signing = `github.repository == '${upstream}' && inputs.signBinaries`;
  const steps = mac['build-mac'].steps;
  for (const name of ['Add MacOS certs', 'Build Signed and Notarized App Mac']) {
    assert.equal(steps?.find(step => step.name === name)?.if, signing);
  }
  assert.equal(mac['verify-notarization'].if, signing);
  assert.equal(
    steps?.find(step => step.name === 'Build Unsigned App Mac')?.if,
    `github.repository != '${upstream}' || !inputs.signBinaries`
  );
  const windows = readWorkflow(w, 'app-artifacts-win').jobs['build-windows'];
  assert.equal(windows.if, `github.repository == '${upstream}' || !inputs.signBinaries`);
  const checkout = windows.steps?.find(step => step.with?.path === 'headlamp');
  assert.ok(checkout?.with);
  assert.equal(checkout.with.repository, undefined);
  assert.equal(checkout.with.ref, '${{ github.event.inputs.buildBranch }}');
});
