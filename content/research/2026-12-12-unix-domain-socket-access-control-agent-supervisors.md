---
date: "2026-12-12"
title: "Unix Domain Socket Access Control for Local AI Agent Supervisors: From Ambient File Permissions to Peer Credentials and Scoped Capabilities"
description: "A systems-level security analysis of Unix domain socket (AF_UNIX) access control in local AI agent runtimes—covering filesystem permission pitfalls, bind/chmod TOCTOU races, abstract namespaces, Linux SO_PEERCRED/SO_PEERPIDFD and macOS LOCAL_PEER* credentials, container namespace translation, Node.js/Go/Python/Rust runtime support, and capability-scoped supervisor architectures."
tags: ["research", "security", "ipc", "unix-sockets", "ai-agents", "architecture", "linux", "capabilities"]
---

## Executive Summary

Local AI agent architectures increasingly rely on Unix domain sockets (`AF_UNIX`) as the control plane between an agent runtime, its supervisor daemon, local dashboards, and tool brokers. Moving a control API off `127.0.0.1` onto a Unix domain socket eliminates TCP port collisions and direct browser-based SSRF/DNS-rebinding access to the removed TCP listener (note that any local HTTP bridge or dashboard proxying to the socket retains its own browser security boundary). That narrower network surface often creates a dangerous sense of safety: engineers treat "local UDS" as synonymous with "trusted caller" (**Inference**).

In an autonomous AI agent runtime, that assumption breaks down immediately. Unlike a traditional web service that executes only trusted first-party code, an agent runtime routinely spawns shell commands, third-party skills, build scripts, and Model Context Protocol (MCP) servers—frequently under the **exact same OS user ID (UID)** as the agent itself. If the supervisor's control socket relies solely on ambient filesystem permissions (`0600`) or even kernel UID equality (`SO_PEERCRED`), any prompt-injected shell command or compromised tool subprocess inherits full administrative authority over the supervisor (**Inference**).

