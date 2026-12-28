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

// Package networkpolicy restricts dynamic server-side destinations to
// operator-approved networks.
package networkpolicy

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

// perAddressDialTimeout bounds each connection attempt, so one unresponsive
// address cannot use the whole request deadline before others are tried.
const perAddressDialTimeout = 5 * time.Second

// ErrDestinationDenied marks a dynamic upstream rejected by the policy.
var ErrDestinationDenied = errors.New("dynamic destination denied")

// DefaultAllowedPorts are the Kubernetes API server ports dynamic upstreams
// may use without an operator allowance.
var DefaultAllowedPorts = []PortRange{{First: 443, Last: 443}, {First: 6443, Last: 6443}}

// alwaysDeniedPrefixes are link-local and cloud metadata endpoints that no
// operator allowance can re-enable.
var alwaysDeniedPrefixes = []netip.Prefix{
	netip.MustParsePrefix("169.254.0.0/16"),
	// AWS IMDS, DNS and NTP over IPv6.
	netip.MustParsePrefix("fd00:ec2::/64"),
	// Azure's virtual host platform / WireServer endpoint.
	netip.MustParsePrefix("168.63.129.16/32"),
	// Alibaba Cloud metadata, inside the otherwise allowable CGNAT range.
	netip.MustParsePrefix("100.100.100.200/32"),
}

// ipv4TailPrefixes carry an IPv4 address in their last 32 bits.
var ipv4TailPrefixes = []netip.Prefix{
	// IPv4-compatible (deprecated).
	netip.MustParsePrefix("::/96"),
	// IPv4-translated (RFC 2765).
	netip.MustParsePrefix("::ffff:0:0:0/96"),
	// NAT64 well-known prefix.
	netip.MustParsePrefix("64:ff9b::/96"),
}

// nonPublicPrefixes are private, shared, documentation, reserved, multicast
// and translation ranges that dynamic upstreams may reach only through an
// operator allowance.
var nonPublicPrefixes = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("10.0.0.0/8"),
	netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("127.0.0.0/8"),
	netip.MustParsePrefix("169.254.0.0/16"),
	netip.MustParsePrefix("172.16.0.0/12"),
	netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("192.88.99.0/24"),
	netip.MustParsePrefix("192.168.0.0/16"),
	netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("198.51.100.0/24"),
	netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("224.0.0.0/4"),
	netip.MustParsePrefix("240.0.0.0/4"),
	netip.MustParsePrefix("::/96"),
	netip.MustParsePrefix("::ffff:0:0:0/96"),
	netip.MustParsePrefix("64:ff9b::/96"),
	netip.MustParsePrefix("64:ff9b:1::/48"),
	netip.MustParsePrefix("100::/64"),
	netip.MustParsePrefix("2001::/23"),
	netip.MustParsePrefix("2001:db8::/32"),
	netip.MustParsePrefix("2002::/16"),
	netip.MustParsePrefix("3fff::/20"),
	netip.MustParsePrefix("5f00::/16"),
	netip.MustParsePrefix("fec0::/10"),
	netip.MustParsePrefix("fc00::/7"),
	netip.MustParsePrefix("fe80::/10"),
	netip.MustParsePrefix("ff00::/8"),
}

// PortRange is an inclusive range of TCP ports.
type PortRange struct {
	// First is the lowest port in the range.
	First uint16
	// Last is the highest port in the range. It equals First for a single
	// port.
	Last uint16
}

// contains reports whether port is within r.
func (r PortRange) contains(port uint16) bool {
	return port >= r.First && port <= r.Last
}

// Allowances are operator-configured exceptions to the default policy.
type Allowances struct {
	// Networks are prefixes that may be reached even though they are not
	// public. Always-denied metadata ranges stay denied.
	Networks []netip.Prefix
	// Ports are allowed in addition to DefaultAllowedPorts.
	Ports []PortRange
}

// Copy returns an Allowances that shares no backing arrays with a.
func (a Allowances) Copy() Allowances {
	return Allowances{
		Networks: append([]netip.Prefix(nil), a.Networks...),
		Ports:    append([]PortRange(nil), a.Ports...),
	}
}

