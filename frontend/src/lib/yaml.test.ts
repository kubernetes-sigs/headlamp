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

import { parseKubernetesYamlDocument, parseKubernetesYamlDocuments } from './yaml';

describe('parseKubernetesYamlDocuments', () => {
  it('parses kubectl-compatible scalars including YAML 1.2 octals', () => {
    const [parsed] = parseKubernetesYamlDocuments(`
defaultMode: 0400
readWriteMode: 0644
yaml12Mode: 0o644
signedYaml12Mode: +0o644
separatedYaml12Mode: 0o6_44
negativeYaml12Mode: -0o644
hexValue: 0x1F
releaseDate: 2024-01-15
releaseTimestamp: 2024-01-15T10:20:30Z
timeString: 12:34:56
fractionalTimeString: 12:34:56.78
yesValue: yes
noValue: no
onValue: on
offValue: off
quotedMode: "0400"
`);

    expect(parsed).toEqual({
      defaultMode: 256,
      readWriteMode: 420,
      yaml12Mode: 420,
      signedYaml12Mode: 420,
      separatedYaml12Mode: 420,
      negativeYaml12Mode: -420,
      hexValue: 31,
      releaseDate: '2024-01-15',
      releaseTimestamp: '2024-01-15T10:20:30Z',
      timeString: '12:34:56',
      fractionalTimeString: '12:34:56.78',
      yesValue: true,
      noValue: false,
      onValue: true,
      offValue: false,
      quotedMode: '0400',
    });
  });

  it('keeps dot and exponent strings while parsing valid floats', () => {
    const [parsed] = parseKubernetesYamlDocuments(`
path: .
code: e10
fraction: 1.5
exponent: 1e3
leadingDot: .5
positiveInfinity: .inf
notANumber: .nan
`);

    expect(parsed).toEqual({
      path: '.',
      code: 'e10',
      fraction: 1.5,
      exponent: 1000,
      leadingDot: 0.5,
      positiveInfinity: Infinity,
      notANumber: NaN,
    });
  });

  it('keeps invalid octal literals as strings', () => {
    const [parsed] = parseKubernetesYamlDocuments(`
invalidDigit: 0o678
invalidOnlyDigit: 0o8
signedInvalidDigit: +0o678
negativeInvalidDigit: -0o8
`);

    expect(parsed).toEqual({
      invalidDigit: '0o678',
      invalidOnlyDigit: '0o8',
      signedInvalidDigit: '+0o678',
      negativeInvalidDigit: '-0o8',
    });
  });

  it('keeps leading-underscore numeric-looking values as strings', () => {
    const [parsed] = parseKubernetesYamlDocuments(`
leadingUnderscoreFloat: _1.5
leadingUnderscoreExponent: _1e3
leadingUnderscoreTrailingDot: _1.
dotUnderscore: ._5
trailingUnderscore: .5_
signedUnderscoreFloat: +_1.5
underscoreBetweenDigits: .5_5
`);

    expect(parsed).toEqual({
      leadingUnderscoreFloat: '_1.5',
      leadingUnderscoreExponent: '_1e3',
      leadingUnderscoreTrailingDot: '_1.',
      dotUnderscore: '._5',
      trailingUnderscore: '.5_',
      signedUnderscoreFloat: 1.5,
      underscoreBetweenDigits: 0.55,
    });
  });

  it('parses every document in a multi-document stream', () => {
    const parsed = parseKubernetesYamlDocuments(
      'kind: Secret\n---\n# empty document\n---\nkind: ConfigMap\n'
    );

    expect(parsed).toEqual([{ kind: 'Secret' }, null, { kind: 'ConfigMap' }]);
  });

  it('throws syntax errors with an editor marker position', () => {
    let error: any;
    try {
      parseKubernetesYamlDocuments('kind: Pod\nmetadata:\n  name: [web');
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain('line 3, column 13');
    expect(error.reason).toBe(error.message);
    expect(error.mark).toEqual({ line: 2, column: 12 });
  });
});

describe('parseKubernetesYamlDocument', () => {
  it('parses a single YAML document', () => {
    expect(parseKubernetesYamlDocument('kind: Pod\ndefaultMode: 0400')).toEqual({
      kind: 'Pod',
      defaultMode: 256,
    });
  });

  it('rejects streams with more than one document', () => {
    expect(() => parseKubernetesYamlDocument('kind: Pod\n---\nkind: Service')).toThrow(
      'Expected a single document in the stream, but found more'
    );
  });
});
