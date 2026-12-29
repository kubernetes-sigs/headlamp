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

import { expect, rs } from '@rstest/core';

type TestRunner = typeof rs & {
  /** Wait for dynamic import jobs queued by module evaluation. */
  dynamicImportSettled(): Promise<void>;
};

const testRunner = Object.assign(Object.create(rs) as TestRunner, {
  async dynamicImportSettled() {
    await new Promise<void>(resolve => process.nextTick(resolve));
    await Promise.resolve();
  },
  useFakeTimers(
    options?: Parameters<TestRunner['useFakeTimers']>[0]
  ): ReturnType<TestRunner['useFakeTimers']> {
    return rs.useFakeTimers(
      options ?? {
        toFake: ['Date', 'setTimeout', 'clearTimeout'],
      }
    );
  },
});

declare global {
  const testRunner: TestRunner;
  type TestMock<T extends (...args: any[]) => any = (...args: any[]) => any> =
    import('@rstest/core').Mock<T>;
  type TestMocked<T> = import('@rstest/core').Mocked<T>;
  type TestMockInstance<T extends (...args: any[]) => any = (...args: any[]) => any> =
    import('@rstest/core').MockInstance<T>;
}

Object.assign(globalThis, { testRunner });

export { expect };
