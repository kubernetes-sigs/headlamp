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
	"fmt"
	"net/url"
	"slices"
	"sort"
	"strconv"
	"strings"
	"unicode"
)

// Compile a proxy URL glob into one matcher per unambiguous component split.
// A small lexer only protects glob metacharacters while net/url parses the
// resulting URL structure; concrete request URLs never enter this parser.
//
//nolint:funlen // Alternative bounds and de-duplication are deliberately kept in one transaction.
func compileProxyURLPattern(pattern string) ([]proxyURLMatcher, error) {
	normalized := normalizeProxyURLSchemeDelimiter(pattern)
	if err := validateProxyURLAuthorityQuestionMarks(normalized); err != nil {
		return nil, err
	}

	expansions, err := expandProxyURLStructuralBraces(normalized, maxProxyURLCrossComponentAlternatives)
	if err != nil {
		return nil, err
	}

	matchers := []proxyURLMatcher{}
	seen := map[string]bool{}

	var lastCompileErr error

	for _, expansion := range expansions {
		if err := validateProxyURLAuthorityQuestionMarks(expansion); err != nil {
			return nil, err
		}

		partsCount := countProxyURLHostAlternatives(expansion) *
			countProxyURLBoundaryAlternatives(expansion)
		if partsCount >
			maxProxyURLCrossComponentAlternatives {
			return nil, fmt.Errorf(
				"proxy URL pattern expands beyond %d matchers",
				maxProxyURLCrossComponentAlternatives,
			)
		}

		parts, parseErr := splitProxyURLVariants(expansion)
		if parseErr != nil {
			return nil, parseErr
		}

		for _, part := range parts {
			compiled, err := compileProxyURLParts(part)
			if err != nil {
				if proxyURLCompileResourceLimit(err) {
					return nil, err
				}

				lastCompileErr = err

				continue
			}

			key := part.key()
			if seen[key] {
				continue
			}

			seen[key] = true

			matchers = append(matchers, compiled...)
			if len(matchers) > maxProxyURLCrossComponentAlternatives {
				return nil, fmt.Errorf(
					"proxy URL pattern expands beyond %d matchers",
					maxProxyURLCrossComponentAlternatives,
				)
			}
		}
	}

	if len(matchers) == 0 {
		if lastCompileErr != nil {
			return nil, lastCompileErr
		}

		return nil, fmt.Errorf("proxy URL pattern has no valid interpretation")
	}

	return matchers, nil
}

func proxyURLCompileResourceLimit(err error) bool {
	message := err.Error()
	isPathLimit := strings.Contains(message, "path") &&
		(strings.Contains(message, "correlation steps") ||
			strings.Contains(message, "expands beyond") ||
			strings.Contains(message, "expand beyond") ||
			strings.Contains(message, "alternatives exceed"))

	return isPathLimit ||
		strings.HasPrefix(message, "proxy URL pattern expands beyond")
}

func validateProxyURLAuthorityQuestionMarks(pattern string) error {
	schemeEnd := strings.Index(pattern, "://")

	restStart := len("//")
	if schemeEnd >= 0 {
		restStart = schemeEnd + len("://")
	} else if !strings.HasPrefix(pattern, "//") {
		return nil
	}

	rest := pattern[restStart:]

	pathStart := proxyURLAuthorityEndForCounting(rest, 0)

	for _, token := range scanProxyURLTokens(rest) {
		if proxyURLAuthorityQuestionIsHostGlob(rest, token) {
			continue
		}

		if token.text == `\?` || token.text == "[?]" {
			return nil
		}

		if token.text != "?" || token.start > pathStart {
			continue
		}

		_, hasPort := proxyURLAuthorityPortPattern(rest[:token.start])
		authority := rest[:token.start]
		_, hostPattern, _ := splitProxyURLAuthority(authority)
		hostQuery := proxyURLBeforeStructuralFragment(rest[token.end:])

		queryKey, _, hasEquals := strings.Cut(hostQuery, "=")
		if proxyURLPatternContainsAt(hostQuery) ||
			proxyURLHasAmbiguousFragmentClass(hostQuery) ||
			proxyURLHostQueryIsAmbiguous(hostQuery, queryKey, hostPattern, hasEquals) &&
				(!hasPort || strings.Contains(hostQuery, "@")) {
			return fmt.Errorf(
				"ambiguous '?' after proxy URL host: use a hostname character class " +
					"or escape the query delimiter with \\?",
			)
		}

		return nil
	}

	return nil
}

func proxyURLAuthorityQuestionIsHostGlob(
	pattern string,
	token proxyURLToken,
) bool {
	if token.text != "?" {
		return false
	}

	for _, authorityToken := range scanProxyURLTokens(pattern[:token.start]) {
		if strings.ContainsAny(authorityToken.kinds, "#") &&
			(authorityToken.text == "#" ||
				authorityToken.text == `\#` ||
				authorityToken.text == "[#]") {
			return false
		}
	}

	if proxyURLPatternHasNegatedSlashClass(pattern[:token.start]) {
		return false
	}

	escaped, inClass := false, false
	authorityEnd := len(pattern)

	for index := token.end; index < len(pattern); index++ {
		if strings.HasPrefix(pattern[index:], "[?]") ||
			strings.HasPrefix(pattern[index:], "[?#]") ||
			strings.HasPrefix(pattern[index:], "[#?]") ||
			strings.HasPrefix(pattern[index:], `\?`) {
			authorityEnd = index
			break
		}

		switch pattern[index] {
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
		}

		escaped = false

		if !inClass && strings.ContainsRune("/#?", rune(pattern[index])) {
			authorityEnd = index
			break
		}
	}

	suffix := pattern[token.end:authorityEnd]

	return strings.HasPrefix(suffix, ".") &&
		len(suffix) > 1 &&
		!proxyURLHostGlobSuffixHasDelimiter(suffix)
}

