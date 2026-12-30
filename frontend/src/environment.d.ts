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

interface ImportMetaEnv {
  /** Whether the application is running in development mode. */
  readonly DEV: boolean;
  /** Build environment set by Rsbuild. */
  readonly NODE_ENV: string;
  /** Public environment values explicitly injected at build time. */
  readonly [key: string]: any;
}

interface ImportMeta {
  /** Environment values available to the frontend bundle. */
  readonly env: ImportMetaEnv;
  /** Resolve modules matching an eager or lazy source glob. */
  glob<T = unknown>(
    glob: string | string[],
    options?: { eager?: boolean; import?: string; query?: string | Record<string, unknown> }
  ): Record<string, T>;
}

declare module '*.svg' {
  const url: string;
  export default url;
}

declare module '*.svg?react' {
  import type { FunctionComponent, SVGAttributes } from 'react';
  type SvgComponentProps = SVGAttributes<SVGElement> & {
    /** Optional accessible title inserted by SVGR. */
    title?: string;
    /** Optional ID for the generated SVG title. */
    titleId?: string;
  };
  const component: FunctionComponent<SvgComponentProps>;
  export default component;
}

declare module '*?url' {
  const url: string;
  export default url;
}

declare module '*.css';
