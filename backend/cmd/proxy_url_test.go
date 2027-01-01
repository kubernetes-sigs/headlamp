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

package main

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gobwas/glob"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/headlampconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestCompileProxyURLPatternsInvalidPattern(t *testing.T) {
	_, err := compileProxyURLPatterns([]string{"["})

	require.Error(t, err)
}

func TestCompileProxyURLPathQuestionStarsInAlternatives(t *testing.T) {
	for _, test := range []struct {
		pattern string
		want    string
	}{
		{"/{item?*,index}", "/{item[!/]*,index}"},
		{
			"/{item{draft?*,final},index}/page",
			"/{itemdraft[!/]*,itemfinal,index}/page",
		},
		{`/{item\?*,index?*}`, `/{item\?*,index[!/]*}`},
		{"/{item[?]*,index?*suffix}", "/{item[?]*,index?*suffix}"},
	} {
		matchers, err := compileProxyURLParts(proxyURLParts{
			scheme: "https", authority: "example.test", path: test.pattern,
		})
		require.NoError(t, err, test.pattern)
		require.Len(t, matchers, 1, test.pattern)
		assert.Equal(t, test.want, matchers[0].pathPattern)
	}
}

func TestProxyURLTerminalWildcardFormsPreserveQueryBoundary(t *testing.T) {
	for _, pattern := range []string{
		"https://example.com/api?**",
		"https://example.com/api?{*}",
		"https://example.com/api?*{,x}",
		"https://example.com/api{?}*",
		"https://example.com/api{{?}}*",
	} {
		for _, test := range []struct {
			name    string
			target  string
			allowed bool
		}{
			{
				name:    "query",
				target:  "https://example.com/api?tenant=trusted",
				allowed: true,
			},
			{
				name:    "path character",
				target:  "https://example.com/apiXtenant=trusted",
				allowed: true,
			},
			{
				name:   "path boundary",
				target: "https://example.com/api/admin",
			},
		} {
			t.Run(pattern+"/"+test.name, func(t *testing.T) {
				matchers, err := compileProxyURLPatterns([]string{pattern})
				require.NoError(t, err)

				allowed, err := proxyURLMatchersAllow(matchers, test.target)
				require.NoError(t, err)
				assert.Equal(t, test.allowed, allowed)
			})
		}
	}
}

func TestProxyURLQuestionWithoutWildcardKeepsCompactBraces(t *testing.T) {
	pattern := "https://example.com/" +
		strings.Repeat("{a,b}", 12) + "/v?/tail"

	matchers, err := compileProxyURLPatterns([]string{pattern})
	require.NoError(t, err)
	require.Len(t, matchers, 1)
	assert.Contains(t, matchers[0].pathPattern, strings.Repeat("{a,b}", 12))

	allowed, err := proxyURLMatchersAllow(
		matchers,
		"https://example.com/"+strings.Repeat("a", 12)+"/v1/tail",
	)
	require.NoError(t, err)
	assert.True(t, allowed)
}

func TestProxyURLQuestionClassRemainsLiteral(t *testing.T) {
	matchers, err := compileProxyURLPatterns([]string{
		"https://example.com/api/[a?*/]*",
	})
	require.NoError(t, err)

	allowed, err := proxyURLMatchersAllow(
		matchers, "https://example.com/api/a",
	)
	require.NoError(t, err)
	assert.True(t, allowed)
}

func TestProxyURLTerminalWildcardPreservesLiteralSibling(t *testing.T) {
	for _, test := range []struct {
		pattern string
		allowed []string
		denied  string
	}{
		{
			pattern: "https://example.com/api?{*,admin}",
			allowed: []string{
				"https://example.com/api?tenant=trusted",
				"https://example.com/apiXtenant=trusted",
				"https://example.com/api/admin",
			},
			denied: "https://example.com/api/private",
		},
		{
			pattern: "https://example.com/api?{*,admin}*",
			allowed: []string{
				"https://example.com/api/admin",
			},
			denied: "https://example.com/api/private",
		},
		{
			pattern: "https://example.com/api?{x,y}{*,admin}",
			allowed: []string{
				"https://example.com/api/xadmin",
				"https://example.com/api/yadmin",
			},
		},
		{
			pattern: "https://example.com/api?{{*},{admin}}",
			allowed: []string{
				"https://example.com/api/admin",
			},
			denied: "https://example.com/api/private",
		},
	} {
		matchers, err := compileProxyURLPatterns([]string{test.pattern})
		require.NoError(t, err)

		for _, target := range test.allowed {
			allowed, err := proxyURLMatchersAllow(matchers, target)
			require.NoError(t, err)
			assert.True(t, allowed, target)
		}

		if test.denied != "" {
			allowed, err := proxyURLMatchersAllow(matchers, test.denied)
			require.NoError(t, err)
			assert.False(t, allowed, test.denied)
		}
	}
}

func TestProxyURLBraceQuerySeparatorsAreBranchSpecific(t *testing.T) {
	for _, delimiter := range []string{"[?]", `\?`} {
		for _, segment := range []string{"v", "api"} {
			pattern := "https://example.com/" + segment + "?{a=,b}prod" +
				delimiter + "tenant=trusted"

			matchers, err := compileProxyURLPatterns([]string{pattern})
			require.NoError(t, err, pattern)

			for _, target := range []string{
				"https://example.com/" + segment + "?a=prod?tenant=trusted",
				"https://example.com/" + segment + "Xbprod?tenant=trusted",
			} {
				allowed, err := proxyURLMatchersAllow(matchers, target)
				require.NoError(t, err)
				assert.True(t, allowed, target)
			}

			for _, target := range []string{
				"https://example.com/" + segment + "?bprod?tenant=trusted",
				"https://example.com/" + segment + "?prod?tenant=trusted",
			} {
				allowed, err := proxyURLMatchersAllow(matchers, target)
				require.NoError(t, err)
				assert.False(t, allowed, target)
			}
		}
	}
}

func TestProxyURLBraceQuerySeparatorsRecheckSelectedBranches(t *testing.T) {
	for _, delimiter := range []string{"[?]", `\?`} {
		pattern := "https://example.com/api{v?,health}{a=,b}prod" +
			delimiter + "tenant=trusted"

		matchers, err := compileProxyURLPatterns([]string{pattern})
		require.NoError(t, err, pattern)

		for _, target := range []string{
			"https://example.com/apiv?a=prod?tenant=trusted",
			"https://example.com/apivXbprod?tenant=trusted",
			"https://example.com/apihealthbprod?tenant=trusted",
		} {
			allowed, err := proxyURLMatchersAllow(matchers, target)
			require.NoError(t, err)
			assert.True(t, allowed, target)
		}

		allowed, err := proxyURLMatchersAllow(
			matchers,
			"https://example.com/apiv?bprod?tenant=trusted",
		)
		require.NoError(t, err)
		assert.False(t, allowed)
	}
}

func proxyURLMatchersAllow(matchers []proxyURLMatcher, target string) (bool, error) {
	config := &HeadlampConfig{compiledProxyURLs: matchers}

	return config.proxyURLAllowed(target)
}

func TestProxyURLExplicitQueryDelimiterUsesStructuralEquals(t *testing.T) {
	for _, delimiter := range []string{"[?]", `\?`} {
		for _, prefix := range []string{"key[=]value", `key\=value`} {
			tail := prefix + delimiter + "option=value"
			assert.True(t, proxyURLHasAmbiguousExplicitDelimiter(tail, tail), tail)
		}

		tail := "key=value" + delimiter + "option"
		assert.False(t, proxyURLHasAmbiguousExplicitDelimiter(tail, tail), tail)
	}
}

func TestCompileProxyURLPatternsRejectsNonASCIIHostClasses(t *testing.T) {
	_, err := compileProxyURLPatterns([]string{"https://[ü]ber.example/*"})

	require.Error(t, err)
	assert.Contains(t, err.Error(), "character classes")
}

func TestCompileProxyURLPatternsRejectsUnmatchedHostClass(t *testing.T) {
	_, err := compileProxyURLPatterns([]string{"https://example.com["})

	require.Error(t, err)
	assert.Contains(t, err.Error(), "compiling proxy URL pattern")
}

func TestCompileProxyURLPatternsRejectsPatternsWithoutHost(t *testing.T) {
	for _, pattern := range []string{
		"example.com/path",
		"/just/a/path",
		"artifacthub.io",
		"http://:8080/*",
		"http://:*/*",
	} {
		_, err := compileProxyURLPatterns([]string{pattern})

		require.Error(t, err, "pattern %q should be rejected", pattern)
		assert.Contains(t, err.Error(), "compiling proxy URL pattern")
	}
}

// TestCompileProxyURLPatternsRejectsMalformedEntries checks that a mistake in any
// part of an entry is reported with that entry, and that the valid entries are not
// used without it.
func TestCompileProxyURLPatternsRejectsMalformedEntries(t *testing.T) {
	for _, test := range []struct{ name, pattern, want string }{
		{"scheme", "http[]://example.com/*", ""},
		{"user", "https://user[]@example.com/*", ""},
		{"host", "https://example[].com/*", ""},
		{"port", "https://example.com:[]/*", ""},
		{"path", "https://example.com/[]", ""},
		{"query", "https://example.com/api?tenant=[]", ""},
		{"escaped non-ASCII character", `https://example.com/\é`, "escaped non-ASCII glob literals are unsupported"},
		{"no host after the scheme", "https:", "pattern has no host"},
		{"no host after the user", "https://user@/*", "pattern has no host"},
		{"no host before the path", "https:///api", "no valid component interpretation"},
		{"unclosed IPv6 address", `http://\[::1/*`, "no valid component interpretation"},
		{
			"ambiguous user after a question mark", `https://example.com?token=x\@other.example/*`,
			"ambiguous '?' after proxy URL host",
		},
		{
			"ambiguous question mark in a host alternative", "https://{api,db?*}.example.com/*",
			"ambiguous '?' after proxy URL host",
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			matchers, err := compileProxyURLPatterns([]string{"https://valid.example.com/*", test.pattern})

			require.ErrorContains(t, err, fmt.Sprintf("compiling proxy URL pattern %q", test.pattern))
			require.ErrorContains(t, err, test.want)
			assert.Nil(t, matchers)
		})
	}
}

// proxyURLAlternatives returns a brace group with count numbered alternatives.
func proxyURLAlternatives(format string, count int) string {
	alternatives := make([]string, count)
	for index := range alternatives {
		alternatives[index] = fmt.Sprintf(format, index)
	}

	return "{" + strings.Join(alternatives, ",") + "}"
}

// TestCompileProxyURLPatternsAlternativeLimits checks that an entry with too many
// alternatives is rejected, and that an entry at the limit works in full.
func TestCompileProxyURLPatternsAlternativeLimits(t *testing.T) {
	for _, test := range []struct{ name, pattern, want string }{
		{
			"hosts", "https://" + proxyURLAlternatives("h%d", maxProxyURLHostAlternatives+1) + ".example.com/*",
			"host expands beyond 256 alternatives",
		},
		{
			"URLs", proxyURLAlternatives("https://h%d.example.com", maxProxyURLCrossComponentAlternatives+1) + "/*",
			"expand beyond 256 patterns",
		},
		{
			"queries with fragments", "https://example.com/api{?a=1,?b=2,x}" + strings.Repeat("{#a,#b}", 7),
			"expand beyond 256 patterns",
		},
		{
			"path combinations", "https://example.com/{a" + strings.Repeat("{0,1}", 16) + ",b" +
				strings.Repeat("{0,1}", 16) + "}", "path expands beyond 65536 alternatives",
		},
		{
			"nested path alternatives", "https://example.com/{a" +
				proxyURLAlternatives("%04d", maxProxyURLPathCorrelationSteps/2+1) + ",b}/*", "correlation steps",
		},
	} {
		t.Run("too many "+test.name, func(t *testing.T) {
			_, err := compileProxyURLPatterns([]string{test.pattern})
			require.ErrorContains(t, err, test.want)
		})
	}

	for _, test := range []struct{ name, pattern, allowed, denied string }{
		{
			"hosts", "https://" + proxyURLAlternatives("h%d", maxProxyURLHostAlternatives) + ".example.com/*",
			"https://h255.example.com/api", "https://h256.example.com/api",
		},
		{
			"paths", "https://example.com/" + proxyURLAlternatives("p%04d", maxProxyURLPathCorrelationSteps/2) + "/*",
			"https://example.com/p2047/api?view=all", "https://example.com/p2048/api?view=all",
		},
	} {
		t.Run("most "+test.name, func(t *testing.T) {
			matchers, err := compileProxyURLPatterns([]string{test.pattern})
			require.NoError(t, err)

			allowed, err := proxyURLMatchersAllow(matchers, test.allowed)
			require.NoError(t, err)
			assert.True(t, allowed, test.allowed)

			allowed, err = proxyURLMatchersAllow(matchers, test.denied)
			require.NoError(t, err)
			assert.False(t, allowed, test.denied)
		})
	}
}

// TestProxyURLAllowedKeepsLiteralAuthority checks that escaped and encoded characters in
// the user and host of an entry stand for themselves, so that they do not allow the
// credentials or requests of another user or host.
func TestProxyURLAllowedKeepsLiteralAuthority(t *testing.T) {
	for _, test := range []struct {
		name, pattern   string
		allowed, denied []string
	}{
		{
			name: "escaped star in the user", pattern: `https://team\*@example.com/*`,
			denied: []string{"https://team-a@example.com/api", "https://team@example.com/api"},
		},
		{
			name: "encoded delimiter in the user", pattern: "https://team%40corp@example.com/*",
			allowed: []string{"https://team%40corp@example.com/api"},
			denied:  []string{"https://team@example.com/api", "https://team@corp.example.com/api"},
		},
		{
			name: "escaped star at the end of the host", pattern: `https://internal\*/*`,
			allowed: []string{"https://internal*/api"},
			denied:  []string{"https://internal*:8443/api", "https://internal.example.com/api"},
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			matchers, err := compileProxyURLPatterns([]string{test.pattern})
			require.NoError(t, err)

			for _, target := range slices.Concat(test.allowed, test.denied) {
				allowed, err := proxyURLMatchersAllow(matchers, target)
				require.NoError(t, err, target)
				assert.Equal(t, slices.Contains(test.allowed, target), allowed, target)
			}
		})
	}
}

func TestCompileProxyURLPatternsAcceptsNetworkPathReference(t *testing.T) {
	_, err := compileProxyURLPatterns([]string{"//example.com/path"})
	require.NoError(t, err)
}

func TestCompileProxyURLPatternsLimitsHostAlternatives(t *testing.T) {
	_, err := compileProxyURLPatterns([]string{
		"https://{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}.example.com/*",
	})

	require.Error(t, err)
	assert.Contains(t, err.Error(), "alternatives")
}

func TestCompileProxyURLPatternsLimitsHostAlternativesAfterSchemeAlternatives(t *testing.T) {
	_, err := compileProxyURLPatterns([]string{
		"{http,https}://{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}.example.com/*",
	})

	require.Error(t, err)
	assert.Contains(t, err.Error(), "host expands beyond")
}

func TestCompileProxyURLPatternsLimitsWildcardPathBeforeAnalysis(t *testing.T) {
	scheme, path, query, pathPattern, pathCache, err := compileProxyURLPathGlobs(
		"https",
		"/api?{*,*}"+strings.Repeat("{a,b}", 17)+"x",
		"",
		false,
	)

	require.Error(t, err)
	assert.Contains(t, err.Error(), "path expands beyond")
	assert.Nil(t, scheme)
	assert.Nil(t, path)
	assert.Nil(t, query)
	assert.Empty(t, pathPattern)
	assert.Nil(t, pathCache)
}

func TestCompileProxyURLPatternsRejectsPartialResourceLimit(t *testing.T) {
	_, err := compileProxyURLPatterns([]string{
		"https://example.com/{" +
			strings.Repeat("{a,b}", 12) +
			"/v?*/tail,index}",
	})

	require.Error(t, err)
	assert.Contains(t, err.Error(), "correlation steps")
}

func TestCompileProxyURLPatternsRejectsPartialOverlapLimit(t *testing.T) {
	_, err := compileProxyURLPatterns([]string{
		"https://example.com/[a#]" +
			strings.Repeat("{a*,*}", 12) +
			"/required",
	})

	require.Error(t, err)
	assert.Contains(t, err.Error(), "expand beyond")
}

func TestProxyURLExplicitFragmentDelimiterPrecedesLaterQuery(t *testing.T) {
	for _, delimiter := range []string{`\#`, "[#]"} {
		pattern := "https://example.com" + delimiter + "view?tab=overview"
		matchers, err := compileProxyURLPatterns([]string{pattern})
		require.NoError(t, err, pattern)

		allowed, err := proxyURLMatchersAllow(
			matchers, "https://example.com#view?tab=overview",
		)
		require.NoError(t, err)
		assert.True(t, allowed, pattern)
	}
}

