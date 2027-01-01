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
	"errors"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/gobwas/glob"
)

var errProxyURLPathCorrelationLimit = errors.New("proxy URL path correlation limit reached")

const (
	// Limit one allowlist entry's host alternatives before compiling matchers.
	maxProxyURLHostAlternatives = 256
	// Limit all ambiguous component interpretations for one allowlist entry.
	maxProxyURLCrossComponentAlternatives = 256
	// Bound request-time path branch correlation while keeping compact native
	// gobwas alternatives effective.
	maxProxyURLPathAlternatives = 65536
	// Keep authorization correlation bounded while allowing the documented
	// compact late-branch cases to complete.
	maxProxyURLPathCorrelationSteps = 4096
	maxProxyURLPathGlobCacheEntries = 4096
)

// proxyURLMatcher matches a request URL against a single proxyURLs allowlist
// entry. The host is matched on its own so a wildcard in the host part of a
// pattern cannot reach into the path, query or fragment of a different host --
// that would be an SSRF allowlist bypass (e.g. "https://*.example.com" must not
// match "https://evil.com/a.example.com"). The path keeps normal glob matching
// so an entry like "https://host/*" still covers nested paths.
type proxyURLMatcher struct {
	// Component globs are compiled independently so no wildcard can cross a
	// scheme, authority, path, or query boundary.
	scheme   glob.Glob
	userinfo glob.Glob
	host     glob.Glob
	hostPort glob.Glob
	// hostCaseInsensitive is true when the host pattern has no character classes
	// or escapes, allowing RFC 3986 case-insensitive hostname matching.
	hostCaseInsensitive bool
	// hostHasPort separates an explicit port glob from a portless host;
	// hostAllowsPort preserves trailing-host-wildcard service-port behavior.
	hostHasPort    bool
	hostAllowsPort bool
	path           glob.Glob
	pathPattern    string
	pathGlobCache  *proxyURLPathGlobCache
	// query is nil when the pattern omitted a query. A non-nil glob requires
	// both query presence and matching contents.
	query       glob.Glob
	hasUserinfo bool
	// Bracketed IPv6 values keep address, zone, and port globs separate so a
	// wildcard cannot consume a zone identifier or closing bracket.
	ipv6Address glob.Glob
	ipv6Zone    glob.Glob
	ipv6Port    glob.Glob
	ipv6ZoneAny bool
}

// compileProxyURLPatterns validates the whole allowlist atomically. One
// invalid entry is returned as an error instead of weakening authorization
// by retaining only the entries that happened to compile.
func compileProxyURLPatterns(patterns []string) ([]proxyURLMatcher, error) {
	matchers := make([]proxyURLMatcher, 0, len(patterns))

	for _, pattern := range patterns {
		compiled, err := compileProxyURLPattern(pattern)
		if err != nil {
			return nil, fmt.Errorf("compiling proxy URL pattern %q: %w", pattern, err)
		}

		matchers = append(matchers, compiled...)
	}

	return matchers, nil
}

func normalizeProxyURLGlobLiterals(value string) (string, error) {
	normalized := strings.Builder{}
	inClass, escaped := false, false

	normalized.Grow(len(value))

	for _, character := range value {
		if escaped {
			if character > 127 {
				return "", fmt.Errorf("escaped non-ASCII glob literals are unsupported")
			}

			normalized.WriteRune(character)

			escaped = false

			continue
		}

		switch character {
		case '\\':
			normalized.WriteRune(character)

			escaped = true

			continue
		case '[':
			inClass = true
		case ']':
			inClass = false
		}

		if character < 128 {
			normalized.WriteRune(character)

			continue
		}

		if inClass {
			return "", fmt.Errorf("non-ASCII glob character classes are unsupported")
		}

		normalized.WriteString(url.PathEscape(string(character)))
	}

	return normalized.String(), nil
}

// normalizeProxyURLSchemeDelimiter recognizes the historical escaped and
// character-class spellings of ':' and '/', then emits one literal '://'.
// This is intentionally the small pre-net/url exception: net/url cannot parse
// glob syntax in the scheme delimiter itself.
func normalizeProxyURLSchemeDelimiter(pattern string) string {
	normalized := strings.Builder{}

	normalized.Grow(len(pattern))

	lastWrite := 0

	for index := 0; index < len(pattern); index++ {
		start, end, ok := proxyURLSchemeDelimiterBounds(pattern, index)
		if !ok {
			continue
		}

		prefix := pattern[:start]
		branchPrefix := prefix[strings.LastIndexAny(prefix, "{,")+1:]

		if strings.ContainsAny(branchPrefix, "/#") {
			continue
		}

		// A question mark can be part of a scheme glob. Check the entire
		// prefix so a scheme-like value in a query cannot qualify on its own.
		if strings.Contains(branchPrefix, "?") && !proxyURLSchemeMatchesHTTP(prefix) {
			continue
		}

		normalized.WriteString(pattern[lastWrite:start])
		normalized.WriteString("://")

		lastWrite = end
		index = end - 1
	}

	normalized.WriteString(pattern[lastWrite:])

	return normalized.String()
}

func proxyURLSchemeMatchesHTTP(pattern string) bool {
	scheme, err := glob.Compile(pattern)
	return err == nil && (scheme.Match(httpScheme) || scheme.Match(httpsScheme))
}

func proxyURLSchemeDelimiterBounds(pattern string, start int) (int, int, bool) {
	escapeCount := 0
	for index := start - 1; index >= 0 && pattern[index] == '\\'; index-- {
		escapeCount++
	}

	if escapeCount%2 == 1 {
		return 0, 0, false
	}

	colonEnd := start

	switch {
	case strings.HasPrefix(pattern[start:], ":"):
		colonEnd++
	case strings.HasPrefix(pattern[start:], `\:`):
		colonEnd += len(`\:`)
	case strings.HasPrefix(pattern[start:], "[:]"):
		if start > 0 && pattern[start-1] == '\\' {
			return 0, 0, false
		}

		colonEnd += len("[:]")
	default:
		return 0, 0, false
	}

	end, ok := proxyURLSchemeSlashEnd(pattern, colonEnd)
	if !ok {
		return 0, 0, false
	}

	end, ok = proxyURLSchemeSlashEnd(pattern, end)

	return start, end, ok
}

func proxyURLSchemeSlashEnd(pattern string, start int) (int, bool) {
	if start >= len(pattern) {
		return 0, false
	}

	if pattern[start] == '/' {
		return start + 1, true
	}

	if pattern[start] == '\\' &&
		start+1 < len(pattern) &&
		pattern[start+1] == '/' {
		return start + 2, true
	}

	if strings.HasPrefix(pattern[start:], "[/]") {
		return start + len("[/]"), true
	}

	return 0, false
}

