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

import MutatingWebhookConfiguration from './mutatingWebhookConfiguration';
import ValidatingWebhookConfiguration from './validatingWebhookConfiguration';

// The drafts do not need the UI's age formatter and its resource import cycle.
vi.mock('../util', () => ({ timeAgo: vi.fn() }));

describe.each([
  { name: 'MutatingWebhookConfiguration', Resource: MutatingWebhookConfiguration },
  { name: 'ValidatingWebhookConfiguration', Resource: ValidatingWebhookConfiguration },
])('$name creation defaults', ({ Resource }) => {
  it('leaves sideEffects to the user, since a wrong guess lets dry runs cause real changes', () => {
    const [webhook] = Resource.getBaseObject().webhooks;
    expect(webhook).not.toHaveProperty('sideEffects');
  });

  it('lists an admission review version, since an empty list is rejected', () => {
    const [webhook] = Resource.getBaseObject().webhooks;
    expect(webhook.admissionReviewVersions).toEqual(['v1']);
  });
});
