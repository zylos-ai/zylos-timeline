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

- **Pure forms are rare; hybrids dominate.** Almost every project that keeps code in a volume still ships a new image for the runtime layer, and says so. Discourse's maintenance guide says new libraries and security releases "are **not** picked up in `admin/upgrade`."
- **The core hazard is three-way version skew** between the image, the application in the volume, and the data. Nextcloud's entrypoint handles it with a lock, an explicit comparison, a version file written last, and a refusal to run when data is newer than code.
- **Native modules tie the app in the volume to the Node major in the image.** Node's ABI guide says addons built for one major load on any minor or patch of it, and the app must be "recompiled, reinstalled, and redeployed" on a new major.
- **Rarely republished images drift from security fixes.** Node 24.x entered Maintenance LTS on 2026-10-20, and the Node project pre-announced a security release for 2026-12-09 covering 22.x, 24.x and 26.x. Under "republish only when the Docker files change," it would not reach users automatically. This is the main structural weakness of the chosen policy (section 5.10).
- **Docker restart policy, PM2 and health checks interact badly if left alone.** A PM2-supervised child that crash-loops keeps the container "up" (inference); only a health check that reads application state sees it.
- **For AI agents the trade is sharper.** Both agent projects I read chose image-owned, read-only application code and put memory, skills and config on the data volume. A runtime-only design makes the application tree writable and persistent, which is a trust-boundary change (section 6).

Recommendations in one paragraph: make the entrypoint an idempotent state machine keyed on a marker written last; record app version, Node ABI and image identity in the marker; back up SQLite databases before any automatic migration and fail closed instead of crash-looping; use a health check that reads app state; run an init as PID 1 with `pm2-runtime`; keep one home volume but document its layout; give the upgrade command a cheap warning for a stale runtime; and for users on older baked images, document a manual path rather than auto-migrating.

Evidence labels: **Verified** means read in the cited source. **Inference** is my reasoning from those sources. **Unverified** means I could not confirm it; I flag it or leave it out.

## 1. Scope, Method and Caveats

The context is a small self-hosted agent platform: a Node.js CLI, PM2-managed services, SQLite databases, and a per-user home directory with configuration, memory and component installs, plus its own `upgrade` command and component installer. The team's decision, taken as given: image is runtime only (Node 24.x pinned); the whole home directory is one volume; the app installs on first start; upgrades run inside the container; the image is republished as `latest` only when the Docker files change at a release; older image-based instances are not migrated.

Pages were opened through a fetch tool that returns extracted answers rather than raw HTML, so I quote only short fragments the tool returned as quotations and note where a page lacked what I looked for (section 9). Community images of other projects are labeled as third-party. Dates are as of 2026-12-03.

## 2. The Two Models, Precisely

### 2.1 Baked image (immutable release artifact)