func TestCompileProxyURLPatternsKeepsPathAlternativesCompact(t *testing.T) {
	matchers, err := compileProxyURLPatterns([]string{
		"https://example.com/" + strings.Repeat("{a/b,c}", 16),
	})

	require.NoError(t, err)
	assert.Len(t, matchers, 1)
}

func TestCompileProxyURLPatternsExpandsAmbiguousPathAlternativesLinearly(t *testing.T) {
	matchers, err := compileProxyURLPatterns([]string{
		"https://example.com/" + strings.Repeat("{a?x,b}", 9),
	})

	require.NoError(t, err)
	assert.LessOrEqual(t, len(matchers), 64)
}

func TestProxyURLPathQueryKeepsLateBroadBraceAlternative(t *testing.T) {
	groups := 13
	literal := strings.Repeat("a", groups)
	_, err := compileProxyURLPatterns([]string{
		"https://example.com/" +
			strings.Repeat("{a*,*}", groups) + literal + "/*",
	})

	require.Error(t, err)
	assert.Contains(t, err.Error(), "overlapping path alternatives")
}

func TestProxyURLPathQueryKeepsLateCharacterClassAlternative(t *testing.T) {
	groups := 12
	_, err := compileProxyURLPatterns([]string{
		"https://example.com/" +
			strings.Repeat("{aa*,[a-z]*}", groups) +
			strings.Repeat("a", groups*2) + "/*",
	})

	require.Error(t, err)
	assert.Contains(t, err.Error(), "overlapping path alternatives")
}

func TestProxyURLPathQueryRejectsHighExpansionWildcardLiteralOverlap(t *testing.T) {
	for _, pattern := range []string{
		"https://example.com/" +
			strings.Repeat("{[a-z][a-z]*,a}", 12) +
			strings.Repeat("a", 24) + "/*",
		"https://example.com/" +
			strings.Repeat("{[a-z][a-z]*,[a-z]*}", 12) +
			strings.Repeat("a", 24) + "/*",
		"https://example.com/" +
			strings.Repeat("{a,aa}", 12) + "/*",
		"https://example.com/" +
			strings.Repeat("{a,aa}", 11) +
			strings.Repeat("a", 22) + "/*",
		"https://example.com/" +
			strings.Repeat("{a,aa}", 10) +
			"{a}{a}" +
			strings.Repeat("a", 20) + "/*",
		"https://example.com/" +
			strings.Repeat("{a*,*}", 11) +
			strings.Repeat("a", 11) + "/*",
		"https://example.com/*" +
			strings.Repeat("{a,b}", 11) + "/fixed/*",
		"https://example.com/" +
			strings.Repeat("{,a}", 12) + "/*",
		"https://example.com/" +
			strings.Repeat("{[a],aa}", 12) + "/*",
	} {
		_, err := compileProxyURLPatterns([]string{pattern})

		require.Error(t, err)
		assert.Contains(t, err.Error(), "overlapping path alternatives")
	}
}

func TestProxyURLPathQueryRejectsExcessiveCorrelationBudgets(t *testing.T) {
	alternatives := make([]string, maxProxyURLPathCorrelationSteps)
	for index := range alternatives {
		alternatives[index] = fmt.Sprintf("%04d", index)
	}

	_, err := compileProxyURLPatterns([]string{
		"https://example.com/{" + strings.Join(alternatives, ",") + "}/*",
	})

	require.Error(t, err)
	assert.Contains(t, err.Error(), "correlation steps")

	_, err = compileProxyURLPatterns([]string{
		"https://example.com/{api,metrics}/{" +
			strings.Join(alternatives[:maxProxyURLPathCorrelationSteps-2], ",") +
			"}/*",
	})

	require.Error(t, err)
	assert.Contains(t, err.Error(), "correlation steps")

	_, err = compileProxyURLPatterns([]string{
		"https://example.com/" +
			strings.Repeat("{a}", maxProxyURLPathCorrelationSteps) + "/*",
	})

	require.Error(t, err)
	assert.Contains(t, err.Error(), "correlation steps")

	_, err = compileProxyURLPatterns([]string{
		"https://example.com/" +
			strings.Repeat("{a}", maxProxyURLPathCorrelationSteps-2) +
			"{b,c}/*",
	})

	require.Error(t, err)
	assert.Contains(t, err.Error(), "correlation steps")
}

func TestProxyURLPathQueryAcceptsOverlappingAlternativesWithinLimit(t *testing.T) {
	config := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				ProxyURLs: []string{
					"https://example.com/{api*,metrics*}/*",
				},
			},
		},
	}

	allowed, err := config.proxyURLAllowed(
		"https://example.com/api/v1?watch=true",
	)
	require.NoError(t, err)
	assert.True(t, allowed)
}

func TestProxyURLPathQueryBoundsRejectedCompleteGlob(t *testing.T) {
	pattern := "https://example.com/" +
		strings.Repeat("{*,a*}", 10) + "private"
	config := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{ProxyURLs: []string{pattern}},
		},
	}

	allowed, err := config.proxyURLAllowed(
		"https://example.com/" + strings.Repeat("a", 10) + "private?x=1",
	)
	require.NoError(t, err)
	assert.False(t, allowed)
	require.Len(t, config.compiledProxyURLs, 1)
	assert.LessOrEqual(
		t,
		config.compiledProxyURLs[0].pathGlobCache.Len(),
		maxProxyURLPathGlobCacheEntries,
	)
}

func TestProxyURLPathQueryBoundsExhaustiveBranchCorrelation(t *testing.T) {
	pattern := "https://example.com/" +
		strings.Repeat("{*,a*}", 9) + "{*public,*private}"
	config := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				ProxyURLs: []string{pattern, "https://example.com/*"},
			},
		},
	}

	allowed, err := config.proxyURLAllowed(
		"https://example.com/" + strings.Repeat("a", 9) + "public?private",
	)
	require.NoError(t, err)
	assert.True(t, allowed)
	require.Len(t, config.compiledProxyURLs, 2)
	assert.LessOrEqual(
		t,
		config.compiledProxyURLs[0].pathGlobCache.Len(),
		maxProxyURLPathGlobCacheEntries,
	)
}

func TestProxyURLPathQueryCacheSaturationKeepsAuthorizationAvailable(t *testing.T) {
	groups := 12
	pattern := "https://example.com/" +
		strings.Repeat("{a,b}", groups) + "/*"
	config := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				ProxyURLs: []string{pattern},
			},
		},
	}

	pathFor := func(value int) string {
		path := strings.Builder{}

		for bit := groups - 1; bit >= 0; bit-- {
			if value&(1<<bit) == 0 {
				path.WriteByte('a')
			} else {
				path.WriteByte('b')
			}
		}

		return path.String()
	}

	visited := 0
	for ; visited < 1<<groups; visited++ {
		allowed, err := config.proxyURLAllowed(
			"https://example.com/" + pathFor(visited) + "/item?view=all",
		)
		require.NoError(t, err)
		require.True(t, allowed)

		if config.compiledProxyURLs[0].pathGlobCache.Len() ==
			maxProxyURLPathGlobCacheEntries {
			break
		}
	}

	require.Equal(t, maxProxyURLPathGlobCacheEntries,
		config.compiledProxyURLs[0].pathGlobCache.Len())
	allowed, err := config.proxyURLAllowed(
		"https://example.com/" + pathFor(visited+1) + "/item?view=all",
	)
	require.NoError(t, err)
	assert.True(t, allowed)
}

func TestCompileProxyURLPatternsExpandsConcatenatedQueryAlternatives(t *testing.T) {
	config := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				ProxyURLs: []string{"https://example.com/{a?b,c}{d?e,f}"},
			},
		},
	}

	for _, target := range []string{
		"https://example.com/a?bd?e",
		"https://example.com/cd?e",
		"https://example.com/a?bf",
	} {
		allowed, err := config.proxyURLAllowed(target)

		require.NoError(t, err, target)
		assert.True(t, allowed, target)
	}
}

func TestCompileProxyURLPatternsExpandsShortQueryBeforeCompactBraces(t *testing.T) {
	config := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				ProxyURLs: []string{"https://example.com/{a?b,c}{d,e}{f,g}"},
			},
		},
	}

	allowed, err := config.proxyURLAllowed("https://example.com/a?bdf")

	require.NoError(t, err)
	assert.True(t, allowed)
}

func TestCompileProxyURLPatternsLimitsCrossComponentAlternatives(t *testing.T) {
	_, err := compileProxyURLPatterns([]string{
		"https://example.com/api" + strings.Repeat("{?key=value,x}", maxProxyURLCrossComponentAlternatives),
	})

	require.Error(t, err)
	assert.Contains(t, err.Error(), "cross-component alternatives")
}

func TestCompileProxyURLPatternsKeepsURLValuesInQueryCompact(t *testing.T) {
	pattern := "https://example.com/api?targets=" +
		strings.Repeat("{https://a.example,https://b.example}", 9)
	target := "https://example.com/api?targets=" + strings.Repeat("https://b.example", 9)
	config := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				ProxyURLs: []string{pattern},
			},
		},
	}

	allowed, err := config.proxyURLAllowed(target)

	require.NoError(t, err)
	assert.True(t, allowed)
	assert.LessOrEqual(t, len(config.compiledProxyURLs), 4)
}

func TestCompileProxyURLPatternsKeepsPathAndQueryBracesOutsideHostLimit(t *testing.T) {
	for _, test := range []struct {
		name    string
		pattern string
		target  string
	}{
		{
			name:    "ordinary path brace alternatives",
			pattern: "https://example.com/" + strings.Repeat("{a,b}", 9),
			target:  "https://example.com/" + strings.Repeat("b", 9),
		},
		{
			name:    "ordinary query brace alternatives",
			pattern: "https://example.com/api?x=" + strings.Repeat("{a,b}", 9),
			target:  "https://example.com/api?x=" + strings.Repeat("b", 9),
		},
		{
			name: "late path brace alternative with query",
			pattern: "https://example.com/" +
				strings.Repeat("{a,b}", 9) + "/*",
			target: "https://example.com/" +
				strings.Repeat("b", 9) + "/item?x=1",
		},
		{
			name:    "ambiguous path brace alternatives",
			pattern: "https://{api,metrics}.example.com/" + strings.Repeat("{a?x,b}", 9),
			target:  "https://metrics.example.com/" + strings.Repeat("b", 9),
		},
		{
			name:    "question globs in query brace alternatives",
			pattern: "https://example.com/api?x=" + strings.Repeat("{a?x,b}", 9),
			target:  "https://example.com/api?x=" + strings.Repeat("b", 9),
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			config := &HeadlampConfig{
				HeadlampConfig: &headlampconfig.HeadlampConfig{
					HeadlampCFG: &headlampconfig.HeadlampCFG{
						ProxyURLs: []string{test.pattern, "https://unrelated.example/*"},
					},
				},
			}

			allowed, err := config.proxyURLAllowed(test.target)
			require.NoError(t, err)
			assert.True(t, allowed)
		})
	}
}

func TestCompileProxyURLPatternsCombinesHostPathAndQueryBraces(t *testing.T) {
	config := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				ProxyURLs: []string{
					"https://{api,metrics}.example.com/v1" +
						"{?tenant=trusted,/public}{#view,/details}",
				},
			},
		},
	}

	for _, test := range []struct {
		name    string
		url     string
		allowed bool
	}{
		{
			name:    "host query and fragment alternatives",
			url:     "https://metrics.example.com/v1?tenant=trusted#view",
			allowed: true,
		},
		{
			name:    "host and path alternatives",
			url:     "https://api.example.com/v1/public/details",
			allowed: true,
		},
		{
			name: "unrelated host remains rejected",
			url:  "https://metrics.example.net/v1?tenant=trusted#view",
		},
		{
			name: "unmatched path remains rejected",
			url:  "https://metrics.example.com/other?tenant=trusted#view",
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			allowed, err := config.proxyURLAllowed(test.url)
			require.NoError(t, err)
			assert.Equal(t, test.allowed, allowed)
		})
	}
}

func TestCompileProxyURLPatternsExpandsAuthorityQueryAlternatives(t *testing.T) {
	config := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				ProxyURLs: []string{
					"https://{api.example.com?tenant=trusted," +
						"metrics.example.com?tenant=other}",
					"https://{api.example.com?wsdl," +
						"metrics.example.com?metrics}",
					"http://{grafana?wsdl,prometheus?metrics}",
					"http://{grafana?wsdl*,prometheus?metrics*}",
					"https://{api.example.com?,metrics.example.com?}",
					"https://{*.example.org?tenant=trusted," +
						"*.example.net?tenant=other}",
					"https://{api?.internal.example?tenant=trusted," +
						"metrics?.internal.example?tenant=other}",
				},
			},
		},
	}

	for _, target := range []string{
		"https://api.example.com?tenant=trusted",
		"https://metrics.example.com?tenant=other",
		"https://api.example.com?wsdl",
		"https://metrics.example.com?metrics",
		"http://grafana?wsdl",
		"http://prometheus?metrics",
		"http://grafana?wsdlV1",
		"http://prometheus?metricsV1",
		"https://api.example.com?",
		"https://metrics.example.com?",
		"https://api.example.org?tenant=trusted",
		"https://metrics.example.net?tenant=other",
		"https://api1.internal.example?tenant=trusted",
		"https://metrics1.internal.example?tenant=other",
	} {
		allowed, err := config.proxyURLAllowed(target)

		require.NoError(t, err)
		assert.True(t, allowed, target)
	}

	allowed, err := config.proxyURLAllowed(
		"https://api.example.org?tenant=other",
	)

	require.NoError(t, err)
	assert.False(t, allowed)
}

func TestCompileProxyURLPatternsDoesNotMultiplyBoundaryMatchers(t *testing.T) {
	matchers, err := compileProxyURLPatterns([]string{
		"https://example.com/api/v????????????.json?download=*",
	})
	require.NoError(t, err)
	assert.LessOrEqual(t, len(matchers), 15)
}

func TestCompileProxyURLPatternsKeepsQuestionWildcardsInPorts(t *testing.T) {
	matchers, err := compileProxyURLPatterns([]string{
		"http://grafana:30??/*",
		"https://unrelated.example/*",
	})

	require.NoError(t, err)
	assert.True(t, slices.ContainsFunc(matchers, func(matcher proxyURLMatcher) bool {
		return matcher.host.Match("grafana") &&
			matcher.hostPort.Match("3000") &&
			matcher.path.Match("/api")
	}))
}

func TestProxyURLAllowedRejectsPortWildcardQueryBypass(t *testing.T) {
	config := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				ProxyURLs: []string{"http://grafana:30??/*"},
			},
		},
	}

	allowed, err := config.proxyURLAllowed("http://grafana:30?x/api")
	require.NoError(t, err)
	assert.False(t, allowed)
	allowed, err = config.proxyURLAllowed("http://grafana:3000/api")
	require.NoError(t, err)
	assert.True(t, allowed)
}

//nolint:funlen // Cover each supported gobwas port-glob form and its shorter-port bypass.
func TestProxyURLAllowedSeparatesPortWildcardFromQueryDelimiter(t *testing.T) {
	for _, test := range []struct {
		name    string
		pattern string
		allowed string
		denied  string
	}{
		{
			name:    "single wildcard before path",
			pattern: "http://grafana:300?/*",
			allowed: "http://grafana:3000/api",
			denied:  "http://grafana:300?/api",
		},
		{
			name:    "wildcard with trailing digits before path",
			pattern: "http://grafana:8?80/*",
			allowed: "http://grafana:8080/api",
			denied:  "http://grafana:8?80/api",
		},
		{
			name:    "wildcard and star before path",
			pattern: "http://grafana:30?*/*",
			allowed: "http://grafana:3001/api",
			denied:  "http://grafana:30?x/api",
		},
		{
			name:    "wildcard and brace before path",
			pattern: "http://grafana:30?{0,1}/*",
			allowed: "http://grafana:3001/api",
			denied:  "http://grafana:30?0/api",
		},
		{
			name:    "terminal wildcard",
			pattern: "http://grafana:300?",
			allowed: "http://grafana:3000",
			denied:  "http://grafana:300?ignored",
		},
		{
			name:    "terminal wildcard and star",
			pattern: "http://grafana:300?*",
			allowed: "http://grafana:3000",
			denied:  "http://grafana:300?ignored",
		},
		{
			name:    "terminal wildcard and class",
			pattern: "http://grafana:300?[0-9]",
			allowed: "http://grafana:30000",
			denied:  "http://grafana:300?0",
		},
		{
			name:    "terminal wildcard and brace",
			pattern: "http://grafana:300?{0,1}",
			allowed: "http://grafana:30001",
			denied:  "http://grafana:300?0",
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			config := &HeadlampConfig{
				HeadlampConfig: &headlampconfig.HeadlampConfig{
					HeadlampCFG: &headlampconfig.HeadlampCFG{
						ProxyURLs: []string{test.pattern},
					},
				},
			}

			allowed, err := config.proxyURLAllowed(test.allowed)
			require.NoError(t, err)
			assert.True(t, allowed)

			allowed, err = config.proxyURLAllowed(test.denied)
			require.NoError(t, err)
			assert.False(t, allowed)
		})
	}
}

