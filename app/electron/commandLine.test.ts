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

import { describe, expect, it, vi } from 'vitest';
import { kubeconfigFromCommandLine, parseCommandLine } from './commandLine';

describe('parseCommandLine', () => {
  it('reads a kubeconfig path given as a positional argument', () => {
    expect(parseCommandLine(['/tmp/my-kubeconfig'], vi.fn()).kubeconfig).toBe('/tmp/my-kubeconfig');
  });

  it('reads a kubeconfig path given with --kubeconfig', () => {
    expect(parseCommandLine(['--kubeconfig', '/tmp/my-kubeconfig'], vi.fn()).kubeconfig).toBe(
      '/tmp/my-kubeconfig'
    );
  });

  it('reads the positional kubeconfig next to options', () => {
    const args = parseCommandLine(['--headless', '--port', '5000', '/tmp/my-kubeconfig'], vi.fn());

    expect(args.kubeconfig).toBe('/tmp/my-kubeconfig');
    expect(args.headless).toBe(true);
    expect(args.port).toBe(5000);
  });

  it('leaves kubeconfig unset when no path is given', () => {
    expect(parseCommandLine([], vi.fn()).kubeconfig).toBeUndefined();
  });

  it('runs the list-plugins command', () => {
    const onListPlugins = vi.fn();

    const args = parseCommandLine(['list-plugins'], onListPlugins);

    expect(onListPlugins).toHaveBeenCalledTimes(1);
    expect(args.kubeconfig).toBeUndefined();
  });
});

describe('kubeconfigFromCommandLine', () => {
  it('returns a kubeconfig path', () => {
    expect(kubeconfigFromCommandLine('/tmp/my-kubeconfig', 'headlamp')).toBe('/tmp/my-kubeconfig');
  });

  it('ignores a protocol URL that launched the app', () => {
    expect(
      kubeconfigFromCommandLine('headlamp://oauth/callback?code=abc', 'headlamp')
    ).toBeUndefined();
  });

  it('ignores a missing or empty value', () => {
    expect(kubeconfigFromCommandLine(undefined, 'headlamp')).toBeUndefined();
    expect(kubeconfigFromCommandLine('', 'headlamp')).toBeUndefined();
  });
});
