// Copyright 2026 The Kubernetes Authors
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, realpathSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';
import { dist, root, workflow, Workspace } from './workspace.js';

const upstream = 'kubernetes-sigs/headlamp';
const fork = 'example-org/headlamp';
const cli = join(dist, 'index.js');
const fixture = new URL('./fixtures/release-api.js', import.meta.url).href;

/**
 * @param w Temporary checkout for the compiled CLI.
 * @param args User-facing command and options.
 * @param env Repository, authentication and API fixture overrides.
 * @param success Expected process outcome.
 * @param input Optional scripted confirmation response.
 * @returns Process output and checked exit status with GitHub requests intercepted.
 */
function runCli(
  w: Workspace,
  args: string[],
  env: NodeJS.ProcessEnv,
  success = true,
  input?: string
) {
  return w.run(
    'node',
    ['--import', fixture, cli, ...args],
    {
      EXPECTED_REPOSITORY: fork,
      ...env,
    },
    success,
    input
  );
}

test('CLI scopes drafts and builds to the selected repository and rejects ambiguous or unready targets', t => {
  const w = new Workspace(t);
  /**
   * @param options Global repository options.
   * @param env Optional Actions context.
   * @param success Whether the selected destination should allow dispatch.
   * @returns Draft CLI output and status.
   */
  const draft = (options: string[], env: NodeJS.ProcessEnv = {}, success = false) =>
    runCli(
      w,
      [...options, 'draft', '1.2.3-rc.1', '--force'],
      { GITHUB_TOKEN: 'test', ...env },
      success
    );
  for (const invalid of [
    'example-org',
    'example-org/..',
    `${fork}/other`,
    `https://github.com/${fork}`,
  ]) {
    assert.match(draft(['--repo', invalid]).stderr, /Invalid release repository/);
  }
  assert.match(draft(['--repo', fork, '--repo', upstream]).stderr, /only once/);
  assert.match(draft(['--repo', upstream], { GITHUB_REPOSITORY: fork }).stderr, /conflicts/);
  assert.match(draft([], { GITHUB_ACTIONS: 'true' }).stderr, /Missing GITHUB_REPOSITORY/);
  const missing = draft(['--repo', fork], { MISSING_PUBLISHER: '1' });
  assert.match(missing.stderr, /Install and enable publish-release\.yml/);
  assert.ok(!existsSync(w.path('changes')));

  const result = draft(['--repo', fork], {}, true);
  assert.ok(result.stdout.includes(`https://github.com/${fork}/actions/runs/321`));
  assert.equal(
    w.read('changes'),
    `dispatch /repos/${fork}/actions/workflows/draft-release.yml/dispatches\n`
  );
  const build = runCli(
    w,
    ['ci', 'app', '--build', 'hl-rc-1.2.3', '--platform', 'mac', '--repo', fork, '--force'],
    { GITHUB_TOKEN: 'test' }
  );
  assert.ok(build.stdout.includes(`https://github.com/${fork}/actions/runs/322`));
  assert.match(build.stdout, /--run-ids 322 with releaser upload/);
  assert.doesNotMatch(build.stdout, /kubernetes-sigs/);
});

test('legacy placeholder tags require saving the same draft, not creating or publishing a release', t => {
  const w = new Workspace(t);
  const legacy = {
    id: 42,
    name: '0.47.0',
    tag_name: 'untagged-abc',
    draft: true,
    prerelease: false,
    html_url: `https://github.com/${upstream}/releases/tag/untagged-abc`,
    body: 'keep my release notes',
  };
  w.write('release.json', JSON.stringify(legacy));
  const env = { GITHUB_TOKEN: 'test', EXPECTED_REPOSITORY: upstream, READ_ONLY: '1' };
  const result = runCli(w, ['prepare', '0.47.0', '--force'], env, false);
  assert(result.stderr.includes(legacy.html_url));
  assert.match(result.stderr, /Legacy draft 42/);
  assert.match(result.stderr, /keep its notes, select v0\.47\.0 .*Save draft/);
  assert.match(result.stderr, /Do not publish, push a Git tag or create a second draft/);
  assert.match(result.stderr, /ci app --build hl-rc-0\.47\.0.*releaser upload 0\.47\.0/);
  assert.deepEqual(JSON.parse(w.read('release.json')), legacy);
  assert(!existsSync(w.path('changes')));
  w.write('release.json', JSON.stringify({ ...legacy, tag_name: 'v0.47.0' }));
  const canonical = runCli(w, ['prepare', '0.47.0', '--force'], env, false);
  assert.match(canonical.stderr, /individual build and upload commands/);
  assert.doesNotMatch(canonical.stderr, /Legacy draft/);
});

