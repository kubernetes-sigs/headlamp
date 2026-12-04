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

import { useTranslation } from 'react-i18next';
import { useParams } from 'react-router-dom';
import { labelSelectorToQuery } from '../../lib/k8s/labelSelector';
import PDB from '../../lib/k8s/podDisruptionBudget';
import { StatusLabel } from '../common/Label';
import { DetailsGrid, MetadataDictGrid } from '../common/Resource';

export default function PDBDetails(props: { name?: string; namespace?: string; cluster?: string }) {
  const params = useParams<{ namespace: string; name: string }>();
  const { name = params.name, namespace = params.namespace, cluster } = props;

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
            value:
              item.spec?.selector &&
              (item.selectors.length === 0 ? (
                <StatusLabel status="">{t('translation|All pods in the namespace')}</StatusLabel>
              ) : (
                <MetadataDictGrid
                  activeCluster={item.cluster}
                  dict={item.spec.selector.matchLabels ?? {}}
                  labelFilterNamespace={item.metadata.namespace}
                  labelFilterRoute="pods"
                  labelSelector={labelSelectorToQuery(item.spec.selector)}
                />
              )),
          },
          {
            name: t('translation|Status'),
            value: (
              <>
                <StatusLabel status="">
                  {t('translation|Allowed disruptions')}:{item.status?.disruptionsAllowed}
                </StatusLabel>
                <br />
                <StatusLabel status="">
                  {t('translation|Current', { context: 'pods' })}:{item.status?.currentHealthy}
                </StatusLabel>
                <br />
                <StatusLabel status="">
                  {t('translation|Desired', { context: 'pods' })}:{item.status?.desiredHealthy}
                </StatusLabel>
                <br />
                <StatusLabel status="">
                  {t('translation|Total')}:{item.status?.expectedPods}
                </StatusLabel>
                <br />
              </>
            ),
          },
        ]
      }
    />
  );
}
