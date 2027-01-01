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
import { Box, FormControlLabel, Switch, Typography } from '@mui/material';
import { useTheme } from '@mui/material/styles';
import yaml from 'js-yaml';
import { useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { KubeObjectInterface } from '../../../lib/k8s/KubeObject';
import {
  countAllDifferences,
  redactSecretDataForDiff,
  stripServerFields,
} from './lastAppliedConfiguration';
import ResourceDiffView from './ResourceDiffView';

export interface ResourceComparisonProps {
  /** The object shown on the left. */
  original: KubeObjectInterface;
  /** The object shown on the right. */
  modified: KubeObjectInterface;
  /** Describes the original object, e.g. its cluster, namespace and name. */
  originalLabel: string;
  /** Describes the modified object, e.g. its cluster, namespace and name. */
  modifiedLabel: string;
}

/**
 * Shows a read-only GitHub-style diff of two objects, e.g. the same Deployment in two clusters.
 *
 * Fields populated by the API server (status, managedFields, resourceVersion, uid, etc.) differ
 * between any two objects, so they are left out unless the user asks to see them. Keys are sorted
 * so a different field order between two API servers is not shown as a change.
 */
export default function ResourceComparison({
  original,
  modified,
  originalLabel,
  modifiedLabel,
}: ResourceComparisonProps) {
  const { t } = useTranslation(['translation']);
  const theme = useTheme();
  const [showServerFields, setShowServerFields] = useState(false);
  const [swapped, setSwapped] = useState(false);

  const leftObject = swapped ? modified : original;
  const rightObject = swapped ? original : modified;
  const leftLabel = swapped ? modifiedLabel : originalLabel;
  const rightLabel = swapped ? originalLabel : modifiedLabel;

  const handleSwapSides = useCallback(() => {
    setSwapped(prev => !prev);
  }, []);

  const compared = useMemo(() => {
    const left = showServerFields ? leftObject : stripServerFields(leftObject);
    const right = showServerFields ? rightObject : stripServerFields(rightObject);
    const [redactedLeft, redactedRight] = redactSecretDataForDiff(left, right);
    const dump = (obj: unknown) => yaml.dump(obj, { sortKeys: true });
    return {
      original: dump(redactedLeft),
      modified: dump(redactedRight),
      differences: countAllDifferences(left, right),
    };
  }, [leftObject, rightObject, showServerFields]);

  const identical = compared.differences === 0;

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: '400px' }}>
      <Box
        sx={{
          display: 'flex',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: 1,
          py: 1,
        }}
      >
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexGrow: 1 }}>
          <Icon
            icon={identical ? 'mdi:check-circle' : 'mdi:alert-circle'}
            width="1.2rem"
            height="1.2rem"
            color={identical ? theme.palette.success.main : theme.palette.warning.main}
            aria-hidden
          />
          <Typography>
            {identical
              ? t('translation|The objects are identical')
              : t('translation|{{count}} fields differ', { count: compared.differences })}
          </Typography>
        </Box>
        <FormControlLabel
          control={
            <Switch
              checked={showServerFields}
              onChange={() => setShowServerFields(prev => !prev)}
              name="showServerFields"
            />
          }
          label={t('translation|Show server-populated fields')}
        />
      </Box>
      <Box sx={{ flexGrow: 1, minHeight: '300px', display: 'flex', flexDirection: 'column' }}>
        <ResourceDiffView
          original={compared.original}
          modified={compared.modified}
          originalLabel={leftLabel}
          modifiedLabel={rightLabel}
          defaultViewMode="split"
          onSwapSides={handleSwapSides}
          emptyMessage={
            showServerFields
              ? t('translation|The objects are identical')
              : t('translation|The objects are identical (excluding server-populated fields)')
          }
          height="100%"
        />
      </Box>
    </Box>
  );
}