func proxyURLPatternClassMatchesCharacter(pattern, character string) bool {
	compiled, err := glob.Compile(pattern)
	return err == nil && compiled.Match(character)
}

func proxyURLPatternClassIsNegated(pattern string) bool {
	return len(pattern) > 2 && pattern[1] == '!'
}

// proxyURLClassEnd returns the first unescaped closing bracket in a gobwas
// class. Escaped ']' characters remain class data.
func proxyURLClassEnd(pattern string, start int) int {
	escaped := false
	for index := start + 1; index < len(pattern); index++ {
		if escaped {
			escaped = false
			continue
		}

		switch pattern[index] {
		case '\\':
			escaped = true
		case ']':
			return index
		}
	}

	return -1
}

// compileProxyURLPathGlobs compiles already-separated components. gobwas is
// used only for glob grammar; URL separators are enforced by component bounds.
func compileProxyURLPathGlobs(
	scheme, rawPath, rawQuery string,
	hasQuery bool,
) (
	schemeGlob, pathGlob, queryGlob glob.Glob,
	pathPattern string,
	pathGlobCache *proxyURLPathGlobCache,
	err error,
) {
	if !strings.ContainsAny(scheme, `*?[]{}\`) {
		scheme = strings.ToLower(scheme)
	}

	schemeGlob, err = glob.Compile(scheme)
	if err != nil {
		return nil, nil, nil, "", nil, err
	}

	pathPattern = rawPath

	pathPattern, err = normalizeProxyURLGlobLiterals(pathPattern)
	if err != nil {
		return nil, nil, nil, "", nil, err
	}

	if countProxyURLPathAlternatives(pathPattern, maxProxyURLPathAlternatives) >
		maxProxyURLPathAlternatives {
		return nil, nil, nil, "", nil, fmt.Errorf(
			"path expands beyond %d alternatives",
			maxProxyURLPathAlternatives,
		)
	}

	if !hasQuery {
		pathPattern = restrictProxyURLPathQuestionStars(pathPattern)
	}

	if err := validateProxyURLPathAlternatives(pathPattern); err != nil {
		return nil, nil, nil, "", nil, err
	}

	pathGlob, err = glob.Compile(pathPattern)
	if err != nil {
		return nil, nil, nil, "", nil, err
	}

	if hasQuery {
		queryGlob, err = glob.Compile(rawQuery)
		if err != nil {
			return nil, nil, nil, "", nil, err
		}
	}

	return schemeGlob, pathGlob, queryGlob, pathPattern, &proxyURLPathGlobCache{}, nil
}

func validateProxyURLPathAlternatives(pattern string) error {
	if countProxyURLAlternativeScans(pattern, maxProxyURLPathCorrelationSteps) >
		maxProxyURLPathCorrelationSteps-1 {
		return fmt.Errorf(
			"path requires more than %d correlation steps",
			maxProxyURLPathCorrelationSteps,
		)
	}

	branches := countProxyURLPathAlternatives(pattern, maxProxyURLPathAlternatives)
	if branches > maxProxyURLPathAlternatives {
		return fmt.Errorf(
			"path expands beyond %d alternatives",
			maxProxyURLPathAlternatives,
		)
	}

	if branches >= maxProxyURLPathCorrelationSteps &&
		proxyURLPathHasOverlappingAlternatives(pattern) {
		return fmt.Errorf(
			"overlapping path alternatives expand beyond %d branches",
			maxProxyURLPathCorrelationSteps,
		)
	}

	if proxyURLPathHasLargeBranchGroup(
		pattern, maxProxyURLPathCorrelationSteps/2,
	) && proxyURLPathCorrelationStepBound(
		pattern, maxProxyURLPathCorrelationSteps,
	) > maxProxyURLPathCorrelationSteps {
		return fmt.Errorf(
			"path alternatives exceed %d correlation steps",
			maxProxyURLPathCorrelationSteps,
		)
	}

	// Overlapping alternatives can visit internal branch nodes for every leaf.
	// Account for the complete traversal, including single-choice brace groups
	// in the suffix.
	if (proxyURLPathHasOverlappingAlternatives(pattern) ||
		proxyURLPathHasWildcardPrefix(pattern)) &&
		proxyURLPathCorrelationStepBound(
			pattern, maxProxyURLPathCorrelationSteps,
		) > maxProxyURLPathCorrelationSteps {
		return fmt.Errorf(
			"overlapping path alternatives exceed %d correlation steps",
			maxProxyURLPathCorrelationSteps,
		)
	}

	return nil
}

func proxyURLPathHasWildcardPrefix(pattern string) bool {
	prefix, suffix, alternatives, ok := splitProxyURLAlternatives(pattern)
	if !ok {
		return false
	}

	if proxyURLPatternHasWildcard(prefix) {
		return true
	}

	for _, alternative := range alternatives {
		if proxyURLPathHasWildcardPrefix(prefix + alternative + suffix) {
			return true
		}
	}

	return false
}

func proxyURLPathHasLargeBranchGroup(pattern string, limit int) bool {
	_, suffix, alternatives, ok := splitProxyURLAlternatives(pattern)
	if !ok {
		return false
	}

	if len(alternatives) >= limit {
		return true
	}

	for _, alternative := range alternatives {
		if proxyURLPathHasLargeBranchGroup(alternative, limit) {
			return true
		}
	}

	return proxyURLPathHasLargeBranchGroup(suffix, limit)
}

// A trailing ?* can represent a query delimiter or a path glob. In the path
// interpretation, keep the question wildcard within its path segment.
func restrictProxyURLPathQuestionStars(pattern string) string {
	start, end, ok := proxyURLPathQuestionRegion(pattern)
	if !ok {
		return pattern
	}

	branches := expandProxyURLPathQuestionBranches(pattern[start:end])
	restricted := make([]string, 0, len(branches))
	seen := map[string]bool{}

	for _, branch := range branches {
		branch = restrictProxyURLPathQuestionLeaf(branch)
		if seen[branch] {
			continue
		}

		seen[branch] = true
		restricted = append(restricted, branch)
	}

	region := restricted[0]
	if len(restricted) > 1 {
		region = "{" + strings.Join(restricted, ",") + "}"
	}

	return pattern[:start] + region +
		restrictProxyURLPathQuestionStars(pattern[end:])
}

func proxyURLPathQuestionRegion(pattern string) (int, int, bool) {
	escaped := false
	openings := []int{}

	for index := 0; index < len(pattern); index++ {
		if escaped {
			escaped = false
			continue
		}

		switch pattern[index] {
		case '\\':
			escaped = true
		case '[':
			classEnd := proxyURLClassEnd(pattern, index)
			if classEnd < 0 {
				return 0, 0, false
			}

			index = classEnd
		case '{':
			openings = append(openings, index)
		case '}':
			if len(openings) > 0 {
				openings = openings[:len(openings)-1]
			}
		case '?':
			segmentEnd := proxyURLPathQuestionSegmentEnd(
				pattern, index, len(openings),
			)

			start := index
			if len(openings) > 0 {
				start = openings[0]
			}

			for _, branch := range expandProxyURLPathQuestionBranches(
				pattern[start:segmentEnd],
			) {
				if restrictProxyURLPathQuestionLeaf(branch) != branch {
					return start, segmentEnd, true
				}
			}
		}
	}

	return 0, 0, false
}

func proxyURLPathQuestionSegmentEnd(pattern string, question, enclosing int) int {
	depth := enclosing

	for index := question + 1; index < len(pattern); index++ {
		switch pattern[index] {
		case '\\':
			index++
		case '[':
			index = proxyURLClassEnd(pattern, index)
			if index < 0 {
				return len(pattern)
			}
		case '{':
			depth++
		case '}':
			if depth > 0 {
				depth--
			}
		case '/':
			if depth == 0 {
				return index
			}
		}
	}

	return len(pattern)
}

func expandProxyURLPathQuestionBranches(pattern string) []string {
	prefix, suffix, alternatives, hasAlternatives := splitProxyURLAlternatives(pattern)
	if !hasAlternatives {
		return []string{pattern}
	}

	branches := []string{}

	for _, alternative := range alternatives {
		for _, branch := range expandProxyURLPathQuestionBranches(alternative + suffix) {
			branches = append(branches, prefix+branch)
		}
	}

	return branches
}

func restrictProxyURLPathQuestionLeaf(pattern string) string {
	restricted := strings.Builder{}
	restricted.Grow(len(pattern))

	lastWrite := 0

	for question := 0; question < len(pattern); question++ {
		switch pattern[question] {
		case '\\':
			question++
			continue
		case '[':
			question = proxyURLClassEnd(pattern, question)
			if question < 0 {
				return pattern
			}

			continue
		}

		if pattern[question] != '?' ||
			!proxyURLQuestionIsUnescaped(pattern, question) {
			continue
		}

		stars := question + 1
		for stars < len(pattern) && pattern[stars] == '*' {
			stars++
		}

		if stars == question+1 ||
			(stars < len(pattern) && pattern[stars] != '/') {
			continue
		}

		restricted.WriteString(pattern[lastWrite:question])
		restricted.WriteString("[!/]")

		lastWrite = question + 1
	}

	if lastWrite == 0 {
		return pattern
	}

	restricted.WriteString(pattern[lastWrite:])

	return restricted.String()
}

func proxyURLQuestionIsUnescaped(pattern string, question int) bool {
	escapes := 0
	for index := question - 1; index >= 0 && pattern[index] == '\\'; index-- {
		escapes++
	}

	return escapes%2 == 0
}

func countProxyURLPathAlternatives(pattern string, limit int) int {
	_, suffix, alternatives, ok := splitProxyURLAlternatives(pattern)
	if !ok {
		return 1
	}

	branches := 0
	for _, alternative := range alternatives {
		branches += countProxyURLPathAlternatives(alternative, limit-branches)
		if branches > limit {
			return limit + 1
		}
	}

	suffixBranches := countProxyURLPathAlternatives(suffix, limit)
	if suffixBranches > limit/branches {
		return limit + 1
	}

	return branches * suffixBranches
}

func proxyURLPathHasOverlappingAlternatives(pattern string) bool {
	_, suffix, alternatives, ok := splitProxyURLAlternatives(pattern)
	if !ok {
		return false
	}

	for _, alternative := range alternatives {
		// A wildcard alternative may overlap a literal or another glob even
		// when the alternatives are textually different. Rejecting such
		// high-expansion patterns is safer than accepting a rule which can
		// only match some branches before the correlation bound is reached.
		if proxyURLPatternHasWildcard(alternative) {
			return true
		}

		if proxyURLPathHasOverlappingAlternatives(alternative) {
			return true
		}
	}

	for index, alternative := range alternatives {
		prefix := proxyURLPatternLiteralPrefix(alternative)
		for _, other := range alternatives[index+1:] {
			otherPrefix := proxyURLPatternLiteralPrefix(other)
			if prefix == "" ||
				otherPrefix == "" ||
				strings.HasPrefix(prefix, otherPrefix) ||
				strings.HasPrefix(otherPrefix, prefix) {
				return true
			}
		}
	}

	return proxyURLPathHasOverlappingAlternatives(suffix)
}

func proxyURLPathCorrelationStepBound(pattern string, limit int) int {
	prefix, suffix, alternatives, ok := splitProxyURLAlternatives(pattern)
	if !ok {
		return 1
	}

	steps := 0

	for _, alternative := range alternatives {
		steps++
		if steps > limit {
			return limit + 1
		}

		steps += proxyURLPathCorrelationStepBound(
			prefix+alternative+suffix, limit-steps,
		)
		if steps > limit {
			return limit + 1
		}
	}

	return steps
}

func countProxyURLAlternativeScans(pattern string, limit int) int {
	scans := 0
	alternatives := []int{}
	escaped, inClass := false, false

	for _, character := range pattern {
		if escaped {
			escaped = false
			continue
		}

		switch character {
		case '\\':
			escaped = true
		case '[':
			inClass = true
		case ']':
			inClass = false
		case '{':
			if !inClass {
				alternatives = append(alternatives, 1)
			}
		case ',':
			if !inClass && len(alternatives) > 0 {
				alternatives[len(alternatives)-1]++
			}
		case '}':
			if !inClass && len(alternatives) > 0 {
				scans += alternatives[len(alternatives)-1]
				alternatives = alternatives[:len(alternatives)-1]

				if scans > limit {
					return scans
				}
			}
		}
	}

	return scans
}

func proxyURLPatternLiteralPrefix(pattern string) string {
	escaped := false
	prefix := strings.Builder{}

	for _, character := range pattern {
		if escaped {
			prefix.WriteRune(character)

			escaped = false

			continue
		}

		switch character {
		case '\\':
			escaped = true
		case '*', '?', '[', '{':
			return prefix.String()
		default:
			prefix.WriteRune(character)
		}
	}

	return prefix.String()
}

func proxyURLPatternHasWildcard(pattern string) bool {
	escaped := false

	for _, character := range pattern {
		if escaped {
			escaped = false
			continue
		}

		switch character {
		case '\\':
			escaped = true
		case '*', '?':
			return true
		}
	}

	return false
}

// compileProxyURLAuthorityMatchers retains the few ambiguous authority
// spellings that cannot be represented after net/url splitting, notably
// character classes that may mean ':' or '@' rather than hostname data.
func compileProxyURLAuthorityMatchers(
	authority, rawPath, pathPattern string,
	pathGlobCache *proxyURLPathGlobCache,
	schemeGlob, pathGlob, queryGlob glob.Glob,
	hasQuery bool,
) ([]proxyURLMatcher, error) {
	userinfoPattern, hostPattern, hasUserinfo := splitProxyURLAuthority(authority)

	if hostPattern == "" {
		return nil, fmt.Errorf("pattern has no host")
	}

	var (
		userinfoGlob glob.Glob
		err          error
	)

	if hasUserinfo {
		userinfoPattern = decodeProxyURLUserinfoPattern(userinfoPattern)

		userinfoPattern, err = normalizeProxyURLGlobLiterals(userinfoPattern)
		if err != nil {
			return nil, err
		}

		userinfoGlob, err = glob.Compile(userinfoPattern)
		if err != nil {
			return nil, err
		}
	}

	matchers, err := compileProxyURLHostMatchers(
		hostPattern, pathPattern, schemeGlob, userinfoGlob,
		pathGlob, queryGlob, pathGlobCache, hasUserinfo,
	)
	if err != nil {
		return nil, err
	}

	return appendProxyURLAuthorityMatcherVariants(
		matchers, authority, rawPath, pathPattern, pathGlobCache,
		schemeGlob, pathGlob, queryGlob, hasQuery,
	)
}

func compileProxyURLHostMatchers(
	hostPattern, pathPattern string,
	schemeGlob, userinfoGlob, pathGlob, queryGlob glob.Glob,
	pathGlobCache *proxyURLPathGlobCache,
	hasUserinfo bool,
) ([]proxyURLMatcher, error) {
	hostPatterns, err := expandProxyURLHostBracePatterns(
		hostPattern, maxProxyURLHostAlternatives,
	)
	if err != nil {
		return nil, err
	}

	matchers := make([]proxyURLMatcher, 0, len(hostPatterns))

	var lastErr error

	for _, expandedHost := range hostPatterns {
		hostVariants := append(
			[]string{expandedHost},
			proxyURLHostColonClassPortPatterns(expandedHost)...,
		)
		for _, hostVariant := range hostVariants {
			matcher, matcherErr := compileProxyURLHostMatcher(
				hostVariant, pathPattern, pathGlobCache,
				schemeGlob, userinfoGlob,
				pathGlob, queryGlob, hasUserinfo,
			)
			if matcherErr != nil {
				lastErr = matcherErr
				continue
			}

			matchers = append(matchers, matcher)
		}
	}

	if len(matchers) == 0 && lastErr != nil {
		return nil, lastErr
	}

	return matchers, nil
}

func decodeProxyURLUserinfoPattern(pattern string) string {
	decoded := strings.Builder{}
	decoded.Grow(len(pattern))

	escaped, inClass := false, false

	for index := 0; index < len(pattern); index++ {
		character := pattern[index]
		if escaped {
			decoded.WriteByte(character)

			escaped = false

			continue
		}

		switch character {
		case '\\':
			decoded.WriteByte(character)

			escaped = true

			continue
		case '[':
			inClass = true
		case ']':
			inClass = false
		}

		if inClass || character != '%' || index+2 >= len(pattern) {
			decoded.WriteByte(character)

			continue
		}

		value, err := strconv.ParseUint(pattern[index+1:index+3], 16, 8)
		decodedCharacter := byte(value)

		unreserved := err == nil &&
			(decodedCharacter >= 'a' && decodedCharacter <= 'z' ||
				decodedCharacter >= 'A' && decodedCharacter <= 'Z' ||
				decodedCharacter >= '0' && decodedCharacter <= '9' ||
				strings.ContainsRune("-._~", rune(decodedCharacter)))
		if !unreserved {
			decoded.WriteByte(character)
			continue
		}

		decoded.WriteByte(decodedCharacter)

		index += 2
	}

	return decoded.String()
}

func appendProxyURLAuthorityMatcherVariants(
	matchers []proxyURLMatcher,
	authority, rawPath, pathPattern string,
	pathGlobCache *proxyURLPathGlobCache,
	schemeGlob, pathGlob, queryGlob glob.Glob,
	hasQuery bool,
) ([]proxyURLMatcher, error) {
	// A trailing ?* can mean a path glob or an unrestricted explicit query.
	// Keep both forms, with a separate path match for the query form.
	if prefix, ok := strings.CutSuffix(rawPath, "?*"); !hasQuery && ok {
		if prefixGlob, err := glob.Compile(prefix); err == nil {
			baseCount := len(matchers)
			for index := 0; index < baseCount; index++ {
				pathOnlyMatcher := matchers[index]
				pathOnlyMatcher.path = prefixGlob
				pathOnlyMatcher.query = glob.MustCompile("*")
				matchers = append(matchers, pathOnlyMatcher)
			}

			if len(matchers) > maxProxyURLCrossComponentAlternatives {
				return nil, fmt.Errorf(
					"proxy URL pattern expands beyond %d matchers",
					maxProxyURLCrossComponentAlternatives,
				)
			}
		}
	}

	for _, alternative := range proxyURLAuthorityAtClassPatterns(authority) {
		_, alternativeHost, _ := splitProxyURLAuthority(alternative)
		if alternativeHost == "" {
			continue
		}

		alternativeMatchers, alternativeErr := compileProxyURLAuthorityMatchers(
			alternative, rawPath, pathPattern, pathGlobCache,
			schemeGlob, pathGlob, queryGlob, hasQuery,
		)
		if alternativeErr != nil {
			return nil, alternativeErr
		}

		matchers = append(matchers, alternativeMatchers...)
		if len(matchers) > maxProxyURLCrossComponentAlternatives {
			return nil, fmt.Errorf(
				"proxy URL pattern expands beyond %d matchers",
				maxProxyURLCrossComponentAlternatives,
			)
		}
	}

	return matchers, nil
}

func proxyURLAuthorityAtClassPatterns(authority string) []string {
	alternatives := []string{}
	escaped := false

	for index := 0; index < len(authority); index++ {
		if escaped {
			escaped = false
			continue
		}

		switch authority[index] {
		case '\\':
			escaped = true
		case '[':
			classEnd := proxyURLClassEnd(authority, index) - index
			if classEnd < 0 {
				return alternatives
			}

			classPattern := authority[index : index+classEnd+1]
			if classPattern != "[@]" &&
				!proxyURLPatternClassIsNegated(classPattern) &&
				proxyURLPatternClassMatchesCharacter(classPattern, "@") {
				alternatives = append(
					alternatives,
					authority[:index]+"@"+authority[index+classEnd+1:],
				)
			}

			index += classEnd
		}
	}

	return alternatives
}

// compileProxyURLHostMatcher separates DNS/wildcard hosts from port and IPv6
// address/zone globs while retaining the original bracket spelling for
// compatibility with escaped and class-form bracket patterns.
func compileProxyURLHostMatcher(
	hostPattern, pathPattern string,
	pathGlobCache *proxyURLPathGlobCache,
	schemeGlob, userinfoGlob, pathGlob, queryGlob glob.Glob,
	hasUserinfo bool,
) (proxyURLMatcher, error) {
	normalizedHostPattern, err := normalizeProxyURLGlobLiterals(hostPattern)
	if err != nil {
		return proxyURLMatcher{}, err
	}

	hostPattern = normalizedHostPattern

	hostGlob, hostPort, matchHostPattern, hostCaseInsensitive, err := compileProxyURLHostGlobs(hostPattern)
	if err != nil {
		return proxyURLMatcher{}, err
	}

	ipv6Address, ipv6Zone, ipv6Port, err := compileProxyURLBracketedHost(matchHostPattern)
	if err != nil {
		return proxyURLMatcher{}, err
	}

	hostHasPort := proxyURLHostPatternHasPort(hostPattern)
	hostAllowsPort := !hostHasPort && proxyURLHostEndsWithWildcard(hostPattern)

	return proxyURLMatcher{
		scheme: schemeGlob, userinfo: userinfoGlob, host: hostGlob, hostPort: hostPort,
		hostCaseInsensitive: hostCaseInsensitive,
		hostHasPort:         hostHasPort,
		hostAllowsPort:      hostAllowsPort,
		path:                pathGlob, pathPattern: pathPattern,
		pathGlobCache: pathGlobCache,
		query:         queryGlob,
		hasUserinfo:   hasUserinfo,
		ipv6Address:   ipv6Address, ipv6Zone: ipv6Zone, ipv6Port: ipv6Port,
		ipv6ZoneAny: ipv6Address != nil && proxyURLBracketedHostOpening(hostPattern) == 0,
	}, nil
}

func proxyURLHostPatternHasPort(hostPattern string) bool {
	if proxyURLBracketedHostOpening(hostPattern) > 0 {
		closingBracket, closingLength := proxyURLBracketedHostClosing(hostPattern)
		if closingBracket < 0 {
			return false
		}

		_, _, hasPort := splitProxyURLHostPort(
			hostPattern[closingBracket+closingLength:],
		)

		return hasPort
	}

	_, _, hasPort := splitProxyURLHostPort(hostPattern)

	return hasPort
}

func proxyURLHostEndsWithWildcard(hostPattern string) bool {
	if !strings.HasSuffix(hostPattern, "*") {
		prefix, suffix, alternatives, ok := splitProxyURLAlternatives(hostPattern)
		if !ok {
			return false
		}

		for _, alternative := range alternatives {
			if proxyURLHostEndsWithWildcard(prefix + alternative + suffix) {
				return true
			}
		}

		return false
	}

	escapeCount := 0
	for index := len(hostPattern) - 2; index >= 0 && hostPattern[index] == '\\'; index-- {
		escapeCount++
	}

	return escapeCount%2 == 0
}

func expandProxyURLHostBracePatterns(pattern string, limit int) ([]string, error) {
	prefix, suffix, alternatives, ok := splitProxyURLAlternatives(pattern)
	if !ok {
		return []string{pattern}, nil
	}

	expanded := make([]string, 0, len(alternatives))

	for _, alternative := range alternatives {
		branches, err := expandProxyURLHostBracePatterns(
			prefix+alternative+suffix,
			limit-len(expanded),
		)
		if err != nil {
			return nil, err
		}

		expanded = append(expanded, branches...)
		if len(expanded) > limit {
			return nil, fmt.Errorf(
				"host expands beyond %d alternatives",
				maxProxyURLHostAlternatives,
			)
		}
	}

	return expanded, nil
}

func proxyURLHostColonClassPortPatterns(hostPattern string) []string {
	alternatives := []string{}
	escaped := false

	for index := 0; index < len(hostPattern); index++ {
		if escaped {
			escaped = false
			continue
		}

		switch hostPattern[index] {
		case '\\':
			escaped = true
		case '[':
			classEnd := proxyURLClassEnd(hostPattern, index) - index
			if classEnd < 0 {
				return alternatives
			}

			classPattern := hostPattern[index : index+classEnd+1]
			if classPattern != "[:]" &&
				!proxyURLPatternClassIsNegated(classPattern) &&
				proxyURLPatternClassMatchesCharacter(classPattern, ":") {
				alternatives = append(
					alternatives,
					hostPattern[:index]+":"+hostPattern[index+classEnd+1:],
				)
			}

			index += classEnd
		}
	}

	return alternatives
}

func compileProxyURLHostGlobs(
	hostPattern string,
) (hostGlob, hostPort glob.Glob, matchHostPattern string, hostCaseInsensitive bool, err error) {
	matchHostPattern = hostPattern
	portPattern := ""
	hasPort := false

	if proxyURLBracketedHostOpening(hostPattern) == 0 {
		hostPattern, portPattern, hasPort = splitProxyURLHostPort(hostPattern)
		if hostPattern == "" {
			return nil, nil, "", false, fmt.Errorf("pattern has no host")
		}
	}

	if !strings.ContainsAny(hostPattern, `[]\`) {
		hostPattern = strings.ToLower(hostPattern)
		hostCaseInsensitive = true
	}

	// Separators are intentionally not passed to glob. `*` historically
	// spans dots in hostnames and slashes in paths; URL component boundaries
	// are enforced by compiling each component independently.
	hostGlob, err = glob.Compile(hostPattern)
	if err != nil {
		return nil, nil, "", false, err
	}

	if hasPort {
		hostPort, err = glob.Compile(portPattern)
		if err != nil {
			return nil, nil, "", false, err
		}
	}

	return hostGlob, hostPort, matchHostPattern, hostCaseInsensitive, nil
}

// splitProxyURLHostPort isolates a pattern port only at an unescaped top-level
// delimiter; bracketed IPv6 is handled before ':' scanning so address colons
// cannot be mistaken for ports.
func splitProxyURLHostPort(hostPattern string) (host, port string, hasPort bool) {
	openingLength := proxyURLBracketedHostOpening(hostPattern)
	if openingLength > 0 {
		closingBracket, closingLength := proxyURLBracketedHostClosing(hostPattern)
		if closingBracket < 0 {
			return hostPattern, "", false
		}

		suffix := hostPattern[closingBracket+closingLength:]
		portStart, portEnd := proxyURLPortDelimiterRange(suffix)

		if portStart < 0 {
			return hostPattern, "", false
		}

		return hostPattern[:closingBracket+closingLength+portStart],
			suffix[portEnd:], true
	}

	escaped := false

	for index := 0; index < len(hostPattern); index++ {
		if escaped {
			escaped = false
			continue
		}

		switch hostPattern[index] {
		case '\\':
			if index+1 < len(hostPattern) && hostPattern[index+1] == ':' {
				return hostPattern[:index], hostPattern[index+2:], true
			}

			escaped = true
		case '[':
			classEnd := proxyURLClassEnd(hostPattern, index) - index
			if classEnd < 0 {
				return hostPattern, "", false
			}

			if classEnd > 0 {
				classPattern := hostPattern[index : index+classEnd+1]
				if proxyURLPatternClassMatchesCharacter(classPattern, ":") &&
					classPattern == "[:]" {
					return hostPattern[:index], hostPattern[index+classEnd+1:], true
				}
			}

			index += classEnd
		case ':':
			return hostPattern[:index], hostPattern[index+1:], true
		}
	}

	return hostPattern, "", false
}

func proxyURLPortDelimiterRange(pattern string) (start, end int) {
	if strings.HasPrefix(pattern, `\:`) {
		return 0, len(`\:`)
	}

	if strings.HasPrefix(pattern, ":") {
		return 0, len(":")
	}

	if strings.HasPrefix(pattern, "[:]") {
		return 0, len("[:]")
	}

	return -1, -1
}

func proxyURLHostQueryIsAmbiguous(
	hostAdjacentQuery, queryKey, hostPattern string,
	hasEquals bool,
) bool {
	return (strings.HasPrefix(hostAdjacentQuery, "*") && !hasEquals &&
		hostAdjacentQuery != "*") ||
		(hostAdjacentQuery != "" && !hasEquals && proxyURLPatternHasHostWildcard(hostPattern)) ||
		strings.ContainsAny(queryKey, ":/@") ||
		(strings.Contains(queryKey, ".") &&
			(!hasEquals || proxyURLPatternHasHostWildcard(hostPattern)))
}

// splitProxyURLAuthority keeps class-contained and escaped '@' in the hostname
// glob, while the structural alternatives already enumerated by the compiler
// may supply a real userinfo delimiter.
func splitProxyURLAuthority(authority string) (userinfo, host string, hasUserinfo bool) {
	userinfoEnd := -1
	escaped, inClass := false, false

	for index := 0; index < len(authority); index++ {
		switch authority[index] {
		case '\\':
			escaped = !escaped
			continue
		case '[':
			if !escaped {
				inClass = true
			}
		case ']':
			if !escaped {
				inClass = false
			}
		default:
		}

		escaped = false

		if !inClass && authority[index] == '@' {
			userinfoEnd = index
		}
	}

	classDelimiter := proxyURLAtClassDelimiter(authority)

	if classDelimiter > userinfoEnd {
		return authority[:classDelimiter], authority[classDelimiter+len("[@]"):], true
	}

	if userinfoEnd == -1 {
		return "", authority, false
	}

	userinfo = authority[:userinfoEnd]
	trailingEscapes := len(userinfo) - len(strings.TrimRight(userinfo, `\`))

	if trailingEscapes%2 == 1 {
		userinfo = strings.TrimSuffix(userinfo, `\`)
	}

	return userinfo, authority[userinfoEnd+1:], true
}

func proxyURLAtClassDelimiter(pattern string) int {
	escaped, inClass := false, false

	for index := 0; index < len(pattern); index++ {
		if escaped {
			escaped = false
			continue
		}

		switch pattern[index] {
		case '\\':
			escaped = true
		case '[':
			if inClass {
				continue
			}

			if strings.HasPrefix(pattern[index:], "[@]") {
				return index
			}

			inClass = true
		case ']':
			inClass = false
		}
	}

	return -1
}

func proxyURLPatternHasHostWildcard(hostPattern string) bool {
	if proxyURLBracketedHostOpening(hostPattern) > 0 {
		return false
	}

	escaped := false

	for _, character := range hostPattern {
		if escaped {
			escaped = false
			continue
		}

		switch character {
		case '\\':
			escaped = true
		case '[':
			return true
		case '*', '?':
			return true
		}
	}

	return false
}

func proxyURLAuthorityPortPattern(authority string) (port string, hasPort bool) {
	_, hostPattern, _ := splitProxyURLAuthority(authority)

	_, port, hasPort = splitProxyURLHostPort(hostPattern)
	if hasPort {
		return port, true
	}

	for _, alternative := range proxyURLHostColonClassPortPatterns(hostPattern) {
		_, port, hasPort = splitProxyURLHostPort(alternative)
		if hasPort {
			return port, true
		}
	}

	return "", false
}

// compileProxyURLBracketedHost compiles IPv6 address, zone, and port globs
// independently; net/netip validates concrete request addresses at match time.
func compileProxyURLBracketedHost(hostPattern string) (
	address, zone, port glob.Glob,
	err error,
) {
	closingBracket, closingLength := proxyURLBracketedHostClosing(hostPattern)
	openingLength := proxyURLBracketedHostOpening(hostPattern)

	if openingLength == 0 || closingBracket == -1 {
		return compileProxyURLWildcardIPHost(hostPattern)
	}

	addressAndZone := hostPattern[openingLength:closingBracket]
	zoneStart, zoneDelimiterLength := proxyURLPatternZoneDelimiter(addressAndZone)
	addressPattern := addressAndZone
	zonePattern := ""

	if zoneStart != -1 {
		addressPattern = addressAndZone[:zoneStart]
		zonePattern = addressAndZone[zoneStart+zoneDelimiterLength:]
	}

	portSuffix := strings.ReplaceAll(hostPattern[closingBracket+closingLength:], "[:]", ":")

	_, portPattern, hasPort := splitProxyURLHostPort(portSuffix)
	if !hasPort {
		portPattern = strings.TrimPrefix(portSuffix, `\:`)
	}

	if portPattern == portSuffix {
		portPattern = strings.TrimPrefix(portSuffix, ":")
	}

	address, err = glob.Compile(addressPattern)
	if err != nil {
		return nil, nil, nil, err
	}

	if zoneStart != -1 {
		zone, err = glob.Compile(zonePattern)
		if err != nil {
			return nil, nil, nil, err
		}
	}

	port, err = glob.Compile(portPattern)

	return address, zone, port, err
}

func proxyURLBracketedHostClosing(hostPattern string) (index, length int) {
	openingLength := proxyURLBracketedHostOpening(hostPattern)
	if openingLength == 0 {
		return -1, 0
	}

	escaped := false
	inClass := false

	for current := openingLength; current < len(hostPattern); current++ {
		if escaped {
			escaped = false
			continue
		}

		switch hostPattern[current] {
		case '\\':
			if !inClass && current+1 < len(hostPattern) &&
				hostPattern[current+1] == ']' {
				return current, len(`\]`)
			}

			escaped = true
		case '[':
			inClass = true
		case ']':
			if inClass {
				inClass = false
				continue
			}

			return current, len("]")
		}
	}

	return -1, 0
}

func proxyURLBracketedHostOpening(hostPattern string) int {
	switch {
	case strings.HasPrefix(hostPattern, `\[`):
		return len(`\[`)
	case strings.HasPrefix(hostPattern, `[[]`):
		return len(`[[]`)
	default:
		return 0
	}
}

func compileProxyURLWildcardIPHost(hostPattern string) (glob.Glob, glob.Glob, glob.Glob, error) {
	splitPattern := strings.ReplaceAll(hostPattern, "[:]", ":")
	hostPart, portPattern, found := strings.Cut(splitPattern, `\:`)

	if !found {
		hostPart, portPattern, found = strings.Cut(splitPattern, ":")
	}

	if !found {
		portPattern = "*"
		hostPart = strings.TrimSpace(hostPattern)
	}

	if hostPart == "" || strings.Trim(hostPart, "*") != "" &&
		!proxyURLHostAlternativesContainBareWildcard(hostPart) {
		return nil, nil, nil, nil
	}

	address, err := glob.Compile(hostPart)
	if err != nil {
		return nil, nil, nil, err
	}

	port, err := glob.Compile(portPattern)

	zone := glob.Glob(nil)
	if err == nil {
		zone, err = glob.Compile("*")
	}

	return address, zone, port, err
}

func proxyURLHostAlternativesContainBareWildcard(pattern string) bool {
	if strings.Trim(pattern, "*") == "" {
		return true
	}

	prefix, suffix, alternatives, ok := splitProxyURLAlternatives(pattern)
	if !ok {
		return false
	}

	for _, alternative := range alternatives {
		if proxyURLHostAlternativesContainBareWildcard(prefix + alternative + suffix) {
			return true
		}
	}

	return false
}

func proxyURLPatternZoneDelimiter(pattern string) (start, length int) {
	inClass := false

	for index := 0; index < len(pattern); index++ {
		if !inClass && strings.HasPrefix(pattern[index:], `\%25`) {
			return index, len(`\%25`)
		}

		if !inClass && strings.HasPrefix(pattern[index:], "%25") {
			return index, len("%25")
		}

		switch pattern[index] {
		case '\\':
			index++
		case '[':
			inClass = true
		case ']':
			inClass = false
		}
	}

	return -1, 0
}

func splitProxyURLAlternatives(pattern string) (
	prefix, suffix string,
	alternatives []string,
	found bool,
) {
	openingBrace := -1
	optionStart := -1
	depth := 0
	escaped := false
	inClass := false

	for index := 0; index < len(pattern); index++ {
		character := pattern[index]

		if escaped {
			escaped = false
			continue
		}

		switch character {
		case '\\':
			escaped = true
		case '[':
			inClass = true
		case ']':
			inClass = false
		}

		if inClass {
			continue
		}

		switch character {
		case '{':
			if openingBrace == -1 {
				openingBrace = index
				optionStart = index + 1
			}

			depth++
		case '}':
			if openingBrace != -1 {
				depth--
			}

			if openingBrace != -1 && depth == 0 {
				alternatives = append(alternatives, pattern[optionStart:index])

				return pattern[:openingBrace], pattern[index+1:], alternatives, true
			}
		case ',':
			if openingBrace != -1 && depth == 1 {
				alternatives = append(alternatives, pattern[optionStart:index])
				optionStart = index + 1
			}
		}
	}

	return "", "", nil, false
}

// proxyURLAllowed parses concrete targets with net/url and net/netip, then
// applies each independently compiled component matcher. It fails closed for
// invalid hosts and malformed or multi-colon unbracketed authorities.
//
//nolint:funlen,gocognit,gocyclo // Keep URL component checks in one matching pass.
func (c *HeadlampConfig) proxyURLAllowed(proxyURL string) (bool, error) {
	c.proxyURLMu.Lock()

	if c.compiledProxyURLs == nil && len(c.ProxyURLs) > 0 {
		compiledProxyURLs, err := compileProxyURLPatterns(c.ProxyURLs)
		if err != nil {
			c.proxyURLMu.Unlock()

			return false, err
		}

		c.compiledProxyURLs = compiledProxyURLs
	}

	compiledProxyURLs := c.compiledProxyURLs
	c.proxyURLMu.Unlock()

	parsed, err := url.Parse(proxyURL)
	if err != nil || parsed.Host == "" || parsed.Hostname() == "" {
		return false, nil
	}

	requestPath := parsed.EscapedPath()
	hasQuery := parsed.RawQuery != "" || parsed.ForceQuery
	requestHost := strings.TrimPrefix((&url.URL{Host: parsed.Host}).String(), "//")
	requestHostname := requestHost
	requestPort := parsed.Port()
	requestHostIsBracketed := strings.HasPrefix(requestHost, "[")
	requestHasPort := requestPort != ""

	if !requestHasPort {
		host, port, splitErr := net.SplitHostPort(requestHost)

		requestHasPort = splitErr == nil
		if requestHasPort {
			requestHostname = host
			requestPort = port
		}
	} else if !requestHostIsBracketed {
		requestHostname = strings.TrimSuffix(requestHost, ":"+requestPort)
	}

	if requestHostIsBracketed {
		requestHostname = parsed.Hostname()
	}

	if !requestHostIsBracketed && strings.Count(parsed.Host, ":") > 1 {
		return false, nil
	}

	for _, m := range compiledProxyURLs {
		hostname := requestHostname
		matchHost := requestHost

		if m.hostCaseInsensitive {
			hostname = strings.ToLower(hostname)
			matchHost = strings.ToLower(matchHost)
		}

		hostMatches := m.host.Match(hostname)

		if requestHostIsBracketed {
			address, addressErr := netip.ParseAddr(requestHostname)

			requestAddress := requestHostname
			if zoneStart := strings.IndexByte(requestAddress, '%'); zoneStart >= 0 {
				requestAddress = requestAddress[:zoneStart]
			}

			requestZone := escapeProxyURLZone(address.Zone())
			hostMatches = m.host.Match(matchHost)
			hostMatches = hostMatches && addressErr == nil && address.Is6() &&
				m.ipv6Address != nil && m.ipv6Address.Match(requestAddress) &&
				m.ipv6Port.Match(requestPort) &&
				((requestZone == "" && (m.ipv6Zone == nil || m.ipv6ZoneAny)) ||
					(requestZone != "" && m.ipv6Zone != nil &&
						m.ipv6Zone.Match(requestZone)))
		}

		switch {
		case requestHasPort && !m.hostHasPort && m.hostAllowsPort:
			hostMatches = hostMatches && m.host.Match(matchHost)
		case m.hostHasPort != requestHasPort:
			hostMatches = false
		case m.hostPort != nil:
			hostMatches = hostMatches && m.hostPort.Match(requestPort)
		}

		if !m.scheme.Match(parsed.Scheme) || !hostMatches {
			continue
		}

		requestHasUserinfo := parsed.User != nil
		if m.hasUserinfo != requestHasUserinfo ||
			(m.hasUserinfo && !m.userinfo.Match(parsed.User.String())) {
			continue
		}

		_, _, _, hasAlternatives := splitProxyURLAlternatives(m.pathPattern)
		if !m.path.Match(requestPath) {
			if !hasAlternatives {
				continue
			}

			pathMatches, pathErr := proxyURLPathBranchMatches(
				m.pathPattern, m.pathGlobCache, requestPath,
			)
			if pathErr != nil && !errors.Is(pathErr, errProxyURLPathCorrelationLimit) {
				return false, pathErr
			}

			if errors.Is(pathErr, errProxyURLPathCorrelationLimit) || !pathMatches {
				continue
			}
		}

		if m.query != nil {
			if hasQuery && m.query.Match(parsed.RawQuery) {
				return true, nil
			}

			continue
		}

		// Keep the existing suffix check for rules without an explicit query.
		// A single brace branch must accept both forms so query text cannot
		// satisfy a suffix from a different path alternative.
		if !hasQuery {
			return true, nil
		}

		if !hasAlternatives && !m.path.Match(requestPath+"?"+parsed.RawQuery) {
			continue
		}

		branchMatches, branchErr := proxyURLPathBranchMatchesQuery(
			m.pathPattern, m.pathGlobCache, requestPath, parsed.RawQuery,
		)
		if errors.Is(branchErr, errProxyURLPathCorrelationLimit) {
			continue
		}

		if branchErr != nil {
			return false, branchErr
		}

		if branchMatches {
			return true, nil
		}
	}

	return false, nil
}

func proxyURLPathBranchMatchesQuery(
	pattern string,
	globCache *proxyURLPathGlobCache,
	requestPath, rawQuery string,
) (bool, error) {
	steps := 0

	return proxyURLPathBranchMatchesQueryFrom(
		pattern, requestPath, requestPath+"?"+rawQuery, globCache, &steps,
	)
}

func proxyURLPathBranchMatches(
	pattern string,
	globCache *proxyURLPathGlobCache,
	requestPath string,
) (bool, error) {
	steps := 0

	return proxyURLPathBranchMatchesQueryFrom(
		pattern, requestPath, "", globCache, &steps,
	)
}

func proxyURLPathBranchMatchesQueryFrom(
	pattern, requestPath, requestPathAndQuery string,
	globCache *proxyURLPathGlobCache,
	steps *int,
) (bool, error) {
	prefix, suffix, alternatives, ok := splitProxyURLAlternatives(pattern)
	if !ok {
		if err := consumeProxyURLCorrelationStep(steps); err != nil {
			return false, err
		}

		pathGlob, err := proxyURLCachedPathGlob(globCache, pattern)
		if err != nil {
			return false, err
		}

		return pathGlob.Match(requestPath) &&
			(requestPathAndQuery == "" || pathGlob.Match(requestPathAndQuery)), nil
	}

	sort.SliceStable(alternatives, func(left, right int) bool {
		return proxyURLAlternativeSpecificity(alternatives[left]) >
			proxyURLAlternativeSpecificity(alternatives[right])
	})

	for _, alternative := range alternatives {
		if err := consumeProxyURLCorrelationStep(steps); err != nil {
			return false, err
		}

		alternativePrefix := prefix + alternative

		prefixGlob, err := proxyURLCachedPathGlob(globCache, alternativePrefix+"*")
		if err != nil {
			return false, err
		}

		if !prefixGlob.Match(requestPath) ||
			(requestPathAndQuery != "" && !prefixGlob.Match(requestPathAndQuery)) {
			continue
		}

		matches, err := proxyURLPathBranchMatchesQueryFrom(
			prefix+alternative+suffix,
			requestPath,
			requestPathAndQuery,
			globCache,
			steps,
		)
		if err != nil {
			return false, err
		}

		if matches {
			return true, nil
		}
	}

	return false, nil
}

func consumeProxyURLCorrelationStep(steps *int) error {
	if *steps >= maxProxyURLPathCorrelationSteps {
		return errProxyURLPathCorrelationLimit
	}

	(*steps)++

	return nil
}

func proxyURLAlternativeSpecificity(pattern string) int {
	specificity := 0
	escaped, inClass := false, false

	for _, character := range pattern {
		if escaped {
			escaped = false
			continue
		}

		switch character {
		case '\\':
			escaped = true
		case '[':
			inClass = true
		case ']':
			inClass = false
		case '*', '?':
			if !inClass {
				continue
			}
		default:
			if !inClass {
				specificity++
			}
		}
	}

	return specificity
}

type proxyURLCachedGlob struct {
	glob glob.Glob
	err  error
}

type proxyURLPathGlobCache struct {
	entries sync.Map
	size    atomic.Int64
}

func (cache *proxyURLPathGlobCache) Len() int {
	return int(cache.size.Load())
}

func proxyURLCachedPathGlob(cache *proxyURLPathGlobCache, pattern string) (glob.Glob, error) {
	if cache == nil {
		return glob.Compile(pattern)
	}

	if cached, ok := cache.entries.Load(pattern); ok {
		entry := cached.(proxyURLCachedGlob)

		return entry.glob, entry.err
	}

	for {
		size := cache.size.Load()
		if size >= maxProxyURLPathGlobCacheEntries {
			return glob.Compile(pattern)
		}

		if cache.size.CompareAndSwap(size, size+1) {
			break
		}
	}

	compiled, err := glob.Compile(pattern)
	entry := proxyURLCachedGlob{glob: compiled, err: err}

	cached, loaded := cache.entries.LoadOrStore(pattern, entry)
	if loaded {
		cache.size.Add(-1)
	}

	actual := cached.(proxyURLCachedGlob)

	return actual.glob, actual.err
}

func escapeProxyURLZone(zone string) string {
	if zone == "" {
		return ""
	}

	serialized := (&url.URL{Host: "[::1%" + zone + "]"}).String()

	return strings.TrimSuffix(strings.TrimPrefix(serialized, "//[::1%25"), "]")
}
