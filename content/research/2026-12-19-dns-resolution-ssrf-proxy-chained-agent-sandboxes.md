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
- **Production egress proxies split sharply on whether DNS runs before or after parent-proxy selection.** Stripe Smokescreen calls `safeResolve` (resolving locally and pinning the selected IP) *before* `selectUpstreamProxy` (**Verified**, [stripe/smokescreen `smokescreen.go`](https://github.com/stripe/smokescreen/blob/master/pkg/smokescreen/smokescreen.go)); Squid's `dst` ACL (Squid 2.6–v7) triggers local DNS lookups whenever that ACL is evaluated on a hostname target even when `never_direct allow all` forces traffic to a `cache_peer`, whereas `dstdomain` matches hostname strings (**Verified**, [Squid `acl` Docs](https://www.squid-cache.org/Doc/config/acl/), [Squid `never_direct` Docs](https://www.squid-cache.org/Doc/config/never_direct/)); Envoy separates local DNS resolution (`dynamic_forward_proxy`) from opaque upstream tunneling (`tcp_proxy` `tunneling_config`) (**Verified**, [Envoy Dynamic Forward Proxy](https://www.envoyproxy.io/docs/envoy/latest/configuration/http/http_filters/dynamic_forward_proxy_filter), [Envoy Upgrades & Tunneling](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/http/upgrades)); and Anthropic's `sandbox-runtime` (`srt`) performs single-resolution IP-pinned SSRF checks only on direct dials, explicitly delegating resolution and address policy to the parent proxy when chained (**Verified**, [sandbox-runtime `resolved-address-guard.ts`](https://github.com/anthropic-experimental/sandbox-runtime/blob/main/src/sandbox/resolved-address-guard.ts)).
- **Resilient agent gateways require an explicit two-mode architecture.** In **direct-egress mode**, resolve once at the gateway, reject any RFC 6890 non-global or embedded-IPv4 target across all returned records, and connect directly to the validated IP (IP pinning) while preserving TLS SNI and the `Host` header. In **proxy-chained mode**, unconditionally block disallowed literal IPs and enforce strict hostname allowlists locally, pass raw hostnames upstream via `CONNECT host:port` or SOCKS5 `ATYP=0x03` (`socks5h://`) without consulting untrusted local DNS, require the **egress-terminating proxy** to validate and pin the resolved destination IP before `connect()` (or enforce equivalent network egress controls blocking protected addresses), and never silently fall back to direct egress when the upstream proxy fails or is misconfigured (**Inference**).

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

### 2.1 HTTP `CONNECT` (RFC 9110 §9.3.6 & RFC 9112 §3.2.2–3.2.3)

RFC 9110 §9.3.6 specifies that the `CONNECT` method establishes a tunnel to the server identified by the request target, which in HTTP/1.1 MUST use **`authority-form`** (`uri-host ":" port`), defined in **RFC 9112 §3.2.3** (**Verified**, [RFC 9110 §9.3.6](https://www.rfc-editor.org/rfc/rfc9110.html#section-9.3.6), [RFC 9112 §3.2.3](https://www.rfc-editor.org/rfc/rfc9112.html#section-3.2.3)):

```http
CONNECT api.example.com:443 HTTP/1.1
Host: api.example.com:443
```

Because `uri-host` can be either a **domain name** or an **IP literal** (for example, `198.51.100.10:443` or `[2001:db8::1]:443`), `authority-form` does not by itself force DNS onto the upstream hop; rather, when the client sends a domain name in a proxy chain `Client -> Local Sandbox Gateway -> Upstream Proxy -> Origin`:

- If the local gateway forwards `CONNECT api.example.com:443` verbatim to the upstream proxy, **the upstream proxy performs the authoritative DNS lookup** when opening the TCP socket to the origin.
- If the local gateway resolves `api.example.com` locally to an IP address and rewrites the upstream request to `CONNECT <resolved-ip>:443`, the local gateway has seized DNS resolution—breaking upstream split-horizon DNS, upstream GeoDNS/CDN locality, and upstream domain-based ACLs (which now see an IP literal instead of `api.example.com`), while still suffering from Failure Mode A if local DNS is poisoned (**Inference**).

The same forwarding principle applies to plaintext HTTP/1.1 requests sent to a proxy using **`absolute-form`** (`GET http://api.example.com/v1/data HTTP/1.1`), whose syntax is defined in **RFC 9112 §3.2.2** (with target URI semantics in RFC 9110 §7.1): when the request-target carries a domain name, the upstream proxy resolves it when connecting to the origin (**Verified**, [RFC 9112 §3.2.2](https://www.rfc-editor.org/rfc/rfc9112.html#section-3.2.2), [RFC 9110 §7.1](https://www.rfc-editor.org/rfc/rfc9110.html#section-7.1)).

### 2.2 SOCKS5 (RFC 1928): `ATYP=0x03` vs. `ATYP=0x01`/`0x04`

SOCKS5 (RFC 1928 §4–§5) operates below HTTP as a binary session-layer relay. After greeting and authentication, the client transmits a `CONNECT` request whose `ATYP` (Address Type) byte specifies whether the wire destination is a raw IP address or a domain name (**Verified**, [RFC 1928 §4–§5](https://www.rfc-editor.org/rfc/rfc1928.html#section-5)):

```text
+----+-----+-------+------+----------+----------+
|VER | CMD |  RSV  | ATYP | DST.ADDR | DST.PORT |
+----+-----+-------+------+----------+----------+
| 1  |  1  | X'00' |  1   | Variable |    2     |
+----+-----+-------+------+----------+----------+

ATYP = 0x01 : IPv4 address (4 octets)          --> Wire carries raw IPv4 (literal or client-resolved)
ATYP = 0x03 : DOMAINNAME (1-byte len + bytes)  --> Proxy performs remote DNS resolution
ATYP = 0x04 : IPv6 address (16 octets)         --> Wire carries raw IPv6 (literal or client-resolved)
```

Notice that `ATYP=0x01` and `ATYP=0x04` only establish that the client transmitted an IP address on the wire; the proxy cannot infer from `ATYP` alone whether the client resolved a hostname locally or targeted an IP literal directly (**Verified**, [RFC 1928 §5](https://www.rfc-editor.org/rfc/rfc1928.html#section-5)).

This single byte explains one of the most notorious operational footguns in proxy-chained tooling: **`curl --socks5` (`socks5://`) versus `curl --socks5-hostname` (`socks5h://`)** (**Verified**, [curl Manpage — `--socks5` & `--socks5-hostname`](https://curl.se/docs/manpage.html)):

- **`socks5://proxy:1080` (`--socks5`)** resolves a target hostname **locally** on the client host and sends `ATYP=0x01` or `ATYP=0x04` (a raw IP) to the proxy. Inside a network-isolated agent sandbox (with no local DNS), `socks5://` fails immediately with a resolution error; on a host with poisoned local DNS, it leaks the query locally and feeds the poisoned IP to the upstream proxy!
- **`socks5h://proxy:1080` (`--socks5-hostname`)** skips local DNS for hostnames and transmits the raw domain name via `ATYP=0x03`, delegating resolution to the SOCKS5 server.

In a proxy-chained AI agent sandbox, both legs—from the sandboxed process to the local SOCKS5 gateway, and from the local gateway to an upstream SOCKS5 proxy—must enforce **`ATYP=0x03` (`socks5h://`)** for hostname targets, while encoding explicitly allowed IP literals as `ATYP=0x01`/`0x04` and inspecting incoming `ATYP=0x01`/`0x04` requests against the local literal-IP SSRF policy (**Inference**).

### 2.3 TLS SNI, HTTP `Host`, and IP-Pinned Sockets in Direct-Egress Mode

When a gateway operates in **direct-egress mode** (no upstream proxy), it *must* resolve the hostname locally and validate the resulting IP addresses. However, simply calling `dns.lookup(host)` to validate and then calling `net.connect(host, port)` creates a **TOCTOU DNS rebinding race**: an attacker's authoritative nameserver with `TTL=0` returns a benign public IP (illustrated here with the RFC 5737 TEST-NET-2 documentation placeholder `198.51.100.10`) on lookup #1 (validation) and `169.254.169.254` on lookup #2 (connection).

The correct direct-egress pattern is **single-resolution IP pinning**:
1. Resolve the hostname once inside a custom dialer / `lookup` hook.
2. Validate the resolved IP(s) against all SSRF deny ranges.
3. Open the TCP socket directly to the validated IP literal (`net.connect({ host: validatedIP, port })`).
4. Preserve the original domain name for **TLS Server Name Indication (SNI)** (`servername: originalHost`) and X.509 certificate hostname verification, as well as the HTTP `Host` header—ensuring virtual hosts and TLS validation succeed without a second DNS query (**Inference**; verified in practice in [sandbox-runtime `resolved-address-guard.ts`](https://github.com/anthropic-experimental/sandbox-runtime/blob/main/src/sandbox/resolved-address-guard.ts) and [stripe/smokescreen `smokescreen.go`](https://github.com/stripe/smokescreen/blob/master/pkg/smokescreen/smokescreen.go)).

---

## 3. How Production Egress Proxies and Agent Sandboxes Handle This

Comparing four widely deployed production proxies reveals how sharply architectures diverge once an upstream proxy enters the path:

- **Stripe Smokescreen** ([GitHub](https://github.com/stripe/smokescreen)) — *Go HTTP `CONNECT` SSRF egress proxy*
  - **Direct-mode DNS & SSRF:** `safeResolve` resolves locally via `Resolver.LookupIP`, filters via `--deny-range`/`--allow-range` (`--most-specific-ip-rules`), supports fallback to `TemporarilyDeferredIPs` if no preferred IP is available, and pins `ResolvedAddr` (**Verified**).
  - **Upstream chaining:** Supports `--upstream-http-proxy-addr`, `--upstream-https-proxy-addr`, and `UpstreamProxySelector` (**Verified**).
  - **Key pitfall / boundary:** `checkIfRequestShouldBeProxied` calls `safeResolve` *before* `selectUpstreamProxy`, so local DNS still runs before chaining (**Verified**).
- **Squid (v2.6–v7)** ([Docs](https://www.squid-cache.org/Doc/config/never_direct/)) — *General-purpose caching/forward HTTP proxy*
  - **Direct-mode DNS & SSRF:** ACLs (`dst`, `dstdomain`, `localip`) evaluated along the configured access-control rules (**Verified**).
  - **Upstream chaining:** `cache_peer` + `never_direct allow all` routes traffic to a parent proxy (**Verified**).
  - **Key pitfall / boundary:** A `dst` (`[slow]`) ACL triggers local DNS resolution whenever that rule is evaluated against a hostname target, even under `never_direct allow all`; `dstdomain` without `-n` attempts reverse DNS on IP literals (**Verified**).
- **Envoy Proxy** ([Docs](https://www.envoyproxy.io/docs/envoy/latest/configuration/http/http_filters/dynamic_forward_proxy_filter)) — *L4/L7 service & egress proxy*
  - **Direct-mode DNS & SSRF:** `dynamic_forward_proxy` filter + cluster with shared `dns_cache_config` (`CLUSTER_PROVIDED`) handles DNS resolution and forwarding, but provides no built-in SSRF IP blocklist by itself (**Verified**).
  - **Upstream chaining:** `tcp_proxy` `tunneling_config` wraps TCP/SNI (`%REQUESTED_SERVER_NAME%`) into an upstream `CONNECT` tunnel (**Verified**).
  - **Key pitfall / boundary:** Cleanly decouples direct DFP DNS from upstream `CONNECT` tunneling; Envoy's security warning explicitly requires independent egress restrictions (network firewalls, default-deny RBAC, or container/kernel networking controls) on the egress-terminating DFP server (**Verified**).
- **Anthropic `sandbox-runtime` (`srt`)** ([GitHub](https://github.com/anthropic-experimental/sandbox-runtime)) — *Containerless AI agent OS sandbox + local HTTP/SOCKS5 proxy*
  - **Direct-mode DNS & SSRF:** `resolved-address-guard.ts` wraps `dns.lookup` for single-resolution IP pinning; blocks loopback, link-local, host IPs, cloud IMDS, and `embeddedIPv4` (**Verified**).
  - **Upstream chaining:** `parent-proxy.ts` chains via `HTTP_PROXY`/`HTTPS_PROXY` + `NO_PROXY` using `CONNECT` tunnels (**Verified**).
  - **Key pitfall / boundary:** Explicitly skips local DNS on parent-proxy hops—the egress-terminating proxy (or equivalent network egress control) must enforce resolved-IP SSRF policy (**Verified**).

### 3.1 Stripe Smokescreen: Local `safeResolve` Ahead of Upstream Selection

Stripe's open-source Go proxy **Smokescreen** (`stripe/smokescreen`) is the canonical reference implementation of an SSRF-mitigating HTTP `CONNECT` proxy for webhook and egress traffic (**Verified**, [stripe/smokescreen README](https://github.com/stripe/smokescreen/blob/master/README.md)).

Inspecting `pkg/smokescreen/smokescreen.go` reveals three subtle, instructive design choices (**Verified**, [smokescreen.go](https://github.com/stripe/smokescreen/blob/master/pkg/smokescreen/smokescreen.go)):

1. **Single-resolution IP pinning with first-allowed selection and deferred fallback:** `resolveTCPAddr` invokes `config.Resolver.LookupIP`, then `selectTargetAddr` iterates through the returned IPs, classifying each against deny/allow CIDR rules (`--deny-range`, `--allow-range`, and opt-in `--most-specific-ip-rules` where longest CIDR prefix wins and deny breaks ties). In the first pass, `selectTargetAddr` returns the first *allowed* IP that is not in `TemporarilyDeferredIPs`; if no preferred IP is found, a second pass falls back to an allowed temporarily deferred address via `selectFallbackAddr`, and only returns a `denyError` if *no* valid IP survives. `dialContext` then dials that pinned `ResolvedAddr` directly.
2. **Upstream proxy chaining still runs local DNS first:** In `checkIfRequestShouldBeProxied`, Smokescreen evaluates hostname ACLs, calls `safeResolve(config, sctx, "tcp", hostPort)` to resolve and validate the target locally, and only *after* `safeResolve` succeeds does it store `decision.ResolvedAddr` and call `selectUpstreamProxy(config, sctx, decision)`.
3. **Implication for poisoned or split-horizon hosts:** Because `safeResolve` runs ahead of `selectUpstreamProxy` in source order, a deployment with trusted internal DNS (`--resolver-address`) retains local IP classification even when forwarding to a parent proxy; on an edge or developer machine with poisoned local DNS or FakeIP TUN addresses, however, resolving *before* upstream selection reproduces Failure Mode A whenever all locally returned IPs fall into denied ranges (**Inference**).

### 3.2 Squid (v2.6–v7): The `never_direct` vs. `dst` ACL Trap

Squid operators have encountered a classic version of the proxy-chaining paradox for decades. In Squid's documented configuration reference (applicable to **Squid 2.6 through v7**; the official docs note these directives are not listed for v8), operators force a child Squid instance to forward traffic to an upstream `cache_peer` without opening direct origin connections by configuring `never_direct allow all` (**Verified**, [Squid `never_direct` Docs](https://www.squid-cache.org/Doc/config/never_direct/)).

Yet Squid's official `acl` reference (likewise documented for **Squid 2.6 through v7**) classifies ACL types into `[fast]` (in-memory checks) and `[slow]` (asynchronous external lookups) (**Verified**, [Squid `acl` Docs](https://www.squid-cache.org/Doc/config/acl/)):

- **`acl local_net dst 10.0.0.0/8`** is marked **`[slow]`** because whenever that ACL is actually evaluated on a request whose target is a hostname (not short-circuited by an earlier rule and not already an IP literal), Squid must perform a local DNS lookup to obtain the destination IP before checking the CIDR match—even when `never_direct allow all` is configured! On a firewalled or DNS-poisoned child host, any evaluated `dst` SSRF rule on a hostname path causes local DNS lookups (and stalls or failures) on those proxied requests (**Inference**).
- **`acl allowed dstdomain -n .example.com`** is marked **`[fast]`**, matching the hostname string from the URL without forward DNS. Notably, Squid's documentation warns that without the **`-n`** flag, even `dstdomain` and `dstdom_regex` attempt a **reverse DNS lookup** if the client sends an IP-based URL and no string match is found (**Verified**, [Squid `acl` Docs](https://www.squid-cache.org/Doc/config/acl/)).

The operational lesson from Squid translates directly to AI agent sandboxes: **any IP-based policy evaluated on hostnames implicitly pulls DNS resolution onto the local host** (**Inference**).

### 3.3 Envoy Proxy: Decoupling Direct DFP Resolution from Upstream Tunneling

Envoy cleanly separates the two modes into distinct filter/cluster primitives (**Verified**, [Envoy Dynamic Forward Proxy Filter](https://www.envoyproxy.io/docs/envoy/latest/configuration/http/http_filters/dynamic_forward_proxy_filter), [Envoy Upgrades & Tunneling](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/http/upgrades)):

- **Direct egress (`dynamic_forward_proxy`):** The HTTP filter (`envoy.filters.http.dynamic_forward_proxy`) and cluster (`envoy.clusters.dynamic_forward_proxy`, `lb_policy: CLUSTER_PROVIDED`) share a named `dns_cache_config` that asynchronously resolves arbitrary hostnames via Envoy's c-ares or Apple DNS resolver and routes to the resolved IP.
- **Upstream proxy tunneling (`tcp_proxy` with `tunneling_config`):** When chaining to an upstream HTTP `CONNECT` proxy, Envoy's `envoy.filters.network.tcp_proxy` filter can extract the destination hostname (for example, via TLS Inspector's `%REQUESTED_SERVER_NAME%`) and emit an upstream HTTP `CONNECT` request to a static upstream proxy cluster—performing **zero local DNS resolution** for the target domain.

Crucially, Envoy's `dynamic_forward_proxy` itself only handles DNS resolution and forwarding—it is **not** an SSRF firewall on its own. Envoy's official security warning explicitly cautions that DFP servers operating with untrusted clients or destinations are subject to confused-deputy attacks (reaching localhost, link-local, cloud metadata, or private networks) and must be protected by independent egress restrictions such as network firewalls, default-deny RBAC, and container or kernel networking controls on the **egress-terminating Envoy instance** (**Verified**, [Envoy Dynamic Forward Proxy Filter](https://www.envoyproxy.io/docs/envoy/latest/configuration/http/http_filters/dynamic_forward_proxy_filter)).

### 3.4 Anthropic `sandbox-runtime` (`srt`): Explicit Delegation at the Parent-Proxy Boundary

Anthropic's open-source **Sandbox Runtime** (`anthropic-experimental/sandbox-runtime`, CLI `srt`) is purpose-built for sandboxing AI agents and MCP servers using `bubblewrap` (Linux) or `sandbox-exec` (macOS) paired with host-side HTTP and SOCKS5 proxies (**Verified**, [Anthropic Sandbox Runtime README](https://github.com/anthropic-experimental/sandbox-runtime/blob/main/README.md)).

Its source code provides a textbook illustration of modern agent-sandbox SSRF engineering (**Verified**, [resolved-address-guard.ts](https://github.com/anthropic-experimental/sandbox-runtime/blob/main/src/sandbox/resolved-address-guard.ts), [address.ts](https://github.com/anthropic-experimental/sandbox-runtime/blob/main/src/sandbox/address.ts), [parent-proxy.ts](https://github.com/anthropic-experimental/sandbox-runtime/blob/main/src/sandbox/parent-proxy.ts)):

1. **Direct-egress single-resolution guard:** `resolved-address-guard.ts` wraps Node's `dns.lookup` so direct dials resolve once, filter out denied addresses, and dial the surviving validated IP with no second lookup in between. Its built-in denied classes cover loopback (`127.0.0.0/8`, `::1`), unspecified (`0.0.0.0/8`, `::`), link-local (`169.254.0.0/16`, `fe80::/10`), multicast, broadcast, all unicast addresses assigned to the host's own network interfaces (`os.networkInterfaces()`), and **non-link-local cloud metadata addresses** (`100.100.100.200` Alibaba Cloud, `168.63.129.16` Azure WireServer, `192.0.0.192` OCI Classic, `fd00:ec2::/32` AWS IPv6 IMDS/EKS, `fd20:ce::254` GCP IPv6, `fd00:c1::a9fe:a9fe` OCI IPv6, `fd00:42::42` Scaleway IPv6, `fd00:a9fe:a9fe::1` Akamai/Linode IPv6, `fd00:100::100:200` Alibaba IPv6).
2. **Embedded IPv4 extraction and zone-ID stripping:** `address.ts` strips IPv6 zone IDs (`fe80::1%en0` → `fe80::1`) before `net.BlockList` checks and extracts embedded IPv4 addresses from IPv4-mapped (`::ffff:0:0/96`), IPv4-compatible (`::/96`), IPv4-translated (`::ffff:0:0:0/96`), NAT64 Well-Known Prefix (`64:ff9b::/96`), and 6to4 (`2002::/16`) forms.
3. **Explicit parent-proxy boundary:** When `parent-proxy.ts` chains traffic through an upstream `HTTP_PROXY`/`HTTPS_PROXY` (respecting `NO_PROXY`), `resolved-address-guard.ts` explicitly documents the architectural boundary: *"Connections routed through a parent proxy or a MITM socket are not resolved locally at all; that hop resolves the name and is responsible for its own address policy."*

That comment crystallizes the exact engineering truth of proxy-chained sandboxes: skipping local DNS avoids Failure Mode A, **but closing Failure Mode B requires that the egress-terminating proxy validate and pin the resolved IP before `connect()` (or that equivalent network egress controls block protected addresses)**. A tight local hostname allowlist and literal-IP ban reduce exposure, but cannot replace exit-hop enforcement (**Inference**).

---

## 4. RFC 6890, IANA Special-Purpose Registries, and Dual-Stack Pitfalls

### 4.1 Special-Purpose IPv4 and IPv6 Ranges Every SSRF Filter Must Account For

A common mistake in hand-rolled SSRF filters is checking only RFC 1918 (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), `127.0.0.0/8`, and `169.254.169.254`. Modern cloud, container, and dual-stack environments expose many additional non-global or translation prefixes cataloged in **RFC 6890** / **RFC 8190** and the live **IANA Special-Purpose Address Registries** (**Verified**, [RFC 6890](https://www.rfc-editor.org/info/rfc6890/), [IANA IPv4 Registry](https://www.iana.org/assignments/iana-ipv4-special-registry/iana-ipv4-special-registry.xhtml), [IANA IPv6 Registry](https://www.iana.org/assignments/iana-ipv6-special-registry/iana-ipv6-special-registry.xhtml)):

**IPv4 Special-Purpose Prefixes**

- **`0.0.0.0/8` — "This network" (RFC 791 / RFC 1122; Globally Reachable: `False`):** Routes to localhost (`0.0.0.0` → loopback) on Linux/macOS stacks.
- **`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16` — Private-Use (RFC 1918; Globally Reachable: `False`):** Corporate LANs, VPCs, and Docker/Kubernetes pod and service CIDRs.
- **`100.64.0.0/10` — Shared Address Space (RFC 6598; Globally Reachable: `False`):** Carrier-Grade NAT, Kubernetes overlay networks, and Tailscale tailnets.
- **`127.0.0.0/8` — Loopback (RFC 1122; Globally Reachable: `False`):** Host-local services (databases, admin APIs, local LLM/proxy ports).
- **`169.254.0.0/16` — Link Local (RFC 3927; Globally Reachable: `False`):** AWS/GCP/Azure/DigitalOcean IMDS (`169.254.169.254`) and ECS task metadata (`169.254.170.2`).
- **`192.0.0.0/24` — IETF Protocol Assignments (RFC 6890; Globally Reachable: `False` except specific `/32` sub-entries):** Includes OCI Classic metadata (`192.0.0.192`) and NAT64 discovery ranges.
- **`198.18.0.0/15` — Benchmarking (RFC 2544; Globally Reachable: `False`):** Frequently used by local TUN/FakeIP proxy resolvers—a major Failure Mode A trigger.
- **`192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24` — Documentation TEST-NET-1/2/3 (RFC 5737; Globally Reachable: `False`):** Non-routable documentation blocks; occasionally injected by sinkhole or poisoned DNS.
- **`224.0.0.0/4`, `240.0.0.0/4`, `255.255.255.255/32` — Multicast / Reserved / Limited Broadcast (Globally Reachable: `False`):** Non-unicast and reserved IPv4 space.

**IPv6 Special-Purpose Prefixes**

- **`::1/128`, `::/128` — Loopback & Unspecified (RFC 4291; Globally Reachable: `False`):** IPv6 host loopback equivalents.
- **`::ffff:0:0/96` — IPv4-mapped Address (RFC 4291; Globally Reachable: `False`):** Classic SSRF bypass (`::ffff:169.254.169.254`, `::ffff:127.0.0.1`) on dual-stack sockets.
- **`64:ff9b::/96` — IPv4-IPv6 Translation / NAT64 Well-Known Prefix (RFC 6052; Globally Reachable: `True` in IANA):** RFC 6052 §3.1 requires compliant Well-Known Prefix translators to **drop** packets embedding non-global IPv4 addresses (**Verified**, [RFC 6052 §3.1](https://www.rfc-editor.org/rfc/rfc6052.html#section-3.1)). However, because IANA marks the prefix globally reachable, **misconfigured or non-compliant NAT64 translators** (or deployments using custom translation rules) can still forward `64:ff9b::169.254.169.254` or `64:ff9b::10.0.0.1` into private IPv4 space—making embedded-IPv4 inspection essential defense-in-depth (**Inference**).
- **`64:ff9b:1::/48` — Local-Use IPv4/IPv6 Translation (RFC 8215; Globally Reachable: `False`):** Private NAT64 translation prefix.
- **`100::/64` — Discard-Only Address Block (RFC 6666; Globally Reachable: `False`):** Blackhole/discard prefix.
- **`2001::/23` — IETF Protocol Assignments (RFC 2928; Globally Reachable: `False` unless a sub-entry overrides):** Parent of Teredo (`2001::/32`) and Benchmarking (`2001:2::/48`); a common target of poisoned `AAAA` records.
- **`2001:db8::/32` — Documentation (RFC 3849; Globally Reachable: `False`):** Independent IANA registry entry **outside `2001::/23`** (`2001::/23` ends at `2001:01ff:ffff:...`); also frequently injected by sinkhole or poisoned DNS resolvers (**Verified**, [IANA IPv6 Registry](https://www.iana.org/assignments/iana-ipv6-special-registry/iana-ipv6-special-registry.xhtml)).
- **`2002::/16` — 6to4 (RFC 3056; Globally Reachable: `N/A`):** Embeds an IPv4 address in bits 16–47 (`2002:a9fe:a9fe::` → `169.254.169.254`).
- **`fc00::/7` — Unique-Local / ULA (RFC 4193; Globally Reachable: `False`):** Private IPv6 networks and cloud IPv6 IMDS (`fd00:ec2::/32`, `fd20:ce::254`).
- **`fe80::/10`, `ff00::/8` — Link-Local Unicast & Multicast (RFC 4291; Globally Reachable: `False`):** Local-link neighbors (watch for zone IDs like `fe80::1%eth0`).

In addition to RFC 6890 blocks, direct-egress gateways on cloud VMs should explicitly block **non-link-local provider platform IPs** (`168.63.129.16` Azure WireServer, `100.100.100.200` Alibaba Cloud) and dynamically enumerate the host's own interface addresses (`os.networkInterfaces()`), because a service bound to `0.0.0.0` answers on the host's public or VPC interface IP just as readily as on `127.0.0.1` (**Verified**, [sandbox-runtime `resolved-address-guard.ts`](https://github.com/anthropic-experimental/sandbox-runtime/blob/main/src/sandbox/resolved-address-guard.ts)).

### 4.2 All-or-Nothing Multi-Record Validation vs. Poisoned Dual-Stack DNS

When `dns.lookup(host, { all: true })` returns multiple records from the **OS/system resolver (`getaddrinfo`, including `/etc/hosts`, NSS, and OS caches)**—for example, two `A` records and two `AAAA` records—an egress proxy faces two competing strategies (**Verified** for `dns.lookup` semantics, [Node.js DNS Docs](https://nodejs.org/api/dns.html#dnspromiseslookuphostname-options); **Inference** for strategy trade-offs):

- **All-or-nothing rejection with IP pinning (strict):** Reject the request if *any* returned `A` or `AAAA` record matches a denied range, and **still connect directly to a validated IP from that same lookup** (IP pinning).
  - *Why pinning is still required:* Even when every returned record is public, letting an HTTP client reconnect by hostname triggers a second lookup that a `TTL=0` rebinding nameserver can swap to `169.254.169.254`. Moreover, if a client library races `AAAA` and `A` (Happy Eyeballs / RFC 8305) against an unpinned hostname, a single malicious `AAAA` record (`::ffff:169.254.169.254`) alongside a benign `A` record would be raced if only the first record were checked.
  - *Why all-or-nothing fails catastrophically behind poisoned local DNS:* If a local ISP or firewall injects a single forged `AAAA` record in `2001::/23` or `2001:db8::/32` alongside a real public `A` record, an all-or-nothing validator rejects the entire request with `LOCAL_DNS_NON_PUBLIC`.
- **Filter-and-pin (used by Smokescreen and `sandbox-runtime` in direct mode):** Strip every denied address from the resolved list, refuse only if *zero* allowed addresses remain, and **dial a surviving validated IP directly** so the denied record can never be raced by Happy Eyeballs (**Verified**, [smokescreen.go](https://github.com/stripe/smokescreen/blob/master/pkg/smokescreen/smokescreen.go), [resolved-address-guard.ts](https://github.com/anthropic-experimental/sandbox-runtime/blob/main/src/sandbox/resolved-address-guard.ts)).
- **Proxy-chained mode:** Neither local all-or-nothing nor local filter-and-pin is meaningful when an upstream proxy will perform the actual `connect()`—because the local resolver's answer is not the IP that will be dialed! Trying to validate local DNS results before sending `CONNECT host:port` upstream combines the worst of both worlds: false positives from poisoned local DNS *and* zero protection against DNS rebinding at the upstream hop (**Inference**).

---

## 5. Architectural Blueprint for Proxy-Chained AI Agent Sandbox Gateways

### 5.1 Two-Mode Decision Matrix

A production AI agent egress gateway must treat **Direct-Egress Mode** and **Proxy-Chained Mode** as two distinct security state machines—selected deterministically per request after strict target parsing and non-DNS `NO_PROXY` evaluation (**Inference**):

- **Input Parsing & Normalization (both modes):**
  - Strictly parse the authority and port (`host` + integer port `1..65535`, rejecting empty hosts, userinfo, paths, whitespace/control characters, malformed IPv6 brackets, invalid IDNA labels, or non-canonical IP literals) before any policy or routing step.
- **Literal IP Target** (`169.254.169.254`, `[::ffff:127.0.0.1]`, `64:ff9b::10.0.0.1`):
  - **Direct egress:** Normalize (strip `%zone`, unpack embedded IPv4) and **unconditionally block** all RFC 6890 non-global, cloud metadata, and host-interface IP literals. Public IP literals are also denied by default unless explicitly allowlisted by `(canonicalIp, port)`; when allowlisted, dial the normalized literal directly.
  - **Proxy-chained:** **Identical local policy**—unconditionally normalize and block all disallowed IP literals before contacting the upstream proxy. Explicitly allowlisted public IP literals are forwarded upstream as IP literals (`CONNECT ip:port` / `[ipv6]:port`, or SOCKS5 `ATYP=0x01`/`0x04` per RFC 1928 §5).
- **Hostname Policy:**
  - **Direct egress:** Enforce domain denylist → allowlist (case-insensitive, trailing-dot stripped, IDNA Punycode normalized); reject `localhost` / `.localhost` (RFC 6761) and internal suffixes (`*.internal`, `*.local`).
  - **Proxy-chained:** **Identical local policy**—enforce strict hostname denylist → allowlist locally before forwarding.
- **Local Host DNS Lookup:**
  - **Direct egress:** **Required (exactly once)** via the gateway's custom resolver/lookup hook (`dns.promises.lookup(host, { all: true })`).
  - **Proxy-chained:** **Skipped** for hostname targets (prevents Failure Mode A on poisoned, split-horizon, or FakeIP DNS).
- **Outbound Wire Target:**
  - **Direct egress:** **IP-pinned TCP socket** to a validated IP from the single lookup; original hostname preserved in TLS SNI and HTTP `Host`.
  - **Proxy-chained:** **Typed wire target**—raw canonical hostname via `CONNECT host:port` (RFC 9112 §3.2.3) or SOCKS5 `ATYP=0x03` (RFC 1928 §5), or an explicitly allowlisted public IP literal via `CONNECT ip:port` / `[ipv6]:port` or SOCKS5 `ATYP=0x01`/`0x04`.
- **Authoritative Resolved-IP SSRF Enforcement:**
  - **Direct egress:** Local sandbox gateway validates and pins the resolved IP immediately before `connect()`.
  - **Proxy-chained:** **Must be enforced at the egress-terminating hop**—the final exit proxy must validate and pin the actual resolved destination IP before `connect()`, or equivalent network egress controls (firewalls, default-deny egress policies, or kernel/container networking restrictions) must block access to protected addresses. Tight local hostname allowlists and out-of-band DoH/DoT pre-checks only *reduce risk* and are **not** substitutes for exit-hop enforcement.
- **On Upstream Failure or Misconfiguration:**
  - **Direct egress:** N/A (entered only when no upstream proxy is configured or an authorized non-DNS `NO_PROXY` rule matches).
  - **Proxy-chained:** **Fail closed** (`502`/`504` on HTTP `CONNECT`, appropriate SOCKS5 `REP` error) on invalid parent-proxy configuration, auth failure, refusal, timeout, or transport error—**never** silently fall back to direct egress.

### 5.2 Reference Gateway Request Handler

The following TypeScript-style pseudocode illustrates how a local sandbox egress gateway implements both modes cleanly—declaring strict input/normalization preconditions, typed SOCKS5/CONNECT wire encoding, fail-closed routing on misconfigured parent proxies, full DNS/dial error and deadline cleanup semantics, controlled client error mapping, and the socket handoff contract (**Inference**; `dns.promises.lookup` rejection behavior and `socket.setTimeout` idle-notification semantics **Verified**, [Node.js DNS Docs](https://nodejs.org/api/dns.html#dnspromiseslookuphostname-options), [Node.js `net` Docs](https://nodejs.org/api/net.html#socketsettimeouttimeout-callback); SOCKS5 address types and reply codes **Verified**, [RFC 1928 §5–§6](https://www.rfc-editor.org/rfc/rfc1928.html#section-5)):

```ts
type EgressErrorCode =
  | 'INVALID_TARGET'
  | 'DOMAIN_NOT_ALLOWED'
  | 'LITERAL_IP_DENIED'
  | 'UPSTREAM_PROXY_MISCONFIGURED'
  | 'UPSTREAM_PROXY_AUTH_FAILED'
  | 'UPSTREAM_PROXY_REJECTED'
  | 'UPSTREAM_PROXY_TIMEOUT'
  | 'UPSTREAM_PROXY_UNREACHABLE'
  | 'LOCAL_DNS_FAILED'
  | 'LOCAL_DNS_NON_PUBLIC'
  | 'DIRECT_CONNECT_TIMEOUT'
  | 'DIRECT_CONNECT_FAILED';

type NormalizedTarget =
  | { kind: 'hostname'; canonical: string; port: number }
  | { kind: 'ipv4' | 'ipv6'; canonical: string; port: number };

type UpstreamRoute =
  | { mode: 'invalid_config'; reason: string }
  | { mode: 'chained'; upstream: ValidatedUpstreamProxy }
  | { mode: 'direct'; reason: 'no_proxy_configured' | 'no_proxy_match' };

async function handleConnectRequest(rawAuthority: string, ctx: ReqContext): Promise<Socket> {
  // 1. Precondition: strict authority/port parsing & canonicalization
  //    Rejects empty host, non-integer/out-of-range port (1..65535), userinfo, path,
  //    control chars, malformed IPv6 brackets, invalid IDNA, or non-canonical IP literals.
  const target = parseAndNormalizeTarget(rawAuthority); // throws INVALID_TARGET (400 / SOCKS5 0x01 or 0x08)

  // 2. Enforce literal-IP & hostname policy BEFORE any DNS or upstream dial (identical in both modes)
  if (target.kind === 'ipv4' || target.kind === 'ipv6') {
    const denyReason = checkIpAgainstRfc6890AndMetadata(target.canonical); // strips %zone, unpacks ::ffff:, 64:ff9b::/96, 2002::/16
    if (denyReason) {
      // Unconditionally block RFC 6890 non-global, cloud metadata, and host interface literals
      throw new GatewayError('LITERAL_IP_DENIED', 403, {
        clientMessage: 'Target IP class is denied',
        operatorLog: { target, denyReason },
      });
    }
    if (!policy.isPublicLiteralAllowed(target.canonical, target.port)) {
      throw new GatewayError('LITERAL_IP_DENIED', 403, {
        clientMessage: 'Literal IP targets require explicit allowlist entry',
        operatorLog: { target, denyReason: 'public_literal_not_allowlisted' },
      });
    }
  } else {
    if (isReservedLocalName(target.canonical)) { // localhost, *.localhost (RFC 6761), metadata.google.internal
      throw new GatewayError('DOMAIN_NOT_ALLOWED', 403, {
        clientMessage: 'Reserved local hostname denied',
        operatorLog: { target, reason: 'reserved_local_name' },
      });
    }
    if (!policy.isHostnameAllowed(target.canonical, target.port)) {
      throw new GatewayError('DOMAIN_NOT_ALLOWED', 403, {
        clientMessage: 'Destination hostname is not allowed',
        operatorLog: { target },
      });
    }
  }

  // 3. Determine egress mode (evaluate NO_PROXY strictly by hostname suffix or literal CIDR — no DNS!)
  //    Invalid/malformed upstreamProxy config or unsupported scheme (e.g., socks5:// without h) fails closed;
  //    it NEVER falls back to direct egress.
  const route = selectUpstreamRoute(target, config.upstreamProxy, config.noProxy);
  if (route.mode === 'invalid_config') {
    throw new GatewayError('UPSTREAM_PROXY_MISCONFIGURED', 502, {
      clientMessage: 'Upstream proxy configuration is invalid',
      operatorLog: { target, reason: route.reason },
    });
  }

  if (route.mode === 'chained') {
    // === MODE 2: PROXY-CHAINED ===
    // Do NOT run local getaddrinfo() on hostnames!
    // Encode destination by normalized target kind:
    //   SOCKS5 (RFC 1928 §5): hostname -> ATYP 0x03 (<=255 octets), ipv4 -> 0x01, ipv6 -> 0x04
    //   HTTP CONNECT (RFC 9112 §3.2.3): [ipv6]:port or host:port
    // Unencodable targets (e.g., Punycode hostname >255 octets for SOCKS5 or unsupported address type)
    // throw GatewayError('INVALID_TARGET', 400, ...) before any upstream dial is attempted.
    const wireTarget = encodeUpstreamTarget(route.upstream.scheme, target);
    try {
      // Helper resolves only after TCP + upstream CONNECT/SOCKS5 handshake complete;
      // on error or deadline expiry, it removes listeners and destroys the unhanded-off socket before rejecting.
      const sock = await dialViaUpstreamProxy(route.upstream, wireTarget, {
        timeoutMs: ctx.connectTimeoutMs,
        stripHopByHopHeaders: true,
      });
      return sock; // Caller sends 200 Connection Established / SOCKS5 REP 0x00 and splices streams
    } catch (err) {
      // CRITICAL: Never fall back to direct egress when an upstream proxy is configured.
      if (err instanceof UpstreamAuthError) {
        throw new GatewayError('UPSTREAM_PROXY_AUTH_FAILED', 502, {
          clientMessage: 'Upstream proxy unavailable', // Do NOT forward 407 or Proxy-Authenticate to sandbox
          operatorLog: { target, upstreamStatus: err.statusCode, reason: 'upstream_auth_failed' },
        });
      }
      if (err instanceof UpstreamPolicyError) {
        throw new GatewayError('UPSTREAM_PROXY_REJECTED', 403, {
          clientMessage: 'Connection refused by upstream policy', // Do NOT leak raw upstream body/diagnostics
          operatorLog: { target, upstreamStatus: err.statusCode, upstreamSnippet: redactAndBound(err.snippet) },
        });
      }
      if (err instanceof TimeoutError) {
        throw new GatewayError('UPSTREAM_PROXY_TIMEOUT', 504, {
          clientMessage: 'Upstream proxy timed out',
          operatorLog: { target, timeoutMs: ctx.connectTimeoutMs },
        });
      }
      throw new GatewayError('UPSTREAM_PROXY_UNREACHABLE', 502, {
        clientMessage: 'Upstream proxy unreachable',
        operatorLog: { target, cause: err.code, upstreamStatus: err.statusCode },
      });
    }
  }

  // === MODE 1: DIRECT EGRESS (only when no upstream proxy is configured or NO_PROXY matched) ===
  let dialIp: string;
  if (target.kind === 'ipv4' || target.kind === 'ipv6') {
    dialIp = target.canonical; // Already validated and explicitly allowlisted in step 2
  } else {
    // Resolve ONCE via OS resolver; dns.promises.lookup rejects on ENOTFOUND/EAI_AGAIN/etc.
    let records: LookupAddress[];
    try {
      records = await resolveAllAddresses(target.canonical, ctx.dnsTimeoutMs); // dns.promises.lookup(host, { all: true })
    } catch (err) {
      throw new GatewayError('LOCAL_DNS_FAILED', 502, {
        clientMessage: 'Destination resolution failed',
        operatorLog: { target, cause: err.code },
      });
    }
    if (records.length === 0) {
      throw new GatewayError('LOCAL_DNS_FAILED', 502, {
        clientMessage: 'Destination resolution returned no addresses',
        operatorLog: { target },
      });
    }

    const denied = [];
    const allowed = [];
    for (const rec of records) {
      const reason = checkIpAgainstRfc6890AndMetadata(rec.address);
      if (reason) denied.push({ ip: rec.address, family: rec.family, reason });
      else allowed.push(rec);
    }

    // Strict all-or-nothing + IP pinning in direct mode prevents dual-record and TOCTOU bypasses
    if (denied.length > 0 || allowed.length === 0) {
      throw new GatewayError('LOCAL_DNS_NON_PUBLIC', 403, {
        clientMessage: 'Destination resolved to a restricted address class',
        operatorLog: { target, deniedRecords: denied }, // operator log only; client never receives raw IPs
      });
    }
    dialIp = allowed[0].address;
  }

  // IP-pinned dial with explicit deadline: no second DNS lookup; caller preserves original hostname for TLS SNI / Host.
  // Helper awaits 'connect' before resolving and destroys the unhanded-off socket + removes listeners on error/timeout.
  try {
    const sock = await netConnect({ host: dialIp, port: target.port, timeoutMs: ctx.connectTimeoutMs });
    return sock; // Caller sends 200 Connection Established / SOCKS5 REP 0x00 and splices streams
  } catch (err) {
    if (err instanceof TimeoutError || err.code === 'ETIMEDOUT') {
      throw new GatewayError('DIRECT_CONNECT_TIMEOUT', 504, {
        clientMessage: 'Connection timed out',
        operatorLog: { target, dialIp, cause: err.code },
      });
    }
    throw new GatewayError('DIRECT_CONNECT_FAILED', 502, {
      clientMessage: 'Unable to reach destination',
      operatorLog: { target, dialIp, cause: err.code },
    });
  }
}
```

**Dial helper deadline, failure cleanup, and socket handoff contract:** Both `netConnect` and `dialViaUpstreamProxy` must resolve **only after** the underlying TCP connection (and, for parent proxies, the upstream `CONNECT` or SOCKS5 tunnel handshake) has succeeded. If any error occurs or `timeoutMs` expires before handoff, the helper must clear its deadline timer, detach its temporary event listeners, and explicitly call `socket.destroy()` before rejecting—preventing leaked sockets or dangling listeners after a timeout. When implementing `netConnect` on Node.js `net.connect`, the wrapper must explicitly await the `'connect'` event and enforce its own deadline: `socket.setTimeout` only emits an idle `'timeout'` notification and does **not** close the socket on its own (**Verified**, [Node.js `net` Docs](https://nodejs.org/api/net.html#socketsettimeouttimeout-callback)). Once `handleConnectRequest` resolves a connected `Socket`, the caller clears any remaining handshake timer, writes the protocol-specific success response (`HTTP/1.1 200 Connection Established\r\n\r\n` for HTTP `CONNECT`, or a SOCKS5 `REP=0x00` succeeded reply with bound address/port per RFC 1928 §6), and splices/pipes the bidirectional streams so that any `error` or `close` event tears down both sockets cleanly (**Inference**).

### 5.3 Handling Untrusted Upstream Proxies: Closing the Trust Gap

What if an organization runs AI agent sandboxes behind a **general-purpose upstream proxy** (such as a standard corporate Squid/BlueCoat proxy or a regional VPN SOCKS5 node) that *does not* enforce RFC 6890 SSRF IP filtering? Operators must clearly separate the **required security boundary** from **risk-reduction controls** (**Inference**):

1. **Required boundary — exit-hop IP validation and pinning, or equivalent network egress controls:** To prevent DNS rebinding and internal-network SSRF in proxy-chained mode, either (a) chain the local sandbox gateway to an egress-terminating SSRF proxy (such as **Smokescreen** or an **Envoy** deployment paired with independent egress restrictions) that validates and pins the resolved destination IP immediately before `connect()`, or (b) enforce equivalent network-layer egress controls (VPC/host firewalls, default-deny egress policies, or container/kernel networking restrictions) on the exit proxy host that drop packets to loopback, link-local, metadata, and private ranges. Remember that Envoy's `dynamic_forward_proxy` itself only performs DNS resolution and forwarding; as Envoy's security warning states, it still requires independent egress protections (**Verified**, [Envoy Dynamic Forward Proxy Filter](https://www.envoyproxy.io/docs/envoy/latest/configuration/http/http_filters/dynamic_forward_proxy_filter)).
2. **Risk reduction — tighten the local gateway's domain allowlist:** When an unfiltered parent proxy cannot be replaced immediately, never pair it with an open `*` allowlist (which lets a prompt-injected agent resolve an attacker-controlled domain to `169.254.169.254` or `10.0.0.1` at the upstream hop). Restricting `allowedDomains` to audited external APIs and package registries (`api.github.com`, `registry.npmjs.org`, `pypi.org`) substantially reduces exposure, though it does not enforce resolved-IP boundaries if an allowed domain is compromised or internally overridden.
3. **Risk reduction — out-of-band trusted DNS pre-screening (DoH/DoT):** When broader web access must traverse an unfiltered upstream proxy from a DNS-poisoned host, the local gateway can optionally pre-screen hostnames over an **encrypted, unpoisoned DoH/DoT resolver** (tunneled through the upstream proxy itself) to catch obviously private/metadata records. This is strictly *heuristic defense-in-depth* and cannot constrain the final connection: a `TTL=0` rebinding attacker can still serve a public IP to the DoH check and a private IP to the upstream proxy's resolver.

### 5.4 Structured Operational Diagnostics and Safe Fallback Policies

One reason DNS/SSRF bugs waste days of engineering time is that naive proxies collapse every refusal into an opaque `403 Forbidden` or `502 Bad Gateway`, or—worse—echo raw upstream proxy headers and diagnostic bodies straight back to an untrusted sandboxed agent. A production sandbox gateway should enforce a **controlled client status mapping** (for both HTTP `CONNECT` and SOCKS5 `REP` reply codes per RFC 1928 §6) while sending full forensic detail only to **operator audit logs** (**Inference**; client-redaction pattern **Verified**, [sandbox-runtime `ResolvedAddressDeniedError`](https://github.com/anthropic-experimental/sandbox-runtime/blob/main/src/sandbox/resolved-address-guard.ts); SOCKS5 reply codes **Verified**, [RFC 1928 §6](https://www.rfc-editor.org/rfc/rfc1928.html#section-6)):

- **`INVALID_TARGET` (HTTP `400` / SOCKS5 `REP=0x08` Address type not supported, or `REP=0x01` General failure for malformed/unencodable syntax):** Rejected before policy or routing on malformed authority, out-of-range port, invalid hostname/IP syntax, or in `encodeUpstreamTarget` when a normalized target cannot be encoded for the selected upstream protocol (for example, an ASCII Punycode hostname exceeding RFC 1928 §5's 255-octet `DOMAINNAME` limit).
- **`DOMAIN_NOT_ALLOWED` & `LITERAL_IP_DENIED` (HTTP `403` / SOCKS5 `REP=0x02` Connection not allowed by ruleset):** Triggered in both modes on blocked hostnames, reserved local names, disallowed RFC 6890/metadata/host IP literals, or non-allowlisted public IP literals. Client receives a generic class message; operator log records the normalized target and matched RFC 6890 class or policy rule.
- **`LOCAL_DNS_NON_PUBLIC` (HTTP `403` / SOCKS5 `REP=0x02`, direct mode only):** Client receives a generic restricted-address message with no raw IPs; operator log records the hostname, every resolved `A`/`AAAA` record, address family, and matched RFC 6890 block (e.g., `2001::/23`, `2001:db8::/32`, or `198.18.0.0/15`). Seeing `LOCAL_DNS_NON_PUBLIC` on a host that *should* be proxy-chained immediately flags a misconfigured `NO_PROXY` rule or a bug running local DNS ahead of upstream selection.
- **`LOCAL_DNS_FAILED` (HTTP `502` / SOCKS5 `REP=0x04` Host unreachable, direct mode only):** `dns.promises.lookup` rejected (`ENOTFOUND`, `EAI_AGAIN`, `EAI_FAIL`), timed out, or returned no records.
- **`DIRECT_CONNECT_TIMEOUT` (HTTP `504` / SOCKS5 `REP=0x01` General SOCKS server failure, direct mode only):** Local connect deadline expired before the TCP handshake completed (RFC 1928 §6 reserves `REP=0x06` for IP TTL expiration rather than local gateway timer expiry). Operator log records the pinned IP and timeout duration.
- **`DIRECT_CONNECT_FAILED` (HTTP `502` / SOCKS5 `REP=0x05` Connection refused, `REP=0x04` Host unreachable, `REP=0x03` Network unreachable, or `REP=0x01` General failure, direct mode only):** Direct TCP dial to the pinned IP failed; map by actual OS error (`ECONNREFUSED` → `0x05`, `EHOSTUNREACH` → `0x04`, `ENETUNREACH` → `0x03`, other transport errors → `0x01`). Operator log records the pinned IP and OS error code.
- **`UPSTREAM_PROXY_MISCONFIGURED` (HTTP `502` / SOCKS5 `REP=0x01` General failure):** Configured parent proxy URL is malformed or uses an unsupported scheme (such as `socks5://` instead of `socks5h://`); fails closed rather than downgrading to direct egress.
- **`UPSTREAM_PROXY_AUTH_FAILED` (HTTP `502` / SOCKS5 `REP=0x01`):** Parent proxy rejected gateway credentials (`407 Proxy Authentication Required` or SOCKS5 auth failure). Never forward `407` or `Proxy-Authenticate` challenges to the sandboxed client; log the auth failure strictly to operator telemetry.
- **`UPSTREAM_PROXY_REJECTED` (HTTP `403` / SOCKS5 `REP=0x02`):** Parent proxy refused the connection by policy. Client receives a generic refusal (no raw upstream body snippet or internal diagnostic banners); operator log records the upstream status code and a bounded, redacted body snippet.
- **`UPSTREAM_PROXY_TIMEOUT` (HTTP `504` / SOCKS5 `REP=0x01` General failure) & `UPSTREAM_PROXY_UNREACHABLE` (HTTP `502` / SOCKS5 `REP=0x01` General failure):** Upstream proxy TCP/TLS/tunnel handshake hit the local deadline, failed at the transport layer, or returned an unexpected `5xx` error.

Finally, enforce one **non-negotiable fallback invariant**: **if an upstream proxy is configured for a destination (not matched by `NO_PROXY`) and is misconfigured, rejects authentication, or is unreachable, the gateway MUST fail closed—never silently downgrade to direct egress** (**Inference**). Silent fallback bypasses corporate audit logs, leaks host IP identity, and—worse—suddenly re-exposes the host's local network interfaces and poisoned local DNS to the sandboxed agent.

---

## References

- **RFC 9110 — HTTP Semantics** (§7.1 Target URI, §9.3.6 `CONNECT` method): [rfc-editor.org/rfc/rfc9110.html](https://www.rfc-editor.org/rfc/rfc9110.html)
- **RFC 9112 — HTTP/1.1** (§3.2.2 `absolute-form`, §3.2.3 `authority-form`): [rfc-editor.org/rfc/rfc9112.html#section-3.2](https://www.rfc-editor.org/rfc/rfc9112.html#section-3.2)
- **RFC 1928 — SOCKS Protocol Version 5** (§4 Requests, §5 Addressing `ATYP` `0x01`/`0x03`/`0x04`, §6 Replies): [rfc-editor.org/rfc/rfc1928.html](https://www.rfc-editor.org/rfc/rfc1928.html)
- **RFC 6052 — IPv6 Addressing of IPv4/IPv6 Translators** (§3.1 Restrictions on the Use of the Well-Known Prefix `64:ff9b::/96`): [rfc-editor.org/rfc/rfc6052.html#section-3.1](https://www.rfc-editor.org/rfc/rfc6052.html#section-3.1)
- **RFC 6890 & RFC 8190 — Special-Purpose IP Address Registries**: [rfc-editor.org/info/rfc6890/](https://www.rfc-editor.org/info/rfc6890/)
- **IANA IPv4 Special-Purpose Address Registry** (`0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10`, `127.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12`, `192.0.0.0/24`, `192.168.0.0/16`, `198.18.0.0/15`, `240.0.0.0/4`): [iana.org/assignments/iana-ipv4-special-registry](https://www.iana.org/assignments/iana-ipv4-special-registry/iana-ipv4-special-registry.xhtml)
- **IANA IPv6 Special-Purpose Address Registry** (`::1/128`, `::ffff:0:0/96`, `64:ff9b::/96`, `64:ff9b:1::/48`, `100::/64`, `2001::/23`, `2001::/32`, `2001:db8::/32`, `2002::/16`, `fc00::/7`, `fe80::/10`): [iana.org/assignments/iana-ipv6-special-registry](https://www.iana.org/assignments/iana-ipv6-special-registry/iana-ipv6-special-registry.xhtml)
- **Node.js DNS & `net` Documentation** (`dns.promises.lookup(hostname, options)` OS resolver semantics and Promise rejection; `socket.setTimeout` idle-timeout notification without automatic close): [nodejs.org/api/dns.html#dnspromiseslookuphostname-options](https://nodejs.org/api/dns.html#dnspromiseslookuphostname-options), [nodejs.org/api/net.html#socketsettimeouttimeout-callback](https://nodejs.org/api/net.html#socketsettimeouttimeout-callback)
- **Stripe Smokescreen** (Go HTTP `CONNECT` SSRF proxy: `safeResolve`, `selectTargetAddr`, `TemporarilyDeferredIPs`, `--deny-range`, `--most-specific-ip-rules`, `--upstream-https-proxy-addr`, `checkIfRequestShouldBeProxied`): [github.com/stripe/smokescreen](https://github.com/stripe/smokescreen), [pkg/smokescreen/smokescreen.go](https://github.com/stripe/smokescreen/blob/master/pkg/smokescreen/smokescreen.go)
- **Squid Cache Configuration Reference (v2.6–v7)** (`never_direct` directive, `acl` `[slow]` `dst` vs. `[fast]` `dstdomain` and `-n` reverse-lookup flag): [squid-cache.org/Doc/config/never_direct/](https://www.squid-cache.org/Doc/config/never_direct/), [squid-cache.org/Doc/config/acl/](https://www.squid-cache.org/Doc/config/acl/)
- **Envoy Proxy Documentation** (`envoy.filters.http.dynamic_forward_proxy` security warning & `dns_cache_config`, `CLUSTER_PROVIDED`, and `tcp_proxy` `tunneling_config` HTTP `CONNECT` upgrades): [envoyproxy.io/docs/envoy/latest/configuration/http/http_filters/dynamic_forward_proxy_filter](https://www.envoyproxy.io/docs/envoy/latest/configuration/http/http_filters/dynamic_forward_proxy_filter), [envoyproxy.io/docs/envoy/latest/intro/arch_overview/http/upgrades](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/http/upgrades)
- **Anthropic Sandbox Runtime (`srt`)** (`bubblewrap` / `sandbox-exec` isolation, `resolved-address-guard.ts` single-resolution IP pinning & cloud metadata deny list, `address.ts` `embeddedIPv4` & zone-ID stripping, `parent-proxy.ts` upstream `CONNECT` chaining): [github.com/anthropic-experimental/sandbox-runtime](https://github.com/anthropic-experimental/sandbox-runtime), [resolved-address-guard.ts](https://github.com/anthropic-experimental/sandbox-runtime/blob/main/src/sandbox/resolved-address-guard.ts), [address.ts](https://github.com/anthropic-experimental/sandbox-runtime/blob/main/src/sandbox/address.ts), [parent-proxy.ts](https://github.com/anthropic-experimental/sandbox-runtime/blob/main/src/sandbox/parent-proxy.ts)
- **curl Documentation** (`--socks5` / `socks5://` local DNS resolution vs. `--socks5-hostname` / `socks5h://` remote proxy DNS resolution): [curl.se/docs/manpage.html](https://curl.se/docs/manpage.html)
