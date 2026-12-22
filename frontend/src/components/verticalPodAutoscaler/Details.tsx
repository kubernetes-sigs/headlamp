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
import VPA from '../../lib/k8s/vpa';
import { DateLabel } from '../common/Label';
import Link from '../common/Link';
import { DetailsGrid } from '../common/Resource';
import SectionBox from '../common/SectionBox';
import SimpleTable from '../common/SimpleTable';

function formatResourceList(resources?: Record<string, string>): string {
  return Object.entries(resources ?? {})
    .map(([resource, quantity]) => `${resource}:${quantity}`)
    .join(',');
}

export default function VpaDetails(props: { name?: string; namespace?: string; cluster?: string }) {
  const params = useParams<{ namespace: string; name: string }>();
  const { name = params.name, namespace = params.namespace, cluster } = props;
  const { t } = useTranslation(['translation', 'glossary']);

  return (
    <DetailsGrid
      resourceType={VPA}
      name={name}
      namespace={namespace}
      cluster={cluster}
      withEvents
      extraInfo={item =>
        item && [
          {
            name: t('translation|Reference'),
            value: (() => {
              const target = item.spec?.targetRef;
              return item.referenceObject ? (
                <Link kubeObject={item.referenceObject}>
                  {item.referenceObject.kind}/{item.referenceObject.metadata?.name}
                </Link>
              ) : target?.kind && target?.name ? (
                `${target.kind}/${target.name}`
              ) : (
                '-'
              );
            })(),
          },
          {
            name: t('glossary|Update Policy'),
            value: (
              <>
                {t('glossary|Update Mode')}:{item?.spec?.updatePolicy?.updateMode}
              </>
            ),
          },
        ]
      }
      extraSections={item =>
        item && [
          {
            id: 'headlamp.vpa-container-policy',
            section: (
              <SectionBox title={t('glossary|Container Policy')}>
                <SimpleTable
                  data={item?.spec?.resourcePolicy?.containerPolicies}
                  columns={[
                    {
                      label: t('glossary|Container'),
                      getter: item => item?.containerName,
                    },
                    {
                      label: t('translation|Controlled Resources'),
                      getter: item => item?.controlledResources.join(', '),
                    },
                    {
                      label: t('translation|Controlled Values'),
                      getter: item => item?.controlledValues,
                    },
                    {
                      label: t('translation|Min Allowed'),
                      getter: item => formatResourceList(item?.minAllowed),
                    },
                    {
                      label: t('translation|Max Allowed'),
                      getter: item => formatResourceList(item?.maxAllowed),
                    },
                    {
                      label: t('translation|Mode'),
                      getter: item => item?.mode,
                    },
                  ]}
                />
              </SectionBox>
            ),
          },
          {
            id: 'headlamp.vpa-status-conditions',
            section: (
              <SectionBox title={t('translation|Conditions')}>
                <SimpleTable
                  data={item?.status?.conditions}
                  columns={[
                    {
                      label: t('translation|Type'),
                      getter: item => item?.type,
                    },
                    {
                      label: t('translation|Status'),
                      getter: item => item?.status,
                    },
                    {
                      label: t('translation|Reason'),
                      getter: item => item?.reason,
                    },
                    {
                      label: t('translation|Message'),
                      getter: item => item?.message,
                    },
                    {
                      label: t('translation|Last Transition Time'),
                      getter: item => <DateLabel date={item?.lastTransitionTime} format="brief" />,
                    },
                  ]}
                />
              </SectionBox>
            ),
          },
          {
            id: 'headlamp.vpa-recommendations',
            section: (
              <SectionBox title={t('translation|Recommendations')}>
                <SimpleTable
                  data={item?.status?.recommendation?.containerRecommendations}
                  columns={[
                    {
                      label: t('glossary|Container'),
                      getter: item => item.containerName,
                    },
                    {
                      label: t('glossary|Lower Bound'),
                      getter: item => item?.lowerBound && formatResourceList(item.lowerBound),
                    },
                    {
                      label: t('glossary|Target'),
                      getter: item => item?.target && formatResourceList(item.target),
                    },
                    {
                      label: t('glossary|Upper Bound'),
                      getter: item => item?.upperBound && formatResourceList(item.upperBound),
                    },
                    {
                      label: t('glossary|Uncapped Target'),
                      getter: item =>
                        item?.uncappedTarget && formatResourceList(item.uncappedTarget),
                    },
                  ]}
                />
              </SectionBox>
            ),
          },
        ]
      }
    />
  );
}
