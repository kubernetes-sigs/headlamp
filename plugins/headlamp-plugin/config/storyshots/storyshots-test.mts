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

import { composeStories, type Meta, setProjectAnnotations, type StoryFn } from '@storybook/react';
import { act, render as testingLibraryRender, waitFor } from '@testing-library/react';
import { getWorker } from 'msw-storybook-addon';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import * as previewAnnotations from '../.storybook/preview';

export interface StoryshotsParameters {
  disable?: boolean;
  waitForDynamicImports?: boolean;
  waitForState?: () => void | Promise<void>;
  timeout?: number;
}

export type StoryFile = {
  default: Meta;
  [name: string]: StoryFn | Meta | unknown;
};

type ComposedStory = {
  run: () => Promise<void> | void;
  parameters?: {
    storyshots?: StoryshotsParameters;
  };
};

export interface InitTestsOptions {
  storyFiles?: Record<string, StoryFile>;
  storyKindRegex?: RegExp;
  snapshotsDirName?: string;
  snapshotExtension?: string;
}

// Keep heavy browser/network components deterministic under jsdom snapshot runs.
vi.mock('@iconify/react', () => ({
  Icon: () => null,
  InlineIcon: () => null,
  addCollection: () => {},
}));

vi.mock('@monaco-editor/react', () => ({
  Editor: () => React.createElement('div', { className: 'mock-monaco-editor' }),
  DiffEditor: () => React.createElement('div', { className: 'mock-monaco-diff-editor' }),
  useMonaco: () => null,
  loader: { config: () => null },
  default: () => React.createElement('div', { className: 'mock-monaco-editor' }),
}));

const ELEMENT_NODE = typeof Node !== 'undefined' ? Node.ELEMENT_NODE : 1;

function ensureDomGlobals() {
  if (typeof window !== 'undefined' && !window.matchMedia) {
    window.matchMedia = () =>
      ({
        matches: false,
        addListener: () => {},
        removeListener: () => {},
        media: '',
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => true,
      } as unknown as MediaQueryList);
  }

  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
}

function replaceUseId(node: Node) {
  const attributesToReplace = [
    'id',
    'for',
    'name',
    'aria-describedby',
    'aria-labelledby',
    'aria-controls',
    'aria-activedescendant',
    'aria-owns',
  ];

  if (node.nodeType === ELEMENT_NODE) {
    const element = node as Element;
    for (const attr of Array.from(element.attributes)) {
      if (attributesToReplace.includes(attr.name)) {
        if (attr.value.includes(':')) {
          element.setAttribute(attr.name, ':mock-test-id:');
        } else if (attr.name === 'id' && attr.value.includes('recharts')) {
          element.setAttribute(attr.name, 'recharts-id');
        }
      }
    }

    if (typeof (element as HTMLElement).className === 'string') {
      (element as HTMLElement).className = (element as HTMLElement).className.replace(
        /xterm-dom-renderer-owner-\d+/g,
        'xterm-dom-renderer-owner'
      );
    }

    if (element.tagName === 'STYLE' && typeof element.textContent === 'string') {
      const normalizedTextContent = element.textContent
        .replace(/xterm-dom-renderer-owner-\d+/g, 'xterm-dom-renderer-owner')
        .replace(/blink_(underline|bar|block)_\d+/g, 'blink_$1');

      if (normalizedTextContent !== element.textContent) {
        element.textContent = normalizedTextContent;
      }
    }
  }

  for (const child of Array.from(node.childNodes)) {
    replaceUseId(child);
  }
}

function compose(entry: StoryFile): Record<string, ComposedStory> {
  try {
    return composeStories(entry as Parameters<typeof composeStories>[0]) as unknown as Record<
      string,
      ComposedStory
    >;
  } catch (e) {
    const title = entry.default?.title ?? 'unknown module';
    throw new Error(`There was an issue composing stories for module "${title}": ${e}`);
  }
}

function resolveStoryDir(filePath: string): string {
  // Vite's import.meta.glob('/src/...') produces project-root-prefixed keys like '/src/Foo.stories.tsx'.
  if (filePath.startsWith('/') && !fs.existsSync(filePath)) {
    return path.dirname(path.resolve(process.cwd(), filePath.slice(1)));
  }
  return path.dirname(filePath);
}