- **Filesystem permissions are necessary, non-portable, and race-prone.** Linux enforces write permission on the socket file during `connect(2)`, whereas POSIX notes `EACCES` as optional and older BSD implementations ignore socket inode permissions (**Verified**, [`unix(7)`](https://man7.org/linux/man-pages/man7/unix.7.html)). Always place sockets inside a `0700`/`0750` parent directory, avoid `bind()` followed by `chmod()` races, and never rely on Linux abstract namespace sockets for access control.
- **Kernel peer credentials identify the connecting OS principal, not the logical scope.** Linux `SO_PEERCRED` captures `(pid, uid, gid)` at connection time, but inspecting `/proc/<pid>` asynchronously is vulnerable to PID-reuse races; Linux 6.5 introduced `SO_PEERPIDFD` to pin process identity with a process file descriptor, though it does not freeze executable identity across `exec(2)` (**Verified**, [Linux commit `7b26952a91cf`](https://git.kernel.org/pub/scm/linux/kernel/git/torvalds/linux.git/commit/?id=7b26952a91cf65ff1cc867a2382a8964d8c0ee7d)). Across containers, `SO_PEERCRED` returns `pid = 0` for unmappable PID namespaces and maps unknown UIDs to the configurable `overflowuid` (default `65534`).
- **Runtime support is uneven.** Go (`golang.org/x/sys/unix`), Python (`socket.SO_PEERCRED`, and `socket.LOCAL_PEERCRED` where platform headers define it), and Rust's Tokio (`tokio::net::UnixStream::peer_cred`) support peer credentials out of the box, whereas Node.js `net.Socket` and libuv (`uv_pipe_t`) do not expose `SO_PEERCRED` natively, and Rust's `std::os::unix::net::UnixStream::peer_cred` remains nightly-only (**Verified**).
- **Same-UID agent supervisors require isolation prerequisites and capability scoping, not just identity checks.** Defense in depth combines OS-level principal or sandbox isolation for untrusted tools, privilege-tiered sockets, environment-scrubbed per-capability tokens, `socketpair(2)` / `SCM_RIGHTS` descriptor passing with close-on-exec for child workers, and a fail-closed command authorization matrix (**Inference**).

**Evidence labels.** **Verified** denotes behavior confirmed directly against kernel documentation, OS manual pages, specifications, or upstream runtime source/documentation cited inline. **Inference** denotes threat modeling, architectural analysis, or design recommendations derived from those mechanisms.

---

## 1. Why Local UDS Does Not Mean Trusted Caller in AI Agent Runtimes

A modern local AI agent host rarely consists of a single process. Even on a single developer workstation or self-hosted server, the runtime typically splits into a **supervisor** (which manages process liveness, session rotation, runtime restarts, and health telemetry), one or more **agent workers** (running an LLM harness), a **local web dashboard or CLI**, and an ever-changing tree of **tool subprocesses**—shell invocations, language servers, Python scripts, and MCP servers (**Inference**).

```text
  OS User: agent (uid=1000)
  ========================================================================
  +---------------------+         /run/agent/supervisor.sock (0600)
  | Supervisor Daemon   |<--------------------------------------------+
  | (restart, rotate,   |                                             |
  |  config, shutdown)  |<-----------------------+                    |
  +---------------------+                        |                    |
                                                 | (intended)         | (unintended!)
                                    +------------+----------+         |
                                    | Agent Runtime         |         |
                                    | (LLM harness)         |         |
                                    +------------+----------+         |
                                                 | fork/exec          |
                                    +------------+----------+         |
                                    | Untrusted Tool / MCP  |---------+
                                    | / Prompt-Injected sh  |
                                    | (SAME uid=1000!)      |
                                    +-----------------------+
```

Moving the supervisor's IPC endpoint from `http://127.0.0.1:8080` to `/run/agent/supervisor.sock` eliminates direct remote network and browser cross-origin access to the removed TCP listener (while any HTTP bridge in front of the socket retains its own browser boundary). However, it leaves an **ambient-authority confused deputy** wide open (**Inference**):

1. **Same-UID subprocess inheritance.** When the agent executes a shell command from a repository's `Makefile`, installs an npm package with a `postinstall` script, or runs a third-party MCP server, that child process runs with the same `uid=1000` unless explicitly sandboxed into another user or container. If the supervisor socket is accessible to `uid=1000` with no further authorization, the child process can connect directly with `nc -U` or a five-line Python script.
2. **Cross-session and cross-channel privilege escalation.** In multi-session agent supervisors, a single supervisor often oversees isolated session groups (for example, an owner's private administrative session alongside a lower-trust group chat or automated webhook worker). If every session process can invoke privileged supervisor RPCs—such as restarting the runtime, switching models, mutating configuration, or reading another session's handoff state—a prompt injection in a low-trust session can pivot across the supervisor control plane (**Inference**).
3. **Silent persistence and liveness sabotage.** An attacker who reaches an unauthenticated supervisor socket does not need a kernel exploit to cause severe damage: issuing a `restart` loop causes denial of service, mutating runtime flags disables guardrails, and reading status endpoints leaks internal topology, active sessions, or operational metadata.

Access control for local agent supervisors therefore has to solve **two distinct problems**:

- **Cross-principal isolation (OS boundary):** Preventing other local OS users, sibling containers, or network-namespace peers from reaching the socket at all.
- **Intra-principal scoping (capability boundary):** Preventing untrusted child processes or lower-privilege agent sessions running under the *same* UID from invoking privileged supervisor operations.

---

## 2. Filesystem-Level Controls and Classic Pitfalls

Filesystem permissions are the first line of defense for pathname-based `AF_UNIX` sockets, and also the most frequently misconfigured.

### 2.1 Socket Inode Permissions vs. Parent Directory Permissions

When a client calls `connect(2)` on a pathname `AF_UNIX` socket, the kernel performs standard pathname traversal (requiring execute/search permission `+x` on every parent directory component) and then checks access to the socket inode itself. Crucially, OS kernels do not agree on whether the socket inode's own mode bits are enforced:

- **Linux:** `unix(7)` states explicitly: *"On Linux, connecting to a stream socket object requires write permission on that socket; sending a datagram to a datagram socket likewise requires write permission on that socket."* (**Verified**, [`unix(7)`](https://man7.org/linux/man-pages/man7/unix.7.html)).
- **POSIX and BSD Portability Warning:** The Open Group's POSIX `connect()` specification lists `EACCES` under *may fail* when search permission is denied on a path prefix or write access to the named socket is denied (**Verified**, [POSIX `connect()`](https://pubs.opengroup.org/onlinepubs/9699919799/functions/connect.html)). Linux's `unix(7)` adds a stark portability warning: *"POSIX does not make any statement about the effect of the permissions on a socket file, and on some systems (e.g., older BSDs), the socket permissions are ignored. Portable programs should not rely on this feature for security."* (**Verified**, [`unix(7)`](https://man7.org/linux/man-pages/man7/unix.7.html)).

**Design rule:** Never rely on `chmod 0600 /tmp/supervisor.sock` inside a world-traversable directory like `/tmp` (`1777`). Instead, place the socket inside a dedicated private parent directory with mode `0700` (single-user) or `0750` (dedicated group), and set the socket inode itself to `0600` (or `0660`). Parent directory search (`+x`) enforcement is universal across Linux, macOS, and BSDs (**Verified**).

Be equally careful with daemon managers and runtime defaults:

- **`systemd.socket(5)` defaults are permissive:** In a systemd socket unit, `SocketMode=` defaults to **`0666`** and `DirectoryMode=` defaults to **`0755`** (applied when `systemd` creates the parent directory) unless explicitly overridden (**Verified**, [`systemd.socket(5)`](https://man7.org/linux/man-pages/man5/systemd.socket.5.html)). Whenever the existing ancestor directories are traversable, a supervisor socket unit that leaves those defaults in place silently exposes the control socket to every local user on the machine.
- **Node.js IPC server options:** `net.Server.listen()` accepts `readableAll` and `writableAll` booleans for IPC servers (both default to `false`); setting either to `true` intentionally widens socket permissions to all local users (**Verified**, [Node.js `net` API](https://nodejs.org/api/net.html)).

### 2.2 Socket Creation Failures, Permissive Windows, and Activation Pitfalls

A classic Unix daemon bug looks like this:

```c
// VULNERABLE: unchecked bind()/chmod() errors; continues to listen() on failure
bind(fd, (struct sockaddr *)&addr, sizeof(addr));
chmod(addr.sun_path, 0600);
listen(fd, 16);
```

Two distinct risks are often conflated in `bind()` + `chmod()` sequences, and it is important to separate them:

- **Permissive-listener reachability:** On a stream socket, `connect(2)` cannot succeed until `listen(2)` has been called, and under a standard `0022` umask (`0777 & ~0022 = 0755`) Linux already denies write permission to other UIDs on the socket inode. In the snippet above, the concrete failure is **ignoring return values and continuing to `listen()` after `bind()` or `chmod()` fails**—leaving the listener reachable with overly broad permissions (for example under a permissive umask such as `0000`/`0002`, or if a daemon calls `listen()` before tightening permissions, or on a BSD where socket inode bits are ignored). Always check both `bind()` and `chmod()` return codes and abort startup immediately on failure (**Inference**).
- **Pathname integrity in shared directories:** Binding directly inside a world-writable or shared directory such as `/tmp` exposes a separate pathname-integrity risk: another local user can pre-create a socket or symlink at a predictable path, and a path-based `chmod(addr.sun_path, ...)` operates on whatever path entry resolves at that moment rather than on an already-validated directory (**Inference**).

Three patterns address these creation risks, with different guarantees:

1. **Private `0700` parent directory under a trusted ancestor (recommended):** Anchor the socket under a trusted, non-world-writable ancestor (such as `/run` owned by `root` with mode `0755`, or `$XDG_RUNTIME_DIR` owned by the service user), create the private directory (`mkdir(..., 0700)`), open it with `open(..., O_RDONLY | O_DIRECTORY | O_NOFOLLOW)`, and verify with `fstat()` that it is a directory owned by the expected UID with no group/other permission bits before calling `bind()` and checking all error returns. Because no unauthorized user can traverse the validated parent directory at any point, this addresses both permissive reachability and pathname integrity (**Inference**).
2. **Pre-bound socket via `systemd` socket activation:** Let `systemd` create the directory (`DirectoryMode=0700`), bind the socket (`SocketMode=0600`, `SocketUser=`, `SocketGroup=`), and pass the already-bound listening descriptor to the supervisor (**Verified**, [`systemd.socket(5)`](https://man7.org/linux/man-pages/man5/systemd.socket.5.html)). Note two crucial `systemd.socket(5)` rules: `DirectoryMode=` applies **only to directories created by `systemd`** (a pre-existing parent directory retains its existing mode and ownership, which can silently widen or block reachability), and `SocketUser=`/`SocketGroup=` apply **only to the socket inode**, not to its parent directory. Spell out parent-directory ownership and `+x` traversal for every intended caller:
   - **Single-user non-root client** (`SocketUser=agent-supervisor`, `SocketMode=0600`): the parent directory must be owned by `agent-supervisor` (`0700`), not `root` `0700` (a `root`-owned `0700` parent blocks the intended non-root client from traversing the path).
   - **Dedicated group clients** (`SocketUser=agent-supervisor`, `SocketGroup=agent-admins`, `SocketMode=0660`): the parent directory must grant group traversal (e.g., `0750` owned by `agent-supervisor:agent-admins` or `root:agent-admins`) so members of `agent-admins` can traverse the directory and write to the socket while other local users are blocked (**Inference**).
3. **Narrow `umask` around `bind()` (inode-mode helper only, single-threaded startup):** Calling `umask(0077)` before `bind()` controls only the initial inode mode (`0700`) of the newly created socket (and you must still check `bind()`'s return value). It provides **no pathname-integrity guarantee** in a shared directory and cannot enforce socket inode permissions on systems that ignore them, so it still requires a trusted private parent directory. Moreover, `umask` is **process-wide**; toggling it in a multi-threaded runtime (Go goroutines, Node.js libuv threadpool, Rust async workers) creates races with concurrent file creations elsewhere in the process (**Inference**). Prefer a validated `0700` parent directory.

### 2.3 Linux Abstract Namespace Sockets (`\0name`)

Linux supports a non-portable **abstract socket namespace** for `AF_UNIX` sockets where `sun_path[0]` is a null byte (`'\0'`) (**Verified**, [`unix(7)`](https://man7.org/linux/man-pages/man7/unix.7.html)). Abstract sockets are attractive to developers because they leave no stale `.sock` file behind on crash—they disappear automatically when all open file descriptors referencing them are closed (**Verified**, [`unix(7)`](https://man7.org/linux/man-pages/man7/unix.7.html)).

That convenience carries a severe security tradeoff:

- **Zero filesystem permission enforcement.** Because an abstract socket has no filesystem inode, `chmod`, `chown`, parent directory `0700` barriers, and mount-namespace isolation do not apply.
- **Scoped only to the network namespace.** `network_namespaces(7)` confirms that *"network namespaces isolate the UNIX domain abstract socket namespace"* (**Verified**, [`network_namespaces(7)`](https://man7.org/linux/man-pages/man7/network_namespaces.7.html)). Any process sharing the host network namespace—including every unprivileged local user on the machine and any container launched with `--net=host`—can connect to `\0agent-supervisor` if it knows or guesses the name (and names are visible via `ss -xl` or `/proc/net/unix`).
- **Autobind subtlety:** Binding with `addrlen == sizeof(sa_family_t)` or enabling `SO_PASSCRED` on an unbound socket causes the Linux kernel to autobind the socket to a 5-hex-character abstract address (`\0` + `[0-9a-f]{5}`) (**Verified**, [`unix(7)`](https://man7.org/linux/man-pages/man7/unix.7.html)).

**Rule for agent supervisors:** Avoid abstract namespace sockets for control planes unless you pair them with mandatory kernel peer-credential verification (`SO_PEERCRED`/`SO_PEERPIDFD`) **and** explicit token authentication, and you have verified that `--net=host` containers are in your threat model (**Inference**).

---

## 3. Kernel Peer Credentials: `SO_PEERCRED`, `SO_PEERPIDFD`, and macOS/BSD Equivalents

Filesystem permissions guard *who may reach the socket path*. Once a connection is accepted, kernel peer credentials let the supervisor ask the kernel *who actually called `connect(2)`*.

### 3.1 Linux `SO_PEERCRED` and the `/proc/<pid>` Reuse Race

On Linux, calling `getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &ucred, &len)` on a connected `AF_UNIX` stream socket (or `socketpair(2)`) returns a kernel-populated `struct ucred` containing `pid`, `uid`, and `gid` (**Verified**, [`unix(7)`](https://man7.org/linux/man-pages/man7/unix.7.html)):

```c
struct ucred {
    pid_t pid;  /* Process ID of the sending process */
    uid_t uid;  /* User ID of the sending process */
    gid_t gid;  /* Group ID of the sending process */
};
```

Two properties of `SO_PEERCRED` are critical to get right:

1. **Snapshot semantics:** The returned credentials are those in effect **at the time of `connect(2)`, `listen(2)`, or `socketpair(2)`**—not when the server calls `accept(2)` or `getsockopt(2)` (**Verified**, [`unix(7)`](https://man7.org/linux/man-pages/man7/unix.7.html)). An unprivileged process cannot connect and then `exec` a setuid binary to spoof root credentials on an existing connection, and a privileged process that drops privileges after connecting still presents its connection-time credentials.
2. **The PID-reuse race (`ucred.pid`):** `ucred.uid` and `ucred.gid` are reliable kernel values, but `ucred.pid` is just a numeric integer. If a supervisor uses `ucred.pid` to inspect `/proc/<pid>/exe`, `/proc/<pid>/cmdline`, or `/proc/<pid>/cgroup` to decide whether the caller is an authorized agent binary, a malicious client can connect, send its request, and immediately exit (or `exec`). Before the supervisor reads `/proc/<pid>`, the kernel may recycle that PID for a completely different, trusted process (**Inference**; motivation documented in [`pidfd_open(2)`](https://man7.org/linux/man-pages/man2/pidfd_open.2.html)).

### 3.2 Linux `SO_PEERPIDFD` (Linux 6.5+)

To close the PID-reuse race on `AF_UNIX` sockets, **Linux 6.5** introduced the `SO_PEERPIDFD` socket option in mainline commit `7b26952a91cf65ff1cc867a2382a8964d8c0ee7d` (*"net: core: add getsockopt SO_PEERPIDFD"*) (**Verified**, [Linux commit `7b26952a91cf`](https://git.kernel.org/pub/scm/linux/kernel/git/torvalds/linux.git/commit/?id=7b26952a91cf65ff1cc867a2382a8964d8c0ee7d)).

Calling `getsockopt(fd, SOL_SOCKET, SO_PEERPIDFD, &pidfd, &len)` returns a **process file descriptor (`pidfd`)** with `O_CLOEXEC` set, pinned directly to the kernel's internal `struct pid` of the peer that called `connect(2)` (**Verified**, [Linux commit `7b26952a91cf`](https://git.kernel.org/pub/scm/linux/kernel/git/torvalds/linux.git/commit/?id=7b26952a91cf65ff1cc867a2382a8964d8c0ee7d)). Understand both what a `pidfd` guarantees and what it does **not** guarantee:

- **What it guarantees:** A `pidfd` pins process identity (`struct pid`) so it cannot silently retarget a recycled PID; if the original peer exits, the `pidfd` remains bound to that dead process instance and becomes readable via `poll`/`epoll` on exit until closed (**Verified**, [`pidfd_open(2)`](https://man7.org/linux/man-pages/man2/pidfd_open.2.html)).
- **What it does *not* guarantee:** A `pidfd` does **not** freeze executable identity across `exec(2)` (a connected process can `exec` a different binary while keeping the same `struct pid`), nor does holding a `pidfd` automatically turn a later numeric `/proc/<pid>` lookup into a verified binding (**Inference**).
- **Lifecycle and fail-closed policy:** On Linux 6.5+ kernels, a supervisor can retrieve both `SO_PEERCRED` (for `uid`/`gid`) and `SO_PEERPIDFD` (to stably track the peer process lifecycle). Ownership of the returned `pidfd` belongs to the caller, which must close it on connection teardown or error to avoid descriptor leaks. If authorization policy requires a `pidfd`, the supervisor must **deny** the request whenever `SO_PEERPIDFD` acquisition fails—distinguishing an unsupported kernel (`ENOPROTOOPT`) from operational failures (`EMFILE`, `ENFILE`, etc.) (**Inference**).

### 3.3 macOS and BSD Equivalents

`SO_PEERCRED` is Linux-specific. Cross-platform agent supervisors that run on developer Macs or BSD hosts must handle OS-native peer credential APIs:

- **FreeBSD (`unix(4)` and `getpeereid(3)`):** Queries `getsockopt(fd, SOL_LOCAL, LOCAL_PEERCRED, &xucred, &len)` on `SOCK_STREAM` or `SOCK_SEQPACKET` sockets, populating `struct xucred` (`cr_version`, `cr_uid`, `cr_ngroups`, `cr_groups`, and `cr_pid` on modern FreeBSD). Callers should verify `cr_version == XUCRED_VERSION`. The portable library wrapper `getpeereid(3)` is implemented on top of `LOCAL_PEERCRED`, but returns only the peer's **effective UID and effective GID** (`euid`, `egid`), not the full `struct xucred` or `cr_pid` (**Verified**, [FreeBSD `unix(4)`](https://man.freebsd.org/cgi/man.cgi?query=unix&sektion=4); [FreeBSD `getpeereid(3)`](https://man.freebsd.org/cgi/man.cgi?query=getpeereid&sektion=3)).
- **macOS / Darwin (`<sys/un.h>`, level `SOL_LOCAL`):** Exposes a family of `LOCAL_PEER*` socket options:
  - `LOCAL_PEERCRED` (`0x001`): `struct xucred` (effective UID and group list; also backs `getpeereid(3)`).
  - `LOCAL_PEERPID` (`0x002`) and `LOCAL_PEEREPID` (`0x003`): peer `pid_t` and effective `pid_t`.
  - `LOCAL_PEERUUID` (`0x004`) / `LOCAL_PEEREUUID` (`0x005`): process UUID.
  - `LOCAL_PEERTOKEN` (`0x006`): returns an **`audit_token_t`**—the macOS security primitive that avoids PID-reuse races and can be passed directly into macOS code-signing APIs (`SecCodeCopyGuestWithAttributes` / `kSecGuestAttributeAudit`) to verify the peer's code signature and team ID (**Verified** via Darwin `<sys/un.h>`).

**Platform summary (socket level, options, returned data, and race-free handle):**

- **Linux (< 6.5):** Level `SOL_SOCKET`; option `SO_PEERCRED`; returns `struct ucred` (`pid`, `uid`, `gid`); **no** race-free process handle (`pid` is numeric).
- **Linux (6.5+):** Level `SOL_SOCKET`; options `SO_PEERCRED` + `SO_PEERPIDFD`; returns `struct ucred` + `pidfd` (`int`, `O_CLOEXEC`); **yes**, `pidfd` pins `struct pid` (though it does not freeze executable identity across `exec(2)`).
- **macOS (Darwin):** Level `SOL_LOCAL`; options `LOCAL_PEERCRED`, `LOCAL_PEERPID`, `LOCAL_PEERTOKEN`; returns `struct xucred`, `pid_t`, `audit_token_t`; **yes**, `audit_token_t`.
- **FreeBSD:** Level `SOL_LOCAL`; option `LOCAL_PEERCRED` returns `struct xucred` (`cr_version`, `cr_uid`, `cr_ngroups`, `cr_groups`, `cr_pid`), whereas `getpeereid(3)` returns only effective `euid` and `egid`; **no** race-free process handle (`cr_pid` is numeric).

### 3.4 Container and Namespace Nuances

When an AI agent runs inside a container and communicates with a host-side supervisor via a bind-mounted Unix domain socket, kernel namespaces transform `SO_PEERCRED` results in ways that frequently surprise application code:

1. **PID namespace translation (`pid == 0`):** The Linux kernel translates the peer's internal `struct pid` into the **reader's** PID namespace. If the peer runs in a PID namespace that has no representation in the reader's PID namespace (for example, a container querying a host daemon, or two sibling containers with separate PID namespaces), `SO_PEERCRED` returns **`pid == 0`** (**Verified**). Conversely, a host supervisor in the root PID namespace *can* see a container process's host-translated PID—which will differ from the PID the container sees for itself (`1` inside the container vs. `48219` on the host). Any code that blindly assumes `pid > 0` (such as casting directly to a non-zero integer type) or matches container-reported PIDs against host `SO_PEERCRED.pid` will fail (**Inference**).
2. **User namespace UID/GID translation (`overflowuid`):** When credentials cross a user namespace boundary, UIDs and GIDs are translated according to the receiving process's `/proc/<pid>/uid_map` and `gid_map`. If the peer's UID has no mapping in the receiver's user namespace, the kernel converts it to the **configurable** overflow UID/GID—defaulting to **`65534`** via `/proc/sys/kernel/overflowuid` and `/proc/sys/kernel/overflowgid` (**Verified**, [`user_namespaces(7)`](https://man7.org/linux/man-pages/man7/user_namespaces.7.html)). Do not hardcode `65534` as the sole unmapped sentinel: treat `65534` as the default overflow ID, read the host's configured `overflowuid`/`overflowgid` if rejecting overflow explicitly, and **require an unambiguous, explicitly allowlisted UID mapping** wherever UID equality grants access (**Inference**).
3. **The `docker.sock` privilege-collapse lesson:** Bind-mounting a privileged host Unix domain socket into a container effectively dissolves the container boundary. Docker's own security documentation warns that access to `/var/run/docker.sock` (or membership in the `docker` group) grants **root-equivalent privileges** on the host, because any caller who can write to the socket can instruct the daemon to mount the host filesystem or launch a privileged container (**Verified**, [Docker Engine Security](https://docs.docker.com/engine/security/)). The exact same principle applies to an AI agent supervisor socket: if a sandboxed tool container mounts the host supervisor's control socket, the sandbox can escape via whatever host actions the supervisor exposes (**Inference**).

---

## 4. Runtime Reality Check: Node.js, Go, Python, and Rust

One of the sharpest gaps between security theory and production AI agent systems is **language runtime support**. Many agent harnesses and supervisors are written in TypeScript/Node.js, Python, Go, or Rust—and their standard libraries differ dramatically in whether they expose kernel peer credentials.

**Runtime support overview:**

- **Node.js (libuv):** **No** built-in `SO_PEERCRED`, `SO_PEERPIDFD`, or macOS `LOCAL_PEER*` support on `net.Socket` or `uv_pipe_t`. Neither `net.Socket` nor the public Node-API surface exposes the underlying `uv_pipe_t` or OS descriptor; calling libuv's `uv_fileno()` requires reaching into unsupported Node.js internals. Practical path: terminate the UDS in a Go/Rust front-end proxy, or pair a `0700` parent directory with capability tokens and OS isolation.
- **Go:** **Yes** across Linux (`unix.GetsockoptUcred`, `unix.GetsockoptInt` with `unix.SO_PEERPIDFD`) and macOS/FreeBSD (`unix.GetsockoptXucred`). Practical path: `UnixConn.SyscallConn().Control(...)` — pure Go, zero CGO.
- **Python 3 (CPython):** **Yes on Linux** (`socket.SO_PEERCRED` exported when defined by system headers); `SO_PEERPIDFD` is **not exported** in `socket` (use the platform constant); on macOS/FreeBSD CPython **conditionally exports `socket.LOCAL_PEERCRED`** where platform headers define it, while `LOCAL_PEERPID`/`LOCAL_PEERTOKEN` are not built-in constants. Practical path on Linux: `conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("iII"))`.
- **Rust (`std` vs. Tokio):** **`std`** `UnixStream::peer_cred()` is **nightly-only** (`#42839`); **Tokio** `UnixStream::peer_cred()` is **stable** on Linux, macOS, and BSDs (`UCred`), with `SO_PEERPIDFD` available via `rustix`/`libc` `getsockopt`. Practical path: use `tokio::net::UnixStream::peer_cred()` or `nix`/`rustix` on stable Rust.

### 4.1 Node.js and libuv

Neither Node.js core (`net.Socket`) nor its underlying I/O library (`libuv`'s `uv_pipe_t`) exposes a built-in API to query `SO_PEERCRED` (**Verified**, [Node.js `net` API](https://nodejs.org/api/net.html); [Node.js Issue #7627](https://github.com/nodejs/node/issues/7627); [libuv `pipe.rst`](https://github.com/libuv/libuv/blob/v1.x/docs/src/pipe.rst)). Note the distinction between **libuv's C API** (`uv_fileno()`, which extracts the OS descriptor from a `uv_handle_t*`) and the **public Node-API (N-API) surface**: public Node-API does not expose `net.Socket`'s private `_handle` or underlying `uv_pipe_t*`, so reaching `uv_fileno()` from a Node.js addon requires relying on unsupported Node.js internals that can break across releases (**Verified**). A Node.js supervisor that needs strong UDS access control therefore has two supported choices:

1. Terminate the UDS in a thin Go or Rust front-end/proxy that validates `SO_PEERCRED`/`SO_PEERPIDFD` and forwards authenticated metadata.
2. Combine a validated `0700` parent directory + `0600` socket with **per-capability bearer tokens** and OS/sandbox isolation for untrusted tools (Section 5)—which is required anyway whenever the supervisor must distinguish trusted agent logic from untrusted tool subprocesses (**Inference**).

### 4.2 Go

Go has first-class, zero-CGO support via `net.UnixConn.SyscallConn()` and `golang.org/x/sys/unix`, including `GetsockoptUcred`, the platform constant `unix.SO_PEERPIDFD` (whose numeric value is architecture-dependent—for example, `77` / `0x4d` on `asm-generic` Linux architectures such as `x86_64` and `arm64`), and `GetsockoptXucred` for Darwin/FreeBSD (**Verified**, [`golang.org/x/sys/unix`](https://pkg.go.dev/golang.org/x/sys/unix)):

```go
// Linux example: extract SO_PEERCRED (and SO_PEERPIDFD on Linux 6.5+).
// Ownership: if err == nil and pidfd >= 0, the caller owns pidfd and must
// close it with unix.Close(pidfd) when done.
func peerCred(conn *net.UnixConn, requirePidfd bool) (*unix.Ucred, int, error) {
	raw, err := conn.SyscallConn()
	if err != nil {
		return nil, -1, err
	}
	var (
		ucred   *unix.Ucred
		pidfd   = -1
		ctrlErr error
	)
	if err := raw.Control(func(fd uintptr) {
		ucred, ctrlErr = unix.GetsockoptUcred(int(fd), unix.SOL_SOCKET, unix.SO_PEERCRED)
		if ctrlErr != nil {
			return
		}
		pfd, err := unix.GetsockoptInt(int(fd), unix.SOL_SOCKET, unix.SO_PEERPIDFD)
		if err != nil {
			// ENOPROTOOPT means the kernel lacks SO_PEERPIDFD (< 6.5).
			// Fail closed when policy requires a pidfd, and always surface
			// operational errors such as EMFILE or ENFILE.
			if requirePidfd || !errors.Is(err, unix.ENOPROTOOPT) {
				ctrlErr = fmt.Errorf("SO_PEERPIDFD: %w", err)
			}
			return
		}
		pidfd = pfd
	}); err != nil {
		if pidfd >= 0 {
			_ = unix.Close(pidfd)
		}
		return nil, -1, err
	}
	if ctrlErr != nil {
		if pidfd >= 0 {
			_ = unix.Close(pidfd)
		}
		return nil, -1, ctrlErr
	}
	return ucred, pidfd, nil
}
```

### 4.3 Python

CPython conditionally exports `socket.SO_PEERCRED` (Linux) and `socket.LOCAL_PEERCRED` (macOS/BSD) whenever the platform headers define them (`ADD_INT_MACRO` in `Modules/socketmodule.c`), while `SO_PEERPIDFD`, `LOCAL_PEERPID`, and `LOCAL_PEERTOKEN` are not currently exported in CPython's `socket` module (**Verified**, [CPython `Modules/socketmodule.c`](https://github.com/python/cpython/blob/main/Modules/socketmodule.c); [Python `socket` docs](https://docs.python.org/3/library/socket.html)).

```python
import socket
import struct

def get_linux_peercred(conn: socket.socket) -> tuple[int, int, int]:
    # struct ucred { pid_t pid; uid_t uid; gid_t gid; } -> 3 signed/unsigned 32-bit ints
    raw = conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("iII"))
    pid, uid, gid = struct.unpack("iII", raw)
    return pid, uid, gid
```

Note the format string `"iII"`: `pid_t` is signed 32-bit (`i`), while `uid_t` and `gid_t` are unsigned 32-bit (`I`) on Linux; using `"3i"` misrepresents high UIDs above `2^31 - 1` (such as some container/systemd dynamic UIDs) as negative numbers (**Inference**).

### 4.4 Rust

In Rust, `std::os::unix::net::UnixStream::peer_cred()` is still a **nightly-only experimental API** gated behind `#![feature(peer_credentials_unix_socket)]` (**Verified**, [Rust `std` docs](https://doc.rust-lang.org/std/os/unix/net/struct.UnixStream.html#method.peer_cred); [Rust issue #42839](https://github.com/rust-lang/rust/issues/42839)). By contrast, **Tokio** exposes a **stable**, synchronous `tokio::net::UnixStream::peer_cred()` across Linux, macOS, and BSDs (**Verified**, [Tokio `UnixStream::peer_cred`](https://docs.rs/tokio/latest/tokio/net/struct.UnixStream.html#method.peer_cred)):

```rust
use tokio::net::UnixStream;

fn verify_peer(stream: &UnixStream, expected_uid: u32) -> std::io::Result<bool> {
    let cred = stream.peer_cred()?; // synchronous kernel getsockopt()
    Ok(cred.uid() == expected_uid)
}
```

---

## 5. Beyond UID Identity: Scoped Capabilities for AI Agent Supervisors

Even if your supervisor runs on Linux 6.5+, uses a `0700` parent directory, verifies `SO_PEERCRED` + `SO_PEERPIDFD`, and rejects `pid == 0` and unmapped/overflow UIDs, **UID equality still fails the core AI agent threat model**: a prompt-injected shell command or malicious MCP server spawned by the agent runs as the **exact same UID** (**Inference**).

Closing that gap requires moving from *ambient OS identity* to **explicit, least-privilege capabilities**. Four complementary patterns work well in production agent supervisors.

### 5.1 Split Sockets by Privilege Tier and OS Principal

Do not multiplex low-risk telemetry and high-risk lifecycle mutations onto a single socket. Split the control plane into at least two endpoints:

- **Observation / telemetry socket** (e.g., `/run/agent-supervisor/readonly.sock`): read-only health checks, liveness heartbeats, and sanitized metrics.
- **Privileged control socket** (e.g., `/run/agent-supervisor/admin.sock`): runtime restarts, config reloads, session kills, and credential rotation.

Where the deployment allows, run the supervisor under a **separate OS user** (`agent-supervisor`) from the agent worker (`agent-worker`) and tool sandbox (`agent-sandbox`):

- **Single-user admin endpoint:** place `admin.sock` (`0600`) inside a `0700` directory owned by `agent-supervisor` (reachable only by `agent-supervisor`).
- **Group-admin endpoint:** if a dedicated admin group (`agent-admins`) must connect to `admin.sock`, set the parent directory to `0750` (owned by `agent-supervisor:agent-admins`) so group members have `+x` traversal, and set the socket inode to `0660` (`0700` on the parent directory would block group members even if the socket were `0660`).
- **Worker / telemetry endpoint:** use a separate `0750` directory and `0660` socket for narrower worker or read-only telemetry groups (**Inference**).

That OS boundary turns same-UID subprocess compromise into a true cross-UID boundary that kernel permissions and `SO_PEERCRED` *can* enforce.

### 5.2 Per-Capability Tokens Over UDS (Eliminating Ambient Authority)

When the supervisor and agent harness share an OS user (common on developer laptops and single-user workstations), eliminate ambient authority by requiring an **explicit per-request capability token** on every UDS message:

```text
  Supervisor generates 256-bit random token T_s bound to:
    - session_id: "sess_abc"
    - scopes:     ["session:release", "heartbeat:write"]
    - expires_at: 2026-12-12T04:00:00Z

  Request over UDS:
    { "op": "session:release", "session_id": "sess_abc", "token": "<T_s>" }

  Supervisor verifies:
    1. Kernel peer UID == expected_uid (when runtime supports SO_PEERCRED)
    2. Constant-time token lookup -> valid, non-expired, bound to session_id
    3. Requested op is in token's allowed scopes (fail-closed)
```

**Explicit isolation prerequisite (same-UID boundary limit):** Environment scrubbing and close-on-exec limit **accidental inheritance** by well-behaved child processes, and a `0600` token file on disk **cannot** separate mutually untrusted processes running under the same owning UID. Under Linux, any adversarial process sharing the same UID can open `0600` files owned by that UID, and—unless blocked by kernel controls such as `ptrace_scope` (Yama) or non-dumpable process state (`PR_SET_DUMPABLE(0)`)—may inspect `/proc/<pid>/environ`, `/proc/<pid>/fd`, or attach via [`ptrace(2)`](https://man7.org/linux/man-pages/man2/ptrace.2.html) (**Verified**, [`ptrace(2)`](https://man7.org/linux/man-pages/man2/ptrace.2.html)). Therefore:

1. **Enforce an isolation boundary for untrusted tools:** Run untrusted shell commands, third-party skills, and MCP servers under a **separate OS UID, user namespace, or sandbox/container** that cannot read the trusted harness's files, `/proc` entries, or descriptors. Without that OS/sandbox boundary, same-UID tokens and FDs defend against accidental leaks and confused-deputy helpers, not adversarial arbitrary code execution (**Inference**).
2. **Scrub the environment** (`env` allowlist) before spawning any shell tool, skill, or MCP server, stripping all supervisor/control tokens so they are never accidentally inherited via `environ` (**Inference**).
3. **Avoid leaving tokens in `env` or persistent files:** Prefer delivering the token over a private close-on-exec pipe or `memfd` directly into the trusted harness's memory (or, if a file must be used during handoff under an isolated harness UID, unlink it immediately after read) so `/proc/<agent_pid>/environ` and the filesystem do not retain it (**Inference**).
4. **Bind tokens to minimal scopes and short lifetimes** (or HMAC-derive per-session tokens from a supervisor master secret held only in the supervisor's memory).

### 5.3 Pre-Connected `socketpair()` and `SCM_RIGHTS` FD Passing

For child workers spawned directly by the supervisor, you can eliminate filesystem discovery and bearer tokens by using **object-capability file descriptors** (subject to the same isolation prerequisite in Section 5.2 if untrusted tools run as children):

1. Before `fork()`/`exec()`, the supervisor calls `socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, sv)`. Here `SOCK_CLOEXEC` is a **socket-creation flag** that atomically sets the per-descriptor `FD_CLOEXEC` flag on both `sv[0]` and `sv[1]` so neither leaks across unrelated `exec(2)` calls (**Verified**, [`socket(2)`](https://man7.org/linux/man-pages/man2/socket.2.html)).
2. The supervisor registers `sv[0]` in its event loop with a fixed capability table (for example, *"this FD may only call `session:release` for `sess_abc`"*).
3. To hand `sv[1]` to a trusted agent harness:
   - **Across `fork()`/`exec()`:** clear the per-descriptor `FD_CLOEXEC` flag (`fcntl(sv[1], F_SETFD, 0)`) *only* in the child right before `exec()`, and have the trusted harness re-apply `fcntl(fd, F_SETFD, FD_CLOEXEC)` immediately on startup before spawning any tool subprocesses (checking the return value and aborting/closing `fd` on failure).
   - **Dynamically via `SCM_RIGHTS`:** pass `sv[1]` as ancillary data per [`unix(7)`](https://man7.org/linux/man-pages/man7/unix.7.html), and on the receiving side call [`recvmsg(2)`](https://man7.org/linux/man-pages/man2/recvmsg.2.html) with **`MSG_CMSG_CLOEXEC`** so the kernel atomically sets the per-descriptor `FD_CLOEXEC` flag on every *received* descriptor (**Verified**, [`recvmsg(2)`](https://man7.org/linux/man-pages/man2/recvmsg.2.html)). If a platform lacks `MSG_CMSG_CLOEXEC` and you must fall back to calling `fcntl(fd, F_SETFD, FD_CLOEXEC)` after `recvmsg()`, that fallback is **non-atomic**: another thread spawning a child in the window between `recvmsg()` and `fcntl()` can inherit the descriptor. Prefer requiring an atomic receive facility (`MSG_CMSG_CLOEXEC`), or strictly serialize the fallback against child-process creation; in either case, check the `fcntl()` result and **close the received descriptor immediately on failure** before exposing it as a capability. Do not confuse the socket-creation flag `SOCK_CLOEXEC` ([`socket(2)`](https://man7.org/linux/man-pages/man2/socket.2.html)) with the per-descriptor `FD_CLOEXEC` flag applied to received descriptors (**Inference**).

Because `sv[1]` has no filesystem path, no other OS principal—and no tool child spawned after `FD_CLOEXEC` is set (and isolated from the harness's `/proc/<pid>/fd`)—can open or inherit it (**Inference**).

### 5.4 Explicit Authorization Matrix and Fail-Closed Dispatch

Regardless of whether identity comes from a `socketpair` binding, a capability token, or `SO_PEERCRED`, the supervisor's RPC dispatcher must enforce a **fail-closed authorization matrix**:

- **`health:ping`:** Telemetry Tier = **Allow**; Agent Session Scope = **Allow**; Owner / Admin Scope = **Allow**. Return no secrets or internal paths in the response.
- **`session:release`:** Telemetry Tier = **Deny**; Agent Session Scope = **Allow (own `session_id` only)**; Owner / Admin Scope = **Allow**. Reject cross-session release attempts.
- **`session:status`:** Telemetry Tier = **Deny**; Agent Session Scope = **Allow (own `session_id` only)**; Owner / Admin Scope = **Allow**. Never leak peer session context.
- **`runtime:restart`:** Telemetry Tier = **Deny**; Agent Session Scope = **Deny**; Owner / Admin Scope = **Allow**. Requires explicit admin capability.
- **`config:update`:** Telemetry Tier = **Deny**; Agent Session Scope = **Deny**; Owner / Admin Scope = **Allow**. Audit-log old/new hash and caller identity.
- **Unknown or malformed `op`:** Telemetry Tier = **Deny**; Agent Session Scope = **Deny**; Owner / Admin Scope = **Deny**. Fail closed and log the rejected peer and operation.

Every privileged operation should emit a structured audit log recording timestamp, peer UID/PID (when available), token/capability ID (never the raw token value), requested operation, target resource, and allow/deny decision (**Inference**).

---

## 6. Architecture Checklist and Verification Tests

### 6.1 Production Engineering Checklist

- [ ] **Private parent directory:** Bind all filesystem `AF_UNIX` sockets inside a dedicated `0700` (single-user) or `0750` (dedicated group) directory under a trusted ancestor; open with `O_RDONLY | O_DIRECTORY | O_NOFOLLOW` and verify ownership and mode with `fstat()` before `bind()`.
- [ ] **Checked startup and activation:** Check both `bind()` and `chmod()` return values and abort startup on failure; never bind inside `/tmp` directly and tighten permissions afterward. If using `systemd.socket`, explicitly set `DirectoryMode=` and `SocketMode=0600` (or `0660` for group sockets), verify pre-existing parent directories, and ensure parent ownership/traversal matches each intended non-root caller.
- [ ] **No unauthenticated abstract sockets:** Do not use Linux `\0name` abstract sockets as a substitute for filesystem permissions.
- [ ] **Verify kernel peer credentials where supported:** Check `SO_PEERCRED` (and `SO_PEERPIDFD` on Linux 6.5+, failing closed on error when policy requires a `pidfd` and closing the returned fd on teardown) or macOS `LOCAL_PEERCRED`/`LOCAL_PEERTOKEN`; require an unambiguous mapped UID (never match `overflowuid`, default `65534`) and handle `pid == 0` safely when containers are involved.
- [ ] **Never bind-mount an admin supervisor socket into a tool sandbox:** Treat mounting a host control socket into a container with the same caution as mounting `/var/run/docker.sock`.
- [ ] **Isolate untrusted tools and eliminate ambient authority:** Isolate untrusted tools under a separate OS UID/sandbox so they cannot read harness secrets or descriptors; pair with scoped capability tokens (scrubbed from child `env`) or pre-connected `socketpair()`/`SCM_RIGHTS` FDs with `FD_CLOEXEC` / `MSG_CMSG_CLOEXEC`.
- [ ] **Fail closed on every verb:** Reject unknown commands, cross-session IDs, and expired or over-scoped tokens; audit-log all privileged attempts and denials.

### 6.2 Verification Test Matrix (Positive and Negative Controls)

Security controls that are only inspected by eye routinely regress—for example, a systemd unit edit that drops `SocketMode=0600`, or a helper wrapper that accidentally forwards `process.env` to a shell tool. Automated integration tests should pair **positive controls** (injecting a known-bad caller, credential failure, or malformed command to verify the access-control check actively rejects it) with **negative controls** (known-good authorized callers to verify no false alarms or operational breakage), covering both **credential isolation** and **fail-closed command dispatch**:

- **Unauthorized OS UID (Positive control):** Secondary unprivileged OS user attempts `connect()` to the supervisor socket. Expected: kernel rejects with `EACCES` at the parent directory or socket inode.
- **Permissive mode regression (Positive control):** Startup self-check inspects a deliberately `0755` parent directory or `0666` socket. Expected: supervisor refuses to start or flags a security assertion failure.
- **Missing or invalid token (Positive control):** Same-UID process connects to the UDS and sends `session:release` without a token or with a forged token. Expected: supervisor rejects with `401`/`EPERM` and writes a denial audit entry.
- **Scope escalation and unknown/malformed `op` (Positive control):** Valid `session_a` token attempts `runtime:restart`, `session:release` for `session_b`, or an unknown/malformed `op`. Expected: supervisor fails closed (`403`/`400`) and logs the rejected peer and operation.
- **Credential and descriptor isolation (Positive control):** Agent spawns an untrusted tool subprocess (under its isolated UID/sandbox, with scrubbed `env` and `FD_CLOEXEC` on harness FDs) that dumps `env`, probes `/proc` and any token path, scans inherited FDs, and calls the supervisor socket. Expected: no supervisor token in `env`, no accessible token file or inherited control FD, and ambient UDS call is rejected.
- **Namespace boundary and `pidfd` failure (Positive control):** Unit/integration test feeds `ucred{pid: 0, uid: overflowuid}` into the peer-auth validator, and simulates a `SO_PEERPIDFD` error (`ENOPROTOOPT` or `EMFILE`) when policy requires a `pidfd`. Expected: validator rejects cleanly without panic, descriptor leak, or privilege fallback.
- **Authorized session call (Negative control):** Authorized agent thread presents a valid `session_a` token (or pre-bound `socketpair` FD) for `session:release` on `session_a`. Expected: request succeeds (`ok: true`) with a structured audit log.
- **Authorized telemetry check (Negative control):** Monitoring probe queries the read-only telemetry socket for `health:ping`. Expected: returns health payload without requiring admin capability.

---

## References

1. Linux Programmer's Manual — **`unix(7)`** (UNIX domain sockets, permissions, abstract namespace, `SO_PEERCRED`, `SCM_RIGHTS`), **`socket(2)`** (`SOCK_CLOEXEC`), and **`recvmsg(2)`** (`MSG_CMSG_CLOEXEC`): https://man7.org/linux/man-pages/man7/unix.7.html , https://man7.org/linux/man-pages/man2/socket.2.html , and https://man7.org/linux/man-pages/man2/recvmsg.2.html
2. Linux Kernel Git — **Commit `7b26952a91cf`** (*"net: core: add getsockopt SO_PEERPIDFD"*, Linux 6.5): https://git.kernel.org/pub/scm/linux/kernel/git/torvalds/linux.git/commit/?id=7b26952a91cf65ff1cc867a2382a8964d8c0ee7d
3. Linux Programmer's Manual — **`pidfd_open(2)`** (PID file descriptors and PID-reuse semantics): https://man7.org/linux/man-pages/man2/pidfd_open.2.html
4. Linux Programmer's Manual — **`network_namespaces(7)`** (abstract UNIX domain socket namespace isolation): https://man7.org/linux/man-pages/man7/network_namespaces.7.html
5. Linux Programmer's Manual — **`user_namespaces(7)`** (UID/GID mapping, `overflowuid`, `SCM_CREDENTIALS` translation): https://man7.org/linux/man-pages/man7/user_namespaces.7.html
6. Linux Programmer's Manual — **`systemd.socket(5)`** (`SocketMode=`, `DirectoryMode=`, `SocketUser=`, `SocketGroup=` defaults and scope): https://man7.org/linux/man-pages/man5/systemd.socket.5.html
7. Linux Programmer's Manual — **`ptrace(2)`** (same-UID process inspection and Yama `ptrace_scope`): https://man7.org/linux/man-pages/man2/ptrace.2.html
8. The Open Group Base Specifications (POSIX.1) — **`connect()`**: https://pubs.opengroup.org/onlinepubs/9699919799/functions/connect.html
9. FreeBSD Manual Pages — **`unix(4)`** (`LOCAL_PEERCRED`, `struct xucred`) and **`getpeereid(3)`** (effective UID/GID wrapper): https://man.freebsd.org/cgi/man.cgi?query=unix&sektion=4 and https://man.freebsd.org/cgi/man.cgi?query=getpeereid&sektion=3
10. Docker Engine Documentation — **Docker Engine Security** (Docker daemon attack surface and `docker.sock` / `docker` group root equivalence): https://docs.docker.com/engine/security/
11. Node.js Documentation — **`net` API** (`server.listen` IPC `readableAll`/`writableAll` options): https://nodejs.org/api/net.html
12. Node.js GitHub — **Issue #7627** (*"Get native handle from net.Socket"* / `SO_PEERCRED` discussion): https://github.com/nodejs/node/issues/7627
13. libuv Documentation — **`pipe.rst`** (`uv_pipe_t` Pipe handle API): https://github.com/libuv/libuv/blob/v1.x/docs/src/pipe.rst
14. Go Package Documentation — **`golang.org/x/sys/unix`** (`GetsockoptUcred`, `SO_PEERPIDFD`, `GetsockoptXucred`): https://pkg.go.dev/golang.org/x/sys/unix
15. CPython Source — **`Modules/socketmodule.c`** (`SO_PEERCRED` and `LOCAL_PEERCRED` conditional exports) and Python `socket` documentation: https://github.com/python/cpython/blob/main/Modules/socketmodule.c and https://docs.python.org/3/library/socket.html
16. Rust Standard Library Documentation — **`std::os::unix::net::UnixStream::peer_cred`** (nightly-only `#![feature(peer_credentials_unix_socket)]`) and Tracking Issue #42839: https://doc.rust-lang.org/std/os/unix/net/struct.UnixStream.html#method.peer_cred and https://github.com/rust-lang/rust/issues/42839
17. Tokio Documentation — **`tokio::net::UnixStream::peer_cred`** (stable synchronous peer credentials API): https://docs.rs/tokio/latest/tokio/net/struct.UnixStream.html#method.peer_cred
