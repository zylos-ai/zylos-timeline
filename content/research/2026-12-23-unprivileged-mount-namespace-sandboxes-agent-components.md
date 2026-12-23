---
date: "2026-12-23"
time: "09:05"
title: "Unprivileged Mount-Namespace Sandboxes for Long-Running AI Agent Components"
description: "Using bubblewrap, user namespaces and mount namespaces to isolate long-lived AI agent daemons without root or container daemons—and navigating AppArmor restrictions, Unix socket inodes, policy reloads and PID 1 signals."
tags: ["research", "sandboxing", "linux", "namespaces", "bubblewrap", "security", "ai-agents"]
---

## Executive Summary

Most AI agent sandboxing assumes an ephemeral code-execution job: spawn a container with no network, run untrusted code for ten seconds, collect stdout and discard the root filesystem. Long-running agent components—channel bots, webhook bridges, local tool daemons and scheduler workers—break nearly every assumption of that model. They maintain persistent WebSockets or polling loops, talk to a host gateway over Unix domain sockets, persist local state, and run under process supervisors expecting graceful shutdowns.

Unprivileged Linux user and mount namespaces, assembled via `bubblewrap` (`bwrap`), offer a practical middle ground between running components directly on the host and operating a container daemon. A single `bwrap` invocation builds a least-privilege filesystem view, clears inherited environment variables and blocks privilege escalation without root or daemon overhead. Deploying `bwrap` for long-lived daemons, however, surfaces distinct failure modes: Ubuntu 24.04+ AppArmor user-namespace restrictions, immutable mount tables that require explicit restart states for policy changes, file-mounted Unix sockets that break across gateway restarts, and PID 1 signal-handling traps. Separating static host-boundary controls (mount namespace) from dynamic runtime controls (external gateway) resolves these tensions cleanly.

## 1. Why Long-Running Agent Components Differ from Ephemeral Sandboxes

An autonomous agent runtime rarely runs as a single process. A core reasoning loop is typically surrounded by auxiliary daemons: channel adapters holding long-lived connections to messaging platforms, local integration bridges, media processors and tool servers. Each runs third-party SDKs and parses untrusted external payloads; without isolation, a compromised adapter inherits the host user's ambient authority—`~/.ssh`, cloud credentials, environment files, sibling databases and local sockets.

Reaching immediately for Docker or Podman solves filesystem isolation but adds operational friction on single-host or edge deployments:

- **Supervision mismatch.** A container daemon introduces a second lifecycle manager alongside systemd or PM2, complicating log collection, restart backoff and cold-start latency.
- **Packaging overhead.** Turning small Node.js or Python channel adapters into OCI images converts lightweight host updates into image-build pipelines.
- **Rootful daemon risk.** Exposing a root-owned container daemon socket widens rather than narrows host attack surface.

Long-running components also differ structurally from ephemeral sandboxes:

- **Persistent I/O.** Channel bots hold long-lived outbound TLS/WebSocket connections or polling loops; `--unshare-net` breaks them unless traffic is proxied.
- **Host-gateway IPC.** Components communicate with a central host bridge over local Unix domain sockets rather than TCP.
- **Stateful storage.** Components need durable write access to their own SQLite databases or caches while staying blind to sibling state.
- **Supervised lifecycle.** Process managers send `SIGTERM` for graceful shutdown (flushing WAL files, closing WebSockets, acknowledging in-flight work) and expect clean exit codes without orphans.

Unprivileged Linux mount namespaces fit this workload directly: minimal startup overhead, no daemon, no root privileges and native compatibility with host supervisors.

## 2. How Unprivileged User and Mount Namespaces Construct a Least-Privilege View

