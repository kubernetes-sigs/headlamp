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
import type Ingress from '../../../lib/k8s/ingress';
import { StatusLabel } from '../../common/Label';

export function IngressGlance({ ingress }: { ingress: Ingress }) {
  const { t } = useTranslation();
  const className = ingress.spec?.ingressClassName;
  const hosts = (ingress.spec?.rules ?? []).map(rule => rule.host).filter(Boolean);
  const hasTls = (ingress.spec?.tls?.length ?? 0) > 0;
  const addresses = (ingress.status?.loadBalancer?.ingress ?? [])
    .map(entry => entry.hostname || entry.ip)
    .filter(Boolean);

  return (
    <Box display="flex" gap={1} alignItems="center" mt={2} flexWrap="wrap" key="ingress">
      {className && (
        <StatusLabel status="">
          {t('Class')}: {className}
        </StatusLabel>
      )}
      {hosts.length > 0 && (
        <StatusLabel status="">
          {t('Hosts')}: {hosts.join(', ')}
        </StatusLabel>
      )}
      {hasTls && <StatusLabel status="">TLS</StatusLabel>}
      {addresses.length > 0 && (
        <StatusLabel status="">
          {t('Address')}: {addresses.join(', ')}
        </StatusLabel>
      )}
    </Box>
  );
}