// ParseAllowances parses the operator's network and port allowances.
func ParseAllowances(networks, ports string) (Allowances, error) {
	allowedNetworks, err := ParseAllowedNetworks(networks)
	if err != nil {
		return Allowances{}, err
	}

	allowedPorts, err := ParseAllowedPorts(ports)
	if err != nil {
		return Allowances{}, err
	}

	return Allowances{Networks: allowedNetworks, Ports: allowedPorts}, nil
}

// Denial describes a destination rejected by the policy.
type Denial struct {
	// Host is the host name or IP literal the caller asked for.
	Host string
	// Address is the resolved address that was rejected. It is the zero value
	// when the port was rejected before resolution.
	Address netip.Addr
	// Port is the requested port as written.
	Port string
	// Reason is "port" or "address", naming the check that failed.
	Reason string
}

// denialObserver holds the function set by SetDenialObserver, or nil.
var denialObserver atomic.Pointer[func(Denial)]

// SetDenialObserver registers a function called for every rejected
// destination, replacing any previous observer. Pass nil to remove it.
func SetDenialObserver(observer func(Denial)) {
	if observer == nil {
		denialObserver.Store(nil)
		return
	}

	denialObserver.Store(&observer)
}

// reportDenial passes denial to the registered observer, if any.
func reportDenial(denial Denial) {
	if observer := denialObserver.Load(); observer != nil {
		(*observer)(denial)
	}
}

// Policy validates and dials resolved dynamic-upstream addresses.
type Policy struct {
	// Allowed are operator-allowed networks. See Allowances.Networks.
	Allowed []netip.Prefix
	// Ports are allowed in addition to DefaultAllowedPorts.
	Ports []PortRange
	// Lookup resolves a host name for the given network ("ip", "ip4" or
	// "ip6"). Nil uses net.DefaultResolver.
	Lookup func(context.Context, string, string) ([]netip.Addr, error)
	// Dial connects to an already validated address. Nil uses a net.Dialer
	// with 30-second timeouts.
	Dial func(context.Context, string, string) (net.Conn, error)
}

// ParseAllowedPorts parses a comma-separated list of ports or inclusive
// port ranges such as "8443,30000-32767".
func ParseAllowedPorts(value string) ([]PortRange, error) {
	parts := strings.Split(value, ",")
	allowed := make([]PortRange, 0, len(parts))

	for _, part := range parts {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}

		firstText, lastText, isRange := strings.Cut(part, "-")
		if !isRange {
			lastText = firstText
		}

		first, firstErr := parsePort(firstText)
		last, lastErr := parsePort(lastText)

		if firstErr != nil || lastErr != nil || first > last {
			return nil, fmt.Errorf("invalid allowed port %q", part)
		}

		allowed = append(allowed, PortRange{First: first, Last: last})
	}

	return allowed, nil
}

// parsePort parses a decimal TCP port in 1-65535, ignoring surrounding space.
func parsePort(value string) (uint16, error) {
	port, err := strconv.ParseUint(strings.TrimSpace(value), 10, 16)
	if err != nil || port == 0 {
		return 0, fmt.Errorf("invalid port %q", value)
	}

	return uint16(port), nil
}

// AllowsPort reports whether port is a default or operator-allowed port.
func (p Policy) AllowsPort(port uint16) bool {
	for _, ranges := range [][]PortRange{DefaultAllowedPorts, p.Ports} {
		for _, allowed := range ranges {
			if allowed.contains(port) {
				return true
			}
		}
	}

	return false
}

// ParseAllowedNetworks parses a comma-separated allowlist of CIDRs or IPs.
func ParseAllowedNetworks(value string) ([]netip.Prefix, error) {
	parts := strings.Split(value, ",")
	allowed := make([]netip.Prefix, 0, len(parts))

	for _, part := range parts {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}

		prefix, err := netip.ParsePrefix(part)
		if err != nil {
			address, addressErr := netip.ParseAddr(part)
			if addressErr != nil {
				return nil, fmt.Errorf("invalid allowed network %q: %w", part, err)
			}

			prefix = netip.PrefixFrom(address, address.BitLen())
		}

		if prefix.Bits() < 8 {
			return nil, fmt.Errorf(
				"allowed network %q is too broad; prefix length must be at least /8", part)
		}

		allowed = append(allowed, prefix.Masked())
	}

	return allowed, nil
}