func TestCompileProxyURLPatternsBoundsCombinedMatcherAlternatives(t *testing.T) {
	_, err := compileProxyURLPatterns([]string{
		"https://example.com/" +
			strings.Repeat("?x", maxProxyURLCrossComponentAlternatives) +
			strings.Repeat("[a#]", maxProxyURLCrossComponentAlternatives),
	})

	require.Error(t, err)
	assert.Contains(t, err.Error(), "matchers")
}

func TestCompileProxyURLPatternsBoundsMatchersAcrossExpandedHosts(t *testing.T) {
	pattern := "https://" + strings.Repeat("{a,b}", 5) +
		".example/" + strings.Repeat("?x", 14)

	_, err := compileProxyURLPatterns([]string{pattern})

	require.Error(t, err)
	assert.Contains(t, err.Error(), "matchers")
}

func TestCompileProxyURLPatternsKeepsQueriesAfterPortWildcards(t *testing.T) {
	for _, pattern := range []string{
		"http://grafana:30??[?]tenant=trusted",
		`http://grafana:30??\?tenant=trusted`,
	} {
		config := &HeadlampConfig{
			HeadlampConfig: &headlampconfig.HeadlampConfig{
				HeadlampCFG: &headlampconfig.HeadlampCFG{
					ProxyURLs: []string{pattern},
				},
			},
		}

		allowed, err := config.proxyURLAllowed("http://grafana:3000?tenant=trusted")
		require.NoError(t, err)
		assert.True(t, allowed, pattern)
	}
}

func TestCompileProxyURLPatternsKeepsDigitsAfterPortWildcard(t *testing.T) {
	for _, pattern := range []struct {
		pattern string
		url     string
	}{
		{pattern: "http://grafana:8?80/*", url: "http://grafana:8080/api"},
		{pattern: "http://grafana:?000/*", url: "http://grafana:3000/api"},
	} {
		config := &HeadlampConfig{
			HeadlampConfig: &headlampconfig.HeadlampConfig{
				HeadlampCFG: &headlampconfig.HeadlampCFG{ProxyURLs: []string{pattern.pattern}},
			},
		}

		allowed, err := config.proxyURLAllowed(pattern.url)
		require.NoError(t, err, pattern.pattern)
		assert.True(t, allowed, pattern.pattern)
	}
}

func TestCompileProxyURLPatternsKeepsMixedTokensAfterPortWildcard(t *testing.T) {
	for _, pattern := range []string{
		"http://grafana:3?0?/*",
		"http://grafana:30?*/*",
		"http://grafana:30?[0-9]/*",
	} {
		config := &HeadlampConfig{
			HeadlampConfig: &headlampconfig.HeadlampConfig{
				HeadlampCFG: &headlampconfig.HeadlampCFG{ProxyURLs: []string{pattern}},
			},
		}

		allowed, err := config.proxyURLAllowed("http://grafana:3000/api")
		require.NoError(t, err, pattern)
		assert.True(t, allowed, pattern)
	}
}

func TestCompileProxyURLPatternsKeepsLiteralPortDelimiterWildcardSyntax(t *testing.T) {
	for _, pattern := range []string{
		`http://grafana\:30??/*`,
		"http://grafana[:]30??/*",
	} {
		config := &HeadlampConfig{
			HeadlampConfig: &headlampconfig.HeadlampConfig{
				HeadlampCFG: &headlampconfig.HeadlampCFG{ProxyURLs: []string{pattern}},
			},
		}

		allowed, err := config.proxyURLAllowed("http://grafana:3000/api")
		require.NoError(t, err, pattern)
		assert.True(t, allowed, pattern)
	}
}

func TestCompileProxyURLPatternsKeepsColonClassPortDelimiterAlternative(t *testing.T) {
	config := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				ProxyURLs: []string{"http://grafana[.:]3000/*"},
			},
		},
	}

	allowed, err := config.proxyURLAllowed("http://grafana:3000/api")
	require.NoError(t, err)
	assert.True(t, allowed)
}

func TestCompileProxyURLPatternsKeepsValidLeadingColonClassHost(t *testing.T) {
	config := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				ProxyURLs: []string{"http://[a:]foo/*"},
			},
		},
	}

	allowed, err := config.proxyURLAllowed("http://afoo/api")
	require.NoError(t, err)
	assert.True(t, allowed)

	allowed, err = config.proxyURLAllowed("http://:foo/api")
	require.NoError(t, err)
	assert.False(t, allowed)
}

func TestCompileProxyURLPatternsKeepsColonClassPortWildcards(t *testing.T) {
	config := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				ProxyURLs: []string{"http://grafana[.:]30??/*"},
			},
		},
	}

	allowed, err := config.proxyURLAllowed("http://grafana:3000/api")
	require.NoError(t, err)
	assert.True(t, allowed)
}

func TestCompileProxyURLPatternsKeepsNegatedPortClassWildcards(t *testing.T) {
	config := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				ProxyURLs: []string{"http://grafana:[!2]0??/*"},
			},
		},
	}

	allowed, err := config.proxyURLAllowed("http://grafana:3000/api")
	require.NoError(t, err)
	assert.True(t, allowed)
}

func TestCompileProxyURLPatternsKeepsColonClassPathWildcardAlternative(t *testing.T) {
	config := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				ProxyURLs: []string{"http://grafana[.:]3000/api/v?"},
			},
		},
	}

	allowed, err := config.proxyURLAllowed("http://grafana:3000/api/v1")
	require.NoError(t, err)
	assert.True(t, allowed)
}

func TestCompileProxyURLPatternsKeepsTerminalAndEscapedPathPortWildcards(t *testing.T) {
	for _, pattern := range []struct {
		pattern string
		url     string
	}{
		{pattern: "http://grafana:30??", url: "http://grafana:3000"},
		{pattern: `http://grafana:30??\/api`, url: "http://grafana:3000/api"},
	} {
		config := &HeadlampConfig{
			HeadlampConfig: &headlampconfig.HeadlampConfig{
				HeadlampCFG: &headlampconfig.HeadlampCFG{ProxyURLs: []string{pattern.pattern}},
			},
		}

		allowed, err := config.proxyURLAllowed(pattern.url)
		require.NoError(t, err, pattern.pattern)
		assert.True(t, allowed, pattern.pattern)
	}
}

func TestProxyURLAllowedKeepsMixedHostAdjacentDelimiterClasses(t *testing.T) {
	config := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				ProxyURLs: []string{"https://example.com[?#]*"},
			},
		},
	}

	allowed, err := config.proxyURLAllowed("https://example.com?tenant=trusted")
	require.NoError(t, err)
	assert.True(t, allowed)

	allowed, err = config.proxyURLAllowed("https://example.com#view")
	require.NoError(t, err)
	assert.True(t, allowed)
}

func TestCompileProxyURLPatternsKeepsSlashClassAfterPortWildcards(t *testing.T) {
	config := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				ProxyURLs: []string{"http://grafana:30??[/]api"},
			},
		},
	}

	allowed, err := config.proxyURLAllowed("http://grafana:3000/api")
	require.NoError(t, err)
	assert.True(t, allowed)
}

func TestCompileProxyURLPatternsKeepsFragmentsAfterPortWildcards(t *testing.T) {
	config := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				ProxyURLs: []string{"http://grafana:30??#view"},
			},
		},
	}

	allowed, err := config.proxyURLAllowed("http://grafana:3000#view")
	require.NoError(t, err)
	assert.True(t, allowed)
}

func TestProxyURLPatternFragmentLookaheadPreservesAuthorityBoundaries(t *testing.T) {
	for _, pattern := range []string{
		"https://api?*.example.com#view=1",
		"https://api?*.example.com[x#]view=1",
		"http://grafana:30??[x#]view=1",
	} {
		_, err := compileProxyURLPatterns([]string{pattern})
		require.Error(t, err, pattern)
	}

	config := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				ProxyURLs: []string{"http://grafana:30??#view=1"},
			},
		},
	}

	allowed, err := config.proxyURLAllowed("http://grafana:3000#view=1")
	require.NoError(t, err)
	assert.True(t, allowed)

	allowed, err = config.proxyURLAllowed("http://grafana:30?x")
	require.NoError(t, err)
	assert.False(t, allowed)
}

func TestCompileProxyURLPatternsKeepsQueriesAfterExplicitPorts(t *testing.T) {
	for _, pattern := range []string{
		"https://grafana:8443?*=trusted",
		"https://grafana:8443?tenant=trusted",
		"https://grafana:8443?tenant=*",
		"https://grafana:8443?wsdl",
	} {
		_, err := compileProxyURLPatterns([]string{pattern, "https://unrelated.example/*"})
		require.NoError(t, err, pattern)
	}
}

func TestCompileProxyURLPatternsKeepsExplicitPortQueryInterpretations(t *testing.T) {
	for _, test := range []struct {
		pattern string
		url     string
	}{
		{
			pattern: "http://grafana:3000[?]*",
			url:     "http://grafana:3000?tenant=trusted",
		},
		{
			pattern: "http://grafana:3000[?]123",
			url:     "http://grafana:3000?123",
		},
	} {
		config := &HeadlampConfig{
			HeadlampConfig: &headlampconfig.HeadlampConfig{
				HeadlampCFG: &headlampconfig.HeadlampCFG{ProxyURLs: []string{test.pattern}},
			},
		}

		allowed, err := config.proxyURLAllowed(test.url)
		require.NoError(t, err, test.pattern)
		assert.True(t, allowed, test.pattern)
	}
}

func TestCompileProxyURLPatternsNormalizesBoundaryUnicodePaths(t *testing.T) {
	for _, test := range []struct {
		pattern string
		url     string
	}{
		{
			pattern: "https://example.com/café/v?",
			url:     "https://example.com/café/v1",
		},
		{
			pattern: "https://example.com/café/v?.json?download=*",
			url:     "https://example.com/café/v1.json?download=yes",
		},
		{
			pattern: "https://example.com/api{?q=café,/public}",
			url:     "https://example.com/api?q=café",
		},
	} {
		config := &HeadlampConfig{
			HeadlampConfig: &headlampconfig.HeadlampConfig{
				HeadlampCFG: &headlampconfig.HeadlampCFG{ProxyURLs: []string{test.pattern}},
			},
		}

		allowed, err := config.proxyURLAllowed(test.url)
		require.NoError(t, err, test.pattern)
		assert.True(t, allowed, test.pattern)
	}
}

func TestCompileProxyURLPatternsKeepsExplicitPortQueriesWithAuthorityGlobs(t *testing.T) {
	for _, test := range []struct {
		pattern string
		url     string
	}{
		{
			pattern: `http://\[::1\]:8080[?]*`,
			url:     "http://[::1]:8080?tenant=trusted",
		},
		{
			pattern: "http://user:*@grafana:3000[?]*",
			url:     "http://user:pass@grafana:3000?tenant=trusted",
		},
		{
			pattern: `http://\[::1\][?]*`,
			url:     "http://[::1]?tenant=trusted",
		},
	} {
		config := &HeadlampConfig{
			HeadlampConfig: &headlampconfig.HeadlampConfig{
				HeadlampCFG: &headlampconfig.HeadlampCFG{ProxyURLs: []string{test.pattern}},
			},
		}

		allowed, err := config.proxyURLAllowed(test.url)
		require.NoError(t, err, test.pattern)
		assert.True(t, allowed, test.pattern)
	}
}

func TestNormalizeProxyURLSchemeDelimiterPreservesQuery(t *testing.T) {
	pattern := "https://example.com/api?next=one,http?[:]//example.com/help"
	assert.Equal(t, pattern, normalizeProxyURLSchemeDelimiter(pattern))
}

func TestProxyURLAllowedCompilesConfiguredProxyURLs(t *testing.T) {
	config := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				ProxyURLs: []string{"https://example.com/*"},
			},
		},
	}

	allowed, err := config.proxyURLAllowed("https://example.com/api")

	require.NoError(t, err)
	assert.True(t, allowed)
	assert.NotEmpty(t, config.compiledProxyURLs)
}

func TestProxyURLPatternRejectsAmbiguousAuthority(t *testing.T) {
	for _, pattern := range []string{
		"https://api?*.example.com",
		"http://db?:8080/*",
		"http://db?/*",
		"http://api?internal:8080/*",
		"http://*?@grafana",
		"http://*?internal",
		"http://127.0.0.1:8080?token=x@api.example.com/*",
		"http://127.0.0.1:8080?token=[a#]x@api.example.com/*",
		"http://127.0.0.1:8080?token=[?-A]api.example.com/*",
	} {
		_, err := compileProxyURLPatterns([]string{pattern})
		require.Error(t, err)
	}
}

func TestProxyURLPatternAmbiguousAuthoritySuggestsValidFixes(t *testing.T) {
	_, err := compileProxyURLPatterns([]string{"https://api?*.example.com"})

	require.Error(t, err)
	assert.Contains(t, err.Error(), "hostname character class")
	assert.Contains(t, err.Error(), "escape")
}

func TestProxyURLPatternKeepsQuestionGlobBeforeHostSuffix(t *testing.T) {
	config := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				ProxyURLs: []string{
					"https://api?.example.com/*",
					"https://*?.example.net/*?tenant=trusted",
					"https://api[./]example?.com/*",
				},
			},
		},
	}

	for _, target := range []string{
		"https://api1.example.com/private",
		"https://metrics1.example.net/private?tenant=trusted",
		"https://api.example1.com/private",
	} {
		allowed, err := config.proxyURLAllowed(target)
		require.NoError(t, err, target)
		assert.True(t, allowed, target)
	}

	allowed, err := config.proxyURLAllowed("https://api.example.com/private")
	require.NoError(t, err)
	assert.False(t, allowed)
}

func TestSplitProxyURLPatternPreservesLiteralQuestionClasses(t *testing.T) {
	parts, err := splitProxyURLVariants("https://example.com/api[?]wsdl")
	require.NoError(t, err)

	pathIndex := slices.IndexFunc(parts, func(part proxyURLParts) bool {
		return !part.hasQuery
	})
	require.NotEqual(t, -1, pathIndex)
	pathPart := parts[pathIndex]
	assert.Equal(t, "/api[?]wsdl", pathPart.path)
	assert.Empty(t, pathPart.query)

	pathMatchers, err := compileProxyURLPatterns([]string{
		"https://example.com/api[?]wsdl",
	})
	require.NoError(t, err)
	require.NotEmpty(t, pathMatchers)
	assert.True(t, slices.ContainsFunc(pathMatchers, func(matcher proxyURLMatcher) bool {
		return matcher.path.Match("/api?wsdl") && matcher.query == nil
	}))
	assert.False(t, slices.ContainsFunc(pathMatchers, func(matcher proxyURLMatcher) bool {
		return matcher.path.Match("/apiXwsdl")
	}))

	queryMatchers, err := compileProxyURLPatterns([]string{
		"https://example.com/api?tenant=[?]",
	})
	require.NoError(t, err)
	require.NotEmpty(t, queryMatchers)
	assert.True(t, slices.ContainsFunc(queryMatchers, func(matcher proxyURLMatcher) bool {
		return matcher.query != nil && matcher.query.Match("tenant=?")
	}))
	assert.False(t, slices.ContainsFunc(queryMatchers, func(matcher proxyURLMatcher) bool {
		return matcher.query != nil && matcher.query.Match("tenant=X")
	}))

	parts, err = splitProxyURLVariants("https://example.com/api?tenant=[?]")
	require.NoError(t, err)

	queryIndex := slices.IndexFunc(parts, func(part proxyURLParts) bool {
		return part.hasQuery
	})
	require.NotEqual(t, -1, queryIndex)
	queryPart := parts[queryIndex]
	assert.Equal(t, "/api", queryPart.path)
	assert.Equal(t, "tenant=[?]", queryPart.query)
}

type proxyURLTestGlob func(string) bool

func (g proxyURLTestGlob) Match(value string) bool {
	return g(value)
}

func TestProxyURLAllowedRequiresPathMatchBeforeCheckingQuery(t *testing.T) {
	var pathInputs []string

	config := &HeadlampConfig{
		compiledProxyURLs: []proxyURLMatcher{
			{
				scheme: glob.MustCompile("https"),
				host:   glob.MustCompile("example.test"),
				path: proxyURLTestGlob(func(value string) bool {
					pathInputs = append(pathInputs, value)

					return value != "/catalog"
				}),
			},
		},
	}

	allowed, err := config.proxyURLAllowed("https://example.test/catalog?view=summary")
	require.NoError(t, err)
	assert.False(t, allowed)
	assert.Equal(t, []string{"/catalog"}, pathInputs)
}

