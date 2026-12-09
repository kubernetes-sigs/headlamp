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

import type { Meta, StoryFn } from '@storybook/react';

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

export interface InitTestsOptions {
  storyFiles?: Record<string, StoryFile>;
  storyKindRegex?: RegExp;
  snapshotsDirName?: string;
  snapshotExtension?: string;
}

export function initTests(initOptions?: InitTestsOptions): void;