func proxyURLPatternHasNegatedSlashClass(pattern string) bool {
	for index := 0; index < len(pattern); index++ {
		if pattern[index] != '[' {
			continue
		}

		end := proxyURLClassEnd(pattern, index)
		if end < 0 {
			return false
		}

		class := pattern[index : end+1]
		if proxyURLPatternClassIsNegated(class) &&
			strings.Contains(class, "/") {
			return true
		}

		index = end
	}

	return false
}

func proxyURLBeforeStructuralFragment(pattern string) string {
	for _, token := range scanProxyURLTokens(pattern) {
		if token.text == "#" || token.text == `\#` || token.text == "[#]" {
			return pattern[:token.start]
		}
	}

	return pattern
}

func proxyURLHasAmbiguousFragmentClass(pattern string) bool {
	for _, token := range scanProxyURLTokens(pattern) {
		if strings.ContainsRune(token.kinds, '#') &&
			token.text != "#" &&
			token.text != `\#` &&
			token.text != "[#]" &&
			strings.ContainsAny(pattern[token.end:], "=@") {
			return true
		}
	}

	return false
}

func proxyURLPatternContainsAt(pattern string) bool {
	escaped := false

	for index := 0; index < len(pattern); index++ {
		if escaped {
			escaped = false

			if pattern[index] == '@' {
				return true
			}

			continue
		}

		switch pattern[index] {
		case '\\':
			escaped = true
		case '[':
			classEnd := proxyURLClassEnd(pattern, index)
			if classEnd < 0 {
				return false
			}

			if proxyURLPatternClassMatchesCharacter(
				pattern[index:classEnd+1], "@",
			) {
				return true
			}

			index = classEnd
		case '@':
			return true
		}
	}

	return false
}

func proxyURLHostGlobSuffixHasDelimiter(suffix string) bool {
	escaped, inClass := false, false

	for _, character := range suffix {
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
		case '=', '@':
			if !inClass {
				return true
			}
		}
	}

	return false
}

type proxyURLParts struct {
	// These strings retain gobwas syntax after placeholder substitution.
	scheme, authority, path, query string
	// hasQuery preserves the distinction between no query and a literal '?'.
	hasQuery bool
}

func (parts proxyURLParts) key() string {
	return parts.scheme + "\x00" + parts.authority + "\x00" + parts.path + "\x00" +
		parts.query + "\x00" + strconv.FormatBool(parts.hasQuery)
}

func compileProxyURLParts(parts proxyURLParts) ([]proxyURLMatcher, error) {
	scheme, path, query, pathPattern, pathGlobCache, err := compileProxyURLPathGlobs(
		parts.scheme, parts.path, parts.query, parts.hasQuery,
	)
	if err != nil {
		return nil, err
	}

	return compileProxyURLAuthorityMatchers(
		parts.authority, parts.path, pathPattern, pathGlobCache,
		scheme, path, query, parts.hasQuery,
	)
}

// splitProxyURLVariants only expands ambiguous URL delimiters. Ordinary glob
// syntax stays in its component and is compiled by gobwas/glob.
func splitProxyURLVariants(pattern string) ([]proxyURLParts, error) {
	schemeEnd := strings.Index(pattern, "://")

	networkPath := strings.HasPrefix(pattern, "//")
	if schemeEnd < 0 && !networkPath {
		return nil, fmt.Errorf("pattern has no host")
	}

	scheme := ""
	restStart := len("//")

	if schemeEnd >= 0 {
		scheme = pattern[:schemeEnd]
		restStart = schemeEnd + len("://")
	}

	rest := pattern[restStart:]

	candidates, err := proxyURLBoundaryCandidates(rest)
	if err != nil {
		return nil, err
	}

	parts := []proxyURLParts{}
	seen := map[string]bool{}

	for _, candidate := range candidates {
		parsed, err := parseProxyURLStructure(rest, candidate)
		if err != nil {
			continue
		}

		parsed.scheme = scheme

		key := parsed.key()
		if seen[key] {
			continue
		}

		seen[key] = true

		parts = append(parts, parsed)
	}

	if len(parts) == 0 {
		return nil, fmt.Errorf("pattern has no valid component interpretation")
	}

	sort.Slice(parts, func(i, j int) bool { return parts[i].key() < parts[j].key() })

	return parts, nil
}

type proxyURLBoundary struct {
	// Values index scanProxyURLTokens; -1 treats that delimiter as glob syntax.
	query, fragment, slash int
}

type proxyURLToken struct {
	// [start,end) identifies original syntax. kinds lists URL delimiters that a
	// single class can represent (a negated class may include '#', for example).
	start, end int
	kinds      string
	text       string
}