//nolint:funlen // Table-driven cases cover host, path and query restrictions.
func TestProxyURLAllowedDoesNotBypassAllowlist(t *testing.T) {
	tests := []struct {
		name    string
		pattern string
		url     string
		allowed bool
	}{
		{
			name: "matching query", pattern: "https://example.com/api?tenant=trusted",
			url: "https://example.com/api?tenant=trusted", allowed: true,
		},
		{
			name:    "brace alternatives in query match",
			pattern: "https://example.com/api{?tenant=trusted,?tenant=other}",
			url:     "https://example.com/api?tenant=other",
			allowed: true,
		},
		{
			name:    "escaped delimiter brace alternatives expand",
			pattern: `https://example.com/api{\?tenant=trusted,\?tenant=other}`,
			url:     "https://example.com/api?tenant=trusted",
			allowed: true,
		},
		{
			name:    "escaped flag query delimiter after path prefix in braces",
			pattern: `https://example.com/{api\?wsdl,public}`,
			url:     "https://example.com/api?wsdl",
			allowed: true,
		},
		{
			name:    "flag query delimiter after path prefix in braces",
			pattern: "https://example.com/{api?wsdl,public}",
			url:     "https://example.com/api?wsdl",
			allowed: true,
		},
		{
			name:    "escaped flag query delimiter in nested braces",
			pattern: `https://example.com/{public,{api\?wsdl,health}}`,
			url:     "https://example.com/api?wsdl",
			allowed: true,
		},
		{
			name:    "flag query delimiter in nested braces",
			pattern: "https://example.com/{public,{api?wsdl,health}}",
			url:     "https://example.com/api?wsdl",
			allowed: true,
		},
		{
			name:    "escaped host-adjacent query delimiter remains explicit",
			pattern: `http://*\?internal`,
			url:     "http://127.0.0.1?internal",
			allowed: true,
		},
		{
			name:    "bracketed delimiter brace alternatives expand",
			pattern: "https://example.com/api{[?]tenant=trusted,[?]tenant=other}",
			url:     "https://example.com/api?tenant=trusted",
			allowed: true,
		},
		{
			name:    "query and fragment brace alternatives combine",
			pattern: "https://example.com/api{?tenant=trusted,/public}{#view,/more}",
			url:     "https://example.com/api?tenant=trusted#view",
			allowed: true,
		},
		{
			name:    "multiple query and fragment brace alternatives combine",
			pattern: "https://example.com/api{?a=1,/p}{?b=2,/q}{#first,/r}{#last,/s}",
			url:     "https://example.com/api/p?b=2/r#last",
			allowed: true,
		},
		{
			name:    "dotted host-adjacent query key matches",
			pattern: "https://example.com?api.version=1",
			url:     "https://example.com?api.version=1",
			allowed: true,
		},
		{
			name:    "escaped literal fragment delimiter is metadata",
			pattern: `https://example.com/api\#view`,
			url:     "https://example.com/api#view",
			allowed: true,
		},
		{
			name:    "class literal fragment delimiter after query is metadata",
			pattern: "https://example.com/api?tenant=trusted[#]view",
			url:     "https://example.com/api?tenant=trusted#view",
			allowed: true,
		},
		{
			name:    "fragment-matching path class preserves ordinary branch",
			pattern: "https://example.com/api/[a#]private",
			url:     "https://example.com/api/aprivate",
			allowed: true,
		},
		{
			name:    "fragment-matching path class supports delimiter branch",
			pattern: "https://example.com/api/[a#]private",
			url:     "https://example.com/api/#private",
			allowed: true,
		},
		{
			name:    "fragment-matching query class preserves ordinary branch",
			pattern: "https://example.com/api?tenant=[!a]trusted",
			url:     "https://example.com/api?tenant=btrusted",
			allowed: true,
		},
		{
			name:    "fragment-matching query class supports delimiter branch",
			pattern: "https://example.com/api?tenant=[!a]trusted",
			url:     "https://example.com/api?tenant=#trusted",
			allowed: true,
		},
		{
			name:    "fragment class preserves path query boundary branches",
			pattern: "https://example.com/v?.json?tenant=[!a]trusted",
			url:     "https://example.com/v1.json?tenant=#trusted",
			allowed: true,
		},
		{
			name:    "fragment class preserves slash host and path boundaries",
			pattern: "https://api[./]example.com/v?.json?tenant=[!a]trusted",
			url:     "https://api.example.com/v1.json?tenant=#trusted",
			allowed: true,
		},
		{
			name:    "literal fragment class after host is metadata",
			pattern: "https://example.com[#]view",
			url:     "https://example.com#view",
			allowed: true,
		},
		{
			name:    "escaped fragment alternative is metadata",
			pattern: `https://example.com/api{\#view,/public}`,
			url:     "https://example.com/api#view",
			allowed: true,
		},
		{
			name:    "single-character rc path suffix precedes query",
			pattern: "https://example.com/releases/build?rc?tenant=*",
			url:     "https://example.com/releases/build1rc?tenant=trusted",
			allowed: true,
		},
		{
			name:    "host hash character class matches",
			pattern: "https://[!#]*.example.com/*",
			url:     "https://api.example.com/api",
			allowed: true,
		},
		{
			name:    "host at-sign character class matches",
			pattern: "https://[!@]*.example.com/*",
			url:     "https://api.example.com/api",
			allowed: true,
		},
		{
			name:    "encoded internationalized host matches",
			pattern: "https://b%C3%BCcher.example/*",
			url:     "https://b%C3%BCcher.example/api",
			allowed: true,
		},
		{
			name:    "single-character query-key glob matches",
			pattern: "https://example.com/api?tenant?=trusted",
			url:     "https://example.com/api?tenant1=trusted",
			allowed: true,
		},
		{
			name:    "short-path query-key glob matches",
			pattern: "https://example.com/v1?tenant?Id=trusted",
			url:     "https://example.com/v1?tenant1Id=trusted",
			allowed: true,
		},
		{
			name:    "version-path query-key glob matches",
			pattern: "https://example.com/version?tenant?Id=trusted",
			url:     "https://example.com/version?tenant1Id=trusted",
			allowed: true,
		},
		{
			name:    "hyphenated query-key glob matches",
			pattern: "https://example.com/api?tenant-?Id=trusted",
			url:     "https://example.com/api?tenant-1Id=trusted",
			allowed: true,
		},
		{
			name: "query directly after host matches", pattern: "https://example.com?tenant=*",
			url: "https://example.com?tenant=trusted", allowed: true,
		},
		{
			name:    "key value query directly after wildcard host matches",
			pattern: "https://*.example.com?tenant=trusted",
			url:     "https://api.example.com?tenant=trusted",
			allowed: true,
		},
		{
			name:    "key value query directly after wildcard host rejects another value",
			pattern: "https://*.example.com?tenant=trusted",
			url:     "https://api.example.com?tenant=other",
		},
		{
			name: "host-adjacent query wildcard matches", pattern: "https://example.com?*",
			url: "https://example.com?tenant=trusted", allowed: true,
		},
		{
			name: "host-adjacent key value wildcard matches", pattern: "https://example.com?*=*",
			url: "https://example.com?tenant=trusted", allowed: true,
		},
		{
			name:    "host-adjacent wildcard key fixed value matches",
			pattern: "https://example.com?*=trusted",
			url:     "https://example.com?tenant=trusted",
			allowed: true,
		},
		{
			name:    "encoded-space IPv6 zone matches",
			pattern: `http://\[fe80::1%25Ethernet%202\]:8080/*`,
			url:     "http://[fe80::1%25Ethernet%202]:8080/api",
			allowed: true,
		},
		{
			name:    "host-escaped punctuation IPv6 zone matches",
			pattern: `http://\[fe80::1%25vEthernet%20(WSL)\]:8080/*`,
			url:     "http://[fe80::1%25vEthernet%20(WSL)]:8080/api",
			allowed: true,
		},
		{
			name:    "general wildcard host accepts IPv6 zone",
			pattern: "http://*:9090/metrics",
			url:     "http://[fe80::1%25eth0]:9090/metrics",
			allowed: true,
		},
		{
			name:    "host-adjacent suffix key fixed value matches",
			pattern: "https://example.com?*tenant=trusted",
			url:     "https://example.com?tenant=trusted",
			allowed: true,
		},
		{
			name:    "host-adjacent query key single-character glob matches",
			pattern: "https://example.com?tenant?Id=trusted",
			url:     "https://example.com?tenant1Id=trusted",
			allowed: true,
		},
		{
			name:    "path-adjacent query key single-character glob matches",
			pattern: "https://example.com/api?tenant?Id=trusted",
			url:     "https://example.com/api?tenant1Id=trusted",
			allowed: true,
		},
		{
			name:    "host-adjacent escaped query delimiter matches",
			pattern: `https://example.com\?tenant=*`,
			url:     "https://example.com?tenant=trusted",
			allowed: true,
		},
		{
			name:    "host-adjacent escaped dotted query key matches",
			pattern: `https://example.com\?api.version=1`,
			url:     "https://example.com?api.version=1",
			allowed: true,
		},
		{
			name:    "host-adjacent bracketed dotted query key matches",
			pattern: "https://example.com[?]api.version=1",
			url:     "https://example.com?api.version=1",
			allowed: true,
		},
		{
			name:    "long path prefix with single-character suffix precedes query",
			pattern: "https://example.com/api/version?beta?tenant=*",
			url:     "https://example.com/api/version1beta?tenant=trusted",
			allowed: true,
		},
		{
			name:    "underscore query-key glob follows path boundary",
			pattern: "https://example.com/api?tenant_?Id=trusted",
			url:     "https://example.com/api?tenant_1Id=trusted",
			allowed: true,
		},
		{
			name:    "hostless URL is rejected before wildcard matching",
			pattern: "http://*/*",
			url:     "http:/api",
		},
		{
			name:    "path single-character glob followed by equals remains path",
			pattern: "https://example.com/api/v?=prod",
			url:     "https://example.com/api/v1=prod",
			allowed: true,
		},
		{
			name:    "path single-character glob followed by ampersand remains path",
			pattern: "https://example.com/api/v?&prod",
			url:     "https://example.com/api/v1&prod",
			allowed: true,
		},
		{
			name:    "path single-character glob followed by matrix parameter remains path",
			pattern: "https://example.com/api/v?;mode=prod",
			url:     "https://example.com/api/v1;mode=prod",
			allowed: true,
		},
		{
			name:    "host-adjacent literal question class matches",
			pattern: "https://example.com[?]tenant=*",
			url:     "https://example.com?tenant=trusted",
			allowed: true,
		},
		{
			name:    "literal question class in path remains literal",
			pattern: "https://example.com/api[?]wsdl",
			url:     "https://example.com/apiXwsdl",
		},
		{
			name:    "literal question class in query remains literal",
			pattern: "https://example.com/api?tenant=[?]",
			url:     "https://example.com/api?tenant=X",
		},
		{
			name:    "literal question class separates earlier path boundary",
			pattern: "https://example.com/api[?]wsdl?tenant=[?]",
			url:     "https://example.com/api?wsdl?tenant=?",
			allowed: true,
		},
		{
			name:    "flag-style query directly after host matches",
			pattern: "https://service.example.com?wsdl",
			url:     "https://service.example.com?wsdl",
			allowed: true,
		},
		{
			name:    "flag-style query after path matches",
			pattern: "https://example.com/api?wsdl",
			url:     "https://example.com/api?wsdl",
			allowed: true,
		},
		{
			name:    "explicit empty query after path matches",
			pattern: "https://example.com/api?",
			url:     "https://example.com/api?",
			allowed: true,
		},
		{
			name:    "dotted query value directly after host matches",
			pattern: "https://example.com?version=1.0",
			url:     "https://example.com?version=1.0",
			allowed: true,
		},
		{
			name:    "dotted fragment after host query matches",
			pattern: "https://example.com?tenant=trusted#view.v1",
			url:     "https://example.com?tenant=trusted#view.v1",
			allowed: true,
		},
		{
			name:    "query directly after host ignores fragment",
			pattern: "https://example.com?tenant=trusted#view",
			url:     "https://example.com?tenant=trusted#view",
			allowed: true,
		},
		{
			name:    "question mark in fragment is not a query",
			pattern: "https://example.com/api#view?tab=overview",
			url:     "https://example.com/api#view?tab=overview",
			allowed: true,
		},
		{
			name:    "mixed delimiter query class does not become wildcard",
			pattern: "https://example.com/api?tenant=[?#]trusted",
			url:     "https://example.com/api?tenant=Xtrusted",
		},
		{
			name:    "mixed delimiter path class does not become wildcard",
			pattern: "https://example.com/api/[?#]trusted",
			url:     "https://example.com/api/Xtrusted",
		},
		{
			name:    "escaped colon class remains literal in query",
			pattern: `https://example.com/api?tenant=\[:]`,
			url:     "https://example.com/api?tenant=[:]",
			allowed: true,
		},
		{
			name:    "escaped backslash pair remains in query",
			pattern: `https://example.com/api?next=foo\\://bar`,
			url:     `https://example.com/api?next=foo\://bar`,
			allowed: true,
		},
		{
			name:    "escaped backslash pair does not become no backslash",
			pattern: `https://example.com/api?next=foo\\://bar`,
			url:     "https://example.com/api?next=foo://bar",
		},
		{
			name:    "escaped colon class does not become a colon",
			pattern: `https://example.com/api?tenant=\[:]`,
			url:     "https://example.com/api?tenant=:",
		},
		{
			name:    "escaped slash class remains literal in query",
			pattern: `https://example.com/api?tenant=\[/]`,
			url:     "https://example.com/api?tenant=[/]",
			allowed: true,
		},
		{
			name:    "escaped slash class does not become a slash",
			pattern: `https://example.com/api?tenant=\[/]`,
			url:     "https://example.com/api?tenant=/",
		},
		{
			name:    "fragment marker inside brace alternative preserves other branch",
			pattern: "https://example.com/api{#view,/public}",
			url:     "https://example.com/api/public",
			allowed: true,
		},
		{
			name:    "hash character class remains in path",
			pattern: "https://example.com/api/[!#]*",
			url:     "https://example.com/api/value",
			allowed: true,
		},
		{
			name:    "hash character class remains in query",
			pattern: "https://example.com/api?value=[!#]*",
			url:     "https://example.com/api?value=hash",
			allowed: true,
		},
		{
			name:    "query directly after host rejects a different query",
			pattern: "https://example.com?tenant=*", url: "https://example.com?view=summary",
		},
		{
			name:    "query directly after host rejects a nonempty path",
			pattern: "https://example.com?tenant=trusted",
			url:     "https://example.com/admin?tenant=trusted",
		},
		{
			name: "exact path rejects an arbitrary query", pattern: "https://example.com/api",
			url: "https://example.com/api?tenant=other",
		},
		{
			name: "path wildcard continues to accept queries", pattern: "https://example.com/api/*",
			url: "https://example.com/api/resource?tenant=other", allowed: true,
		},
		{
			name: "different query", pattern: "https://example.com/api?tenant=trusted",
			url: "https://example.com/api?tenant=other",
		},
		{
			name:    "suffix fallback cannot move path into query",
			pattern: "https://example.com/api/v*/query?tenant=trusted",
			url:     "https://example.com/api/v1?x=/query?tenant=trusted",
		},
		{
			name:    "single-character suffix fallback cannot move path into query",
			pattern: "https://example.com/api/v?/query?tenant=trusted",
			url:     "https://example.com/api/v?/query?tenant=trusted",
		},
		{
			name:    "single-character suffix fallback cannot move extension into query",
			pattern: "https://example.com/api/v?.json/admin?tenant=trusted",
			url:     "https://example.com/api/v?.json/admin?tenant=trusted",
		},
		{
			name:    "single-character matrix suffix cannot move path into query",
			pattern: "https://example.com/api/v?;mode=prod/admin?tenant=trusted",
			url:     "https://example.com/api/v?;mode=prod/admin?tenant=trusted",
		},
		{
			name:    "single-character class suffix cannot move path into query",
			pattern: "https://example.com/api/v?[.-0]admin?tenant=trusted",
			url:     "https://example.com/api/v?/admin?tenant=trusted",
		},
		{
			name:    "empty query key cannot move path suffix into query",
			pattern: "https://example.com/api/v?=prod/admin?tenant=trusted",
			url:     "https://example.com/api/v?=prod/admin?tenant=trusted",
		},
		{
			name:    "matrix query cannot move path suffix into query",
			pattern: "https://example.com/api/v?.json;mode=prod/admin?tenant=trusted",
			url:     "https://example.com/api/v?.json;mode=prod/admin?tenant=trusted",
		},
		{
			name:    "bracketed literal delimiter cannot move path into query",
			pattern: "https://example.com/api/v*/query[?]tenant=trusted",
			url:     "https://example.com/api/v1?x=/query?tenant=trusted",
		},
		{
			name:    "bracketed flag delimiter cannot move path into query",
			pattern: "https://example.com/api/v*/query[?]wsdl",
			url:     "https://example.com/api/v1?x=/query?wsdl",
		},
		{
			name:    "bracketed delimiter permits slash-prefixed query",
			pattern: "https://example.com/api[?]/tenant=trusted",
			url:     "https://example.com/api?/tenant=trusted",
			allowed: true,
		},
		{
			name:    "earlier path wildcard cannot preempt explicit delimiter",
			pattern: `https://example.com/releases/v?.json\?download=*`,
			url:     "https://example.com/releases/v?.json?download=yes",
		},
		{
			name:    "fragment class cannot hide explicit delimiter",
			pattern: `https://example.com/releases/v?.json[a#]suffix\?download=*`,
			url:     "https://example.com/releases/v?.jsonasuffix?download=yes",
		},
		{
			name:    "fragment class cannot hide bracketed delimiter",
			pattern: `https://example.com/releases/v?.json[a#]suffix[?]download=*`,
			url:     "https://example.com/releases/v?.jsonasuffix?download=yes",
		},
		{
			name:    "empty query key cannot hide escaped delimiter",
			pattern: `https://example.com/v?=prod\?tenant=trusted`,
			url:     "https://example.com/v?=prod?tenant=trusted",
		},
		{
			name:    "empty query key cannot hide bracketed delimiter",
			pattern: `https://example.com/v?=prod[?]tenant=trusted`,
			url:     "https://example.com/v?=prod?tenant=trusted",
		},
		{
			name:    "matrix suffix cannot hide escaped delimiter",
			pattern: `https://example.com/v?;mode=prod\?tenant=trusted`,
			url:     "https://example.com/v?;mode=prod?tenant=trusted",
		},
		{
			name:    "matrix suffix cannot hide bracketed delimiter",
			pattern: `https://example.com/v?;mode=prod[?]tenant=trusted`,
			url:     "https://example.com/v?;mode=prod?tenant=trusted",
		},
		{
			name:    "nonempty query key cannot hide required path suffix",
			pattern: `https://example.com/v?build=prod/admin\?tenant=trusted`,
			url:     "https://example.com/v?build=prod/admin?tenant=trusted",
		},
		{
			name:    "escaped delimiter permits slash-prefixed query",
			pattern: `https://example.com/api\?/tenant=trusted`,
			url:     "https://example.com/api?/tenant=trusted",
			allowed: true,
		},
		{
			name:    "escaped literal delimiter cannot move path into query",
			pattern: `https://example.com/api/v*/query\?tenant=trusted`,
			url:     "https://example.com/api/v1?x=/query?tenant=trusted",
		},
		{
			name:    "escaped delimiter inside class remains path glob",
			pattern: `https://example.com/api/[a\?]?tenant=*`,
			url:     "https://example.com/api/a?tenant=trusted",
			allowed: true,
		},
		{
			name:    "escaped delimiter after path wildcard matches",
			pattern: `https://example.com/api/v*/query\?tenant=trusted`,
			url:     "https://example.com/api/v1/query?tenant=trusted",
			allowed: true,
		},
		{
			name:    "escaped delimiter before slash-prefixed query matches",
			pattern: `https://example.com/api/v*/query\?/tenant=trusted`,
			url:     "https://example.com/api/v1/query?/tenant=trusted",
			allowed: true,
		},
		{
			name:    "suffix fallback does not split brace path alternative",
			pattern: "https://example.com/api/{foo?,bar}",
			url:     "https://example.com/api/foo?,bar}",
		},
		{
			name:    "escaped delimiter inside brace alternative is rejected",
			pattern: `https://example.com/api{\?tenant=trusted,/public}`,
			url:     "https://example.com/api?tenant=trusted,/public}",
		},
		{
			name:    "suffix fallback does not split bracketed brace path alternative",
			pattern: "https://example.com/api/{foo[?]bar?,baz}",
			url:     "https://example.com/api/foo?barX,baz}",
		},
		{
			name:    "suffix fragment remains optional metadata",
			pattern: "https://example.com/api/version?beta?tenant=*#view",
			url:     "https://example.com/api/version1beta?tenant=trusted#view",
			allowed: true,
		},
		{
			name:    "path parameter equals precedes query-key glob",
			pattern: "https://example.com/api;v=1?tenant_?Id=trusted",
			url:     "https://example.com/api;v=1?tenant_1Id=trusted",
			allowed: true,
		},
		{
			name:    "escaped path-adjacent query delimiter with key glob matches",
			pattern: `https://example.com/api\?tenant?Id=trusted`,
			url:     "https://example.com/api?tenant1Id=trusted",
			allowed: true,
		},
		{
			name: "missing query", pattern: "https://example.com/api?tenant=trusted",
			url: "https://example.com/api",
		},
		{
			name: "wildcard query matches", pattern: "https://example.com/api?tenant=*",
			url: "https://example.com/api?tenant=trusted", allowed: true,
		},
		{
			name: "wildcard query still requires matching text", pattern: "https://example.com/api?tenant=*",
			url: "https://example.com/api?view=summary",
		},
		{
			name: "query wildcard matches an explicitly empty query", pattern: "https://example.com/api?*",
			url: "https://example.com/api?", allowed: true,
		},
		{
			name: "empty query requires a query delimiter", pattern: "https://example.com?",
			url: "https://example.com",
		},
		{
			name: "explicitly empty query matches", pattern: "https://example.com?",
			url: "https://example.com?", allowed: true,
		},
		{
			name: "explicitly empty query rejects a nonempty query", pattern: "https://example.com?",
			url: "https://example.com?view=summary",
		},
		{
			name:    "exact host matches",
			pattern: "https://prometheus.example.com/*",
			url:     "https://prometheus.example.com/api",
			allowed: true,
		},
		{
			name:    "subdomain wildcard matches a real subdomain",
			pattern: "https://*.example.com",
			url:     "https://api.example.com",
			allowed: true,
		},
		{
			name:    "wildcard port matches",
			pattern: "https://prometheus.example.com:*/*",
			url:     "https://prometheus.example.com:8443/api",
			allowed: true,
		},
		{
			name:    "wildcard port requires a port",
			pattern: "https://prometheus.example.com:*/*",
			url:     "https://prometheus.example.com/api",
		},
		{
			name:    "IPv4 wildcard matches address",
			pattern: "http://192.168.*/*",
			url:     "http://192.168.1.10/api",
			allowed: true,
		},
		{
			name:    "escaped IPv6 address matches",
			pattern: `http://\[::1\]:8080/*`,
			url:     "http://[::1]:8080/api",
			allowed: true,
		},
		{
			name:    "character-list IPv6 opening bracket matches",
			pattern: `http://[[]::1]:8080/*`,
			url:     "http://[::1]:8080/api",
			allowed: true,
		},
		{
			name:    "character-list IPv6 opening bracket permits flag query",
			pattern: `http://[[]::1]?wsdl`,
			url:     "http://[::1]?wsdl",
			allowed: true,
		},
		{
			name:    "IPv6 address with literal closing bracket matches",
			pattern: `http://\[::1]:8080/*`,
			url:     "http://[::1]:8080/api",
			allowed: true,
		},
		{
			name:    "IPv6 address class is not a URL boundary",
			pattern: `http://\[2001:db8::?:[!a]\]:8080/*`,
			url:     "http://[2001:db8::1:b]:8080/api",
			allowed: true,
		},
		{
			name:    "portless IPv6 address matches",
			pattern: `http://\[::1\]/*`,
			url:     "http://[::1]/api",
			allowed: true,
		},
		{
			name:    "escaped IPv6 port delimiter matches",
			pattern: `http://\[::1\]\:8080/*`,
			url:     "http://[::1]:8080/api",
			allowed: true,
		},
		{
			name:    "character-list IPv6 port delimiter matches",
			pattern: `http://\[::1\][:]8080/*`,
			url:     "http://[::1]:8080/api",
			allowed: true,
		},
		{
			name:    "portless IPv6 rule rejects explicit port",
			pattern: `http://\[::1\]/*`,
			url:     "http://[::1]:8080/api",
		},
		{
			name:    "wildcard IPv6 address matches",
			pattern: `http://\[2001:db8:*\]:8080/*`,
			url:     "http://[2001:db8::1]:8080/api",
			allowed: true,
		},
		{
			name:    "single-character IPv6 wildcard matches",
			pattern: `http://\[2001:db8::?\]:8080/*`,
			url:     "http://[2001:db8::1]:8080/api",
			allowed: true,
		},
		{
			name:    "question matching class can delimit query",
			pattern: "https://example.com/api[?x]tenant=trusted",
			url:     "https://example.com/api?tenant=trusted",
			allowed: true,
		},
		{
			name:    "general wildcard host matches IPv6 address",
			pattern: "http://*:9090/metrics",
			url:     "http://[2001:db8::1]:9090/metrics",
			allowed: true,
		},
		{
			name:    "escaped wildcard port delimiter matches IPv6 address",
			pattern: `http://*\:9090/metrics`,
			url:     "http://[2001:db8::1]:9090/metrics",
			allowed: true,
		},
		{
			name:    "literal colon class wildcard port matches IPv6 address",
			pattern: "http://*[:]9090/metrics",
			url:     "http://[2001:db8::1]:9090/metrics",
			allowed: true,
		},
		{
			name:    "double-star host matches IPv6 address",
			pattern: "http://**:9090/metrics",
			url:     "http://[2001:db8::1]:9090/metrics",
			allowed: true,
		},
		{
			name:    "alternating IPv6 hosts match",
			pattern: `http://{\[::1\],\[::2\]}:8080/*`,
			url:     "http://[::1]:8080/api",
			allowed: true,
		},
		{
			name:    "scheme and IPv6 host alternatives match together",
			pattern: `{http,https}://{\[::1\],\[::2\]}:8080/*`,
			url:     "http://[::1]:8080/api",
			allowed: true,
		},
		{
			name:    "whole URL alternatives match first scheme and host",
			pattern: "{https://api.example.com,https://metrics.example.com}/*",
			url:     "https://api.example.com/api",
			allowed: true,
		},
		{
			name:    "whole URL alternatives match later scheme and host",
			pattern: "{https://api.example.com,https://metrics.example.com}/*",
			url:     "https://metrics.example.com/api",
			allowed: true,
		},
		{
			name:    "slash character class separates host and path",
			pattern: "https://example.com[/]api/*",
			url:     "https://example.com/api/resource",
			allowed: true,
		},
		{
			name:    "slash class path delimiter preserves path query alternatives",
			pattern: "https://example.com[/]api/v?.json?download=*",
			url:     "https://example.com/api/v1.json?download=yes",
			allowed: true,
		},
		{
			name:    "slash class host branch preserves path query alternatives",
			pattern: "https://api[./]example.com/v?.json?download=*",
			url:     "https://api.example.com/v1.json?download=yes",
			allowed: true,
		},
		{
			name:    "nested bracket text does not become an at delimiter",
			pattern: "https://api[a[@]example.com/*",
			url:     "https://apiaexample.com/api",
			allowed: true,
		},
		{
			name:    "slash character class preserves host character branch",
			pattern: "https://api[./]example.com/*",
			url:     "https://api.example.com/health",
			allowed: true,
		},
		{
			name:    "leading slash character class preserves hostname branch",
			pattern: "https://[a/]pi.example.com/*",
			url:     "https://api.example.com/health",
			allowed: true,
		},
		{
			name:    "range class preserves slash delimiter branch",
			pattern: "https://example.com[.-0]api/*",
			url:     "https://example.com/api/resource",
			allowed: true,
		},
		{
			name:    "literal caret class preserves slash delimiter branch",
			pattern: "https://example.com[^/]api/*",
			url:     "https://example.com/api/resource",
			allowed: true,
		},
		{
			name:    "negated host class cannot shift suffix into path",
			pattern: "https://*[!x].example.com/*",
			url:     "https://evil.com/.example.com/api",
		},
		{
			name:    "negated host class cannot become userinfo delimiter",
			pattern: "http://grafana[!x]localhost/*",
			url:     "http://grafana@localhost/admin",
		},
		{
			name:    "negated host class cannot become port delimiter",
			pattern: "http://127.0.0.1[!x]8080/*",
			url:     "http://127.0.0.1:8080/admin",
		},
		{
			name:    "host slash-class fragment cannot truncate required hostname suffix",
			pattern: "https://*[./]com[ab#].example.com/*",
			url:     "https://evil.com/",
		},
		{
			name:    "hostname wildcard cannot consume port digits",
			pattern: "http://192.168.1.*0/*",
			url:     "http://192.168.1.1:80/api",
		},
		{
			name:    "trailing hostname wildcard allows explicit service port",
			pattern: "http://203.0.113.*/*",
			url:     "http://203.0.113.10:9090/metrics",
			allowed: true,
		},
		{
			name:    "trailing IPv6 wildcard allows portless target",
			pattern: `http://\[::1\]*/*`,
			url:     "http://[::1]/api",
			allowed: true,
		},
		{
			name:    "trailing IPv6 wildcard allows explicit service port",
			pattern: `http://\[::1\]*/*`,
			url:     "http://[::1]:9090/api",
			allowed: true,
		},
		{
			name:    "IPv6 trailing wildcard preserves explicit port parsing",
			pattern: `http://\[::1\]*:8080/*`,
			url:     "http://[::1]:8080/api",
			allowed: true,
		},
		{
			name:    "port-only URL target is rejected",
			pattern: "http://*:*/*",
			url:     "http://:8080/api",
		},
		{
			name:    "escaped path delimiter keeps path class in path",
			pattern: `https://example.com\/api[a/]v?tenant=trusted`,
			url:     "https://example.com/apixv?tenant=trusted",
		},
		{
			name:    "portless DNS rule rejects explicit port",
			pattern: "https://example.com/api",
			url:     "https://example.com:8443/api",
		},
		{
			name:    "wildcard port allows explicitly empty port",
			pattern: "http://example.com:*/*",
			url:     "http://example.com:/api",
			allowed: true,
		},
		{
			name:    "negated colon class remains in hostname",
			pattern: "https://[!:]*.example.com/*",
			url:     "https://api.example.com/health",
			allowed: true,
		},
		{
			name:    "question class inside query alternatives is not a new boundary",
			pattern: "https://example.com/api?tenant={foo[?]bar,baz}",
			url:     "https://example.com/apiXtenant=foo?bar,baz}",
		},
		{
			name:    "mixed colon class remains in hostname",
			pattern: "https://api[.:]example.com/*",
			url:     "https://api.example.com/health",
			allowed: true,
		},
		{
			name:    "explicit wildcard port remains independent",
			pattern: "http://192.168.1.*:8?/*",
			url:     "http://192.168.1.10:80/api",
			allowed: true,
		},
		{
			name:    "escaped scheme slashes match literal delimiters",
			pattern: `https:\/\/example.com/*`,
			url:     "https://example.com/api",
			allowed: true,
		},
		{
			name:    "escaped scheme colon matches literal delimiter",
			pattern: `https\://example.com/*`,
			url:     "https://example.com/api",
			allowed: true,
		},
		{
			name:    "escaped scheme colon and slashes match literal delimiters",
			pattern: `https\:\/\/example.com/*`,
			url:     "https://example.com/api",
			allowed: true,
		},
		{
			name:    "mixed scheme slash escapes match literal delimiter",
			pattern: `https:/\/example.com/*`,
			url:     "https://example.com/api",
			allowed: true,
		},
		{
			name:    "colon class scheme delimiter matches literal delimiter",
			pattern: "https[:]//example.com/*",
			url:     "https://example.com/api",
			allowed: true,
		},
		{
			name:    "scheme wildcard with colon class delimiter",
			pattern: "http?[:]//example.com/*",
			url:     "https://example.com/api",
			allowed: true,
		},
		{
			name:    "scheme wildcard with escaped delimiters",
			pattern: `http?\:\/\/example.com/*`,
			url:     "https://example.com/api",
			allowed: true,
		},
		{
			name:    "scheme wildcard in a brace alternative with colon class delimiter",
			pattern: "http{s,?}[:]//example.com/*",
			url:     "https://example.com/api",
			allowed: true,
		},
		{
			name:    "literal uppercase scheme matches normalized request scheme",
			pattern: "HTTPS://example.com/*",
			url:     "https://example.com/api",
			allowed: true,
		},
		{
			name:    "uppercase request host matches lowercase pattern",
			pattern: "https://example.com/public/*",
			url:     "https://EXAMPLE.COM/public/ok",
			allowed: true,
		},
		{
			name:    "mixedcase request host matches lowercase pattern",
			pattern: "https://example.com/public/*",
			url:     "https://Example.Com/public/ok",
			allowed: true,
		},
		{
			name:    "uppercase pattern host matches lowercase request host",
			pattern: "https://EXAMPLE.COM/public/*",
			url:     "https://example.com/public/ok",
			allowed: true,
		},
		{
			name:    "wildcard uppercase pattern host matches mixedcase request host",
			pattern: "https://*.EXAMPLE.COM/public/*",
			url:     "https://Api.Example.Com/public/ok",
			allowed: true,
		},
		{
			name:    "character class host preserves case sensitivity",
			pattern: "https://[a-z].example.com/public/*",
			url:     "https://A.example.com/public/ok",
			allowed: false,
		},
		{
			name:    "literal Unicode hostname matches encoded request host",
			pattern: "https://bücher.example/*",
			url:     "https://bücher.example/api",
			allowed: true,
		},
		{
			name:    "literal Unicode path matches escaped request path",
			pattern: "https://example.com/café/*",
			url:     "https://example.com/café/menu",
			allowed: true,
		},
		{
			name:    "slash class scheme separators match literal delimiter",
			pattern: "https:[/][/]example.com/*",
			url:     "https://example.com/api",
			allowed: true,
		},
		{
			name:    "escaped path separator matches literal delimiter",
			pattern: `https://example.com\/api/*`,
			url:     "https://example.com/api/resource",
			allowed: true,
		},
		{
			name:    "escaped class opener does not delimit query",
			pattern: `https://example.com/api\[?]tenant=trusted`,
			url:     "https://example.com/api?tenant=trusted",
		},
		{
			name:    "authority alternative preserves anonymous host",
			pattern: "https://{api.example.com,user:pass@api.example.com}/*",
			url:     "https://api.example.com/api",
			allowed: true,
		},
		{ //nolint:gosec // Synthetic URL credentials verify userinfo alternatives.
			name:    "authority alternative preserves authenticated host",
			pattern: "https://{api.example.com,user:pass@api.example.com}/*",
			url:     "https://user:pass@api.example.com/api",
			allowed: true,
		},
		{
			name:    "escaped userinfo delimiter matches authenticated host",
			pattern: `https://user\@example.com/*`,
			url:     "https://user@example.com/api",
			allowed: true,
		},
		{
			name:    "at-sign class matches authenticated host",
			pattern: "https://user[@]example.com/*",
			url:     "https://user@example.com/api",
			allowed: true,
		},
		{
			name:    "at-sign containing class matches authenticated host",
			pattern: "https://user[a@]example.com/*",
			url:     "https://user@example.com/api",
			allowed: true,
		},
		{
			name:    "terminal at-sign class preserves hostname branch",
			pattern: "https://api.example.co[m@]/*",
			url:     "https://api.example.com/api",
			allowed: true,
		},
		{
			name:    "nested host alternatives match",
			pattern: "https://{api,{metrics,logs}}.example.com/*",
			url:     "https://logs.example.com/api",
			allowed: true,
		},
		{
			name:    "authority alternatives can include path branches",
			pattern: "https://{api.example.com/v1,metrics.example.com/v2}/*",
			url:     "https://metrics.example.com/v2/api",
			allowed: true,
		},
		{
			name:    "authority alternatives preserve first path branch",
			pattern: "https://{api.example.com/v1,metrics.example.com/v2}/*",
			url:     "https://api.example.com/v1/api",
			allowed: true,
		},
		{
			name:    "path brace alternatives do not count as host alternatives",
			pattern: "https://example.com/{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}",
			url:     "https://example.com/aaaaaaaaa",
			allowed: true,
		},
		{
			name:    "query brace alternatives do not count as host alternatives",
			pattern: "https://example.com/api?x={a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}",
			url:     "https://example.com/api?x=aaaaaaaaa",
			allowed: true,
		},
		{
			name:    "mixed DNS and IPv6 alternatives reject zone suffix",
			pattern: `http://{*.example.com,\[::2\]}:*/*`,
			url:     "http://[::1%25.example.com:80]:8080/api",
		},
		{
			name:    "mixed DNS and IPv6 alternatives allow IPv6 branch",
			pattern: `http://{*.example.com,\[::2\]}:*/*`,
			url:     "http://[::2]:8080/api",
			allowed: true,
		},
		{
			name:    "single host alternative preserves suffix",
			pattern: "http://{*}.example.com:*/*",
			url:     "http://[::1%25.example.com:80]:8080/api",
		},
		{
			name:    "DNS-like suffix rejects zone identifier",
			pattern: "http://*-internal:*/*",
			url:     "http://[::1%25-internal:80]:8080/api",
		},
		{
			name:    "escaped zoned IPv6 address matches",
			pattern: `http://\[fe80::1%25eth0\]:8080/*`,
			url:     "http://[fe80::1%25eth0]:8080/api",
			allowed: true,
		},
		{
			name:    "escaped percent zone delimiter matches",
			pattern: `http://\[fe80::1\%25eth0\]:8080/*`,
			url:     "http://[fe80::1%25eth0]:8080/api",
			allowed: true,
		},
		{
			name:    "zoned IPv6 wildcard address matches",
			pattern: `http://\[fe80::*%25eth0\]:8080/*`,
			url:     "http://[fe80::1%25eth0]:8080/api",
			allowed: true,
		},
		{
			name:    "hostname character class matches",
			pattern: "https://[ab].example.com/*",
			url:     "https://a.example.com/api",
			allowed: true,
		},
		{
			name:    "scheme glob matches HTTP",
			pattern: "http*://example.com/*",
			url:     "http://example.com/api",
			allowed: true,
		},
		{
			name:    "scheme glob matches HTTPS",
			pattern: "http*://example.com/*",
			url:     "https://example.com/api",
			allowed: true,
		},
		{ //nolint:gosec // Synthetic URL credentials verify userinfo matching.
			name:    "userinfo pattern matches authenticated target",
			pattern: "https://user:pass@example.com/*",
			url:     "https://user:pass@example.com/api",
			allowed: true,
		},
		{ //nolint:gosec // Synthetic URL credentials verify userinfo matching.
			name:    "userinfo pattern rejects different credentials",
			pattern: "https://user:pass@example.com/*",
			url:     "https://other:pass@example.com/api",
		},
		{ //nolint:gosec // Synthetic URL credentials verify userinfo matching.
			name:    "pattern without userinfo rejects authenticated target",
			pattern: "https://example.com/*",
			url:     "https://user:pass@example.com/api",
		},
		{
			name:    "single-character path glob remains in the path",
			pattern: "https://example.com/api/v?/query",
			url:     "https://example.com/api/v1/query",
			allowed: true,
		},
		{
			name:    "path and query globs remain separate",
			pattern: "https://example.com/api/v?/query?tenant=*",
			url:     "https://example.com/api/v1/query?tenant=trusted",
			allowed: true,
		},
		{
			name:    "single-character extension glob remains in path before query",
			pattern: "https://example.com/releases/v?.json?download=*",
			url:     "https://example.com/releases/v1.json?download=yes",
			allowed: true,
		},
		{
			name:    "multiple single-character extension globs remain before query",
			pattern: "https://example.com/releases/v??.json?download=*",
			url:     "https://example.com/releases/v10.json?download=yes",
			allowed: true,
		},
		{
			name:    "double single-character path globs precede query",
			pattern: "https://example.com/api/v??tenant=*",
			url:     "https://example.com/api/v1?tenant=trusted",
			allowed: true,
		},
		{
			name:    "single-character hyphenated path glob precedes query",
			pattern: "https://example.com/api/v?-stable?tenant=*",
			url:     "https://example.com/api/v1-stable?tenant=trusted",
			allowed: true,
		},
		{
			name:    "single-character beta path suffix precedes query",
			pattern: "https://example.com/api/v?beta?tenant=*",
			url:     "https://example.com/api/v1beta?tenant=trusted",
			allowed: true,
		},
		{
			name:    "single-character underscore beta path suffix precedes query",
			pattern: "https://example.com/api/v?_beta?tenant=*",
			url:     "https://example.com/api/v1_beta?tenant=trusted",
			allowed: true,
		},
		{
			name:    "opening brace in path character class stays literal",
			pattern: "https://example.com/api/[!{}]*?tenant=*",
			url:     "https://example.com/api/value?tenant=trusted",
			allowed: true,
		},
		{
			name:    "terminal path wildcard remains a path glob",
			pattern: "https://example.com/api/v?",
			url:     "https://example.com/api/v1",
			allowed: true,
		},
		{
			name:    "path wildcard followed by star remains a path glob",
			pattern: "https://example.com/api/v?*",
			url:     "https://example.com/api/v12",
			allowed: true,
		},
		{
			name:    "question mark character class remains in path",
			pattern: "https://example.com/api[?]tenant=*",
			url:     "https://example.com/api?tenant=trusted",
			allowed: true,
		},
		{
			name:    "domain wildcard rejects bracketed IPv6 target",
			pattern: "http://*.example.com:*/*",
			url:     "http://[::1%25.example.com:80]:8080/api",
		},
		{
			name:    "domain wildcard rejects unbracketed IPv6 target",
			pattern: "http://*.example.com:*/*",
			url:     "http://::1%25.example.com:80:8080/api",
		},
		{
			name:    "IPv6 wildcard cannot consume zone delimiter",
			pattern: `http://\[*:1234\]:8080/*`,
			url:     "http://[::1%25:1234]:8080/api",
		},
		{
			name:    "IPv6 zone class cannot become delimiter",
			pattern: `http://\[*:12[%25]\]:8080/*`,
			url:     "http://[::1%25:122]:8080/api",
		},
		{
			name:    "IPv6 address wildcard cannot consume explicit zone",
			pattern: `http://\[*:1234%25eth0\]:8080/*`,
			url:     "http://[::1%25:1234%25eth0]:8080/api",
		},
		{
			name:    "negated host class rejects bracketed IPv6 target",
			pattern: "http://[!a]*.example.com:*/*",
			url:     "http://[::1%25.example.com:80]:8080/api",
		},
		{
			name:    "encoded path glob character remains literal",
			pattern: "https://example.com/objects/%2A",
			url:     "https://example.com/objects/%2A",
			allowed: true,
		},
		{
			name:    "encoded path glob character cannot widen access",
			pattern: "https://example.com/objects/%2A",
			url:     "https://example.com/objects/private",
		},
		{
			name:    "intentionally written path glob still matches",
			pattern: "https://example.com/objects/*",
			url:     "https://example.com/objects/private",
			allowed: true,
		},
		{
			name:    "wildcard matches a nested path on the allowed host",
			pattern: "https://artifacthub.io/*",
			url:     "https://artifacthub.io/api/v1/packages/search",
			allowed: true,
		},
		{
			name:    "wildcard matches a nested path even with a query string",
			pattern: "https://artifacthub.io/*",
			url:     "https://artifacthub.io/api/v1/packages/search?query=up",
			allowed: true,
		},
		{
			name:    "double star matches across path segments",
			pattern: "https://prometheus.example.com/**",
			url:     "https://prometheus.example.com/api/v1/query",
			allowed: true,
		},
		{
			name:    "subdomain wildcard does not match host with allowed suffix in the path",
			pattern: "https://*.example.com",
			url:     "https://evil.com/a.example.com",
			allowed: false,
		},
		{
			name:    "wildcard does not cross the path boundary onto another host",
			pattern: "https://prometheus.example.com/*",
			url:     "https://prometheus.example.com.evil.com/api",
			allowed: false,
		},
		{
			name:    "wildcard does not cross the query boundary onto another host",
			pattern: "https://*.example.com",
			url:     "https://evil.com?target=.example.com",
			allowed: false,
		},
		{
			name:    "wildcard does not cross the fragment boundary onto another host",
			pattern: "https://*.example.com",
			url:     "https://evil.com#.example.com",
			allowed: false,
		},
		{
			name:    "unrelated host is rejected",
			pattern: "https://*.example.com",
			url:     "https://evil.com",
			allowed: false,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			config := &HeadlampConfig{
				HeadlampConfig: &headlampconfig.HeadlampConfig{
					HeadlampCFG: &headlampconfig.HeadlampCFG{
						ProxyURLs: []string{tc.pattern},
					},
				},
			}

			allowed, err := config.proxyURLAllowed(tc.url)

			require.NoError(t, err)
			assert.Equal(t, tc.allowed, allowed)
		})
	}
}

