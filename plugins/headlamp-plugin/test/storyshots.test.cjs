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

const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { load } = require('./helpers/source.cjs');

function makeElement(tagName, attributes = {}, children = []) {
  const attrs = Object.entries(attributes).map(([name, value]) => ({ name, value }));
  const el = {
    nodeType: 1,
    tagName,
    attributes: attrs,
    childNodes: children,
    className: attributes.class || '',
    textContent: '',
    setAttribute(name, value) {
      const existing = this.attributes.find(attr => attr.name === name);
      if (existing) {
        existing.value = value;
      } else {
        this.attributes.push({ name, value });
      }
      if (name === 'class') {
        this.className = value;
      }
    },
    getAttribute(name) {
      return this.attributes.find(attr => attr.name === name)?.value;
    },
    removeAttribute(name) {
      this.attributes = this.attributes.filter(attr => attr.name !== name);
    },
  };
  return el;
}

function createHarness(options = {}) {
  const suites = [];
  const suiteStack = [];
  const tests = [];
  const skipped = [];
  const hooks = { beforeAll: [], beforeEach: [], afterEach: [] };
  const mocksRegistered = [];
  const snapshotCalls = [];
  const workerEvents = new EventEmitter();
  const clearCalls = [];
  let pendingQueries = 0;

  const currentSuite = () => suiteStack[suiteStack.length - 1] || null;

  const describeFn = (name, fn) => {
    const suite = { name, tests: [], suites: [] };
    if (currentSuite()) {
      currentSuite().suites.push(suite);
    } else {
      suites.push(suite);
    }
    suiteStack.push(suite);
    try {
      fn();
    } finally {
      suiteStack.pop();
    }
  };

  const testFn = Object.assign(
    (name, fn, timeout) => {
      const entry = { suite: currentSuite()?.name || null, name, fn, timeout };
      tests.push(entry);
      currentSuite()?.tests.push(entry);
    },
    {
      skip(name, fn) {
        skipped.push({ suite: currentSuite()?.name || null, name, fn });
      },
    }
  );

  const viMock = {
    mock(id, factory) {
      mocksRegistered.push({ id, factory });
    },
    useFakeTimers: () => {},
    useRealTimers: () => {},
    restoreAllMocks: () => {},
    advanceTimersByTime: ms => options.onAdvanceTimers?.(ms),
    advanceTimersByTimeAsync: async ms => {
      options.onAdvanceTimers?.(ms);
    },
    dynamicImportSettled: async () => {},
  };

  const expectFn = actual => ({
    toEqual(expected) {
      assert.deepEqual(actual, expected);
    },
    async toMatchFileSnapshot(snapshotPath) {
      snapshotCalls.push({ actual, snapshotPath });
    },
  });

  const body = options.body || makeElement('BODY', { style: 'overflow: hidden;' }, []);
  const doc = {
    nodeType: 9,
    attributes: [],
    childNodes: [body],
    body,
  };
  const win = options.window || {};

  const queryClient = {
    clear() {
      clearCalls.push(true);
    },
    isFetching() {
      return pendingQueries;
    },
    getQueryCache() {
      return {
        findAll: () => (pendingQueries > 0 ? [{ queryKey: ['pods'] }] : []),
      };
    },
  };

  const composedMap = options.composedMap || new Map();

  const mod = load('config/storyshots/storyshots-test.mts', {
    globals: {
      document: doc,
      window: win,
      Node: { ELEMENT_NODE: 1 },
      ResizeObserver: options.ResizeObserver,
    },
    mocks: {
      vitest: {
        afterEach: fn => hooks.afterEach.push(fn),
        beforeAll: fn => hooks.beforeAll.push(fn),
        beforeEach: fn => hooks.beforeEach.push(fn),
        describe: describeFn,
        expect: expectFn,
        test: testFn,
        vi: viMock,
      },
      '@storybook/react': {
        setProjectAnnotations: annotations => ({ beforeAll: () => annotations }),
        composeStories: entry => composedMap.get(entry) || {},
      },
      '@testing-library/react': {
        act: async fn => fn(),
        render: () => ({}),
        waitFor: async fn => fn(),
      },
      'msw-storybook-addon': {
        getWorker: () => ({ events: workerEvents }),
      },
      react: {
        createElement: (type, props) => ({ type, props }),
      },
      '../.storybook/preview': {
        queryClient,
        decorators: [],
      },
    },
  });

  return {
    mod,
    suites,
    tests,
    skipped,
    hooks,
    mocksRegistered,
    snapshotCalls,
    workerEvents,
    clearCalls,
    body,
    window: win,
    setPendingQueries(n) {
      pendingQueries = n;
    },
  };
}

