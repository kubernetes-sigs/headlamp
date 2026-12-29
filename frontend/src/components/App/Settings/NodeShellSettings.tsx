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

import { Typography } from '@mui/material';
import Switch from '@mui/material/Switch';
import TextField from '@mui/material/TextField';
import React from 'react';
import { useTranslation } from 'react-i18next';
import {
  ClusterSettings,
  DEFAULT_NODE_SHELL_LINUX_IMAGE,
  DEFAULT_NODE_SHELL_NAMESPACE,
} from '../../../helpers/clusterSettings';
import { useTypedSelector } from '../../../redux/hooks';
import { useSetting } from '../../../settings/useAdminSettings';
import { NameValueTable } from '../../common/NameValueTable';
import SectionBox from '../../common/SectionBox';
import { isValidNamespaceFormat } from './util';

interface SettingsProps {
  cluster: string;
  clusterSettings: ClusterSettings;
  setClusterSettings: React.Dispatch<React.SetStateAction<ClusterSettings>>;
}

export default function NodeShellSettings(props: SettingsProps) {
  const { cluster, clusterSettings, setClusterSettings } = props;
  const { t } = useTranslation(['translation']);
  const defaultNodeShellImage =
    useTypedSelector(state => state.config?.defaultNodeShellImage) ||
    DEFAULT_NODE_SHELL_LINUX_IMAGE;
  const defaultNodeShellNamespace =
    useTypedSelector(state => state.config?.defaultNodeShellNamespace) ||
    DEFAULT_NODE_SHELL_NAMESPACE;

  const nodeShellLabelID = 'node-shell-enabled-label';

  const adminLinuxImage = useSetting<string>('clusters.*.nodeShellTerminal.linuxImage', cluster);
  const adminIsEnabled = useSetting<boolean>('clusters.*.nodeShellTerminal.isEnabled', cluster);
  const adminNamespace = useSetting<string>('clusters.*.nodeShellTerminal.namespace', cluster);

  // When a setting is admin-managed (disabled or hidden) the admin value is
  // forced; otherwise the user's cluster setting wins, falling back to the
  // admin-provided default.
  const namespace =
    adminNamespace.disabled || adminNamespace.hidden
      ? adminNamespace.value ?? ''
      : clusterSettings.nodeShellTerminal?.namespace ?? adminNamespace.value ?? '';
  const image =
    adminLinuxImage.disabled || adminLinuxImage.hidden
      ? adminLinuxImage.value ?? ''
      : clusterSettings.nodeShellTerminal?.linuxImage || adminLinuxImage.value || '';
  const isEnabled =
    adminIsEnabled.disabled || adminIsEnabled.hidden
      ? adminIsEnabled.value ?? true
      : clusterSettings.nodeShellTerminal?.isEnabled ?? adminIsEnabled.value ?? true;

  const [namespaceInput, setNamespaceInput] = React.useState(namespace);
  React.useEffect(() => {
    setNamespaceInput(namespace);
  }, [namespace, cluster, adminNamespace.disabled, adminNamespace.hidden]);

  const [imageInput, setImageInput] = React.useState(image);
  React.useEffect(() => {
    setImageInput(image);
  }, [image, cluster, adminLinuxImage.disabled, adminLinuxImage.hidden]);

  const displayedNamespace = adminNamespace.disabled ? namespace : namespaceInput;
  const isValidNamespace = isValidNamespaceFormat(displayedNamespace);
  const invalidNamespaceMessage = t(
    "translation|Namespaces must contain only lowercase alphanumeric characters or '-', and must start and end with an alphanumeric character."
  );

  function updateNodeShell(patch: Partial<ClusterSettings['nodeShellTerminal']>) {
    setClusterSettings(settings => ({
      ...settings,
      nodeShellTerminal: { ...settings.nodeShellTerminal, ...patch },
    }));
  }

  return (
    <SectionBox
      title={t('translation|Node Shell Settings')}
      headerProps={{ headerStyle: 'normal' }}
    >
      <NameValueTable
        rows={[
          {
            name: (
              <Typography id={nodeShellLabelID}>{t('translation|Enable Node Shell')}</Typography>
            ),
            hide: adminIsEnabled.hidden,
            value: (
              <Switch
                inputProps={{ 'aria-labelledby': nodeShellLabelID }}
                checked={isEnabled}
                onChange={e => updateNodeShell({ isEnabled: e.target.checked })}
                disabled={adminIsEnabled.disabled}
              />
            ),
          },
          {
            name: 'Linux Image',
            hide: adminLinuxImage.hidden,
            value: (
              <TextField
                onChange={event => {
                  const value = event.target.value.replace(/\s/g, '');
                  setImageInput(value);
                  if (value !== '') {
                    updateNodeShell({ linuxImage: value });
                  }
                }}
                onBlur={() => {
                  if (imageInput === '') {
                    updateNodeShell({ linuxImage: '' });
                    setImageInput(adminLinuxImage.value || '');
                  }
                }}
                value={adminLinuxImage.disabled ? image : imageInput}
                disabled={adminLinuxImage.disabled}
                placeholder={defaultNodeShellImage}
                helperText={t(
                  'translation|The default image is used for dropping a shell into a node (when not specified directly).'
                )}
                variant="outlined"
                size="small"
                inputProps={{
                  'aria-label': t('translation|Linux image'),
                }}
                InputProps={{
                  sx: { maxWidth: 300 },
                }}
              />
            ),
          },
          {
            name: 'Namespace',
            hide: adminNamespace.hidden,
            value: (
              <TextField
                onChange={event => {
                  const value = event.target.value.replace(/\s/g, '');
                  setNamespaceInput(value);
                  if (value && isValidNamespaceFormat(value)) {
                    updateNodeShell({ namespace: value });
                  }
                }}
                onBlur={() => {
                  if (namespaceInput === '') {
                    updateNodeShell({ namespace: '' });
                  }
                }}
                value={displayedNamespace}
                disabled={adminNamespace.disabled}
                placeholder={defaultNodeShellNamespace}
                error={!isValidNamespace}
                helperText={
                  isValidNamespace
                    ? t('translation|The default namespace is {{ namespace }}.', {
                        namespace: defaultNodeShellNamespace,
                      })
                    : invalidNamespaceMessage
                }
                variant="outlined"
                size="small"
                inputProps={{
                  'aria-label': t('translation|Namespace'),
                }}
                InputProps={{
                  sx: { maxWidth: 250 },
                }}
              />
            ),
          },
        ]}
      />
    </SectionBox>
  );
}
