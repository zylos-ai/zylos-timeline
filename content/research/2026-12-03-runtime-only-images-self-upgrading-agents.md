---
date: "2026-12-03"
title: "Runtime-Only Container Images for Self-Upgrading Agent Software"
description: "A source-checked look at shipping a Docker image that holds only the runtime (OS, pinned Node.js, CLI tools) while the application installs into a persistent volume and upgrades itself in place, compared with the baked-image model used by most infrastructure and by several AI agent projects."
tags: ["research", "docker", "containers", "nodejs", "self-upgrade", "ai-agents", "devops", "pm2", "sqlite"]
---

## Executive Summary

There are two ways to put a long-lived Node.js application into a container.

1. **Baked image.** The application version is part of the image. You upgrade by pulling a new image and recreating the container; state lives in volumes. This is the model assumed by the twelve-factor methodology and Kubernetes guidance, and, as of 2026-12-03, by the Docker documentation of the two open-source AI agent projects I checked (OpenClaw and Hermes Agent).
2. **Runtime-only image.** The image carries OS packages, a pinned Node.js and a few CLI tools. The application is installed into a persistent volume on first start and upgraded in place by its own upgrade command.

The second model is not exotic. WordPress documents that after the initial install the application "becomes self-managing within the `/var/www/html/` data volume." Jenkins keeps plugins and configuration in `JENKINS_HOME`, Node-RED keeps user-installed nodes in `/data`, Discourse upgrades application code from a web page inside the container, and Nextcloud's entrypoint copies code into the volume and upgrades when versions differ.

What the evidence shows:

- **Pure forms are rare; hybrids dominate.** Almost every project that keeps code in a volume still ships a new image for the runtime layer, and says so. Discourse's maintenance guide says those updates "are **not** picked up in `admin/upgrade`."
- **The core hazard is three-way version skew** between the image, the application in the volume, and the data. Nextcloud's entrypoint takes a lock, compares the code version in the volume with the code version in the image, and refuses to start when the volume's code is newer. Its `version.php` records only that code was synced: it is copied before the install or `occ upgrade` runs, and the database schema is never read. A design that must survive failed migrations needs its own state record and must read the actual schema.
- **Native modules tie the app in the volume to the runtime in the image.** Node's ABI guide says an addon built for one major loads on any minor or patch of it, and the app must be "recompiled, reinstalled, and redeployed" on a new major. Platform, CPU architecture, libc and linked system libraries matter too, so the check has to cover more than the Node major.
- **Restart policies do not stop a failing start from looping.** On the local Docker Engine (29.2.1), a container whose entrypoint exits immediately with code 78 under `--restart on-failure` was restarted 8 times in about 15 seconds; `on-failure:2` stopped after 2; `unless-stopped` restarts even clean exits. A failed migration therefore has to be recorded on the volume so that the next start goes straight to a maintenance state instead of migrating again.
- **Rarely republished images drift from security fixes.** Node 24.x entered Maintenance LTS on 2026-10-20, and the Node project pre-announced a security release for 2026-12-09 covering 26.x, 24.x and 22.x. Under "republish only when the Docker files change," that release would not reach users automatically. This is the main structural weakness of the chosen policy (section 5.11).
- **For AI agents the trade is sharper.** Both agent projects I read chose image-owned, read-only application code and put memory, skills and config on the data volume. A runtime-only design makes the application tree writable and persistent, which is a trust-boundary change (section 6).

Recommendations in one paragraph: keep a state record on the volume, separate from control files, that holds the install or upgrade phase and the runtime the app was built for; have the entrypoint check, in a fixed order, volume ownership, phase, runtime compatibility, native-module compatibility and the actual schema of every database, run at most a bounded series of steps, and start services only when every check passes; run first installs and upgrades as journaled transactions with a recovery point taken while all writers are stopped; persist failures as a maintenance state that holds the container up and unhealthy instead of exiting into a restart loop; put the entrypoint and the in-container upgrade command under one lock, and hold a second lock for volume ownership for the container's lifetime; refuse volumes that hold data but no state record; and give the release process a rule for Node security releases.

Evidence labels: **Verified** means read in the cited source. **Tested** means I ran it locally; the transcripts are summarized where used. **Inference** is my reasoning from those sources. **Unverified** means I could not confirm it; I flag it or leave it out.

## 1. Scope, Method and Caveats

The context is a small self-hosted agent platform: a Node.js CLI, PM2-managed services, SQLite databases, and a per-user home directory with configuration, memory and component installs, plus its own `upgrade` command and component installer. The team's decision, taken as given: image is runtime only (Node 24.x pinned); the whole home directory is one volume; the app installs on first start; upgrades run inside the container; the image is republished as `latest` only when the Docker files change at a release; older image-based instances are not migrated.

Sources were fetched as raw files or pages on 2026-12-03 and quotations were checked word for word against the fetched text. Community images of other projects are labeled as third-party. Docker behavior described as tested was run on a local Docker Engine 29.2.1 with throwaway containers; the shell and Node samples in section 5 were run against temporary directories, including the failure paths listed with them. Dates are as of 2026-12-03.

## 2. The Two Models, Precisely

### 2.1 Baked image (immutable release artifact)

