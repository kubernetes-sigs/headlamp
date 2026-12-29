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

import { render, screen, waitForElementToBeRemoved, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import ReleaseNotesModal from './ReleaseNotesModal';

rstest.mock('@iconify/react', () => ({ Icon: () => null }));

describe('ReleaseNotesModal', () => {
  it('renders GitHub release-note tables and HTML images', () => {
    const releaseNotes = `## Changes

| Feature | Status |
| ------- | ------ |
| Tables | Ready |

<img alt="Release preview" src="https://example.com/release.png" />`;

    render(<ReleaseNotesModal releaseNotes={releaseNotes} appVersion="1.2.3" />);

    const table = screen.getByRole('table');
    expect(within(table).getByRole('columnheader', { name: 'Feature' })).toBeInTheDocument();
    expect(within(table).getByRole('cell', { name: 'Tables' })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Release preview' })).toHaveAttribute(
      'src',
      'https://example.com/release.png'
    );
  });

  it('links bare GitHub issue and pull request references', () => {
    render(
      <ReleaseNotesModal
        releaseNotes="Fixes #1234, and related work is in #5678."
        appVersion="1.2.3"
      />
    );

    const firstReference = screen.getByRole('link', { name: '#1234' });
    expect(firstReference).toHaveAttribute(
      'href',
      'https://github.com/kubernetes-sigs/headlamp/issues/1234'
    );
    expect(firstReference).toHaveAttribute('target', '_blank');
    expect(firstReference).toHaveAttribute('rel', 'noopener noreferrer');
    expect(screen.getByRole('link', { name: '#5678' })).toHaveAttribute(
      'href',
      'https://github.com/kubernetes-sigs/headlamp/issues/5678'
    );
  });

  it('does not relink existing Markdown links or code', () => {
    render(
      <ReleaseNotesModal
        releaseNotes={
          '[Issue #1234](https://example.com/issue)\n\n' +
          '[Reference #2345][issue]\n\n[issue]: https://example.com/reference\n\n' +
          '`#5678`\n\n```\n#9012\n```'
        }
        appVersion="1.2.3"
      />
    );

    expect(screen.getByRole('link', { name: 'Issue #1234' })).toHaveAttribute(
      'href',
      'https://example.com/issue'
    );
    expect(screen.getByRole('link', { name: 'Reference #2345' })).toHaveAttribute(
      'href',
      'https://example.com/reference'
    );
    expect(screen.getByText('#5678')).not.toHaveAttribute('href');
    expect(screen.getByText('#9012')).not.toHaveAttribute('href');
    expect(screen.queryByRole('link', { name: '#5678' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: '#9012' })).not.toBeInTheDocument();
  });

  it('does not link references inside inline HTML links or code', () => {
    render(
      <ReleaseNotesModal
        releaseNotes={
          '<a href="https://example.com/issue">#1234</a>\n\n' +
          '<code>#5678</code>\n\n<pre>#9012</pre>'
        }
        appVersion="1.2.3"
      />
    );

    expect(screen.getByRole('link', { name: '#1234' })).toHaveAttribute(
      'href',
      'https://example.com/issue'
    );
    expect(screen.getByText('#5678').closest('code')).toBeInTheDocument();
    expect(screen.getByText('#9012').closest('pre')).toBeInTheDocument();
    expect(screen.getAllByRole('link')).toHaveLength(1);
  });

  it('does not link hashes embedded in identifiers or non-reference text', () => {
    render(
      <ReleaseNotesModal
        releaseNotes="item#1234, abc##5678, and color #ff00aa"
        appVersion="1.2.3"
      />
    );

    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  // Regression coverage for the accessibility audit findings on #6966-adjacent
  // work: the dialog previously relied entirely on MUI's implicit
  // DialogContext id propagation for its accessible name, never moved focus
  // anywhere on open, had no onClose (Escape/backdrop did nothing), and its
  // scrollable content had no way to receive keyboard focus.

  it('has an accessible name derived from the title', () => {
    render(<ReleaseNotesModal releaseNotes="## hello" appVersion="1.9.9" />);
    // Matches by accessible name, not raw text, so this only passes if the
    // dialog's aria-labelledby actually resolves to the title.
    expect(screen.getByRole('dialog', { name: /Release Notes/ })).toBeInTheDocument();
  });

  it('moves focus to the title when it opens', () => {
    render(<ReleaseNotesModal releaseNotes="## hello" appVersion="1.9.9" />);
    expect(document.activeElement).toHaveAttribute('tabindex', '-1');
    expect(document.activeElement?.textContent).toMatch(/Release Notes/);
  });

  it('closes on Escape', async () => {
    const user = userEvent.setup();
    render(<ReleaseNotesModal releaseNotes="## hello" appVersion="1.9.9" />);
    const dialog = screen.getByRole('dialog');

    await user.keyboard('{Escape}');
    // MUI's Dialog plays a closing transition before actually unmounting;
    // jsdom never fires the real transitionend that would resolve it
    // synchronously, so wait for the fallback timeout instead of asserting
    // absence immediately.
    await waitForElementToBeRemoved(dialog);

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('makes the scrollable content keyboard-reachable', async () => {
    // Plain prose with no links: nothing inside the content is otherwise
    // tabbable, so without its own tabIndex, MUI's FocusTrap would only ever
    // be able to focus the outer dialog container — which cannot be scrolled
    // by PageDown/arrow keys, since scrolling keys act on the focused
    // element itself, not on an unrelated descendant. jsdom has no real
    // layout/scroll engine, so the actual PageDown-scrolls-it behavior is
    // verified in the e2e suite instead; this asserts the DOM precondition
    // that makes that possible.
    render(
      <ReleaseNotesModal releaseNotes="Plain prose with no links at all." appVersion="1.9.9" />
    );
    const content = screen.getByLabelText('Release notes content');
    expect(content).toHaveAttribute('tabindex', '0');

    const user = userEvent.setup();
    // Tab past the title (focused on open) and the close button.
    await user.tab();
    await user.tab();
    expect(document.activeElement).toBe(content);
  });

  it('renders GFM tables whose header cells use raw <img> spacer tags (issue #7559)', () => {
    const releaseNotes = `## Performance

| <img src="https://raw.githubusercontent.com/kubernetes-sigs/headlamp/main/docs/images/icon.png" width="800" height="0" alt=""> | <img src="https://raw.githubusercontent.com/kubernetes-sigs/headlamp/main/docs/images/icon.png" width="200" height="0" alt=""> |
|:--|--:|
| Plugin i18n now fetches only the active locale's translation file. | Thanks to:<br>@YousufFFFF<br>#7363 |`;

    render(<ReleaseNotesModal releaseNotes={releaseNotes} appVersion="0.45.0" />);

    const table = screen.getByRole('table');
    expect(
      within(table).getByRole('cell', {
        name: "Plugin i18n now fetches only the active locale's translation file.",
      })
    ).toBeInTheDocument();
    expect(screen.queryByText(/<br>/)).not.toBeInTheDocument();

    const images = document.body.querySelectorAll('img');
    expect(images[0]).toHaveAttribute('width', '800');
    expect(images[0]).toHaveAttribute('height', '0');
    expect(images[1]).toHaveAttribute('width', '200');
    expect(images[1]).toHaveAttribute('height', '0');
  });

  it('keeps sized raw images responsive while collapsing zero-height spacers', () => {
    const releaseNotes =
      '<img src="https://example.com/shot.png" width="800" height="352" alt="shot" />\n\n' +
      '| <img src="https://example.com/spacer.png" width="800" height="0" alt=""> Change |\n|:--|\n| Row |';

    render(<ReleaseNotesModal releaseNotes={releaseNotes} appVersion="0.45.0" />);

    expect(getComputedStyle(screen.getByRole('img', { name: 'shot' })).height).toBe('auto');
    const spacer = document.body.querySelector('img[src="https://example.com/spacer.png"]')!;
    expect(getComputedStyle(spacer).height).toMatch(/^0(px)?$/);
  });

  it('drops non-http(s) src on raw <img> tags', () => {
    const releaseNotes =
      '<img src="javascript:alert(1)" alt="x" /><img src="https://example.com/ok.png" alt="ok" />';

    render(<ReleaseNotesModal releaseNotes={releaseNotes} appVersion="0.45.0" />);

    expect(document.body.querySelector('img[src^="javascript:"]')).not.toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'ok' })).toHaveAttribute(
      'src',
      'https://example.com/ok.png'
    );
  });

  it('renders notes with invalid Unicode instead of crashing', () => {
    render(
      <ReleaseNotesModal releaseNotes={'<p>Before \udc00\udc00 after</p>'} appVersion="0.45.0" />
    );

    expect(screen.getByText(/^Before .* after$/)).toBeInTheDocument();
  });
});
