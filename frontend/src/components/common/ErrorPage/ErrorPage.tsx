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
import Accordion from '@mui/material/Accordion';
import AccordionDetails from '@mui/material/AccordionDetails';
import AccordionSummary from '@mui/material/AccordionSummary';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Grid from '@mui/material/Grid';
import Link from '@mui/material/Link';
import Typography from '@mui/material/Typography';
import { styled } from '@mui/system';
import { useSnackbar } from 'notistack';
import React from 'react';
import { Trans, useTranslation } from 'react-i18next';
import headlampBrokenImage from '../../../assets/headlamp-broken.svg';
import {
  getErrorPageGraphic,
  getErrorPageTitle,
  getErrorReportButtonLabel,
  getErrorReportGitHubUrl,
  getVersion,
} from '../../../helpers/getProductInfo';

const WidthImg = styled('img')({
  width: '100%',
});

export interface ErrorComponentProps {
  /** The main title to display. Defaults to the product-configured title, then Headlamp's
   * "Uh-oh! Something went wrong." fallback. */
  title?: React.ReactNode;
  /** The message to display. By default it is: "Head back <a href="..."> home</a>." */
  message?: React.ReactNode;
  /** The graphic or element to display as a main graphic. If used as a string, it will be
   * used as the source for displaying an image. Defaults to the product-configured graphic,
   * then Headlamp's "headlamp-broken.svg" fallback. */
  graphic?: React.ReactNode;
  /** Whether to use Typography or not. By default it is true. */
  withTypography?: boolean;
  /** The error object to display. */
  error?: Error;
}

const MAX_STACK_LENGTH = 1000;
const MAX_TITLE_LENGTH = 100;
const DEFAULT_GITHUB_ISSUE_URL =
  'https://github.com/kubernetes-sigs/headlamp/issues/new?labels=kind/bug';

function handleOpenIssue(
  error: Error,
  t: (key: string) => string,
  enqueueSnackbar: (
    message: string,
    options?: { variant?: 'success' | 'error' | 'warning' | 'info' }
  ) => void
) {
  const version = getVersion();
  const showOpenWarning = () =>
    enqueueSnackbar(
      t(
        'translation|Unable to open GitHub. Please check your popup blocker settings or copy the error details manually.'
      ),
      { variant: 'warning' }
    );

  // Truncate stack trace to prevent URL length limits
  const truncatedStack =
    error.stack && error.stack.length > MAX_STACK_LENGTH
      ? error.stack.substring(0, MAX_STACK_LENGTH) + '\n... (truncated)'
      : error.stack || 'No stack trace available';

  // Sanitize error message in issue title
  const sanitizedMessage = (error.message || 'Application Error')
    .replace(/[\r\n]+/g, ' ') // Replace newlines with spaces
    .substring(0, MAX_TITLE_LENGTH); // Limit title length

  const issueTitle = `Crash Report: ${sanitizedMessage}`;
  const issueBody =
    `## Crash Summary\n${error.message || 'An error occurred in the application'}\n\n` +
    `## Error Stack\n\`\`\`\n${truncatedStack}\n\`\`\`\n\n` +
    `## Headlamp Version\n${version.VERSION || 'Unknown'}\n\n` +
    `## Git Commit\n${version.GIT_VERSION || 'Unknown'}\n\n` +
    `## System Information\n` +
    `- User Agent: ${navigator.userAgent}\n` +
    `- Platform: ${navigator.platform}\n` +
    `- Language: ${navigator.language}\n\n` +
    `## Additional Context\n<!-- Please add any additional context about the crash here -->`;
  let githubUrl: URL;
  try {
    githubUrl = new URL(getErrorReportGitHubUrl()?.trim() || DEFAULT_GITHUB_ISSUE_URL);
  } catch {
    showOpenWarning();
    return;
  }
  if (githubUrl.protocol !== 'https:' && githubUrl.protocol !== 'http:') {
    showOpenWarning();
    return;
  }
  githubUrl.searchParams.set('title', issueTitle);
  githubUrl.searchParams.set('body', issueBody);

  try {
    window.open(githubUrl.toString(), '_blank', 'noopener,noreferrer');
  } catch {
    showOpenWarning();
  }
}

export default function ErrorComponent(props: ErrorComponentProps) {
  const { t } = useTranslation();
  const { enqueueSnackbar } = useSnackbar();
  const errorReportButtonLabel =
    getErrorReportButtonLabel()?.trim() || t('translation|Open Issue on GitHub');
  const {
    title = getErrorPageTitle('error') || t('Uh-oh! Something went wrong.'),
    message = '',
    withTypography = true,
    graphic = getErrorPageGraphic('error') || headlampBrokenImage,
    error,
  } = props;
  const homeLinkProps = {
    href: window.desktopApi ? '#' : '/',
    underline: 'always' as const,
  };
  const useHeadingMessage = typeof message === 'string' || typeof message === 'number';
  const hasMessage =
    message !== null && message !== undefined && message !== '' && typeof message !== 'boolean';

  return (
    <Grid
      container
      spacing={0}
      direction="column"
      alignItems="center"
      justifyContent="center"
      sx={{ textAlign: 'center' }}
    >
      <Grid item xs={12}>
        {typeof graphic === 'string' ? <WidthImg src={graphic} alt="" /> : graphic}
        {withTypography ? (
          <Typography variant="h1" sx={{ fontSize: '2.125rem', lineHeight: 1.2, fontWeight: 400 }}>
            {title}
          </Typography>
        ) : (
          title
        )}
        {withTypography ? (
          hasMessage ? (
            <Typography
              variant="h2"
              component={useHeadingMessage ? 'h2' : 'div'}
              sx={{ fontSize: '1.25rem', lineHeight: 3.6, fontWeight: 500 }}
            >
              {message}
            </Typography>
          ) : (
            <Typography variant="h2" sx={{ fontSize: '1.25rem', lineHeight: 3.6, fontWeight: 500 }}>
              <Trans t={t}>
                Head back <Link {...homeLinkProps}>home</Link>.
              </Trans>
            </Typography>
          )
        ) : (
          message
        )}
      </Grid>
      {!!error?.stack && (
        <Grid item xs={12}>
          <Box
            sx={{
              width: '100%',
              maxWidth: 800,
            }}
          >
            <Accordion>
              <AccordionSummary expandIcon={<Icon icon="mdi:chevron-down" />}>
                <Typography>{t('translation|Error Details')}</Typography>
              </AccordionSummary>
              <AccordionDetails>
                <Box display="flex" justifyContent="flex-end" gap={1}>
                  <Button
                    onClick={() => {
                      navigator.clipboard
                        .writeText(error.stack || '')
                        .then(() => {
                          enqueueSnackbar(t('translation|Copied to clipboard'), {
                            variant: 'success',
                          });
                        })
                        .catch(() => {
                          enqueueSnackbar(t('translation|Failed to copy to clipboard'), {
                            variant: 'error',
                          });
                        });
                    }}
                  >
                    {t('translation|Copy')}
                  </Button>
                  <Button
                    color="primary"
                    onClick={() => handleOpenIssue(error, t, enqueueSnackbar)}
                  >
                    {errorReportButtonLabel}
                  </Button>
                </Box>
                <Typography
                  variant="body2"
                  component="pre"
                  sx={{
                    textWrapMode: 'wrap',
                    textAlign: 'left',
                    overflowWrap: 'anywhere',
                  }}
                >
                  {error.stack}
                </Typography>
              </AccordionDetails>
            </Accordion>
          </Box>
        </Grid>
      )}
    </Grid>
  );
}