The twelve-factor text states the principle most cleanly. It separates build, release and run, and says "it is impossible to make changes to the code at runtime." A release "cannot be mutated once it is created" and "any change must create a new release" ([12factor: Build, release, run](https://12factor.net/build-release-run)). On dependencies it says an app "never relies on implicit existence of system-wide packages" and that declaration and isolation must be used together ([12factor: Dependencies](https://12factor.net/dependencies)). On disposability it asks for fast startup, graceful shutdown on `SIGTERM`, and robustness against sudden death ([12factor: Disposability](https://12factor.net/disposability)).

Kubernetes documentation applies the same idea to image references. It advises avoiding `:latest` in production because it is "harder to track which version of the image is running and more difficult to roll back properly," notes that "tags can be moved to point to different images, but digests are fixed," and describes digest pinning as pinning "the code that you run" ([Kubernetes: Images](https://kubernetes.io/docs/concepts/containers/images/)).

In this model the upgrade unit is the image. Rolling back means running the previous image, plus restoring state if the data was migrated. The container is cattle; the volume is the only pet.

### 2.2 Runtime-only image with the app in a volume

Here the image is closer to a base operating environment. The application is a mutable tree on the volume, installed once and upgraded by the application's own tooling. The three parts of the system then have independent versions: the image (OS packages, Node, tools), the application tree, and the data (databases, memory files, configuration).

This is a deliberate trade. You give up the "release is a single immutable artifact" property. In return you get upgrades that do not need a registry pull, do not need access to the container runtime (no Docker socket, no orchestrator), and use the same upgrade command that non-container users run. A self-hosted platform that already has an `upgrade` command and a component installer avoids a second upgrade path, but it takes on the state handling in section 5.

### 2.3 It is a spectrum, not a binary

Between the pure forms sit patterns I verified: copy-on-start from image to volume (Nextcloud, WordPress's first start); image-seeded defaults the volume may override (Jenkins); an in-app updater plus image rebuild for the runtime layer (Discourse); an in-system supervisor that swaps images (Home Assistant OS); and update-on-every-start in community packaging of one agent project (section 6). The design questions are the same everywhere: what is the source of truth for "which version is installed," who may change it, and what happens when the layers disagree.

## 3. Who Uses Which: A Source-Checked Survey

Summary first, evidence below. Each entry gives where the application code lives at runtime, how upgrades happen according to the project's documentation, and the closest model.

- **Nextcloud (official Docker image).** Code is copied into the `/var/www/html` volume. Upgrade: pull a new image and recreate the container; the entrypoint compares code versions and upgrades. Model: hybrid; the image carries the code and the volume holds the running copy.
- **WordPress (official image).** Code is copied into `/var/www/html` on first start only. Upgrade: "self-managing" inside the volume by default; the entrypoint never compares core versions. Model: app in the volume after first start.
- **Jenkins (official image).** Jenkins itself is in the image; plugins and configuration are in `JENKINS_HOME`. Upgrade: pull a new image (named volume); image-supplied plugins upgrade only if they were not upgraded manually. Model: hybrid with marker files.
- **Node-RED (official image).** Node-RED is in the image; user-installed nodes are in `/data`. Upgrade: pull a new image, keep the volume. Model: hybrid.
- **n8n (official image).** n8n is in the image; credentials, database and keys are in `~/.n8n`. Upgrade: pull and recreate. Model: baked.
- **GitLab (Omnibus image).** Code is in the image. Upgrade: pull a new tag and recreate with the same volumes; GitLab reconfigures and upgrades on first run. Model: baked.
- **Discourse (standard install).** The container is built by `launcher`; the web updater changes code inside it. Upgrade: web UI for routine releases, `./launcher rebuild app` for the base image and libraries. Model: hybrid by design.
- **Home Assistant OS.** Core runs as a container managed by a Supervisor, which updates Core and rolls back on a failed start. Model: baked images orchestrated by the system.
- **Home Assistant Container.** Code is in the image; users "manually handle updates." Model: baked.
- **Ghost (new Docker tooling).** Code is in the image. Upgrade: `git pull`, `docker compose pull`, `docker compose up -d`. Model: baked.
- **code-server.** Image, with an install script as an alternative. The Docker section gives no upgrade steps. Model: not determinable from the page.

### 3.1 Nextcloud

Nextcloud's Docker README says the installation and all non-database data live in the `/var/www/html` volume, describes updating as "pulling the new image, throwing away the old container and starting the new one," and says the startup script "will check for the version in your volume and the installed docker version" and upgrades on a mismatch. Only one major version can be upgraded at a time, and data in the main folder "will be overridden/removed during installation and upgrades" except for paths in an exclude list ([README](https://raw.githubusercontent.com/nextcloud/docker/master/README.md)).

The entrypoint, in the order it runs ([entrypoint](https://raw.githubusercontent.com/nextcloud/docker/master/docker-entrypoint.sh)):

1. Initialization runs in a subshell under `flock` on `nextcloud-init-sync.lock` in the volume. A process that cannot get the lock at once prints "Another process is initializing Nextcloud. Waiting..." and then blocks. The lock is released when the subshell ends, before the final `exec "$@"`.
2. The installed version is read from `version.php` in the volume (`0.0.0.0` if absent) and compared with the image's `version.php`. Both sides are the `$OC_Version` of the code; the database is not consulted.
3. If the volume's code version is higher, startup exits with a message that "downgrading is not supported." If the image is more than one major ahead, startup exits too. Equal versions skip the whole block.
4. Code is synced with `rsync --delete` and the exclude file; `config`, `data`, `custom_apps` and `themes` are seeded only if missing or empty; then `version.php` is copied.
5. Only after that: a fresh install runs `occ maintenance:install`, with a first attempt plus up to 10 retries 10 seconds apart; an upgrade runs pre-upgrade hooks, `occ upgrade`, prints the apps the upgrade disabled, and runs post-upgrade hooks.

So `version.php` marks a finished code sync, not a finished install or migration. If `occ upgrade` fails, the script exits; on the next start the two code versions are equal and the entrypoint does not run `occ upgrade` again (inference from the code: the comparison is the only trigger). The admin manual independently says "Downgrading is not supported and risks corrupting your data" and "Skipping major versions is not supported," and says nothing about Docker ([admin manual](https://docs.nextcloud.com/server/latest/admin_manual/maintenance/update.html)).

What carries over is the lock scoped to a subshell, the explicit comparison with a refusal when the volume is ahead, and the one-major rule. What does not carry over is the marker: a design that wants "the marker says ready only after migration succeeded" has to write a separate record after migration and check the database itself (section 5).

### 3.2 WordPress

The WordPress image README says the initial install comes from the image and "after that it becomes self-managing within the `/var/www/html/` data volume," with automatic updates enabled by default. It offers a static alternative: build a custom image, run it read-only and deploy new containers, with a note to "rebuild and redeploy regularly to ensure you get all the latest WordPress security updates" ([WordPress image README](https://hub.docker.com/_/wordpress)).

The entrypoint copies the bundled source into the working directory only when both `index.php` and `wp-includes/version.php` are missing, and it never compares versions or replaces core files once they exist. During that copy it skips any `wp-content` plugin or theme already in the destination, with a comment describing a downgrade scenario: a persisted `wp-content`, an updated plugin, a recreated container, and the plugin being downgraded by the older bundled copy ([entrypoint](https://raw.githubusercontent.com/docker-library/wordpress/master/docker-entrypoint.sh)).

This is the closest official example of "image seeds the app once, the volume owns it afterwards," and it shows the specific bug the model invites: an older bundled copy overwriting a newer in-volume copy. A runtime-only image avoids that class of bug by not bundling the app at all, but it inherits the opposite risk: nothing in the image knows what version should be there.

### 3.3 Jenkins

The Jenkins Docker README says "All Jenkins data lives in there - including plugins and configuration," recommends a named volume, and says that with a named volume "the upgrade consists of `docker pull` and nothing more." Reference content in the image is copied into `JENKINS_HOME` at startup if required, and "It will not override such files," so plugins upgraded through the UI stay upgraded. Image-supplied plugins are upgraded on image updates only if they were not manually upgraded and the image version is newer, with a marker file tracking this. `PLUGINS_FORCE_UPGRADE=true` overrides manual upgrades, and `TRY_UPGRADE_IF_NO_MARKER=true` upgrades plugins on volumes written by images that predate the markers (the default is to leave them in place) ([Jenkins docker README](https://github.com/jenkinsci/docker/blob/master/README.md)).

Jenkins is the best-documented example of reconciling *two writers* of the same files (the image and the running application) with a marker and an explicit override switch. The need for `TRY_UPGRADE_IF_NO_MARKER` is also a small real-world confession: once you add a marker, you must decide what to do with volumes that predate it.

### 3.4 Node-RED

The Node-RED Docker page keeps user configuration in `/data`, shows installing extra nodes with `npm install` from a shell inside a running container, and shows a Dockerfile pattern that copies a `package.json` into `/data` and runs `npm install`. It says that copy-in approach is "NOT suitable if you want to mount the /data volume externally." Updating is `docker pull` plus recreate with the same volume. The page itself does not say what happens to modules already installed in `/data` when the image's Node version changes. It does say the images are built on Alpine, which "removes standard dependencies that are required for native module compilation," and that a Debian-based image exists since v3.1.0 for nodes with native components ([Node-RED Docker docs](https://nodered.org/docs/getting-started/docker)).

Node-RED is therefore a direct, widely used precedent for *npm-installed code living in a volume next to a changing Node runtime in the image*. I did not find a statement in that page about rebuilding native modules after an image update, and I do not assert one exists.

### 3.5 n8n

n8n documents `n8nio/n8n` with a volume at `/home/node/.n8n`, which by default holds the SQLite database; with PostgreSQL it still holds "encryption keys, instance logs, and source control feature assets." Updating is pull and recreate; the page shows pulling the latest stable version, an exact version, or `next`, which it labels unstable, and the page is marked outdated in favor of the Compose guide ([n8n Docker docs](https://docs.n8n.io/hosting/installation/docker/)). Community nodes install from npm through the GUI for Owner or Admin users; that page says nothing about Docker or persistence ([community nodes](https://docs.n8n.io/integrations/community-nodes/installation/gui-install/)). So n8n is a baked image whose users can still install npm packages at runtime; where they land is not stated on the pages I read.

### 3.6 GitLab Omnibus in Docker

GitLab's Docker upgrade page prescribes a backup, then stop and remove the container, pull the new tag (`<version>-ee.0` or `-ce.0`), and recreate with the same volumes; "On the first run, GitLab reconfigures and upgrades itself." It defers the upgrade path to a planning page and downgrades to a rolling-back page, neither of which I read ([upgrade](https://docs.gitlab.com/update/docker/), [rollback index](https://docs.gitlab.com/update/troubleshooting_and_rolling_back/)). It is a baked image where start-up migration is accepted, with an explicit backup step first.

### 3.7 Discourse

The standard Discourse install uses a `launcher` script around Docker; `rebuild` is "destroy old, bootstrap, start new." The install guide lists the browser upgrade at `/admin/upgrade` as the recommended way to upgrade, gives `./launcher rebuild app` as the command-line alternative, and uses the same command after configuration edits ([install guide](https://github.com/discourse/discourse/blob/main/docs/INSTALL-cloud.md)).

The community maintenance guide is explicit about the split: self-hosters occasionally need a command-line update "to get the latest security releases and newest libraries," and "These updates are **not** picked up in `admin/upgrade`." A commenter writes that when Discourse advises updating the image, "it is not possible to upgrade from the UI." The guide suggests the web updater twice a month, the container every two months and the OS every six, and recommends automatic host security updates ([manual update guide](https://meta.discourse.org/t/manually-update-discourse-and-docker-image-to-latest/23325)).

Discourse is the most relevant production precedent: an in-container app upgrader for routine releases, a rebuild path for the runtime layer, and a coupling where an image that is too old blocks the in-app upgrade. I verified that coupling only through a forum commenter, so treat the exact rule as reported behavior.

### 3.8 Home Assistant

Home Assistant offers two installation types: Home Assistant OS (recommended, supports apps) and Container, where you "manually handle updates" and, in the page's words, "Home Assistant Container installations don’t have access to apps" ([installation](https://www.home-assistant.io/installation/)). The Container update is pull, stop, remove, run again ([Container install](https://www.home-assistant.io/installation/linux/)). The 2025-05-22 announcement deprecated the Core (Python environment) and Supervised methods, saying they "are not only complex for users to install and maintain — they’re also challenging for the Home Assistant team to support," and that their complexity "places a disproportionate burden on our community-driven support system." Support continued until release 2025.12; users may keep running them, and the migration advice is backup and restore across methods ([HA blog](https://www.home-assistant.io/blog/2025/05/22/deprecating-core-and-supervised-installation-methods-and-32-bit-systems/)).

On Home Assistant OS the Supervisor is a container that runs and updates Core as another container, and "When an update fails to start, it rolls back" ([Supervisor docs](https://contributors.home-assistant.io/os/supervisor/)). That is a third pattern: baked images upgraded from inside the system by a privileged supervisor with rollback; the page does not describe the mechanics. Two lessons carry over: HA handled its unsupported shapes by announcing, giving a window and recommending backup and restore rather than an in-place converter, and it cut supported shapes to reduce support burden (relevant to section 5.13).

### 3.9 Ghost, code-server and dev containers

Ghost's Docker setup, a preview introduced with the launch of Ghost 6.0, is Compose-based (Ghost, Caddy, MySQL) and updates with `git pull && docker compose pull && docker compose up -d` ([Ghost Docker docs](https://docs.ghost.org/install/docker)): baked. code-server's install page shows `codercom/code-server:latest` with bind mounts for `~/.local` and `~/.config` but no upgrade steps ([code-server install](https://coder.com/docs/code-server/install)), so I make no claim about its model.

Dev containers split provisioning into lifecycle steps: `onCreateCommand`, `updateContentCommand` and `postCreateCommand` finalize setup when the container is created, `postStartCommand` runs "each time the container is successfully started," and if one lifecycle script fails, later ones are not executed ([Dev Containers reference](https://containers.dev/implementors/json_reference/)). The failure rule, stop the chain, is the opposite of a crash loop.

## 4. Failure Modes

For each failure mode I note how the baked model, the runtime-only model, and the hybrids fare. Evidence is cited where I have it; the rest is marked as inference.

### 4.1 Version skew between image and volume

**Baked image.** Skew is between the image and the *data*. The typical guards are a refusal to start when the volume is ahead of the image (Nextcloud compares code versions for this), or an explicit migration step on start, as GitLab and the AI agent projects below do.

**Runtime-only.** Skew now has three sides. The image says "Node 24.x on this OS and architecture"; the app tree says "app 2.3, built against that runtime"; the data says "schema N" per database. Any pair can be out of step:

- A newer image (new Node major, new Debian release) over an older app tree: native modules built for the old runtime may fail to load.
- An older image over a newer app tree: the app may need a newer Node than the image provides.
- A newer app over older data: needs a migration.
- An older app over newer data (rollback, or a migration that advanced the schema before the app's state record was updated): the dangerous case; many migrations are forward-only.

*Inference:* each side needs its own check against what is actually there. The runtime is read from the running Node; the app's requirements come from the installed release's manifest; the schema is read from each database, not from a marker, because a marker can lag behind a migration that already ran. Section 5.3 gives the order of these checks and what each failure leads to.

### 4.2 Downgrade by pulling an older image

In the baked model, running an older image over newer data is the classic downgrade accident. Nextcloud's entrypoint blocks the code-level version of it, and its admin manual says downgrading "is not supported and risks corrupting your data" ([entrypoint](https://raw.githubusercontent.com/nextcloud/docker/master/docker-entrypoint.sh), [admin manual](https://docs.nextcloud.com/server/latest/admin_manual/maintenance/update.html)). The OpenClaw Docker documentation states the rollback rule: "a rollback must restore the matching state as well as the old image" ([OpenClaw Docker docs](https://docs.openclaw.ai/install/docker)).

In the runtime-only model, pulling an older *image* does not downgrade the app, because the app lives in the volume. That is mostly a feature. The remaining risk is a runtime the installed app does not support, such as an older Node major (section 4.5). Rolling back the *app* is a separate operation that needs its own backup and restore, which the platform's upgrade command has to own. *Inference:* a runtime-only design makes "undo an upgrade" a platform feature rather than something the container ecosystem gives you for free with image tags.

### 4.3 First-start install failures

A runtime-only image moves the dependency download from build time to first start, so the first start now depends on the network, registry availability, proxies and disk space on the user's machine. In the baked model these fail in CI, where someone sees them.

What the sources let me say:

- npm has retry and timeout settings: `fetch-retries` defaults to 2, `fetch-retry-mintimeout` to 10 seconds, `fetch-timeout` to 5 minutes. Proxies are honored via configuration or the usual environment variables, and `registry`, `cache`, `offline` and `prefer-offline` are configurable ([npm config](https://docs.npmjs.com/cli/v11/using-npm/config)).
- `npm ci` requires a lockfile, errors when the lockfile and `package.json` disagree, never writes to either, and removes an existing `node_modules` before installing ([npm ci](https://docs.npmjs.com/cli/v11/commands/npm-ci)). That makes each attempt start from a clean `node_modules`, but only `node_modules`.
- Nextcloud makes a first install attempt plus up to 10 retries 10 seconds apart ([entrypoint](https://raw.githubusercontent.com/nextcloud/docker/master/docker-entrypoint.sh)). Hermes Agent caps the installation of default plugins before services start at 300 seconds ([Hermes Docker docs](https://hermes-agent.nousresearch.com/docs/user-guide/docker)).
- The dev container specification stops the lifecycle chain when one script fails ([Dev Containers](https://containers.dev/implementors/json_reference/)).

*Inference:* a clean `node_modules`, a temporary directory and an atomic rename each fix one piece of state. None of them covers a first start that already created databases or configuration before it failed, or a crash between the rename and the record that says "installed." The next start then sees a volume that has data but no "ready" record, which looks the same as a volume from an older image. Section 5.5 resolves this with an install record written before anything else, so the entrypoint can tell its own leftovers from unknown data.

### 4.4 Partial upgrades and crash loops

Three mechanisms can turn a failed upgrade into a loop:

1. **Docker restart policy.** The values are `no`, `on-failure[:max-retries]`, `always` and `unless-stopped`. The page says: "A restart policy only takes effect after a container starts successfully. In this case, starting successfully means that the container is up for at least 10 seconds and Docker has started monitoring it. This prevents a container which doesn't start at all from going into a restart loop." ([restart policies](https://docs.docker.com/engine/containers/start-containers-automatically/)). That sentence does not mean a fast exit escapes the policy. In Moby's restart manager (v26.1.2), a run of 10 seconds or more resets the restart back-off; a shorter run doubles it, and the policy still decides whether to restart ([restartmanager.go](https://github.com/moby/moby/blob/v26.1.2/restartmanager/restartmanager.go)). *Tested* on Docker Engine 29.2.1: an entrypoint that exits 78 at once was restarted 8 times in about 15 seconds under `on-failure`, with growing gaps; under `on-failure:2` it stopped after 2 restarts; under `unless-stopped` a container that exits 0 at once was also restarted. No exit code stops `always` or `unless-stopped`.
2. **PM2 inside the container.** PM2 restarts crashed children by design, so while it keeps restarting them the container stays up and Docker sees it running. That is not the only outcome: `pm2-runtime` exits (code 2) when no application has been online for a few consecutive checks, unless it is started with `--no-auto-exit` ([Runtime4Docker.js](https://github.com/Unitech/pm2/blob/master/lib/binaries/Runtime4Docker.js)). Once PM2 gives up on a crashing app, the container exits and the Docker restart policy runs the entrypoint again (inference from the code).
3. **Automatic migration on start.** OpenClaw's entrypoint migrates state in place. Before advancing database schemas it saves verified copies as `<database>.pre-startup-migration-<id>.bak`, or `.scoped.bak` archives for fully declared table migrations, which must be restored with `openclaw database restore-migration-backup` rather than by replacing the database file. Retries with the same candidate build, database files and target schemas reuse the first completed backup group. "Startup exits with code 78 when required state cannot be migrated safely," the page says, and it adds: "With a restart policy, Docker, Podman, or Kubernetes may show the Gateway container restarting." The documented recovery is to run the same image once with `openclaw doctor --fix` on the same mounts, then restart the Gateway ([OpenClaw docs](https://docs.openclaw.ai/install/docker)). Hermes writes timestamped backups of `config.yaml` and `.env` before a configuration migration and documents `HERMES_SKIP_CONFIG_MIGRATION=1` "only if you need to inspect or migrate the persisted config manually before letting the new image rewrite it" ([Hermes docs](https://hermes-agent.nousresearch.com/docs/user-guide/docker)); it is a switch for manual inspection, not a way to run services on unmigrated config.

The team's incident fits this pattern. The common ideas in the sources are back up before migrating, stop rather than continue on a failed migration, and give the operator a repair command. Combined with point 1, an exit code alone does not stop the loop; the stop has to be recorded somewhere the next start reads first (section 5.7).

On SQLite, the backup page describes the older method of copying the database file under a shared lock and notes: "If a power failure or operating system failure occurs while copying the database file the backup database may be corrupted following system recovery." The online backup API produces "a bit-wise identical copy of the source database as it was when the copying commenced"; `VACUUM INTO` is another option ([SQLite backup](https://www.sqlite.org/backup.html)). Each of these gives a consistent copy of one database. A platform with several databases plus configuration files gets one consistent recovery point only if nothing writes to any of them while the copies are taken (section 5.6).

Takeover logic belongs in the volume too. OpenClaw's docs say "Keep one Gateway replica per state volume, and stop the old container before starting its replacement"; if the old container stopped abruptly, "allow up to 90 seconds from its last heartbeat for automatic takeover"; the state directory holds "state ownership locks"; and "Do not delete lock files or repeatedly restart competing containers" ([OpenClaw docs](https://docs.openclaw.ai/install/docker)). *Inference:* any "who owns this volume now" decision should be computed from lock and state files in the volume, not from image defaults or environment variables that differ between image generations. Section 5.4 uses a kernel file lock for this, which needs no heartbeat or timeout.

### 4.5 Native modules versus the runtime in the image

The Node ABI guide states the rule for addons built against Node's own headers: an addon compiled against a major "will load successfully when loaded by any Node.js minor or patch version within the major version against which it was compiled," and an application with native addons "has to be recompiled, reinstalled, and redeployed whenever a new major version of Node.js is introduced into the production environment" ([ABI stability](https://nodejs.org/learn/modules/abi-stability)). Node-API is designed to "allow modules compiled for one major version to run on later major versions of Node.js without recompilation," but the same page adds that "other parts of Node.js do not, and any external libraries used from the addon may not" give that guarantee; only an addon that uses Node-API exclusively and checks its external libraries stays compatible across majors ([Node-API](https://nodejs.org/api/n-api.html)). The addons page warns that the V8 API "can, and has, changed dramatically" between releases ([addons](https://nodejs.org/api/addons.html)).

The distribution index exposes Node's module ABI as a `modules` field. As fetched on 2026-12-03: v20.0.0 is 115, v22.0.0 is 127, v24.0.0 is 137, v24.23.0 is still 137, and v26.0.0 is 147 ([dist index](https://nodejs.org/dist/index.json)), consistent with the guide.

For a runtime-only image (inference unless cited):

- The module ABI answers only the Node layer. A compiled addon also depends on platform, CPU architecture, the libc it was linked against and any system libraries it loads, all of which come from the image. A matching `process.versions.modules` is necessary, not sufficient.
- Minor and patch Node updates on the same base OS are the safe case. A Node major change, a different architecture, a switch between glibc and musl, or a new Debian release can each break installed addons, Node-API ones included if they link system libraries.
- The simple rule is to record all of these at install time and, on any difference, rebuild every native module before services start (section 5.9), rather than trying to classify which addons are affected. Whether the platform's SQLite binding compiles native code is unverified.
- Debian release matters. Official tags `node:24` and `node:24-slim` resolved to Bookworm when I read the page, while `node:26` and `latest` resolved to Trixie, and the page advises explicit Debian-suite tags to "minimize breakage when there are new releases of Debian" ([Docker Hub: node](https://hub.docker.com/_/node)). A move from Node 24 to 26 on unsuffixed tags would therefore change the Debian release at the same time.

### 4.6 Reproducibility and supply chain

"What is actually running?" has a short answer in the baked model: an image digest. Kubernetes says tags can move and digests cannot ([Images](https://kubernetes.io/docs/concepts/containers/images/)); Docker notes that digest pinning means "opting out of automated security fixes" and recommends Dependabot pull requests over moving tags, because then "you have an audit trail of when and how the change occurred" ([best practices](https://docs.docker.com/build/building/best-practices/)); BuildKit adds minimal provenance attestations to images by default and can add SBOMs ([attestations](https://docs.docker.com/build/metadata/attestations/)).

In the runtime-only model the digest tells you only the runtime; the application is whatever the upgrade command fetched, when it fetched it, and image attestations say nothing about it. What the platform must provide itself (inference):

- A lockfile-driven install (`npm ci`), so one app version gives one intended dependency set. The lockfile records intent; it says nothing about whether the files on disk still match it.
- Signature and provenance checks: `npm audit signatures` verifies registry signatures and provenance attestations of downloaded packages ([npm audit](https://docs.npmjs.com/cli/v11/commands/npm-audit)). Provenance "does not guarantee the package has no malicious code"; it gives an auditable link to source ([npm provenance](https://docs.npmjs.com/generating-provenance-statements)). By default `npm ci` runs dependency install scripts during the install, so an audit run afterwards cannot undo what those scripts did; section 5.15 orders these steps.
- A status output and start-up log line with image identity, Node version and runtime record, app version and lockfile hash. Hermes keeps image provenance in `/etc/hermes/image-provenance.json` and a build stamp in `/opt/hermes/install-stamp.json`, the baked analog ([Hermes docs](https://hermes-agent.nousresearch.com/docs/user-guide/docker)).

The supply-chain boundary moves from release time to every upgrade on every user's machine; the mitigations exist but are the platform's responsibility.

### 4.7 Security patching of the base OS and runtime

Official images are rebuilt when their base changes: tags are rebuilt "through an update to that library file or as a result of its base image being updated" ([official-images README](https://github.com/docker-library/official-images/blob/master/README.md)). A derived image is a snapshot, though; Docker says rebuild regularly and distinguishes `--pull` (fresh base) from `--no-cache` (re-run build steps) ([build best practices](https://docs.docker.com/build/building/best-practices/)). WordPress's README gives the same warning for its static variant.

An in-container upgrade command patches the application, not the runtime layer. A community OpenClaw image separates updating OpenClaw itself from updating the "Docker image (Node, Chrome, OS packages, shim itself)" ([README](https://github.com/Neoplanetz/openclaw-desktop-docker)), and Discourse separates the web updater from the command-line update for "the latest security releases and newest libraries."

Concrete facts as of 2026-12-03:

- Per the release schedule file, Node 24 ("Krypton") entered Maintenance LTS on 2026-10-20 and reaches end of life on 2028-04-30; Node 26 became LTS on 2026-10-28 ([schedule](https://raw.githubusercontent.com/nodejs/Release/main/schedule.json)). Node says "Production applications should only use Active LTS or Maintenance LTS releases" ([previous releases](https://nodejs.org/en/about/previous-releases)).
- The newest 24.x in the distribution index is v24.23.0 (2026-11-30). The November 2026 security release patched 24.x in v24.22.3, highest severity HIGH ([November post](https://nodejs.org/en/blog/vulnerability/november-2026-security-releases)). Another release for 26.x, 24.x and 22.x is pre-announced to ship "on or shortly after" 2026-12-09, again highest severity HIGH; end-of-life lines are always affected ([December post](https://nodejs.org/en/blog/vulnerability/december-2026-security-releases)). The date is still a plan. I claim no specific exposure for a CLI-plus-services workload.

Inference: under "republish only when the Docker files change," the 2026-12-09 release reaches users only if a release that edits the Docker files happens to ship soon after (options in 5.11).

### 4.8 Tag strategy: latest-only versus semver

Kubernetes and Docker both warn against `latest` for reproducibility; the official-images README gives it a specific meaning: it is really "default," and the image it aliases "should reflect which version or variation of the software users should use if they do not know or do not care which version they use." Agent-adjacent projects differ:

- The Coolify OpenClaw image publishes `<version>` and `latest` and advises: "Pin `coollabsio/openclaw:<version>`" ([README](https://github.com/coollabsio/openclaw)).
- pingtxt's merged change stops pushing `:latest` from `main`: `main` publishes `:main`, a `v1.2.3` tag publishes `:1.2.3` and `:latest`, and pre-releases do not move `:latest` ([PR 44](https://github.com/federico-it/pingtxt/pull/44)).
- n8n's page shows pulling the latest stable version, an exact version, or `next`, which it labels unstable ([n8n docs](https://docs.n8n.io/hosting/installation/docker/)).

For a runtime-only image, `latest`-only is less dangerous than for a baked app, since the app version is not in the tag. The costs (inference): nobody can pin the previous runtime except by digest, and only while the registry still serves that manifest; support must ask for a digest or status output rather than a tag; and a runtime change that breaks the volume (Node major, Debian release) reaches everyone who pulls and recreates, with no opt-out. Under the team's rule on new mechanisms, adding immutable tags is their decision; section 5.14 lists compensations that need no new tags.

## 5. Design Guidance for the Runtime-Only Model

Everything in this section is my synthesis of the sources above and standard container practice. Where a statement rests on a specific source, it is cited; otherwise it is inference. The two code samples are illustrative skeletons; I ran both against temporary directories with a test stub standing in for the app's own commands, including the failure paths listed after each sample.

### 5.1 What the image should still pin

- **Node.js to a major.** The ABI rule makes the major the compatibility boundary for Node itself. Pin it and let minors and patches move on rebuild. If using an official tag, `node:24` resolved to Bookworm in the page I read; use an explicit Debian-suite tag if the OS release matters ([Docker Hub: node](https://hub.docker.com/_/node)).
- **The Debian or Alpine release.** Native binaries link against the libc and system libraries of the image. The Node image page notes that Alpine uses musl, so "software will often run into issues depending on the depth of their libc requirements"; Node-RED documents the same for native modules ([Node-RED docs](https://nodered.org/docs/getting-started/docker)).
- **Tools the installer and app need:** git, build tools if any package compiles, `sqlite3` if the platform shells out to it, CA certificates, `tini`, and `flock` (util-linux, present in the Debian-based `node:22-slim` image I tested). Twelve-factor's view is that tools should not be implicitly present ([Dependencies](https://12factor.net/dependencies)).
- **A non-root user with a fixed UID.** The Node images "provide the `node` user with uid 1000" ([best practices](https://github.com/nodejs/docker-node/blob/main/docs/BestPractices.md)); decide the UID once and document it.
- **Not the app version.** Pinning one "just in case" recreates the skew problem.

The image should also carry a small machine-readable identity (generation, Node major, base OS) that the entrypoint prints and records (inference).

### 5.2 State on the volume

Keep two kinds of files apart (inference):

- **Control files** in one directory, say `.platform/`: the two lock files and the state record. The entrypoint creates this directory before it looks at anything else, so a volume that contains only `.platform/` still counts as empty.
- **Everything else**: the app tree, databases, memory, configuration, caches, backups.

The state record is one small JSON file, written atomically (temporary file, `fsync`, rename, `fsync` of the directory). It holds:

- **`phase`**: `installing`, `ready`, `upgrading` or `maintenance`. Only `ready` lets services start.
- **`install_id` and `owned`** (while installing): an identifier for this install attempt and the paths it is allowed to create, written before it creates any of them (section 5.5).
- **`app`**: the installed release's manifest, copied at install or upgrade: `app_version`, the Node majors it supports, and for each database the oldest schema it can migrate from and the schema it expects.
- **`native`**: the runtime the native modules were built against: `process.versions.modules`, platform, architecture, libc and version, base OS release.
- **`upgrade`** (while upgrading): from and candidate versions, the current step, the backup identifier.
- **`reason`** (in maintenance): what failed and which command resolves it.
- **`lockfile_hash`, `image` and `last_upgrade_result`**: diagnostics for support. They are not integrity checks (section 5.15).

What the record deliberately does not hold is the current schema of each database. That is read from the databases themselves at every start (for example `PRAGMA user_version` or the migrations table), because a migration can advance a database before the record is updated, and a restored backup can move it back.

Precedent for tying an in-volume artifact to the runtime: pingtxt writes the image's version next to the self-updated binary on the `/data` volume and runs that binary only "if that update was installed on this same image." In the merged code, when the image version differs or the updated binary fails to run, it deletes the updated binary and the version file and starts the image's own binary ([pingtxt PR 44](https://github.com/federico-it/pingtxt/pull/44)). That design treats the image as the authority and the volume's update as a cache. The team's design is the reverse: the volume is the authority for the app, so a runtime mismatch leads to a rebuild or a refusal instead of a discard.

### 5.3 The entrypoint: a fixed order of checks

The entrypoint should be a short script that can be killed at any line and re-run. The decisions live in the app's own init command, which the script calls; the script itself only provides the locks, a bounded loop and the three outcomes (start, retry, hold).

```sh
#!/bin/sh
# Illustrative skeleton; the checks and steps live in the app's own
# platform-init command (see decide.js for the order of checks).
set -eu
H=${PLATFORM_HOME:-/home/app}     # the one volume
C="$H/.platform"                  # control files, never counted as user data
mkdir -p "$C"

# Volume ownership for the container's lifetime. fd 8 is inherited on
# purpose by whatever is exec'd below; the kernel drops the lock when the
# last process holding it exits, which in a container means container exit.
exec 8>"$C/owner.lock"
flock -n 8 || { echo "volume is in use by another container" >&2; exit 75; }

# State transitions take the same lock as the in-container upgrade command.
# The subshell scopes fd 9, so the lock is released before exec. set -e does
# not apply inside "( ... ) || rc=$?", hence the explicit exits.
rc=0
(
  flock 9
  for pass in 1 2 3 4 5; do
    action=$(platform-init next-action) || exit 3
    case "$action" in
      start)       exit 0 ;;
      maintenance) exit 3 ;;      # refusal: recomputed on every start
      *) platform-init run "$action" || exit $? ;;
    esac                          # 1 = retryable, 2 = failed and persisted
  done
  exit 3
) 9>"$C/state.lock" || rc=$?

case "$rc" in
  0) exec "$@" ;;                 # e.g. pm2-runtime ecosystem.config.js
  1) echo "first install incomplete; a restart retries it" >&2; exit 1 ;;
  *) exec platform-init hold ;;   # stay up and unhealthy; never migrate again
esac
```

`next-action` reads the state record, the runtime and the actual schemas and returns the one step that must happen next. The order of the checks is the substance:

```js
// decide.js: which step must run before services may start (illustrative).
// state:   parsed .platform/state.json, or null if the file is absent
// rt:      the runtime this container provides (see runtimeOf below)
// actual:  { userData: bool, schema: { dbName: number|null } } read from
//          the volume and from the databases themselves, never from state
function nextAction(state, rt, actual) {
  if (state === null)
    return actual.userData ? ['maintenance', 'data without platform state']
                           : ['install'];
  if (state.phase === 'maintenance') return ['maintenance', state.reason];
  if (state.phase === 'installing') return ['discard-and-install'];
  if (state.phase === 'upgrading') return ['recover'];
  const app = state.app; // copied from the installed release's manifest
  if (state.phase !== 'ready' || !app || !app.schema || !app.nodeMajors)
    return ['maintenance', 'unreadable platform state'];
  if (!app.nodeMajors.includes(rt.nodeMajor))
    return ['maintenance', `image Node ${rt.nodeMajor} not in ${app.nodeMajors}`];
  if (JSON.stringify(state.native) !== JSON.stringify(rt.native))
    return ['rebuild'];
  for (const [db, range] of Object.entries(app.schema)) {
    const v = actual.schema[db];
    if (!Number.isInteger(v)) return ['maintenance', `${db}: schema unreadable`];
    if (v > range.current) return ['maintenance', `${db}: schema ${v} is newer than this app`];
    if (v < range.oldest) return ['maintenance', `${db}: schema ${v} is too old to migrate`];
    if (v < range.current) return ['migrate'];
  }
  return ['start'];
}

function runtimeOf() {
  const h = process.report.getReport().header;
  const os = require('node:fs').readFileSync('/etc/os-release', 'utf8')
    .match(/^VERSION_ID="?([^"\n]*)/m);
  return {
    nodeMajor: Number(process.versions.node.split('.')[0]),
    native: { modules: process.versions.modules, platform: process.platform,
              arch: process.arch, glibc: h.glibcVersionRuntime || 'none',
              os: os ? os[1] : 'unknown' },  // linked system libraries
  };
}

// SemVer precedence, including prereleases: 1.2.0-rc.1 < 1.2.0.
function compareVersions(a, b) {
  const parse = (v) => { const [core, pre] = v.split('+')[0].split(/-(.*)/s);
    return [core.split('.').map(Number), pre ? pre.split('.') : []]; };
  const [ca, pa] = parse(a), [cb, pb] = parse(b);
  for (let i = 0; i < 3; i++) if (ca[i] !== cb[i]) return ca[i] < cb[i] ? -1 : 1;
  if (!pa.length || !pb.length) return Math.sign(pb.length - pa.length);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i], y = pb[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    if (x === y) continue;
    if (nx && ny) return Number(x) < Number(y) ? -1 : 1;
    if (nx !== ny) return nx ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

module.exports = { nextAction, runtimeOf, compareVersions };
```

The rules this encodes:

- **Volume ownership first, then phase, then runtime, then native modules, then schema.** Native modules are rebuilt before any migration, because the migration code itself may load them (a SQLite binding, for instance).
- **Runtime compatibility** is a property of the installed release: its manifest lists the Node majors it supports. An image outside that list is refused, not "fixed," because the fix is a different image or an app upgrade.
- **App version comparison** uses SemVer precedence, prereleases included, and belongs to the upgrade command: a candidate must compare greater than the installed version; equal means nothing to do; lower is refused, because going back is the rollback command's job (section 5.6). `compareVersions` passes the precedence chain from the SemVer 2.0.0 specification (`1.0.0-alpha < 1.0.0-alpha.1 < … < 1.0.0-rc.1 < 1.0.0`) ([SemVer](https://semver.org/spec/v2.0.0.html)).
- **Schema** is checked per database against the installed release's range: newer than expected or older than migratable is a refusal; within range but behind is a migration; unreadable is a refusal.
- **Missing or corrupt version data** is a refusal: no state record with user data present, an unparsable record, a record without the release manifest, or an unreadable schema.
- **One step at a time, then re-check.** Each step commits its own state, and the loop asks again from the top, so a start that finds both a runtime change and a pending migration runs `rebuild`, then `migrate`, then starts. The loop is bounded; services start only on a `start` answer.
- **Refusals and failures are different.** A refusal touches nothing and is recomputed on every start, so pulling the right image or restoring the right backup clears it. A failed step that changed data persists `phase=maintenance`, so a restart never repeats it (section 5.7).
- **Retryable means harmless.** Only steps that have not touched user data (a first install, a native rebuild) return the retry code; the container then exits and the restart policy tries again.

Tested against a temporary volume, with the script run by `dash` and a stub `platform-init` that creates real SQLite files and records schemas with `PRAGMA user_version`:

- With the service running after `exec`, a second process could take `state.lock` at once, and `owner.lock` stayed held; a second entrypoint on the same directory exited 75. The earlier version of this sample, which took the lock with `exec 9>…; flock 9` and then `exec "$@"`, kept the lock held by the service, so an in-place upgrade taking the same lock would have blocked.
- A crash in the middle of the first install left `phase=installing`; the next start discarded the paths recorded as owned and installed again. A registry failure returned the retry code and the next start completed.
- A volume with data but no state record, and a corrupt state record, both held in maintenance without starting the service. A volume holding only `.platform/` lock files installed normally.
- A record saying schema 5 with the database already at 6 held in maintenance.
- A record built for module ABI 127 with a database one schema behind ran `rebuild`, then `migrate`, then started.
- A crash after the first of two databases was migrated left `phase=upgrading`; the next start restored both databases from the recovery point and persisted maintenance; the start after that did not attempt the migration again.

### 5.4 Locks and volume ownership

Two locks, two purposes (inference, with the behavior tested as described):

- **`owner.lock`: one container per volume.** The entrypoint opens it on a file descriptor that stays open in whatever it `exec`s, and takes it with `flock -n`. A second container on the same volume fails to get it and exits. *Tested:* with two containers on one named volume, the second was refused while the first ran; after the first was killed with SIGKILL, a new container got the lock at once. There is no heartbeat, no PID file and no takeover timeout: the kernel releases the lock when the last process holding the descriptor exits, and in a container all processes exit together. This replaces OpenClaw-style time-based takeover with a rule that has no window in which two processes both believe they own the volume.
- **`state.lock`: one state transition at a time.** The entrypoint takes it in a subshell for its checks and steps and releases it before `exec`, as Nextcloud does. The in-container upgrade, rollback and repair commands take the same lock for their whole run and re-read the state record after they get it, never before, so a decision is never made on a record another process was about to change.
- **The upgrade command runs only in the owning container.** At start the entrypoint writes a random boot identifier to a container-local path (for example under `/run`) and, while holding `owner.lock`, the same identifier into the volume. The upgrade command refuses to run unless the two match. A one-off `docker run … upgrade` on the same volume goes through the entrypoint like any other start: while the main container runs it cannot get `owner.lock`; when nothing runs, it becomes the owner and upgrades offline.

Whether `flock` behaves the same on every volume driver and network filesystem is something I did not verify; test it on the storage the users actually have. Docker's documentation notes that "bind mounts are dependent on the directory structure and OS of the host machine" while volumes are managed by Docker ([Docker volumes](https://docs.docker.com/engine/storage/volumes/)), so lock behavior can differ between them. The tested case is a local named volume.

### 5.5 First start as a transaction

A first start may download, build, create databases and seed configuration. To make every interruption recoverable without a human (inference, tested with the stub as described in 5.3):

1. **Recognise an empty volume.** Nothing outside `.platform/` and no state record. Anything else without a state record is refused (section 5.13).
2. **Write the intent first.** `phase=installing`, a new `install_id`, and the list of paths this install may create (for example `app/`, `data/`, the default config file). Nothing else exists yet.
3. **Install the release into a temporary directory under the volume,** with `npm ci` and the integrity steps in 5.15, then rename it into place. Re-runnable: the whole directory is discarded on retry.
4. **Create and seed databases and configuration.** Re-runnable only by discarding and recreating them, which is safe because services have never run: nothing in them came from the user.
5. **Write `phase=ready`** with the release manifest and the runtime record. This is the commit point.

On the next start, `phase=installing` means "our own leftovers": the entrypoint deletes exactly the recorded paths and starts again from step 2. Because services start only after step 5, no user data can exist in those paths. A volume with data and no record is never treated as leftovers. That one rule removes the conflict between "retry a failed first start" and "refuse an old volume": the record says which case it is.

Two practical additions: a Docker `HEALTHCHECK` with a `--start-period` long enough for a first install on a slow network, and a documentation line that the first start needs network access to the package registry, because the user's firewall is part of your installer.

### 5.6 Upgrades and migrations: one recovery protocol

The upgrade command runs in the same container as the services it replaces, which has no counterpart in the baked model. The steps below give one protocol for upgrades started by the command and for migrations the entrypoint finds pending at start (inference; the boot-time migration path was tested with the stub as described in 5.3).

1. **Lock and check.** Take `state.lock`; re-read the record; require `phase=ready`; run the same checks as the entrypoint. The candidate must compare greater than the installed version; its manifest must list the image's Node major; every database's actual schema must be within the candidate's `oldest`…`current` range.
2. **Stage.** Install the candidate into its own release directory beside the current one, with the integrity steps in 5.15, and run its self-test without opening the live databases. Nothing in use has changed; on failure delete the directory and stop.
3. **Record intent.** Write `phase=upgrading`, from and candidate versions, a new backup identifier, `step=stopping`.
4. **Stop every writer.** Stop all services and scheduled jobs through PM2 and wait until their processes have exited, not just been signalled. The upgrade command now holds `state.lock` inside the only container that can own the volume, so nothing else writes. The upgrade command must not itself be a descendant of any service it stops: PM2's `treekill` option defaults to true, so stopping an app also kills its child processes ([PM2 schema.json](https://github.com/Unitech/pm2/blob/master/lib/API/schema.json)). *Inference:* when the agent starts its own upgrade, it should hand off to a process outside the services' process trees (for example `docker exec … platform upgrade`, or a double fork that leaves the upgrader reparented to the init process) and only then report that the upgrade has begun.
5. **Take one recovery point.** Copy every database with the backup API or `VACUUM INTO`, copy the configuration files, and note the current release directory (kept on disk). Write a manifest of the backup (files, sizes, hashes, from and candidate versions) last, then set `step=backed-up`. The SQLite backup API gives one consistent database; stopping the writers first is what makes all databases and configuration belong to the same moment.
6. **Switch.** Atomically repoint the current-release link to the candidate; `step=switched`.
7. **Migrate.** Run the candidate's migration command, with no services running; `step=migrated` only after every database succeeded.
8. **Probe.** Start the candidate's services in a probe mode that does not accept normal work (no message intake, no scheduled jobs) and run the candidate's own health command against it. This avoids a circular dependency: the probe does not read `phase=ready`, which is not yet written.
9. **Commit.** Write `phase=ready` with the candidate's manifest and the runtime record, then restart the services normally. Keep the previous release directory and the recovery point until the next successful upgrade.

What happens on failure:

- **Failure while the command is still running** (a step returns an error): stop services, restore the recovery point (databases, configuration, release link), write `phase=ready` for the previous version with the failure noted, restart the previous services. If the restore itself fails, write `phase=maintenance` with the reason.
- **Crash or container stop during the protocol:** the next start finds `phase=upgrading` and runs `recover`. Before `step=backed-up` nothing in use changed, so it discards the staged release and returns to the previous `ready` state. From `step=backed-up` on, it restores the recovery point and then persists `phase=maintenance` saying what was interrupted. The operator chooses `resume` (start the restored previous version) or a new upgrade. An interrupted upgrade is never retried automatically; the cause of the crash is unknown, and a person deciding once is cheaper than an automatic loop.
- **A migration found pending at start** (for example after restoring older data under a newer app) runs steps 3–5 and 7–9 without staging or switching, under the same rules.
- **A crash after commit** (the new version passes the probe, then fails in normal work) is outside the transaction. An optional backstop: the entrypoint counts starts in the state record and the health command resets the count after the services have stayed healthy for some minutes; above a limit, the entrypoint persists maintenance and offers rollback.
- **Rollback** is the same protocol in reverse, run on request: stop writers, restore the kept recovery point and release, commit `ready` for the previous version. Data written since the upgrade is lost, and the rollback command should say so before it starts. It also needs the previous release's native modules to match the current runtime, which the entrypoint checks on the next start.

OpenClaw's documentation is the closest published counterpart: backups before schemas advance, reuse of a completed backup group on retry under stated conditions, a distinct exit code and a repair command ([OpenClaw docs](https://docs.openclaw.ai/install/docker)). Home Assistant's Supervisor rolls back when an update "fails to start" ([Supervisor docs](https://contributors.home-assistant.io/os/supervisor/)). Nextcloud's pre- and post-upgrade hooks are a model for letting third-party components act around the transaction ([README](https://raw.githubusercontent.com/nextcloud/docker/master/README.md)).

### 5.7 Restart policy, maintenance state and health checks

A failed migration must not be retried by an automatic restart, and section 4.4 shows that neither an exit code nor exiting before PM2 starts guarantees that. The remaining options (inference, with the first one tested):

- **Persisted maintenance, container stays up (recommended).** On a failed step the init command writes `phase=maintenance` with a reason. The entrypoint checks the record before anything else, and in maintenance it `exec`s a small holder process instead of the services: it logs the reason, keeps `owner.lock`, and lets the operator run `docker exec … platform repair`, `resume` or `rollback` in the same container. *Tested* with `--restart unless-stopped`: a container whose start script found a maintenance flag on its volume stayed running with zero restarts, reported `unhealthy`, and after `docker restart` held again without re-running the step it had recorded.
- **Exit with a bounded policy.** `--restart on-failure:N` stops after N restarts (tested with N=2). This works only if every user runs that policy; `unless-stopped`, which many compose files use, restarts forever.

Health checks then report state; they do not repair it:

- Docker's `HEALTHCHECK` defaults are a 30-second interval and timeout, three retries and a `--start-period` of 0 seconds; probe failures during the start period "will not be counted towards the maximum number of retries," and exit code 0 means healthy and 1 unhealthy ([Dockerfile reference](https://docs.docker.com/reference/dockerfile/)). On plain Docker Engine an unhealthy status is reported, not acted on; the tested maintenance container stayed `unhealthy` with no restart. Kubernetes liveness probes are different: on failure "the kubelet kills the container" and restarts it ([Kubernetes probes](https://kubernetes.io/docs/tasks/configure-pod-container/configure-liveness-readiness-startup-probes/)). Do not map a maintenance state onto a liveness probe, or the orchestrator recreates the loop.
- The health command should report healthy only when `phase=ready`, every service PM2 manages is online and its restart count is not climbing, and the databases open. It should not only check that PM2 is running.
- It should not depend on the package registry, or a registry outage marks healthy agents unhealthy.

### 5.8 PID 1, signals and PM2 in a container

The Node project's Docker guidance says "Node.js was not designed to run as PID 1," and such a process "will not respond to `SIGINT`" and similar signals; the fixes are `docker run --init` or Tini in the image, and `CMD ["node","index.js"]` rather than npm so signals are not swallowed ([docker-node best practices](https://github.com/nodejs/docker-node/blob/main/docs/BestPractices.md)). The Tini README: "All Tini does is spawn a single child (Tini is meant to be run in a container), and wait for it to exit all the while reaping zombies and performing signal forwarding" ([Tini README](https://github.com/krallin/tini/blob/master/README.md)).

The Docker build guide ends its entrypoint example with `exec "$@"` and explains that `exec` makes "the final running application" become "the container's PID 1," so it receives the container's signals ([Docker build best practices](https://docs.docker.com/build/building/best-practices/)); with Tini as PID 1, the same `exec` makes the application Tini's direct child, which is what Tini forwards signals to. The Dockerfile reference adds that exec-form `ENTRYPOINT` receives `docker stop`'s signal, while shell form runs under `/bin/sh -c`, "which does not pass signals," so `docker stop` waits and then sends SIGKILL (about 10 seconds versus about 0.2 in the page's example) ([Dockerfile reference](https://docs.docker.com/reference/dockerfile/)). `docker stop` sends SIGTERM and the default timeout is 10 seconds for Linux containers ([docker stop](https://docs.docker.com/reference/cli/docker/container/stop/)). PM2's page calls `pm2-runtime` "a drop-in replacement Node.js binary for containers" and says that by default PM2 waits 1600 ms before a final SIGKILL (`kill_timeout`); the page does not mention PID 1 or zombie reaping ([PM2 Docker docs](https://pm2.keymetrics.io/docs/usage/docker-pm2-nodejs/)). `pm2-runtime` exits when no application has stayed online, unless started with `--no-auto-exit` ([Runtime4Docker.js](https://github.com/Unitech/pm2/blob/master/lib/binaries/Runtime4Docker.js)).

Putting this together (inference):

- Run `tini` (or `--init`) as PID 1, then the entrypoint, then `exec pm2-runtime` on an ecosystem file in the foreground. Do not start the PM2 daemon in the background and tail a log.
- Make the stop budget consistent: service shutdown time (SQLite checkpoints) must fit within PM2's `kill_timeout`, which must fit within Docker's stop timeout. PM2's 1.6-second default is short for services that flush databases.
- Decide deliberately whether `pm2-runtime` may auto-exit. Exiting hands the problem to the restart policy, which re-runs the entrypoint; the checks in 5.3 make that safe, and the optional start counter in 5.6 turns a persistent failure into maintenance.
- An init matters when the app spawns child processes (installers, headless browsers), which otherwise create zombies.
- PM2's startup generator targets host init systems ([PM2 startup](https://pm2.keymetrics.io/docs/usage/startup/)); in a container the runtime is the boot manager. Rebuilding the process list from the ecosystem file rather than `pm2 save`/`resurrect` avoids a dependency on a dump in the volume. That is my design preference, not something the PM2 pages state.

### 5.9 Native modules after a runtime change

The `rebuild` step in 5.3 runs when the recorded runtime differs from the current one in Node module ABI, platform, architecture, libc or base OS release (inference):

- Rebuild every native module in the installed release (`npm rebuild`), which either compiles (build tools in the image) or downloads prebuilt binaries (network). Either way it is a networked step like the first install, and it is retryable because it changes no user data.
- Commit the new runtime record only after the rebuild and a load test of the native modules succeed; a crash in between leaves the old record, so the next start rebuilds again.
- If the installed release does not support the image's Node major at all, rebuilding does not help; the entrypoint refuses and points to an app upgrade or the previous image.
- Pinning Node 24.x keeps this quiet between releases; the first move to a new major, or a base OS change on an unsuffixed tag, triggers a rebuild on every volume.

### 5.10 Volume layout and backups

One volume for everything the app owns: Jenkins ("All Jenkins data lives in there - including plugins and configuration," [README](https://github.com/jenkinsci/docker/blob/master/README.md)), Node-RED's `/data`, and Nextcloud's `/var/www/html` with an exclude list. Split by owner: Hermes keeps the root-owned, read-only application at `/opt/hermes` and state in `/opt/data`, with on-demand installs under `/opt/data/installs` so they survive container recreation and image updates ([Hermes docs](https://hermes-agent.nousresearch.com/docs/user-guide/docker)); OpenClaw lists separate writable locations (`/state`, workspace, cache, `/tmp`) for read-only root filesystems ([OpenClaw docs](https://docs.openclaw.ai/install/docker)).

Why one home volume suits the team's design (inference): app tree, state record, databases and memory can be saved and restored as one unit, so the record's app version and schema ranges match the files beside it (with split volumes you can restore data from time T and keep the app from T+1); it matches the per-user home that non-container users already have; and Docker documents volumes as easier to back up or migrate than bind mounts ([Docker volumes](https://docs.docker.com/engine/storage/volumes/)).

Costs to manage:

- **A backup is consistent only if taken without writers.** Archiving the volume while services run can capture the app tree, the state record and each database at different moments. Either stop the container first (`docker stop`, archive the volume with a one-off container, `docker start`), or use the platform's own backup command, which stops writers inside the container and takes the recovery point of 5.6. Restoring an archive restores the state record with it, and the entrypoint's schema check then confirms that the record and the databases agree.
- **Image content over the mount point is hidden.** Docker populates an empty volume from the image directory at first mount, but if the volume holds data, "the pre-existing files are obscured by the mount" ([Docker volumes](https://docs.docker.com/engine/storage/volumes/)). Skeleton files the image puts in the home directory reach only new volumes, so the entrypoint must write anything it needs explicitly. This may explain why older volumes behaved differently from fresh ones (inference).
- **Caches travel with backups.** Keep npm cache and build output in a named subdirectory that can be excluded or deleted.
- **Ownership.** Jenkins and Node-RED both document UID problems with bind mounts; prefer a named volume and a fixed UID.

### 5.11 Rebuilding the runtime when Node needs a security release

Node security releases arrive on their own schedule: posts dated 2026-06-18, 2026-07-29, 2026-10-21 and 2026-11-11, and a December post (updated 2026-12-02) for a release planned on or shortly after 2026-12-09 ([vulnerability blog](https://nodejs.org/en/blog/vulnerability/)), five in about six months.

Options, least to most new machinery (all inference, each a team decision):

1. **Release-time rule.** Add a release checklist step: has the pinned Node line had a security release since the last image publish? If so, rebuild and republish. No new machinery, but tied to release cadence.
2. **Calendar rule.** Rebuild and republish within a stated number of days of each Node security release, even with no Docker file change. This is an exception to the current policy.
3. **Staleness warning in the upgrade command.** It already runs in the container and can read `node --version`; it could compare against a minimum from release metadata and print "pull the latest image and recreate the container." This makes staleness visible without rebuild automation, but it is new behavior with its own maintenance cost.
4. **Unattended OS or Node updates inside the container.** Not recommended: it makes contents non-reproducible, and I found no source recommending it for containers.

Whether a rebuild actually picks up the patched Node depends on how the Dockerfile gets Node (inference from the Docker build guide's description of `--pull` and `--no-cache`, [Docker guidance](https://docs.docker.com/build/building/best-practices/)):

- `FROM node:24-…` by tag: `docker build --pull` fetches the rebuilt official image, which carries the new 24.x once Docker's official image has been rebuilt; that can lag the Node release.
- `FROM node:24-…@sha256:…` by digest: `--pull` fetches the same digest again, so nothing changes until the digest is updated (by hand or by a Dependabot pull request).
- Node installed in its own layer (from a tarball, apt or a version manager) on another base: `--pull` refreshes only the base; the Node version in that layer must be bumped, and `--no-cache` is needed if the step would otherwise be reused from cache.

In every case, the release step should check `node --version` inside the built image against the patched version before publishing.

### 5.12 Telling users which image they need

What users need to know (documentation, not mechanism):

- That this image is runtime-only, that the app installs on first start (and needs network access), and the name of the volume that holds everything.
- That the app upgrades with the platform's upgrade command inside the running container, and that the image only carries the runtime. People are conditioned by the baked model: Home Assistant, GitLab, n8n and Nextcloud all say "pull the new image." The runtime-only image inverts the usual instruction, so the README should say it first.
- That `docker pull` only downloads the new image; a running container keeps the old runtime until it is recreated. The runtime update is: `docker pull <image>`, then `docker stop <name>` and `docker rm <name>`, then the same `docker run` command as before with the same `-v <volume>:/home/app` (or `docker compose pull` followed by `docker compose up -d`, which recreates the service). The volume name is what must not change; `docker compose down -v` deletes it.
- How to see the current state: image digest, Node version and runtime record, app version, phase. Support requests need one status command whose output is pasted into issues.
- When a pull and recreate is required: Node major changes, Debian release changes, or the Node security patches discussed above.

pingtxt's change is a small, working precedent for telling users: for agents that cannot update themselves, the hub's message now says "pull the latest image (it keeps updates in /data) or update the image yourself" ([pingtxt PR 44](https://github.com/federico-it/pingtxt/pull/44)). Discourse's UI does something similar when the base image is too old, according to the forum thread I opened (section 3.7).

### 5.13 Handling users on the older baked images

Not migrating old instances aligns with Home Assistant's 2025 deprecation: announce, set a window, recommend backup and restore, and accept that people may stay put ([HA blog](https://www.home-assistant.io/blog/2025/05/22/deprecating-core-and-supervised-installation-methods-and-32-bit-systems/)). Practical points (inference):

- **The risky case is "old volume mounted into the new image," not "old image."** In the baked model the volume held data only. Mounting it into a runtime-only image would trigger a first-start install and an automatic migration on older-schema data: the situation behind the reported crash loop.
- **Refuse it.** A volume with data outside `.platform/` and no state record is held in maintenance with a message pointing to the manual path (section 5.3, tested). This is not optional in this design: it is the same rule that lets a failed first start be retried safely (section 5.5). Jenkins' `TRY_UPGRADE_IF_NO_MARKER` exists because marker-less volumes happen; here the equivalent decision is "refuse" rather than "try."
- **Document the manual path:** export with the platform's own tooling, start a fresh volume on the runtime-only image, import, and say what is and is not carried (memory, component installs, configuration).
- **State a support position.** Old images keep working until pulled, with no migration promise. HA's line that becoming unsupported "doesn’t mean you can’t keep running it" is a model.
- **Same name, incompatible layout.** If old and new images share a name and `latest`, someone re-running an old container recipe gets the new layout over an old volume. The refusal above turns that into a clear message instead of a migration attempt.

### 5.14 Tags without adding mechanisms

With `latest` only, these compensations need no new tags (inference): print the image identity at every start and in the status command; record each published digest in release notes so a user can pin `image@sha256:...` ([Kubernetes: Images](https://kubernetes.io/docs/concepts/containers/images/)); and keep the publish rule narrow and written down, as pingtxt does by moving `:latest` only on release tags ([PR 44](https://github.com/federico-it/pingtxt/pull/44)). A recorded digest is restorable only while the registry still serves that manifest; once `latest` moves, the old manifest is untagged, and I did not verify how long the registry used keeps untagged manifests. If immutable tags are ever wanted, the Node image's major/minor/patch/OS-suffix scheme is a worked example ([Docker Hub: node](https://hub.docker.com/_/node)); I flag it as an option only.

### 5.15 Install scripts and integrity

Two promises are easy to overstate here (inference unless cited):

- **Order the install steps so checks come before code runs.** `npm ci` runs dependency install scripts unless `--ignore-scripts` is set; npm 11 adds an `allowScripts` policy in `package.json` and a `strict-allow-scripts` setting that turns unreviewed install scripts from a warning into an error ([npm ci](https://docs.npmjs.com/cli/v11/commands/npm-ci)). One workable order: `npm ci --ignore-scripts`, then `npm audit signatures`, then run install scripts only for an allowlist (`npm rebuild <package>`), then the release's self-test. Running `npm audit signatures` after a plain `npm ci` verifies the packages but cannot undo what their scripts already did.
- **A lockfile hash is not an integrity check.** It shows which dependency set was intended. It does not detect changed files in the app tree or `node_modules`, and a process running as the same UID as the app can rewrite both the files and the state record. A real start-time check needs a reference the agent cannot write, for example a signed per-release manifest of file hashes verified with a key in the image, or a file owner the agent cannot write to (section 6.4). Without one, record the hash for diagnostics and do not call it verification.

## 6. AI Agent Platforms Specifically

AI agent platforms stress this design in ways web applications do not.

### 6.1 What the open-source agent projects actually do

I read the Docker documentation of two open-source agent projects:

- **Hermes Agent** says the image "is stateless and can be upgraded by pulling a new version without losing any configuration." The application is in `/opt/hermes`, root-owned and read-only to the runtime user. State (`.env`, `config.yaml`, `SOUL.md`, sessions, memories, skills, cron, hooks, logs, `state.db`) lives in the `/opt/data` volume, described as "the single source of truth for all Hermes state." In the page's words, "hermes update refuses image-owned code changes; replace the image to update the application." Agent self-improvement is limited to skills, memory, plugins and config under `/opt/data`. On each boot, an init stage fixes ownership, seeds missing config, runs config migrations (with backups) and syncs bundled skills ([Hermes Docker docs](https://hermes-agent.nousresearch.com/docs/user-guide/docker)).
- **OpenClaw** says pulling a new image is the update path and that `openclaw update` inside the official image "does not replace its code"; it tells you to pull and recreate instead. State lives in a volume. On boot, the entrypoint migrates state in place with the verified-backup behavior described in section 4.4 ([OpenClaw Docker docs](https://docs.openclaw.ai/install/docker)).

Both are baked-image designs with a carefully separated state volume and with migrations that run at start under backup. Neither supports a runtime-only mode in its official image.

### 6.2 Community packaging shows why the line is drawn

Community images of OpenClaw explore the other side; these are third-party packagings, not upstream recommendations:

- A Coolify-oriented image blocks `npm install -g openclaw` and `openclaw update` inside the container because a global npm install "lands on `/data/npm-global`, which stays on the volume" and "would hide the binary from later image tags." It advises pinning versions and warns that tracking `latest` with automatic redeploys "follows breaking releases as well" ([coollabsio README](https://github.com/coollabsio/openclaw)).
- A desktop-style image supports in-container `openclaw update` but installs to a path outside the home volume, deliberately, to prevent "a stale user-installed `openclaw` from shadowing the image-baked version"; an in-place update reverts when the container is recreated ([Neoplanetz image](https://github.com/Neoplanetz/openclaw-desktop-docker)).
- Another image has `OPENCLAW_AUTO_UPDATE` (default false) that runs `openclaw update` every time the container starts ([fourplayers image](https://hub.docker.com/r/fourplayers/openclaw)): the update-on-every-start end of the spectrum.

The first two describe one problem from opposite sides: *an updated app in the persistent volume outlives and can shadow whatever a newer image brings.* A pure runtime-only image avoids shadowing because it has no app to shadow; the risk returns if the image ever carries an app copy "for convenience."

### 6.3 Self-upgrade lost on recreate

The opposite failure is documented in two small projects. A pull request to Agent Zero describes self-updates vanishing silently after `docker compose down/up`, image pull and recreate, Watchtower or a host reboot, and proposes a breadcrumb file on the persistent volume that `initialize.sh` uses to re-apply the update. It was not merged; a bot closed it for inactivity on 2026-09-10 ([PR 1454](https://github.com/agent0ai/agent-zero/pull/1454)). The merged pingtxt change puts the updated binary on a volume and ties it to the image version with a file next to it ([PR 44](https://github.com/federico-it/pingtxt/pull/44)). The team's design already puts the app on the volume; what it still needs is the state record and the rule that a changed runtime triggers a rebuild or a refusal (sections 5.2 and 5.9).

### 6.4 Agent-specific considerations

1. **The home directory is the product.** Memory, skills, history and credentials are the accumulated value; the application is replaceable. Hermes calls `/opt/data` the single source of truth; OpenClaw says back up state before upgrading and not to delete state or lock files to get around errors. A single home volume makes the same statement structurally. Protect it first: a recovery point before every upgrade, a documented restore, and no automatic step that can destroy it. (`docker compose down -v` deletes the volume, as both community OpenClaw READMEs warn.)
2. **The upgrader is the thing being upgraded.** An upgrade the agent starts itself must run outside the agent's own process tree, or step 4 kills it. Then stage, stop writers, back up, switch, migrate, probe, commit, and keep the previous release (5.6).
3. **Writable code is a trust boundary.** Hermes makes its application tree root-owned and read-only and confines self-improvement to skills, memory, plugins and config. A runtime-only model needs the tree writable by whoever runs the upgrade. *Inference:* if the agent and the upgrader run as the same user, anything that can make the agent run commands can change its own code and its state record, and the change survives container recreation. The effective fix is a different identity: the upgrader owns the app tree, the agent's services run as a user that can read it but not write it. A start-time integrity check helps only with a reference the agent cannot write (5.15). Keep agent-writable content (skills, memory, plugin output) outside the application tree. In a baked image, recreation resets the code; here it does not.
4. **Agents are stateful during upgrades.** Open sessions, scheduled jobs and in-flight tool calls exist. *Inference:* connections such as WebSocket sessions drop when services stop or the container is recreated. Drain or checkpoint work before step 4 of 5.6 and make scheduled jobs tolerate a missed window, in line with twelve-factor's guidance on robustness against sudden death ([Disposability](https://12factor.net/disposability)).
5. **Several components share one home.** With a component installer, the state record (or a manifest next to it) should list component versions and their schema ranges too, and the recovery point should cover their databases.
6. **Single owner per home.** Two containers on one agent home can double-act on messages and corrupt SQLite; `owner.lock` prevents the second from starting (5.4).
7. **Ownership decisions come from the volume.** Whether an agent takes over, resumes or resets a prior session depends on state, so it must be read from state, not from defaults in whichever image starts.

## 7. Checklist

A concrete, ordered checklist for the runtime-only model. Items marked "optional" are new mechanisms worth weighing against their cost.

**Image**
- [ ] Node pinned to a major (24.x); Debian or Alpine release stated in the Dockerfile; glibc or musl choice documented.
- [ ] Tools the installer and app need are installed, including `tini`, `flock` and CA certificates.
- [ ] Non-root user with a fixed UID; documented.
- [ ] Image identity (generation, Node major, base OS) available at a known path and printed at start.
- [ ] `ENTRYPOINT` in exec form with Tini; the entrypoint ends with `exec "$@"`.
- [ ] `HEALTHCHECK` with a start period that covers first install and migration.
- [ ] Stop timeout reviewed against service shutdown times.

**State and entrypoint**
- [ ] Control files in `.platform/`; a volume with only `.platform/` counts as empty.
- [ ] State record written atomically; schema always read from the databases.
- [ ] `owner.lock` held for the container's lifetime; a second container exits.
- [ ] `state.lock` taken in a subshell and released before `exec`; the upgrade, rollback and repair commands take the same lock and re-read state inside it.
- [ ] Checks in order: ownership, phase, Node major in the release's range, runtime record, schema range per database.
- [ ] Bounded loop of steps; services start only when every check passes.
- [ ] Data without a state record, a corrupt record or an unreadable schema: held in maintenance.

**First start**
- [ ] Install intent and owned paths recorded before anything is created.
- [ ] Leftovers of an interrupted install discarded and the install restarted; nothing else ever deleted.
- [ ] Retry only for steps that changed no user data.

**Upgrade and migration**
- [ ] Candidate compared with SemVer precedence; equal is a no-op, lower is refused.
- [ ] Candidate staged and verified beside the current release.
- [ ] All writers stopped before the recovery point; every database and the configuration copied in the same window; backup manifest written last.
- [ ] Migration, then a probe that accepts no normal work, then commit.
- [ ] Failure with the command alive: restore and return to the previous version. Crash: restore and persist maintenance; never retried automatically.
- [ ] Previous release and recovery point kept until the next successful upgrade; rollback command states what data it discards.
- [ ] Start counter that turns a post-upgrade crash loop into maintenance (optional).

**Runtime and supervision**
- [ ] PID 1 is an init; PM2 runs as `pm2-runtime` in the foreground; auto-exit behavior chosen deliberately.
- [ ] Service graceful-stop time is less than PM2's `kill_timeout`, which is less than Docker's stop timeout.
- [ ] Failed steps persist maintenance; maintenance holds the container up, unhealthy, with repair commands available through `docker exec`.
- [ ] Health command reads application state (phase, PM2 status and restart counts, databases open), not just "PM2 is up"; no liveness probe mapped to it.
- [ ] Native modules rebuilt when Node module ABI, platform, architecture, libc or base OS differ from the record.

**Volume**
- [ ] One named volume for the home directory; layout documented (control files, data, app, cache).
- [ ] Backups taken with the container stopped or by the platform's own backup command.
- [ ] Caches in a known subdirectory that can be deleted.
- [ ] No files that the platform depends on exist only in the image's home directory.
- [ ] Backup and restore instructions tested on a fresh volume.

**Release and security**
- [ ] Release checklist step: has the pinned Node line had a security release since the last image publish? If yes, rebuild so that the new Node is actually picked up (tag, digest or Node layer, see 5.11) and check `node --version` in the built image.
- [ ] Upgrade command warns when the container's Node is older than the platform's recommended version (optional).
- [ ] Digest of every published `latest` recorded in release notes, with the registry's retention of untagged manifests checked.
- [ ] `npm ci --ignore-scripts`, `npm audit signatures`, then allowlisted install scripts.
- [ ] Status command prints image digest or generation, Node version and runtime record, app version, phase, lockfile hash.
- [ ] Agent services run as a user that cannot write the app tree (optional, see 6.4).

**Users**
- [ ] README says first: this image is runtime-only; first start needs network access; the app upgrades inside the container; a pull only changes the runtime after the container is recreated with the same volume.
- [ ] Documented manual path for users on older baked images; an old volume is refused, not migrated.
- [ ] Support position stated (no automatic migration).

## 8. Comparison: Baked vs Runtime-Only (and the Hybrid)

**Baked image**
- **Upgrade unit:** the image.
- **Reproducibility:** strong (digest).
- **Rollback:** older image plus state restore.
- **Registry needed for upgrades:** yes, an image pull.
- **Container runtime access needed to upgrade:** yes, by the user or an orchestrator.
- **First start:** fast and offline-capable.
- **Same upgrade path as non-container users:** no.
- **Security patching of OS and Node:** rebuild the image.
- **Code integrity after compromise:** reset by recreate.
- **Native module risk:** fixed at build.
- **Typical failure:** data newer than code.
- **Fits:** orchestrated infrastructure and teams that release immutable artifacts.
- **Observed in:** Hermes, OpenClaw (official docs), GitLab, n8n, Ghost, Home Assistant Container.

**Runtime-only, app in the volume**
- **Upgrade unit:** the app upgrade command in the container; the image only for the runtime.
- **Reproducibility:** image digest plus state record plus lockfile; the platform must record them.
- **Rollback:** a platform feature (recovery point plus previous release).
- **Registry needed for upgrades:** the package registry, reachable from the container; an image pull only for the runtime.
- **Container runtime access needed to upgrade:** no.
- **First start:** slow; needs network; can fail on user machines.
- **Same upgrade path as non-container users:** yes.
- **Security patching of OS and Node:** rebuild the image and recreate containers; app upgrades do not help.
- **Code integrity after compromise:** persists in the volume.
- **Native module risk:** a runtime change can break installed modules until rebuilt.
- **Typical failure:** image, app and data skew; interrupted installs and migrations.
- **Fits:** self-managed platforms with their own upgrader and installer.
- **Observed in:** WordPress (after first start), Jenkins plugins, Node-RED nodes.

**Hybrid (for example Nextcloud, Discourse)**
- **Upgrade unit:** both, with a coupling rule.
- **Reproducibility:** mixed.
- **Rollback:** image plus state restore.
- **Registry needed for upgrades:** both.
- **Container runtime access needed to upgrade:** partly.
- **Same upgrade path as non-container users:** partly.
- **Security patching:** rebuild the image; a web updater for the app.
- **Code integrity after compromise:** persists in the volume.
- **Typical failure:** an old image blocks the in-app upgrade.
- **Fits:** applications with their own updater and heavy OS-level dependencies.

## 9. Gaps, Unverified Points and Open Questions

Not verified (flagged in the text or left out):

- **GitLab:** upgrade-path and downgrade rules; the pages I opened were indexes pointing elsewhere.
- **n8n, Ghost, code-server:** where community nodes land relative to the volume; Ghost's content volume path; code-server's upgrade model. The pages were silent.
- **Node-RED:** whether a Node major change in a new image breaks nodes in `/data`; the documentation is silent.
- **Discourse:** the exact rule that blocks the web upgrader on an old image; I verified only a maintenance-guide comment.
- **Home Assistant Supervisor:** update mechanics.
- **`flock` on network filesystems and volume drivers other than a local named volume**, **whether the platform's SQLite binding compiles native code**, and **registry retention of untagged manifests:** not checked.
- **PM2 behavior** is read from `Runtime4Docker.js`, not run; the Docker restart-policy and health-status behavior was run on one Docker Engine version (29.2.1).
- **The samples in section 5** were run with a stub in place of a real platform; they show the control flow and lock behavior, not a production implementation.
- **Node security pages** also listed CVE-level detail that I did not cross-check; I rely only on dates, affected lines, the highest severity rating (HIGH) and the distribution index showing v24.22.3 and v24.23.0.

Open design questions for the team (decisions, not recommendations):

1. Is a Node security release a reason to republish the image when the Docker files are unchanged?
2. Should the upgrade command warn when the container's Node is stale?
3. Should agent services and the upgrader run as different identities?
4. Should a post-upgrade crash loop be turned into maintenance automatically (start counter), or left to the operator?
5. Does `latest` need a companion immutable tag once the first Node major change is due?

## References

Methodology and norms
- [The Twelve-Factor App: Build, release, run](https://12factor.net/build-release-run)
- [The Twelve-Factor App: Dependencies](https://12factor.net/dependencies)
- [The Twelve-Factor App: Disposability](https://12factor.net/disposability)
- [Kubernetes: Images](https://kubernetes.io/docs/concepts/containers/images/)
- [Kubernetes: Liveness, readiness and startup probes](https://kubernetes.io/docs/tasks/configure-pod-container/configure-liveness-readiness-startup-probes/)
- [Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0.html)

Docker and container mechanics
- [Docker: Building best practices](https://docs.docker.com/build/building/best-practices/)
- [Docker: Dockerfile reference](https://docs.docker.com/reference/dockerfile/)
- [Docker: Volumes](https://docs.docker.com/engine/storage/volumes/)
- [Docker: Start containers automatically (restart policies)](https://docs.docker.com/engine/containers/start-containers-automatically/)
- [Moby v26.1.2: restartmanager.go](https://github.com/moby/moby/blob/v26.1.2/restartmanager/restartmanager.go)
- [Docker: docker container stop](https://docs.docker.com/reference/cli/docker/container/stop/)
- [Docker: Build attestations](https://docs.docker.com/build/metadata/attestations/)
- [Docker Official Images README (docker-library)](https://github.com/docker-library/official-images/blob/master/README.md)
- [Docker Hub: node official image](https://hub.docker.com/_/node)
- [docker-node: Best practices](https://github.com/nodejs/docker-node/blob/main/docs/BestPractices.md)
- [Tini README](https://github.com/krallin/tini/blob/master/README.md)
- [PM2: Docker integration (pm2-runtime)](https://pm2.keymetrics.io/docs/usage/docker-pm2-nodejs/)
- [PM2: Runtime4Docker.js (pm2-runtime source)](https://github.com/Unitech/pm2/blob/master/lib/binaries/Runtime4Docker.js)
- [PM2: Startup script generator](https://pm2.keymetrics.io/docs/usage/startup/)
- [Development Containers: devcontainer.json reference](https://containers.dev/implementors/json_reference/)

Node.js and npm
- [Node.js: Previous releases and release status](https://nodejs.org/en/about/previous-releases)
- [Node.js release schedule data (nodejs/Release)](https://raw.githubusercontent.com/nodejs/Release/main/schedule.json)
- [Node.js distribution index (versions and ABI `modules` field)](https://nodejs.org/dist/index.json)
- [Node.js: ABI stability guide](https://nodejs.org/learn/modules/abi-stability)
- [Node.js: Node-API](https://nodejs.org/api/n-api.html)
- [Node.js: C++ addons](https://nodejs.org/api/addons.html)
- [Node.js: Vulnerability blog index](https://nodejs.org/en/blog/vulnerability/)
- [Node.js: November 2026 security releases](https://nodejs.org/en/blog/vulnerability/november-2026-security-releases)
- [Node.js: December 2026 security releases (pre-announcement)](https://nodejs.org/en/blog/vulnerability/december-2026-security-releases)
- [npm: npm ci](https://docs.npmjs.com/cli/v11/commands/npm-ci)
- [npm: config](https://docs.npmjs.com/cli/v11/using-npm/config)
- [npm: audit (signatures)](https://docs.npmjs.com/cli/v11/commands/npm-audit)
- [npm: Generating provenance statements](https://docs.npmjs.com/generating-provenance-statements)
- [SQLite: Online Backup API](https://www.sqlite.org/backup.html)

Products and projects
- [Nextcloud docker: README](https://raw.githubusercontent.com/nextcloud/docker/master/README.md)
- [Nextcloud docker: docker-entrypoint.sh](https://raw.githubusercontent.com/nextcloud/docker/master/docker-entrypoint.sh)
- [Nextcloud admin manual: Updating](https://docs.nextcloud.com/server/latest/admin_manual/maintenance/update.html)
- [WordPress official image (Docker Hub)](https://hub.docker.com/_/wordpress)
- [docker-library/wordpress: docker-entrypoint.sh](https://raw.githubusercontent.com/docker-library/wordpress/master/docker-entrypoint.sh)
- [Jenkins Docker image README](https://github.com/jenkinsci/docker/blob/master/README.md)
- [Node-RED: Running under Docker](https://nodered.org/docs/getting-started/docker)
- [n8n: Docker installation](https://docs.n8n.io/hosting/installation/docker/)
- [n8n: Install community nodes (GUI)](https://docs.n8n.io/integrations/community-nodes/installation/gui-install/)
- [GitLab: Upgrade GitLab running in Docker](https://docs.gitlab.com/update/docker/)
- [GitLab: Troubleshooting and rolling back](https://docs.gitlab.com/update/troubleshooting_and_rolling_back/)
- [Discourse: Cloud install guide](https://github.com/discourse/discourse/blob/main/docs/INSTALL-cloud.md)
- [Discourse Meta: Manually update Discourse and Docker image to latest](https://meta.discourse.org/t/manually-update-discourse-and-docker-image-to-latest/23325)
- [Home Assistant: Installation](https://www.home-assistant.io/installation/)
- [Home Assistant: Container install](https://www.home-assistant.io/installation/linux/)
- [Home Assistant: Deprecating Core and Supervised installation methods](https://www.home-assistant.io/blog/2025/05/22/deprecating-core-and-supervised-installation-methods-and-32-bit-systems/)
- [Home Assistant contributor docs: Supervisor](https://contributors.home-assistant.io/os/supervisor/)
- [Ghost: Docker install](https://docs.ghost.org/install/docker)
- [code-server: Install](https://coder.com/docs/code-server/install)

AI agent projects
- [Hermes Agent: Docker user guide](https://hermes-agent.nousresearch.com/docs/user-guide/docker)
- [OpenClaw: Docker install](https://docs.openclaw.ai/install/docker)
- [coollabsio/openclaw (community image)](https://github.com/coollabsio/openclaw)
- [Neoplanetz/openclaw-desktop-docker (community image)](https://github.com/Neoplanetz/openclaw-desktop-docker)
- [fourplayers/openclaw (community image, Docker Hub)](https://hub.docker.com/r/fourplayers/openclaw)
- [agent0ai/agent-zero PR 1454: self-update persistence](https://github.com/agent0ai/agent-zero/pull/1454)
- [federico-it/pingtxt PR 44: agent self-update through a data volume](https://github.com/federico-it/pingtxt/pull/44)