// Allows reports whether the address is explicitly allowed or is a public
// unicast address allowed by the default policy.
func (p Policy) Allows(address netip.Addr) bool {
	original := address.WithZone("")

	if alwaysDenied(original) || alwaysDenied(original.Unmap()) ||
		embeddedIPv4Denied(original) {
		return false
	}

	for _, prefix := range p.Allowed {
		if prefix.Contains(original) {
			return true
		}
	}

	address = original.Unmap()

	for _, prefix := range p.Allowed {
		if prefix.Contains(address) {
			return true
		}
	}

	return publicAddress(address)
}

// alwaysDenied reports whether address is one of the endpoints that operator
// allowances cannot authorize.
func alwaysDenied(address netip.Addr) bool {
	for _, prefix := range alwaysDeniedPrefixes {
		if prefix.Contains(address) {
			return true
		}
	}

	return false
}

// embeddedIPv4Denied reports whether address carries an embedded IPv4
// destination that the default policy would not allow directly. This check
// runs before any operator IPv6 prefix can authorize the translation parent.
func embeddedIPv4Denied(address netip.Addr) bool {
	for _, embedded := range embeddedIPv4(address) {
		embedded = embedded.WithZone("")
		if alwaysDenied(embedded) || !publicAddress(embedded) {
			return true
		}
	}

	return false
}

// publicAddress reports whether address is public after applying every direct
// address denial used by Policy.
func publicAddress(address netip.Addr) bool {
	for _, prefix := range nonPublicPrefixes {
		if prefix.Contains(address) {
			return false
		}
	}

	return address.IsValid() &&
		address.IsGlobalUnicast() &&
		!address.IsPrivate() &&
		!address.IsLoopback() &&
		!address.IsLinkLocalUnicast() &&
		!address.IsLinkLocalMulticast() &&
		!address.IsMulticast() &&
		!address.IsUnspecified()
}

// embeddedIPv4 returns IPv4 destinations encoded by supported translation and
// tunnelling forms. Teredo carries both the server and obfuscated client IPv4,
// so both are returned.
func embeddedIPv4(address netip.Addr) []netip.Addr {
	if !address.Is6() {
		return nil
	}

	bytes := address.As16()
	embedded := make([]netip.Addr, 0, 3)

	appendIPv4 := func(octets ...int) {
		var raw [4]byte
		for i, offset := range octets {
			raw[i] = bytes[offset]
		}

		embedded = append(embedded, netip.AddrFrom4(raw))
	}

	if address.Is4In6() {
		appendIPv4(12, 13, 14, 15)
	}

	for _, prefix := range ipv4TailPrefixes {
		if prefix.Contains(address) {
			appendIPv4(12, 13, 14, 15)
			break
		}
	}

	for _, offsets := range localNAT64IPv4Offsets(address) {
		appendIPv4(offsets...)
	}

	// 6to4 stores the IPv4 address in bits 16-47.
	if netip.MustParsePrefix("2002::/16").Contains(address) {
		appendIPv4(2, 3, 4, 5)
	}

	// Teredo stores its server at bits 32-63 and the client's complement at
	// the final 32 bits. Both affect a connection made through the endpoint.
	if netip.MustParsePrefix("2001::/32").Contains(address) {
		appendIPv4(4, 5, 6, 7)

		embedded = append(embedded, netip.AddrFrom4([4]byte{
			^bytes[12], ^bytes[13], ^bytes[14], ^bytes[15],
		}))
	}

	// ISATAP identifies the IPv4 interface with 0000:5efe or 0200:5efe in
	// its interface identifier. The containing /64 may be any operator prefix.
	if bytes[10] == 0x5e && bytes[11] == 0xfe &&
		(bytes[8] == 0 && bytes[9] == 0 || bytes[8] == 0x02 && bytes[9] == 0) {
		appendIPv4(12, 13, 14, 15)
	}

	return embedded
}

// localNAT64IPv4Offsets returns every supported RFC 6052 interpretation
// inside the local-use /48. An operator allowing the parent cannot choose
// which of /48, /56, /64, or /96 is used by a downstream translator.
func localNAT64IPv4Offsets(address netip.Addr) [][]int {
	if !netip.MustParsePrefix("64:ff9b:1::/48").Contains(address) {
		return nil
	}

	return [][]int{
		{6, 7, 9, 10},
		{7, 9, 10, 11},
		{9, 10, 11, 12},
		{12, 13, 14, 15},
	}
}

