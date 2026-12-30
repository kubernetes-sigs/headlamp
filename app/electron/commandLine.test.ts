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
import { commandLineArguments, kubeconfigFromCommandLine, parseCommandLine } from './commandLine';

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

  it('reads the options added on main and keeps the last of a repeated option', () => {
    const args = parseCommandLine(
      ['--log-level', 'debug', '--force-theme', 'dark', '--port', '5000', '--port', '6000'],
      vi.fn()
    );

    expect(args['log-level']).toBe('debug');
    expect(args['force-theme']).toBe('dark');
    expect(args.port).toBe(6000);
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
  function kubeconfigFor(argv: string[], defaultApp: boolean) {
    const args = parseCommandLine(commandLineArguments(argv, defaultApp), vi.fn());
    return kubeconfigFromCommandLine(args.kubeconfig, 'headlamp');
  }

  it('reads the path given to the packaged app', () => {
    expect(kubeconfigFor(['/Applications/Headlamp', '/tmp/my-kubeconfig'], false)).toBe(
      '/tmp/my-kubeconfig'
    );
    expect(
      kubeconfigFor(['/Applications/Headlamp', '--kubeconfig', '/tmp/my-kubeconfig'], false)
    ).toBe('/tmp/my-kubeconfig');
  });

  it('skips the app path electron is started with', () => {
    expect(kubeconfigFor(['electron', '.'], true)).toBeUndefined();
    expect(kubeconfigFor(['electron', '.', '/tmp/my-kubeconfig'], true)).toBe('/tmp/my-kubeconfig');
  });

  it('skips the app path when electron flags come before it', () => {
    const launch = ['electron', '--inspect=0', '--remote-debugging-port=0'];

    expect(kubeconfigFor([...launch, '.'], true)).toBeUndefined();
    expect(kubeconfigFor([...launch, 'build/main.js', '/tmp/my-kubeconfig'], true)).toBe(
      '/tmp/my-kubeconfig'
    );
  });

  it('passes an explicit directory on to the backend to validate', () => {
    expect(kubeconfigFor(['/Applications/Headlamp', '--kubeconfig', '/tmp'], false)).toBe('/tmp');
  });

  it('ignores a protocol URL that launched the app', () => {
    expect(
      kubeconfigFor(['/Applications/Headlamp', 'headlamp://oauth/callback?code=abc'], false)
    ).toBeUndefined();
  });

  it('keeps a kubeconfig path that does not exist yet, so the backend reports it', () => {
    expect(kubeconfigFor(['/Applications/Headlamp', '/tmp/missing-kubeconfig'], false)).toBe(
      '/tmp/missing-kubeconfig'
    );
  });

  it('returns nothing when no path is given', () => {
    expect(kubeconfigFor(['/Applications/Headlamp'], false)).toBeUndefined();
    expect(kubeconfigFor(['/Applications/Headlamp', '--headless'], false)).toBeUndefined();
  });
});
