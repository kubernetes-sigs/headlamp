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

import { Settings } from '@kinvolk/headlamp-plugin/lib';
import { Typography } from '@mui/material';

export interface PodCounterSettings {
  errorMessage?: string;
}

type ValidatedPodCounterSettings = { valid: true; value: PodCounterSettings } | { valid: false };

export function displayedErrorMessage(
  effective: ValidatedPodCounterSettings,
  draft: ValidatedPodCounterSettings,
  data: PodCounterSettings | undefined
): string {
  const hasDraft = data && Object.prototype.hasOwnProperty.call(data, 'errorMessage');
  if (hasDraft && draft.valid && draft.value.errorMessage !== undefined) {
    return draft.value.errorMessage;
  }
  return effective.valid ? effective.value.errorMessage ?? 'Uh, pods!?' : 'Uh, pods!?';
}

export interface MessageProps {
  /** String to display. */
  msg: string;
  /** True if there's an error. */
  error: boolean;
  /** Active cluster for resolving cluster-specific settings. */
  cluster?: string | null;
}

/**
 * For showing our action item message.
 *
 * This is a pure presentational component to make it
 * easier to use in storybook.
 *
 * See https://storybook.js.org/docs/web-components/writing-stories/build-pages-with-storybook
 *
 */
export default function Message({ msg, error, cluster }: MessageProps) {
  const settings = Settings.useValidated<PodCounterSettings>('@kinvolk/headlamp-pod-counter', {
    clusterName: cluster ?? undefined,
  });

  return (
    <Typography color="textPrimary" sx={{ fontStyle: 'italic' }}>
      {!error ? `# Pods: ${msg}` : displayedErrorMessage(settings, settings, undefined)}
    </Typography>
  );
}
