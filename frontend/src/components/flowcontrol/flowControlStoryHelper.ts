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

import { http, HttpResponse } from 'msw';
import { API_BASE } from '../../test';

const notFound = () => new HttpResponse(null, { status: 404 });

export const flowControlBetaNotFoundHandlers = ['v1beta1', 'v1beta2', 'v1beta3'].flatMap(version =>
  ['flowschemas', 'prioritylevelconfigurations'].flatMap(resource => {
    const collection = `${API_BASE}/clusters/main/apis/flowcontrol.apiserver.k8s.io/${version}/${resource}`;
    return [http.get(collection, notFound), http.get(`${collection}/:name`, notFound)];
  })
);