func newLargeBodyUpstream(t *testing.T, size int) *httptest.Server {
	t.Helper()

	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		chunk := bytes.Repeat([]byte("a"), 64*1024)

		w.Header().Set("Content-Type", "application/octet-stream")
		w.WriteHeader(http.StatusOK)

		written := 0
		for written < size {
			toWrite := chunk
			if remaining := size - written; remaining < len(chunk) {
				toWrite = chunk[:remaining]
			}

			n, err := w.Write(toWrite)
			if err != nil {
				return
			}

			written += n
		}
	}))
}

func newExternalProxyHandler(t *testing.T, upstream string) http.Handler {
	t.Helper()

	upstreamURL, err := url.Parse(upstream)
	if err != nil {
		t.Fatal(err)
	}

	return createHeadlampHandler(newTestHandlerCtx(t), &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:    false,
				ProxyURLs:       []string{upstreamURL.String()},
				KubeConfigStore: kubeconfig.NewContextStore(),
			},
			Cache: cache.New[interface{}](),
		},
	})
}

func newExternalProxyE2EServer(t *testing.T, patterns []string) *httptest.Server {
	t.Helper()
	t.Setenv("HEADLAMP_BACKEND_TOKEN", "")

	config := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:    false,
				ProxyURLs:       patterns,
				KubeConfigStore: kubeconfig.NewContextStore(),
			},
			Cache: cache.New[interface{}](),
		},
	}

	server := httptest.NewServer(createHeadlampHandler(newTestHandlerCtx(t), config))
	t.Cleanup(server.Close)

	return server
}