//nolint:gocognit,gocyclo,nestif,funlen // Enumerates finite delimiter interpretations.
func proxyURLBoundaryCandidates(pattern string) ([]proxyURLBoundary, error) {
	tokens := scanProxyURLTokens(pattern)
	queries := []int{-1}
	slashes := []int{-1}
	fragments := []int{-1}

	pathStart := proxyURLAuthorityEndForCounting(pattern, 0)

	forceAuthorityQuery := false
	authorityQueryChosen := false

	for index, token := range tokens {
		if strings.ContainsRune(token.kinds, '?') {
			inAuthority := token.start <= pathStart
			skipQuery := false

			if inAuthority && token.text == "?" {
				if proxyURLAuthorityQuestionIsHostGlob(pattern, token) {
					continue
				}

				_, hasPort := proxyURLAuthorityPortPattern(pattern[:token.start])

				tailEnd := pathStart
				if token.end > tailEnd {
					tailEnd = len(pattern)
				}

				tail := pattern[token.end:tailEnd]
				portQuestion := hasPort && proxyURLPortQuestionTail(tail)

				if hasPort && portQuestion {
					// `?` in a port tail is a gobwas single-character wildcard;
					// an explicit [ ? ] or \? must be used for a query.
					continue
				}
			}

			if inAuthority &&
				token.text != "?" &&
				token.text != `\?` &&
				strings.Trim(token.text, "[]?#") != "" {
				// Mixed question-mark classes remain authority glob syntax.
				// Only [ ? ] and \? are explicit host/query delimiters.
				skipQuery = true
			}

			if !skipQuery && !authorityQueryChosen {
				queries = append(queries, index)
			}

			if !skipQuery && inAuthority {
				authorityQueryChosen = true
				forceAuthorityQuery = forceAuthorityQuery ||
					!strings.ContainsRune(token.kinds, '#')
			}
		}

		if strings.ContainsRune(token.kinds, '/') {
			if token.start >= pathStart ||
				!strings.Contains(pattern[token.end:pathStart], ".") {
				slashes = append(slashes, index)
			}
		}

		if strings.ContainsRune(token.kinds, '#') {
			explicitAuthorityFragment := token.text == "#" ||
				token.text == `\#` ||
				token.text == "[#]" ||
				token.text == "[?#]" ||
				token.text == "[#?]"
			if token.start < pathStart && !explicitAuthorityFragment {
				continue
			}

			fragments = append(fragments, index)
		}
	}

	if forceAuthorityQuery {
		queries = queries[1:]
	}

	queryCandidates := uniqueProxyURLInts(queries)
	slashCandidates := uniqueProxyURLInts(slashes)
	fragmentCandidates := uniqueProxyURLInts(fragments)
	candidates := []proxyURLBoundary{}

	for _, slash := range slashCandidates {
		for _, query := range queryCandidates {
			if !proxyURLQueryBoundarySafe(pattern, tokens, slash, query) {
				continue
			}

			for _, fragment := range fragmentCandidates {
				candidate := proxyURLBoundary{query: query, slash: slash, fragment: fragment}
				if proxyURLBoundaryOrder(tokens, candidate) {
					candidates = append(candidates, candidate)
					if len(candidates) > maxProxyURLCrossComponentAlternatives {
						return nil, fmt.Errorf(
							"proxy URL pattern expands beyond %d boundary alternatives",
							maxProxyURLCrossComponentAlternatives,
						)
					}
				}
			}
		}
	}

	return candidates, nil
}

// scanProxyURLTokens finds only syntax that can also be a URL delimiter.
// gobwas remains responsible for matching the protected glob fragments.
//
//nolint:gocognit,funlen // Class, escape, and brace state is kept in one pass.
func scanProxyURLTokens(pattern string) []proxyURLToken {
	tokens := []proxyURLToken{}
	escaped, inClass := false, false
	braceDepth := 0

	for index := 0; index < len(pattern); index++ {
		if end, _, ok := proxyURLBracketedHostToken(pattern, index); ok {
			index = end - 1
			continue
		}

		if escaped {
			escaped = false
			continue
		}

		switch pattern[index] {
		case '\\':
			escaped = true

			if braceDepth == 0 &&
				index+1 < len(pattern) &&
				strings.ContainsRune("?:#/", rune(pattern[index+1])) {
				tokens = append(tokens, proxyURLToken{
					start: index, end: index + 2, kinds: pattern[index+1 : index+2],
					text: pattern[index : index+2],
				})
			}
		case '[':
			classEnd := proxyURLClassEnd(pattern, index) - index
			if classEnd < 1 {
				return tokens
			}

			class := pattern[index : index+classEnd+1]
			kinds := ""

			if braceDepth == 0 {
				for _, candidate := range []byte{'?', '/', '#'} {
					if candidate == '/' && proxyURLPatternClassIsNegated(class) {
						continue
					}

					if proxyURLPatternClassMatchesCharacter(class, string(candidate)) {
						kinds += string(candidate)
					}
				}
			}

			if kinds != "" {
				tokens = append(tokens, proxyURLToken{
					start: index, end: index + classEnd + 1, kinds: kinds, text: class,
				})
			}

			index += classEnd
			inClass = false
		case ']':
			inClass = false
		case '{':
			if !inClass {
				braceDepth++
			}
		case '}':
			if !inClass && braceDepth > 0 {
				braceDepth--
			}
		case '?':
			if !inClass && braceDepth == 0 {
				tokens = append(tokens, proxyURLToken{
					start: index, end: index + 1, kinds: "?", text: "?",
				})
			}
		case '/', '#':
			if !inClass {
				kind := pattern[index]
				if kind == '/' {
					// Literal path slashes are fixed delimiters; only wildcard
					// slash encodings are ambiguity candidates.
					continue
				}

				tokens = append(tokens, proxyURLToken{
					start: index, end: index + 1, kinds: string(kind), text: string(kind),
				})
			}
		}
	}

	return tokens
}

