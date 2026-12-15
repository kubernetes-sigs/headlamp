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

import { Meta, StoryFn } from '@storybook/react';
import { expect, fn, userEvent, within } from 'storybook/test';
import { TestContext } from '../../../test';
import CopyButton from './CopyButton';

export default {
  title: 'Resource/CopyButton',
  component: CopyButton,
  argTypes: {},
  decorators: [
    Story => (
      <TestContext>
        <Story />
      </TestContext>
    ),
  ],
} as Meta;

const Template: StoryFn<typeof CopyButton> = args => <CopyButton {...args} />;

export const Default = Template.bind({});
Default.args = {
  text: 'test',
};

export const NoTextButton = Template.bind({});
NoTextButton.args = {};

async function checkCopyFeedback(canvasElement: HTMLElement, denied: boolean) {
  const canvas = within(canvasElement);
  const status = await canvas.findByRole('status');
  // A final empty status alone would miss a brief success announcement.
  const onStatusChange = fn();
  const observer = denied ? new MutationObserver(onStatusChange) : undefined;
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  const pending = denied ? Promise.withResolvers<void>() : undefined;
  const writeText = fn(() => pending?.promise ?? Promise.resolve());
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });

  try {
    observer?.observe(status, { childList: true, characterData: true, subtree: true });
    await userEvent.click(await canvas.findByRole('button', { name: 'Copy to clipboard' }));
    await expect(writeText).toHaveBeenCalledWith('test');
    if (pending) {
      await expect(status).toBeEmptyDOMElement();
      const error = new DOMException('Clipboard permission denied', 'NotAllowedError');
      pending.reject(error);
      await expect(pending.promise).rejects.toBe(error);
      await expect(status).toBeEmptyDOMElement();
      await expect(canvas.getByRole('button', { name: 'Copy to clipboard' })).toBeEnabled();
      await expect(onStatusChange).not.toHaveBeenCalled();
    } else {
      await expect(status).toHaveTextContent('Copied!');
    }
  } finally {
    observer?.disconnect();
    if (clipboard) {
      Object.defineProperty(navigator, 'clipboard', clipboard);
    } else {
      Reflect.deleteProperty(navigator, 'clipboard');
    }
  }
}

export const CopySucceeded = Template.bind({});
CopySucceeded.parameters = { storyshots: { disable: true } };
CopySucceeded.args = { text: 'test' };
CopySucceeded.play = ({ canvasElement }) => checkCopyFeedback(canvasElement, false);

export const ClipboardPermissionDenied = Template.bind({});
ClipboardPermissionDenied.parameters = { storyshots: { disable: true } };
ClipboardPermissionDenied.args = { text: 'test' };
ClipboardPermissionDenied.play = ({ canvasElement }) => checkCopyFeedback(canvasElement, true);
