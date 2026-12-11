/*
 * Copyright 2026 The Kubernetes Authors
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
import type { PodGroupResourceClaim } from '../../lib/k8s/podGroup';
import type { PodGroupTemplate } from '../../lib/k8s/schedulingWorkload';
import type Workload from '../../lib/k8s/schedulingWorkload';
import Link from '../common/Link';
import SectionBox from '../common/SectionBox';
import SimpleTable from '../common/SimpleTable';

interface TemplateClaim extends PodGroupResourceClaim {
  template: string;
}

export interface TemplateResourceClaimsSectionProps {
  templates: PodGroupTemplate[];
  workload: Workload;
}

/**
 * The resource claims each pod group template gives its groups, one row per claim, linked
 * to the ResourceClaim it names or the ResourceClaimTemplate it is generated from. Shown
 * only when a template has claims, which requires the DRAWorkloadResourceClaims feature gate.
 */
export default function TemplateResourceClaimsSection({
  templates,
  workload,
}: TemplateResourceClaimsSectionProps) {
  const { t } = useTranslation(['glossary', 'translation']);
  const claims: TemplateClaim[] = templates.flatMap(template =>
    (template.resourceClaims ?? []).map(claim => ({ ...claim, template: template.name }))
  );

  if (claims.length === 0) {
    return null;
  }

  const namespace = workload.getNamespace() ?? '';

  return (
    <SectionBox title={t('glossary|Resource Claims')}>
      <SimpleTable
        data={claims}
        columns={[
          {
            label: t('translation|Pod Group Template Name'),
            getter: claim => claim.template,
          },
          {
            label: t('translation|Name'),
            getter: claim => claim.name,
          },
          {
            label: t('glossary|Claim'),
            getter: claim =>
              claim.resourceClaimName ? (
                <Link
                  routeName="resourceClaim"
                  params={{ namespace, name: claim.resourceClaimName }}
                  activeCluster={workload.cluster}
                >
                  {claim.resourceClaimName}
                </Link>
              ) : (
                ''
              ),
          },
          {
            label: t('translation|Source'),
            getter: claim =>
              claim.resourceClaimName ? (
                t('translation|Claim')
              ) : (
                <Link
                  routeName="resourceClaimTemplate"
                  params={{ namespace, name: claim.resourceClaimTemplateName ?? '' }}
                  activeCluster={workload.cluster}
                >
                  {t('translation|Template: {{ name }}', {
                    name: claim.resourceClaimTemplateName ?? '',
                  })}
                </Link>
              ),
          },
        ]}
      />
    </SectionBox>
  );
}