// proxyURLBoundaryOrder rejects interpretations that place a query or fragment
// before an authority/path boundary, preventing component text from being
// reattached to a different URL section.
func proxyURLBoundaryOrder(tokens []proxyURLToken, candidate proxyURLBoundary) bool {
	slash := -1
	query := -1
	fragment := -1

	if candidate.slash >= 0 {
		slash = tokens[candidate.slash].start
	}

	if candidate.query >= 0 {
		query = tokens[candidate.query].start
	}

	if candidate.fragment >= 0 {
		fragment = tokens[candidate.fragment].start
	}

	if slash >= 0 && slash == query || slash >= 0 && slash == fragment ||
		query >= 0 && query == fragment {
		return false
	}

	if query >= 0 && slash >= 0 && query < slash {
		return false
	}

	if fragment >= 0 && query >= 0 && fragment < query {
		return false
	}

	if fragment >= 0 && slash >= 0 && fragment < slash {
		return false
	}

	return true
}

// proxyURLQueryBoundarySafe preserves `?` as a port glob unless an explicit
// bracketed/escaped query delimiter or exact-port query syntax disambiguates it.
func proxyURLQueryBoundarySafe(pattern string, tokens []proxyURLToken, slash, query int) bool {
	if query < 0 {
		return true
	}

	queryStart := tokens[query].start
	rawQueryTail := pattern[queryStart+tokens[query].textLen():]
	queryTail := proxyURLBeforeStructuralFragment(rawQueryTail)

	slashStart := proxyURLAuthorityEndForCounting(pattern, 0)

	if slash >= 0 {
		slashStart = tokens[slash].start
	}

	literalDelimiter := strings.HasPrefix(pattern[queryStart:], "[?]") ||
		strings.HasPrefix(pattern[queryStart:], `\?`)
	if !literalDelimiter &&
		proxyURLHasAmbiguousExplicitDelimiter(queryTail, rawQueryTail) {
		return false
	}

	if queryStart <= slashStart {
		authority := pattern[:queryStart]
		_, hostPattern, _ := splitProxyURLAuthority(authority)
		hostQuery := queryTail

		queryKey, _, hasEquals := strings.Cut(hostQuery, "=")

		port, hasPort := proxyURLAuthorityPortPattern(authority)
		if !literalDelimiter &&
			(proxyURLPatternContainsAt(hostQuery) ||
				proxyURLHasAmbiguousFragmentClass(hostQuery) ||
				proxyURLHostQueryIsAmbiguous(hostQuery, queryKey, hostPattern, hasEquals) &&
					(!hasPort || strings.Contains(hostQuery, "@"))) {
			return false
		}

		queryAfterExactPort := hasPort && !literalDelimiter &&
			!strings.ContainsAny(port, "*?[]{}") && queryTail != "" &&
			queryTail[0] != '/' &&
			(strings.Contains(queryTail, "=") ||
				!strings.ContainsAny(queryTail[:1], "*?[]{}"))
		if hasPort && !literalDelimiter && !queryAfterExactPort {
			return false
		}
	}

	return true
}

func proxyURLHasAmbiguousExplicitDelimiter(queryTail, rawQueryTail string) bool {
	if proxyURLQueryTailCrossesPath(queryTail) {
		return true
	}

	equals := proxyURLQueryEquals(queryTail)
	slash := strings.IndexByte(rawQueryTail, '/')

	for _, token := range scanProxyURLTokens(rawQueryTail) {
		if token.text != "[?]" && token.text != `\?` {
			continue
		}

		if equals <= 0 ||
			token.start < equals ||
			slash >= 0 && slash < token.start ||
			strings.ContainsRune(queryTail[:equals], ';') {
			return true
		}
	}

	return false
}

func proxyURLQueryTailCrossesPath(queryTail string) bool {
	slash := strings.IndexByte(queryTail, '/')

	for _, token := range scanProxyURLTokens(queryTail) {
		if strings.ContainsRune(token.kinds, '/') &&
			(slash < 0 || token.start < slash) {
			slash = token.start
		}
	}

	if slash < 0 {
		return false
	}

	equals := proxyURLQueryEquals(queryTail)
	queryKey := ""

	if equals >= 0 {
		queryKey = queryTail[:equals]
	}

	return equals < 0 ||
		slash < equals ||
		queryKey == "" ||
		strings.ContainsRune(queryKey, ';')
}

// Only an unescaped equals sign outside a class separates a query key and value.
func proxyURLQueryEquals(pattern string) int {
	for index := 0; index < len(pattern); index++ {
		switch pattern[index] {
		case '\\':
			index++
		case '[':
			index = proxyURLClassEnd(pattern, index)
			if index < 0 {
				return -1
			}
		case '=':
			return index
		}
	}

	return -1
}

