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

/*
 * Declare asset and environment types matching the plugin build configuration.
 */

interface ImportMetaEnv {
  /** Whether the bundler is running in development mode. */
  readonly DEV: boolean;
  /** Build environment set by the plugin command. */
  readonly NODE_ENV: string;
  /** Public environment values explicitly injected by the plugin command. */
  readonly [key: string]: any;
}

interface ImportMeta {
  /** Values injected by the plugin bundler. */
  readonly env: ImportMetaEnv;
  /** Resolve modules matching a build-time glob. */
  glob<T = unknown>(
    glob: string | string[],
    options?: { eager?: boolean; import?: string; query?: string | Record<string, unknown> }
  ): Record<string, T>;
}

declare const rs: typeof import('@rstest/core').rs;
/** SDK-owned test runtime shared with generated plugin tests. */
declare const testRunner: typeof import('@rstest/core').rs;
type Mock<T extends (...args: any[]) => any = (...args: any[]) => any> =
  import('@rstest/core').Mock<T>;
type Mocked<T> = import('@rstest/core').Mocked<T>;
type MockInstance<T extends (...args: any[]) => any = (...args: any[]) => any> =
  import('@rstest/core').MockInstance<T>;

declare module '*.svg' {
  import * as React from 'react';
  type SvgComponentProps = React.SVGAttributes<SVGElement> & {
    /** Optional accessible title inserted by SVGR. */
    title?: string;
    /** Optional ID for the generated SVG title. */
    titleId?: string;
  };
  const content: React.FunctionComponent<SvgComponentProps>;
  export default content;
}

declare module '*.svg?react' {
  import * as React from 'react';
  type SvgComponentProps = React.SVGAttributes<SVGElement> & {
    /** Optional accessible title inserted by SVGR. */
    title?: string;
    /** Optional ID for the generated SVG title. */
    titleId?: string;
  };
  const content: React.FunctionComponent<SvgComponentProps>;
  export default content;
}

declare module '*?url' {
  const url: string;
  export default url;
}

declare module '*.css';
