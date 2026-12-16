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
import IconButton from '@mui/material/IconButton';
import Menu from '@mui/material/Menu';
import MenuItem from '@mui/material/MenuItem';
import * as jsyaml from 'js-yaml';
import { useSnackbar } from 'notistack';
import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isUnverifiedNamespace } from '../../../lib/k8s/api/v2/useKubeObjectList';
import { KubeObject } from '../../../lib/k8s/cluster';
import ActionButton, { ButtonStyle } from '../ActionButton';
import { fetchLatestKubeObject } from './fetchLatestKubeObject';

export interface DownloadButtonProps {
  /** The Kubernetes resource object to download. */
  item: KubeObject;
  /** Optional button rendering style. */
  buttonStyle?: ButtonStyle;
}

/**
 * Renders a download action button for a Kubernetes resource.
 * The primary button downloads the resource as YAML; the adjacent
 * menu offers a JSON download and a "copy YAML to clipboard" action.
 */
function DownloadButton({ item, buttonStyle }: DownloadButtonProps) {
  const { t } = useTranslation();
  const { enqueueSnackbar } = useSnackbar();
  const [anchorEl, setAnchorEl] = useState<null | HTMLElement>(null);

  /**
   * Resolves the full resource, fetching the latest version for
   * metadata-only Secrets and unverified namespace placeholders so we
   * never download an incomplete manifest. Returns null on failure.
   */
  const getFullResource = async (): Promise<KubeObject | null> => {
    if (!item?.jsonData) {
      return null;
    }

    let resource = item;
    // A namespace placeholder is name-only; downloading it would drop its real labels.
    if ((item.kind === 'Secret' && 'dataCount' in item.jsonData) || isUnverifiedNamespace(item)) {
      try {
        resource = await fetchLatestKubeObject(item);
      } catch {
        enqueueSnackbar(t('translation|Failed to load resources'), { variant: 'error' });
        return null;
      }
    }

    return resource;
  };

  /** Triggers a browser download for the given serialized content. */
  const triggerDownload = (content: string, mimeType: string, extension: string) => {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const element = document.createElement('a');

    element.href = url;
    element.download = `${item.getName()}.${extension}`;
    element.style.display = 'none';

    document.body.appendChild(element);
    element.click();
    document.body.removeChild(element);
    URL.revokeObjectURL(url);
  };

  const downloadYaml = async () => {
    const resource = await getFullResource();
    if (!resource) {
      return;
    }
    const yaml = jsyaml.dump(resource.jsonData, { lineWidth: -1 });
    triggerDownload(yaml, 'application/x-yaml;charset=utf-8', 'yaml');
  };

  const downloadJson = async () => {
    const resource = await getFullResource();
    if (!resource) {
      return;
    }
    const json = JSON.stringify(resource.jsonData, null, 2);
    triggerDownload(json, 'application/json;charset=utf-8', 'json');
    setAnchorEl(null);
  };

  const copyYamlToClipboard = async () => {
    const resource = await getFullResource();
    if (!resource) {
      return;
    }
    const yaml = jsyaml.dump(resource.jsonData, { lineWidth: -1 });
    try {
      await navigator.clipboard.writeText(yaml);
      enqueueSnackbar(t('translation|Copied to clipboard'), { variant: 'success' });
    } catch {
      enqueueSnackbar(t('translation|Failed to copy to clipboard'), { variant: 'error' });
    }
    setAnchorEl(null);
  };

  return (
    <>
      <ActionButton
        description={t('translation|Download')}
        longDescription={t('translation|Download')}
        buttonStyle={buttonStyle}
        onClick={downloadYaml}
        icon="mdi:file-download-outline"
        edge="end"
      />
      <IconButton
        size="small"
        onClick={event => setAnchorEl(event.currentTarget)}
        aria-label={t('translation|More download options')}
      >
        <Icon icon="mdi:dots-vertical" />
      </IconButton>
      <Menu anchorEl={anchorEl} open={Boolean(anchorEl)} onClose={() => setAnchorEl(null)}>
        <MenuItem onClick={downloadJson}>{t('translation|Download as JSON')}</MenuItem>
        <MenuItem onClick={copyYamlToClipboard}>{t('translation|Copy YAML to clipboard')}</MenuItem>
      </Menu>
    </>
  );
}

export default DownloadButton;
