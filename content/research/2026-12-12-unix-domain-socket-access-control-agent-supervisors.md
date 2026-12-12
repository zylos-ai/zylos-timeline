---
date: "2026-12-12"
title: "Unix Domain Socket Access Control for Local AI Agent Supervisors: From Ambient File Permissions to Peer Credentials and Scoped Capabilities"
description: "A systems-level security analysis of Unix domain socket (AF_UNIX) access control in local AI agent runtimes—covering filesystem permission pitfalls, bind/chmod TOCTOU races, abstract namespaces, Linux SO_PEERCRED/SO_PEERPIDFD and macOS LOCAL_PEER* credentials, container namespace translation, Node.js/Go/Python/Rust runtime support, and capability-scoped supervisor architectures."
tags: ["research", "security", "ipc", "unix-sockets", "ai-agents", "architecture", "linux", "capabilities"]
---

## Executive Summary

Local AI agent architectures increasingly rely on Unix domain sockets (`AF_UNIX`) as the control plane between an agent runtime, its supervisor daemon, local dashboards, and tool brokers. Moving a control API off `127.0.0.1` onto a Unix domain socket eliminates TCP port collisions and browser-based SSRF/DNS-rebinding vectors, which often creates a dangerous sense of safety: engineers treat "local UDS" as synonymous with "trusted caller" (**Inference**).

In an autonomous AI agent runtime, that assumption breaks down immediately. Unlike a traditional web service that executes only trusted first-party code, an agent runtime routinely spawns shell commands, third-party skills, build scripts, and Model Context Protocol (MCP) servers—frequently under the **exact same OS user ID (UID)** as the agent itself. If the supervisor's control socket relies solely on ambient filesystem permissions (`0600`) or even kernel UID equality (`SO_PEERCRED`), any prompt-injected shell command or compromised tool subprocess inherits full administrative authority over the supervisor (**Inference**).

