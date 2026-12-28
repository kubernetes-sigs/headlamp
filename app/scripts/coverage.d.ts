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