func externalProxyE2ERequest(t *testing.T, server, target string) (int, string) {
	t.Helper()

	req, err := http.NewRequestWithContext(
		context.Background(), http.MethodGet, server+"/externalproxy", nil,
	)
	require.NoError(t, err)
	req.Header.Set("proxy-to", target)

	response, err := http.DefaultClient.Do(req)
	require.NoError(t, err)
	t.Cleanup(func() { _ = response.Body.Close() })

	body, err := io.ReadAll(response.Body)
	require.NoError(t, err)

	return response.StatusCode, string(body)
}

func reserveExternalProxyPortSet(t *testing.T) (int, []net.Listener) {
	t.Helper()

	for base := 3000; base < 6500; base++ {
		addresses := []string{
			net.JoinHostPort("127.0.0.1", strconv.Itoa(base*10+7)),
			net.JoinHostPort("127.0.0.1", strconv.Itoa(base)),
			net.JoinHostPort("127.0.0.1", strconv.Itoa(base*10+17)),
		}
		listeners := make([]net.Listener, 0, len(addresses))

		for _, address := range addresses {
			listener, err := (&net.ListenConfig{}).Listen(context.Background(), "tcp4", address)
			if err != nil {
				for _, reserved := range listeners {
					_ = reserved.Close()
				}

				listeners = nil

				break
			}

			listeners = append(listeners, listener)
		}

		if len(listeners) == len(addresses) {
			return base, listeners
		}
	}

	t.Fatal("could not reserve local external-proxy test ports")

	return 0, nil
}

func startExternalProxyDestination(
	t *testing.T,
	listener net.Listener,
	hits *atomic.Int32,
	name string,
) *httptest.Server {
	t.Helper()

	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		w.Header().Set("Content-Type", "text/plain")
		_, _ = w.Write([]byte(name))
	}))
	require.NoError(t, server.Listener.Close())

	server.Listener = listener
	server.Start()
	t.Cleanup(server.Close)

	return server
}

