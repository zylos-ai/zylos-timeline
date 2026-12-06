---
date: "2026-12-06"
title: "Secrets in Process-Manager Environments: What PM2, systemd and Docker Expose, and What Holds When an Agent Shares the User"
description: "How PM2 (and systemd, supervisord, Docker) expose API tokens placed in environment variables through pm2 env, jlist, dump.pm2, /proc environ and child inheritance, what filter_env really does (including a bug fixed in PM2 7.1.2), and a layered approach for a single-host AI-agent platform: secrets loaded from files, env scrubbing at spawn, separate OS users, systemd credentials, short-lived tokens, and the honest limits of each."
tags: ["research", "ai-agents", "secrets", "pm2", "systemd", "environment-variables", "process-isolation", "linux", "nodejs", "security"]
---

## Executive Summary

A common way to run a self-hosted agent platform is a few Node.js services under PM2, an agent CLI with a shell tool in a terminal multiplexer, and one operating-system user for all of it. API tokens usually reach the services as environment variables because that is the default advice and every supervisor supports it. The trouble is that an environment variable is not a secret store. It is a block of text that the supervisor records, prints, saves to disk and hands to every child, and that any process of the same user can read from `/proc`. An agent with shell access is exactly such a process.

What the sources and my own checks show:

- **PM2 stores and prints the whole environment of every app.** In the PM2 source (7.0.1 and 7.1.4), the merged environment is copied into the process record. `pm2 env <id>` prints it, `pm2 jlist` and `pm2 prettylist` serialize it, and `pm2 save` writes it to `~/.pm2/dump.pm2` with no file mode set (so the usual umask gives 0644), keeping the previous copy in `dump.pm2.bak`. The upstream issue titled "PM2 App process environment variables are easily exposed" (#5190, opened September 2021) is still open.
- **`filter_env: true` did not work for a long time.** The PM2 7.1.2 changelog says it "works again (ignored since 4.4.1)". I reproduced the no-op on the installed 7.0.1. Even when it works, it filters only the shell environment of whoever ran `pm2 start`, never values declared in the ecosystem file's `env`, and the array form is a case-sensitive substring denylist, not an allowlist.
- **The Linux layer does not help against the same user.** `/proc/<pid>/environ` is governed by a ptrace read check, so any process with the same UID can read it. On my host with Yama `ptrace_scope=1`, a non-descendant same-UID process could read another process's `environ` but got `EACCES` on `/proc/<pid>/mem`. Environment variables are also inherited by every child, so an agent's shell tool starts life holding everything its parent held.
- **systemd and Docker say the same thing in their own documentation.** systemd.exec(5): environment variables "are not suitable for passing secrets", because they are "exposed to unprivileged clients via D-Bus IPC" and "propagated down the process tree". Docker's Compose documentation says environment variables "are often available to all processes" and "can also be printed in logs". OWASP lists process listing, child inheritance, crash dumps and diagnostic logs as the exposure routes.
- **What works in practice is a stack, and each layer stops something different.** Read secrets from a file with strict mode at service start and keep them out of `process.env`. Scrub or allowlist the environment at every spawn of an agent subprocess. Fix what PM2 persists. Put the agent and the services under different OS users, because that is the only layer that separates same-UID processes. Use systemd credentials where systemd owns the service. Give the agent short-lived, narrowly scoped tokens instead of the long-lived key.
- **Nothing here stops a determined process of the same user, or root, or the agent asking a trusted service to act for it.** Section 7 lists what each measure does not stop.

Evidence labels used below: **Source** means I read the code or documentation cited. **Tested** means I ran it on a Linux host (kernel 6.17, Node 24, systemd 255) and saw the result. **Inference** is my reasoning. Section 9 lists what I could not verify.

This article is about the supervisor and the operating system. For the neighboring problem of credentials that get written into an agent's own memory and chat history, see [Keeping Secrets Out of Agent Memory Without Stopping the Pipeline](/research/2026-11-26-secrets-out-of-agent-memory-without-blocking). For the wider credential lifecycle and cloud IAM patterns, see [AI Agent Credential and Secret Management in Production](/research/2026-05-07-ai-agent-credential-secret-management-production).

## 1. What PM2 does with an environment

### 1.1 How the environment travels

PM2 builds each app's environment in three layers: the environment of the shell that ran `pm2 start`, then variables from the ecosystem file's `env` block (or `env_production` and similar with `--env`), then anything passed on the command line. The result is merged into the app's configuration and stored by the PM2 daemon as `pm2_env`.

**Source** (`lib/Common.js`, `lib/God.js`, `lib/God/ForkMode.js` in 7.0.1): the merge is a plain `Object.assign` of the shell environment and `app.env`. When the daemon starts the process, `God.executeApp` copies every key of `env` up to the top level of the record, so the same value ends up both nested under `env` and as a top-level key. In fork mode the child's environment is built by copying every non-object top-level key of that record, which is how the secret reaches the child. The daemon itself is also launched with the environment of whatever CLI first started it (`lib/Client.js` passes `process.env` when spawning the daemon), so a secret exported in that first shell stays in the daemon's own `/proc/<pid>/environ` for as long as the daemon lives.

### 1.2 The commands that print or serialize it

**Source** (7.0.1 read from disk; 7.1.4 downloaded and read for the same functions):

| Command | What it shows |
|---|---|
| `pm2 env <id>` | Every key of the process record, one `key: value` per line. This includes all environment variables. There is no redaction in 7.1.4 either. |
| `pm2 jlist` | `JSON.stringify` of the monitor data for all processes, including each `pm2_env`. The output of an agent's health check that runs this command contains every secret. |
| `pm2 prettylist` | The same data through `util.inspect` with unlimited depth. |
| `pm2 describe <id>` / `pm2 show <id>` | Narrower. Its "Divergent env variables from local env" table lists only names that exist in the caller's own shell environment and differ from the process's value, and prints the process's value. A secret appears only if the caller's shell has a variable of the same name. |
| `pm2 report` | Does not print the environment: the CLI formats system info and the process list, and the code never references the `env` field that the daemon returns. |

The upstream report is short. In issue #5190 the reproduction is `export DB_PASSWORD=...; pm2 start server.js; pm2 save; pm2 env <id>`. As of this writing (verified on the issue page) it is open with no assignee or linked fix. Other projects have independently filed the same finding. One downstream issue is titled around `pm2 save` persisting plaintext install-time secrets into a 0644 `~/.pm2/dump.pm2`. Another, in a German-language security review, notes that sourcing a `.env` file before `pm2 start` leaves every secret in both `dump.pm2` and the process environment. I read these as user reports, not as confirmation of the behavior; the behavior itself comes from the PM2 source above.

### 1.3 The dump file

**Source** (`lib/API/Startup.js`, `dump`): `pm2 save` takes each process record, drops `instances`, `pm_id` and `prev_restart_delay`, and writes the array with `fs.writeFileSync(DUMP_FILE_PATH, JSON.stringify(env_arr, '', 2))`. No mode is passed. Before overwriting, it copies the old dump to `dump.pm2.bak`.

**Tested:** Node's `writeFileSync` with no mode and `umask 022` produced a file with mode 644. A hardened host can differ, and the file on the machine I checked was 0600, so verify yours with `stat`. Three consequences follow:

- The dump contains the full environment that each process was started with, in cleartext JSON, and it is read again by `pm2 resurrect` and by the systemd unit that `pm2 startup` generates.
- `dump.pm2.bak` keeps the previous generation. If you remove a secret from the apps and run `pm2 save` once, the old value is still in the backup until a second save replaces it. Delete the `.bak` explicitly after rotating.
- Mode 0600 protects the file from other users. It does not protect it from the agent that runs as the same user, and the agent's shell can also just run `pm2 env`.

### 1.4 `filter_env`: what it is and what it is not

PM2's documentation describes `filter_env` as filtering "the environment of the shell running pm2 (and, in cluster mode, of the daemon) passed to the app", and adds that "Variables declared in `env` are always passed."

**Source and Tested** (`lib/tools/pm2-config-keys.js`, `filterShellEnv`, 7.1.4, run directly; `Common.prepareAppConf`, 7.0.1, run directly):

| `filter_env` value | 7.1.2 and later | 7.0.1 and earlier |
|---|---|---|
| `true` | Keep only a base set (`PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TZ`, `TMPDIR`, `PM2_HOME`, `LANG`, `LANGUAGE`, the `LC_*` names). | **No effect.** All shell variables, including a test `OPENAI_API_KEY` and `MY_TOKEN`, reached the app. |
| `"NAME"` | Drop exactly that variable. | Dropped (the string branch worked). |
| `["KEY", "TOKEN"]` | Drop every variable whose name contains one of the strings. Matching is `key.includes(pattern)`, so it is case-sensitive: `["KEY"]` does not drop `api_key`. | The same substring behavior. |
| Not set | Everything is inherited. | Everything is inherited. |

The reason `true` did nothing is visible in the 7.0.1 source. The code that applies the filter is guarded by `app.filter_env.length > 0`, and a boolean has no length, so the branch that would return an empty environment for `true` is unreachable. The 7.1.2 changelog confirms it: "`filter_env: true` works again (ignored since 4.4.1)". It also lists two follow-on notes that matter for secrets already persisted: "`filter_env: true` apps no longer inherit other shell variables (NODE_ENV, NODE_OPTIONS, HTTP_PROXY...): declare them in `env`", and "An app keeps the shell env it already received when the filter comes later (started before 7.1.2 or without `filter_env`, dump.pm2 included): `pm2 delete` it and start it again."

So `filter_env` is useful, but it covers one thing: shell leakage into apps. It does nothing for a secret you wrote into the ecosystem file's `env`, and it does not remove anything from a dump that was saved before the change. Treat it as a way to stop accidental inheritance from your interactive shell, not as a secrets mechanism.

The array form being a denylist is the other trap. A new variable named `PLATFORM_CREDS` or `SERVICE_PW` passes `["KEY", "TOKEN", "SECRET"]`. An allowlist (`true` plus explicit `env` entries, or your own spawn wrapper in section 5.2) fails closed; a denylist fails open.

### 1.5 The ecosystem file

An ecosystem file with `env: { API_TOKEN: "..." }` is a config file in a repository, a deploy script or a home directory, and it ends up in `pm2 jlist` and `dump.pm2` as well. Secrets in a checked-in `ecosystem.config.js` are the same mistake as secrets in any source file. The 12-factor guidance that config belongs in the environment is about separating config from code, so that a codebase "could be made open source at any moment, without compromising any credentials" ([12factor.net, Config](https://12factor.net/config)). It does not say the environment is confidential, and the page does not discuss who else can read the process's environment.

## 2. The same pattern in the other supervisors

**systemd.** The `systemd.exec(5)` manual states, under `Environment=`: "environment variables are not suitable for passing secrets (such as passwords, key material, …) to service processes. Environment variables set for a unit are exposed to unprivileged clients via D-Bus IPC, and generally not understood as being data that requires protection. Moreover, environment variables are propagated down the process tree, including across security boundaries (such as setuid/setgid executables), and hence might leak to processes that should not have access to the secret data." **Tested:** as an ordinary user, `systemctl show <system service> -p Environment --value` returned the `Environment=` values of several running system units on my host, with no privileges. The same applies to values in `EnvironmentFile=`, which end up in the unit's environment. Unit files themselves are typically world-readable text (inference from common default permissions; I did not audit this).

**supervisord.** The manual says subprocesses "will inherit the environment of the shell used to start the supervisord program", with the `[supervisord]` and per-`[program:x]` `environment` options adding to or overriding it. Nothing there scrubs anything, so the model is the same as PM2's: whatever the starting shell held reaches every program.

**Docker and Compose.** The Compose secrets documentation says: "If you're injecting passwords and API keys as environment variables, you risk unintentional information exposure", and "Environment variables are often available to all processes, and it can be difficult to track access. They can also be printed in logs when debugging errors without your knowledge." Secrets are instead mounted as files at `/run/secrets/<name>`. The Swarm documentation says its secrets are mounted in tmpfs and "never exposed as environment variables", and the official images' `*_FILE` convention (for example `MYSQL_PASSWORD_FILE` pointing at `/run/secrets/mysql_password`) is the pattern worth copying: put the path, not the value, in the environment. I did not check how `docker inspect` renders a container's `Env` on my host (see section 9).

OWASP's Secrets Management Cheat Sheet gives the general rule: "Avoid passing secrets through environment variables where feasible, as environment variables risk exposure through process listing, child-process inheritance, crash dumps, and application diagnostic logs."

## 3. The operating-system layer: why same-UID is the boundary that matters

### 3.1 `/proc/<pid>/environ`

The `proc_pid_environ(5)` manual page says the file shows the process's initial environment and that if the process later modifies its environment, "this file will not reflect those changes". It also says: "Permission to access this file is governed by a ptrace access mode PTRACE_MODE_READ_FSCREDS check." Under that check, a process with the same UID (and, with default settings, a dumpable target) may read it.

**Tested**, with a secret-bearing process started in its own session and a separate non-descendant reader running as the same user:

- Reading `/proc/<pid>/environ` worked and returned the secret.
- Reading `/proc/<pid>/mem` failed with `Permission denied`. The host runs Yama `ptrace_scope=1`, which the kernel documentation describes as: "a process must have a predefined relationship with the inferior it wants to call PTRACE_ATTACH on. By default, this relationship is that of only its descendants". The `ptrace(2)` manual explains why `environ` is still readable: Yama limits operations that perform a `PTRACE_MODE_ATTACH` check, while reading `/proc/pid/environ` is listed under the weaker `PTRACE_MODE_READ`.

So Yama closes memory reads between unrelated same-user processes, which helps, but the environment is the one thing it leaves open. At `ptrace_scope=0` the Yama document says "a process can PTRACE_ATTACH to any other process running under the same uid, as long as it is dumpable". Defaults differ by distribution and I only checked mine.

### 3.2 Modifying the environment after start changes what `/proc` shows

Because `environ` records the initial block, a variable that a process sets at runtime does not appear there. **Tested** on Node 24: a variable loaded with `node --env-file=secrets.env app.js` is available as `process.env.X` and inherited by child processes, but is **absent** from `/proc/self/environ`. A variable added with `process.env.LATE = 'x'` after start is also absent. So loading secrets inside the process, instead of receiving them from the supervisor, removes them from the two places a casual reader looks first: the supervisor's record and `/proc/<pid>/environ`. It does not remove them from the process's memory or from the environment its children inherit.

Two details of `--env-file` from the Node documentation matter. If a variable is defined both in the environment and in the file, "the value from the environment takes precedence", so a stale value injected by the supervisor wins over the file. And the file is read relative to the current directory, so a supervisor `cwd` change silently changes which file loads.

### 3.3 Children inherit everything

**Tested:** a child started with `child_process.execSync` and no `env` option received the parent's `DEMO_SECRET`. Passing `env` with the secret removed delivered `undefined`. Node's `spawn` and `exec` default `env` to `process.env`, so every subprocess an agent platform starts (an agent CLI, its Bash tool, an MCP server, a hook, `npm install`) inherits all of it unless the code says otherwise.

Terminal multiplexers add a quieter version of the same thing. **Tested** with a private tmux server: a secret present in the shell that started the server was stored in the server's global environment (`tmux show-environment -g` listed it), and a new window created from a client whose own shell had no such variable still received it in the pane's environment. If an agent session lives in a long-running tmux server that was once started from a shell holding tokens, every new window inherits them. Check the server's global environment as well as your services.

### 3.4 Logs and crash reports

Exposure by printing is as common as exposure by reading. Node's diagnostic report, which can be triggered on uncaught exceptions, fatal errors and signals, includes an `environmentVariables` section. **Tested:** `process.report.getReport()` returned the full environment on Node 24. The Node documentation lists a `--report-exclude-env` option added in v23.3.0 and v22.13.0, and **Tested:** with that flag the section was absent. Core dumps and any hand-written "dump the environment on error" diagnostics have the same problem. OWASP names "crash dumps, and application diagnostic logs" as exposure routes for exactly this reason.

### 3.5 Real incidents that read the environment

Two public incidents show the environment being the first thing attackers take, not an exotic target:

- **Codecov Bash Uploader, 2021.** Codecov's security update says the modified script contained a line that sent `$(git remote -v)<<<<<< ENV $(env)` to an external server, and that between January 31 and April 1 there were 108 windows of time during which the malicious uploader was in use. The payload was the environment of CI jobs that ran it.
- **npm worm campaigns, 2025.** StepSecurity's analysis of the September 2025 Shai-Hulud compromise says the payload ran during `npm install` through a hijacked `postinstall` script and "dumps the entire `process.env`, capturing transient tokens such as `GITHUB_TOKEN` and `AWS_ACCESS_KEY_ID`", in addition to scanning the filesystem for secrets with TruffleHog.

Neither involved PM2. They matter here because an agent that runs `npm install` or executes code it fetched is in the same position as those CI jobs: whatever is in its environment is what a hostile install script gets.

## 4. What this means for an agent platform

An agent with a shell tool changes the threat model of ordinary supervisor advice. In a normal service, the people who can run `pm2 env` or read `/proc` are administrators. Here, the shell's operator is a language model that can be steered by a web page, an issue comment or a tool result. Anthropic's Claude Code documentation states the motivation for its own subprocess scrub directly: it "reduces what a prompt injection attack can read".

The attack surfaces that a same-user agent has, in order of effort:

1. Run `env` or `printenv`. This shows whatever its own parent passed down.
2. Run `pm2 env`, `pm2 jlist` or `pm2 prettylist`, or read `~/.pm2/dump.pm2` and its `.bak`.
3. Read `/proc/<pid>/environ` of any same-user process, including the PM2 daemon and every service.
4. Read any file the user can read: a secrets file, a `.env` in a repository, an ecosystem file.
5. At `ptrace_scope=0`, attach to a process and read its memory.
6. Ask a trusted service to perform the privileged action.

An organization can close 1 and 2 cheaply, 3 and 4 only with a different user, and 5 depends on kernel settings. Number 6 is not an environment problem at all.

On one single-host agent machine where I ran the check in section 8, 22 of the 63 processes owned by the user carried at least one environment variable whose name looked like a credential (names only; I did not look at values). That is the size of what a same-user agent can enumerate without any special skill.

## 5. What works in practice, from cheapest to most separating

### 5.1 Take secrets out of the supervisor's view

The goal is that the PM2 record, `dump.pm2`, `pm2 jlist` and `/proc/<pid>/environ` contain no secret at all.

- Put the secret in a file readable only by the service's user, outside every repository and outside the agent's working area. Mode 0600 (or 0400) in a directory with mode 0700.
- Put only the path in the environment, the `*_FILE` convention used by Docker's official images.
- Have the service read the file at startup, into a module-local variable. Do not assign it back to `process.env`, because then children inherit it.

```js
import { readFileSync, statSync } from 'node:fs';

function loadSecret(path) {
  const st = statSync(path);
  if (st.mode & 0o077) {
    throw new Error(`${path} is accessible to group or others`);
  }
  return readFileSync(path, 'utf8').trim();
}

// Only the path travels through the environment and through PM2.
const botToken = loadSecret(process.env.BOT_TOKEN_FILE);
```

If a library insists on `process.env`, `node --env-file` is the next best option. It keeps the value out of the supervisor record and out of `/proc/<pid>/environ` (tested), but the value is then in `process.env` and every child inherits it, so it must be combined with the spawn scrub below. Remember the precedence rule: an old `BOT_TOKEN` still exported in the shell wins over the file.

What this stops: `pm2 env`, `jlist`, `prettylist` and the dump no longer contain the token; neither does the `environ` file of the service. What it does not stop: a same-user process reading the secrets file, or reading the service's memory.

### 5.2 Scrub the environment at every point where an agent subprocess is created

Do this in the code that spawns the agent CLI and its tools, and prefer an allowlist.

```js
const ALLOW = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TZ', 'TERM', 'TMPDIR'];

export function cleanEnv(extra = {}) {
  const env = {};
  for (const k of ALLOW) if (process.env[k] !== undefined) env[k] = process.env[k];
  return { ...env, ...extra };      // extra: explicit, per-session, non-secret values
}

spawn(agentBinary, args, { env: cleanEnv({ SESSION_ID: id }), cwd: workdir });
```

An allowlist fails closed: a new variable named `SERVICE_PW` is dropped without anyone remembering to add it to a list. The cost is that tools that need `HTTPS_PROXY`, `NODE_OPTIONS` or a credential helper stop working until someone adds them, which is the intended friction.

Agent runtimes ship their own versions of this, and they are worth using, as one layer:

- **Codex CLI** has a `shell_environment_policy` section whose documented keys include `inherit` (`all`, `core` or `none`), `filters` (pattern entries where include entries "create an allowlist"), `set` (explicit values injected after exclusions) and `ignore_default_excludes`. The reference describes the last as "Keep variables containing KEY, SECRET, or TOKEN before other filters run (default: true)" and says to set it to false "to apply automatic secret-name exclusions". My reading is that name-based exclusion is off by default, so the allowlist form is the one to rely on (see section 9 on the wording).
- **Claude Code** has `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`, which removes credentials from the environments of Bash commands, hooks and stdio MCP servers, recognizing them "by its variable name or by the shape of its value". The documentation is explicit about gaps: it leaves `GITHUB_TOKEN`, `GH_TOKEN`, proxy settings (including a password inside a proxy URL) and `GIT_CONFIG_*` in place, and "A secret whose variable name and value don't look like a credential: Leaves it in place". It also says to use it "as one layer alongside narrow permission rules rather than as the only control". On Linux it also runs Bash subprocesses in an isolated PID namespace "so they can't read host process environments through `/proc`", with the side effect that `ps`, `pgrep` and `kill` cannot see host processes. That PID namespace is the one measure in this article that addresses item 3 in section 4 without a second OS user, at least for those subprocesses. I did not test it.

Do the same for the terminal multiplexer that hosts the agent: start its server from a clean environment (for example `env -i PATH=... HOME=... tmux ...`), and check `tmux show-environment -g`.

What this stops: the agent's `env`, and everything the agent runs, inheriting your tokens, including `npm install` hooks. What it does not stop: the agent reading `/proc` or files by other means, unless combined with a PID namespace or a different user.

### 5.3 Fix what PM2 persists, then rotate

If secrets have ever been in PM2's environment, treat them as exposed to anything that could run as that user and rotate them.

1. Move the secrets to files (5.1) and remove them from the ecosystem file and from the shell that starts PM2.
2. Run PM2 7.1.2 or later if you want `filter_env: true` to work, and declare what the app needs in `env`. Then for each app: `pm2 delete` and start it again, because the changelog says an app "keeps the shell env it already received" otherwise.
3. Run `pm2 save`, then delete `dump.pm2.bak` (the first save copies the old, secret-bearing dump there), then check `stat -c %a ~/.pm2/dump.pm2` and `chmod 600` it. If the PM2 daemon itself was started from a shell holding secrets, restart the daemon from a clean environment, because its `/proc/<pid>/environ` keeps them. `pm2 kill` followed by a start from a clean shell does that. I did not run these commands against a live instance; stage them in a maintenance window.
4. Make health checks and dashboards use a field allowlist. If something calls `pm2 jlist`, it should select `name`, `pm_id`, `pm2_env.status`, `pm2_env.restart_time` and `pid` and discard the rest before logging, because raw `jlist` output in a log is a copy of every secret.
5. Rotate. Removing a value from the supervisor does not un-expose it. See the rotate-first reasoning in the related secrets-in-memory article.

### 5.4 Separate OS users

Only a different UID separates processes in the OS sense. Put the services under one user, the agent and its shell under another, and make the secrets files readable only by the first.

- **PM2:** the `uid` and `gid` application options exist ("run the app as this user", per the PM2 documentation: "PM2 must run as root"). **Source:** PM2 passes them to `spawn`. So per-app users mean a root-owned PM2 daemon, which is a much bigger trust decision than the problem you started with. The simpler layout is one PM2 daemon per user, each with its own `PM2_HOME`, started by that user's own boot unit (`pm2 startup systemd -u <user> --hp <home>`).
- **Agent side:** the agent's user must not be able to read the service user's home, `~/.pm2`, secrets directory or `/proc/<pid>/environ` of the service processes. Different UIDs give the last one automatically through the same ptrace read check. With `hidepid=2` on `/proc`, per `proc(5)` the `/proc/pid` directories of other users "become invisible", but that mount option only affects other users, so it adds nothing for processes of the same UID.
- **Cost:** shared workspaces need group permissions or an ACL, the agent can no longer restart services directly (it needs a narrow `sudo` rule or an API), and file ownership problems appear in every shared directory. An over-broad `sudo` rule for the agent removes the whole benefit.

What this stops: the agent reading the service's secrets files, environment, dump and memory. What it does not stop: root, and anything the service does when the agent asks it to.

### 5.5 systemd credentials, when systemd owns the service

If the service runs as a systemd unit, not under PM2, `LoadCredential=` is the intended replacement for `EnvironmentFile=`.

**Source** (`systemd.exec(5)`): credentials are exposed "via the file system, at a read-only location that (if possible and permitted) is backed by non-swappable memory". "The data is only accessible to the user associated with the unit, via the `User=`/`DynamicUser=` settings (as well as the superuser)". The location is exported as `$CREDENTIALS_DIRECTORY`, and the unit sees only a copy: "the credential files/IPC sockets must be accessible to the service manager, but do not have to be directly accessible to the unit's processes". `LoadCredentialEncrypted=` decrypts at start from files produced by `systemd-creds`, optionally bound to the host's TPM2, "so that they cannot easily be analyzed offline". A path to a Unix socket is also allowed, so a secrets broker can hand over the value at start. The documented limit is 1 MB per unit.

Properties that matter for this article:

- The value never appears in `systemctl show`, because it is not in the environment. Only the directory path is.
- It is not stored in the process environment, so child processes inherit only the path variable, not the content.
- Access is by the unit's user. If the agent runs as a different user, it cannot read the credentials directory. If the agent runs as the same user, it can, so this layer adds nothing against a same-UID agent. This is a direct reading of the documentation quote above.
- **Inference:** systemd's system manager and a user manager both support credentials, but a user manager's credential directory sits under the user's own runtime directory. A PM2 daemon started in a user session therefore gets no isolation from the user's other processes by this route. I could not test a user-manager unit because the host I used has no user bus, so treat that as unverified.

### 5.6 Short-lived and narrowly scoped tokens

The most valuable control for the agent is often not hiding the key but making the key worth little.

- A service holds the long-lived credential. The agent receives a derived token with the smallest scope and a short life. GitHub's REST documentation says installation access tokens "expire one hour from the time you create them" and can be restricted to selected repositories and permissions. AWS STS credentials are documented as lasting from "a few minutes to several hours".
- When the agent only needs to call an API through a service, give it a local endpoint that adds the credential on the server side and never hands the key to the agent at all.
- Scope per task: a token that can read one repository and comment on pull requests is a different loss from a token that can push to every repository.

What this stops: the useful lifetime and scope of anything the agent can read. What it does not stop: use of the token within its lifetime, so shorter lifetimes and tighter scopes only shrink the window and blast radius.

### 5.7 Logs, crash reports and health checks

- Start Node services with `--report-exclude-env` if diagnostic reports are enabled (Node 22.13+ and 23.3+).
- Search code for `JSON.stringify(process.env)`, `console.log(process.env)`, framework "debug" pages and error handlers that print configuration.
- Keep `pm2 jlist` and `pm2 env` out of scripts whose output is logged or shown to an agent.
- Scan the supervisor's own files for credential-looking names (section 8).

## 6. Where each layer sits

The measures above defend different things. A compact way to keep them straight:

| Measure | Hides from `pm2 env`, `jlist`, dump | Hides from `/proc/<pid>/environ` | Stops agent children inheriting | Stops a same-UID agent reading the secret |
|---|---|---|---|---|
| `filter_env: true` (7.1.2+) | Only shell leakage; not `env:` values | Same | Partly | No |
| Secret file, read at startup, not in `process.env` | Yes | Yes | Yes | No (file and memory readable) |
| `node --env-file` | Yes | Yes (tested) | No | No |
| Spawn env allowlist | n/a | n/a | Yes for children it spawns | No |
| Runtime scrub with PID namespace (documented, not tested) | n/a | n/a | Yes for scrubbed names | Partly: no `/proc` view of host processes from those subprocesses |
| Separate OS user | Yes | Yes | Yes | Yes, except root and confused-deputy requests |
| systemd `LoadCredential=` | Yes | Yes | Yes | Only if the agent is a different user |
| Short-lived, scoped token | n/a | n/a | n/a | No, but limits damage |

## 7. The honest limits

- **Same user means same trust.** A process with the same UID can read the user's files, `/proc/<pid>/environ` of the user's processes, and, if Yama is off, attach to them and read memory. At `ptrace_scope=1` it cannot attach to non-descendants, but the secret is still in the service's memory (reachable via core dumps and anything with a debugger relationship) and in any file it was read from. Nothing in this article hides a secret from the service's own user.
- **The service itself is a lever.** If the agent can send a request that makes the service call an API with the service's credentials, the agent has used the secret without reading it. Environment hygiene does not address this. Scope what the service will do for an agent, and log it.
- **Root is out of scope.** `ProtectProc=` in `systemd.exec(5)` says "the root user is unaffected by this option", and `CAP_SYS_PTRACE` bypasses it too.
- **Scrubs are heuristics when they are denylists.** Claude Code's own documentation says a secret whose name and value do not look like a credential is left in place. PM2's array `filter_env` is a case-sensitive substring denylist. Use allowlists when you control the code.
- **A file with mode 0600 is only as private as the user.** It helps against other users and against a leaked backup with different permissions; it does nothing against a same-user agent.
- **Short-lived tokens shift the problem to the minting credential.** Whoever can mint can mint more. Keep the minting credential with the service user (section 5.4), not in anything the agent can read.
- **Rotation is the real recovery.** Every measure above reduces the chance of an exposure. Once a long-lived token has been in a place an agent or a log could read, only rotation removes the exposure.

## 8. A short audit you can run today

These commands print names and counts only, never values.

```bash
# 1. Which of my processes carry credential-looking variable names (count and name only)?
for p in /proc/[0-9]*; do
  names=$(tr '\0' '\n' < "$p/environ" 2>/dev/null | cut -d= -f1 | grep -E 'KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL')
  [ -n "$names" ] && echo "$(basename "$p") $(cat "$p/comm") $(echo "$names" | wc -l)"
done 2>/dev/null

# 2. PM2's saved files: permissions, and credential-looking key names
stat -c '%a %n' ~/.pm2/dump.pm2 ~/.pm2/dump.pm2.bak 2>/dev/null
grep -oE '"[A-Za-z0-9_]*(KEY|TOKEN|SECRET|PASSWORD)[A-Za-z0-9_]*"' ~/.pm2/dump.pm2 | sort | uniq -c

# 3. A tmux server's global environment (names only)
tmux show-environment -g | cut -d= -f1 | grep -E 'KEY|TOKEN|SECRET|PASSWORD'

# 4. Kernel setting that decides whether same-user memory reads are possible
cat /proc/sys/kernel/yama/ptrace_scope
```

The first command is essentially how I got the 22 of 63 figure above. The pattern is a plain substring match, so harmless names that contain `KEY` (a keyring or keyboard setting, for example) are counted too. Read the list instead of trusting the count.

## 9. What I could not verify

- **Live PM2 behavior end to end.** I read PM2 7.0.1 (installed) and 7.1.4 (downloaded from npm, which was the latest release at the time of writing) and ran their `filterShellEnv` and `prepareAppConf` functions directly. I did not start a PM2 daemon, so what `pm2 env`, `jlist` and `pm2 save` print comes from source, not from running them. The `filter_env: true` no-op on 7.0.1 was reproduced through `prepareAppConf`, not through a full `pm2 start`.
- **The default mode of `dump.pm2` on every platform.** The code passes no mode, and I tested Node's default under `umask 022`, which gives 0644. The 0644 reports in downstream issues are consistent with that, but I did not verify those reports beyond the issue titles. The dump file on the host I used was 0600, so a different umask or a manual change is possible.
- **`docker inspect`.** I did not confirm on my host that it prints a container's `Env`. The Docker documentation I cite makes the general point about exposure but does not mention `inspect` by name.
- **systemd credentials end to end.** The credential behavior is quoted from `systemd.exec(5)`. I could not start a transient unit with `LoadCredential=` because the host has no user systemd bus, so the permissions of the credentials directory and the user-manager case are unverified.
- **Claude Code's PID-namespace scrub and Codex's filters.** I read the documentation of both and did not run either. The Codex `ignore_default_excludes` wording is ambiguous and my reading of the default may be wrong; check the behavior on your version before relying on name-based exclusion.
- **Yama defaults by distribution.** I confirmed `ptrace_scope=1` and its effect on my host only.
- **PM2 Plus and `pm2 link`.** I searched for documentation on whether the monitoring agent uploads process environments and found none, so I make no claim either way.
- **CISA's alert on the 2025 npm worm.** The page did not render in my fetch, so the npm worm facts come from StepSecurity's write-up alone.
- **Dated facts about the PM2 issue.** Issue #5190 was open on the page when I fetched it; its status may change.

## Sources

- PM2: [Unitech/pm2 issue 5190, "PM2 App process environment variables are easily exposed"](https://github.com/Unitech/pm2/issues/5190); [application declaration (ecosystem file) and `filter_env`, `uid`/`gid` options](https://pm2.keymetrics.io/docs/usage/application-declaration/); [startup and `pm2 save`/`resurrect`](https://pm2.keymetrics.io/docs/usage/startup/); [PM2 source, `lib/tools/pm2-config-keys.js` on master](https://github.com/Unitech/pm2/blob/master/lib/tools/pm2-config-keys.js); 7.1.2 changelog entries for `filter_env` (#6176) in the `CHANGELOG.md` shipped in the [pm2 npm package](https://www.npmjs.com/package/pm2)
- Downstream reports (read as user reports): [dialog-survey issue 193 (`pm2 save` and 0644 `dump.pm2`)](https://github.com/boyingliu01/dialog-survey/issues/193); [HHTTPS issue 118 (`.env` sourced, secrets in `dump.pm2`)](https://github.com/dhannus/HHTTPS/issues/118)
- Linux: [proc_pid_environ(5)](https://man7.org/linux/man-pages/man5/proc_pid_environ.5.html); [proc(5), `hidepid`](https://man7.org/linux/man-pages/man5/proc.5.html); [ptrace(2), access modes and Yama](https://man7.org/linux/man-pages/man2/ptrace.2.html); [kernel Yama documentation](https://www.kernel.org/doc/html/latest/admin-guide/LSM/Yama.html); [PR_SET_DUMPABLE(2const)](https://man7.org/linux/man-pages/man2/PR_SET_DUMPABLE.2const.html)
- systemd: [systemd.exec(5): `Environment=`, `LoadCredential=`, `ProtectProc=`](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html)
- Other supervisors and containers: [supervisord, subprocess environment](http://supervisord.org/subprocess.html); [Docker Compose, secrets](https://docs.docker.com/compose/how-tos/use-secrets/); [Docker Swarm secrets](https://docs.docker.com/engine/swarm/secrets/)
- General guidance: [OWASP Secrets Management Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html); [The Twelve-Factor App, Config](https://12factor.net/config)
- Node.js: [CLI options, `--env-file`](https://nodejs.org/api/cli.html); [Diagnostic report and `--report-exclude-env`](https://nodejs.org/api/report.html)
- Agent runtimes: [Claude Code, environment variables and the subprocess environment scrub](https://code.claude.com/docs/en/env-vars); [Codex configuration reference, `shell_environment_policy`](https://developers.openai.com/codex/config-reference)
- Short-lived credentials: [GitHub REST API, create an installation access token](https://docs.github.com/en/rest/apps/apps#create-an-installation-access-token-for-an-app); [AWS IAM, temporary security credentials](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_credentials_temp.html)
- Incidents: [Codecov, Bash Uploader security update](https://about.codecov.io/security-update/); [StepSecurity, Shai-Hulud npm compromise analysis](https://www.stepsecurity.io/blog/ctrl-tinycolor-and-40-npm-packages-compromised)