func (token proxyURLToken) textLen() int { return len(token.text) }

func uniqueProxyURLInts(values []int) []int {
	seen := map[int]bool{}

	result := make([]int, 0, len(values))
	for _, value := range values {
		if !seen[value] {
			seen[value] = true
			result = append(result, value)
		}
	}

	return result
}

// parseProxyURLStructure replaces glob fragments with URL-safe numeric tokens,
// delegates component structure to net/url, and restores exact pattern text.
// It never parses a concrete proxy target, so malformed request URLs are still
// rejected independently by net/url in proxyURLAllowed.
//
//nolint:funlen,gocognit // Component protection and restoration form one transaction.
func parseProxyURLStructure(rest string, candidate proxyURLBoundary) (proxyURLParts, error) {
	tokens := scanProxyURLTokens(rest)
	protector := newProxyURLProtector(rest)
	protected := strings.Builder{}
	protected.Grow(len(rest) + 32)

	selected := map[int]byte{}
	if candidate.slash >= 0 {
		selected[candidate.slash] = '/'
	}

	if candidate.query >= 0 {
		selected[candidate.query] = '?'
	}

	if candidate.fragment >= 0 {
		selected[candidate.fragment] = '#'
	}

	tokenByStart := map[int]int{}
	for index, token := range tokens {
		tokenByStart[token.start] = index
	}

	for index := 0; index < len(rest); {
		if end, bracket, ok := proxyURLBracketedHostToken(rest, index); ok {
			protected.WriteString(protector.protect(bracket))

			index = end

			continue
		}

		delimiterLength := 0

		switch {
		case strings.HasPrefix(rest[index:], `\@`):
			delimiterLength = len(`\@`)
		case strings.HasPrefix(rest[index:], "[@]"):
			delimiterLength = len("[@]")
		}

		if delimiterLength > 0 {
			protected.WriteByte('@')

			index += delimiterLength

			continue
		}

		tokenIndex, ok := tokenByStart[index]
		if ok {
			token := tokens[tokenIndex]

			delimiter, structural := selected[tokenIndex]
			if structural {
				protected.WriteByte(delimiter)
			} else {
				protected.WriteString(protector.protect(token.text))
			}

			index = token.end

			continue
		}

		switch rest[index] {
		case '*':
			protected.WriteString(protector.protect("*"))
		case '?':
			protected.WriteString(protector.protect("?"))
		case '[':
			closing := proxyURLClassEnd(rest, index)
			if closing < 0 {
				return proxyURLParts{}, fmt.Errorf("unterminated glob class")
			}

			class := rest[index : closing+1]
			if !proxyURLPatternClassIsNegated(class) &&
				proxyURLPatternClassMatchesCharacter(class, "@") &&
				strings.Contains(rest[:index], ":") {
				protected.WriteByte('@')

				index = closing + 1

				continue
			}

			protected.WriteString(protector.protect(rest[index : closing+1]))
			index = closing + 1

			continue
		case '{':
			_, suffix, _, ok := splitProxyURLAlternatives(rest[index:])
			if ok {
				end := len(rest) - len(suffix)
				protected.WriteString(protector.protect(rest[index:end]))
				index = end

				continue
			}

			protected.WriteByte(rest[index])
		case '\\':
			if index+1 < len(rest) {
				protected.WriteString(protector.protect(rest[index : index+2]))
				index++
			}
		default:
			protected.WriteByte(rest[index])
		}

		index++
	}

	_, err := url.Parse("http://" + protected.String())
	if err != nil {
		return proxyURLParts{}, err
	}

	return proxyURLPartsFromSource(rest, tokens, candidate)
}

func proxyURLPartsFromSource(
	rest string,
	tokens []proxyURLToken,
	candidate proxyURLBoundary,
) (proxyURLParts, error) {
	queryStart, queryEnd := proxyURLSelectedToken(tokens, candidate.query)
	fragmentStart, _ := proxyURLSelectedToken(tokens, candidate.fragment)

	slashStart, slashEnd := proxyURLSelectedToken(tokens, candidate.slash)
	if literalSlash := proxyURLLiteralSlash(rest, tokens); literalSlash >= 0 &&
		(slashStart < 0 || literalSlash < slashStart) {
		slashStart, slashEnd = literalSlash, literalSlash+1
	}

	authorityEnd := len(rest)
	for _, boundary := range []int{slashStart, queryStart, fragmentStart} {
		if boundary >= 0 && boundary < authorityEnd {
			authorityEnd = boundary
		}
	}

	authority := rest[:authorityEnd]
	if authority == "" {
		return proxyURLParts{}, fmt.Errorf("pattern has no host")
	}

	componentEnd := len(rest)
	if fragmentStart >= 0 {
		componentEnd = fragmentStart
	}

	if queryStart >= 0 && queryStart < componentEnd {
		componentEnd = queryStart
	}

	path := ""
	if slashStart >= 0 && slashStart < componentEnd {
		path = rest[slashStart:componentEnd]
		if slashEnd != slashStart+1 {
			path = "/" + rest[slashEnd:componentEnd]
		}
	}

	query := ""

	if queryStart >= 0 {
		queryEndBoundary := len(rest)
		if fragmentStart >= 0 {
			queryEndBoundary = fragmentStart
		}

		query = rest[queryEnd:queryEndBoundary]
	}

	return proxyURLParts{
		authority: authority,
		path:      path,
		query:     query,
		hasQuery:  queryStart >= 0,
	}, nil
}

