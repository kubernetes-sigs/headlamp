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

package serviceproxy

import (
	"net/url"
	"testing"
)

func TestSameServiceOrigin(t *testing.T) {
	tests := []struct {
		name   string
		origin string
		target string
		want   bool
	}{
		{"explicit HTTP default", "http://web.default:80/start", "http://WEB.default/ready", true},
		{"implicit HTTP default", "http://web.default/start", "http://web.default:80/ready", true},
		{"explicit HTTPS default", "https://web.default:443/start", "https://web.default/ready", true},
		{"implicit HTTPS default", "https://web.default/start", "https://web.default:443/ready", true},
		{"explicit IPv6 default", "http://[::1]:80/start", "http://[::1]/ready", true},
		{"same non-default port", "http://web.default:8080/start", "http://web.default:8080/ready", true},
		{"different port", "http://web.default:8080/start", "http://web.default/ready", false},
		{"different scheme", "https://web.default:443/start", "http://web.default:443/ready", false},
		{"different hostname", "http://web.default:80/start", "http://other.default/ready", false},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			origin, err := url.Parse(tt.origin)
			if err != nil {
				t.Fatal(err)
			}

			target, err := url.Parse(tt.target)
			if err != nil {
				t.Fatal(err)
			}

			if got := sameServiceOrigin(origin, target); got != tt.want {
				t.Errorf("sameServiceOrigin(%s, %s) = %t, want %t", origin, target, got, tt.want)
			}
		})
	}
}
