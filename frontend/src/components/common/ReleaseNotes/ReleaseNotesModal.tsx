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

import { Icon } from '@iconify/react';
import Box from '@mui/material/Box';
import Dialog from '@mui/material/Dialog';
import DialogContent from '@mui/material/DialogContent';
import IconButton from '@mui/material/IconButton';
import Link from '@mui/material/Link';
import type { Root } from 'hast';
import React from 'react';
import { useTranslation } from 'react-i18next';
import ReactMarkdown from 'react-markdown';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';
import remarkGfm from 'remark-gfm';
import { DialogTitle } from '../Dialog';

interface HastNode {
  type: string;
  value?: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

function splitGitHubReferences(value: string, repository: string): HastNode[] {
  const nodes: HastNode[] = [];
  // Require a text boundary so identifiers such as item#1234 are left unchanged.
  const referencePattern = /(^|[^\w#])#(\d+)\b/g;
  let previousIndex = 0;

  for (const match of value.matchAll(referencePattern)) {
    const referenceIndex = match.index + match[1].length;
    if (referenceIndex > previousIndex) {
      nodes.push({ type: 'text', value: value.slice(previousIndex, referenceIndex) });
    }

    const reference = `#${match[2]}`;
    nodes.push({
      type: 'element',
      tagName: 'a',
      properties: {
        href: `https://github.com/${repository}/issues/${match[2]}`,
      },
      children: [{ type: 'text', value: reference }],
    });
    previousIndex = referenceIndex + reference.length;
  }

  if (previousIndex < value.length) {
    nodes.push({ type: 'text', value: value.slice(previousIndex) });
  }

  return nodes;
}

// Run after rehype-raw so Markdown and inline HTML links share the same tree shape.
function rehypeLinkGitHubReferences(repository: string) {
  return (tree: HastNode) => {
    const visit = (parent: HastNode) => {
      if (!parent.children || ['a', 'code', 'pre'].includes(parent.tagName ?? '')) {
        return;
      }

      parent.children = parent.children.flatMap(child => {
        if (child.type === 'text' && child.value) {
          return splitGitHubReferences(child.value, repository);
        }

        visit(child);
        return [child];
      });
    };

    visit(tree);
  };
}

export interface ReleaseNotesModalProps {
  releaseNotes: string;
  /** GitHub `owner/name` repository that references such as `#123` link to. */
  releaseRepository?: string;
  appVersion: string | null;
  /**
   * Called when the dialog is dismissed (Escape, backdrop, or the close
   * button). `showReleaseNotes` below only controls this component's own
   * Dialog `open` prop; without this callback, closing the dialog had no
   * way to tell the parent, so `ReleaseNotes.tsx`'s `releaseNotes` state
   * stayed truthy forever and its update-available Snackbar (suppressed
   * while this dialog is open) never came back for the rest of the
   * session.
   */
  onClose?: () => void;
}

// img width/height already pass via defaultSchema's wildcard list; spelled out to document it.
const releaseNotesSanitizeSchema = {
  ...defaultSchema,
  attributes: {
    ...defaultSchema.attributes,
    img: [...(defaultSchema.attributes?.img ?? []), 'alt', 'height', 'width', 'title'],
  },
};

// rehype-raw round-trips the whole document through an HTML parser, which turns markdown's
// blank lines between top-level blocks into whitespace-only text nodes. Drop them so they
// don't render as stray text between elements.
function rehypeStripBlankRootText() {
  return (tree: Root) => {
    tree.children = tree.children.filter(
      node => !(node.type === 'text' && node.value.trim() === '')
    );
  };
}

export default function ReleaseNotesModal(props: ReleaseNotesModalProps) {
  const {
    releaseNotes,
    releaseRepository = 'kubernetes-sigs/headlamp',
    appVersion,
    onClose,
  } = props;
  const [showReleaseNotes, setShowReleaseNotes] = React.useState(Boolean(releaseNotes));
  const { t } = useTranslation();

  const handleClose = () => {
    setShowReleaseNotes(false);
    onClose?.();
  };

  return (
    <Dialog open={showReleaseNotes} maxWidth="xl" onClose={handleClose}>
      <DialogTitle
        focusTitle
        buttons={[
          <IconButton aria-label={t('Close')} onClick={handleClose}>
            <Icon icon="mdi:close" width="30" height="30" />
          </IconButton>,
        ]}
      >
        {t('translation|Release Notes ({{ appVersion }})', {
          appVersion: appVersion,
        })}
      </DialogTitle>
      {/* Scrollable content has no guaranteed focusable child (release notes
          often have no links), so without a tabIndex of its own, MUI's
          FocusTrap falls back to focusing the outer dialog container. That
          container is an ancestor of this element, but keyboard scrolling
          (PageDown, arrows) only acts on the focused element and its
          scrollable ancestors — never on an unrelated scrollable descendant
          — so nothing happened for a keyboard-only user. Making this element
          itself tabbable lets Tab reach it directly, and once it has focus,
          the browser scrolls it natively. */}
      <DialogContent
        dividers
        tabIndex={0}
        role="region"
        aria-label={t('translation|Release notes content')}
      >
        <Box
          sx={{
            '& img': { display: 'block', maxWidth: '100%', height: 'auto' },
            // GitHub release notes use zero-height images as table column-width spacers.
            '& img[height="0"]': { height: 0 },
            '& table': {
              borderCollapse: 'collapse',
              width: '100%',
              marginBottom: 2,
            },
            '& th, & td': {
              border: '1px solid',
              borderColor: 'divider',
              padding: '6px 12px',
              textAlign: 'left',
            },
            '& th': { backgroundColor: 'action.hover', fontWeight: 'bold' },
            '& tr:nth-of-type(even)': { backgroundColor: 'action.hover' },
            '& code': {
              fontFamily: 'monospace',
              backgroundColor: 'action.hover',
              padding: '2px 4px',
              borderRadius: 1,
              fontSize: '0.875em',
            },
            '& pre': {
              backgroundColor: 'action.hover',
              padding: 2,
              borderRadius: 1,
              overflow: 'auto',
              '& code': { backgroundColor: 'transparent', padding: 0 },
            },
            '& blockquote': {
              borderLeft: '4px solid',
              borderColor: 'divider',
              margin: 0,
              paddingLeft: 2,
              color: 'text.secondary',
            },
            '& h1, & h2, & h3, & h4, & h5, & h6': { marginTop: 2, marginBottom: 1 },
          }}
        >
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            rehypePlugins={[
              rehypeRaw,
              [rehypeLinkGitHubReferences, releaseRepository],
              rehypeStripBlankRootText,
              [rehypeSanitize, releaseNotesSanitizeSchema],
            ]}
            components={{
              a: ({ children, href }) => (
                <Link href={href} target="_blank" rel="noopener noreferrer">
                  {children}
                </Link>
              ),
            }}
          >
            {releaseNotes}
          </ReactMarkdown>
        </Box>
      </DialogContent>
    </Dialog>
  );
}
