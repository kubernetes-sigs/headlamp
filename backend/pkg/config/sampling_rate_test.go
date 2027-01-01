/*
Copyright 2026 The Kubernetes Authors.

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
*/

package config

import (
	"math"
	"testing"
)

func TestValidateSamplingRate(t *testing.T) {
	valid := []float64{0, 0.5, 1}
	for _, rate := range valid {
		if err := validateSamplingRate(rate); err != nil {
			t.Errorf("validateSamplingRate(%v) = %v, want nil", rate, err)
		}
	}

	invalid := []float64{-0.1, 1.1, math.NaN(), math.Inf(1), math.Inf(-1)}
	for _, rate := range invalid {
		if err := validateSamplingRate(rate); err == nil {
			t.Errorf("validateSamplingRate(%v) = nil, want error", rate)
		}
	}
}