test('missing or disabled upstream publication prevents all branch and tag pushes and dispatches', t => {
  const w = new Workspace(t);
  w.git('init', '-q', '-b', 'hl-rc-1.2.3');
  w.write('app/package.json', '{"version":"1.2.3"}');
  w.git('add', 'app');
  w.git('commit', '--no-gpg-sign', '-qm', 'release');
  w.git('tag', '--no-sign', '-a', 'v1.2.3', '-m', 'candidate');
  w.git('remote', 'add', 'origin', `https://github.com/${upstream}.git`);
  const git = w.run('which', ['git']).stdout.trim();
  w.tool(
    'git',
    `
    const args = process.argv.slice(2);
    if (args.includes('push')) {
      require('node:fs').appendFileSync('changes','push\\n');
      process.exit(1);
    }
    const result = require('node:child_process').spawnSync(${JSON.stringify(
      git
    )},args,{stdio:'inherit'});
    process.exit(result.status ?? 1);
  `
  );
  for (const failure of [
    { MISSING_PUBLISHER: '1' },
    { PUBLISHER_STATE: 'disabled_manually' },
    { NO_MAIN_PUBLISHER: '1' },
    { NO_DISPATCH: '1' },
  ]) {
    for (const command of ['prepare', 'publish']) {
      const result = runCli(
        w,
        [
          command,
          '1.2.3',
          '--repo',
          upstream,
          '--force',
          ...(command === 'publish' ? ['--allow-unsigned'] : []),
        ],
        {
          EXPECTED_REPOSITORY: upstream,
          GITHUB_TOKEN: 'test',
          READ_ONLY: '1',
          NO_RELEASE: '1',
          ...failure,
        },
        false
      );
      assert.match(
        result.stderr,
        /Install and enable publish-release\.yml.*kubernetes-sigs\/headlamp main/
      );
      assert(!existsSync(w.path('changes')));
    }
  }
});

test('an outdated Linux workflow prevents the entire desktop build batch from starting', t => {
  const w = new Workspace(t);
  const result = runCli(
    w,
    ['ci', 'app', '--build', 'hl-rc-1.2.3', '--repo', fork, '--force'],
    { GITHUB_TOKEN: 'test', LEGACY_PLATFORM: 'linux' },
    false
  );
  assert.match(
    result.stderr,
    /app-artifacts-linux\.yml at tested.*provenance.*No builds dispatched/
  );
  assert(!existsSync(w.path('changes')));
});

test('listing a fork returns only its run, artifact and Actions URLs and keeps JSON parseable', t => {
  const w = new Workspace(t);
  const args = ['ci', 'app', '--list', '--platform', 'mac', '--latest', '2', '--repo', fork];
  const env = { GITHUB_TOKEN: 'test' };
  const base = `https://github.com/${fork}/actions`;
  const url = `${base}/runs/322`;
  const download = `${url}/artifacts/17`;
  const { stdout } = runCli(w, args, env);
  assert(stdout.includes(download));
  assert(stdout.trimEnd().endsWith(base));
  assert(!stdout.includes(upstream));
  const json = runCli(w, [...args, '--output', 'json'], env);
  const [
    {
      runs: [run],
    },
  ] = JSON.parse(json.stdout);
  assert.equal(run.url, url);
  assert.equal(run.artifacts[0].downloadUrl, download);
});