export function initTests(initOptions: InitTestsOptions = {}): void {
  ensureDomGlobals();

  const annotations = setProjectAnnotations([previewAnnotations, { testingLibraryRender }]);
  if (annotations.beforeAll) {
    beforeAll(annotations.beforeAll);
  }

  const options = {
    storyKindRegex: initOptions.storyKindRegex ?? /^.*?DontTest$/,
    snapshotsDirName: initOptions.snapshotsDirName ?? '__snapshots__',
    snapshotExtension: initOptions.snapshotExtension ?? '.stories.storyshot',
  };

  const discoveredStoryFiles =
    initOptions.storyFiles ??
    import.meta.glob<StoryFile>('/src/**/*.stories.{js,jsx,ts,tsx}', {
      eager: true,
    });

  const storyEntries = Object.entries(discoveredStoryFiles).map(([filePath, storyFile]) => {
    const storyDir = resolveStoryDir(filePath);
    const componentName = path.basename(filePath).replace(/\.(stories|story)\.[^/.]+$/, '');
    return { filePath, storyFile, componentName, storyDir };
  });

  describe('Storybook Tests', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    if (storyEntries.length === 0) {
      test.skip('No story files found', () => {});
      return;
    }

    let registeredAnyStory = false;

    storyEntries.forEach(({ storyFile, componentName, storyDir }) => {
      const meta = storyFile.default;
      const title = meta?.title || componentName;

      if (options.storyKindRegex.test(title) || meta?.parameters?.storyshots?.disable) {
        return;
      }

      const composed = Object.entries(compose(storyFile)).map(([name, story]) => ({
        name,
        story,
      }));

      if (composed.length === 0) {
        throw new Error(
          `No stories found for this module: ${title}. Make sure there is at least one valid story for this module, without a disable parameter, or add parameters.storyshots.disable in the default export of this file.`
        );
      }

      const enabledStories = composed.filter(({ story }) => !story.parameters?.storyshots?.disable);
      if (enabledStories.length === 0) {
        return;
      }

      registeredAnyStory = true;

      describe(title, () => {
        enabledStories.forEach(({ name, story }) => {
          test(
            name,
            async () => {
              let requestsSent = 0;
              let requestsEnded = 0;
              const worker = getWorker();
              const unhandledRequests: Array<string> = [];

              function onStart() {
                requestsSent++;
              }
              function onEnd() {
                requestsEnded++;
              }
              function onUnhandledRequest(e: { request: Request }) {
                unhandledRequests.push(e.request.url);
              }

              worker.events.on('request:start', onStart);
              worker.events.on('request:end', onEnd);
              worker.events.on('request:unhandled', onUnhandledRequest);

              try {
                act(() => {
                  previewAnnotations.queryClient.clear();
                });
                await act(async () => {
                  let runSettled = false;
                  const runPromise = Promise.resolve()
                    .then(() => story.run())
                    .finally(() => {
                      runSettled = true;
                    });
                  // Advance fake timers cooperatively so loaders or play functions
                  // awaiting setTimeout do not stall before the post-run drain loop.
                  for (let i = 0; i < 100 && !runSettled; i++) {
                    await vi.advanceTimersByTimeAsync(100);
                    if (!runSettled) {
                      await new Promise(res => process.nextTick(res));
                    }
                  }
                  await runPromise;
                });
                if (story.parameters?.storyshots?.waitForDynamicImports) {
                  await act(async () => {
                    await vi.dynamicImportSettled();
                  });
                }

                // Drain staggered effects and waterfall queries before settling checks.
                const tickSkipCount = 10;
                for (let i = 0; i < tickSkipCount; i++) {
                  act(() => vi.advanceTimersByTime(100));
                  await act(() => new Promise(res => process.nextTick(res)));
                }

                await waitFor(() => {
                  if (requestsSent !== requestsEnded) {
                    throw new Error('waiting');
                  }
                });

                expect(
                  unhandledRequests,
                  'MSW: intercepted a request without a matching request handler. Please create a request handler for it'
                ).toEqual([]);

                await waitFor(() => {
                  if (previewAnnotations.queryClient.isFetching()) {
                    const pendingQueries = previewAnnotations.queryClient
                      .getQueryCache()
                      .findAll({ fetchStatus: 'fetching' });

                    throw new Error(
                      'The react-query is still fetching following queries:\n' +
                        pendingQueries
                          .map((it, i) => String(i + 1) + ': ' + JSON.stringify(it.queryKey))
                          .join('\n')
                    );
                  }
                });

                const waitForStoryState = story.parameters?.storyshots?.waitForState;
                if (waitForStoryState) {
                  await waitFor(waitForStoryState);
                }
              } finally {
                worker.events.removeListener('request:start', onStart);
                worker.events.removeListener('request:end', onEnd);
                worker.events.removeListener('request:unhandled', onUnhandledRequest);
              }

              const snapshotPath = path.join(
                storyDir,
                options.snapshotsDirName,
                `${componentName}.${name}${options.snapshotExtension}`
              );

              replaceUseId(document);
              document.body.removeAttribute('style');

              await expect(document.body).toMatchFileSnapshot(snapshotPath);
            },
            story.parameters?.storyshots?.timeout
          );
        });
      });
    });

    if (!registeredAnyStory) {
      test.skip('No enabled stories found', () => {});
    }
  });
}
