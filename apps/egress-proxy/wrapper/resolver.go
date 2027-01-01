package main

import (
	"context"
	"net"
	"slices"
	"strings"
)

// ExtraDenyRanges are refused on top of Smokescreen's own classification:
// reserved, documentation, benchmarking and future-use IPv4 ranges it allows by default.
var ExtraDenyRanges = []string{
	"0.0.0.0/8",
	"192.0.0.0/24",
	"192.0.2.0/24",
	"198.18.0.0/15",
	"198.51.100.0/24",
	"203.0.113.0/24",
	"240.0.0.0/4",
}

// deniedRanges is every IPv4 range this proxy never connects to: ExtraDenyRanges plus what
// Smokescreen refuses anyway (private, loopback, link-local/metadata, CGNAT, multicast).
var deniedRanges = parseRanges(append([]string{
	"10.0.0.0/8",
	"100.64.0.0/10",
	"127.0.0.0/8",
	"169.254.0.0/16",
	"172.16.0.0/12",
	"192.168.0.0/16",
	"224.0.0.0/4",
}, ExtraDenyRanges...))

func parseRanges(cidrs []string) []*net.IPNet {
	out := make([]*net.IPNet, 0, len(cidrs))
	for _, cidr := range cidrs {
		_, network, err := net.ParseCIDR(cidr)
		if err != nil {
			panic(err)
		}
		out = append(out, network)
	}
	return out
}

// AddressDenied reports whether the proxy must never connect to `ip`: any IPv6 address (the proxy
// is IPv4 only, so no mapped, NAT64, 6to4 or Teredo form gets through), anything not global
// unicast, and every denied range.
func AddressDenied(ip net.IP) bool {
	// To4 is nil for every real IPv6 address; an IPv4-mapped one is the IPv4 address it maps.
	v4 := ip.To4()
	if v4 == nil {
		return true
	}
	if !v4.IsGlobalUnicast() || v4.IsLoopback() || v4.IsPrivate() {
		return true
	}
	for _, network := range deniedRanges {
		if network.Contains(v4) {
			return true
		}
	}
	return false
}

var retiredRelayRange = parseRanges([]string{"192.88.99.0/24"})[0]

// lookup is the part of *net.Resolver the guard needs; tests replace it.
type lookup interface {
	LookupPort(ctx context.Context, network, service string) (int, error)
	LookupIP(ctx context.Context, network, host string) ([]net.IP, error)
}

// GuardResolver refuses a whole name when ANY address it resolves to is denied (learned from
// OpenBot agent-computer/src/egress.ts:415-418): a name answering one public and one private
// address is not reachable at all, so the proxy never picks the public one of a mixed answer an
// attacker controls. Open mode classifies IPv4 literals directly. Smokescreen still classifies the address it
// dials (the second layer).
type GuardResolver struct {
	Next        lookup
	Open        bool
	Deny        []*net.IPNet
	DeniedHosts []string
}

// refusal is a resolution failure: Smokescreen answers 502 and dials nothing.
func refusal(host string) error {
	return &net.DNSError{Err: "refused: destination is not allowed", Name: host, IsNotFound: true}
}

func (r GuardResolver) denies(ip net.IP) bool {
	if AddressDenied(ip) || (r.Open && retiredRelayRange.Contains(ip)) {
		return true
	}
	for _, network := range r.Deny {
		if network.Contains(ip) {
			return true
		}
	}
	return false
}

func (r GuardResolver) LookupPort(ctx context.Context, network, service string) (int, error) {
	return r.Next.LookupPort(ctx, network, service)
}

func (r GuardResolver) LookupIP(ctx context.Context, network, host string) ([]net.IP, error) {
	if ip := net.ParseIP(host); ip != nil {
		if r.Open && !strings.Contains(host, ":") && !r.denies(ip) {
			return []net.IP{ip}, nil
		}
		return nil, refusal(host)
	}
	if HostProblem(host) != "" || slices.Contains(r.DeniedHosts, host) {
		return nil, refusal(host)
	}
	// IPv4 only, whatever network the caller asked for.
	ips, err := r.Next.LookupIP(ctx, "ip4", host)
	if err != nil {
		return nil, err
	}
	if len(ips) == 0 {
		return nil, refusal(host)
	}
	for _, ip := range ips {
		if r.denies(ip) {
			return nil, refusal(host)
		}
	}
	return ips, nil
}
