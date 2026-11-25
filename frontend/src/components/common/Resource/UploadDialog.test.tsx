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

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import * as yaml from 'js-yaml';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TestContext } from '../../../test';
import { UploadDialog } from './UploadDialog';

const renderComponent = (setCode = vi.fn(), setUploadFiles = vi.fn()) => {
  return render(
    <TestContext>
      <UploadDialog setCode={setCode} setUploadFiles={setUploadFiles} />
    </TestContext>
  );
};

describe('UploadDialog', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe('Upload File', () => {
    const pickFiles = (files: File[]) => {
      const input = document.querySelector('input[type="file"]') as HTMLInputElement;
      fireEvent.change(input, { target: { files } });
    };

    it('shows error and keeps the dialog open when all files are empty', async () => {
      const readAsText = vi.spyOn(FileReader.prototype, 'readAsText');
      const setCode = vi.fn();
      const setUploadFiles = vi.fn();
      renderComponent(setCode, setUploadFiles);

      pickFiles([new File([], 'empty.yaml')]);
      fireEvent.click(screen.getByRole('button', { name: /load/i }));

      await waitFor(() => {
        expect(screen.getByText(/All of the files are empty/i)).toBeInTheDocument();
      });

      // The files are only read on the way to setCode, so not reading them means the editor
      // can't be replaced later either.
      expect(readAsText).not.toHaveBeenCalled();
      expect(setCode).not.toHaveBeenCalled();
      expect(setUploadFiles).not.toHaveBeenCalled();
    });

    it('calls setCode with file content when a file is not empty', async () => {
      const yamlContent = 'apiVersion: v1\nkind: Pod';
      const setCode = vi.fn();
      const setUploadFiles = vi.fn();
      renderComponent(setCode, setUploadFiles);

      pickFiles([new File([yamlContent], 'pod.yaml')]);
      fireEvent.click(screen.getByRole('button', { name: /load/i }));

      await waitFor(() => {
        expect(setCode).toHaveBeenCalledWith({ format: 'yaml', code: yamlContent });
      });
      expect(setUploadFiles).toHaveBeenCalledWith(false);
    });

    it('inserts a newline before the YAML document separator when files lack a trailing newline', async () => {
      const first =
        'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: cm-one\ndata:\n  key: value1';
      const second =
        'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: cm-two\ndata:\n  key: value2';
      const setCode = vi.fn();
      const setUploadFiles = vi.fn();
      renderComponent(setCode, setUploadFiles);

      pickFiles([new File([first], 'cm-one.yaml'), new File([second], 'cm-two.yaml')]);
      fireEvent.click(screen.getByRole('button', { name: /load/i }));

      await waitFor(() => {
        expect(setCode).toHaveBeenCalledWith({
          format: 'yaml',
          code: `${first}\n---\n${second}`,
        });
      });

      const merged = setCode.mock.calls[0][0].code;
      const docs = yaml.loadAll(merged) as Array<{ metadata: { name: string } }>;
      expect(docs).toHaveLength(2);
      expect(docs.map(d => d.metadata.name)).toEqual(['cm-one', 'cm-two']);
      expect(setUploadFiles).toHaveBeenCalledWith(false);
    });

    it('does not add an extra newline when files already end with LF or CRLF', async () => {
      const first = 'apiVersion: v1\nkind: Pod\n';
      const second = 'apiVersion: v1\r\nkind: Service\r\n';
      const third = 'apiVersion: v1\nkind: ConfigMap';
      const setCode = vi.fn();
      renderComponent(setCode);

      pickFiles([
        new File([first], 'pod.yaml'),
        new File([second], 'svc.yaml'),
        new File([third], 'cm.yaml'),
      ]);
      fireEvent.click(screen.getByRole('button', { name: /load/i }));

      await waitFor(() => {
        expect(setCode).toHaveBeenCalledWith({
          format: 'yaml',
          code: `${first}---\n${second}---\n${third}`,
        });
      });
    });

    it('handles an empty file alongside a non-empty file without adding a blank line', async () => {
      const valid = 'apiVersion: v1\nkind: Pod';
      const setCode = vi.fn();
      renderComponent(setCode);

      pickFiles([new File([], 'empty.yaml'), new File([valid], 'pod.yaml')]);
      fireEvent.click(screen.getByRole('button', { name: /load/i }));

      await waitFor(() => {
        expect(setCode).toHaveBeenCalledWith({
          format: 'yaml',
          code: `---\n${valid}`,
        });
      });
    });
  });

  describe('Load from URL', () => {
    it('shows error and does not call setCode when fetch returns a non-2xx response', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: false,
          statusText: 'Not Found',
          text: vi.fn().mockResolvedValue('404: Not Found'),
        })
      );

      const setCode = vi.fn();
      renderComponent(setCode);

      fireEvent.click(screen.getByRole('tab', { name: /load from url/i }));

      fireEvent.change(screen.getByLabelText(/enter url/i), {
        target: { value: 'https://example.com/nonexistent.yaml' },
      });

      fireEvent.click(screen.getByRole('button', { name: /load/i }));

      await waitFor(() => {
        expect(screen.getByText(/Failed to fetch file/i)).toBeInTheDocument();
      });

      expect(setCode).not.toHaveBeenCalled();
    });

    it('calls setCode with file content when fetch succeeds', async () => {
      const yamlContent = 'apiVersion: v1\nkind: Pod';
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          text: vi.fn().mockResolvedValue(yamlContent),
        })
      );

      const setCode = vi.fn();
      renderComponent(setCode);

      fireEvent.click(screen.getByRole('tab', { name: /load from url/i }));

      fireEvent.change(screen.getByLabelText(/enter url/i), {
        target: { value: 'https://example.com/valid.yaml' },
      });

      fireEvent.click(screen.getByRole('button', { name: /load/i }));

      await waitFor(() => {
        expect(setCode).toHaveBeenCalledWith({ format: 'yaml', code: yamlContent });
      });
    });

    const loadUrl = (url: string) => {
      fireEvent.change(screen.getByLabelText(/enter url/i), { target: { value: url } });
      fireEvent.click(screen.getByRole('button', { name: /load/i }));
    };

    it('does not replace the editor code when the dialog closes before the URL loads', async () => {
      // This response still arrives after the dialog closed, as if the request was not stopped.
      let respond: (response: object) => void = () => {};
      vi.stubGlobal(
        'fetch',
        vi.fn(
          () =>
            new Promise(resolve => {
              respond = resolve;
            })
        )
      );
      const setCode = vi.fn();
      const setUploadFiles = vi.fn();
      const { unmount } = renderComponent(setCode, setUploadFiles);

      fireEvent.click(screen.getByRole('tab', { name: /load from url/i }));
      loadUrl('https://example.com/slow.yaml');
      // EditorDialog unmounts this dialog when Back, Esc or a backdrop click closes it.
      unmount();
      await act(async () => {
        respond({ ok: true, text: () => Promise.resolve('apiVersion: v1\nkind: Pod') });
      });

      expect(setCode).not.toHaveBeenCalled();
      expect(setUploadFiles).not.toHaveBeenCalled();
    });

    it('ignores an earlier URL load that finishes after a newer one', async () => {
      // Each request waits until the test answers it and, like fetch, fails once it is aborted.
      const answers: Record<string, (text: string) => void> = {};
      vi.stubGlobal(
        'fetch',
        vi.fn(
          (url: string, init?: RequestInit) =>
            new Promise((resolve, reject) => {
              answers[url] = text => resolve({ ok: true, text: () => Promise.resolve(text) });
              init?.signal?.addEventListener('abort', () =>
                reject(new DOMException('Aborted', 'AbortError'))
              );
            })
        )
      );
      const setCode = vi.fn();
      renderComponent(setCode);

      fireEvent.click(screen.getByRole('tab', { name: /load from url/i }));
      loadUrl('https://example.com/wrong.yaml');
      loadUrl('https://example.com/right.yaml');
      await act(async () => answers['https://example.com/right.yaml']('kind: Right'));
      await act(async () => answers['https://example.com/wrong.yaml']('kind: Wrong'));

      expect(setCode).toHaveBeenCalledTimes(1);
      expect(setCode).toHaveBeenCalledWith({ format: 'yaml', code: 'kind: Right' });
      // Stopping the first request is not an error the user needs to see.
      expect(screen.queryByText('Aborted')).not.toBeInTheDocument();
    });
  });
});