test('initTests skips cleanly without failing when no story files match', () => {
  const harness = createHarness();
  assert.equal(typeof harness.mod.initTests, 'function');

  harness.mod.initTests({ storyFiles: {} });

  assert.equal(harness.suites.length, 1);
  assert.equal(harness.suites[0].name, 'Storybook Tests');
  assert.equal(harness.tests.length, 0);
  assert.equal(harness.skipped.length, 1);
  assert.equal(harness.skipped[0].name, 'No story files found');
});

test('initTests renders enabled stories, normalizes dynamic IDs, and snapshots to story dir', async t => {
  const cwd = process.cwd();
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sdk-storyshots-')));
  process.chdir(dir);
  t.after(() => {
    process.chdir(cwd);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const styleNode = makeElement('STYLE');
  styleNode.textContent = '.xterm-dom-renderer-owner-12 {} .blink_underline_3 {}';
  const inputNode = makeElement('INPUT', {
    id: ':r1:',
    for: 'prefix:r2:',
    class: 'xterm-dom-renderer-owner-42',
  });
  const chartNode = makeElement('SVG', { id: 'recharts123-clip' });
  const body = makeElement('BODY', { style: 'padding-right: 16px;' }, [
    styleNode,
    inputNode,
    chartNode,
  ]);

  const waitStates = [];
  const runs = [];
  const enabledStory = {
    parameters: {
      storyshots: {
        timeout: 9000,
        waitForState: () => waitStates.push('checked'),
      },
    },
    run: async () => runs.push('enabled'),
  };
  const disabledStory = {
    parameters: { storyshots: { disable: true } },
    run: async () => runs.push('disabled-story'),
  };

  const widgetModule = {
    default: { title: 'Components/Widget' },
    Default: enabledStory,
    Hidden: disabledStory,
  };
  const disabledModule = {
    default: { title: 'DisabledModule', parameters: { storyshots: { disable: true } } },
    One: enabledStory,
  };
  const regexSkippedModule = {
    default: { title: 'WidgetDontTest' },
    One: enabledStory,
  };

  const composedMap = new Map([[widgetModule, { Default: enabledStory, Hidden: disabledStory }]]);
  const harness = createHarness({ body, composedMap });

  harness.mod.initTests({
    storyFiles: {
      '/src/components/Widget.stories.tsx': widgetModule,
      '/src/components/Disabled.stories.tsx': disabledModule,
      '/src/components/Ignored.stories.tsx': regexSkippedModule,
    },
  });

  assert.equal(harness.tests.length, 1);
  assert.equal(harness.tests[0].suite, 'Components/Widget');
  assert.equal(harness.tests[0].name, 'Default');
  assert.equal(harness.tests[0].timeout, 9000);
  assert.ok(harness.window.matchMedia);
  assert.ok(harness.mocksRegistered.some(m => m.id === '@iconify/react'));
  assert.ok(harness.mocksRegistered.some(m => m.id === '@monaco-editor/react'));

  await harness.tests[0].fn();

  assert.deepEqual(runs, ['enabled']);
  assert.deepEqual(waitStates, ['checked']);
  assert.equal(harness.clearCalls.length, 1);
  assert.equal(inputNode.getAttribute('id'), ':mock-test-id:');
  assert.equal(inputNode.getAttribute('for'), ':mock-test-id:');
  assert.equal(inputNode.className, 'xterm-dom-renderer-owner');
  assert.equal(chartNode.getAttribute('id'), 'recharts-id');
  assert.equal(styleNode.textContent, '.xterm-dom-renderer-owner {} .blink_underline {}');
  assert.equal(body.getAttribute('style'), undefined);
  assert.equal(harness.snapshotCalls.length, 1);
  assert.equal(
    harness.snapshotCalls[0].snapshotPath,
    path.join(dir, 'src', 'components', '__snapshots__', 'Widget.Default.stories.storyshot')
  );
  assert.equal(harness.workerEvents.listenerCount('request:start'), 0);
  assert.equal(harness.workerEvents.listenerCount('request:end'), 0);
  assert.equal(harness.workerEvents.listenerCount('request:unhandled'), 0);
});

test('initTests fails cleanly on unhandled MSW requests and removes event listeners', async () => {
  const widgetModule = {
    default: { title: 'NetworkWidget' },
    Default: {},
  };
  const harnessRef = createHarness({
    composedMap: new Map([
      [
        widgetModule,
        {
          Default: {
            run: async () => {
              harnessRef.workerEvents.emit('request:start');
              harnessRef.workerEvents.emit('request:unhandled', {
                request: { url: 'http://localhost:4466/unmocked' },
              });
              harnessRef.workerEvents.emit('request:end');
            },
          },
        },
      ],
    ]),
  });

  harnessRef.mod.initTests({
    storyFiles: { './NetworkWidget.stories.tsx': widgetModule },
  });

  await assert.rejects(() => harnessRef.tests[0].fn(), /unmocked/);
  assert.equal(harnessRef.workerEvents.listenerCount('request:start'), 0);
  assert.equal(harnessRef.workerEvents.listenerCount('request:end'), 0);
  assert.equal(harnessRef.workerEvents.listenerCount('request:unhandled'), 0);
});

test('initTests advances fake timers while a story awaits setTimeout', async () => {
  let resolveTimer;
  let timerFired = false;
  const timerStory = {
    run: () =>
      new Promise(resolve => {
        resolveTimer = () => {
          timerFired = true;
          resolve();
        };
      }),
  };
  const timerModule = { default: { title: 'TimerWidget' }, Default: timerStory };
  const harness = createHarness({
    composedMap: new Map([[timerModule, { Default: timerStory }]]),
    onAdvanceTimers(ms) {
      if (ms > 0 && resolveTimer && !timerFired) {
        resolveTimer();
      }
    },
  });

  harness.mod.initTests({
    storyFiles: { './TimerWidget.stories.tsx': timerModule },
  });

  await harness.tests[0].fn();
  assert.equal(timerFired, true);
  assert.equal(harness.snapshotCalls.length, 1);
});

test('initTests throws when an enabled story module exports zero stories', () => {
  const emptyModule = { default: { title: 'EmptyStories' } };
  const harness = createHarness({ composedMap: new Map([[emptyModule, {}]]) });

  assert.throws(
    () =>
      harness.mod.initTests({
        storyFiles: { '/src/Empty.stories.tsx': emptyModule },
      }),
    /No stories found for this module: EmptyStories/
  );
});

test('initTests wraps compose errors and skips when every individual story is disabled', () => {
  const brokenModule = { default: { title: 'BrokenModule' } };
  const brokenHarness = createHarness({
    composedMap: {
      get() {
        throw new Error('bad CSF');
      },
    },
  });
  assert.throws(
    () =>
      brokenHarness.mod.initTests({
        storyFiles: { '/src/Broken.stories.tsx': brokenModule },
      }),
    /BrokenModule.*bad CSF/
  );

  const disabledStoriesModule = {
    default: { title: 'AllDisabled' },
    First: { parameters: { storyshots: { disable: true } } },
  };
  const harness = createHarness({
    composedMap: new Map([
      [disabledStoriesModule, { First: { parameters: { storyshots: { disable: true } } } }],
    ]),
  });
  harness.mod.initTests({
    storyFiles: { '/src/AllDisabled.stories.tsx': disabledStoriesModule },
  });
  assert.equal(harness.tests.length, 0);
  assert.equal(harness.skipped.length, 1);
  assert.equal(harness.skipped[0].name, 'No enabled stories found');
});

test('initTests preserves existing DOM globals and surfaces pending requests, dynamic imports, and queries', async () => {
  const customMatchMedia = () => ({ matches: true });
  class CustomResizeObserver {}
  let dynamicSettledCount = 0;

  const dynStory = {
    parameters: { storyshots: { waitForDynamicImports: true } },
    run: async () => {},
  };
  const dynModule = { default: { title: 'Dynamic' }, Default: dynStory };

  const harness = createHarness({
    window: { matchMedia: customMatchMedia },
    ResizeObserver: CustomResizeObserver,
    composedMap: new Map([[dynModule, { Default: dynStory }]]),
  });

  harness.mod.initTests({
    storyFiles: { './Dynamic.stories.tsx': dynModule },
  });
  assert.equal(harness.window.matchMedia, customMatchMedia);

  // Trigger lifecycle hooks to cover beforeEach/afterEach/beforeAll paths.
  await harness.hooks.beforeAll[0]();
  harness.hooks.beforeEach[0]();
  harness.hooks.afterEach[0]();

  // Fail while MSW has an unfinished request.
  dynStory.run = async () => {
    harness.workerEvents.emit('request:start');
  };
  await assert.rejects(() => harness.tests[0].fn(), /waiting/);

  // Fail while react-query is still fetching, after finishing MSW request.
  dynStory.run = async () => {
    dynamicSettledCount++;
    harness.setPendingQueries(1);
  };
  await assert.rejects(() => harness.tests[0].fn(), /react-query is still fetching[\s\S]*pods/);
  assert.equal(dynamicSettledCount, 1);
});
