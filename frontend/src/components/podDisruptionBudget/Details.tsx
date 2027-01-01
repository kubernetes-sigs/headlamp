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

import { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useParams } from 'react-router-dom';
import PDB from '../../lib/k8s/podDisruptionBudget';
import { DateLabel, StatusLabel } from '../common/Label';
import Link from '../common/Link';
import { ConditionsTable, DetailsGrid } from '../common/Resource';
import SectionBox from '../common/SectionBox';
import SimpleTable from '../common/SimpleTable';
import { isPDBStatusCurrent } from './status';

/**
 * Pods whose eviction the API server accepted but that the disruption controller has not
 * seen deleted yet. They already count against the budget, which is why Allowed
 * disruptions can drop right after an eviction. The controller drops an entry after about
 * two minutes if the pod is still not gone.
 */
export function PDBDisruptedPods(props: { pdb: PDB }) {
  const { pdb } = props;
  const { t } = useTranslation(['translation', 'glossary']);
  const disruptedPods = Object.entries(pdb.status?.disruptedPods ?? {}).map(
    ([podName, evictionTime]) => ({ podName, evictionTime })
  );

  if (disruptedPods.length === 0) {
    return null;
  }

  return (
    <SectionBox title={t('translation|Disrupted Pods')}>
      <SimpleTable
        data={disruptedPods}
        columns={[
          {
            label: t('glossary|Pod'),
            getter: ({ podName }) => (
              <Link
                routeName="pod"
                params={{ namespace: pdb.getNamespace(), name: podName }}
                activeCluster={pdb.cluster}
              >
                {podName}
              </Link>
            ),
          },
          {
            label: t('translation|Eviction Time'),
            getter: ({ evictionTime }) => <DateLabel date={evictionTime} />,
          },
        ]}
      />
    </SectionBox>
  );
}

export default function PDBDetails(props: { name?: string; namespace?: string; cluster?: string }) {
  const params = useParams<{ namespace: string; name: string }>();
  const { name = params.name, namespace = params.namespace, cluster } = props;

  function selectorsToJSX(selectors: string[]) {
    const values: ReactNode[] = [];

    selectors.forEach((selector: string) => {
      values.push(
        <StatusLabel key={selector} status="">
          {selector}
        </StatusLabel>
      );
    });

    return values;
  }

  const { t } = useTranslation(['translation', 'glossary']);
  return (
    <DetailsGrid
      resourceType={PDB}
      name={name}
      namespace={namespace}
      cluster={cluster}
      withEvents
      extraInfo={item =>
        item && [
          {
            name: t('translation|Max Unavailable'),
            value: <>{item.spec?.maxUnavailable}</>,
          },
          {
            name: t('translation|Min Available'),
            value: <>{item.spec?.minAvailable}</>,
          },
          {
            name: t('translation|Unhealthy Pod Eviction Policy'),
            value: item.spec?.unhealthyPodEvictionPolicy,
            hide: !item.spec?.unhealthyPodEvictionPolicy,
          },
          {
            name: t('glossary|Selector'),
            // In policy/v1 an empty selector ({}) selects every pod in the
            // namespace, while a missing selector selects none.
            value:
              item.spec?.selector && item.selectors.length === 0 ? (
                <StatusLabel status="">{t('translation|All pods in the namespace')}</StatusLabel>
              ) : (
                <>{selectorsToJSX(item.selectors)}</>
              ),
          },
          {
            name: t('translation|Status'),
            value: !item.status ? (
              t('translation|N/A')
            ) : !isPDBStatusCurrent(item) ? (
              t('translation|Pending')
            ) : (
              <>
                <StatusLabel status="">
                  {t('translation|Allowed disruptions')}:
                  {item.status.disruptionsAllowed ?? t('translation|N/A')}
                </StatusLabel>
                <br />
                <StatusLabel status="">
                  {t('translation|Current', { context: 'pods' })}:
                  {item.status.currentHealthy ?? t('translation|N/A')}
                </StatusLabel>
                <br />
                <StatusLabel status="">
                  {t('translation|Desired', { context: 'pods' })}:
                  {item.status.desiredHealthy ?? t('translation|N/A')}
                </StatusLabel>
                <br />
                <StatusLabel status="">
                  {t('translation|Total')}:{item.status.expectedPods ?? t('translation|N/A')}
                </StatusLabel>
                <br />
              </>
            ),
          },
        ]
      }
      extraSections={item =>
        item && [
          {
            id: 'headlamp.pdb-conditions',
            section: item.status?.conditions?.length ? (
              <SectionBox title={t('translation|Conditions')}>
                <ConditionsTable resource={item.jsonData} showLastUpdate={false} />
              </SectionBox>
            ) : null,
          },
          {
            id: 'headlamp.pdb-disrupted-pods',
            section: <PDBDisruptedPods pdb={item} />,
          },
        ]
      }
    />
  );
}
