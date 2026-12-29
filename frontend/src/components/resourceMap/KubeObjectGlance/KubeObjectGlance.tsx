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

import { Icon } from '@iconify/react';
import { Box } from '@mui/system';
import { memo, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { KubeObject } from '../../../lib/k8s/cluster';
import ConfigMap from '../../../lib/k8s/configMap';
import Deployment from '../../../lib/k8s/deployment';
import Endpoints from '../../../lib/k8s/endpoints';
import Event, { KubeEvent } from '../../../lib/k8s/event';
import HPA from '../../../lib/k8s/hpa';
import Ingress from '../../../lib/k8s/ingress';
import Node from '../../../lib/k8s/node';
import Pod from '../../../lib/k8s/pod';
import ReplicaSet from '../../../lib/k8s/replicaSet';
import Secret from '../../../lib/k8s/secret';
import Service from '../../../lib/k8s/service';
import StatefulSet from '../../../lib/k8s/statefulSet';
import { DateLabel } from '../../common/Label';
import { LightTooltip } from '../../common/Tooltip';
import { ClusterNodeGlance } from './ClusterNodeGlance';
import { ConfigMapGlance } from './ConfigMapGlance';
import { DeploymentGlance } from './DeploymentGlance';
import { EndpointsGlance } from './EndpointsGlance';
import { HorizontalPodAutoscalerGlance } from './HorizontalPodAutoscalerGlance';
import { IngressGlance } from './IngressGlance';
import { PodGlance } from './PodGlance';
import { ReplicaSetGlance } from './ReplicaSetGlance';
import { SecretGlance } from './SecretGlance';
import { ServiceGlance } from './ServiceGlance';

/**
 * The API lists events roughly oldest first, so sort them newest first
 * before the glance cuts the list down. Events often share the same
 * second, so reverse first to keep those ties newest first too.
 */
function sortByLatest(events: Event[]) {
  const time = (event: Event) => new Date(event.lastOccurrence).getTime() || 0;
  return [...events].reverse().sort((a, b) => time(b) - time(a));
}

/**
 * Little Popup preview of a Kube object
 */
export const KubeObjectGlance = memo(({ resource }: { resource: KubeObject }) => {
  const { t } = useTranslation();
  const [events, setEvents] = useState<Event[]>([]);
  useEffect(() => {
    Event.objectEvents(resource).then(fetchedEvents =>
      setEvents(sortByLatest(fetchedEvents.map((event: KubeEvent) => new Event(event))))
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const sections = [];

  if (Pod.isClassOf(resource)) {
    sections.push(<PodGlance pod={resource} />);
  }

  if (Deployment.isClassOf(resource)) {
    sections.push(<DeploymentGlance deployment={resource} />);
  }

  if (Service.isClassOf(resource)) {
    sections.push(<ServiceGlance service={resource} />);
  }

  if (Endpoints.isClassOf(resource)) {
    sections.push(<EndpointsGlance endpoints={resource} />);
  }

  if (ReplicaSet.isClassOf(resource) || StatefulSet.isClassOf(resource)) {
    sections.push(<ReplicaSetGlance set={resource} />);
  }

  if (HPA.isClassOf(resource)) {
    sections.push(<HorizontalPodAutoscalerGlance hpa={resource} />);
  }

  if (Ingress.isClassOf(resource)) {
    sections.push(<IngressGlance ingress={resource} />);
  }

  if (ConfigMap.isClassOf(resource)) {
    sections.push(<ConfigMapGlance configMap={resource} />);
  }

  if (Secret.isClassOf(resource)) {
    sections.push(<SecretGlance secret={resource} />);
  }

  if (Node.isClassOf(resource)) {
    sections.push(<ClusterNodeGlance node={resource} />);
  }

  if (events.length > 0) {
    sections.push(
      <Box key="events" mt={2}>
        <Box display="flex" alignItems="center" gap={1} mb={1} fontSize={14}>
          <Icon icon="mdi:message-notification" />
          {t('glossary|Events')}
        </Box>
        {events.slice(0, 5).map(it => (
          <Box
            display="flex"
            gap={1}
            alignItems="center"
            mb={0.5}
            width="100%"
            key={it.message + it.lastOccurrence}
          >
            <LightTooltip title={it.message}>
              <Box
                whiteSpace="nowrap"
                overflow="hidden"
                textOverflow="ellipsis"
                mr="auto"
                maxWidth="300px"
              >
                {it.message}
              </Box>
            </LightTooltip>
            <DateLabel date={it.lastOccurrence} format="mini" />
          </Box>
        ))}
      </Box>
    );
  }

  return sections;
});