- **Filesystem permissions are necessary, non-portable, and race-prone.** Linux enforces write permission on the socket file during `connect(2)`, whereas POSIX notes `EACCES` as optional and older BSD implementations ignore socket inode permissions (**Verified**, [`unix(7)`](https://man7.org/linux/man-pages/man7/unix.7.html)). Always place sockets inside a `0700`/`0750` parent directory, avoid `bind()` followed by `chmod()` races, and never rely on Linux abstract namespace sockets for access control.
- **Kernel peer credentials identify the connecting OS principal, not the logical scope.** Linux `SO_PEERCRED` captures `(pid, uid, gid)` at connection time, but inspecting `/proc/<pid>` asynchronously is vulnerable to PID-reuse races; Linux 6.5 introduced `SO_PEERPIDFD` to close that race with a process file descriptor (**Verified**, [Linux commit `7b26952a91cf`](https://git.kernel.org/pub/scm/linux/kernel/git/torvalds/linux.git/commit/?id=7b26952a91cf65ff1cc867a2382a8964d8c0ee7d)). Across containers, `SO_PEERCRED` returns `pid = 0` for unmappable PID namespaces and maps unknown UIDs to `overflowuid` (`65534`).
- **Runtime support is uneven.** Go (`golang.org/x/sys/unix`), Python (`socket.SO_PEERCRED`), and Rust's Tokio (`tokio::net::UnixStream::peer_cred`) support peer credentials out of the box, whereas Node.js `net.Socket` and libuv (`uv_pipe_t`) do not expose `SO_PEERCRED` natively, and Rust's `std::os::unix::net::UnixStream::peer_cred` remains nightly-only (**Verified**).
- **Same-UID agent supervisors require capability scoping, not just identity checks.** Defense in depth combines privilege-tiered sockets, environment-scrubbed per-capability tokens, `socketpair(2)` / `SCM_RIGHTS` descriptor passing for child workers, and a fail-closed command authorization matrix (**Inference**).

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

Moving the supervisor's IPC endpoint from `http://127.0.0.1:8080` to `/run/agent/supervisor.sock` eliminates remote network exposure and browser-based cross-origin attacks. However, it leaves an **ambient-authority confused deputy** wide open (**Inference**):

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

- **`systemd.socket(5)` defaults are permissive:** In a systemd socket unit, `SocketMode=` defaults to **`0666`** and `DirectoryMode=` defaults to **`0755`** unless explicitly overridden (**Verified**, [`systemd.socket(5)`](https://man7.org/linux/man-pages/man5/systemd.socket.5.html)). A supervisor socket unit that omits `SocketMode=0600` and `DirectoryMode=0700` silently exposes the control socket to every local user on the machine.
- **Node.js IPC server options:** `net.Server.listen()` accepts `readableAll` and `writableAll` booleans for IPC servers (both default to `false`); setting either to `true` intentionally widens socket permissions to all local users (**Verified**, [Node.js `net` API](https://nodejs.org/api/net.html)).

### 2.2 The `bind()` + `chmod()` TOCTOU Race Window

A classic Unix daemon bug looks like this:

```c
// VULNERABLE: race window between bind() and chmod()
bind(fd, (struct sockaddr *)&addr, sizeof(addr));
chmod(addr.sun_path, 0600);
listen(fd, 16);
```

When `bind(2)` creates the socket file in a shared directory (such as `/tmp` or `/var/run`), its initial permissions are derived from `0777 & ~umask` (commonly `0755` under a default `0022` umask). Even though `chmod(0600)` runs microseconds later—and even before `listen(2)` completes in some scheduling interleavings—an unprivileged local attacker polling the directory can race the window, or exploit a predictable path in a sticky directory.

Three clean patterns eliminate the `bind()`/`chmod()` race:

1. **Private `0700` parent directory created before `bind()` (recommended):** Create `/run/agent-supervisor/` (or `$XDG_RUNTIME_DIR/agent-supervisor/`) with `mkdir(..., 0700)` and verify ownership and mode (`fstat` / `lstat` with `O_NOFOLLOW`) before binding `/run/agent-supervisor/control.sock`. Because no unauthorized user can traverse the parent directory at any point, the socket is never reachable during creation (**Inference**).
2. **Pre-bound socket via `systemd` socket activation:** Let `systemd` create the directory (`DirectoryMode=0700`), bind the socket (`SocketMode=0600`, `SocketUser=`, `SocketGroup=`), and pass the already-bound listening descriptor to the supervisor (**Verified**, [`systemd.socket(5)`](https://man7.org/linux/man-pages/man5/systemd.socket.5.html)).
3. **Narrow `umask` around `bind()` (single-threaded startup only):** Calling `umask(0077)` before `bind()` creates the socket with `0700` atomically. However, `umask` is **process-wide**; toggling it in a multi-threaded runtime (Go goroutines, Node.js libuv threadpool, Rust async workers) creates races with concurrent file creations elsewhere in the process (**Inference**). Prefer a `0700` parent directory.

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

Calling `getsockopt(fd, SOL_SOCKET, SO_PEERPIDFD, &pidfd, &len)` returns a **process file descriptor (`pidfd`)** with `O_CLOEXEC` set, pinned directly to the kernel's internal `struct pid` of the peer that called `connect(2)` (**Verified**). Unlike a numeric PID:

- A `pidfd` cannot silently retarget a recycled process; if the original peer exits, the `pidfd` remains bound to that dead process instance (and becomes readable via `poll`/`epoll` on exit) until closed (**Verified**, [`pidfd_open(2)`](https://man7.org/linux/man-pages/man2/pidfd_open.2.html)).
- On Linux 6.5+ kernels, a supervisor can retrieve both `SO_PEERCRED` (for `uid`/`gid`) and `SO_PEERPIDFD` (to stably identify the peer process lifecycle or verify it before closing the `pidfd`). Remember to close the returned `pidfd` on connection teardown to avoid leaking file descriptors (**Inference**).

### 3.3 macOS and BSD Equivalents

`SO_PEERCRED` is Linux-specific. Cross-platform agent supervisors that run on developer Macs or BSD hosts must handle OS-native peer credential APIs:

- **FreeBSD (`unix(4)`):** Queries `getsockopt(fd, SOL_LOCAL, LOCAL_PEERCRED, &xucred, &len)` on `SOCK_STREAM` or `SOCK_SEQPACKET` sockets, populating `struct xucred` (`cr_version`, `cr_uid`, `cr_ngroups`, `cr_groups`, and `cr_pid` on modern FreeBSD). Callers should verify `cr_version == XUCRED_VERSION`. The portable library wrapper `getpeereid(3)` is implemented on top of `LOCAL_PEERCRED` (**Verified**, [FreeBSD `unix(4)`](https://man.freebsd.org/cgi/man.cgi?query=unix&sektion=4)).
- **macOS / Darwin (`<sys/un.h>`, level `SOL_LOCAL`):** Exposes a family of `LOCAL_PEER*` socket options:
  - `LOCAL_PEERCRED` (`0x001`): `struct xucred` (effective UID and group list; also backs `getpeereid(3)`).
  - `LOCAL_PEERPID` (`0x002`) and `LOCAL_PEEREPID` (`0x003`): peer `pid_t` and effective `pid_t`.
  - `LOCAL_PEERUUID` (`0x004`) / `LOCAL_PEEREUUID` (`0x005`): process UUID.
  - `LOCAL_PEERTOKEN` (`0x006`): returns an **`audit_token_t`**—the macOS security primitive that avoids PID-reuse races and can be passed directly into macOS code-signing APIs (`SecCodeCopyGuestWithAttributes` / `kSecGuestAttributeAudit`) to verify the peer's code signature and team ID (**Verified** via Darwin `<sys/un.h>`).

| Platform | Socket Level | Option(s) | Data Returned | Race-Free Process Handle |
| --- | --- | --- | --- | --- |
| **Linux (< 6.5)** | `SOL_SOCKET` | `SO_PEERCRED` | `struct ucred` (`pid`, `uid`, `gid`) | No (`pid` is numeric) |
| **Linux (6.5+)** | `SOL_SOCKET` | `SO_PEERCRED` + `SO_PEERPIDFD` | `struct ucred` + `pidfd` (`int`, `O_CLOEXEC`) | Yes (`pidfd`) |
| **macOS (Darwin)** | `SOL_LOCAL` | `LOCAL_PEERCRED`, `LOCAL_PEERPID`, `LOCAL_PEERTOKEN` | `struct xucred`, `pid_t`, `audit_token_t` | Yes (`audit_token_t`) |
| **FreeBSD** | `SOL_LOCAL` | `LOCAL_PEERCRED` (or `getpeereid(3)`) | `struct xucred` (`uid`, `groups`, `pid`) | No (`pid` is numeric) |

### 3.4 Container and Namespace Nuances

When an AI agent runs inside a container and communicates with a host-side supervisor via a bind-mounted Unix domain socket, kernel namespaces transform `SO_PEERCRED` results in ways that frequently surprise application code:

1. **PID namespace translation (`pid == 0`):** The Linux kernel translates the peer's internal `struct pid` into the **reader's** PID namespace. If the peer runs in a PID namespace that has no representation in the reader's PID namespace (for example, a container querying a host daemon, or two sibling containers with separate PID namespaces), `SO_PEERCRED` returns **`pid == 0`** (**Verified**). Conversely, a host supervisor in the root PID namespace *can* see a container process's host-translated PID—which will differ from the PID the container sees for itself (`1` inside the container vs. `48219` on the host). Any code that blindly assumes `pid > 0` (such as casting directly to a non-zero integer type) or matches container-reported PIDs against host `SO_PEERCRED.pid` will fail (**Inference**).
2. **User namespace UID/GID translation (`overflowuid`):** When credentials cross a user namespace boundary, UIDs and GIDs are translated according to the receiving process's `/proc/<pid>/uid_map` and `gid_map`. If the peer's UID has no mapping in the receiver's user namespace, the kernel converts it to the overflow UID/GID—defaulting to **`65534`** (`/proc/sys/kernel/overflowuid` and `overflowgid`) (**Verified**, [`user_namespaces(7)`](https://man7.org/linux/man-pages/man7/user_namespaces.7.html)). A supervisor must **never** treat `uid == 65534` (`nobody`/overflow) as a match or fall back to permissive mode on unmapped IDs.
3. **The `docker.sock` privilege-collapse lesson:** Bind-mounting a privileged host Unix domain socket into a container effectively dissolves the container boundary. Docker's own security documentation warns that access to `/var/run/docker.sock` (or membership in the `docker` group) grants **root-equivalent privileges** on the host, because any caller who can write to the socket can instruct the daemon to mount the host filesystem or launch a privileged container (**Verified**, [Docker Engine Security](https://docs.docker.com/engine/security/)). The exact same principle applies to an AI agent supervisor socket: if a sandboxed tool container mounts the host supervisor's control socket, the sandbox can escape via whatever host actions the supervisor exposes (**Inference**).

---

## 4. Runtime Reality Check: Node.js, Go, Python, and Rust

One of the sharpest gaps between security theory and production AI agent systems is **language runtime support**. Many agent harnesses and supervisors are written in TypeScript/Node.js, Python, Go, or Rust—and their standard libraries differ dramatically in whether they expose kernel peer credentials.

| Runtime / Language | Built-in `SO_PEERCRED` Support | `SO_PEERPIDFD` (Linux 6.5+) | macOS `LOCAL_PEER*` | Practical Production Path |
| --- | --- | --- | --- | --- |
| **Node.js (libuv)** | **No** (`net.Socket` and `uv_pipe_t` do not expose it) | **No** | **No** | Native C/C++ addon calling `uv_fileno()` + `getsockopt()`, or pair `0700` dir + scoped tokens / sidecar |
| **Go** | **Yes** (`golang.org/x/sys/unix.GetsockoptUcred`) | **Yes** (`unix.GetsockoptInt` with `unix.SO_PEERPIDFD`) | **Yes** (`unix.GetsockoptXucred`) | `UnixConn.SyscallConn().Control(...)` — pure Go, zero CGO |
| **Python 3 (CPython)** | **Yes on Linux** (`socket.SO_PEERCRED` exported) | **Not exported** in `socket` module (use raw int constant) | **No built-in constant** (use `ctypes` / raw `SOL_LOCAL`) | `conn.getsockopt(SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))` |
| **Rust (`std` vs. Tokio)** | **`std`: Nightly-only** (`#42839`); **Tokio: Stable** (`UnixStream::peer_cred`) | Via `rustix` / `libc` `getsockopt` | **Tokio: Stable** (`UCred`) | Use `tokio::net::UnixStream::peer_cred()` or `nix`/`rustix` on stable Rust |

### 4.1 Node.js and libuv

Neither Node.js core (`net.Socket`) nor its underlying I/O library (`libuv`'s `uv_pipe_t`) exposes a built-in API to query `SO_PEERCRED` (**Verified**, [Node.js `net` API](https://nodejs.org/api/net.html); [Node.js Issue #7627](https://github.com/nodejs/node/issues/7627); [libuv `uv_pipe_t` docs](https://docs.libuv.org/en/v1.x/pipe.html)). Because Node.js encapsulates libuv handles and does not expose a supported public `getsockopt` method on `net.Socket`, a Node.js supervisor that needs kernel peer credentials has three realistic choices:

1. Load a minimal native N-API addon that extracts the underlying FD (via `uv_fileno()` or the internal handle) and calls `getsockopt(fd, SOL_SOCKET, SO_PEERCRED, ...)` (**Verified**).
2. Terminate the UDS in a thin Go or Rust front-end/proxy that validates `SO_PEERCRED`/`SO_PEERPIDFD` and forwards authenticated metadata.
3. Combine a `0700` parent directory + `0600` socket with **per-capability bearer tokens** (Section 5.2)—which is required anyway whenever the supervisor must distinguish same-UID agent threads from untrusted tool subprocesses (**Inference**).

### 4.2 Go

Go has first-class, zero-CGO support via `net.UnixConn.SyscallConn()` and `golang.org/x/sys/unix`, including `GetsockoptUcred`, `SO_PEERPIDFD` (`0x4d` on Linux), and `GetsockoptXucred` for Darwin/FreeBSD (**Verified**, [`golang.org/x/sys/unix`](https://pkg.go.dev/golang.org/x/sys/unix)):

```go
// Linux example: extract SO_PEERCRED (and optionally SO_PEERPIDFD on Linux 6.5+)
func peerCred(conn *net.UnixConn) (*unix.Ucred, int, error) {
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
		// Optional on Linux 6.5+; ENOPROTOOPT on older kernels.
		if pfd, err := unix.GetsockoptInt(int(fd), unix.SOL_SOCKET, unix.SO_PEERPIDFD); err == nil {
			pidfd = pfd
		}
	}); err != nil {
		return nil, -1, err
	}
	return ucred, pidfd, ctrlErr
}
```

### 4.3 Python

CPython exports `socket.SO_PEERCRED` on Linux whenever the system headers define it (`ADD_INT_MACRO(m, SO_PEERCRED)` in `Modules/socketmodule.c`), while `SO_PEERPIDFD` is not currently exported in CPython's `socket` module (**Verified**, [CPython `Modules/socketmodule.c`](https://github.com/python/cpython/blob/main/Modules/socketmodule.c); [Python `socket` docs](https://docs.python.org/3/library/socket.html)).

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

Even if your supervisor runs on Linux 6.5+, uses a `0700` parent directory, verifies `SO_PEERCRED` + `SO_PEERPIDFD`, and rejects `pid == 0` and `uid == 65534`, **UID equality still fails the core AI agent threat model**: a prompt-injected shell command or malicious MCP server spawned by the agent runs as the **exact same UID** (**Inference**).

Closing that gap requires moving from *ambient OS identity* to **explicit, least-privilege capabilities**. Four complementary patterns work well in production agent supervisors.

### 5.1 Split Sockets by Privilege Tier and OS Principal

Do not multiplex low-risk telemetry and high-risk lifecycle mutations onto a single socket. Split the control plane into at least two endpoints:

- **Observation / telemetry socket** (e.g., `/run/agent-supervisor/readonly.sock`): read-only health checks, liveness heartbeats, and sanitized metrics.
- **Privileged control socket** (e.g., `/run/agent-supervisor/admin.sock`): runtime restarts, config reloads, session kills, and credential rotation.

Where the deployment allows, run the supervisor under a **separate OS user** (`agent-supervisor`) from the agent worker (`agent-worker`) and tool sandbox (`agent-sandbox`), using `0700` for `admin.sock` (reachable only by `agent-supervisor` or a dedicated admin group) and `0750` for narrower worker sockets (**Inference**). That OS boundary turns same-UID subprocess compromise into a true cross-UID boundary that kernel permissions and `SO_PEERCRED` *can* enforce.

### 5.2 Per-Capability Tokens Over UDS (Eliminating Ambient Authority)

When the supervisor and agent must share an OS user (common on developer laptops and single-user workstations), eliminate ambient authority by requiring an **explicit per-request capability token** on every UDS message:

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

**Critical secret-hygiene rule for agent runtimes:** If you pass `SUPERVISOR_TOKEN` to the agent via an environment variable, **every child process** spawned by the agent (`bash`, `python`, `git`, MCP servers) inherits `environ` by default—instantly defeating the token boundary (**Inference**). To keep the token out of untrusted child processes:

1. **Scrub the environment** (`env` allowlist) before spawning any shell tool, skill, or MCP server, stripping all supervisor/control tokens.
2. **Better yet, avoid putting the token in `env` at all:** deliver the token to the agent over a private `O_CLOEXEC` file descriptor (pipe or memfd) or a `0600` per-session file that the agent reads into memory at startup and unlinks/keeps uninherited, so `/proc/<agent_pid>/environ` never contains it (**Inference**).
3. **Bind tokens to minimal scopes and short lifetimes** (or HMAC-derive per-session tokens from a supervisor master secret held only in the supervisor's memory).

### 5.3 Pre-Connected `socketpair()` and `SCM_RIGHTS` FD Passing

For child workers spawned directly by the supervisor, you can eliminate filesystem discovery and bearer tokens altogether by using **object-capability file descriptors**:

1. Before `fork()`/`exec()`, the supervisor calls `socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, sv)`.
2. The supervisor registers `sv[0]` in its event loop with a fixed capability table (for example, *"this FD may only call `session:release` for `sess_abc`"*).
3. The supervisor passes `sv[1]` (clearing `FD_CLOEXEC` only on that descriptor, or passing it dynamically via `SCM_RIGHTS` ancillary data per [`unix(7)`](https://man7.org/linux/man-pages/man7/unix.7.html)) to the trusted agent harness, while setting `SOCK_CLOEXEC` on the agent's side before the agent spawns any tool subprocesses.

Because `sv[1]` has no filesystem path, no other process on the host—and no `O_CLOEXEC`-isolated tool child spawned by the agent—can open or connect to it. The kernel's file descriptor table acts as an unforgeable capability boundary (**Inference**).

### 5.4 Explicit Authorization Matrix and Fail-Closed Dispatch

Regardless of whether identity comes from a `socketpair` binding, a capability token, or `SO_PEERCRED`, the supervisor's RPC dispatcher must enforce a **fail-closed authorization matrix**:

| Operation | Telemetry Tier | Agent Session Scope | Owner / Admin Scope | Notes |
| --- | --- | --- | --- | --- |
| `health:ping` | Allow | Allow | Allow | No secrets or internal paths in response |
| `session:release` | Deny | Allow (**own `session_id` only**) | Allow | Reject cross-session release attempts |
| `session:status` | Deny | Allow (**own `session_id` only**) | Allow | Never leak peer session context |
| `runtime:restart` | Deny | **Deny** | Allow | Requires explicit admin capability |
| `config:update` | Deny | **Deny** | Allow | Audit-log old/new hash and caller identity |
| Unknown / malformed `op` | **Deny** | **Deny** | **Deny** | Fail closed; log rejected peer + op |

Every privileged operation should emit a structured audit log recording timestamp, peer UID/PID (when available), token/capability ID (never the raw token value), requested operation, target resource, and allow/deny decision (**Inference**).

---

## 6. Architecture Checklist and Verification Tests

### 6.1 Production Engineering Checklist

- [ ] **Private parent directory:** Bind all filesystem `AF_UNIX` sockets inside a dedicated `0700` (or `0750`) directory owned by the supervisor's UID; verify directory ownership and mode before `bind()`.
- [ ] **No `bind()` + `chmod()` exposure:** Never bind inside `/tmp` or `/var/run` directly and tighten permissions afterward. If using `systemd.socket`, explicitly set `DirectoryMode=0700` and `SocketMode=0600` (overriding the `0755`/`0666` defaults).
- [ ] **No unauthenticated abstract sockets:** Do not use Linux `\0name` abstract sockets as a substitute for filesystem permissions.
- [ ] **Verify kernel peer credentials where supported:** Check `SO_PEERCRED` (and `SO_PEERPIDFD` on Linux 6.5+) or macOS `LOCAL_PEERCRED`/`LOCAL_PEERTOKEN`; explicitly reject `uid == 65534` (`overflowuid`) and handle `pid == 0` safely when containers are involved.
- [ ] **Never bind-mount an admin supervisor socket into a tool sandbox:** Treat mounting a host control socket into a container with the same caution as mounting `/var/run/docker.sock`.
- [ ] **Eliminate same-UID ambient authority:** Require scoped capability tokens (scrubbed from child `env` and never exposed to tool subprocesses) or pre-connected `socketpair()`/`SCM_RIGHTS` FDs with `O_CLOEXEC`.
- [ ] **Fail closed on every verb:** Reject unknown commands, cross-session IDs, and expired or over-scoped tokens; audit-log all privileged attempts and denials.

### 6.2 Verification Test Matrix (Positive and Negative Controls)

Security controls that are only inspected by eye routinely regress—for example, a systemd unit edit that drops `SocketMode=0600`, or a helper wrapper that accidentally forwards `process.env` to a shell tool. Automated integration tests should pair **positive controls** (injecting a known-bad caller or malformed credential to verify the access-control check actively rejects it) with **negative controls** (known-good authorized callers to verify no false alarms or operational breakage):

| Test Case | Control Type | Setup / Injected Condition | Expected Outcome |
| --- | --- | --- | --- |
| **Unauthorized OS UID** | Positive control | Secondary unprivileged OS user attempts `connect()` to supervisor socket | Kernel rejects with `EACCES` at parent directory / socket inode |
| **Permissive mode regression** | Positive control | Startup self-check inspects a deliberately `0755` parent dir or `0666` socket | Supervisor refuses to start or flags security assertion failure |
| **Missing / invalid token** | Positive control | Same-UID process connects to UDS and sends `session:release` without token or with forged token | Supervisor rejects with `401`/`EPERM` and writes denial audit entry |
| **Scope escalation** | Positive control | Valid `session_a` token attempts `runtime:restart` or `session:release` for `session_b` | Supervisor rejects with `403` (fail-closed) |
| **Child-process env leak check** | Positive control | Agent spawns a test shell subprocess that dumps `env` and tries calling supervisor socket | Subprocess `env` contains no supervisor token; ambient UDS call is rejected |
| **Namespace boundary (`pid == 0` / `overflowuid`)** | Positive control | Unit/integration test feeds `ucred{pid: 0, uid: 65534}` into peer-auth validator | Validator rejects cleanly without panic or privilege fallback |
| **Authorized session call** | Negative control | Authorized agent thread presents valid `session_a` token (or pre-bound `socketpair` FD) for `session:release` on `session_a` | Request succeeds (`ok: true`) with structured audit log |
| **Authorized telemetry check** | Negative control | Monitoring probe queries read-only telemetry socket for `health:ping` | Returns health payload without requiring admin capability |

---

## References

1. Linux Programmer's Manual — **`unix(7)`** (UNIX domain sockets, permissions, abstract namespace, `SO_PEERCRED`, `SCM_RIGHTS`): https://man7.org/linux/man-pages/man7/unix.7.html
2. Linux Kernel Git — **Commit `7b26952a91cf`** (*"net: core: add getsockopt SO_PEERPIDFD"*, Linux 6.5): https://git.kernel.org/pub/scm/linux/kernel/git/torvalds/linux.git/commit/?id=7b26952a91cf65ff1cc867a2382a8964d8c0ee7d
3. Linux Programmer's Manual — **`pidfd_open(2)`** (PID file descriptors and PID-reuse semantics): https://man7.org/linux/man-pages/man2/pidfd_open.2.html
4. Linux Programmer's Manual — **`network_namespaces(7)`** (abstract UNIX domain socket namespace isolation): https://man7.org/linux/man-pages/man7/network_namespaces.7.html
5. Linux Programmer's Manual — **`user_namespaces(7)`** (UID/GID mapping, `overflowuid`, `SCM_CREDENTIALS` translation): https://man7.org/linux/man-pages/man7/user_namespaces.7.html
6. Linux Programmer's Manual — **`systemd.socket(5)`** (`SocketMode=`, `DirectoryMode=`, `SocketUser=`, `SocketGroup=` defaults): https://man7.org/linux/man-pages/man5/systemd.socket.5.html
7. The Open Group Base Specifications (POSIX.1) — **`connect()`**: https://pubs.opengroup.org/onlinepubs/9699919799/functions/connect.html
8. FreeBSD Manual Pages — **`unix(4)`** (`LOCAL_PEERCRED`, `struct xucred`, `getpeereid`): https://man.freebsd.org/cgi/man.cgi?query=unix&sektion=4
9. Docker Engine Documentation — **Docker Engine Security** (Docker daemon attack surface and `docker.sock` / `docker` group root equivalence): https://docs.docker.com/engine/security/
10. Node.js Documentation — **`net` API** (`server.listen` IPC `readableAll`/`writableAll` options): https://nodejs.org/api/net.html
11. Node.js GitHub — **Issue #7627** (*"Get native handle from net.Socket"* / `SO_PEERCRED` discussion): https://github.com/nodejs/node/issues/7627
12. libuv Documentation — **`uv_pipe_t`** (Pipe handle API): https://docs.libuv.org/en/v1.x/pipe.html
13. Go Package Documentation — **`golang.org/x/sys/unix`** (`GetsockoptUcred`, `SO_PEERPIDFD`, `GetsockoptXucred`): https://pkg.go.dev/golang.org/x/sys/unix
14. CPython Source — **`Modules/socketmodule.c`** (`SO_PEERCRED` export) and Python `socket` documentation: https://github.com/python/cpython/blob/main/Modules/socketmodule.c and https://docs.python.org/3/library/socket.html
15. Rust Standard Library Documentation — **`std::os::unix::net::UnixStream::peer_cred`** (nightly-only `#![feature(peer_credentials_unix_socket)]`) and Tracking Issue #42839: https://doc.rust-lang.org/std/os/unix/net/struct.UnixStream.html#method.peer_cred and https://github.com/rust-lang/rust/issues/42839
16. Tokio Documentation — **`tokio::net::UnixStream::peer_cred`** (stable synchronous peer credentials API): https://docs.rs/tokio/latest/tokio/net/struct.UnixStream.html#method.peer_cred