//nolint:funlen // Exercise allow/deny variants through a real external-proxy HTTP server.
func TestExternalProxyPortWildcardE2E(t *testing.T) {
	base, listeners := reserveExternalProxyPortSet(t)
	allowedHits := &atomic.Int32{}
	shortPortHits := &atomic.Int32{}
	otherPortHits := &atomic.Int32{}
	allowed := startExternalProxyDestination(t, listeners[0], allowedHits, "allowed")
	shortPort := startExternalProxyDestination(t, listeners[1], shortPortHits, "short")
	otherPort := startExternalProxyDestination(t, listeners[2], otherPortHits, "other")

	portPatterns := []struct {
		name    string
		pattern string
	}{
		{name: "question wildcard", pattern: strconv.Itoa(base) + "?"},
		{name: "star wildcard", pattern: strconv.Itoa(base) + "7*"},
		{name: "class wildcard", pattern: strconv.Itoa(base) + "[7]"},
		{name: "brace wildcard", pattern: strconv.Itoa(base) + "{7,8}"},
	}

	for _, test := range portPatterns {
		t.Run(test.name, func(t *testing.T) {
			pattern := fmt.Sprintf(
				"http://127.0.0.1:%s/api/{v1,v2}?tenant=*",
				test.pattern,
			)
			literalPattern := fmt.Sprintf(
				"http://127.0.0.1:%s/literal?tenant=[?]",
				test.pattern,
			)
			proxy := newExternalProxyE2EServer(t, []string{pattern, literalPattern})
			allowedTarget := allowed.URL + "/api/v2?tenant=trusted"

			status, body := externalProxyE2ERequest(t, proxy.URL, allowedTarget)
			assert.Equal(t, http.StatusOK, status)
			assert.Equal(t, "allowed", body)

			status, _ = externalProxyE2ERequest(
				t, proxy.URL, allowed.URL+"/literal?tenant=?",
			)
			assert.Equal(t, http.StatusOK, status)

			allowedBefore := allowedHits.Load()
			shortBefore := shortPortHits.Load()
			otherBefore := otherPortHits.Load()

			status, _ = externalProxyE2ERequest(
				t, proxy.URL, shortPort.URL+"?/api/v2?tenant=trusted",
			)
			assert.Equal(t, http.StatusBadRequest, status)

			status, _ = externalProxyE2ERequest(
				t, proxy.URL, otherPort.URL+"/api/v2?tenant=trusted",
			)
			assert.Equal(t, http.StatusBadRequest, status)

			status, _ = externalProxyE2ERequest(
				t, proxy.URL, allowed.URL+"/wrong?tenant=trusted",
			)
			assert.Equal(t, http.StatusBadRequest, status)

			status, _ = externalProxyE2ERequest(
				t, proxy.URL, allowed.URL+"/literal?tenant=X",
			)
			assert.Equal(t, http.StatusBadRequest, status)

			status, _ = externalProxyE2ERequest(
				t, proxy.URL, strings.Replace(allowedTarget, "127.0.0.1", "localhost", 1),
			)
			assert.Equal(t, http.StatusBadRequest, status)

			assert.Equal(t, allowedBefore, allowedHits.Load())
			assert.Equal(t, shortBefore, shortPortHits.Load())
			assert.Equal(t, otherBefore, otherPortHits.Load())
		})
	}

	intendedPortPrefix := strconv.Itoa((base*10 + 7) / 100)
	terminalPortPatterns := []struct {
		name    string
		pattern string
	}{
		{
			name:    "terminal question wildcard",
			pattern: strconv.Itoa(base) + "?",
		},
		{
			name:    "terminal question and star",
			pattern: strconv.Itoa(base) + "?*",
		},
		{
			name:    "terminal question and class",
			pattern: intendedPortPrefix + "?[7]",
		},
		{
			name:    "terminal question and brace",
			pattern: intendedPortPrefix + "?{7,8}",
		},
	}

	for _, test := range terminalPortPatterns {
		t.Run(test.name, func(t *testing.T) {
			pattern := "http://127.0.0.1:" + test.pattern
			proxy := newExternalProxyE2EServer(t, []string{pattern})

			status, body := externalProxyE2ERequest(t, proxy.URL, allowed.URL)
			assert.Equal(t, http.StatusOK, status)
			assert.Equal(t, "allowed", body)

			shortBefore := shortPortHits.Load()

			status, _ = externalProxyE2ERequest(
				t, proxy.URL, shortPort.URL+"?tenant=trusted",
			)
			assert.Equal(t, http.StatusBadRequest, status)
			assert.Equal(t, shortBefore, shortPortHits.Load())
		})
	}

	t.Run("origin only remains path constrained", func(t *testing.T) {
		proxy := newExternalProxyE2EServer(t, []string{allowed.URL})

		status, body := externalProxyE2ERequest(t, proxy.URL, allowed.URL)
		assert.Equal(t, http.StatusOK, status)
		assert.Equal(t, "allowed", body)

		allowedBefore := allowedHits.Load()

		status, _ = externalProxyE2ERequest(t, proxy.URL, allowed.URL+"/admin")
		assert.Equal(t, http.StatusBadRequest, status)
		assert.Equal(t, allowedBefore, allowedHits.Load())
	})
}

func TestExternalProxyIPv6BoundaryE2E(t *testing.T) {
	allowedListener, err := (&net.ListenConfig{}).Listen(context.Background(), "tcp6", "[::1]:0")
	if err != nil {
		t.Skipf("IPv6 loopback is unavailable: %v", err)
	}

	deniedListener, err := (&net.ListenConfig{}).Listen(context.Background(), "tcp6", "[::1]:0")
	if err != nil {
		_ = allowedListener.Close()

		t.Skipf("second IPv6 loopback listener is unavailable: %v", err)
	}

	allowedHits := &atomic.Int32{}
	deniedHits := &atomic.Int32{}
	allowed := startExternalProxyDestination(t, allowedListener, allowedHits, "ipv6-allowed")
	denied := startExternalProxyDestination(t, deniedListener, deniedHits, "ipv6-denied")
	allowedPort := strconv.Itoa(allowedListener.Addr().(*net.TCPAddr).Port)
	pattern := `http://\[::1\]:` + allowedPort + "/api/*"
	proxy := newExternalProxyE2EServer(t, []string{pattern})

	status, body := externalProxyE2ERequest(t, proxy.URL, allowed.URL+"/api/v1")
	assert.Equal(t, http.StatusOK, status)
	assert.Equal(t, "ipv6-allowed", body)

	allowedBefore := allowedHits.Load()

	status, _ = externalProxyE2ERequest(t, proxy.URL, denied.URL+"/api/v1")
	assert.Equal(t, http.StatusBadRequest, status)

	status, _ = externalProxyE2ERequest(
		t, proxy.URL, "http://127.0.0.1:"+allowedPort+"/api/v1",
	)
	assert.Equal(t, http.StatusBadRequest, status)

	status, _ = externalProxyE2ERequest(
		t, proxy.URL, denied.URL+"?/api/v1",
	)
	assert.Equal(t, http.StatusBadRequest, status)

	assert.Equal(t, allowedBefore, allowedHits.Load())
	assert.Zero(t, deniedHits.Load())
}

func TestProxyURLAllowedPreservesIPv6Spelling(t *testing.T) {
	for _, test := range []struct {
		pattern string
		target  string
	}{
		{
			pattern: `http://\[0:0:0:0:0:0:0:1\]:8080/*`,
			target:  "http://[0:0:0:0:0:0:0:1]:8080/api",
		},
		{
			pattern: `http://\[2001:DB8::1\]:8080/*`,
			target:  "http://[2001:DB8::1]:8080/api",
		},
	} {
		config := &HeadlampConfig{
			HeadlampConfig: &headlampconfig.HeadlampConfig{
				HeadlampCFG: &headlampconfig.HeadlampCFG{
					ProxyURLs: []string{test.pattern},
				},
			},
		}

		allowed, err := config.proxyURLAllowed(test.target)
		require.NoError(t, err)
		assert.True(t, allowed, test.pattern)
	}
}

func TestProxyURLAllowedAvoidsPlaceholderCollisions(t *testing.T) {
	config := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				ProxyURLs: []string{"https://example.com/771900000000/*"},
			},
		},
	}

	allowed, err := config.proxyURLAllowed("https://example.com/771900000000/api")
	require.NoError(t, err)
	assert.True(t, allowed)
}

func TestProxyURLAllowedAvoidsDecodedUserinfoPlaceholderCollisions(t *testing.T) {
	const encodedUser = "%37%37%31%39%30%30%30%30%30%30%30%30"

	config := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				ProxyURLs: []string{"https://" + encodedUser + "@example.com/*"},
			},
		},
	}

	allowed, err := config.proxyURLAllowed(
		"https://" + encodedUser + "@example.com/api",
	)
	require.NoError(t, err)
	assert.True(t, allowed)

	allowed, err = config.proxyURLAllowed("https://other@example.com/api")
	require.NoError(t, err)
	assert.False(t, allowed)
}

func TestProxyURLAllowedDoesNotReinterpretAuthorityQuestion(t *testing.T) {
	for _, test := range []struct {
		pattern string
		target  string
	}{
		{
			pattern: "http://grafana:80?1",
			target:  "http://grafana:80?1",
		},
		{
			pattern: "http://grafana?wsdl",
			target:  "http://grafana-wsdl",
		},
		{
			pattern: "http://a?b*?",
			target:  "http://axb.example.com?",
		},
	} {
		config := &HeadlampConfig{
			HeadlampConfig: &headlampconfig.HeadlampConfig{
				HeadlampCFG: &headlampconfig.HeadlampCFG{
					ProxyURLs: []string{test.pattern},
				},
			},
		}

		allowed, err := config.proxyURLAllowed(test.target)
		require.NoError(t, err)
		assert.False(t, allowed, test.pattern)
	}

	portConfig := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				ProxyURLs: []string{"http://grafana:80?1"},
			},
		},
	}

	allowed, err := portConfig.proxyURLAllowed("http://grafana:8011")
	require.NoError(t, err)
	assert.True(t, allowed)
}

func TestProxyURLAllowedPreventsAmbiguousQueryPathCrossing(t *testing.T) {
	config := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				ProxyURLs: []string{"https://service.example/api?*"},
			},
		},
	}

	allowed, err := config.proxyURLAllowed(
		"https://service.example/api?tenant=trusted",
	)
	require.NoError(t, err)
	assert.True(t, allowed)

	allowed, err = config.proxyURLAllowed("https://service.example/api/admin")
	require.NoError(t, err)
	assert.False(t, allowed)
}

func TestProxyURLAllowedDoesNotRewriteEscapedQuestionStar(t *testing.T) {
	config := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				ProxyURLs: []string{`https://example.com/api\?*`},
			},
		},
	}

	allowed, err := config.proxyURLAllowed("https://example.com/api?tenant=trusted")
	require.NoError(t, err)
	assert.True(t, allowed)

	allowed, err = config.proxyURLAllowed("https://example.com/api[!/]private")
	require.NoError(t, err)
	assert.False(t, allowed)
}

//nolint:funlen // Table covers the six compatibility/security boundaries in one matrix.
func TestSimplifiedProxyURLCompatibilityRegressions(t *testing.T) {
	for _, test := range []struct {
		name    string
		pattern string
		target  string
		allowed bool
	}{
		{
			name:    "hash host class retains suffix",
			pattern: "https://*[a#].example.com/*",
			target:  "https://evil.com",
		},
		{
			name:    "question glob retains mixed fragment class suffix",
			pattern: "https://*?.com[a#].example.com/*",
			target:  "https://evil.com",
		},
		{
			name:    "question glob lookahead cannot consume explicit query delimiter",
			pattern: "http://localhost?.example.com[?]tenant=*",
			target:  "http://localhost?tenant=trusted",
		},
		{
			name:    "question glob lookahead cannot consume mixed delimiter class",
			pattern: "http://localhost?.example.com[?#]tenant=*",
			target:  "http://localhost#tenant=trusted",
		},
		{
			name:    "question glob before explicit query delimiter matches suffix",
			pattern: "http://localhost?.example.com[?]tenant=*",
			target:  "http://localhost1.example.com?tenant=trusted",
			allowed: true,
		},
		{
			name:    "question glob ignores equals inside hostname class",
			pattern: "http://localhost?.[a=]example.com[?]tenant=*",
			target:  "http://localhost1.aexample.com?tenant=trusted",
			allowed: true,
		},
		{
			name:    "hostname class equals cannot drop required suffix",
			pattern: "http://localhost?.[a=]example.com[?]tenant=*",
			target:  "http://localhost?tenant=trusted",
		},
		{
			name:    "question host class retains suffix",
			pattern: "https://*[!?].example.com/*",
			target:  "https://evil.com",
		},
		{
			name:    "fragment host class retains compound suffix",
			pattern: "https://*[./]com[ab#].example.com/*",
			target:  "https://evil.com/com",
		},
		{
			name:    "mixed hash class cannot fragment origin rule",
			pattern: "http://*[a#]internal",
			target:  "http://evil.com",
		},
		{
			name:    "negated question class cannot fragment origin rule",
			pattern: "http://*[!?]internal",
			target:  "http://evil.com",
		},
		{
			name:    "escaped slash remains class data",
			pattern: `https://api[a\/]example.com/*`,
			target:  "https://apiaexample.com/api",
			allowed: true,
		},
		{
			name:    "mixed question slash class retains slash alternative",
			pattern: "https://example.com[/?]api/*",
			target:  "https://example.com/api/resource",
			allowed: true,
		},
		{
			name:    "reversed mixed fragment query class retains fragment alternative",
			pattern: "https://example.com[#?]*",
			target:  "https://example.com#view",
			allowed: true,
		},
		{
			name:    "nested opening bracket remains class data",
			pattern: "https://api[a[/]example.com/*",
			target:  "https://apiaexample.com/api",
			allowed: true,
		},
		{
			name:    "escaped closing bracket remains class data",
			pattern: `https://api[a\]?].example.com/*`,
			target:  "https://apia.example.com/api",
			allowed: true,
		},
		{
			name:    "escaped class delimiter remains hostname data",
			pattern: `https://api[a\]:]example.com/*`,
			target:  "https://apiaexample.com/api",
			allowed: true,
		},
		{
			name:    "negated mixed class remains hostname data",
			pattern: `https://api[!/?#]example.com/*`,
			target:  "https://apixexample.com/api",
			allowed: true,
		},
		{
			name:    "authority brace wildcard cannot become query",
			pattern: "https://internal{?*,.example.com}",
			target:  "https://internal?tenant=trusted",
		},
		{
			name:    "escaped query brace atom stays inside query",
			pattern: `https://example.com/api?tenant={foo\?bar,baz}`,
			target:  "https://example.com/apiXtenant=foo?bar,baz}",
		},
		{
			name:    "uppercase query on explicit port",
			pattern: "https://grafana:8443?Tenant=trusted",
			target:  "https://grafana:8443?Tenant=trusted",
			allowed: true,
		},
		{
			name:    "standard TLS port query",
			pattern: "https://grafana:443?tenant=*",
			target:  "https://grafana:443?tenant=trusted",
			allowed: true,
		},
		{
			name:    "explicit port wildcard query key",
			pattern: "https://grafana:8443?*=trusted",
			target:  "https://grafana:8443?tenant=trusted",
			allowed: true,
		},
		{
			name:    "standard HTTP port query",
			pattern: "http://grafana:80?tenant=*",
			target:  "http://grafana:80?tenant=trusted",
			allowed: true,
		},
		{
			name:    "IPv6 class before single wildcard",
			pattern: `http://\[2001:db8::[12]:?\]:8080/*`,
			target:  "http://[2001:db8::1:2]:8080/api",
			allowed: true,
		},
		{
			name:    "IPv6 escaped class close before address close",
			pattern: `http://\[::[1\]2]\]:8080/*`,
			target:  "http://[::1]:8080/api",
			allowed: true,
		},
		{
			name: "escaped origin query alternatives stay outside host limit",
			pattern: `https://example.com\?x=` +
				strings.Repeat("{a,b}", 9),
			target:  "https://example.com?x=bbbbbbbbb",
			allowed: true,
		},
		{
			name: "class origin query alternatives stay outside host limit",
			pattern: "https://example.com[?]x=" +
				strings.Repeat("{a,b}", 9),
			target:  "https://example.com?x=bbbbbbbbb",
			allowed: true,
		},
		{
			name: "flag query alternatives stay outside host limit",
			pattern: "https://example.com/api?" +
				strings.Repeat("{a?xy,b}", 9),
			target:  "https://example.com/api?bbbbbbbbb",
			allowed: true,
		},
		{
			name: "query-contained delimiter braces stay outside host limit",
			pattern: "https://example.com/api?x=" +
				strings.Repeat("{?a,b}", 9),
			target:  "https://example.com/api?x=bbbbbbbbb",
			allowed: true,
		},
		{
			name:    "short query in brace path alternative",
			pattern: "https://example.com/{api?x,public}",
			target:  "https://example.com/api?x",
			allowed: true,
		},
		{
			name:    "one-character prefix short query in brace path alternative",
			pattern: "https://example.com/{a?b,public}",
			target:  "https://example.com/a?b",
			allowed: true,
		},
		{
			name:    "one-character prefix star query in brace path alternative",
			pattern: "https://example.com/{a?*,public}",
			target:  "https://example.com/a?tenant=trusted",
			allowed: true,
		},
		{
			name:    "star query in brace path alternative",
			pattern: "https://example.com/{api?*,public}",
			target:  "https://example.com/api?tenant=trusted",
			allowed: true,
		},
		{
			name:    "port alternatives after fixed host",
			pattern: "https://example.com{:8080,:9090}/*",
			target:  "https://example.com:9090/api",
			allowed: true,
		},
		{
			name:    "authority port alternatives",
			pattern: "https://{api.example.com:8443,metrics.example.com:9443}/*",
			target:  "https://metrics.example.com:9443/api",
			allowed: true,
		},
		{
			name:    "host and port braces cannot match different alternatives",
			pattern: "http://{127.0.0.1,127.0.0.*80*}/*",
			target:  "http://127.0.0.1:8080/admin",
		},
		{
			name:    "path and query braces cannot match different alternatives",
			pattern: "https://example.com/{public,*private}",
			target:  "https://example.com/public?private",
		},
		{
			name: "origin query braces stay outside host limit",
			pattern: "https://example.com?x=" +
				strings.Repeat("{a,b}", 9),
			target:  "https://example.com?x=bbbbbbbbb",
			allowed: true,
		},
		{
			name:    "origin query value wildcard after equals",
			pattern: "https://example.com?tenant=?trusted",
			target:  "https://example.com?tenant=atrusted",
			allowed: true,
		},
		{
			name:    "explicit port query with underscore key",
			pattern: "https://grafana:8443?_tenant=trusted",
			target:  "https://grafana:8443?_tenant=trusted",
			allowed: true,
		},
		{
			name:    "explicit port query with dollar key",
			pattern: "https://grafana:8443?$tenant=trusted",
			target:  "https://grafana:8443?$tenant=trusted",
			allowed: true,
		},
		{
			name:    "explicit port query with numeric key",
			pattern: "https://grafana:8443?1tenant=trusted",
			target:  "https://grafana:8443?1tenant=trusted",
			allowed: true,
		},
		{
			name:    "nested mutually exclusive host alternatives",
			pattern: "https://{{a,b,c,d},{e,f,g,h},{i,j,k,l},{m,n,o,p}}.example.com/*",
			target:  "https://p.example.com/api",
			allowed: true,
		},
		{
			name:    "numeric port suffix cannot become short-port query",
			pattern: "http://grafana:8?80[?]tenant=trusted",
			target:  "http://grafana:8?80?tenant=trusted",
		},
		{
			name:    "numeric port suffix with explicit query matches",
			pattern: "http://grafana:8?80[?]tenant=trusted",
			target:  "http://grafana:8080?tenant=trusted",
			allowed: true,
		},
		{
			name:    "host brace wildcard permits service port",
			pattern: "http://{192.168.*,10.*}/*",
			target:  "http://192.168.1.10:9090/metrics",
			allowed: true,
		},
		{
			name:    "host brace wildcard permits IPv6",
			pattern: "http://{*,grafana}:9090/metrics",
			target:  "http://[2001:db8::1]:9090/metrics",
			allowed: true,
		},
		{
			name:    "nested path glob preserves question-star suffix",
			pattern: "https://example.com/*/v?*",
			target:  "https://example.com/api/nested/v12",
			allowed: true,
		},
		{
			name:    "origin query class can match fragment branch",
			pattern: "https://example.com?tenant=[?#]trusted",
			target:  "https://example.com?tenant=#trusted",
			allowed: true,
		},
		{
			name:    "adjacent path wildcard preserves query brace",
			pattern: "https://example.com/v?{?tenant=trusted,/public}",
			target:  "https://example.com/v1?tenant=trusted",
			allowed: true,
		},
		{
			name:    "escaped host-adjacent query wildcard",
			pattern: `https://*.example.com\?tenant=?trusted`,
			target:  "https://api.example.com?tenant=atrusted",
			allowed: true,
		},
		{
			name:    "class host-adjacent query wildcard",
			pattern: `https://*.example.com[?]tenant=?trusted`,
			target:  "https://api.example.com?tenant=atrusted",
			allowed: true,
		},
		{
			name: "long query braces stay native",
			pattern: "https://example.com/api?x=" +
				strings.Repeat("{a?xy,b}", 9),
			target:  "https://example.com/api?x=bbbbbbbbb",
			allowed: true,
		},
		{
			name:    "concatenated host brace alternatives allow service port",
			pattern: "http://{192,10}.{168.*,0.*}/*",
			target:  "http://192.168.1.10:9090/metrics",
			allowed: true,
		},
		{
			name:    "scheme question glob does not suppress query braces",
			pattern: "http?://example.com/api{?tenant=trusted,/public}",
			target:  "https://example.com/api?tenant=trusted",
			allowed: true,
		},
		{
			name:    "path question glob does not suppress query braces",
			pattern: "https://example.com/v?/{api?wsdl,public}",
			target:  "https://example.com/v1/api?wsdl",
			allowed: true,
		},
		{
			name:    "path question suffix does not suppress query braces",
			pattern: "https://example.com/v?.json/{api?wsdl,public}",
			target:  "https://example.com/v1.json/api?wsdl",
			allowed: true,
		},
		{
			name:    "path question word suffix does not suppress query braces",
			pattern: "https://example.com/v?beta/{api?wsdl,public}",
			target:  "https://example.com/v1beta/api?wsdl",
			allowed: true,
		},
		{
			name:    "adjacent path question word suffix preserves query braces",
			pattern: "https://example.com/v?beta{?tenant=trusted,/public}",
			target:  "https://example.com/v1beta?tenant=trusted",
			allowed: true,
		},
		{
			name:    "long path prefix question preserves query braces",
			pattern: "https://example.com/releases/version?{?download=*,/latest}",
			target:  "https://example.com/releases/version1?download=yes",
			allowed: true,
		},
		{ //nolint:gosec // Synthetic credentials verify userinfo delimiter preservation.
			name:    "password with class userinfo delimiter",
			pattern: "https://user:pass[@]example.com/*",
			target:  "https://user:pass@example.com/api",
			allowed: true,
		},
		{ //nolint:gosec // Synthetic credentials verify userinfo delimiter preservation.
			name:    "password with escaped userinfo delimiter",
			pattern: `https://user:pass\@example.com/*`,
			target:  "https://user:pass@example.com/api",
			allowed: true,
		},
		{ //nolint:gosec // Synthetic credentials verify mixed-@ userinfo preservation.
			name:    "password with mixed-at userinfo class",
			pattern: "https://user:pass[a@]example.com/*",
			target:  "https://user:pass@example.com/api",
			allowed: true,
		},
		{
			name:    "percent escape in userinfo class stays literal",
			pattern: "https://[a%2Dz]@example.com/*",
			target:  "https://m@example.com/api",
		},
		{
			name: "query hash-excluding braces stay compact",
			pattern: "https://example.com/api?value=" +
				strings.Repeat("{[!#],x}", 9),
			target:  "https://example.com/api?value=xxxxxxxxx",
			allowed: true,
		},
		{
			name:    "path wildcard before matrix and query brace",
			pattern: "https://example.com/api/v?;mode=prod{?tenant=trusted,/public}",
			target:  "https://example.com/api/v1;mode=prod?tenant=trusted",
			allowed: true,
		},
		{
			name:    "path wildcard equals and query brace",
			pattern: "https://example.com/api/v?=prod{?tenant=trusted,/public}",
			target:  "https://example.com/api/v1=prod?tenant=trusted",
			allowed: true,
		},
		{
			name:    "short star query brace alternative",
			pattern: "https://example.com/api{?*,/public}",
			target:  "https://example.com/api?tenant=trusted",
			allowed: true,
		},
		{
			name:    "short one-character query brace alternative",
			pattern: "https://example.com/api{?x,/public}",
			target:  "https://example.com/api?x",
			allowed: true,
		},
		{
			name: "class path delimiter stays outside host alternatives",
			pattern: "https://example.com[/]" +
				strings.Repeat("{a,b}", 9),
			target:  "https://example.com/bbbbbbbbb",
			allowed: true,
		},
		{
			name:    "escaped path delimiter keeps path question glob",
			pattern: `https://example.com\/v?`,
			target:  "https://example.com/v1",
			allowed: true,
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			config := &HeadlampConfig{
				HeadlampConfig: &headlampconfig.HeadlampConfig{
					HeadlampCFG: &headlampconfig.HeadlampCFG{
						ProxyURLs: []string{test.pattern},
					},
				},
			}

			allowed, err := config.proxyURLAllowed(test.target)
			require.NoError(t, err)
			assert.Equal(t, test.allowed, allowed)
		})
	}
}

