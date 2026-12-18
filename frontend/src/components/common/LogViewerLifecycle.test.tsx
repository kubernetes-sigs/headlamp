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

import { render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TestContext } from '../../test';
import { LogViewer } from './LogViewer';

const mockOpen = vi.fn();
const mockDispose = vi.fn();

vi.mock('@xterm/xterm', () => ({
  Terminal: vi.fn().mockImplementation(function () {
    return {
      open: mockOpen,
      clear: vi.fn(),
      write: vi.fn(),
      focus: vi.fn(),
      onData: vi.fn(),
      onResize: vi.fn(),
      attachCustomKeyEventHandler: vi.fn(),
      dispose: mockDispose,
      loadAddon: vi.fn(),
      options: {},
    };
  }),
}));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: vi.fn().mockImplementation(function () {
    return {
      fit: vi.fn(),
      activate: vi.fn(),
    };
  }),
}));

vi.mock('@xterm/addon-search', () => ({
  SearchAddon: vi.fn().mockImplementation(function () {
    return {
      activate: vi.fn(),
      findNext: vi.fn(),
      findPrevious: vi.fn(),
      dispose: vi.fn(),
    };
  }),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

describe('LogViewer xterm lifecycle', () => {
  beforeEach(() => {
    mockOpen.mockClear();
    mockDispose.mockClear();
  });

  it('does not dispose and recreate the xterm instance when logs update', () => {
    const { rerender, unmount } = render(
      <TestContext>
        <LogViewer open logs={['first line\n']} title="test-pod" onClose={() => {}} noDialog />
      </TestContext>
    );

    expect(mockOpen).toHaveBeenCalledTimes(1);
    expect(mockDispose).not.toHaveBeenCalled();

    rerender(
      <TestContext>
        <LogViewer open logs={['second line\n']} title="test-pod" onClose={() => {}} noDialog />
      </TestContext>
    );

    expect(mockOpen).toHaveBeenCalledTimes(1);
    expect(mockDispose).not.toHaveBeenCalled();

    unmount();
    expect(mockDispose).toHaveBeenCalledTimes(1);
  });
});