test('release check distinguishes a draft, a rehearsal and a publicly signed prerelease', t => {
  const w = new Workspace(t);
  const version = '1.2.3-rc.1';
  const name = `headlamp-${version}`;
  const assets = [
    ...['arm64', 'x64'].flatMap(arch => [
      `Headlamp-${version}-mac-${arch}.dmg`,
      `Headlamp-${version}-win-${arch}.exe`,
    ]),
    ...['arm64', 'x64', 'armv7l'].flatMap(arch =>
      ['tar.gz', 'AppImage'].map(ext => `Headlamp-${version}-linux-${arch}.${ext}`)
    ),
    `headlamp_${version}-1_amd64.deb`,
    'checksums.txt',
    'checksums.txt.sigstore.json',
    `${name}.intoto.jsonl`,
  ].map(name => ({ name, state: 'uploaded', size: 10 }));
  const release = { name, tag_name: `v${version}`, draft: false, prerelease: true, assets };
  w.tool(
    'cosign',
    `
    const assert = require('node:assert/strict');
    const args = process.argv.slice(2);
    assert.equal(args[1], 'ghcr.io/headlamp-k8s/headlamp:v${version}');
    assert.equal(args[args.indexOf('--certificate-github-workflow-sha')+1], 'tested');
    require('node:fs').appendFileSync('images', args[1]+'\\n');
    if (process.env.IMAGE_FAILED) process.exit(1);
  `
  );
  /**
   * @param repository Target of the release check.
   * @param env Tag and image availability overrides.
   * @param success Expected readiness decision.
   * @returns Release diagnostics and exit status.
   */
  const check = (repository: string, env: NodeJS.ProcessEnv = {}, success = true) =>
    runCli(
      w,
      ['check', version, '--repo', repository],
      { GITHUB_TOKEN: 'test', EXPECTED_REPOSITORY: repository, ...env },
      success
    );
  w.write('release.json', JSON.stringify({ ...release, draft: true }));
  assert.match(check(upstream, { NO_TAG: '1' }).stdout, /Draft .*has all required files/);
  w.write('release.json', JSON.stringify(release));
  assert.match(check(fork).stdout, /skipping production container/);
  assert(!existsSync(w.path('images')));
  assert.match(check(upstream, { IMAGE_FAILED: '1' }, false).stderr, /image could not be verified/);
  assert.match(
    check(upstream).stdout,
    /Stable-only distribution updates were intentionally not checked/
  );
  assert.equal(w.read('images').trimEnd().split('\n').length, 2);
  for (const [change, error] of [
    [{ prerelease: false }, /expected prerelease=true/],
    [{ name: version }, /expected "headlamp-/],
    [{ assets: assets.slice(1) }, /Missing asset/],
  ] as const) {
    w.write('release.json', JSON.stringify({ ...release, ...change }));
    assert.match(check(upstream, {}, false).stderr, error);
  }
});

test('verify-assets never accepts an ID pinned to another version', t => {
  const w = new Workspace(t);
  w.write('assets.json', '[]');
  const result = runCli(
    w,
    ['ci', 'verify-assets', '--repo', fork, '--release-id', '123', '1.2.4', 'bundle.json'],
    { GITHUB_TOKEN: 'test' },
    false
  );
  assert.match(result.stderr, /No matching release found for tag v1\.2\.4/);
});

test('CLI prefers environment tokens and reads gh only once locally without logging credentials', t => {
  const w = new Workspace(t);
  w.tool(
    'gh',
    `
    require('node:assert/strict').deepEqual(process.argv.slice(2), ['auth', 'token', '--hostname', 'github.com']);
    require('node:fs').appendFileSync('token-requests', 'lookup\\n');
    console.log('fixture-from-gh');
    if (process.env.FAIL_AUTH) {
      console.error('private diagnostic');
      process.exit(1);
    }
  `
  );
  /**
   * @param env Authentication sources for a single CLI invocation.
   * @param success Whether authentication is expected to succeed.
   * @returns Process output after checking that no fixture credentials leaked.
   */
  function draft(env: NodeJS.ProcessEnv, success = true) {
    const result = runCli(w, ['draft', '1.2.3', '--repo', fork, '--force'], env, success);
    for (const secret of [
      'fixture-from-gh',
      'fixture-env-token',
      'fixture-gh-token',
      'private diagnostic',
    ]) {
      assert.ok(!(result.stdout + result.stderr).includes(secret));
    }
    return result;
  }
  const actions = draft({ GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: fork }, false);
  assert.match(actions.stderr, /Set GITHUB_TOKEN or GH_TOKEN/);
  draft({
    GITHUB_TOKEN: 'fixture-env-token',
    GH_TOKEN: 'fixture-gh-token',
    EXPECTED_AUTH: 'fixture-env-token',
  });
  draft({ GH_TOKEN: 'fixture-gh-token', EXPECTED_AUTH: 'fixture-gh-token' });
  assert.ok(!existsSync(w.path('token-requests')));
  draft({ EXPECTED_AUTH: 'fixture-from-gh' });
  assert.equal(w.read('token-requests'), 'lookup\n');
  assert.match(draft({ FAIL_AUTH: '1' }, false).stderr, /gh auth login/);
  assert.equal(w.read('changes').trimEnd().split('\n').length, 3);
});

test('--repo selects only a safe Git remote for prepare and publish', t => {
  const w = new Workspace(t);
  w.tool('gh', `process.exit(1)`);
  /**
   * @param command Operation that must resolve the fork remote.
   * @param success Whether validation should reach the confirmation prompt.
   * @param options Additional remote selection flags.
   * @returns Result after declining any confirmation.
   */
  const run = (command: string, success: boolean, ...options: string[]) =>
    runCli(w, [command, '1.2.3', '--repo', fork, ...options], {}, success, 'n\n');
  w.git('init', '-q', '-b', 'main');
  w.git('add', '.');
  w.git('commit', '--no-gpg-sign', '--allow-empty', '-qm', 'base');
  w.git('remote', 'add', 'origin', `https://github.com/${upstream}.git`);
  w.git('remote', 'add', 'practice', `git@github.com:${fork}.git`);
  const missing = run('prepare', true);
  assert.match(missing.stdout, /Create hl-rc-1\.2\.3/);
  assert.match(missing.stdout, /Cancelled/);

  w.write('pending.txt', 'keep');
  w.git('add', 'pending.txt');
  assert.match(run('prepare', false, '--force').stderr, /clean worktree/);
  assert.equal(w.read('pending.txt'), 'keep');
  w.git('commit', '--no-gpg-sign', '-qm', 'save pending work');
  w.git('branch', 'hl-rc-1.2.3');
  const wrong = run('prepare', false, '--force');
  assert.match(wrong.stderr, /git switch hl-rc-1\.2\.3/);
  assert.doesNotMatch(wrong.stderr, /releaser start/);
  w.git('worktree', 'add', '-q', 'release-checkout', 'hl-rc-1.2.3');
  const elsewhere = run('prepare', false);
  assert.ok(
    elsewhere.stderr.includes(`Run prepare from ${realpathSync(w.path('release-checkout'))}`)
  );
  assert.doesNotMatch(elsewhere.stderr, /git switch/);
  w.git('worktree', 'remove', 'release-checkout');
  w.git('switch', '-q', 'hl-rc-1.2.3');
  const result = run('prepare', true);
  assert.ok(result.stdout.includes(`Push hl-rc-1.2.3 to practice (${fork})`));
  assert.match(result.stdout, /Cancelled/);

  w.git('remote', 'add', 'alternate', 'ssh://git@github.com/Example-Org/Headlamp.git');
  for (const command of ['prepare', 'publish']) {
    const ambiguous = run(command, false, '--force');
    assert.ok(ambiguous.stderr.includes(`Multiple Git remotes match ${fork}`));
    const wrongRemote = run(command, false, '--remote', 'origin');
    assert.ok(wrongRemote.stderr.includes(`must fetch and push only ${fork}`));
  }
  assert.match(run('prepare', true, '--remote', 'practice').stdout, /Cancelled/);
  w.git('remote', 'remove', 'alternate');
  w.git('remote', 'set-url', '--push', 'practice', `https://github.com/${upstream}.git`);
  for (const command of ['prepare', 'publish']) {
    assert.match(run(command, false, '--force').stderr, /No Git remote/);
  }
});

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
    /** Shell script, absent on action-only steps. */
    run?: string;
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
  /** Workflow-wide environment, including the published image coordinates. */
  env?: Record<string, string>;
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

test('draft creation, uploads and publication share the same release queue', t => {
  const w = new Workspace(t);
  const draft = readWorkflow(w, 'draft-release').concurrency;
  const upload = readWorkflow(w, 'push-release-assets').jobs.publish.concurrency;
  const release = readWorkflow(w, 'publish-release');
  assert.deepEqual(draft, { group: 'release-assets-${{ inputs.releaseName }}', queue: 'max' });
  assert.deepEqual(upload, { group: 'release-assets-${{ inputs.release_name }}', queue: 'max' });
  assert.deepEqual(release.concurrency, upload);
  const publication = release.jobs.publish.concurrency;
  assert.ok(publication);
  assert.equal(publication.queue, 'max');
  assert.doesNotMatch(publication.group, /\$\{\{/);
});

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

test('workflow scripts read expressions from env instead of pasting them into code', () => {
  const directory = join(root, '.github');
  const files = readdirSync(directory, { recursive: true, encoding: 'utf8' }).filter(file =>
    /^(workflows|actions)\/.+\.ya?ml$/.test(file)
  );
  assert.ok(files.includes('actions/setup-releaser/action.yml'));
  const unsafe = files.flatMap(file => {
    const source: {
      /** Jobs in a workflow. */
      jobs?: Record<string, Job>;
      /** Steps in a composite action. */
      runs?: Job;
    } = parse(readFileSync(join(directory, file), 'utf8'));
    return [...Object.values(source.jobs ?? {}), source.runs ?? {}]
      .flatMap(job => job.steps ?? [])
      .filter(step => `${step.run} ${step.with?.script}`.includes('${{'))
      .map(step => `${file}: ${step.name}`);
  });
  assert.deepEqual(unsafe, []);
});

test('embedded builds accept only versions that make can expand safely', t => {
  const w = new Workspace(t);
  const GITHUB_OUTPUT = w.path('output');
  w.write('app/package.json', '{"version":"1.2.3-rc.1"}');
  /**
   * @param INPUT_VERSION Manual version, or empty to use the app's version.
   * @param success Whether the version should be accepted.
   * @returns The output that the build step reads.
   */
  const select = (INPUT_VERSION: string, success = true) => {
    w.write('output', '');
    w.step('app-artifacts-embedded', 'Get version', { INPUT_VERSION, GITHUB_OUTPUT }, success);
    return w.read('output');
  };
  assert.equal(select(''), 'version=1.2.3-rc.1\n');
  assert.equal(select('1.2.3+build_1'), 'version=1.2.3+build_1\n');
  for (const invalid of [
    '$(shell id)',
    '`id`',
    '1.2.3;id',
    '1.2.3 x',
    '1.2.3\nx=y',
    '../x',
    '-n',
  ]) {
    assert.equal(select(invalid, false), '', invalid);
  }
});

test('rendered drafts link to the published image and advertise Flatpak only for stable upstream releases', t => {
  const w = new Workspace(t);
  const publisher = readWorkflow(w, 'container-publish').env;
  assert.ok(publisher?.REGISTRY && publisher.IMAGE_NAME);
  const [owner, image] = publisher.IMAGE_NAME.split('/');
  const draft = readWorkflow(w, 'draft-release').jobs.build.steps?.find(
    step => step.name === 'Create Release Draft'
  );
  assert.ok(draft?.with);
  assert.equal(draft.with.repository, '${{ github.repository }}');
  assert.equal(draft.with.prerelease, "${{ contains(github.event.inputs.releaseName, '-') }}");
  for (const [repository, version, flatpak] of [
    [upstream, '1.2.3', true],
    [upstream, '1.2.3-alpha.1', false],
    [upstream, '1.2.3-beta.1', false],
    [upstream, '1.2.3-rc.1', false],
    [fork, '1.2.3', false],
    [fork, '1.2.3-rc.1', false],
  ] as const) {
    w.write('output', '');
    w.step('draft-release', 'Select release display name', {
      GITHUB_REPOSITORY: repository,
      RELEASE_NAME: version,
      GITHUB_OUTPUT: w.path('output'),
    });
    const values = Object.fromEntries(
      w
        .read('output')
        .trimEnd()
        .split('\n')
        .map(line => line.split('=', 2))
    );
    const body: string = draft.with.body
      .split('<!-- end-release-notes -->')[1]
      .replace(/\$\{\{ steps\.release_name\.outputs\.container \}\}/g, values.container)
      .replace(/\$\{\{ steps\.release_name\.outputs\.flatpak \}\}/g, values.flatpak)
      .replace(/\$\{\{ github\.repository \}\}/g, repository)
      .replace(/\$\{\{ github\.event\.inputs\.releaseName \}\}/g, version);
    assert.doesNotMatch(body, /\$\{\{|undefined/);
    if (repository === upstream) {
      const ref = `${publisher.REGISTRY}/${publisher.IMAGE_NAME}:v${version}`;
      assert.ok(body.includes(`\`docker pull ${ref}\``));
      assert.ok(
        body.includes(
          `[GitHub Packages](https://github.com/orgs/${owner}/packages/container/package/${image})`
        )
      );
      assert.doesNotMatch(body, /Practice release only/);
    } else {
      assert.match(body, /Practice release only/);
      assert.doesNotMatch(body, /ghcr\.io|\/packages\/container\//);
    }
    assert.equal(body.includes('https://flathub.org/apps/details/io.kinvolk.Headlamp'), flatpak);
    const downloads = [
      ...body.matchAll(/https:\/\/github\.com\/([^)]*\/releases\/download\/[^)]+)/g),
    ].map(m => m[1]);
    assert.ok(downloads.length > 0);
    for (const url of downloads)
      assert(url.startsWith(`${repository}/releases/download/v${version}/`), url);
    assert(downloads.some(url => url.endsWith(`/headlamp_${version}-1_amd64.deb`)));
    assert(!downloads.some(url => url.endsWith('.msi')));
  }
});

test('distribution workflows gate all entry jobs on the upstream repository', t => {
  const w = new Workspace(t);
  const guard = `github.repository == '${upstream}'`;
  for (const name of [
    'container-publish',
    'docker-extension-release',
    'helm-chart-release',
    'pr-to-update-chart',
    'pr-to-update-choco',
    'push-chocolatey-pkg',
    'trigger-flatpak-update',
    'trigger-website-build',
  ]) {
    for (const [job, config] of Object.entries(readWorkflow(w, name).jobs)) {
      const condition = config.if?.trim() ?? '';
      if (config.needs?.length) {
        assert.doesNotMatch(condition, /always\(\)/, `${name}: ${job}`);
        continue;
      }
      assert.ok(condition === guard || condition.startsWith(`${guard} &&`), `${name}: ${job}`);
      // An ungrouped OR would let one event bypass the repository check.
      let depth = 0;
      for (const part of condition.split('||').slice(0, -1)) {
        depth += part.split('(').length - part.split(')').length;
        assert.ok(depth > 0, `${name}: ${job}`);
      }
    }
  }
});

test('forks run Scorecard without publishing external results', t => {
  const job = readWorkflow(new Workspace(t), 'scorecard-analysis').jobs.analysis;
  assert.ok(!('if' in job));
  const analysis = job.steps?.find(step => step.uses?.startsWith('ossf/scorecard-action@'));
  assert.ok(analysis);
  assert.ok(!('if' in analysis));
  assert.equal(
    analysis.with?.publish_results,
    "${{ github.repository == 'kubernetes-sigs/headlamp' }}"
  );
});

/**
 * @param w Workspace recording downstream dispatches.
 * @param env Release tag, repository or Latest decision overrides.
 * @param success Expected result after all eligible channels were attempted.
 * @returns Status and diagnostics for the publication handoff.
 */
function dispatch(w: Workspace, env: NodeJS.ProcessEnv, success = true) {
  return w.step(
    'publish-release',
    'Dispatch stable distribution updates',
    {
      GITHUB_REPOSITORY: upstream,
      RELEASE_TAG: 'v1.2.3',
      LATEST: 'true',
      ...env,
    },
    success
  );
}

test('practice releases cannot dispatch distributions', t => {
  const w = new Workspace(t);
  w.tool('gh', `require('node:fs').writeFileSync('dispatched', '')`);
  const result = dispatch(w, { GITHUB_REPOSITORY: fork }, false);
  assert.match(result.stdout, /disabled for practice releases/);
  assert.ok(!existsSync(w.path('dispatched')));
});

test('stable dispatches pin the promoted release', t => {
  const w = new Workspace(t);
  w.tool('gh', `console.log(process.argv.slice(2).join(' '))`);
  for (const latest of ['true', 'false']) {
    const calls = dispatch(w, { LATEST: latest }).stdout.trimEnd().split('\n');
    const workflows = ['helm-chart-release'];
    if (latest === 'true') {
      workflows.push(
        'pr-to-update-choco',
        'trigger-flatpak-update',
        'docker-extension-release',
        'pr-to-update-chart'
      );
    }
    assert.deepEqual(
      calls,
      workflows.map(
        name => `workflow run ${name}.yml --repo ${upstream} --ref main -f release_tag=v1.2.3`
      )
    );
  }
});

test('invalid and prerelease tags cannot dispatch even with latest set', t => {
  const w = new Workspace(t);
  w.tool('gh', `require('node:fs').writeFileSync('dispatched', '')`);
  for (const tag of ['1.2.3', 'v1.2.3-rc.1']) {
    assert.match(dispatch(w, { RELEASE_TAG: tag }, false).stdout, /Not a stable app release/);
    assert.ok(!existsSync(w.path('dispatched')));
  }
});

test('a failed dispatch still attempts the remaining stable channels', t => {
  const w = new Workspace(t);
  w.tool(
    'gh',
    `
    console.log(process.argv[4]);
    if (process.argv[4] === 'trigger-flatpak-update.yml') process.exitCode = 1;
  `
  );
  const result = dispatch(w, {}, false);
  assert.ok(result.stdout.split('\n').includes('pr-to-update-chart.yml'));
  assert.ok(
    result.stdout.includes(
      'v1.2.3 was published. Retry these workflows separately: trigger-flatpak-update'
    )
  );
});

test('draft creation refuses to overwrite an existing release', t => {
  const w = new Workspace(t);
  w.tool(
    'gh',
    `
    const assert = require('node:assert/strict');
    assert.ok(process.argv.includes('--paginate'));
    assert.ok(process.argv.at(-1).includes('env.RELEASE_DISPLAY_NAME'));
    assert.ok(process.argv.at(-1).includes('env.RELEASE_TAG'));
    console.log(process.env.MATCH);
  `
  );
  for (const match of ['', '123']) {
    const result = w.step(
      'draft-release',
      'Refuse to overwrite an existing release',
      {
        MATCH: match,
        RELEASE_TAG: 'v1.2.3',
        RELEASE_DISPLAY_NAME: '1.2.3',
        GITHUB_REPOSITORY: upstream,
      },
      !match
    );
    if (match) assert.match(result.stdout, /Refusing to overwrite/);
  }
});

test('Chocolatey receives only the published x64 installer hash', t => {
  const w = new Workspace(t);
  /**
   * @param success Whether the manifest identifies a unique Windows installer.
   * @returns The checksum step's output and status.
   */
  const checksum = (success: boolean) =>
    w.step(
      'pr-to-update-choco',
      'Download checksum / Set hash and checksum',
      {
        TAG: 'v1.2.3',
        GITHUB_ENV: w.path('env'),
      },
      success
    );
  w.tool(
    'curl',
    `
    require('node:assert/strict').ok(process.argv.at(-1).endsWith('/download/v1.2.3/checksums.txt'));
    console.log('a'.repeat(64) + '  Headlamp-1.2.3-win-arm64.exe');
    console.log('b'.repeat(64) + '  Headlamp-1.2.3-win-x64.exe');
  `
  );
  checksum(true);
  assert.deepEqual(w.read('env').trimEnd().split('\n'), [
    'LATEST_HEADLAMP_TAG=1.2.3',
    `WIN_FILE_HASH=${'b'.repeat(64)}`,
  ]);
  unlinkSync(w.path('env'));
  w.tool('curl', `console.log('a'.repeat(64) + '  Headlamp-1.2.3-win-arm64.exe')`);
  checksum(false);
  assert.ok(!existsSync(w.path('env')));
});

test('Chocolatey PRs only assign human actors', t => {
  const w = new Workspace(t);
  w.tool('git', '');
  w.tool('gh', `console.log(JSON.stringify(process.argv.slice(2)))`);
  for (const actor of ['github-actions[bot]', 'maintainer']) {
    const result = w.step('pr-to-update-choco', 'Create PR branch and push', {
      LATEST_HEADLAMP_TAG: '1.2.3',
      GITHUB_ACTOR: actor,
    });
    const args: string[] = JSON.parse(result.stdout);
    if (actor === 'maintainer') assert.equal(args[args.indexOf('--assignee') + 1], actor);
    else assert.ok(!args.includes('--assignee'));
  }
});