func proxyURLSelectedToken(tokens []proxyURLToken, index int) (start, end int) {
	if index < 0 {
		return -1, -1
	}

	return tokens[index].start, tokens[index].end
}

func proxyURLLiteralSlash(pattern string, tokens []proxyURLToken) int {
	tokenByStart := make(map[int]int, len(tokens))
	for index, token := range tokens {
		tokenByStart[token.start] = index
	}

	for index := 0; index < len(pattern); index++ {
		if pattern[index] == '[' {
			closing := proxyURLClassEnd(pattern, index)
			if closing >= 0 {
				index = closing
				continue
			}
		}

		if pattern[index] == '\\' && index+1 < len(pattern) {
			index++
			continue
		}

		if tokenIndex, ok := tokenByStart[index]; ok {
			index = tokens[tokenIndex].end - 1
			continue
		}

		if pattern[index] == '/' {
			return index
		}
	}

	return -1
}

// proxyURLBracketedHostToken protects an IPv6-shaped glob while net/url parses
// its surrounding port delimiter. The original spelling is restored before
// IPv6 address and zone globs are compiled.
func proxyURLBracketedHostToken(pattern string, start int) (end int, value string, ok bool) {
	fragment := pattern[start:]
	if proxyURLBracketedHostOpening(fragment) == 0 {
		return 0, "", false
	}

	closingStart, closingLength := proxyURLBracketedHostClosing(fragment)
	if closingStart < 0 {
		return 0, "", false
	}

	end = start + closingStart + closingLength

	return end, pattern[start:end], true
}

type proxyURLProtector struct {
	// values maps numeric placeholders back to glob atoms. sources include the
	// raw and decoded pattern forms, covering net/url's userinfo decoding.
	sources      []string
	values       []string
	placeholders []string
}

func newProxyURLProtector(source string) proxyURLProtector {
	sources := []string{source}
	if decoded, err := url.PathUnescape(source); err == nil {
		sources = append(sources, decoded)
	}

	if decoded, err := url.QueryUnescape(source); err == nil {
		sources = append(sources, decoded)
	}

	return proxyURLProtector{sources: slices.Compact(sources)}
}

func (protector *proxyURLProtector) protect(value string) string {
	placeholder := ""
	for index := len(protector.values); ; index++ {
		placeholder = fmt.Sprintf("771900%06d", index)
		if !containsProxyURLPlaceholder(protector.sources, placeholder) &&
			!slices.Contains(protector.placeholders, placeholder) {
			break
		}
	}

	protector.values = append(protector.values, value)
	protector.placeholders = append(protector.placeholders, placeholder)

	return placeholder
}

func containsProxyURLPlaceholder(sources []string, placeholder string) bool {
	return slices.ContainsFunc(sources, func(source string) bool {
		return strings.Contains(source, placeholder)
	})
}

// expandProxyURLStructuralBraces expands only brace groups whose alternatives
// can move a URL delimiter. Same-component path/query braces remain native
// gobwas syntax, avoiding a whole-pattern Cartesian expansion matrix.
//
// Branch-specific expansion keeps the original compact pattern alongside query forms.
func expandProxyURLStructuralBraces(pattern string, limit int) ([]string, error) {
	if countProxyURLHostAlternatives(pattern) > maxProxyURLHostAlternatives {
		return nil, fmt.Errorf("host expands beyond %d alternatives", maxProxyURLHostAlternatives)
	}

	return expandProxyURLStructuralBracesFrom(pattern, limit, 0, false)
}

//nolint:funlen,gocognit // Distinguishes compact path branches from query and fragment branches.
func expandProxyURLStructuralBracesFrom(
	pattern string,
	limit, searchFrom int,
	querySelected bool,
) ([]string, error) {
	for searchFrom < len(pattern) {
		prefix, suffix, alternatives, ok := splitProxyURLAlternatives(pattern[searchFrom:])
		if !ok {
			return []string{pattern}, nil
		}

		opening := searchFrom + len(prefix)
		crosses := proxyURLBraceCrossesComponent(
			pattern, opening, alternatives, querySelected,
		)

		if !crosses {
			searchFrom = opening + 1
			continue
		}

		if queryAlternatives := proxyURLBraceQueryAlternatives(
			pattern, opening, alternatives, querySelected,
		); len(queryAlternatives) > 0 {
			expanded, err := expandProxyURLStructuralBracesFrom(
				pattern, limit, len(pattern)-len(suffix), querySelected,
			)
			if err != nil {
				return nil, err
			}

			for _, alternative := range queryAlternatives {
				branch, err := expandProxyURLStructuralBracesFrom(
					pattern[:opening]+alternative+suffix,
					limit-len(expanded), 0, true,
				)
				if err != nil {
					return nil, err
				}

				expanded = append(expanded, branch...)
				if len(expanded) > limit {
					return nil, fmt.Errorf(
						"cross-component alternatives expand beyond %d patterns",
						maxProxyURLCrossComponentAlternatives,
					)
				}
			}

			return expanded, nil
		}

		expanded := make([]string, 0, len(alternatives))
		for _, alternative := range alternatives {
			branch, err := expandProxyURLStructuralBracesFrom(
				pattern[:opening]+alternative+suffix,
				limit-len(expanded), 0, querySelected,
			)
			if err != nil {
				return nil, err
			}

			expanded = append(expanded, branch...)
			if len(expanded) > limit {
				return nil, fmt.Errorf(
					"cross-component alternatives expand beyond %d patterns",
					maxProxyURLCrossComponentAlternatives,
				)
			}
		}

		return expanded, nil
	}

	return []string{pattern}, nil
}

