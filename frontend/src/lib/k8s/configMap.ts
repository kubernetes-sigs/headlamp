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

import type { StringDict } from './cluster';
import { KubeObject, type KubeObjectInterface } from './KubeObject';

export interface KubeConfigMap extends KubeObjectInterface {
  binaryData?: StringDict;
  data?: StringDict;
  /** When true, data and binaryData can't be changed, only the whole ConfigMap deleted. */
  immutable?: boolean;
}

class ConfigMap extends KubeObject<KubeConfigMap> {
  static kind = 'ConfigMap';
  static apiName = 'configmaps';
  static apiVersion = 'v1';
  static isNamespaced = true;

  get binaryData() {
    return this.jsonData.binaryData;
  }

  get data() {
    return this.jsonData.data;
  }

  /** Whether the data can't be changed (only the whole ConfigMap can be deleted). */
  get immutable() {
    return !!this.jsonData.immutable;
  }
}

export default ConfigMap;