Linux namespaces partition kernel resources per process group. Creating a private mount namespace (`CLONE_NEWNS`) normally requires `CAP_SYS_ADMIN`, which an unprivileged user does not hold on the host. Combining `CLONE_NEWUSER` with `CLONE_NEWNS` lifts that requirement: inside the new user namespace, the process receives a full set of capabilities scoped *only* to resources owned by that namespace, allowing it to assemble a private mount tree without gaining privileges on the host. [Linux user_namespaces(7)](https://man7.org/linux/man-pages/man7/user_namespaces.7.html), [Linux mount_namespaces(7)](https://man7.org/linux/man-pages/man7/mount_namespaces.7.html).

`bubblewrap` (`bwrap`) packages this sequence into a small, audited C binary designed for unprivileged sandboxing. Before executing the target component, `bwrap` creates the requested namespaces, constructs a fresh `tmpfs` root filesystem, applies explicit bind mounts, drops its capabilities in the user namespace, and unconditionally invokes `prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0)`. That flag permanently prevents the process and its descendants from gaining privileges through setuid/setgid binaries or file capabilities, and also satisfies the kernel prerequisite for installing unprivileged seccomp filters. [Bubblewrap source (`bubblewrap.c`)](https://github.com/containers/bubblewrap/blob/main/bubblewrap.c), [Kernel `no_new_privs` documentation](https://docs.kernel.org/userspace-api/no_new_privs.html), [Linux prctl(2)](https://man7.org/linux/man-pages/man2/prctl.2.html).

For a long-running agent component, a minimal `bwrap` command typically composes six primitives defined in the [Bubblewrap manual (`bwrap.xml`)](https://github.com/containers/bubblewrap/blob/main/bwrap.xml):

- **Read-only system and code mounts (`--ro-bind`).** Expose only the runtime binaries, shared libraries, TLS CA certificates (`/etc/ssl/certs`, `/etc/resolv.conf` if network is shared), and the component's own code directory read-only. Because the root starts as an empty `tmpfs`, anything not explicitly mounted—such as `/home/<user>/.ssh`, host `.env` files, or sibling components—simply does not exist in the component's mount tree.
- **Scoped writable state (`--bind`).** Mount only the component's dedicated state directory read-write (for example, `/var/lib/agent/components/chat-bridge` mapped to `/data`), keeping writes confined to that subtree.
- **Ephemeral scratch space (`--tmpfs`).** Mount a fresh, size-bounded `--size <bytes> --tmpfs /tmp` so temporary files never touch host `/tmp` and cannot exhaust host memory or disk silently.
- **Virtual filesystems (`--proc`, `--dev`).** Mount a fresh `procfs` at `/proc` (paired with `--unshare-pid` so only the sandbox's own processes are visible) and a minimal synthetic `/dev` via `--dev /dev`, which populates only basic safe device nodes (`null`, `zero`, `full`, `random`, `urandom`, `tty`) rather than exposing host block or input devices.
- **Environment and session hygiene (`--clearenv`, `--setenv`, `--new-session`).** `--clearenv` strips all inherited host environment variables except `PWD` and variables explicitly added afterward with `--setenv`, preventing ambient API keys or `LD_PRELOAD` variables from leaking into the component. `--new-session` calls `setsid()` to detach the sandbox from any controlling terminal, blocking legacy `TIOCSTI` terminal-injection attacks if the supervisor runs under a TTY.
- **Network namespace selection (`--unshare-net` vs `--share-net`).** Purely local tool daemons or components that communicate exclusively through a mounted Unix domain socket should use `--unshare-net` (leaving only a loopback interface inside an isolated network namespace). Channel bots that must maintain outbound TLS connections directly to external APIs use `--share-net` (or route through an egress proxy over a mounted Unix socket while keeping `--unshare-net`). [Linux network_namespaces(7)](https://man7.org/linux/man-pages/man7/network_namespaces.7.html).

## 3. Host-Platform Realities and Failure Modes

Building a prototype `bwrap` wrapper takes an afternoon. Running it reliably across Linux distributions and long-lived daemon lifecycles exposes five concrete failure modes that must be designed for up front.

### 3.1 Ubuntu 24.04+ AppArmor Restrictions vs Debian and Upstream Sysctls

Because unprivileged user namespaces expose kernel subsystems (such as netfilter and overlayfs) that historically required host root, Linux distributions have introduced several layers of restriction:

- **Upstream Linux** bounds total user namespaces via `user.max_user_namespaces` (setting it to `0` disables unprivileged creation entirely). [Linux user_namespaces(7)](https://man7.org/linux/man-pages/man7/user_namespaces.7.html).
- **Debian-derived kernels** historically carried a downstream sysctl, `kernel.unprivileged_userns_clone`, which defaulted to `0` in Debian 10 before flipping to `1` in Debian 11 and later.
- **Ubuntu 23.10 and 24.04 LTS** introduced a more granular mechanism: `kernel.apparmor_restrict_unprivileged_userns`, enabled by default (`= 1`) on Ubuntu 24.04 LTS. Under this setting, an unprivileged process can still call `unshare(CLONE_NEWUSER)` or `clone()`, but the kernel strips its capabilities inside the new user namespace unless the executable is covered by an AppArmor profile granting the `userns,` permission. [Ubuntu Security Blog: Restricted unprivileged user namespaces](https://ubuntu.com/blog/ubuntu-23-10-restricted-unprivileged-user-namespaces), [AppArmor Wiki: Unprivileged userns restriction](https://gitlab.com/apparmor/apparmor/-/wikis/unprivileged_userns_restriction).

The practical consequence for `bwrap` is subtle. On Ubuntu 24.04 LTS, the distro-packaged `/usr/bin/bwrap` works out of the box *only* when Ubuntu's packaged AppArmor profile (a `flags=(default_allow)` profile containing `userns,`) is installed and loaded for `/usr/bin/bwrap`. If an agent runtime bundles its own `bwrap` binary in a custom directory, invokes `bwrap` from a non-standard prefix (such as Nix or a user-local build), or calls `unshare(CLONE_NEWUSER)` directly from a Node.js/Rust launcher without a matching AppArmor profile, the mount setup fails with `EPERM` or `EACCES`.

An agent runtime should never assume `bwrap` works on a given host without checking. At startup, run a lightweight preflight probe (`bwrap --ro-bind / / -- true`) and classify the failure: missing binary, `user.max_user_namespaces=0`, or AppArmor `userns` denial. Production deployments should default to **fail-closed** (refusing to start a component unsandboxed unless an operator explicitly enables a degraded mode) and document the two clean Ubuntu remediations: use the distro `/usr/bin/bwrap` with its AppArmor profile, or install a scoped `default_allow` AppArmor profile for the runtime's `bwrap` path rather than disabling `kernel.apparmor_restrict_unprivileged_userns` globally.

### 3.2 Mount-Namespace Immutability vs Live Policy Updates

A mount namespace is configured before `execve` and frozen for the process lifetime. Once `bwrap` drops capabilities and execs the component, neither the component nor an unprivileged supervisor can hot-add a `--ro-bind` directory, revoke a writable `--bind` mount, or mutate the process's `environ`.

This draws a clean operational boundary for runtimes that support live configuration updates:

- **Static host-boundary policies**—filesystem mounts, read-only vs read-write flags, network namespace mode, seccomp filters and environment variables—cannot update in place. Granting a new workspace directory or rotating an env-injected secret requires marking the component `pending_restart` and performing a supervised respawn to rebuild the mount namespace.
- **Dynamic behavioral policies**—egress domain allowlists, per-channel rate limits, tool scopes and short-lived token brokering—belong in an external host gateway reached over a Unix domain socket, where rules hot-reload immediately without dropping active WebSockets or polling loops.

Forcing dynamic policies into static mounts causes unnecessary daemon churn; conversely, claiming a mount change took effect without respawning leaves the running process enforcing stale boundaries.

### 3.3 Bind-Mounting Unix Domain Sockets: File vs Directory and Inode Replacement

Connecting a sandboxed component to a host gateway over a Unix domain socket (`AF_UNIX`) is a clean way to mediate IPC—even when `--unshare-net` is enabled, because pathname Unix sockets are resolved through the filesystem rather than the network namespace. [Linux unix(7)](https://man7.org/linux/man-pages/man7/unix.7.html).

However, **how** the socket is bind-mounted determines whether the component survives a host gateway restart. Consider this worked failure scenario:

1. The host gateway listens on `/run/agent/gateway.sock` (inode `41021`).
2. The supervisor launches the component with a **file bind-mount**: `--bind /run/agent/gateway.sock /run/gateway.sock`. In Linux's VFS, a file bind-mount attaches the mount directly to inode `41021`. [Linux mount(2)](https://man7.org/linux/man-pages/man2/mount.2.html).
3. Two hours later, the host gateway restarts for an upgrade. As standard Unix socket servers do, it calls `unlink("/run/agent/gateway.sock")` and `bind()`s a new listening socket at the same path, creating inode `41088`.
4. Inside the sandbox, `/run/gateway.sock` is still pinned to the unlinked, dead inode `41021`. Every reconnection attempt by the component fails permanently with `ECONNREFUSED` (or `ENOENT`/`ECONNRESET` depending on timing), even though `/run/agent/gateway.sock` is healthy on the host. Only restarting the sandboxed component refreshes the mount.

The fix is structural: **never bind-mount a single Unix socket file; bind-mount a dedicated socket directory.** Place the gateway socket in a purpose-built directory containing *only* sockets intended for that trust tier (for example, `/run/agent/ipc/gateway.sock`), and mount that directory into the sandbox (`--bind /run/agent/ipc /run/ipc`). Because the mount attaches to the directory dentry, when the host gateway unlinks inode `41021` and creates inode `41088` inside `/run/agent/ipc`, the sandbox resolves the new directory entry immediately on its next `connect()` call.

Two corollaries follow:

- **Never mount `/run` or `/tmp` wholesale** to reach a socket; doing so exposes unrelated host sockets (D-Bus, systemd, Docker, SSH agents) into the sandbox.
- **Check mount permissions and socket mode.** If the component only connects to the gateway socket (never creating or unlinking files in that directory), the socket directory can even be mounted `--ro-bind`: in Linux, `connect()` on a pathname `AF_UNIX` socket requires write permission on the socket inode itself (`0660`/`0666`), not write permission on the containing directory, and a read-only bind mount prevents a compromised component from unlinking or replacing the gateway's socket file.

### 3.4 PID Namespaces, PID 1 Signals, and Process Supervisors

Adding `--unshare-pid` prevents a sandboxed component from signaling or inspecting host processes. Yet for long-running daemons under PM2, systemd, or a custom supervisor, `--unshare-pid` introduces a well-known signal-handling trap that is visible directly in `bubblewrap.c`:

- **Default `--unshare-pid` behavior.** Unless `--as-pid-1` is passed, `bwrap` forks a minimal init process (`do_init`) as PID 1 inside the new PID namespace and runs the component as PID 2 (`initial_pid`). Outside the namespace, the original `bwrap` process runs `monitor_child`, which polls only `SIGCHLD` (via `signalfd`) and an `eventfd` used by `do_init` to relay PID 2's exit status. Neither `monitor_child` nor `do_init` installs a `SIGTERM` forwarding handler. [Bubblewrap `monitor_child` and `do_init`](https://github.com/containers/bubblewrap/blob/main/bubblewrap.c).
- **The `--die-with-parent` trade-off.** Passing `--die-with-parent` instructs `bwrap` to call `prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0)`. If a supervisor sends `SIGTERM` to the outer `bwrap` PID alone, the outer `bwrap` exits immediately on its default `SIGTERM` disposition, and the kernel delivers an immediate `SIGKILL` to the sandboxed component. Orphans are prevented, **but graceful shutdown is completely bypassed**: WebSocket close frames are not sent, in-flight tasks are aborted mid-write, and SQLite WAL checkpoints do not run. Conversely, omitting `--die-with-parent` causes killing the outer `bwrap` to leave the PID namespace and component running as an orphan.
- **The `--as-pid-1` caveat.** Passing `--as-pid-1` removes `do_init` and runs the component itself as PID 1 inside the PID namespace. Under Linux `pid_namespaces(7)` semantics, PID 1 ignores any signal (including `SIGTERM` and `SIGINT`) for which it has not explicitly installed a signal handler—meaning a runtime that relies on default signal termination will ignore `SIGTERM` until the supervisor escalates to `SIGKILL`. PID 1 is also responsible for reaping any orphaned grandchildren (such as spawned helper scripts or media tools) to avoid zombie accumulation. [Linux pid_namespaces(7)](https://man7.org/linux/man-pages/man7/pid_namespaces.7.html).

For long-running agent components that require both PID isolation and graceful shutdown, two patterns work reliably:

1. **Cgroup or process-group signaling (preferred under systemd).** Run `bwrap --unshare-pid --die-with-parent` inside a dedicated systemd service with `KillMode=control-group` (or `KillMode=mixed` with a signal-forwarding init), or deliver `SIGTERM` to the component's process group so PID 2 receives `SIGTERM` directly and exits cleanly, letting `do_init` and `monitor_child` propagate the exit code before any timeout escalates to `SIGKILL`.
2. **Tiny signal-forwarding init with `--as-pid-1`.** When running under a supervisor that only signals the direct child PID (such as PM2 or a simple wrapper), pass `--unshare-pid --as-pid-1 --die-with-parent` and exec a minimal PID 1 reaper that forwards `SIGTERM`/`SIGINT` to the component and reaps zombies (or ensure the component runtime itself explicitly registers `SIGTERM`/`SIGINT` handlers and never leaks background subprocesses).

Regardless of supervision topology, pair this with `--clearenv` and pass only non-sensitive configuration through `--setenv`. Keep long-lived third-party API keys and signing secrets in the host gateway whenever possible, issuing short-lived scoped tokens or proxying authenticated calls over the Unix socket so a compromised component cannot exfiltrate master credentials from `/proc/self/environ`.

### 3.5 Defense-in-Depth Boundaries: Where `bwrap` Stops

A mount namespace is a strong filesystem boundary, not a hypervisor. Designing a defensible architecture requires clarity about what `bwrap` does *not* isolate:

- **Shared host kernel.** Every sandboxed component shares the host Linux kernel. Kernel vulnerabilities reachable from unprivileged syscalls remain in scope; workloads executing untrusted arbitrary code still warrant VM-level isolation (such as Firecracker or gVisor) rather than namespaces alone.
- **Syscall surface.** `bwrap` does not restrict syscalls by default. To narrow kernel attack surface, `bwrap` supports `--seccomp FD` (and `--add-seccomp-fd FD`) to load compiled cBPF seccomp filters before `execve`. [Linux seccomp(2)](https://man7.org/linux/man-pages/man2/seccomp.2.html), [Kernel seccomp filter documentation](https://docs.kernel.org/userspace-api/seccomp_filter.html). For additional filesystem and TCP port restrictions without needing user namespaces at all, Linux 5.13+ provides **Landlock LSM**, a stackable unprivileged access-control mechanism (`landlock_restrict_self`) that composes cleanly inside or alongside `bwrap`. [Kernel Landlock documentation](https://docs.kernel.org/userspace-api/landlock.html).
- **`/proc` and `/dev` exposure.** Never bind-mount the host `/proc` into a sandbox; if the component runs under the same UID as the host agent, host `/proc/<pid>/environ` and `/proc/<pid>/fd` would expose sibling processes. Always pair `--unshare-pid` with a fresh `--proc /proc` and use `--dev /dev` rather than `--dev-bind /dev /dev`.
- **Symlink traversal and TOCTOU on writable bind mounts.** When a host process reads files written by a sandboxed component inside a shared writable directory (for example, downloaded attachments), a compromised component can replace a regular file with a symlink pointing to `/home/<user>/.env` or `/etc/shadow`. Because the host process resolves symlinks in the *host* mount namespace, naive `open()` calls on the host can be tricked into reading arbitrary host files. Any host process consuming files from a sandbox-writable directory must open them defensively using `O_NOFOLLOW` or `openat2(2)` with `RESOLVE_BENEATH` and `RESOLVE_NO_SYMLINKS` anchored to a directory file descriptor. [Linux openat2(2)](https://man7.org/linux/man-pages/man2/openat2.2.html).

## 4. Architectural Recommendations and Decision Matrix

The cleanest architecture for long-running AI agent components splits enforcement across two planes: the **mount-namespace sandbox** enforces coarse, slowly changing host boundaries (filesystem visibility, PID/network isolation, `NO_NEW_PRIVS`, clean environment), while the **host gateway** enforces fine-grained, rapidly changing runtime policies (egress allowlists, API scopes, credential brokering, rate limits) over a directory-mounted Unix domain socket.

### Policy Enforcement and Reload Decision Matrix

| Policy or Change Type | Enforcement Plane | Hot-Reloadable? | Respawn Required (`pending_restart`)? | Operational Notes |
|---|---|---|---|---|
| Allowed host directories (`--ro-bind` / `--bind`) | `bwrap` mount namespace | No | Yes | Mount table is frozen at `exec`; queue `pending_restart` and drain in-flight work. |
| Network namespace mode (`--unshare-net` vs `--share-net`) | `bwrap` network namespace | No | Yes | Switching between offline socket-only and direct egress requires respawn. |
| Environment-injected config or secrets (`--setenv`) | `bwrap` process environment | No | Yes | Prefer moving rotating secrets to the host gateway instead of env vars. |
| Seccomp filter or Landlock ruleset changes | `bwrap` / pre-`exec` setup | No | Yes | Kernel filters are append-only/immutable once installed. |
| Gateway socket restart (unlink + rebind) | Directory `--ro-bind` of socket dir | Yes (transparent) | No | Fails if the socket *file* was bind-mounted directly; works seamlessly with a dedicated socket directory. |
| Egress domain allowlists & HTTP proxy rules | Host gateway / egress proxy | Yes | No | Component keeps `--unshare-net` (or proxy-only egress); policy updates take effect on next request. |
| Tool/API capability scopes & rate limits | Host gateway (over Unix socket) | Yes | No | Enforced per-request by the gateway; no WebSocket drop or daemon restart. |
| Short-lived API tokens / credential brokering | Host gateway | Yes | No | Master secrets never enter the sandbox's memory or `/proc/self/environ`. |

### Testing Sandbox Boundaries: Positive and Negative Controls

Sandbox configurations fail silently in two directions: over-restriction breaks reconnection or graceful shutdown, while under-restriction leaves secrets or host processes exposed. Every sandbox profile should include automated positive and negative controls:

**Positive controls (functionality preserved):**
- **Code and state access.** Read `--ro-bind` code and write/`fsync` files inside the `--bind` state directory.
- **Socket survival across gateway restart.** Unlink and recreate the host gateway's Unix socket inside the mounted socket directory while the component is running, and verify reconnection without restarting the component.
- **Graceful shutdown.** Send `SIGTERM` via the supervisor, verify the component's shutdown handler runs, and confirm zero orphaned children remain.

**Negative controls (boundaries enforced):**
- **Host secret invisibility.** `stat()`/`open()` on `~/.ssh`, a canary host `.env` and a sibling component's state directory must fail with `ENOENT`.
- **Read-only enforcement.** Creating files inside the `--ro-bind` code directory or `--ro-bind` socket directory must fail with `EROFS`.
- **Privilege and PID isolation.** `/proc/self/status` must show `NoNewPrivs:\t1` and `CapEff: 0000000000000000`, and `/proc` must omit host PIDs. [Linux proc_pid_status(5)](https://man7.org/linux/man-pages/man5/proc_pid_status.5.html).
- **Environment hygiene.** `/proc/self/environ` must contain no unapproved host variables (`SSH_AUTH_SOCK`, cloud tokens) past `--clearenv`.
- **Network isolation (`--unshare-net`).** TCP connects to host loopback/LAN ports must fail with `ENETUNREACH` or `ECONNREFUSED`.
- **Preflight failure handling.** With user namespaces disabled or `bwrap` absent, the launcher must fail closed with a diagnostic rather than running unsandboxed.

Unprivileged mount namespaces do not replace careful host-side engineering, but combined with directory-mounted Unix sockets, `pending_restart` semantics, proper PID 1 signal routing and automated boundary tests, they turn `bubblewrap` into a fast, durable isolation layer for long-running AI agent components.

## Sources

- Linux manual pages: [user_namespaces(7)](https://man7.org/linux/man-pages/man7/user_namespaces.7.html), [mount_namespaces(7)](https://man7.org/linux/man-pages/man7/mount_namespaces.7.html), [pid_namespaces(7)](https://man7.org/linux/man-pages/man7/pid_namespaces.7.html), [network_namespaces(7)](https://man7.org/linux/man-pages/man7/network_namespaces.7.html), [unix(7)](https://man7.org/linux/man-pages/man7/unix.7.html), [mount(2)](https://man7.org/linux/man-pages/man2/mount.2.html), [prctl(2)](https://man7.org/linux/man-pages/man2/prctl.2.html), [seccomp(2)](https://man7.org/linux/man-pages/man2/seccomp.2.html), [openat2(2)](https://man7.org/linux/man-pages/man2/openat2.2.html), [proc_pid_status(5)](https://man7.org/linux/man-pages/man5/proc_pid_status.5.html).
- Linux kernel documentation: [No New Privileges Flag (`no_new_privs`)](https://docs.kernel.org/userspace-api/no_new_privs.html), [Seccomp BPF (SECure COMPuting with filters)](https://docs.kernel.org/userspace-api/seccomp_filter.html), [Landlock: unprivileged access control](https://docs.kernel.org/userspace-api/landlock.html).
- Bubblewrap project: [containers/bubblewrap repository](https://github.com/containers/bubblewrap), [bwrap manual source (`bwrap.xml`)](https://github.com/containers/bubblewrap/blob/main/bwrap.xml), [bubblewrap implementation (`bubblewrap.c`)](https://github.com/containers/bubblewrap/blob/main/bubblewrap.c).
- AppArmor and Ubuntu unprivileged user namespace restrictions: [Ubuntu Security Blog: Unprivileged user namespace restrictions via AppArmor in Ubuntu 23.10](https://ubuntu.com/blog/ubuntu-23-10-restricted-unprivileged-user-namespaces), [AppArmor Wiki: Unprivileged userns restriction](https://gitlab.com/apparmor/apparmor/-/wikis/unprivileged_userns_restriction).
