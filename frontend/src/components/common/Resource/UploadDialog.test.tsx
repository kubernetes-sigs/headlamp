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

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import * as yaml from 'js-yaml';
import { TestContext } from '../../../test';
import { UploadDialog } from './UploadDialog';

const renderComponent = (setCode = testRunner.fn(), setUploadFiles = testRunner.fn()) => {
  return render(
    <TestContext>
      <UploadDialog setCode={setCode} setUploadFiles={setUploadFiles} />
    </TestContext>
  );
};

describe('UploadDialog', () => {
  afterEach(() => {
    testRunner.restoreAllMocks();
    testRunner.unstubAllGlobals();
  });

  describe('Upload File', () => {
    const pickFiles = (files: File[]) => {
      const input = document.querySelector('input[type="file"]') as HTMLInputElement;
      fireEvent.change(input, { target: { files } });
    };

    it('shows error and keeps the dialog open when all files are empty', async () => {
      const readAsText = testRunner.spyOn(FileReader.prototype, 'readAsText');
      const setCode = testRunner.fn();
      const setUploadFiles = testRunner.fn();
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
      const setCode = testRunner.fn();
      const setUploadFiles = testRunner.fn();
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
      const setCode = testRunner.fn();
      const setUploadFiles = testRunner.fn();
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
      const setCode = testRunner.fn();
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
      const setCode = testRunner.fn();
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
      testRunner.stubGlobal(
        'fetch',
        testRunner.fn().mockResolvedValue({
          ok: false,
          statusText: 'Not Found',
          text: testRunner.fn().mockResolvedValue('404: Not Found'),
        })
      );

      const setCode = testRunner.fn();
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
      testRunner.stubGlobal(
        'fetch',
        testRunner.fn().mockResolvedValue({
          ok: true,
          text: testRunner.fn().mockResolvedValue(yamlContent),
        })
      );

      const setCode = testRunner.fn();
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
  });
});