func proxyURLBraceQueryAlternatives(
	pattern string,
	opening int,
	alternatives []string,
	querySelected bool,
) []string {
	if querySelected {
		return nil
	}

	authorityStart := 0
	if scheme := strings.Index(pattern, "://"); scheme >= 0 {
		authorityStart = scheme + len("://")
	}

	authorityEnd := proxyURLAuthorityEndForCounting(pattern, authorityStart)
	if opening < authorityEnd || proxyURLPatternHasQueryBoundaryBefore(pattern, opening, alternatives) {
		return nil
	}

	queryAlternatives := []string{}

	for _, alternative := range alternatives {
		for _, token := range scanProxyURLTokens(alternative) {
			if strings.ContainsRune(token.kinds, '?') {
				queryAlternatives = append(queryAlternatives, alternative)
				break
			}
		}
	}

	return queryAlternatives
}

func proxyURLBraceCrossesComponent(
	pattern string,
	opening int,
	alternatives []string,
	querySelected bool,
) bool {
	authorityStart := 0
	if scheme := strings.Index(pattern, "://"); scheme >= 0 {
		authorityStart = scheme + len("://")
	}

	authorityEnd := proxyURLAuthorityEndForCounting(pattern, authorityStart)

	inAuthority := opening < authorityEnd
	inQuery := querySelected ||
		proxyURLPatternHasQueryBoundaryBefore(pattern, opening, alternatives)

	if !inAuthority &&
		proxyURLBraceQuerySeparatorsVary(pattern, opening, alternatives) {
		return true
	}

	for _, alternative := range alternatives {
		queryFlag := !inAuthority && strings.Contains(alternative, "?")

		if opening < authorityStart && strings.Contains(alternative, "://") ||
			(inAuthority && strings.ContainsAny(alternative, "/@:")) ||
			(inAuthority && proxyURLAuthorityAlternativeHasQuery(alternative)) ||
			(inAuthority && (strings.Contains(alternative, `\[`) ||
				strings.Contains(alternative, `[[]`))) ||
			proxyURLAlternativeContainsFragmentDelimiter(alternative) ||
			(!inQuery && (strings.Contains(alternative, `\?`) ||
				strings.Contains(alternative, "[?]") ||
				!inAuthority && strings.Contains(alternative, "?") &&
					(strings.Contains(alternative, "=") || queryFlag))) {
			return true
		}
	}

	return false
}

func proxyURLBraceQuerySeparatorsVary(
	pattern string,
	opening int,
	alternatives []string,
) bool {
	_, suffix, _, ok := splitProxyURLAlternatives(pattern[opening:])
	if !ok {
		return false
	}

	for _, query := range scanProxyURLTokens(pattern[:opening]) {
		if query.text != "?" {
			continue
		}

		tailPrefix := pattern[query.end:opening]
		if strings.ContainsAny(tailPrefix, "/#") {
			continue
		}

		haveStatus := false
		equalsBeforeDelimiter := false

		for _, alternative := range alternatives {
			tail := tailPrefix + alternative + suffix
			explicitDelimiter := -1

			for _, token := range scanProxyURLTokens(tail) {
				if token.text == "[?]" || token.text == `\?` {
					explicitDelimiter = token.start
					break
				}
			}

			if explicitDelimiter < 0 {
				continue
			}

			equals := proxyURLQueryEquals(tail)

			status := equals >= 0 && equals < explicitDelimiter
			if haveStatus && status != equalsBeforeDelimiter {
				return true
			}

			haveStatus = true
			equalsBeforeDelimiter = status
		}
	}

	return false
}

func proxyURLAuthorityAlternativeHasQuery(alternative string) bool {
	question := strings.IndexByte(alternative, '?')
	if question <= 0 {
		return false
	}

	authority := alternative[:question]
	query := alternative[question+1:]

	if strings.Contains(query, "=") {
		return true
	}

	return !strings.ContainsAny(authority, "*?[]{}\\") &&
		!strings.ContainsAny(query, "./:#")
}

func proxyURLAlternativeContainsFragmentDelimiter(alternative string) bool {
	for _, token := range scanProxyURLTokens(alternative) {
		if strings.ContainsRune(token.kinds, '#') {
			return true
		}
	}

	return false
}