// lookup returns p.Lookup or the default resolver.
func (p Policy) lookup() func(context.Context, string, string) ([]netip.Addr, error) {
	if p.Lookup != nil {
		return p.Lookup
	}

	return net.DefaultResolver.LookupNetIP
}

// dial returns p.Dial or the default dialer.
func (p Policy) dial() func(context.Context, string, string) (net.Conn, error) {
	if p.Dial != nil {
		return p.Dial
	}

	dialer := &net.Dialer{Timeout: 30 * time.Second, KeepAlive: 30 * time.Second}

	return dialer.DialContext
}

// Resolve checks every answer and returns one concrete address for dialing.
// Resolving and then dialing that IP prevents a DNS rebinding between the
// policy check and the actual connection.
func (p Policy) Resolve(ctx context.Context, network, address string) (string, error) {
	addresses, port, err := p.resolveAll(ctx, network, address)
	if err != nil {
		return "", err
	}

	return net.JoinHostPort(addresses[0].String(), port), nil
}

// resolveAll splits address into host and port, rejects a disallowed port,
// resolves host for network and returns every answer with the port. It fails
// with ErrDestinationDenied, reporting the denial, unless the port and every
// resolved address are allowed.
func (p Policy) resolveAll(
	ctx context.Context, network, address string,
) ([]netip.Addr, string, error) {
	host, port, err := net.SplitHostPort(address)
	if err != nil {
		return nil, "", fmt.Errorf("invalid dynamic upstream address %q: %w", address, err)
	}

	portNumber, portErr := parsePort(port)
	if portErr != nil || !p.AllowsPort(portNumber) {
		reportDenial(Denial{Host: host, Port: port, Reason: "port"})

		return nil, "", fmt.Errorf("dynamic upstream %q uses disallowed port %s: %w",
			host, port, ErrDestinationDenied)
	}

	addresses := []netip.Addr{}

	parsedLiteral := false
	if parsed, parseErr := netip.ParseAddr(host); parseErr == nil {
		parsedLiteral = true

		addresses = append(addresses, parsed)
	} else {
		lookupNetwork := "ip"

		switch network {
		case "tcp4":
			lookupNetwork = "ip4"
		case "tcp6":
			lookupNetwork = "ip6"
		}

		addresses, err = p.lookup()(ctx, lookupNetwork, host)
		if err != nil {
			return nil, "", fmt.Errorf("resolving dynamic upstream %q: %w", host, err)
		}
	}

	if len(addresses) == 0 {
		return nil, "", fmt.Errorf("dynamic upstream %q resolved to no addresses", host)
	}

	// Resolver implementations may represent native IPv4 answers as mapped
	// IPv6. Normalize only resolver output; a mapped address explicitly
	// supplied by the caller remains subject to the strict literal policy.
	if !parsedLiteral {
		for i := range addresses {
			addresses[i] = addresses[i].Unmap()
		}
	}

	// Reject mixed or rotating answers unless every address is permitted.
	for _, resolved := range addresses {
		if !p.Allows(resolved) {
			reportDenial(Denial{Host: host, Address: resolved, Port: port, Reason: "address"})

			return nil, "", fmt.Errorf("dynamic upstream %q resolves to disallowed address %s: %w",
				host, resolved, ErrDestinationDenied)
		}
	}

	return addresses, port, nil
}

// DialContext validates the resolved target immediately before connecting.
func (p Policy) DialContext(ctx context.Context, network, address string) (net.Conn, error) {
	addresses, port, err := p.resolveAll(ctx, network, address)
	if err != nil {
		return nil, err
	}

	var dialErrors []error

	for _, address := range addresses {
		resolved := net.JoinHostPort(address.String(), port)

		attemptCtx, cancel := context.WithTimeout(ctx, perAddressDialTimeout)
		conn, dialErr := p.dial()(attemptCtx, network, resolved)

		cancel()

		if dialErr == nil {
			return conn, nil
		}

		if ctx.Err() != nil {
			return nil, ctx.Err()
		}

		dialErrors = append(dialErrors, fmt.Errorf("%s: %w", resolved, dialErr))
	}

	return nil, fmt.Errorf("all validated dynamic upstream addresses failed: %w", errors.Join(dialErrors...))
}
