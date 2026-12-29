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

// @ts-ignore Rstest is bundled by Rstest; pluginctl's production output remains CommonJS.
import { rs } from '@rstest/core';
// @ts-ignore Rstest's types are consumed only by the test environment.
import type { Mock, Mocked } from '@rstest/core';

declare global {
  const testRunner: typeof rs;
  type TestMock<T extends (...args: any[]) => any = (...args: any[]) => any> = Mock<T>;
  type TestMocked<T> = Mocked<T>;
}

Object.assign(globalThis, { testRunner: rs });