func proxyURLPatternHasQueryBoundaryBefore(
	pattern string,
	opening int,
	alternatives []string,
) bool {
	schemeStart := 0
	if schemeEnd := strings.Index(pattern[:opening], "://"); schemeEnd >= 0 {
		schemeStart = schemeEnd + len("://")
	}

	for _, token := range scanProxyURLTokens(pattern[:opening]) {
		if token.start < schemeStart || !strings.ContainsRune(token.kinds, '?') {
			continue
		}

		if token.text == `\?` || token.text == "[?]" {
			return true
		}

		if token.text == "?" {
			_, hasPort := proxyURLAuthorityPortPattern(pattern[schemeStart:token.start])

			tail := pattern[token.end:opening]
			if hasPort && proxyURLPortQuestionTail(tail) {
				continue
			}

			equals := proxyURLQueryEquals(tail)

			slash := strings.IndexByte(tail, '/')
			pathWildcardTail := strings.HasPrefix(tail, "=") ||
				strings.HasPrefix(tail, ";")
			segmentStart := strings.LastIndexByte(pattern[schemeStart:token.start], '/')

			segmentLength := token.start - schemeStart - segmentStart - 1
			if !pathWildcardTail && equals >= 0 && (slash < 0 || equals < slash) ||
				segmentLength > 1 && tail == "" &&
					!proxyURLAlternativesStartWithQueryDelimiter(alternatives) ||
				segmentLength > 1 && strings.HasPrefix(tail, "{") &&
					!proxyURLAlternativesStartWithQueryDelimiter(alternatives) {
				return true
			}
		}
	}

	return false
}

func proxyURLAlternativesStartWithQueryDelimiter(alternatives []string) bool {
	for _, alternative := range alternatives {
		if strings.HasPrefix(alternative, "?") ||
			strings.HasPrefix(alternative, `\?`) ||
			strings.HasPrefix(alternative, "[?]") {
			return true
		}
	}

	return false
}

func countProxyURLHostAlternatives(pattern string) int {
	authorityStart := 0
	if scheme := strings.Index(pattern, "://"); scheme >= 0 {
		authorityStart = scheme + len("://")
	}

	authorityEnd := proxyURLAuthorityEndForCounting(pattern, authorityStart)

	return countProxyURLBraceAlternatives(pattern[authorityStart:authorityEnd])
}

func countProxyURLBraceAlternatives(pattern string) int {
	_, suffix, alternatives, ok := splitProxyURLAlternatives(pattern)
	if !ok {
		return 1
	}

	branches := 0
	for _, alternative := range alternatives {
		branches += countProxyURLBraceAlternatives(alternative)
		if branches > maxProxyURLHostAlternatives {
			return maxProxyURLHostAlternatives + 1
		}
	}

	count := branches * countProxyURLBraceAlternatives(suffix)
	if count > maxProxyURLHostAlternatives {
		return maxProxyURLHostAlternatives + 1
	}

	return count
}

//nolint:gocognit,funlen // Tracks glob class, escape, IPv6, port-wildcard, and query state.
func proxyURLAuthorityEndForCounting(pattern string, start int) int {
	escaped, inClass := false, false

	for index := start; index < len(pattern); index++ {
		if end, _, ok := proxyURLBracketedHostToken(pattern, index); ok {
			index = end - 1
			continue
		}

		if escaped {
			escaped = false
			continue
		}

		switch pattern[index] {
		case '\\':
			if !inClass && index+1 < len(pattern) &&
				strings.ContainsRune("/?#", rune(pattern[index+1])) {
				return index
			}

			escaped = true
		case '[':
			if inClass {
				continue
			}

			classEnd := proxyURLClassEnd(pattern, index) - index
			if classEnd > 0 &&
				pattern[index:index+classEnd+1] == "[?]" {
				return index
			}

			if classEnd > 0 &&
				pattern[index:index+classEnd+1] == "[/]" {
				return index
			}

			if classEnd > 0 &&
				pattern[index:index+classEnd+1] == "[#]" {
				return index
			}

			inClass = true
		case ']':
			inClass = false
		case '/', '#':
			if !inClass {
				return index
			}
		case '?':
			if inClass {
				continue
			}

			if proxyURLAuthorityQuestionAtIsHostGlob(pattern, start, index) {
				continue
			}

			_, hasPort := proxyURLAuthorityPortPattern(pattern[start:index])

			tail := pattern[index+1:]
			if hasPort && proxyURLPortQuestionTail(tail) {
				continue
			}

			return index
		}
	}

	return len(pattern)
}

func proxyURLAuthorityQuestionAtIsHostGlob(pattern string, start, index int) bool {
	return proxyURLAuthorityQuestionIsHostGlob(pattern[start:], proxyURLToken{
		start: index - start,
		end:   index - start + 1,
		text:  "?",
	})
}

// proxyURLPortQuestionTail distinguishes a raw `?` gobwas atom in a port
// from an explicit query key. Numeric key/value forms remain queries because
// '=' cannot occur in a valid port.
func proxyURLPortQuestionTail(tail string) bool {
	tail = proxyURLBeforeStructuralFragment(tail)

	if tail == "" {
		return true
	}

	for _, delimiter := range []string{"[?]", `\?`, "/"} {
		if boundary := strings.Index(tail, delimiter); boundary >= 0 {
			tail = tail[:boundary]
		}
	}

	if tail == "" {
		return true
	}

	if strings.Contains(tail, "=") {
		return false
	}

	first := rune(tail[0])

	return strings.ContainsRune(`?*[/\{#`, first) ||
		(unicode.IsDigit(first) && !strings.Contains(tail, "="))
}

func countProxyURLBoundaryAlternatives(pattern string) int {
	parts := scanProxyURLTokens(pattern)
	count := 1

	for _, token := range parts {
		if strings.ContainsRune(token.kinds, '?') {
			count++
		}
	}

	return count
}
