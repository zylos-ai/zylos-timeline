---
date: "2026-12-19"
title: "DNS Resolution, Poisoned Records, and SSRF Boundaries in Proxy-Chained AI Agent Sandboxes"
description: "A systems-level engineering analysis of why host-side DNS validation breaks under proxy chaining and why blind delegation opens SSRF holes—covering HTTP CONNECT and SOCKS5 resolution semantics, Stripe Smokescreen, Squid, Envoy, Anthropic sandbox-runtime, RFC 6890 dual-stack pitfalls, and a two-mode gateway blueprint."
tags: ["research", "ai-agents", "sandboxing", "ssrf", "dns", "proxy-chaining", "networking"]
---

## Executive Summary

Autonomous AI agents routinely execute untrusted shell commands, fetch web pages, invoke Model Context Protocol (MCP) tools, and install third-party packages inside isolated sandboxes. To prevent prompt-injected agents from exfiltrating secrets or scanning internal infrastructure, modern sandboxes strip direct network access from the sandboxed process and force all egress through a **host-side local proxy gateway** enforcing domain allowlists and Server-Side Request Forgery (SSRF) IP filters (**Verified**, [Anthropic Sandbox Runtime](https://github.com/anthropic-experimental/sandbox-runtime)). When that sandbox runs behind a **corporate, VPN, or regional upstream proxy**, however, engineers collide with an architectural paradox: *where* DNS resolution happens determines whether the sandbox fails closed on legitimate traffic or fails open on internal networks (**Inference**).

- **Local host-side DNS resolution before proxy chaining causes brittle, hard-to-diagnose failures.** If the local sandbox gateway resolves destination hostnames via `getaddrinfo` or `dns.lookup` before issuing `CONNECT host:port` to an upstream proxy, it breaks on split-horizon internal names, fails on poisoned or censored local DNS resolvers (which frequently inject forged `A`/`AAAA` records inside RFC 6890 non-global blocks such as `2001::/23` or `198.18.0.0/15`), and triggers false-positive `NON_PUBLIC_ADDRESS` 403 rejections in IPv6-first dual-stack environments whenever a single poisoned `AAAA` record trips an all-or-nothing validator (**Inference**; IANA registry classifications **Verified**, [IANA IPv6 Special-Purpose Registry](https://www.iana.org/assignments/iana-ipv6-special-registry/iana-ipv6-special-registry.xhtml), [IANA IPv4 Special-Purpose Registry](https://www.iana.org/assignments/iana-ipv4-special-registry/iana-ipv4-special-registry.xhtml)).
- **Blindly skipping SSRF checks when an upstream proxy is configured silently relocates the trust boundary.** General-purpose forward proxies rarely block RFC 1918 subnets, Carrier-Grade NAT (`100.64.0.0/10`), cloud Instance Metadata Services (`169.254.169.254`, `fd00:ec2::/32`), or tailnets. Delegating unvalidated literal IPs or unguarded hostnames to an upstream proxy exposes the *upstream's* private network and metadata plane to any sandboxed agent (**Inference**).
- **Production egress proxies split sharply on whether DNS runs before or after parent-proxy selection.** Stripe Smokescreen calls `safeResolve` (resolving locally and pinning the selected IP) *before* `selectUpstreamProxy` (**Verified**, [stripe/smokescreen `smokescreen.go`](https://github.com/stripe/smokescreen/blob/master/pkg/smokescreen/smokescreen.go)); Squid's `dst` ACL triggers local DNS lookups even when `never_direct allow all` forces traffic to a `cache_peer`, whereas `dstdomain` matches hostname strings (**Verified**, [Squid `acl` Docs](https://www.squid-cache.org/Doc/config/acl/), [Squid `never_direct` Docs](https://www.squid-cache.org/Doc/config/never_direct/)); Envoy separates local DNS resolution (`dynamic_forward_proxy`) from opaque upstream tunneling (`tcp_proxy` `tunneling_config`) (**Verified**, [Envoy Dynamic Forward Proxy](https://www.envoyproxy.io/docs/envoy/latest/configuration/http/http_filters/dynamic_forward_proxy_filter), [Envoy Upgrades & Tunneling](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/http/upgrades)); and Anthropic's `sandbox-runtime` (`srt`) performs single-resolution IP-pinned SSRF checks only on direct dials, explicitly delegating resolution and address policy to the parent proxy when chained (**Verified**, [sandbox-runtime `resolved-address-guard.ts`](https://github.com/anthropic-experimental/sandbox-runtime/blob/main/src/sandbox/resolved-address-guard.ts)).
- **Resilient agent gateways require an explicit two-mode architecture.** In **direct-egress mode**, resolve once at the gateway, reject any RFC 6890 non-global or embedded-IPv4 target across all returned records, and connect directly to the validated IP (IP pinning) while preserving TLS SNI and the `Host` header. In **proxy-chained mode**, unconditionally block disallowed literal IPs and enforce strict hostname allowlists locally, pass raw hostnames upstream via `CONNECT host:port` or SOCKS5 `ATYP=0x03` (`socks5h://`) without consulting untrusted local DNS, enforce IP-level SSRF filtering at the **egress-terminating proxy**, and never silently fall back to direct egress when the upstream proxy fails (**Inference**).

**Evidence labels.** **Verified** denotes protocol specifications, IANA address-block properties, or open-source proxy implementation details confirmed directly against official RFCs, IANA registries, documentation, or source code cited inline. **Inference** denotes failure-mode analysis, threat modeling, and architectural blueprints derived from those mechanisms.

---

## 1. The Proxy-Chaining Paradox in Sandboxed AI Agents

### 1.1 Why Sandboxed AI Agents Interpose Local Egress Gateways

Traditional web services run fixed code written by developers; autonomous AI agents run dynamically synthesized commands, shell pipelines, Python/Node scripts, and third-party MCP servers steered by untrusted external inputs (web pages, issue comments, emails, and repositories). A single prompt injection can instruct an agent to run `curl http://169.254.169.254/latest/meta-data/` or probe internal Redis, Kubernetes API, or database ports on the host or VPC (**Inference**).

To contain that blast radius without requiring heavyweight virtual machines for every tool call, modern AI agent sandboxes isolate the network stack at the OS boundary and interpose a **host-side local egress gateway**:

- **Linux (`bubblewrap` / network namespaces + Unix-socket bridges):** The runtime spawns the agent inside an empty network namespace (`--unshare-net`) with no external routes or raw sockets, bind-mounting Unix domain sockets into the sandbox that bridge to host-side HTTP and SOCKS5 proxies (**Verified**, [Anthropic Sandbox Runtime](https://github.com/anthropic-experimental/sandbox-runtime)).
- **macOS (Seatbelt `sandbox-exec`):** Generated Seatbelt profiles deny outbound sockets except to designated `localhost` proxy ports owned by the host runtime (**Verified**, [Anthropic Sandbox Runtime](https://github.com/anthropic-experimental/sandbox-runtime)).
- **Container & microVM sandboxes (gVisor, Kata, Docker):** Sandboxed workloads are attached to an internal-only bridge or host-mediated proxy with `HTTP_PROXY`, `HTTPS_PROXY`, and `ALL_PROXY` pointed at the gateway, preventing unmediated outbound TCP/UDP egress (**Inference**).

Inside this single-hop topology, the local egress gateway wears two hats simultaneously: (1) an **application-layer policy engine** enforcing domain allowlists/denylists, and (2) a **network-layer SSRF boundary** resolving hostnames and blocking loopback (`127.0.0.0/8`, `::1/128`), RFC 1918 private networks (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), CGNAT (`100.64.0.0/10`), cloud metadata endpoints (`169.254.169.254`, `fd00:ec2::/32`), IPv6 Unique Local Addresses (`fc00::/7`), and other RFC 6890 non-global ranges.

The trouble begins the moment that host machine does not connect directly to the public internet—when the host itself sits behind an **upstream corporate HTTP proxy, a regional/VPN SOCKS5 proxy, or a transparent TUN-based proxy**. Suddenly, two failure modes pull the gateway in opposite directions (**Inference**).

```text
  FAILURE MODE A: Host-Side Local DNS Before Chaining
  ===================================================
  [Agent Sandbox] --CONNECT api.example.com:443--> [Local Gateway]
                                                        |
                                 1. Local getaddrinfo() | (untrusted/poisoned/split-horizon DNS)
                                                        v
                                 Returns AAAA: 2001:db8::1 (or 198.18.0.42 FakeIP)
                                                        |
                                 2. RFC 6890 SSRF check REJECTS (403 NON_PUBLIC_ADDRESS)
                                                        X  (Upstream proxy never contacted!)

  FAILURE MODE B: Blind Upstream Delegation (Skipping All Local Checks)
  =====================================================================
  [Agent Sandbox] --CONNECT 169.254.169.254:80---> [Local Gateway]
                                                        |
                                 1. Upstream proxy configured -> skips local IP/SSRF guard!
                                                        v
                     --CONNECT 169.254.169.254:80--> [Upstream Corporate/VPN Proxy]
                                                        |
                                 2. General-purpose proxy has NO SSRF IP filter
                                                        v
                                 3. Connects to upstream host's Cloud IMDS / internal VPC!
```

### 1.2 Failure Mode A: Host-Side Local DNS Resolution Before Proxy Chaining

Many SSRF-hardened proxies implement a uniform pre-flight hook: before forwarding *any* request, resolve the destination hostname using the host OS resolver (`getaddrinfo` / Node's `dns.lookup` / Go's `net.Resolver.LookupIP`) and reject the request if any returned address falls inside a denied CIDR range. When chained to an upstream proxy, this design fails in four distinct operational environments (**Inference**):

1. **Poisoned or censored local DNS resolvers:** On networks subject to DNS tampering, ISP injection, or active censorship, querying a blocked public domain against the host's local DNS resolver frequently returns forged `A` or `AAAA` records pointing into reserved or unroutable address blocks—including IANA's `2001::/23` IETF Protocol Assignments space, `198.18.0.0/15` benchmarking ranges, or loopback/private prefixes. Even though the *upstream* proxy sits in a clean network where the domain resolves legitimately to a public IP, the local gateway's pre-flight lookup sees the poisoned local record and aborts the connection with `403 Forbidden` (`NON_PUBLIC_ADDRESS`) before the upstream proxy ever receives `CONNECT`.
2. **Virtual DNS / FakeIP TUN proxies on the host:** Many developer and edge VPN clients run a local TUN interceptor that answers local DNS queries with synthetic `198.18.0.0/15` (RFC 2544 Benchmarking) addresses so the TUN driver can map flows back to domain names. Because `198.18.0.0/15` is marked `Globally Reachable: False` in IANA's IPv4 Special-Purpose Registry (**Verified**, [IANA IPv4 Special-Purpose Registry](https://www.iana.org/assignments/iana-ipv4-special-registry/iana-ipv4-special-registry.xhtml)), a local SSRF filter running ahead of the proxy rejects *every* domain resolved through the TUN's DNS daemon.
3. **Dual-stack IPv6-first all-or-nothing rejection:** In direct-egress SSRF filters, best practice is to validate *all* returned `A` and `AAAA` records (`dns.lookup(..., { all: true })`) and reject the request if *any* record is non-public. On dual-stack hosts with partially poisoned or misconfigured IPv6 resolvers, a domain may return a valid public IPv4 `A` record alongside a single poisoned or internal `AAAA` record (for instance, a ULA `fd00::/8` or `2001::/23` address). An all-or-nothing local check drops the entire request even if the upstream proxy would connect cleanly over IPv4 or clean IPv6.
4. **Split-horizon and air-gapped networks:** Inside enterprise DMZs or air-gapped build environments, the sandbox host often has *no* external DNS recursion at all—only the upstream egress proxy can resolve external domains (or conversely, only the upstream proxy can resolve upstream-internal service names). Requiring local DNS resolution causes `ENOTFOUND` / `EAI_AGAIN` failures for every reachable destination.

### 1.3 Failure Mode B: Blind Upstream Delegation

The knee-jerk fix to Failure Mode A is tempting: *"If `HTTPS_PROXY` is configured, skip the SSRF guard and forward everything upstream."* That fix is a **critical security regression** (**Inference**):

- **Literal IP bypasses:** If the sandboxed agent sends `CONNECT 169.254.169.254:80` or `CONNECT [::ffff:127.0.0.1]:8080`, the local gateway doesn't even need DNS to know the target is non-public. Forwarding literal private/metadata IPs to an upstream proxy that lacks SSRF filtering gives the sandboxed agent direct reachability into the upstream proxy's own loopback interface, cloud IMDS, Kubernetes metadata, or corporate LAN.
- **Upstream-internal DNS names and tailnets:** Even if literal IPs are blocked locally, an agent that can reach arbitrary hostnames through an unfiltered upstream proxy can query upstream-internal names (`metadata.google.internal`, `kubernetes.default.svc`, `*.corp.internal`, or MagicDNS tailnet names) that resolve *only* on the upstream proxy's network.
- **DNS rebinding at the upstream hop:** If the local gateway checks DNS locally (or relies only on a permissive domain allowlist like `*`) and then forwards `CONNECT evil.example:443` by hostname to an upstream proxy without SSRF IP checks, `evil.example` can serve a public IP to any local check and a `10.0.0.1` / `169.254.169.254` record to the upstream proxy's resolver—a classic **cross-hop TOCTOU (Time-of-Check to Time-of-Use) DNS rebinding** attack (**Inference**).

The core insight is simple: **SSRF IP validation is only authoritative at the exact hop that resolves the hostname and opens the final TCP socket.** Any earlier hop can only enforce *literal-IP* bans and *hostname* allowlists—never authoritative DNS-to-IP binding—unless it pins the IP itself (**Inference**).

---

## 2. Protocol Semantics: Where DNS Resolution Actually Happens

To design a sound proxy-chained gateway, we must ground every hop in what HTTP `CONNECT`, SOCKS5, and TLS actually transmit on the wire.

### 2.1 HTTP `CONNECT` (RFC 9110 §9.3.6)

RFC 9110 §9.3.6 specifies that the `CONNECT` method establishes a tunnel to the server identified by the request target, which MUST use **`authority-form`** (`uri-host ":" port`) (**Verified**, [RFC 9110 §9.3.6](https://www.rfc-editor.org/rfc/rfc9110.html#section-9.3.6)):

```http
CONNECT api.example.com:443 HTTP/1.1
Host: api.example.com:443
```

Crucially, `authority-form` carries the **domain name**, not a resolved IP address. In a proxy chain `Client -> Local Sandbox Gateway -> Upstream Proxy -> Origin`:

- If the local gateway forwards `CONNECT api.example.com:443` verbatim to the upstream proxy, **the upstream proxy performs the authoritative DNS lookup** when opening the TCP socket to the origin.
- If the local gateway resolves `api.example.com` locally to `93.184.216.34` and rewrites the upstream request to `CONNECT 93.184.216.34:443`, the local gateway has seized DNS resolution—breaking upstream split-horizon DNS, upstream GeoDNS/CDN locality, and upstream domain-based ACLs (which now see an IP literal instead of `api.example.com`), while still suffering from Failure Mode A if local DNS is poisoned (**Inference**).

The same rule applies to plaintext HTTP requests forwarded through a proxy using **`absolute-form`** (`GET http://api.example.com/v1/data HTTP/1.1`): the upstream proxy parses the target authority from the request-URI and resolves it when connecting to the origin (**Verified**, [RFC 9110 §7.1](https://www.rfc-editor.org/rfc/rfc9110.html#section-7.1)).

### 2.2 SOCKS5 (RFC 1928): `ATYP=0x03` vs. `ATYP=0x01`/`0x04`

SOCKS5 (RFC 1928 §4) operates below HTTP as a binary session-layer relay. After greeting and authentication, the client transmits a `CONNECT` request whose `ATYP` (Address Type) byte explicitly dictates **which side resolves DNS** (**Verified**, [RFC 1928 §4–§5](https://www.rfc-editor.org/info/rfc1928/)):

```text
+----+-----+-------+------+----------+----------+
|VER | CMD |  RSV  | ATYP | DST.ADDR | DST.PORT |
+----+-----+-------+------+----------+----------+
| 1  |  1  | X'00' |  1   | Variable |    2     |
+----+-----+-------+------+----------+----------+

ATYP = 0x01 : IPv4 address (4 octets)          --> Client already resolved DNS locally!
ATYP = 0x03 : DOMAINNAME (1-byte len + bytes)  --> Proxy performs remote DNS resolution!
ATYP = 0x04 : IPv6 address (16 octets)         --> Client already resolved DNS locally!
```

This single byte explains one of the most notorious operational footguns in proxy-chained tooling: **`curl --socks5` (`socks5://`) versus `curl --socks5-hostname` (`socks5h://`)** (**Verified**, [curl Manpage — `--socks5` & `--socks5-hostname`](https://curl.se/docs/manpage.html)):

- **`socks5://proxy:1080` (`--socks5`)** resolves the target hostname **locally** on the client host and sends `ATYP=0x01` or `ATYP=0x04` (a raw IP) to the proxy. Inside a network-isolated agent sandbox (with no local DNS), `socks5://` fails immediately with a resolution error; on a host with poisoned local DNS, it leaks the query locally and feeds the poisoned IP to the upstream proxy!
- **`socks5h://proxy:1080` (`--socks5-hostname`)** skips local DNS entirely and transmits the raw hostname via `ATYP=0x03`, delegating resolution to the SOCKS5 server.

In a proxy-chained AI agent sandbox, both legs—from the sandboxed process to the local SOCKS5 gateway, and from the local gateway to an upstream SOCKS5 proxy—must enforce **`ATYP=0x03` (`socks5h://`)** for hostname targets, while inspecting `ATYP=0x01`/`0x04` requests against the local literal-IP SSRF policy (**Inference**).

### 2.3 TLS SNI, HTTP `Host`, and IP-Pinned Sockets in Direct-Egress Mode

When a gateway operates in **direct-egress mode** (no upstream proxy), it *must* resolve the hostname locally and validate the resulting IP addresses. However, simply calling `dns.lookup(host)` to validate and then calling `net.connect(host, port)` creates a **TOCTOU DNS rebinding race**: an attacker's authoritative nameserver with `TTL=0` returns a public IP (`198.51.100.10` or a valid cloud IP) on lookup #1 (validation) and `169.254.169.254` on lookup #2 (connection).

The correct direct-egress pattern is **single-resolution IP pinning**:
1. Resolve the hostname once inside a custom dialer / `lookup` hook.
2. Validate the resolved IP(s) against all SSRF deny ranges.
3. Open the TCP socket directly to the validated IP literal (`net.connect({ host: validatedIP, port })`).
4. Preserve the original domain name for **TLS Server Name Indication (SNI)** (`servername: originalHost`) and X.509 certificate hostname verification, as well as the HTTP `Host` header—ensuring virtual hosts and TLS validation succeed without a second DNS query (**Inference**; verified in practice in [sandbox-runtime `resolved-address-guard.ts`](https://github.com/anthropic-experimental/sandbox-runtime/blob/main/src/sandbox/resolved-address-guard.ts) and [stripe/smokescreen `smokescreen.go`](https://github.com/stripe/smokescreen/blob/master/pkg/smokescreen/smokescreen.go)).

---

## 3. How Production Egress Proxies and Agent Sandboxes Handle This

Comparing four widely deployed production proxies reveals how sharply architectures diverge once an upstream proxy enters the path.

| System | Primary Role | Direct-Mode DNS & SSRF Mechanism | Upstream Chaining Behavior | Key Pitfall / Boundary |
| :--- | :--- | :--- | :--- | :--- |
| **Stripe Smokescreen** ([GitHub](https://github.com/stripe/smokescreen)) | Go HTTP `CONNECT` SSRF egress proxy | `safeResolve` resolves locally via `Resolver.LookupIP`, filters via `--deny-range`/`--allow-range` (`--most-specific-ip-rules`), and pins `ResolvedAddr` (**Verified**) | Supports `--upstream-http-proxy-addr`, `--upstream-https-proxy-addr`, and `UpstreamProxySelector` (**Verified**) | `checkIfRequestShouldBeProxied` calls `safeResolve` *before* `selectUpstreamProxy`—local DNS still runs before chaining (**Verified**) |
| **Squid** ([Docs](https://www.squid-cache.org/Doc/config/never_direct/)) | General-purpose caching/forward HTTP proxy | ACLs (`dst`, `dstdomain`, `localip`) evaluated on request path (**Verified**) | `cache_peer` + `never_direct allow all` routes traffic to parent proxy (**Verified**) | Any `dst` (`[slow]`) ACL triggers local DNS resolution even under `never_direct allow all`; `dstdomain` without `-n` triggers reverse DNS on IP literals (**Verified**) |
| **Envoy Proxy** ([Docs](https://www.envoyproxy.io/docs/envoy/latest/configuration/http/http_filters/dynamic_forward_proxy_filter)) | L4/L7 service & egress proxy | `dynamic_forward_proxy` filter + cluster with shared `dns_cache_config` (`CLUSTER_PROVIDED`) (**Verified**) | `tcp_proxy` `tunneling_config` wraps TCP/SNI (`%REQUESTED_SERVER_NAME%`) into upstream `CONNECT` (**Verified**) | Cleanly decouples direct DFP DNS from upstream `CONNECT` tunneling, but requires explicit RBAC/filter config for SSRF IP blocking (**Inference**) |
| **Anthropic `sandbox-runtime` (`srt`)** ([GitHub](https://github.com/anthropic-experimental/sandbox-runtime)) | Containerless AI agent OS sandbox + local HTTP/SOCKS5 proxy | `resolved-address-guard.ts` wraps `dns.lookup` for single-resolution IP pinning; blocks loopback, link-local, host IPs, cloud IMDS, and `embeddedIPv4` (**Verified**) | `parent-proxy.ts` chains via `HTTP_PROXY`/`HTTPS_PROXY` + `NO_PROXY` using `CONNECT` tunnels (**Verified**) | Explicitly skips local DNS on parent-proxy hops—upstream proxy is solely responsible for resolved-IP SSRF enforcement (**Verified**) |

### 3.1 Stripe Smokescreen: Local `safeResolve` Ahead of Upstream Selection

Stripe's open-source Go proxy **Smokescreen** (`stripe/smokescreen`) is the canonical reference implementation of an SSRF-mitigating HTTP `CONNECT` proxy for webhook and egress traffic (**Verified**, [stripe/smokescreen README](https://github.com/stripe/smokescreen/blob/master/README.md)).

Inspecting `pkg/smokescreen/smokescreen.go` reveals three subtle, instructive design choices (**Verified**, [smokescreen.go](https://github.com/stripe/smokescreen/blob/master/pkg/smokescreen/smokescreen.go)):

1. **Single-resolution IP pinning with first-allowed selection:** `resolveTCPAddr` invokes `config.Resolver.LookupIP`, then `selectTargetAddr` iterates through the returned IPs, classifying each against deny/allow CIDR rules (`--deny-range`, `--allow-range`, and opt-in `--most-specific-ip-rules` where longest CIDR prefix wins and deny breaks ties). Rather than failing all-or-nothing on the first disallowed record, `selectTargetAddr` returns the first *allowed* non-deferred IP and only returns a `denyError` if *no* valid IP survives; `dialContext` then dials that pinned `ResolvedAddr` directly.
2. **Upstream proxy chaining still runs local DNS first:** In `checkIfRequestShouldBeProxied`, Smokescreen evaluates hostname ACLs, calls `safeResolve(config, sctx, "tcp", hostPort)` to resolve and validate the target locally, and only *after* `safeResolve` succeeds does it store `decision.ResolvedAddr` and call `selectUpstreamProxy(config, sctx, decision)`.
3. **Implication for poisoned or split-horizon hosts:** That ordering is deliberate in Stripe's enterprise architecture—where Smokescreen runs on trusted internal DNS (`--resolver-address`) and wants local IP classification telemetry even when forwarding to a parent proxy. On an edge or developer machine with poisoned local DNS or FakeIP TUN addresses, however, resolving *before* upstream selection reproduces Failure Mode A whenever all locally returned IPs fall into denied ranges (**Inference**).

### 3.2 Squid: The `never_direct` vs. `dst` ACL Trap

Squid operators have encountered a classic version of the proxy-chaining paradox for decades. To force a child Squid instance to forward all traffic to an upstream `cache_peer` without ever opening direct origin connections, operators configure `never_direct allow all` (**Verified**, [Squid `never_direct` Docs](https://www.squid-cache.org/Doc/config/never_direct/)).

Yet Squid's official `acl` reference classifies ACL types into `[fast]` (in-memory checks) and `[slow]` (asynchronous external lookups) (**Verified**, [Squid `acl` Docs](https://www.squid-cache.org/Doc/config/acl/)):

- **`acl local_net dst 10.0.0.0/8`** is marked **`[slow]`** because Squid *must* perform a local DNS lookup on the request URL's hostname to obtain its IP address before evaluating the CIDR match—even when `never_direct allow all` is configured! On a firewalled or DNS-poisoned child host, adding a single `dst` SSRF rule causes local DNS lookups (and stalls or failures) on every proxied request (**Inference**).
- **`acl allowed dstdomain -n .example.com`** is marked **`[fast]`**, matching the hostname string from the URL without forward DNS. Notably, Squid's documentation warns that without the **`-n`** flag, even `dstdomain` and `dstdom_regex` attempt a **reverse DNS lookup** if the client sends an IP-based URL and no string match is found (**Verified**, [Squid `acl` Docs](https://www.squid-cache.org/Doc/config/acl/)).

The operational lesson from Squid translates directly to AI agent sandboxes: **any IP-based policy evaluated on hostnames implicitly pulls DNS resolution onto the local host** (**Inference**).

### 3.3 Envoy Proxy: Decoupling Direct DFP Resolution from Upstream Tunneling

Envoy cleanly separates the two modes into distinct filter/cluster primitives (**Verified**, [Envoy Dynamic Forward Proxy Filter](https://www.envoyproxy.io/docs/envoy/latest/configuration/http/http_filters/dynamic_forward_proxy_filter), [Envoy Upgrades & Tunneling](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/http/upgrades)):

- **Direct egress (`dynamic_forward_proxy`):** The HTTP filter (`envoy.filters.http.dynamic_forward_proxy`) and cluster (`envoy.clusters.dynamic_forward_proxy`, `lb_policy: CLUSTER_PROVIDED`) share a named `dns_cache_config` that asynchronously resolves arbitrary hostnames via Envoy's c-ares or Apple DNS resolver and routes to the resolved IP.
- **Upstream proxy tunneling (`tcp_proxy` with `tunneling_config`):** When chaining to an upstream HTTP `CONNECT` proxy, Envoy's `envoy.filters.network.tcp_proxy` filter can extract the destination hostname (for example, via TLS Inspector's `%REQUESTED_SERVER_NAME%`) and emit an upstream HTTP `CONNECT` request to a static upstream proxy cluster—performing **zero local DNS resolution** for the target domain.

Because Envoy's primitives are decoupled, operators must consciously place IP-level SSRF enforcement (e.g., an RBAC/Lua/Wasm or egress-side `dynamic_forward_proxy` filter) on the **egress-terminating Envoy instance** rather than assuming the inner tunneling hop filtered resolved IPs (**Inference**).

### 3.4 Anthropic `sandbox-runtime` (`srt`): Explicit Delegation at the Parent-Proxy Boundary

Anthropic's open-source **Sandbox Runtime** (`anthropic-experimental/sandbox-runtime`, CLI `srt`) is purpose-built for sandboxing AI agents and MCP servers using `bubblewrap` (Linux) or `sandbox-exec` (macOS) paired with host-side HTTP and SOCKS5 proxies (**Verified**, [Anthropic Sandbox Runtime README](https://github.com/anthropic-experimental/sandbox-runtime/blob/main/README.md)).

Its source code provides a textbook illustration of modern agent-sandbox SSRF engineering (**Verified**, [resolved-address-guard.ts](https://github.com/anthropic-experimental/sandbox-runtime/blob/main/src/sandbox/resolved-address-guard.ts), [address.ts](https://github.com/anthropic-experimental/sandbox-runtime/blob/main/src/sandbox/address.ts), [parent-proxy.ts](https://github.com/anthropic-experimental/sandbox-runtime/blob/main/src/sandbox/parent-proxy.ts)):

1. **Direct-egress single-resolution guard:** `resolved-address-guard.ts` wraps Node's `dns.lookup` so direct dials resolve once, filter out denied addresses, and dial the surviving validated IP with no second lookup in between. Its built-in denied classes cover loopback (`127.0.0.0/8`, `::1`), unspecified (`0.0.0.0/8`, `::`), link-local (`169.254.0.0/16`, `fe80::/10`), multicast, broadcast, all unicast addresses assigned to the host's own network interfaces (`os.networkInterfaces()`), and **non-link-local cloud metadata addresses** (`100.100.100.200` Alibaba Cloud, `168.63.129.16` Azure WireServer, `192.0.0.192` OCI Classic, `fd00:ec2::/32` AWS IPv6 IMDS/EKS, `fd20:ce::254` GCP IPv6, `fd00:c1::a9fe:a9fe` OCI IPv6, `fd00:42::42` Scaleway IPv6, `fd00:a9fe:a9fe::1` Akamai/Linode IPv6, `fd00:100::100:200` Alibaba IPv6).
2. **Embedded IPv4 extraction and zone-ID stripping:** `address.ts` strips IPv6 zone IDs (`fe80::1%en0` → `fe80::1`) before `net.BlockList` checks and extracts embedded IPv4 addresses from IPv4-mapped (`::ffff:0:0/96`), IPv4-compatible (`::/96`), IPv4-translated (`::ffff:0:0:0/96`), NAT64 Well-Known Prefix (`64:ff9b::/96`), and 6to4 (`2002::/16`) forms.
3. **Explicit parent-proxy boundary:** When `parent-proxy.ts` chains traffic through an upstream `HTTP_PROXY`/`HTTPS_PROXY` (respecting `NO_PROXY`), `resolved-address-guard.ts` explicitly documents the architectural boundary: *"Connections routed through a parent proxy or a MITM socket are not resolved locally at all; that hop resolves the name and is responsible for its own address policy."*

That comment crystallizes the exact engineering truth of proxy-chained sandboxes: skipping local DNS avoids Failure Mode A, **but only remains secure against Failure Mode B if the upstream proxy itself enforces an SSRF address policy** (or the local gateway restricts outbound destinations to a tightly audited hostname allowlist and blocks disallowed literal IPs) (**Inference**).

---

## 4. RFC 6890, IANA Special-Purpose Registries, and Dual-Stack Pitfalls

### 4.1 Special-Purpose IPv4 and IPv6 Ranges Every SSRF Filter Must Account For

A common mistake in hand-rolled SSRF filters is checking only RFC 1918 (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), `127.0.0.0/8`, and `169.254.169.254`. Modern cloud, container, and dual-stack environments expose many additional non-global or translation prefixes cataloged in **RFC 6890** / **RFC 8190** and the live **IANA Special-Purpose Address Registries** (**Verified**, [RFC 6890](https://www.rfc-editor.org/info/rfc6890/), [IANA IPv4 Registry](https://www.iana.org/assignments/iana-ipv4-special-registry/iana-ipv4-special-registry.xhtml), [IANA IPv6 Registry](https://www.iana.org/assignments/iana-ipv6-special-registry/iana-ipv6-special-registry.xhtml)):

| Family | CIDR Prefix | IANA Name & Defining RFC | IANA Globally Reachable | SSRF & Proxy-Chaining Significance |
| :--- | :--- | :--- | :--- | :--- |
| IPv4 | `0.0.0.0/8` | "This network" (RFC 791 / RFC 1122) | `False` | Routes to localhost (`0.0.0.0` → loopback) on Linux/macOS stacks |
| IPv4 | `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16` | Private-Use (RFC 1918) | `False` | Corporate LANs, VPCs, Docker/Kubernetes pod & service CIDRs |
| IPv4 | `100.64.0.0/10` | Shared Address Space (RFC 6598) | `False` | Carrier-Grade NAT, Kubernetes overlay networks, and Tailscale tailnets |
| IPv4 | `127.0.0.0/8` | Loopback (RFC 1122) | `False` | Host-local services (databases, admin APIs, local LLM/proxy ports) |
| IPv4 | `169.254.0.0/16` | Link Local (RFC 3927) | `False` | AWS/GCP/Azure/DigitalOcean IMDS (`169.254.169.254`), ECS task metadata (`169.254.170.2`) |
| IPv4 | `192.0.0.0/24` | IETF Protocol Assignments (RFC 6890) | `False` (except specific `/32`s) | Includes OCI Classic metadata (`192.0.0.192`) and NAT64 discovery |
| IPv4 | `198.18.0.0/15` | Benchmarking (RFC 2544) | `False` | Frequently used by local TUN/FakeIP proxy resolvers—major Failure Mode A trigger |
| IPv4 | `192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24` | Documentation TEST-NET-1/2/3 (RFC 5737) | `False` | Non-routable; occasionally injected by sinkhole or poisoned DNS |
| IPv4 | `224.0.0.0/4`, `240.0.0.0/4`, `255.255.255.255/32` | Multicast / Reserved / Limited Broadcast | `False` | Non-unicast / reserved space |
| IPv6 | `::1/128`, `::/128` | Loopback & Unspecified (RFC 4291) | `False` | IPv6 host loopback equivalents |
| IPv6 | `::ffff:0:0/96` | IPv4-mapped Address (RFC 4291) | `False` | Classic SSRF bypass (`::ffff:169.254.169.254`, `::ffff:127.0.0.1`) on dual-stack sockets |
| IPv6 | `64:ff9b::/96` | IPv4-IPv6 Translation / NAT64 WKP (RFC 6052) | `True` (in IANA!) | **High-risk bypass:** IANA marks it globally reachable, yet `64:ff9b::169.254.169.254` or `64:ff9b::10.0.0.1` translates to private IPv4 behind NAT64 gateways (**Inference**) |
| IPv6 | `64:ff9b:1::/48` | Local-Use IPv4/IPv6 Translation (RFC 8215) | `False` | Private NAT64 translation prefix |
| IPv6 | `100::/64` | Discard-Only Address Block (RFC 6666) | `False` | Blackhole/discard prefix |
| IPv6 | `2001::/23` | IETF Protocol Assignments (RFC 2928) | `False` (unless sub-entry overrides) | Parent of Teredo (`2001::/32`), Benchmarking (`2001:2::/48`), Documentation (`2001:db8::/32`); common target of poisoned `AAAA` records |
| IPv6 | `2002::/16` | 6to4 (RFC 3056) | `N/A` | Embeds an IPv4 address in bits 16–47 (`2002:a9fe:a9fe::` → `169.254.169.254`) |
| IPv6 | `fc00::/7` | Unique-Local / ULA (RFC 4193) | `False` | Private IPv6 networks and cloud IPv6 IMDS (`fd00:ec2::/32`, `fd20:ce::254`) |
| IPv6 | `fe80::/10`, `ff00::/8` | Link-Local Unicast & Multicast (RFC 4291) | `False` | Local-link neighbors (watch for zone IDs like `fe80::1%eth0`) |

In addition to RFC 6890 blocks, direct-egress gateways on cloud VMs should explicitly block **non-link-local provider platform IPs** (`168.63.129.16` Azure WireServer, `100.100.100.200` Alibaba Cloud) and dynamically enumerate the host's own interface addresses (`os.networkInterfaces()`), because a service bound to `0.0.0.0` answers on the host's public or VPC interface IP just as readily as on `127.0.0.1` (**Verified**, [sandbox-runtime `resolved-address-guard.ts`](https://github.com/anthropic-experimental/sandbox-runtime/blob/main/src/sandbox/resolved-address-guard.ts)).

### 4.2 All-or-Nothing Multi-Record Validation vs. Poisoned Dual-Stack DNS

When `dns.lookup(host, { all: true })` returns multiple records—for example, two `A` records and two `AAAA` records—an egress proxy faces two competing strategies (**Inference**):

- **All-or-nothing rejection (strict):** Reject the request if *any* returned `A` or `AAAA` record matches a denied range.
  - *Why it is valuable in direct egress without IP pinning:* If the gateway validates DNS and then lets an HTTP library reconnect by hostname (which uses Happy Eyeballs / RFC 8305 to race `AAAA` and `A`), an attacker can publish one benign public `A` record and one malicious `AAAA` record (`::ffff:169.254.169.254`). Checking only the first record lets the HTTP client race into the malicious IP.
  - *Why it fails catastrophically behind poisoned local DNS:* If a local ISP or firewall injects a single forged `AAAA` record in `2001::/23` (e.g., `2001:db8::...` or a Teredo address) alongside a real public `A` record, an all-or-nothing validator rejects the entire request with `NON_PUBLIC_ADDRESS`.
- **Filter-and-pin (used by Smokescreen and `sandbox-runtime` in direct mode):** Strip every denied address from the resolved list, refuse only if *zero* allowed addresses remain (or if you enforce strict multi-record rejection against untrusted domains), and **dial the surviving validated IP directly** so the denied record can never be raced by Happy Eyeballs (**Verified**, [smokescreen.go](https://github.com/stripe/smokescreen/blob/master/pkg/smokescreen/smokescreen.go), [resolved-address-guard.ts](https://github.com/anthropic-experimental/sandbox-runtime/blob/main/src/sandbox/resolved-address-guard.ts)).
- **Proxy-chained mode:** Neither local all-or-nothing nor local filter-and-pin is meaningful when an upstream proxy will perform the actual `connect()`—because the local resolver's answer is not the IP that will be dialed! Trying to validate local DNS results before sending `CONNECT host:port` upstream combines the worst of both worlds: false positives from poisoned local DNS *and* zero protection against DNS rebinding at the upstream hop (**Inference**).

---

## 5. Architectural Blueprint for Proxy-Chained AI Agent Sandbox Gateways

### 5.1 Two-Mode Decision Matrix

A production AI agent egress gateway must treat **Direct-Egress Mode** and **Proxy-Chained Mode** as two distinct security state machines—selected deterministically per request after evaluating `NO_PROXY` rules (**Inference**):

| Control Dimension | Mode 1: Direct Egress (No Upstream Proxy or `NO_PROXY` Match) | Mode 2: Proxy-Chained (Upstream HTTP `CONNECT` or `socks5h://`) |
| :--- | :--- | :--- |
| **Literal IP Target** (`169.254.169.254`, `[::ffff:127.0.0.1]`, `64:ff9b::10.0.0.1`) | Normalize (strip zone ID, unpack embedded IPv4); **block** against RFC 6890 + cloud metadata + host IPs | **Same: unconditionally normalize and block locally** before contacting the upstream proxy |
| **Hostname Policy** | Enforce domain denylist → allowlist (case-insensitive, trailing-dot stripped, IDNA Punycode normalized) | **Same: enforce strict hostname denylist → allowlist locally**; reject `localhost` / `.localhost` (RFC 6761) and internal suffixes (`*.internal`, `*.local`) |
| **Local Host DNS Lookup** | **Required (exactly once)** via gateway's custom resolver/lookup hook | **Skipped** for hostname targets (prevents Failure Mode A on poisoned/split-horizon/FakeIP DNS) |
| **Outbound Wire Target** | **IP-pinned TCP socket** to validated IP; original hostname preserved in TLS SNI & HTTP `Host` | **Raw canonical hostname** via `CONNECT host:port` (RFC 9110 §9.3.6) or SOCKS5 `ATYP=0x03` (RFC 1928) |
| **Authoritative Resolved-IP SSRF Enforcement** | Local sandbox gateway (immediately before `connect()`) | **Egress-terminating proxy** (preferred: Smokescreen/Envoy/hardened parent proxy). If upstream is *untrusted* (no SSRF filter), lock local allowlist to verified external domains or verify via trusted DoH/DoT |
| **On Upstream Failure** | N/A | **Fail closed (`502 Bad Gateway` / `UPSTREAM_PROXY_UNREACHABLE`)**; NEVER silently fall back to direct egress |

### 5.2 Reference Gateway Request Handler

The following TypeScript-style pseudocode illustrates how a local sandbox egress gateway implements both modes cleanly without TOCTOU races or proxy-chaining regressions (**Inference**):

```ts
type EgressErrorCode =
  | 'DOMAIN_NOT_ALLOWED'
  | 'LITERAL_IP_DENIED'
  | 'LOCAL_DNS_FAILED'
  | 'LOCAL_DNS_NON_PUBLIC'
  | 'UPSTREAM_PROXY_UNREACHABLE'
  | 'UPSTREAM_PROXY_REJECTED';

async function handleConnectRequest(rawHost: string, port: number, ctx: ReqContext): Promise<Socket> {
  // 1. Canonicalize host: lowercase, strip brackets/trailing dot, IDNA-normalize
  const host = canonicalizeHost(rawHost);

  // 2. Always enforce domain/IP policy BEFORE any DNS or upstream dial
  if (isIpLiteral(host)) {
    const denyReason = checkIpAgainstRfc6890AndMetadata(host); // strips %zone, unpacks ::ffff:, 64:ff9b::/96, 2002::/16
    if (denyReason && !policy.isExplicitlyAllowedLiteral(host, port)) {
      throw new GatewayError('LITERAL_IP_DENIED', 403, { host, port, denyReason });
    }
  } else {
    if (isReservedLocalName(host)) { // localhost, *.localhost (RFC 6761), metadata.google.internal
      throw new GatewayError('DOMAIN_NOT_ALLOWED', 403, { host, reason: 'reserved_local_name' });
    }
    if (!policy.isHostnameAllowed(host, port)) {
      throw new GatewayError('DOMAIN_NOT_ALLOWED', 403, { host, port });
    }
  }

  // 3. Determine egress mode (evaluate NO_PROXY strictly by hostname suffix or literal CIDR — no DNS!)
  const upstream = selectUpstreamProxy(host, port, config.upstreamProxy, config.noProxy);

  if (upstream) {
    // === MODE 2: PROXY-CHAINED ===
    // Do NOT run local getaddrinfo() on hostnames!
    // Pass canonical hostname via HTTP CONNECT authority-form or SOCKS5 ATYP=0x03.
    try {
      return await dialViaUpstreamProxy(upstream, host, port, {
        protocol: upstream.scheme === 'socks5h' ? 'socks5_atyp_domain' : 'http_connect',
        stripHopByHopHeaders: true,
      });
    } catch (err) {
      // CRITICAL: Never fall back to direct egress when an upstream proxy is configured.
      if (err instanceof UpstreamStatusError) {
        throw new GatewayError('UPSTREAM_PROXY_REJECTED', err.statusCode, {
          host, port, upstreamStatus: err.statusCode, upstreamBodySnippet: err.snippet,
        });
      }
      throw new GatewayError('UPSTREAM_PROXY_UNREACHABLE', 502, { host, port, cause: err.code });
    }
  }

  // === MODE 1: DIRECT EGRESS ===
  if (isIpLiteral(host)) {
    return netConnect({ host, port }); // Already validated in step 2
  }

  // Resolve ONCE; validate all returned A/AAAA records; connect directly to a pinned IP
  const records = await resolveAllAddresses(host); // dns.lookup(host, { all: true })
  if (records.length === 0) {
    throw new GatewayError('LOCAL_DNS_FAILED', 502, { host });
  }

  const denied = [];
  const allowed = [];
  for (const rec of records) {
    const reason = checkIpAgainstRfc6890AndMetadata(rec.address);
    if (reason) denied.push({ ip: rec.address, family: rec.family, reason });
    else allowed.push(rec);
  }

  // Strict all-or-nothing in direct mode prevents dual-record bypasses;
  // log exact IPs and families to operator telemetry, redact raw IPs from sandbox client.
  if (denied.length > 0 || allowed.length === 0) {
    throw new GatewayError('LOCAL_DNS_NON_PUBLIC', 403, {
      host,
      deniedRecords: denied, // operator log only; client receives generic class reason
    });
  }

  // IP-pinned dial: no second DNS lookup; caller preserves original `host` for TLS SNI / Host header
  return netConnect({ host: allowed[0].address, port });
}
```

### 5.3 Handling Untrusted Upstream Proxies: Closing the Trust Gap

What if an organization runs AI agent sandboxes behind a **general-purpose upstream proxy** (such as a standard corporate Squid/BlueCoat proxy or a regional VPN SOCKS5 node) that *does not* enforce RFC 6890 SSRF IP filtering? There are three concrete engineering mitigations, ordered from strongest to lightest (**Inference**):

1. **Place an SSRF-enforcing egress proxy at the exit hop (gold standard):** Chain the local sandbox gateway to an egress-terminating **Smokescreen** or hardened **Envoy** instance deployed in the egress VPC/region. The local gateway enforces per-agent domain allowlists and literal-IP bans without local DNS; the exit-hop proxy performs authoritative DNS resolution, RFC 6890 IP filtering, and IP-pinned dialing.
2. **Tighten the local gateway's domain allowlist when chaining to an unfiltered proxy:** If the local gateway permits `*` (open egress), any prompt-injected agent can register a wildcard DNS record pointing to `169.254.169.254` or `10.0.0.1` and hit it through the unfiltered upstream proxy. Restricting `allowedDomains` to trusted public APIs and package registries (`api.github.com`, `registry.npmjs.org`, `pypi.org`) eliminates arbitrary attacker-controlled DNS names—leaving only compromised supply-chain domains as a residual vector.
3. **Out-of-band trusted DNS verification (DoH/DoT) as a defense-in-depth gate:** When open web browsing is required through an unfiltered upstream proxy on a DNS-poisoned host, the local gateway can optionally resolve the hostname over an **encrypted, unpoisoned DoH/DoT resolver** (tunneled through the upstream proxy itself) to pre-screen for obviously private/metadata records. Operators must recognize this is *heuristic defense-in-depth*, not a cryptographic guarantee, because a `TTL=0` rebinding attacker can still answer the DoH resolver with a public IP and the upstream proxy's resolver with a private IP.

### 5.4 Structured Operational Diagnostics and Safe Fallback Policies

One reason DNS/SSRF bugs waste days of engineering time is that naive proxies collapse every refusal into an opaque `403 Forbidden` or `502 Bad Gateway`. A production sandbox gateway should separate **sandbox-client responses** (which must *not* leak internal host IPs or network topology to an untrusted agent) from **operator audit logs** (which need full forensic detail) (**Inference**; client-redaction pattern **Verified**, [sandbox-runtime `ResolvedAddressDeniedError`](https://github.com/anthropic-experimental/sandbox-runtime/blob/main/src/sandbox/resolved-address-guard.ts)):

- **`LITERAL_IP_DENIED` (HTTP 403):** Triggered in both modes when the client targets a disallowed IP literal (including IPv4-mapped IPv6, NAT64 `64:ff9b::/96`, or 6to4). Operator log records the normalized IP and matched RFC 6890 class.
- **`LOCAL_DNS_NON_PUBLIC` (HTTP 403, direct mode only):** Operator log records the requested hostname, every resolved `A`/`AAAA` record, its address family, and the matched RFC 6890 block (e.g., `2001::/23 IETF Protocol Assignments` or `198.18.0.0/15 Benchmarking`). Seeing `LOCAL_DNS_NON_PUBLIC` on a host that *should* be proxy-chained immediately flags a misconfigured `NO_PROXY` rule or a bug running local DNS ahead of upstream selection.
- **`UPSTREAM_PROXY_REJECTED` (upstream status, e.g., 403/407):** Distinguishes an upstream corporate ACL or exit-hop SSRF refusal from a local gateway refusal.
- **`UPSTREAM_PROXY_UNREACHABLE` (HTTP 502):** Upstream proxy TCP/TLS handshake timed out or refused connection.

Finally, enforce one **non-negotiable fallback invariant**: **if an upstream proxy is configured for a destination (not matched by `NO_PROXY`) and is unreachable, the gateway MUST fail closed—never silently downgrade to direct egress** (**Inference**). Silent fallback bypasses corporate audit logs, leaks host IP identity, and—worse—suddenly re-exposes the host's local network interfaces and poisoned local DNS to the sandboxed agent.

---

## References

- **RFC 9110 — HTTP Semantics** (§7.1 Request Target `absolute-form`, §9.3.6 `CONNECT` method and `authority-form`): [rfc-editor.org/rfc/rfc9110.html](https://www.rfc-editor.org/rfc/rfc9110.html)
- **RFC 1928 — SOCKS Protocol Version 5** (§4 Requests, `ATYP` `0x01` IPv4 / `0x03` DOMAINNAME / `0x04` IPv6): [rfc-editor.org/info/rfc1928/](https://www.rfc-editor.org/info/rfc1928/)
- **RFC 6890 & RFC 8190 — Special-Purpose IP Address Registries**: [rfc-editor.org/info/rfc6890/](https://www.rfc-editor.org/info/rfc6890/)
- **IANA IPv4 Special-Purpose Address Registry** (`0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10`, `127.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12`, `192.0.0.0/24`, `192.168.0.0/16`, `198.18.0.0/15`, `240.0.0.0/4`): [iana.org/assignments/iana-ipv4-special-registry](https://www.iana.org/assignments/iana-ipv4-special-registry/iana-ipv4-special-registry.xhtml)
- **IANA IPv6 Special-Purpose Address Registry** (`::1/128`, `::ffff:0:0/96`, `64:ff9b::/96`, `64:ff9b:1::/48`, `100::/64`, `2001::/23`, `2001::/32`, `2001:db8::/32`, `2002::/16`, `fc00::/7`, `fe80::/10`): [iana.org/assignments/iana-ipv6-special-registry](https://www.iana.org/assignments/iana-ipv6-special-registry/iana-ipv6-special-registry.xhtml)
- **Stripe Smokescreen** (Go HTTP `CONNECT` SSRF proxy: `safeResolve`, `selectTargetAddr`, `--deny-range`, `--most-specific-ip-rules`, `--upstream-https-proxy-addr`, `checkIfRequestShouldBeProxied`): [github.com/stripe/smokescreen](https://github.com/stripe/smokescreen), [pkg/smokescreen/smokescreen.go](https://github.com/stripe/smokescreen/blob/master/pkg/smokescreen/smokescreen.go)
- **Squid Cache Configuration Reference** (`never_direct` directive, `acl` `[slow]` `dst` vs. `[fast]` `dstdomain` and `-n` reverse-lookup flag): [squid-cache.org/Doc/config/never_direct/](https://www.squid-cache.org/Doc/config/never_direct/), [squid-cache.org/Doc/config/acl/](https://www.squid-cache.org/Doc/config/acl/)
- **Envoy Proxy Documentation** (`envoy.filters.http.dynamic_forward_proxy`, shared `dns_cache_config`, `CLUSTER_PROVIDED`, and `tcp_proxy` `tunneling_config` HTTP `CONNECT` upgrades): [envoyproxy.io/docs/envoy/latest/configuration/http/http_filters/dynamic_forward_proxy_filter](https://www.envoyproxy.io/docs/envoy/latest/configuration/http/http_filters/dynamic_forward_proxy_filter), [envoyproxy.io/docs/envoy/latest/intro/arch_overview/http/upgrades](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/http/upgrades)
- **Anthropic Sandbox Runtime (`srt`)** (`bubblewrap` / `sandbox-exec` isolation, `resolved-address-guard.ts` single-resolution IP pinning & cloud metadata deny list, `address.ts` `embeddedIPv4` & zone-ID stripping, `parent-proxy.ts` upstream `CONNECT` chaining): [github.com/anthropic-experimental/sandbox-runtime](https://github.com/anthropic-experimental/sandbox-runtime), [resolved-address-guard.ts](https://github.com/anthropic-experimental/sandbox-runtime/blob/main/src/sandbox/resolved-address-guard.ts), [address.ts](https://github.com/anthropic-experimental/sandbox-runtime/blob/main/src/sandbox/address.ts), [parent-proxy.ts](https://github.com/anthropic-experimental/sandbox-runtime/blob/main/src/sandbox/parent-proxy.ts)
- **curl Documentation** (`--socks5` / `socks5://` local DNS resolution vs. `--socks5-hostname` / `socks5h://` remote proxy DNS resolution): [curl.se/docs/manpage.html](https://curl.se/docs/manpage.html)
