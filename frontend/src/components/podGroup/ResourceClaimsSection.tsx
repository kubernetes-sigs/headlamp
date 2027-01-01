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
import type PodGroup from '../../lib/k8s/podGroup';
import type { PodGroupClaim } from '../../lib/k8s/podGroup';
import Link from '../common/Link';
import SectionBox from '../common/SectionBox';
import SimpleTable from '../common/SimpleTable';

export interface PodGroupResourceClaimsSectionProps {
  podGroup: PodGroup;
}

/**
 * The resource claims the pods of a group share, each linked to the ResourceClaim it
 * resolves to. Shown only when the group has claims, which requires the
 * DRAWorkloadResourceClaims feature gate.
 */
export default function PodGroupResourceClaimsSection({
  podGroup,
}: PodGroupResourceClaimsSectionProps) {
  const { t } = useTranslation(['glossary', 'translation']);
  const claims = podGroup.resourceClaims;

  if (claims.length === 0) {
    return null;
  }

  function sourceText(claim: PodGroupClaim) {
    if (claim.source === 'claim') {
      return t('translation|Claim');
    }
    return (
      <Link
        routeName="resourceClaimTemplate"
        params={{ namespace: podGroup.getNamespace(), name: claim.templateName ?? '' }}
        activeCluster={podGroup.cluster}
      >
        {t('translation|Template: {{ name }}', { name: claim.templateName ?? '' })}
      </Link>
    );
  }

  return (
    <SectionBox title={t('glossary|Resource Claims')}>
      <SimpleTable
        data={claims}
        columns={[
          {
            label: t('translation|Name'),
            getter: claim => claim.name,
          },
          {
            label: t('glossary|Claim'),
            getter: claim =>
              claim.claimName ? (
                <Link
                  routeName="resourceClaim"
                  params={{ namespace: podGroup.getNamespace(), name: claim.claimName }}
                  activeCluster={podGroup.cluster}
                >
                  {claim.claimName}
                </Link>
              ) : (
                t('translation|Not generated yet')
              ),
          },
          {
            label: t('translation|Source'),
            getter: sourceText,
          },
        ]}
      />
    </SectionBox>
  );
}
