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
import { Box, Button, FormControlLabel, Switch, Typography } from '@mui/material';
import { useTheme } from '@mui/material/styles';
import yaml from 'js-yaml';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { KubeObjectInterface } from '../../../lib/k8s/KubeObject';
import SectionBox from '../SectionBox';
import {
  convertToLiveApiVersion,
  countDifferences,
  isCoreSecret,
  mergeSecretStringData,
  omitNullFields,
  parseLastAppliedConfiguration,
  projectOntoApplied,
  redactSecretDataForDiff,
  stripServerFields,
} from './lastAppliedConfiguration';
import ResourceDiffView from './ResourceDiffView';

export interface LastAppliedDiffProps {
  /** The live resource JSON, which may contain the last-applied-configuration annotation. */
  item: KubeObjectInterface;
}

/**
 * Shows how much the live object has drifted from its `kubectl.kubernetes.io/last-applied-configuration`
 * annotation, with an expandable GitHub-style YAML diff.
 *
 * Renders nothing if the object has no (valid) last-applied-configuration annotation. If the
 * manifest was applied in another API version than the one the live object is in, and cannot be
 * converted to it (see convertToLiveApiVersion), it shows that the two cannot be compared instead
 * of reporting the version change, and any field that version changes, as drift.
 */
export default function LastAppliedDiff({ item }: LastAppliedDiffProps) {
  const { t } = useTranslation(['translation']);
  const theme = useTheme();
  const [showDiff, setShowDiff] = useState(false);
  const [onlyAppliedFields, setOnlyAppliedFields] = useState(true);

  const compared = useMemo(() => {
    const lastApplied = parseLastAppliedConfiguration(item);
    if (!lastApplied) {
      return null;
    }
    const converted = convertToLiveApiVersion(mergeSecretStringData(lastApplied), item);
    if (converted.apiVersion && item.apiVersion && converted.apiVersion !== item.apiVersion) {
      return { versionMismatch: { applied: converted.apiVersion, live: item.apiVersion } };
    }
    const live = stripServerFields(item);
    const applied = omitNullFields(stripServerFields(converted), live);
    return { applied, live, differences: countDifferences(applied, live) };
  }, [item]);

  // Only build the YAML while the diff is shown, as the object is updated often.
  const diffTexts = useMemo(() => {
    if (!compared || compared.versionMismatch || !showDiff) {
      return null;
    }
    const projectedLive = projectOntoApplied(
      compared.live,
      compared.applied,
      !onlyAppliedFields
    ) as KubeObjectInterface;
    const [redactedApplied, redactedLive] = redactSecretDataForDiff(
      compared.applied as KubeObjectInterface,
      projectedLive,
      isCoreSecret(compared.live)
    );
    const dump = (obj: unknown) => yaml.dump(obj, { sortKeys: true });
    return {
      original: dump(redactedApplied),
      modified: dump(redactedLive),
    };
  }, [compared, showDiff, onlyAppliedFields]);

  if (!compared) {
    return null;
  }

  if (compared.versionMismatch) {
    return (
      <SectionBox title={t('translation|Last Applied Configuration')}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, py: 1 }}>
          <Icon
            icon="mdi:information-outline"
            width="1.2rem"
            height="1.2rem"
            color={theme.palette.info.main}
            aria-hidden
          />
          <Typography>
            {t(
              'translation|This object was applied as {{appliedVersion}} and is shown as {{liveVersion}}, so it cannot be compared with the last applied configuration.',
              {
                appliedVersion: compared.versionMismatch.applied,
                liveVersion: compared.versionMismatch.live,
              }
            )}
          </Typography>
        </Box>
      </SectionBox>
    );
  }

  const inSync = compared.differences === 0;

  return (
    <SectionBox title={t('translation|Last Applied Configuration')}>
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
            icon={inSync ? 'mdi:check-circle' : 'mdi:alert-circle'}
            width="1.2rem"
            height="1.2rem"
            color={inSync ? theme.palette.success.main : theme.palette.warning.main}
            aria-hidden
          />
          <Typography>
            {inSync
              ? t('translation|In sync with the last applied configuration')
              : t('translation|{{count}} fields differ from the last applied configuration', {
                  count: compared.differences,
                })}
          </Typography>
        </Box>
        {showDiff && (
          <FormControlLabel
            control={
              <Switch
                checked={onlyAppliedFields}
                onChange={() => setOnlyAppliedFields(prev => !prev)}
                name="onlyAppliedFields"
              />
            }
            label={t('translation|Only show applied fields')}
          />
        )}
        <Button
          variant="outlined"
          color="primary"
          size="small"
          onClick={() => setShowDiff(prev => !prev)}
          aria-expanded={showDiff}
        >
          {showDiff ? t('translation|Hide diff') : t('translation|Show diff')}
        </Button>
      </Box>
      {diffTexts && (
        <ResourceDiffView
          original={diffTexts.original}
          modified={diffTexts.modified}
          originalLabel={t('translation|Last applied')}
          modifiedLabel={t('translation|Live')}
          defaultViewMode="split"
          maxHeight="480px"
          emptyMessage={t('translation|In sync with the last applied configuration')}
        />
      )}
    </SectionBox>
  );
}
