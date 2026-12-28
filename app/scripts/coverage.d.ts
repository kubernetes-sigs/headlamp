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

/**
 * Instruments CommonJS source for the desktop coverage provider.
 *
 * @param source - Source text to instrument.
 * @param filename - Source filename used for coverage metadata.
 * @returns Instrumented source text.
 */
export function instrumentCode(source: string, filename: string): Promise<string>;
/**
 * Combines unit and raw coverage data into the requested report directory.
 *
 * @param unitFile - Unit-test coverage input file.
 * @param rawDirectory - Directory containing raw coverage data.
 * @param reportDirectory - Destination for merged coverage reports.
 * @returns Details produced by the coverage merge implementation.
 */
export function mergeCoverage(
  unitFile: string,
  rawDirectory: string,
  reportDirectory: string
): Promise<unknown>;
/**
 * Creates the desktop build coverage plugin.
 *
 * @returns Coverage plugin consumed by the desktop build.
 */
export function createCoveragePlugin(): unknown;
