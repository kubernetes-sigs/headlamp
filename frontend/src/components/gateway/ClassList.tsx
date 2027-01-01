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

import Box from '@mui/material/Box';
import { useTranslation } from 'react-i18next';
import GatewayClass from '../../lib/k8s/gatewayClass';
import { StatusLabel } from '../common/Label';
import { StatusLabelProps } from '../common/Label';
import ResourceListView from '../common/Resource/ResourceListView';
import LightTooltip from '../common/Tooltip/TooltipLight';

function getAcceptedCondition(conditions: any[] | null | undefined) {
  return conditions?.find(
    condition =>
      condition?.type === 'Accepted' &&
      (condition.status === 'True' ||
        condition.status === 'False' ||
        condition.status === 'Unknown')
  );
}

function getAcceptedLabel(condition: { type: string; status: string }): string {
  return condition.status === 'True' ? condition.type : `${condition.type}: ${condition.status}`;
}

export function getGatewayStatusValue(conditions: any[] | null | undefined): string | null {
  const accepted = getAcceptedCondition(conditions);
  if (accepted) {
    return getAcceptedLabel(accepted);
  }
  return conditions?.find(condition => condition?.status === 'True')?.type || null;
}

export function makeGatewayStatusLabel(conditions: any[] | null) {
  if (!conditions) {
    return null;
  }

  const condition = getAcceptedCondition(conditions);

  if (!condition) {
    return null;
  }

  let status: StatusLabelProps['status'] = '';
  if (condition.status === 'True') {
    status = 'success';
  } else if (condition.status === 'False') {
    status = 'error';
  }

  const tooltip = condition.message || condition.reason || '';

  return (
    <LightTooltip title={tooltip} interactive describeChild>
      <Box display="inline" tabIndex={tooltip ? 0 : undefined}>
        <StatusLabel status={status}>{getAcceptedLabel(condition)}</StatusLabel>
      </Box>
    </LightTooltip>
  );
}

export default function GatewayClassList() {
  const { t } = useTranslation('glossary');

  return (
    <ResourceListView
      title={t('Gateway Classes')}
      headerProps={{
        noNamespaceFilter: true,
      }}
      resourceClass={GatewayClass}
      columns={[
        'name',
        'cluster',
        {
          id: 'controllerName',
          label: t('Controller'),
          filterVariant: 'multi-select',
          getValue: (gatewayClass: GatewayClass) => gatewayClass.spec?.controllerName,
        },
        {
          id: 'conditions',
          label: t('translation|Conditions'),
          getValue: (gatewayClass: GatewayClass) =>
            getGatewayStatusValue(gatewayClass.status?.conditions),
          render: (gatewayClass: GatewayClass) =>
            makeGatewayStatusLabel(gatewayClass.status?.conditions || null),
        },
        'labels',
        'age',
      ]}
    />
  );
}