The twelve-factor text states the principle most cleanly. It separates build, release and run, and says "it is impossible to make changes to the code at runtime." A release "cannot be mutated once it is created" and "any change must create a new release" ([12factor: Build, release, run](https://12factor.net/build-release-run)). On dependencies it says an app "never relies on implicit existence of system-wide packages" and that declaration and isolation must be used together ([12factor: Dependencies](https://12factor.net/dependencies)). On disposability it asks for fast startup, graceful shutdown on `SIGTERM`, and robustness against sudden death ([12factor: Disposability](https://12factor.net/disposability)).

Kubernetes documentation applies the same idea to image references. It advises avoiding `:latest` in production because it is "harder to track which version of the image is running and more difficult to roll back properly," notes that "tags can be moved to point to different images, but digests are fixed," and describes digest pinning as pinning "the code that you run" ([Kubernetes: Images](https://kubernetes.io/docs/concepts/containers/images/)).

In this model the upgrade unit is the image. Rolling back means running the previous image, plus restoring state if the data was migrated. The container is cattle; the volume is the only pet.

### 2.2 Runtime-only image with the app in a volume

Here the image is closer to a base operating environment. The application is a mutable tree on the volume, installed once and upgraded by the application's own tooling. The three parts of the system then have independent versions: the image (OS packages, Node, tools), the application tree, and the data (databases, memory files, configuration).

This is a deliberate trade. You give up the "release is a single immutable artifact" property. In return you get upgrades that do not need a registry pull, do not need access to the container runtime (no Docker socket, no orchestrator), and use the same upgrade command that non-container users run. A self-hosted platform that already has an `upgrade` command and a component installer pays almost nothing extra to support this.

### 2.3 It is a spectrum, not a binary

Between the pure forms sit patterns I verified: copy-on-start from image to volume (Nextcloud, WordPress's first start); image-seeded defaults the volume may override (Jenkins); an in-app updater plus image rebuild for the runtime layer (Discourse); an in-system supervisor that swaps images (Home Assistant OS); and update-on-every-start in community packaging of one agent project (section 6). The design questions are the same everywhere: what is the source of truth for "which version is installed," who may change it, and what happens when the layers disagree.

## 3. Who Uses Which: A Source-Checked Survey

Summary first, evidence below.

| Project | Where the app code lives at runtime | How upgrades happen (per docs) | Closest model |
|---|---|---|---|
| Nextcloud (official Docker image) | Copied into the `/var/www/html` volume | Pull new image, recreate container; entrypoint compares versions and upgrades | Hybrid: image carries code, volume holds the running copy |
| WordPress (official image) | Copied into `/var/www/html` on first start only | "Self-managing" inside the volume by default; entrypoint never compares core versions | App-in-volume after first start |
| Jenkins (official image) | Jenkins itself in the image; plugins and config in `JENKINS_HOME` | Pull new image (named volume); image plugins upgrade only if not manually upgraded | Hybrid with marker files |
| Node-RED (official image) | Node-RED in the image; user-installed nodes in `/data` | Pull new image, same volume | Hybrid |
| n8n (official image) | n8n in the image; credentials, DB, keys in `~/.n8n` | Pull new image and recreate | Baked |
| GitLab (Omnibus image) | In the image | Pull new tag, recreate with same volumes; reconfigure and upgrade on first run | Baked |
| Discourse (standard install) | Container built by `launcher`; web updater changes code inside it | Web UI for routine upgrades; `./launcher rebuild app` for base image and libraries | Hybrid by design |
| Home Assistant OS | Core runs as a container managed by a Supervisor | Supervisor runs and updates Core and rolls back on failed start | Baked image, orchestrated by the system |
| Home Assistant Container | In the image | User must "manually handle updates" | Baked |
| Ghost (new Docker tooling) | In the image | `git pull`, `docker compose pull`, `docker compose up -d` | Baked |
| code-server | Image (with install script as alternative) | Docker page gives no upgrade steps | Not determinable from the page |

### 3.1 Nextcloud

Nextcloud's Docker README says the installation and all non-database data live in the `/var/www/html` volume, describes updating as "pulling the new image, throwing away the old container and starting the new one," and says the startup script "will check for the version in your volume and the installed docker version" and upgrades on a mismatch. Only one major version can be upgraded at a time, and data in the main folder "will be overridden/removed during installation and upgrades" except for paths in an exclude list ([README](https://raw.githubusercontent.com/nextcloud/docker/master/README.md)).

The entrypoint is the most instructive file I read ([entrypoint](https://raw.githubusercontent.com/nextcloud/docker/master/docker-entrypoint.sh)):

- Initialization runs under a `flock` on a lock file in the volume, with a visible "waiting" message, so only one replica copies files or upgrades.
- The installed version is read from `version.php` in the volume (default `0.0.0.0` for a fresh volume) and compared numerically with the image's.
- If the volume's version is higher, startup stops, saying downgrading is not supported. A jump of more than one major is rejected.
- Code is synced with `rsync --delete` and an exclude file; `config`, `data`, `custom_apps` and `themes` are seeded only if missing or empty; `version.php` is copied last, so the new version is recorded only after the code is in place.
- Fresh installs retry up to 10 times at 10-second gaps; upgrades run pre-upgrade hooks, `occ upgrade`, a report of apps the upgrade disabled, and post-upgrade hooks.

The admin manual independently says "Downgrading is not supported and risks corrupting your data" and "Skipping major versions is not supported," and says nothing about Docker ([admin manual](https://docs.nextcloud.com/server/latest/admin_manual/maintenance/update.html)). The lesson is the shape of the state machine: lock, compare, refuse downgrade, copy code, migrate, write the marker last.

### 3.2 WordPress

The WordPress image README says the initial install comes from the image and "after that it becomes self-managing within the `/var/www/html/` data volume," with automatic updates enabled by default. It offers a static alternative: build a custom image, run it read-only and deploy new containers, with a warning to "rebuild and redeploy regularly to ensure you get all the latest WordPress security updates" ([WordPress image README](https://hub.docker.com/_/wordpress)).

The entrypoint copies the bundled source into the working directory only when both `index.php` and `wp-includes/version.php` are missing, and it never compares versions or replaces core files once they exist. It excludes any `wp-content` plugin or theme already in the destination, with a comment describing a downgrade scenario: a persisted `wp-content`, an updated plugin, a recreated container, and the plugin being downgraded by the older bundled copy ([entrypoint](https://raw.githubusercontent.com/docker-library/wordpress/master/docker-entrypoint.sh)).

This is the closest official example of "image seeds the app once, the volume owns it afterwards," and it shows the specific bug the model invites: an older bundled copy overwriting a newer in-volume copy. A runtime-only image avoids that class of bug by not bundling the app at all, but it inherits the opposite risk: nothing in the image knows what version should be there.

### 3.3 Jenkins

The Jenkins Docker README says everything lives in `/var/jenkins_home`, "including plugins and configuration," recommends a named volume, and says that with a named volume "the upgrade consists of `docker pull` and nothing more." Reference content in the image is copied into `JENKINS_HOME` at startup only if needed, and "it will not override such files," so plugins upgraded through the UI stay upgraded. Image-supplied plugins are upgraded on image updates only if they were not manually upgraded and the image version is newer, with a marker file tracking this. `PLUGINS_FORCE_UPGRADE=true` overrides manual upgrades and `TRY_UPGRADE_IF_NO_MARKER=true` handles older installs without markers ([Jenkins docker README](https://github.com/jenkinsci/docker/blob/master/README.md)).

Jenkins is the best-documented example of reconciling *two writers* of the same files (the image and the running application) with a marker and an explicit override switch. The need for `TRY_UPGRADE_IF_NO_MARKER` is also a small real-world confession: once you add a marker, you must decide what to do with volumes that predate it.

### 3.4 Node-RED

The Node-RED Docker page keeps user configuration in `/data`, shows installing extra nodes with `npm install` inside a running container (then restarting), and shows a Dockerfile pattern that copies a `package.json` into `/data` and runs `npm install`. It says that copy-in approach is "NOT suitable if you want to mount the /data volume externally." Updating is `docker pull` plus recreate with the same volume. The page itself does not say what happens to modules already installed in `/data` when the image's Node version changes. It does say the images are built on Alpine, which "removes standard dependencies that are required for native module compilation," and that a Debian-based image exists since v3.1.0 for nodes with native components ([Node-RED Docker docs](https://nodered.org/docs/getting-started/docker)).

Node-RED is therefore a direct, widely used precedent for *npm-installed code living in a volume next to a changing Node runtime in the image*. The silence about Node version changes is itself informative. I did not find a statement in that page about rebuilding native modules after an image update, and I do not assert one exists.

### 3.5 n8n

n8n documents `n8nio/n8n` with a volume at `/home/node/.n8n`, which by default holds the SQLite database; with PostgreSQL it still holds "encryption keys, instance logs, and source control feature assets." Updating is pull and recreate, with no tag meaning "latest (stable)," exact pins, and a `next` tag labeled unstable; the page is marked outdated in favor of the Compose guide ([n8n Docker docs](https://docs.n8n.io/hosting/installation/docker/)). Community nodes install from npm through the GUI for Owner or Admin users; that page says nothing about Docker or persistence ([community nodes](https://docs.n8n.io/integrations/community-nodes/installation/gui-install/)). So n8n is a baked image whose users can still install npm packages at runtime; where they land is not stated on the pages I read.

### 3.6 GitLab Omnibus in Docker

GitLab's Docker upgrade page prescribes backup, stop and remove the container, pull the new tag (`<version>-ee.0` or `-ce.0`), and recreate with the same volumes; "On the first run, GitLab reconfigures and upgrades itself." It defers the upgrade path to a planning page and downgrades to a rolling-back page, neither of which I read ([upgrade](https://docs.gitlab.com/update/docker/), [rollback index](https://docs.gitlab.com/update/troubleshooting_and_rolling_back/)). It is a baked image where start-up migration is accepted, with an explicit backup step first.

### 3.7 Discourse

The standard Discourse install uses a `launcher` script around Docker; `rebuild` is "destroy old, bootstrap, start new." The install guide calls the browser upgrade at `/admin/upgrade` "recommended" and keeps `./launcher rebuild app` for configuration edits ([install guide](https://github.com/discourse/discourse/blob/main/docs/INSTALL-cloud.md)).

The community maintenance guide is explicit about the split: the rebuild exists "to get the latest security releases and newest libraries," which "are **not** picked up in `admin/upgrade`," and a commenter notes that when Discourse tells you to update the image, "it is not possible to upgrade from the UI." It suggests the web updater twice a month, the container every two months and the OS every six, and recommends automatic host security updates ([manual update guide](https://meta.discourse.org/t/manually-update-discourse-and-docker-image-to-latest/23325)).

Discourse is the most relevant production precedent: an in-container app upgrader for routine releases, a rebuild path for the runtime layer, and a coupling where an image that is too old blocks the in-app upgrade. I verified that coupling only through a forum commenter, so treat the exact rule as reported behavior.

### 3.8 Home Assistant

Home Assistant offers two installation types: Home Assistant OS (recommended, supports "apps") and Container, which "doesn't have access to apps" and where you "manually handle updates" ([installation](https://www.home-assistant.io/installation/)); the Container update is pull, stop, remove, run again ([Container install](https://www.home-assistant.io/installation/linux/)). The 2025-05-22 announcement deprecated the Core (Python environment) and Supervised methods, citing that they are "hard for users to install and maintain, and hard for the team to support." Support ended at release 2025.12, though users may keep running them, and the migration advice is backup and restore across methods ([HA blog](https://www.home-assistant.io/blog/2025/05/22/deprecating-core-and-supervised-installation-methods-and-32-bit-systems/)).

On Home Assistant OS the Supervisor is a container that runs and updates Core as another container, and "When an update fails to start, it rolls back" ([Supervisor docs](https://contributors.home-assistant.io/os/supervisor/)). That is a third pattern: baked images upgraded from inside the system by a privileged supervisor with rollback; the page does not describe the mechanics. Two lessons carry over: HA handled its unsupported shapes by announcing, giving a window and recommending backup and restore rather than an in-place converter, and it cut supported shapes to reduce support burden (relevant to section 5.12).

### 3.9 Ghost, code-server and dev containers

Ghost's Docker setup, a preview introduced alongside Ghost 6.0, is Compose-based (Ghost, Caddy, MySQL) and updates with `git pull && docker compose pull && docker compose up -d` ([Ghost Docker docs](https://docs.ghost.org/install/docker)): baked. code-server's install page shows `codercom/code-server:latest` with bind mounts for `~/.local` and `~/.config` but no upgrade steps ([code-server install](https://coder.com/docs/code-server/install)), so I make no claim about its model.

Dev containers split provisioning into lifecycle steps: `onCreateCommand`, `updateContentCommand` and `postCreateCommand` run once, `postStartCommand` runs "each time the container is successfully started," and if one script fails, later ones are skipped ([Dev Containers reference](https://containers.dev/implementors/json_reference/)). The failure rule, stop the chain, is the opposite of a crash loop.

## 4. Failure Modes

For each failure mode I note how the baked model, the runtime-only model, and the hybrids fare. Evidence is cited where I have it; the rest is marked as inference.

### 4.1 Version skew between image and volume

**Baked image.** Skew is between the image and the *data*. The typical guard is a refusal to start when the data is newer than the code, as Nextcloud does, or an explicit migration step on start, as GitLab and the AI agent projects below do.

**Runtime-only.** Skew now has three sides. The image says "Node 24.x and these tools"; the app marker says "app 2.3 built for Node ABI X"; the data says "schema N." Any pair can be out of step:

- A newer image (new Node major) over an older app tree: native modules built for the old ABI fail to load.
- An older image over a newer app tree: the app may use a newer Node feature or an engine range the old image does not satisfy.
- A newer app over older data: needs a migration.
- An older app over newer data (rollback): the dangerous case; many migrations are forward-only.

*Inference:* the cheap protection is to write all three coordinates into the marker, and have the entrypoint compare each against what it observes at start. Nextcloud's code is a working template for the first and last comparisons.

### 4.2 Downgrade by pulling an older image

In the baked model, running an older image over newer data is the classic downgrade accident. Nextcloud blocks it explicitly, and its admin manual says downgrading "is not supported and risks corrupting your data" ([entrypoint](https://raw.githubusercontent.com/nextcloud/docker/master/docker-entrypoint.sh), [admin manual](https://docs.nextcloud.com/server/latest/admin_manual/maintenance/update.html)). The OpenClaw Docker documentation puts the rollback rule plainly: "A rollback means restoring the matching state along with the old image" ([OpenClaw Docker docs](https://docs.openclaw.ai/install/docker)).

In the runtime-only model, pulling an older *image* does not downgrade the app, because the app lives in the volume. That is mostly a feature. The remaining risk is a Node major downgrade under an app tree built for a newer ABI (section 4.5). Rolling back the *app* is a separate operation that needs its own backup and restore, which the platform's upgrade command has to own. *Inference:* this means a runtime-only design makes "undo an upgrade" a platform feature rather than something the container ecosystem gives you for free with image tags.

### 4.3 First-start install failures

A runtime-only image moves the dependency download from build time to first start, so the first start now depends on the network, registry availability, proxies and disk space on the user's machine. In the baked model these fail in CI, where someone sees them.

What the sources let me say:

- npm has retry and timeout settings: `fetch-retries` defaults to 2, `fetch-retry-mintimeout` to 10 seconds, `fetch-timeout` to 5 minutes. Proxies are honored via configuration or the usual environment variables, and `registry`, `cache`, `offline` and `prefer-offline` are configurable ([npm config](https://docs.npmjs.com/cli/v11/using-npm/config)).
- `npm ci` requires a lockfile, errors when the lockfile and `package.json` disagree, never writes to either, and automatically removes an existing `node_modules` before installing ([npm ci](https://docs.npmjs.com/cli/v11/commands/npm-ci)). That makes it a good "install" primitive for a retry loop: each attempt starts clean.
- Nextcloud retries a fresh install up to 10 times with 10-second delays ([entrypoint](https://raw.githubusercontent.com/nextcloud/docker/master/docker-entrypoint.sh)). Hermes Agent caps its start-time plugin installation at 300 seconds ([Hermes Docker docs](https://hermes-agent.nousresearch.com/docs/user-guide/docker)).
- The dev container specification stops the lifecycle chain when one script fails ([Dev Containers](https://containers.dev/implementors/json_reference/)).

*Inference:* a first-start failure should leave the volume in a state that a later start can retry from scratch without manual cleanup, and should produce one clear message. That implies installing into a temporary directory and renaming into place, or at minimum deleting a half-built tree on failure, and writing the marker last. It also implies a human-readable "first start needs network access to this registry" line in the documentation, because the user's firewall is part of your installer.

### 4.4 Partial upgrades and crash loops

Three mechanisms can turn a failed upgrade into a loop:

1. **Docker restart policy.** A policy applies only after the container has been up at least 10 seconds, "to prevent a container which doesn't start at all from going into a restart loop"; the values are `no`, `on-failure[:max-retries]`, `always` and `unless-stopped` ([restart policies](https://docs.docker.com/engine/containers/start-containers-automatically/)). A container that dies fast is not looped by the first start, but one that survives 10 seconds and then dies is.
2. **PM2 inside the container.** PM2 restarts crashed children by design. *Inference:* if services crash after a migration, PM2 keeps the container running while they loop, so Docker sees it "up." Only a health check that reads application state can tell.
3. **Automatic migration on start.** OpenClaw's entrypoint migrates state in place and, before schemas advance, saves verified copies as `<database>.pre-startup-migration-<id>.bak`; retries reuse the first completed backup group; if migration cannot proceed safely, startup "exits with code `78`" with a documented recovery (stop the gateway, run `openclaw doctor --fix` with the same mounts, restart) ([OpenClaw docs](https://docs.openclaw.ai/install/docker)). Hermes writes timestamped backups of `config.yaml` and `.env` before a configuration migration and offers `HERMES_SKIP_CONFIG_MIGRATION=1` to inspect or migrate manually ([Hermes docs](https://hermes-agent.nousresearch.com/docs/user-guide/docker)).

The team's incident fits this pattern, and the documented mitigations are the same three ideas: back up before migrating, make failure a distinct non-restarting state with a repair command, and offer an escape hatch.

On SQLite, a plain copy of a live database is risky: "after a power or OS failure during the copy, the backup database may be corrupted," whereas the online backup API produces "a bit-wise identical copy of the source database as it was when the copying commenced"; `VACUUM INTO` is another option ([SQLite backup](https://www.sqlite.org/backup.html)). A pre-migration backup should use one of these, not `cp`.

Takeover logic belongs in the volume too. OpenClaw's docs say run one gateway per state volume, stop the old container first, and if the old one died abruptly "allow up to 90 seconds before automatic takeover"; the state directory holds "ownership locks," and "Never delete state or lock files to work around errors" ([OpenClaw docs](https://docs.openclaw.ai/install/docker)). Inference: any "who owns this volume now" decision, including the takeover decision that was wrong on older volumes, should be computed from lock and state files in the volume, not from image defaults or environment variables that differ between image generations.

### 4.5 Native module ABI versus the Node version in the image

The Node ABI guide states the rule: an addon compiled against a major "will load successfully when loaded by any Node.js minor or patch version within the major version against which it was compiled," and an application with native addons "has to be recompiled, reinstalled, and redeployed whenever a new major version of Node.js is introduced" ([ABI stability](https://nodejs.org/learn/modules/abi-stability)). Node-API addons are the exception: they "allow modules compiled for one major version to run on later major versions of Node.js without recompilation" ([Node-API](https://nodejs.org/api/n-api.html)); the addons page warns that the V8 API "can, and has, changed dramatically" between releases ([addons](https://nodejs.org/api/addons.html)).

The distribution index exposes the ABI as a `modules` field. As fetched on 2026-12-03: v20.0.0 is 115, v22.0.0 is 127, v24.0.0 is 137, and v24.23.0 is still 137 ([dist index](https://nodejs.org/dist/index.json)), consistent with the guide.

For a runtime-only image (inference unless cited):

- Minor and patch Node updates in the image are safe for installed native modules; a Node *major* change invalidates them. Whether the platform's SQLite binding compiles native code is unverified.
- Record `process.versions.modules` in the marker at install and compare at start; on mismatch, rebuild before starting services instead of letting `require` throw inside a supervised child.
- Pinning Node 24.x keeps this stable between releases; the first move to a new major needs a volume rebuild step.
- Debian release matters too. Official tags `node:24` and `node:24-slim` resolved to Bookworm when I read the page, and the page advises explicit Debian-suite tags to "minimize breakage when there are new releases of Debian" ([Docker Hub: node](https://hub.docker.com/_/node)). Binaries in the volume link against the image's libc, so a Debian change deserves the same mismatch check (general knowledge, not from these sources).

### 4.6 Reproducibility and supply chain

"What is actually running?" has a short answer in the baked model: an image digest. Kubernetes says tags can move and digests cannot ([Images](https://kubernetes.io/docs/concepts/containers/images/)); Docker notes that digest pinning means "opting out of automated security fixes" and recommends update tooling with an audit trail ([best practices](https://docs.docker.com/build/building/best-practices/)); BuildKit can attach SBOM and provenance attestations, with minimal provenance by default ([attestations](https://docs.docker.com/build/metadata/attestations/)).

In the runtime-only model the digest tells you only the runtime; the application is whatever the upgrade command fetched, when it fetched it, and image attestations say nothing about it. What the platform must build itself (inference):

- A lockfile-driven install (`npm ci`) so one app version gives one tree.
- Signature and provenance checks: `npm audit signatures` verifies registry signatures and provenance attestations of installed packages ([npm audit](https://docs.npmjs.com/cli/v11/commands/npm-audit)). Provenance "does not guarantee the package has no malicious code"; it gives an auditable link to source ([npm provenance](https://docs.npmjs.com/generating-provenance-statements)).
- A status output and start-up log line with image identity, Node version and ABI, app version and lockfile hash. Hermes ships provenance and build-stamp files inside its image, the baked analog ([Hermes docs](https://hermes-agent.nousresearch.com/docs/user-guide/docker)).

The supply-chain boundary moves from release time to every upgrade on every user's machine; the mitigations exist but are the platform's responsibility.

### 4.7 Security patching of the base OS and runtime

Official images are rebuilt when their base changes: tags are rebuilt "through an update to that library file or as a result of its base image being updated" ([official-images README](https://github.com/docker-library/official-images/blob/master/README.md)). A derived image is a snapshot, though; Docker says rebuild regularly and distinguishes `--pull` (fresh base) from `--no-cache` (rebuild layers) ([build best practices](https://docs.docker.com/build/building/best-practices/)). WordPress's README gives the same warning for its static variant.

An in-container upgrade command patches the application, not the runtime layer. A community OpenClaw image says an image update is needed for "Node, Chrome, OS packages or the shim itself" ([README](https://github.com/Neoplanetz/openclaw-desktop-docker)), and Discourse separates the web updater from the container rebuild for "security releases and newest libraries."

Concrete facts as of 2026-12-03:

- Per the release schedule file, Node 24 ("Krypton") entered Maintenance LTS on 2026-10-20 and reaches end of life on 2028-04-30; Node 26 became LTS on 2026-10-28 ([schedule](https://raw.githubusercontent.com/nodejs/Release/main/schedule.json)). Node says production apps should use Active or Maintenance LTS ([previous releases](https://nodejs.org/en/about/previous-releases)).
- The newest 24.x in the distribution index is v24.23.0 (2026-11-30). The November 2026 security release patched 24.x in v24.22.3, highest severity HIGH ([November post](https://nodejs.org/en/blog/vulnerability/november-2026-security-releases)). Another release for 26.x, 24.x and 22.x is pre-announced for 2026-12-09, again highest severity HIGH; end-of-life lines are always affected ([December post](https://nodejs.org/en/blog/vulnerability/december-2026-security-releases)). I claim no specific exposure for a CLI-plus-services workload.

Inference: under "republish only when the Docker files change," the 2026-12-09 release reaches users only if a release that edits the Docker files happens to ship soon after (options in 5.10).

### 4.8 Tag strategy: latest-only versus semver

Kubernetes and Docker both warn against `latest` for reproducibility; the official-images README gives it a specific meaning, the default tag that "should point to what users should run 'if they do not know or do not care which version they use'." Agent-adjacent projects differ:

- The Coolify OpenClaw image publishes `<version>` and `latest` and advises: "Pin `coollabsio/openclaw:<version>`" ([README](https://github.com/coollabsio/openclaw)).
- pingtxt pushes `latest` only from release tags; `main` publishes `:main`; pre-releases do not move `latest` ([PR 44](https://github.com/federico-it/pingtxt/pull/44)).
- n8n uses no tag as "latest (stable)," allows exact pins, and labels `next` unstable ([n8n docs](https://docs.n8n.io/hosting/installation/docker/)).

For a runtime-only image, `latest`-only is less dangerous than for a baked app, since the app version is not in the tag. The costs (inference): nobody can pin the previous runtime except by digest; support must ask for a digest or status output rather than a tag; and a runtime change that breaks the volume (Node major, Debian release) reaches everyone who pulls, with no opt-out. Under the team's rule on new mechanisms, adding immutable tags is their decision; section 5.13 lists compensations that need no new tags.

## 5. Design Guidance for the Runtime-Only Model

Everything in this section is my synthesis of the sources above and standard container practice. Where a statement rests on a specific source, it is cited; otherwise it is inference. Code is illustrative, not tested.

### 5.1 What the image should still pin

- **Node.js to a major.** The ABI rule makes the major the compatibility boundary. Pin it and let minors and patches move on rebuild. If using an official tag, `node:24` resolved to Bookworm in the page I read; use an explicit Debian-suite tag if the OS release matters ([Docker Hub: node](https://hub.docker.com/_/node)).
- **The Debian or Alpine release.** Native binaries link against the libc. The page notes Alpine uses musl and that "software will often run into issues"; Node-RED documents the same for native modules ([Node-RED docs](https://nodered.org/docs/getting-started/docker)).
- **Tools the installer and app need:** git, build tools if any package compiles, `sqlite3` if the platform shells out to it, CA certificates, `tini`. Twelve-factor's view is that tools should not be implicitly present ([Dependencies](https://12factor.net/dependencies)).
- **A non-root user with a fixed UID.** The Node image ships a `node` user with uid 1000 ([best practices](https://github.com/nodejs/docker-node/blob/main/docs/BestPractices.md)); decide the UID once and document it.
- **Not the app version.** Pinning one "just in case" recreates the skew problem.

The image should also carry a small machine-readable identity (generation, Node major, base OS) that the entrypoint compares with the marker (inference).

### 5.2 Entrypoint as an idempotent state machine

The entrypoint should be a short, boring script that can be killed at any line and re-run. Nextcloud's is the reference shape; the Docker documentation adds that the script should end with `exec "$@"` so the application becomes PID 1's child process and receives signals ([Docker build best practices](https://docs.docker.com/build/building/best-practices/)).

Illustrative outline:

```sh
#!/bin/sh
set -eu
HOME_DIR=/home/app            # the one volume
MARKER="$HOME_DIR/.install-state.json"

exec 9>"$HOME_DIR/.install.lock"
flock 9                        # one initializer at a time on this volume

# 1. Read the state from the volume, never from the image defaults.
#    Missing marker + existing data  => refuse (old layout), see 5.12.
#    Missing marker + empty volume   => fresh install.
# 2. Compare: image generation, Node ABI, app version, schema version.
# 3. Decide exactly one action: install | rebuild-native | upgrade | refuse | none.
# 4. Do the action into a temp dir; verify; rename into place.
# 5. Write the marker LAST (atomic rename of a temp file).
# 6. Release the lock and exec the supervisor in the foreground.

exec "$@"
```

The properties that matter, each with its precedent:

- **Decide from the volume.** The entrypoint reads the marker and data state, not defaults. Nextcloud reads `version.php` from the volume; Jenkins uses marker files ([entrypoint](https://raw.githubusercontent.com/nextcloud/docker/master/docker-entrypoint.sh), [Jenkins README](https://github.com/jenkinsci/docker/blob/master/README.md)).
- **Exactly one action per start**, logged in one line with the reason.
- **Marker written last**, atomically. Nextcloud copies `version.php` last for this reason.
- **No work when nothing changed.** Equal versions fall through quickly (the Nextcloud comparison returns false on equal versions). The twelve-factor guidance on fast startup applies ([12factor: Disposability](https://12factor.net/disposability)).
- **Failure leaves a retryable state.** No marker means the next start tries again from a clean slate.

### 5.3 The marker: what to record

A single small JSON file at a known path in the volume. Suggested fields (inference):

| Field | Why |
|---|---|
| `app_version` | What is installed; compared with the target of an upgrade |
| `lockfile_hash` | Reproducibility; detects hand-edited trees |
| `node_abi` (`process.versions.modules`) | Native module compatibility (section 4.5) |
| `node_version` at install | Diagnostics |
| `image_generation` | Which Docker files produced the runtime the app was last installed under |
| `schema_version` (or per-database versions) | Data compatibility; downgrade refusal |
| `installed_at` and `last_upgrade_result` | Support and crash-loop analysis |
| `state` (`installing`, `ready`, `migrating`, `failed`) | Distinguish a half-finished start from a clean one |

Precedent for the idea: pingtxt records the image version in a file in the volume and honors a self-update "only if that update was installed on this same image"; when a newer image arrives, "the volume is cleared, the image's binary runs, and the hub updates it again if needed," and a broken updated binary is discarded ([pingtxt PR 44](https://github.com/federico-it/pingtxt/pull/44)). That design treats the image as the authority and the volume's update as a cache. The team's design is the reverse: the volume is the authority for the app. Both want the same thing: a marker that ties the updated artifact to the runtime it was installed under.

### 5.4 Locking

Nextcloud's `flock` on a lock file in the volume, with a visible "waiting" message and a blocking second attempt, is a tested pattern for the case "two containers share one volume." The documents I read on agents are stricter. OpenClaw says run one gateway per state volume and stop the old container before starting the new one ([OpenClaw Docker docs](https://docs.openclaw.ai/install/docker)). Both can apply: use the lock for the install and migration section, and use a separate ownership record (with a heartbeat or PID check) for the long-running services.

Whether `flock` behaves correctly on every volume driver and on network filesystems is something I did not verify; test it on the storage the users actually have. Docker's volume documentation distinguishes managed volumes from bind mounts, and says bind mounts "depend on the directory structure and OS of the host machine" ([Docker volumes](https://docs.docker.com/engine/storage/volumes/)), so lock behavior can differ between them.

### 5.5 Upgrading in place, from inside the process that is being replaced

The upgrade command runs in the same container as the services it replaces, which has no counterpart in the baked model. Inference:

- **Stage first.** Install the new tree beside the old one, verify it (`npm ci`, `npm audit signatures`, a self-check run), then switch a pointer or rename directories, then restart. Staging narrows the window for a failed mid-upgrade state.
- **Keep the previous tree and pre-upgrade backups** until the new version passes its health check. Home Assistant's Supervisor rolls back when an update "fails to start" ([Supervisor docs](https://contributors.home-assistant.io/os/supervisor/)); a self-upgrading platform should aim for the same without user work.
- **Restart through the process manager** rather than from the process being replaced.
- **Hooks.** Nextcloud's pre- and post-upgrade hooks suit third-party components ([README](https://raw.githubusercontent.com/nextcloud/docker/master/README.md)).

### 5.6 Migrations: fail closed, back up first

The migration step is where the team's incident occurred. The agent projects' documentation gives a reasonable checklist:

1. Copy databases with the online backup API or `VACUUM INTO` before any schema change, not with `cp` ([SQLite backup API](https://www.sqlite.org/backup.html)).
2. Make the backup retry-safe: a retry reuses the first completed backup group rather than overwriting it with a half-migrated copy (OpenClaw's documented behavior, [Docker docs](https://docs.openclaw.ai/install/docker)).
3. Run the migration in a mode that, on failure, exits with a distinct code and does not start services. OpenClaw documents code 78 and a manual `doctor --fix` recovery.
4. Provide an escape hatch to skip or run the migration manually, like Hermes's `HERMES_SKIP_CONFIG_MIGRATION` ([Hermes Docker docs](https://hermes-agent.nousresearch.com/docs/user-guide/docker)).
5. Do not let the process supervisor restart a process that died at the migration step. In Docker terms, use an exit path the restart policy will not loop on, or make the entrypoint itself the thing that fails (before PM2 starts).

### 5.7 Health checks

Docker's HEALTHCHECK has defaults of 30-second interval and timeout, three retries, and a `--start-period` default of 0 seconds; failures during the start period "will not be counted towards the maximum number of retries," and exit code 0 means healthy and 1 unhealthy ([Dockerfile reference](https://docs.docker.com/reference/dockerfile/)). Kubernetes liveness probes kill and restart a container on failure ([Kubernetes probes](https://kubernetes.io/docs/tasks/configure-pod-container/configure-liveness-readiness-startup-probes/)). I did not recover the startup-probe text from that page and make no claim beyond liveness.

For a PM2-supervised app (inference):

- The check should call a command the app provides (`status --health`, or similar) that verifies: marker `state=ready`, services in PM2 report online and not in a restart loop (restart count not climbing), and databases open.
- It should *not* only check that PM2 is running, since PM2 is running during a crash loop.
- Set a generous `--start-period` for first start and upgrades, because they download and migrate. A slow first install should read as `starting`, not `unhealthy`.
- Do not wire a liveness-style auto-restart to a check that depends on the network (the registry), or an outage restarts healthy agents.

### 5.8 PID 1, signals and PM2 in a container

The Node project's Docker guidance is blunt: "Node.js was not designed to run as PID 1," and such a process "will not respond to `SIGINT`" and similar signals; the fixes are `docker run --init` or Tini in the image, and `CMD ["node","index.js"]` over npm so signals are not swallowed ([docker-node best practices](https://github.com/nodejs/docker-node/blob/main/docs/BestPractices.md)). Tini "launches one child process and waits for it to exit, all the while reaping zombies and performing signal forwarding" ([Tini README](https://github.com/krallin/tini/blob/master/README.md)).

The Dockerfile reference adds that exec-form `ENTRYPOINT` receives `docker stop`'s signal, while shell form runs under `/bin/sh -c`, "which does not pass signals," so `docker stop` waits and then sends SIGKILL (about 10 seconds versus about 0.2 in the page's example); scripts should use `exec` ([Dockerfile reference](https://docs.docker.com/reference/dockerfile/)). `docker stop` sends SIGTERM and waits 10 seconds on Linux by default ([docker stop](https://docs.docker.com/reference/cli/docker/container/stop/)). PM2's `pm2-runtime` is "a drop-in replacement Node.js binary for containers"; it forwards shutdown signals and by default waits 1600 ms before SIGKILL (`kill_timeout`). The page never mentions PID 1 or zombie reaping ([PM2 Docker docs](https://pm2.keymetrics.io/docs/usage/docker-pm2-nodejs/)).

Putting this together (inference):

- Run `tini` (or `--init`) as PID 1, then the entrypoint, then `exec pm2-runtime` on an ecosystem file in the foreground. Do not start the PM2 daemon in the background and tail a log.
- Make the stop budget consistent: service shutdown time (SQLite checkpoints) must fit within PM2's `kill_timeout`, which must fit within Docker's stop timeout. PM2's 1.6-second default is short for services that flush databases.
- An init matters when the app spawns child processes (installers, headless browsers), which otherwise create zombies.
- PM2's startup generator targets host init systems ([PM2 startup](https://pm2.keymetrics.io/docs/usage/startup/)); in a container the runtime is the boot manager. Rebuilding the process list from the ecosystem file rather than `pm2 save`/`resurrect` avoids a dependency on a dump in the volume. That is my design preference, not something the PM2 pages state.

### 5.9 Volume layout: one home volume versus split volumes

One volume for everything the app owns: Jenkins ("All Jenkins data lives in there - including plugins and configuration," [README](https://github.com/jenkinsci/docker/blob/master/README.md)), Node-RED's `/data`, and Nextcloud's `/var/www/html` with an exclude list. Split by owner: Hermes keeps the root-owned, read-only application at `/opt/hermes` and state in `/opt/data`, with on-demand installs under `/opt/data/installs` so they survive image updates ([Hermes docs](https://hermes-agent.nousresearch.com/docs/user-guide/docker)); OpenClaw lists separate writable locations (`/state`, workspace, cache, `/tmp`) for read-only root filesystems ([OpenClaw docs](https://docs.openclaw.ai/install/docker)).

Why one home volume suits the team's design (inference): app tree, marker, databases and memory move together under one backup and one restore, so the marker's app version is consistent with the files beside it (with a split you can restore data from time T and keep the app from T+1); it matches the per-user home that non-container users already have; and Docker favors named volumes for portability and backup ([Docker volumes](https://docs.docker.com/engine/storage/volumes/)).

Costs to manage:

- **Image content over the mount point is hidden.** Docker populates an empty named volume from the image directory at first mount, but if the volume holds data, "the pre-existing files are obscured by the mount" ([Docker volumes](https://docs.docker.com/engine/storage/volumes/)). Skeleton files the image puts in the home directory reach only new volumes, so the entrypoint must write anything it needs explicitly. This may explain why older volumes behaved differently from fresh ones (inference).
- **Caches travel with backups.** Keep npm cache and build output in a named subdirectory that can be excluded or deleted.
- **Ownership.** Jenkins and Node-RED both document UID problems with bind mounts; prefer a named volume and a fixed UID.

### 5.10 Rebuilding the runtime when Node needs a security release

Node security releases arrive on their own schedule: posts dated 2026-06-18, 2026-07-29, 2026-10-21 and 2026-11-11, and a December post (updated 2026-12-02) for a release planned 2026-12-09 ([vulnerability blog](https://nodejs.org/en/blog/vulnerability/)), five in about six months.

Options, least to most new machinery (all inference, each a team decision):

1. **Release-time rule.** Add a release checklist step: has the pinned Node line had a security release since the last image publish? If so, rebuild with `--pull` and republish. No new machinery, but tied to release cadence.
2. **Calendar rule.** Rebuild and republish within a stated number of days of each Node security release, even with no Docker file change. This is an exception to the current policy.
3. **Staleness warning in the upgrade command.** It already runs in the container and can read `node --version`; it could compare against a minimum from release metadata and print "pull the latest image." This makes staleness visible without rebuild automation, but it is new behavior with its own maintenance cost.
4. **Unattended OS or Node updates inside the container.** Not recommended: it makes contents non-reproducible, and I found no source recommending it for containers.

A rebuild is `docker build --pull` (plus `--no-cache` if package lists must refresh) ([Docker guidance](https://docs.docker.com/build/building/best-practices/)). With a major or minor Node tag, a rebuild moves Node forward; an exact patch pin must be edited each time.

### 5.11 Telling users which image they need

What users need to know (documentation, not mechanism):

- That this image is runtime-only, that the app installs on first start (and needs network access), and where the volume is.
- That `docker pull` updates the *runtime*, not the app, and that the app upgrades with the platform's upgrade command inside the container. People are conditioned by the baked model: Home Assistant, GitLab, n8n and Nextcloud all say "pull the new image." The runtime-only image inverts the usual instruction, so the README should say it first.
- How to see the current state: image digest, Node version, app version, marker. Support requests need one status command whose output is pasted into issues.
- When a pull is required: Node major changes, Debian release changes, or the Node security patches discussed above.

pingtxt's approach is a small, working precedent for telling users: when an old image cannot self-update, the server "now tells users to pull the latest image" ([pingtxt PR 44](https://github.com/federico-it/pingtxt/pull/44)). Discourse's UI does the same thing when the base image is too old, according to the forum thread I opened (section 3.7).

### 5.12 Handling users on the older baked images

Not migrating old instances aligns with Home Assistant's 2025 deprecation: announce, set a window, recommend backup and restore, and accept that people may stay put ([HA blog](https://www.home-assistant.io/blog/2025/05/22/deprecating-core-and-supervised-installation-methods-and-32-bit-systems/)). Practical points (inference):

- **The risky case is "old volume mounted into the new image," not "old image."** In the baked model the volume held data only. Mounting it into a runtime-only image triggers a first-start install and an automatic migration on older-schema data: the situation behind the reported crash loop. Documenting "do not reuse an old image's volume" costs nothing.
- **A guard may be worth its small cost.** If the entrypoint sees databases but no marker, it can refuse with a clear message pointing to the manual path. Jenkins' `TRY_UPGRADE_IF_NO_MARKER` exists because marker-less volumes happen; the equivalent decision here is "refuse" rather than "try." It is new behavior, so weigh it against how often marker-less volumes actually occur.
- **Document the manual path:** export with the platform's own tooling, start a fresh volume on the runtime-only image, import, and say what is and is not carried (memory, component installs, configuration).
- **State a support position.** Old images keep working until pulled, with no migration promise. HA's line that unsupported "doesn't mean you can't keep running it" is a model.
- **Same name, incompatible layout.** If old and new images share a name and `latest`, someone re-running an old container recipe gets the new layout over an old volume. That is the strongest reason to document before publishing; the guard above is the cheap alternative to a new tag.

### 5.13 Tags without adding mechanisms

With `latest` only, these compensations need no new tags (inference): print the image identity at every start and in the status command; record each published digest in release notes so a user can pin `image@sha256:...` ([Kubernetes: Images](https://kubernetes.io/docs/concepts/containers/images/)); and keep the publish rule narrow and written down, as pingtxt does with "`latest` only from release tags" ([PR 44](https://github.com/federico-it/pingtxt/pull/44)). I did not verify registry retention of untagged manifests. If immutable tags are ever wanted, the Node image's major/minor/patch/OS-suffix scheme is a worked example ([Docker Hub: node](https://hub.docker.com/_/node)); I flag it as an option only.

## 6. AI Agent Platforms Specifically

AI agent platforms stress this design in ways web applications do not.

### 6.1 What the open-source agent projects actually do

I read the Docker documentation of two open-source agent projects:

- **Hermes Agent** says the image is "stateless and can be upgraded by pulling a new version without losing any configuration." The application is in `/opt/hermes`, root-owned and read-only to the runtime user. State (`.env`, `config.yaml`, `SOUL.md`, `sessions/`, `memories/`, `skills/`, `cron/`, `hooks/`, `logs/`, `state.db`) lives in the `/opt/data` volume, described as "the single source of truth for all Hermes state." `hermes update` inside the container "refuses image-owned code changes; replace the image to update the application." Agent self-improvement is limited to skills, memory, plugins and config under `/opt/data`. On each boot, an init stage fixes ownership, seeds missing config, runs config migrations (with backups) and syncs bundled skills ([Hermes Docker docs](https://hermes-agent.nousresearch.com/docs/user-guide/docker)).
- **OpenClaw** says pulling a new image is the update path and that inside the official image `openclaw update` "does not replace its code"; it tells you to pull and recreate instead. State lives in a volume. On boot, the entrypoint migrates state in place with the verified-backup behavior described in section 4.4 ([OpenClaw Docker docs](https://docs.openclaw.ai/install/docker)).

Both are baked-image designs with a carefully separated state volume and with migrations that run at start under backup. Neither supports a runtime-only mode in its official image.

### 6.2 Community packaging shows why the line is drawn

Community images of OpenClaw explore the other side; these are third-party packagings, not upstream recommendations:

- A Coolify-oriented image blocks `npm install -g openclaw` and `openclaw update` inside the container because a global npm install "lands on `/data/npm-global`, which stays on the volume" and "would hide the binary from later image tags." It advises pinning versions and warns that tracking `latest` with auto-redeploy "follows breaking releases as well" ([coollabsio README](https://github.com/coollabsio/openclaw)).
- A desktop-style image supports in-container `openclaw update` but installs to a path outside the home volume, deliberately, to prevent "a stale user-installed `openclaw` from shadowing the image-baked version"; an in-place update reverts when the container is recreated ([Neoplanetz image](https://github.com/Neoplanetz/openclaw-desktop-docker)).
- Another image has `OPENCLAW_AUTO_UPDATE` (default false) that runs `openclaw update` on every start ([fourplayers image](https://hub.docker.com/r/fourplayers/openclaw)): the update-on-every-start end of the spectrum.

The first two describe one problem from opposite sides: *an updated app in the persistent volume outlives and can shadow whatever a newer image brings.* A pure runtime-only image avoids shadowing because it has no app to shadow; the risk returns if the image ever carries an app copy "for convenience."

### 6.3 Self-upgrade lost on recreate

The opposite failure is documented in two small projects. A pull request to Agent Zero describes self-updates vanishing silently after `docker compose down/up`, image pull and recreate, Watchtower or a host reboot, and proposes a breadcrumb file on the persistent volume that `initialize.sh` uses to re-apply the update. It was not merged; a bot closed it for inactivity on 2026-09-10 ([PR 1454](https://github.com/agent0ai/agent-zero/pull/1454)). The merged pingtxt change puts the updated binary on a volume and ties it to the image version with a marker ([PR 44](https://github.com/federico-it/pingtxt/pull/44)). The team's design already puts the app on the volume; what it still needs is the marker and the rule that a newer runtime invalidates a stale install where it applies (Node ABI, image generation).

### 6.4 Agent-specific considerations

1. **The home directory is the product.** Memory, skills, history and credentials are the accumulated value; the application is replaceable. Hermes calls `/opt/data` the single source of truth; OpenClaw says back up state first and never delete state or lock files to get around errors. A single home volume makes the same statement structurally. Protect it first: backups before upgrades, a documented restore, and no automatic step that can destroy it. (`docker compose down -v` deletes the volume, as the community OpenClaw READMEs warn.)
2. **The upgrader is the thing being upgraded.** Stage, verify, switch, restart through the supervisor, and keep a rollback tree (5.5).
3. **Writable code is a trust boundary.** Hermes makes its application tree root-owned and read-only and confines self-improvement to skills, memory, plugins and config. A runtime-only model needs the tree writable by whoever runs the upgrade. *Inference:* if the agent and the upgrader run as the same user, anything that can make the agent run commands can persist changes to its own code, and they survive container recreation. Options: run the upgrader under a different identity; verify the tree against the marker's lockfile hash at start and warn on drift; keep agent-writable content (skills, memory, plugin output) apart from the application tree. In a baked image, recreation resets the code; here it does not.
4. **Agents are stateful during upgrades.** Open sessions, scheduled jobs and in-flight tool calls exist; OpenClaw's docs note open WebSocket sessions drop during a recreate ([coollabsio README](https://github.com/coollabsio/openclaw)). Drain or checkpoint work and make scheduled jobs tolerate a missed window, in line with twelve-factor's reentrancy and sudden-death guidance ([Disposability](https://12factor.net/disposability)).
5. **Several components share one home.** With a component installer, the marker (or a manifest) should list component versions too.
6. **Single owner per home.** Two containers on one agent home can double-act on messages and corrupt SQLite; the startup lock plus a runtime ownership record cover this (5.4).
7. **Ownership decisions come from the volume.** Whether an agent takes over, resumes or resets a prior session depends on state, so it must be read from state, not from defaults in whichever image starts.

## 7. Checklist

A concrete, ordered checklist for the runtime-only model. Items marked "optional" are new mechanisms worth weighing against their cost; they are options, not requirements.

**Image**
- [ ] Node pinned to a major (24.x); Debian or Alpine release stated in the Dockerfile; glibc or musl choice documented.
- [ ] Tools the installer and app need are installed in the image, including an init (`tini`) and CA certificates.
- [ ] Non-root user with a fixed UID; documented.
- [ ] Image identity (generation, Node major, base OS) available at a known path and printed at start.
- [ ] `ENTRYPOINT` in exec form; scripts use `exec "$@"`.
- [ ] `HEALTHCHECK` with a start period that covers first install and migration.
- [ ] `STOPSIGNAL` and stop timeout reviewed against service shutdown times.

**Entrypoint**
- [ ] Single lock on the volume around install and migration.
- [ ] Reads the marker from the volume; decides exactly one action; logs it.
- [ ] Fresh install uses a lockfile (`npm ci`), a temp directory and an atomic rename; retries start from clean.
- [ ] Marker written last, atomically.
- [ ] Refuses when data is newer than the app (downgrade).
- [ ] Rebuilds or reinstalls native modules when the Node ABI differs from the marker.
- [ ] Missing marker with existing data: refuse and point to docs (optional).

**Upgrade**
- [ ] Stage, verify, switch, restart through the supervisor.
- [ ] Online backup of every SQLite database before migration (backup API or `VACUUM INTO`).
- [ ] Failed migration exits with a distinct code and does not start services; documented repair command.
- [ ] Previous app tree and pre-upgrade backups kept until the new version passes its health check.
- [ ] Escape hatch to run migrations manually.
- [ ] Marker updated only after the health check passes.

**Runtime and supervision**
- [ ] PID 1 is an init; PM2 runs as `pm2-runtime` in the foreground.
- [ ] Service graceful-stop time is less than PM2's `kill_timeout`, which is less than Docker's stop timeout.
- [ ] Health command reads application state (marker, PM2 restart counts, database open), not just "PM2 is up."
- [ ] No liveness-driven restart on registry reachability.

**Volume**
- [ ] One named volume for the home directory; layout documented (what is data, what is app, what is cache).
- [ ] Caches in a known subdirectory that can be deleted.
- [ ] No files that the platform depends on exist only in the image's home directory.
- [ ] One owner per volume; ownership decisions computed from volume state.
- [ ] Backup and restore instructions tested on a fresh volume.

**Release and security**
- [ ] Release checklist step: has the pinned Node line had a security release since the last image publish? If yes, rebuild with `--pull`.
- [ ] Upgrade command warns when the container's Node is older than the platform's recommended version (optional).
- [ ] Digest of every published `latest` recorded in release notes.
- [ ] `npm audit signatures` or equivalent in the upgrade verification step.
- [ ] Status command prints image digest or generation, Node version and ABI, app version, lockfile hash.

**Users**
- [ ] README says first: this image is runtime-only; first start needs network access; `docker pull` updates the runtime, not the app.
- [ ] Documented manual path for users on older baked images; do not reuse an old volume.
- [ ] Support position stated (no automatic migration).

## 8. Comparison Table: Baked vs Runtime-Only (and the Hybrid)

| Dimension | Baked image | Runtime-only, app in volume | Hybrid (e.g., Nextcloud, Discourse) |
|---|---|---|---|
| Upgrade unit | Image | App upgrade command in container; image only for runtime | Both, with a coupling rule |
| Reproducibility | Strong (digest) | Image digest plus marker plus lockfile; platform must record it | Mixed |
| Rollback | Older image plus state restore | App rollback is a platform feature | Image plus state restore |
| Needs registry for upgrades | Yes (image pull) | Package registry reachable from container; image pull only for runtime | Both |
| Needs container runtime access to upgrade | Yes (user or orchestrator) | No | Partly |
| First start | Fast, offline-capable | Slow; needs network; can fail on user machines | Depends |
| Same upgrade path as non-container users | No | Yes | Partly |
| Security patching of OS and Node | Rebuild image | Rebuild image; app upgrades do not help | Rebuild image; web updater for app |
| Code integrity after compromise | Reset by recreate | Persists in volume | Persists in volume |
| Native module risk | Fixed at build | Node major change can break installed modules | Depends on layout |
| Typical failure | Data newer than code | Image, app and data skew; half-installed tree | Old image blocks in-app upgrade |
| Fits | Orchestrated infrastructure, immutable-release teams | Self-managed platforms with their own upgrader and installer | Applications with their own updater and heavy OS-level dependencies |
| Observed in | Hermes, OpenClaw (official docs), GitLab, n8n, Ghost, HA Container | WordPress (after first start), Jenkins plugins, Node-RED nodes | Nextcloud, Discourse |

## 9. Gaps, Unverified Points and Open Questions

Not verified (flagged in the text or left out):

- **GitLab:** upgrade-path and downgrade rules; the pages I opened were indexes pointing elsewhere.
- **n8n, Ghost, code-server:** where community nodes land relative to the volume; Ghost's content volume path; code-server's upgrade model. The pages were silent.
- **Node-RED:** whether a Node major change in a new image breaks nodes in `/data`; the documentation is silent.
- **Discourse:** the exact rule that blocks the web upgrader on an old image; I verified only a maintenance-guide comment.
- **Home Assistant Supervisor:** update mechanics. **Kubernetes startup probes:** the fetch returned only part of the page.
- **`flock` on network filesystems and volume drivers**, **whether the platform's SQLite binding compiles native code**, and **registry retention of untagged manifests:** not checked.
- **Fetch-tool summaries:** pages may have changed since reading. Node security pages also listed CVE-level detail that I could not cross-check, so I rely only on dates, affected lines, "highest severity HIGH," and the distribution index showing v24.22.3 and v24.23.0.

Open design questions for the team (decisions, not recommendations):

1. Is a Node security release a reason to republish the image when the Docker files are unchanged?
2. Should the entrypoint refuse to run on a volume with data but no marker?
3. Should the upgrade command warn when the container's Node is stale?
4. Should agent services and the upgrader run as different identities?
5. Does `latest` need a companion immutable tag once the first Node major change is due?

## References

Methodology and norms
- [The Twelve-Factor App: Build, release, run](https://12factor.net/build-release-run)
- [The Twelve-Factor App: Dependencies](https://12factor.net/dependencies)
- [The Twelve-Factor App: Disposability](https://12factor.net/disposability)
- [Kubernetes: Images](https://kubernetes.io/docs/concepts/containers/images/)
- [Kubernetes: Liveness, readiness and startup probes](https://kubernetes.io/docs/tasks/configure-pod-container/configure-liveness-readiness-startup-probes/)

Docker and container mechanics
- [Docker: Building best practices](https://docs.docker.com/build/building/best-practices/)
- [Docker: Dockerfile reference](https://docs.docker.com/reference/dockerfile/)
- [Docker: Volumes](https://docs.docker.com/engine/storage/volumes/)
- [Docker: Start containers automatically (restart policies)](https://docs.docker.com/engine/containers/start-containers-automatically/)
- [Docker: docker container stop](https://docs.docker.com/reference/cli/docker/container/stop/)
- [Docker: Build attestations](https://docs.docker.com/build/metadata/attestations/)
- [Docker Official Images README (docker-library)](https://github.com/docker-library/official-images/blob/master/README.md)
- [Docker Hub: node official image](https://hub.docker.com/_/node)
- [docker-node: Best practices](https://github.com/nodejs/docker-node/blob/main/docs/BestPractices.md)
- [Tini README](https://github.com/krallin/tini/blob/master/README.md)
- [PM2: Docker integration (pm2-runtime)](https://pm2.keymetrics.io/docs/usage/docker-pm2-nodejs/)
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
- [Discourse Meta: Discourse base image updated](https://meta.discourse.org/t/discourse-base-image-updated/26160)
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
