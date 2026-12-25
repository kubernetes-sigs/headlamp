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

import { Box } from '@mui/system';
import { useTranslation } from 'react-i18next';
import type Node from '../../../lib/k8s/node';
import { StatusLabel } from '../../common/Label';

export function ClusterNodeGlance({ node }: { node: Node }) {
  const { t } = useTranslation();
  const ready = node.status?.conditions?.find(condition => condition.type === 'Ready');
  const roles = Object.keys(node.metadata?.labels ?? {})
    .filter(key => key.startsWith('node-role.kubernetes.io/'))
    .map(key => key.slice('node-role.kubernetes.io/'.length));
  const kubeletVersion = node.status?.nodeInfo?.kubeletVersion;
  const unschedulable = Boolean(node.spec?.unschedulable);

  return (
    <Box display="flex" gap={1} alignItems="center" mt={2} flexWrap="wrap" key="cluster-node">
      {ready && (
        <StatusLabel status={ready.status === 'True' ? 'success' : 'error'}>
          {t('glossary|Ready')}: {ready.status}
        </StatusLabel>
      )}
      {roles.length > 0 && (
        <StatusLabel status="">
          {t('Roles')}: {roles.join(', ')}
        </StatusLabel>
      )}
      {kubeletVersion && (
        <StatusLabel status="">
          {t('Kubelet')}: {kubeletVersion}
        </StatusLabel>
      )}
      {unschedulable && <StatusLabel status="warning">{t('Unschedulable')}</StatusLabel>}
    </Box>
  );
}
