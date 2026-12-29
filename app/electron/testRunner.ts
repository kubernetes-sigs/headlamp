/*
 * Copyright 2026 The Kubernetes Authors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 */

import { rs } from '@rstest/core';

declare global {
  const testRunner: typeof rs;
  type TestMock<T extends (...args: any[]) => any = (...args: any[]) => any> =
    import('@rstest/core').Mock<T>;
  type TestMocked<T> = import('@rstest/core').Mocked<T>;
  type TestMockInstance<T extends (...args: any[]) => any = (...args: any[]) => any> =
    import('@rstest/core').MockInstance<T>;
}

Object.assign(globalThis, { testRunner: rs });
