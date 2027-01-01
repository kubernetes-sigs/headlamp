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
import Typography from '@mui/material/Typography';
import { Fragment } from 'react';
import { useTranslation } from 'react-i18next';
import { useParams } from 'react-router';
import { matchExpressionSimplifier, matchLabelsSimplifier } from '../../lib/k8s';
import { LabelSelector } from '../../lib/k8s/cluster';
import NetworkPolicy, {
  NetworkPolicyEgressRule,
  NetworkPolicyIngressRule,
  NetworkPolicyPeer,
  NetworkPolicyPort,
} from '../../lib/k8s/networkpolicy';
import NameValueTable from '../common/NameValueTable';
import { DetailsGrid } from '../common/Resource';
import { metadataStyles } from '../common/Resource';
import SectionBox from '../common/SectionBox';

export function NetworkPolicyDetails(props: {
  name?: string;
  namespace?: string;
  cluster?: string;
}) {
  const params = useParams<{ namespace: string; name: string }>();
  const { name = params.name, namespace = params.namespace, cluster } = props;
  const { t } = useTranslation(['glossary', 'translation']);

  function prepareMatchLabelsAndExpressions(
    matchLabels: LabelSelector['matchLabels'],
    matchExpressions: LabelSelector['matchExpressions'],
    emptyValue?: string
  ) {
    const matchLabelsSimplified = matchLabelsSimplifier(matchLabels) || [];
    const matchExpressionsSimplified = matchExpressionSimplifier(matchExpressions) || [];

    if (!matchLabelsSimplified.length && !matchExpressionsSimplified.length) {
      return emptyValue;
    }

    return (
      <>
        {matchLabelsSimplified.map(label => (
          <Typography key={label} sx={metadataStyles} display="inline">
            {label}
          </Typography>
        ))}
        {matchExpressionsSimplified.map(expression => (
          <Typography key={expression} sx={metadataStyles} display="inline">
            {expression}
          </Typography>
        ))}
      </>
    );
  }

  /**
   * Whether the policy applies to a direction. The API server fills in policyTypes; without
   * them the API defaults apply: always Ingress, and Egress if there are egress rules.
   */
  function isAffected(networkPolicy: NetworkPolicy, direction: 'Ingress' | 'Egress') {
    const { policyTypes } = networkPolicy;
    if (!policyTypes.length) {
      return direction === 'Ingress' || !!networkPolicy.spec?.egress?.length;
    }
    return policyTypes.includes(direction);
  }

  function PodSelector(props: { networkPolicy: NetworkPolicy }) {
    const { networkPolicy } = props;
    return prepareMatchLabelsAndExpressions(
      networkPolicy.spec?.podSelector?.matchLabels,
      networkPolicy.spec?.podSelector?.matchExpressions,
      networkPolicy.spec?.podSelector ? t('translation|All pods in the namespace') : undefined
    );
  }

  function Port(props: { port: NetworkPolicyPort }) {
    const { port } = props;
    const { port: portValue, endPort, protocol } = port;
    const hasRange =
      typeof portValue === 'number' && typeof endPort === 'number' && endPort !== portValue;
    const basePort = portValue ?? endPort;

    if (basePort === undefined && !protocol) {
      return null;
    }

    return (
      <Box>
        {protocol ? `${protocol}:` : ''}
        {basePort}
        {hasRange ? `:${endPort}` : ''}
      </Box>
    );
  }

  function Peers(props: { peers?: NetworkPolicyPeer[]; direction: 'from' | 'to' }) {
    const { peers, direction } = props;
    const allPeers =
      direction === 'from' ? t('translation|All sources') : t('translation|All destinations');

    return (
      <Box sx={{ mt: 2 }}>
        <Typography sx={{ fontWeight: 600, mb: 1 }}>
          {direction === 'from' ? t('translation|From') : t('translation|To')}
        </Typography>
        {!peers?.length ? (
          <Typography>{allPeers}</Typography>
        ) : (
          peers.map((peer, index) => (
            <Fragment key={index}>
              {index > 0 && <Typography sx={{ my: 1 }}>{t('translation|OR')}</Typography>}
              <Box
                role="group"
                aria-label={t('translation|Peer {{ number }}', { number: index + 1 })}
              >
                {!peer.ipBlock && !peer.namespaceSelector && !peer.podSelector ? (
                  <Typography>{allPeers}</Typography>
                ) : (
                  <NameValueTable
                    rows={[
                      {
                        name: t('ipBlock'),
                        hide: !peer.ipBlock,
                        value: peer.ipBlock && (
                          <>
                            {`cidr: ${peer.ipBlock.cidr}`}
                            {!!peer.ipBlock.except?.length &&
                              `, ${t('except: {{ cidrExceptions }}', {
                                cidrExceptions: peer.ipBlock.except.join(', '),
                              })}`}
                          </>
                        ),
                      },
                      {
                        name: t('namespaceSelector'),
                        hide: !peer.namespaceSelector,
                        value: prepareMatchLabelsAndExpressions(
                          peer.namespaceSelector?.matchLabels,
                          peer.namespaceSelector?.matchExpressions,
                          t('translation|All namespaces')
                        ),
                      },
                      {
                        name: t('podSelector'),
                        hide: !peer.podSelector,
                        value: prepareMatchLabelsAndExpressions(
                          peer.podSelector?.matchLabels,
                          peer.podSelector?.matchExpressions,
                          t('translation|All pods')
                        ),
                      },
                    ]}
                  />
                )}
                {peer.namespaceSelector && peer.podSelector && (
                  <Typography variant="body2" sx={{ mt: 1 }}>
                    {t('translation|Both selectors must match (AND).')}
                  </Typography>
                )}
              </Box>
            </Fragment>
          ))
        )}
      </Box>
    );
  }

  function Ingress(props: { ingress: NetworkPolicyIngressRule[]; isAffected: boolean }) {
    const { ingress, isAffected } = props;

    if (!isAffected || !ingress.length) {
      return (
        <SectionBox title={t('Ingress')}>
          <Typography>
            {isAffected
              ? t('translation|None (selected pods are isolated for ingress connectivity)')
              : t('translation|Not affecting ingress traffic')}
          </Typography>
        </SectionBox>
      );
    }

    return (
      <>
        {ingress.map((item, index) => (
          <SectionBox key={index} title={t('Ingress')}>
            <NameValueTable
              rows={[
                {
                  name: t('Ports'),
                  value: item.ports?.map((port, index) => <Port key={index} port={port} />),
                },
              ]}
            />
            <Peers peers={item.from} direction="from" />
          </SectionBox>
        ))}
      </>
    );
  }

  function Egress(props: { egress: NetworkPolicyEgressRule[]; isAffected: boolean }) {
    const { egress, isAffected } = props;

    if (!isAffected || !egress.length) {
      return (
        <SectionBox title={t('Egress')}>
          <Typography>
            {isAffected
              ? t('translation|None (selected pods are isolated for egress connectivity)')
              : t('translation|Not affecting egress traffic')}
          </Typography>
        </SectionBox>
      );
    }

    return (
      <>
        {egress.map((item, index) => (
          <SectionBox key={index} title={t('Egress')}>
            <NameValueTable
              rows={[
                {
                  name: t('Ports'),
                  value: item.ports?.map((port, index) => <Port key={index} port={port} />),
                },
              ]}
            />
            <Peers peers={item.to} direction="to" />
          </SectionBox>
        ))}
      </>
    );
  }

  return (
    <DetailsGrid
      resourceType={NetworkPolicy}
      name={name}
      namespace={namespace}
      cluster={cluster}
      withEvents
      extraInfo={item =>
        item && [
          {
            name: t('Pod Selector'),
            value: <PodSelector networkPolicy={item} />,
          },
          {
            name: t('Policy Types'),
            value: item.policyTypes.join(', '),
            hide: !item.policyTypes.length,
          },
        ]
      }
      extraSections={item =>
        item && [
          {
            id: 'networkpolicy-ingress',
            section: (
              <Ingress
                ingress={item.spec?.ingress ?? []}
                isAffected={isAffected(item, 'Ingress')}
              />
            ),
          },
          {
            id: 'networkpolicy-egress',
            section: (
              <Egress egress={item.spec?.egress ?? []} isAffected={isAffected(item, 'Egress')} />
            ),
          },
        ]
      }
    />
  );
}
