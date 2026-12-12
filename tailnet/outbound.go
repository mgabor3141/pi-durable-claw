// Outbound: a SOCKS5 proxy on this host's loopback, for the harness's own connections to machines on the tailnet (a
// machine's ssh, through a `ProxyCommand`). A SOCKS5 listener serves it, and every dial goes through this node
// (`tsnet.Server.Dial`), so the MagicDNS name of a peer resolves and the tailnet's own rules apply.
//
// Only the hosts an allowlist file names are reachable. The harness writes that file from the machines the user added,
// so the agent can reach the machines it was given and no other peer on the tailnet, whatever the tailnet's ACLs say.
// The file is re-read as it changes: machines come and go without a restart.
package main

import (
	"context"
	"fmt"
	"log"
	"net"
	"os"
	"strings"
	"sync"
	"time"

	"tailscale.com/net/socks5"
	"tailscale.com/tsnet"
)

// how often the allowlist file is read again. A machine added or removed shows within this window.
const allowPoll = 2 * time.Second

// AllowList is the hosts outbound connections may go to: one name per line, a `#` comment and blank lines ignored.
// Matching is on the host alone (the port is dropped), case-insensitive.
type AllowList struct {
	path string

	mu    sync.RWMutex
	hosts map[string]bool
}

func newAllowList(path string) *AllowList {
	a := &AllowList{path: path, hosts: map[string]bool{}}
	a.reload()
	return a
}

// reload reads the file again. A missing file is an empty list, not an error: nothing may be reached until the harness
// names a machine.
func (a *AllowList) reload() {
	hosts := map[string]bool{}
	if data, err := os.ReadFile(a.path); err == nil {
		for _, line := range strings.Split(string(data), "\n") {
			if i := strings.IndexByte(line, '#'); i >= 0 {
				line = line[:i]
			}
			if host := strings.ToLower(strings.TrimSpace(line)); host != "" {
				hosts[host] = true
			}
		}
	}
	a.mu.Lock()
	a.hosts = hosts
	a.mu.Unlock()
}

// Allowed: may a connection to `host:port` go out?
func (a *AllowList) Allowed(address string) bool {
	host := address
	if h, _, err := net.SplitHostPort(address); err == nil {
		host = h
	}
	a.mu.RLock()
	defer a.mu.RUnlock()
	return a.hosts[strings.ToLower(strings.Trim(host, "[]"))]
}

// watch reloads the allowlist until ctx ends.
func (a *AllowList) watch(ctx context.Context) {
	ticker := time.NewTicker(allowPoll)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			a.reload()
		}
	}
}

// serveOutbound starts the SOCKS5 proxy on address and blocks until ctx ends. Dials it does not allow fail at the
// client, with the reason, so an ssh to an unlisted peer says why instead of hanging.
func serveOutbound(ctx context.Context, server *tsnet.Server, address string, allow *AllowList, logger *log.Logger) {
	listener, err := net.Listen("tcp", address)
	if err != nil {
		logger.Printf("outbound: cannot listen on %s: %v", address, err)
		return
	}
	go func() { <-ctx.Done(); _ = listener.Close() }()
	logger.Printf("outbound: SOCKS5 on %s for %d allowed hosts", address, len(allow.hosts))
	proxy := &socks5.Server{
		Logf: logger.Printf,
		Dialer: func(ctx context.Context, network, addr string) (net.Conn, error) {
			if !allow.Allowed(addr) {
				return nil, fmt.Errorf("%s is not a machine this host may reach", addr)
			}
			return server.Dial(ctx, network, addr)
		},
	}
	if err := proxy.Serve(listener); err != nil && ctx.Err() == nil {
		logger.Printf("outbound: %v", err)
	}
}