func TestProxyURLPatternRejectsSlashClassAuthorityAmbiguity(t *testing.T) {
	for _, pattern := range []string{
		"https://[!/]*?.example.com/*",
		`https://[!\/]*?.example.com/*`,
	} {
		_, err := compileProxyURLPatterns([]string{pattern})
		require.Error(t, err, pattern)
	}
}

func TestProxyURLPatternRejectsHostEqualityQueryInterpretation(t *testing.T) {
	for _, test := range []struct {
		pattern string
		target  string
	}{
		{
			pattern: "http://user:*?@api.example.com/*",
			target:  "http://user:8080?@api.example.com/private",
		},
		{
			pattern: "http://localhost:8080?@api.example.com/*",
			target:  "http://localhost:8080?@api.example.com/private",
		},
	} {
		config := &HeadlampConfig{
			HeadlampConfig: &headlampconfig.HeadlampConfig{
				HeadlampCFG: &headlampconfig.HeadlampCFG{
					ProxyURLs: []string{test.pattern},
				},
			},
		}

		allowed, err := config.proxyURLAllowed(test.target)

		require.Error(t, err, test.pattern)
		assert.False(t, allowed, test.pattern)
	}
}

func TestProxyURLAllowedKeepsDottedFlagQueryOnExplicitPort(t *testing.T) {
	config := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				ProxyURLs: []string{"https://grafana:8443?wsdl.v1"},
			},
		},
	}

	allowed, err := config.proxyURLAllowed("https://grafana:8443?wsdl.v1")
	require.NoError(t, err)
	assert.True(t, allowed)
}

func TestProxyURLPatternKeepsQuestionGlobInsideHostBraces(t *testing.T) {
	config := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				ProxyURLs: []string{
					"http://{*?.example.com/v1,metrics.example.com/v2}/*",
				},
			},
		},
	}

	allowed, err := config.proxyURLAllowed("http://api1.example.com/v1/status")
	require.NoError(t, err)
	assert.True(t, allowed)
}

func TestCompileProxyURLPatternsBoundsBoundaryCandidatesBeforeAllocation(t *testing.T) {
	_, err := compileProxyURLPatterns([]string{
		"https://example.com/" +
			strings.Repeat("[a/]", maxProxyURLCrossComponentAlternatives+1) +
			strings.Repeat("[a#]", maxProxyURLCrossComponentAlternatives+1),
	})

	require.Error(t, err)
	assert.Contains(t, err.Error(), "boundary alternatives")
}

func TestExternalProxyForwarding(t *testing.T) {
	const backendToken = "desktop-token"

	t.Setenv("HEADLAMP_BACKEND_TOKEN", backendToken)

	var forwardedBackendToken string

	proxyServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		forwardedBackendToken = r.Header.Get("X-HEADLAMP_BACKEND-TOKEN")
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusNotFound)

		_, _ = w.Write([]byte(`{"error": "not found"}`))
	}))
	defer proxyServer.Close()

	handler := newExternalProxyHandler(t, proxyServer.URL)

	req, err := http.NewRequestWithContext(context.Background(), "GET", "/externalproxy", nil)
	if err != nil {
		t.Fatal(err)
	}

	req.Header.Set("proxy-to", proxyServer.URL)
	req.Header.Set("X-HEADLAMP_BACKEND-TOKEN", backendToken)

	rr := httptest.NewRecorder()
	handler.ServeHTTP(rr, req)

	assert.Equal(t, http.StatusNotFound, rr.Code)
	assert.Equal(t, "application/json", rr.Header().Get("Content-Type"))
	assert.Equal(t, `{"error": "not found"}`, rr.Body.String())
	assert.Empty(t, forwardedBackendToken)
}

// TestExternalProxyRedirectOutsideAllowlistIsBlocked covers the regression where an allowed
// upstream could redirect the proxy to a URL that was never checked against ProxyURLs,
// letting a response the attacker doesn't control (a 302 from an allowed host) send the
// proxy's request to an arbitrary, non-allowed destination.
func TestExternalProxyRedirectOutsideAllowlistIsBlocked(t *testing.T) {
	var disallowedServerHit bool

	disallowedServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		disallowedServerHit = true

		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("secret"))
	}))
	defer disallowedServer.Close()

	allowedServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, disallowedServer.URL, http.StatusFound)
	}))
	defer allowedServer.Close()

	// Only allowedServer is in the proxy allowlist; disallowedServer is not.
	handler := newExternalProxyHandler(t, allowedServer.URL)

	req, err := http.NewRequestWithContext(context.Background(), "GET", "/externalproxy", nil)
	require.NoError(t, err)

	req.Header.Set("proxy-to", allowedServer.URL)

	rr := httptest.NewRecorder()
	handler.ServeHTTP(rr, req)

	assert.False(t, disallowedServerHit, "the proxy must not follow a redirect to a non-allowed URL")
	assert.NotEqual(t, "secret", rr.Body.String())
	assert.Equal(t, http.StatusBadGateway, rr.Code)
}

// TestExternalProxyRedirectWithinAllowlistSucceeds confirms the redirect re-check doesn't
// break a legitimate redirect to another URL that is itself in the allowlist.
func TestExternalProxyRedirectWithinAllowlistSucceeds(t *testing.T) {
	finalServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("OK"))
	}))
	defer finalServer.Close()

	redirectingServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, finalServer.URL, http.StatusFound)
	}))
	defer redirectingServer.Close()

	handler := createHeadlampHandler(newTestHandlerCtx(t), &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:    false,
				ProxyURLs:       []string{redirectingServer.URL, finalServer.URL},
				KubeConfigStore: kubeconfig.NewContextStore(),
			},
			Cache: cache.New[interface{}](),
		},
	})

	req, err := http.NewRequestWithContext(context.Background(), "GET", "/externalproxy", nil)
	require.NoError(t, err)

	req.Header.Set("proxy-to", redirectingServer.URL)

	rr := httptest.NewRecorder()
	handler.ServeHTTP(rr, req)

	assert.Equal(t, http.StatusOK, rr.Code)
	assert.Equal(t, "OK", rr.Body.String())
}

// TestExternalProxyUpstreamFailures checks that a request that fails before any of
// the response was forwarded is reported to the client as an error.
func TestExternalProxyUpstreamFailures(t *testing.T) {
	var requests atomic.Int32

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)

		if r.URL.Path == "/loop" {
			http.Redirect(w, r, "/loop", http.StatusFound)

			return
		}

		// Announce a body, but close the connection before sending any of it.
		w.Header().Set("Content-Length", "100")
		w.WriteHeader(http.StatusOK)
		assert.NoError(t, http.NewResponseController(w).Flush())
		panic(http.ErrAbortHandler)
	}))
	t.Cleanup(upstream.Close)

	for _, test := range []struct {
		name, path, extraPattern, wantBody string
		wantStatus, wantRequests           int
	}{
		{
			name: "redirect loop", path: "/loop", wantBody: "stopped after 10 redirects",
			wantStatus: http.StatusBadGateway, wantRequests: maxProxyRedirects,
		},
		{
			name: "connection lost before the body", path: "/lost", wantBody: "unexpected EOF",
			wantStatus: http.StatusBadGateway, wantRequests: 1,
		},
		{
			name: "invalid allowlist entry", path: "/loop", extraPattern: "https://example.com/[]",
			wantBody: "failed to compile proxy URL patterns", wantStatus: http.StatusInternalServerError,
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			requests.Store(0)

			patterns := []string{upstream.URL + "/*"}
			if test.extraPattern != "" {
				patterns = append(patterns, test.extraPattern)
			}

			server := newExternalProxyE2EServer(t, patterns)
			status, body := externalProxyE2ERequest(t, server.URL, upstream.URL+test.path)

			assert.Equal(t, test.wantStatus, status)
			assert.Contains(t, body, test.wantBody)
			assert.EqualValues(t, test.wantRequests, requests.Load())
		})
	}
}

func TestExternalProxyStreamsLargeBody(t *testing.T) {
	// 32 MiB is far larger than any internal copy buffer, so a buffering
	// regression is still caught, while staying small enough not to slow down
	// or flake CI on resource-constrained runners.
	const size = 32 * 1024 * 1024

	upstream := newLargeBodyUpstream(t, size)
	defer upstream.Close()

	handler := newExternalProxyHandler(t, upstream.URL)

	srv := httptest.NewServer(handler)
	defer srv.Close()

	req, err := http.NewRequestWithContext(context.Background(), "GET", srv.URL+"/externalproxy", nil)
	if err != nil {
		t.Fatal(err)
	}

	req.Header.Set("proxy-to", upstream.URL)

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}

	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status code = %d, want %d", resp.StatusCode, http.StatusOK)
	}

	read, err := io.Copy(io.Discard, resp.Body)
	if err != nil {
		t.Fatalf("read body: %v", err)
	}

	if read != size {
		t.Errorf("streamed %d bytes, want %d", read, size)
	}
}

func TestExternalProxyTimeout(t *testing.T) {
	originalLimit := externalProxyTimeout
	externalProxyTimeout = 50 * time.Millisecond

	t.Cleanup(func() { externalProxyTimeout = originalLimit })

	proxyServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(100 * time.Millisecond) // Block longer than the timeout
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("OK"))
	}))
	defer proxyServer.Close()

	proxyURL, err := url.Parse(proxyServer.URL)
	require.NoError(t, err)

	cache := cache.New[interface{}]()
	kubeConfigStore := kubeconfig.NewContextStore()

	handler := createHeadlampHandler(newTestHandlerCtx(t), &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:    false,
				ProxyURLs:       []string{proxyURL.String()},
				KubeConfigStore: kubeConfigStore,
			},
			Cache: cache,
		},
	})

	req, err := http.NewRequestWithContext(context.Background(), "GET", "/externalproxy", nil)
	require.NoError(t, err)

	req.Header.Set("proxy-to", proxyURL.String())

	rr := httptest.NewRecorder()
	handler.ServeHTTP(rr, req)

	assert.Equal(t, http.StatusBadGateway, rr.Code)
	assert.Contains(t, rr.Body.String(), "context deadline exceeded")
}

func TestProxyURLTrailingWildcardCaseInsensitiveWithPort(t *testing.T) {
	t.Parallel()

	cfg := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				ProxyURLs: []string{"http://API*/*"},
			},
		},
	}

	allowed, err := cfg.proxyURLAllowed("http://API:9090/api")
	require.NoError(t, err)
	assert.True(t, allowed)

	allowedLower, err := cfg.proxyURLAllowed("http://api:9090/api")
	require.NoError(t, err)
	assert.True(t, allowedLower)
}
