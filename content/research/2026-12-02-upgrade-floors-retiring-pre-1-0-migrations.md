---
date: "2026-12-02"
title: "Upgrade Floors After 1.0: Retiring Pre-1.0 Migration Code Without Stranding Users or Corrupting Data"
description: "A source-based look at how Django, Rails, Flyway, GitLab, Sentry, Nextcloud, Synapse, Kubernetes and PostgreSQL set and enforce a minimum upgrade-from version, and a design and checklist for a small self-hosted product (CLI, services, SQLite, per-user data directory) that wants to delete its pre-1.0 migration code."
tags: ["research", "database-migrations", "upgrades", "self-hosting", "sqlite", "release-engineering", "ai-agents"]
---

## Executive Summary

A self-hosted agent platform has just reached 1.0. Its data lives on users' own machines: a few SQLite databases, config files and state under a per-user data directory, upgraded in place by a command-line `upgrade` command. Years of pre-1.0 migrations and compatibility shims are still in the code. The plan is that the next minor release deletes them and declares "you can upgrade only from 1.0.0 or later". The question is how to do that without leaving people on old versions with no way forward, and without a half-migrated data directory that nobody can explain.

The main findings:

- **The mature projects all separate "delete the old code" from "refuse the old data", and they put a release boundary between them.** Django's documented process is to squash, keep the old files, release, wait until every system has upgraded (or, for third parties, make users upgrade in order without skipping), and only then remove the old files in a second release. GitLab removes old migrations only up to a planned "required stop" that it announces at least two milestones ahead. Rails treats the schema file as the authoritative source and says this "makes it possible to delete or prune old migration files".
- **An upgrade floor is a promise about a path, not just a number.** Nextcloud, Sentry self-hosted and GitLab publish the intermediate versions you must pass through. Kubernetes' version skew policy requires `kube-apiserver` not to skip minor versions. PostgreSQL's `pg_upgrade` states a supported source range ("9.2.X and later") and has a `--check` mode that changes nothing. A floor with no documented stepping stone is a dead end for the user who is below it.
- **Deleting is easy; proving nothing still needs the deleted code is the work.** GitLab's guidance for removing a migration warns that "dependent migrations might fail, or the application might not function, because a required migration was removed", and its rule for a migration that must disappear without a required stop is to turn it into a documented no-op rather than delete it. Synapse documented a case where a migration bug only hit installs that skipped a release, which is the shape of risk a floor creates when it is set too low.
- **Detect the data's version from the data, not from the installed package.** SQLite offers `PRAGMA user_version`, "an integer that is available to applications to use however they want" that SQLite itself never touches. A package version tells you what code is installed; a stamp written at the end of a successful upgrade tells you what the data has actually been through. The two disagree exactly in the failure cases that matter.
- **Keep a very small amount of legacy forever: the version check, the refusal message, and a read-only classifier for data too old (or too unclear) to upgrade.** Delete everything that mutates data in ways the floor version no longer needs. An example from a public desktop app shows why the classifier must outlive the converter: after a converter was removed, the work shifted to deciding safely what to do with profiles that look partly converted.
- **Test the floor with a real floor-version data directory, produced by running the floor release, and test the refusal as a no-write operation.** Also compare a fresh install with floor-plus-migrations; GitLab's squash of pre-2019 migrations was validated by diffing the schema output and found one real difference (a renamed constraint).
- **Without central telemetry you will not know who is below the floor.** The honest answer is to make the refusal self-explanatory and cheap to recover from, to warn in the release before the floor moves, and to treat any counting method (per-version package download counts, an opt-in ping) as a weak signal.

A note on evidence: every URL in Sources was opened in this session, but pages were read through a summarizing fetch tool, so quoted fragments are as extracted by that tool. A few pages I read only through search-result summaries or could not read fully; they are listed in section 8. Design recommendations in sections 3 to 6 are my own reasoning from these sources, and I label inference as such. No upgrade, migration or floor check was run for this article.

Companion article: [When the Database Is Ahead of the Binary](/research/2026-11-05-strict-migration-checks-rollback-window) covers the opposite direction (new data, old binary, rollback windows). This article covers old data, new binary, and what you may delete.

## 1. The situation, stated generally

Before 1.0, a product moves quickly. Each release may rename a column, reshape a JSON state file, move a directory, or fix data that an earlier release wrote wrongly. Each change leaves behind either a numbered migration or an ad hoc `if (legacy) { ... }` branch. After 1.0 the team wants to stop paying for that:

- The code is read, reviewed and kept compiling for a population that mostly no longer exists.
- Old migrations depend on code that kept evolving, so they quietly stop working (more on this below, from both Django's and Rails' documentation).
- A fresh install runs the whole history, which is slow and fragile.
- Tests for ancient states are expensive to keep alive.

The tension is that on a self-hosted product the team cannot see the population. A hosted service can check its own database and delete the migration once every instance is past it. A product installed on many private machines cannot. That is why the prior art below is mostly from self-hosted or distributed software, where the maintainers had to replace "we checked" with "we required".

There are three separate decisions, and conflating them is the usual mistake:

1. **Floor policy:** which source versions will `upgrade` accept?
2. **Enforcement:** how does the product refuse, and when (before or after it changes anything)?
3. **Deletion:** which code and tests become removable once the floor is enforced, and which must stay?

## 2. Prior art: how established projects do it

### 2.1 Django: squash, keep, wait, then remove

Django's migration documentation describes squashing as "reducing an existing set of many migrations down to one (or sometimes a few)". The squashed migration carries a `replaces` list, so it "can coexist with the old migration files" and Django "will intelligently switch between them depending where you are in the history": a database part-way through the old set keeps using the old files until it reaches the end, "while new installs will use the new squashed migration and skip all the old ones".

The part most relevant here is the release process the docs recommend: "squash, keeping the old files, commit and release, wait until all systems are upgraded with the new release (or if you're a third-party project, ensure your users upgrade releases in order without skipping any), and then remove the old files, commit and do a second release." The final transition has three steps: delete the replaced files, repoint dependent migrations at the squashed one, and remove the `replaces` attribute. After that, `migrate --prune` removes the stale rows from the `django_migrations` table.

Three other details matter for a floor:

- Squashing can fail. The docs say it "may result in migrations that do not run", and that `RunSQL`/`RunPython` operations cannot be optimized through unless marked `elidable`. Data-migration steps are where squashing is hardest. (The `squashmigrations` reference mentions a `start_migration_name` argument "to mitigate the squashing limitation" of those operations.)
- Migrations that reach for live application code rot. Django warns that if you import models directly instead of using historical models, "your migrations may work initially but will fail in the future when you try to rerun old migrations (commonly, when you set up a new installation and run through all the migrations to set up the database)". Functions, custom fields and base classes referenced by migrations "will need to be kept around for as long as there is a migration referencing them".
- Django's own conditions for removal are about *knowledge of the population*: "all systems are upgraded", or users "upgrade releases in order without skipping any". A floor is the mechanism that turns the second condition into something enforceable.

### 2.2 Rails: the schema file is the source of truth

The Rails migrations guide is blunt: "Migrations, mighty as they may be, are not the authoritative source for your database schema," and "Your database remains the source of truth." It says loading the schema file is "faster and less error prone" than replaying the full history, and gives the reason replay breaks: old migrations "may fail to apply correctly if those migrations use changing external dependencies" or "rely on application code which evolves separately from your migrations".

On old migrations it says the schema file "is a snapshot of the current state of your database and is the authoritative source for rebuilding that database", which "makes it possible to delete or prune old migration files". Deleted migrations that had already run show up as `NO FILE` in the status output. Rails also warns that `db:migrate:reset` (replaying everything) "can lead to schema drift", whereas `db:reset` uses the schema file only. Note what Rails does not give you: it does not refuse an upgrade from a database that is too old. It simply stops being able to replay history it has deleted. The refusal, if you want one, is yours to build.

### 2.3 Flyway: baseline migrations

Flyway's baseline migrations are the cleanest statement of "fresh installs and existing installs take different paths". In the Flyway tutorial, a baseline is "a single, cumulative migration that represents the state of your database". It has a `B` prefix and behaves as follows: "In existing deployments they have no effect as your database is already where it needs to be." For a new database, "the baseline migration with the latest version is applied first", and "Migrations with a version less than or equal to the latest baseline migration's version are ignored". Repeatable migrations still run.

The separate Flyway page on baselines adds two cautions: "Flyway will not baseline over an existing schema history table", and for a database that already exists you must record a baseline version before migrations can run. Flyway's `baselineOnMigrate` setting is documented as removing "the safety net that stops Flyway migrating the wrong database after a configuration mistake". The analogy for a floor is direct: a baseline is a claim that "everything up to here has already happened", and it should be recorded explicitly, not inferred.

I opened Flyway's documentation for these points but not its source code, so how the tool resolves an existing database with migration history older than the baseline is described only as the tutorial states it.

### 2.4 GitLab: required stops, squash up to the stop, no deletion in place

GitLab is the most explicit source for the full lifecycle, and its developer documentation is public.

- **Policy.** A required stop is a version "you must upgrade to before upgrading to later versions". Between stops the procedure says to "Allow the background migrations for the upgrade to finish". From 17.5 onward stops fall on fixed milestones (`x.2`, `x.5`, `x.8`, `x.11`), and the docs advise going to "the latest available patch release" of the stop, not the first one.
- **Why they exist.** In the developer guide, most stops come from "assumptions about the state of the data model in a given release"; in backwards-compatible designs, "the contract phase will likely introduce a required stop"; and they also arise from "intentional removal of code implemented to workaround previously discovered issues". That last cause is exactly what a post-1.0 cleanup is.
- **Cost.** "Wherever possible, a required stop should be avoided." The guide says users may trail the newest release by as much as three years and still expect a supported path, and that "past required stops have not been discovered for months after their introduction".
- **Notice.** "We give at least two milestones of notice when we schedule a required upgrade stop."
- **Checklist.** Update the upgrade-path documentation and a machine-readable file that is "the single source of truth (SSoT) for all our required stops" in the same change; inform Support and release management; open an issue to "squash migrations to that version in the next release", with deliverables that the migrations are squashed and that a minimum schema version constant matches the init schema version; and in the next release, update the check in the packaging that refuses upgrades from before the stop. Squashing happens after the stop has shipped, not in it.
- **Removal rule.** "Ensure migrations are only removed after they've been a part of a planned required stop." And: do not delete in place. The "Delete existing migrations" page says deletion risks "schema inconsistency" and "leaving a record on the `schema_versions` table that points to a migration that no longer exists", and instead says to turn the migration into a no-op "by removing the code inside `#up`, `#down` or `#perform` methods", with a comment explaining why, approved by a database maintainer.
- **Worked examples.** A public issue removed "all of the pre-15.0 database migrations since that was a required stop", and a follow-up cleaned out pre-16.3 migrations, with deliverables that included finalizing all background migrations from before that version. An older merge request squashed all pre-2019 migrations into a single init-schema migration, justified by "we require GitLab major upgrades to go from one major to the next major version at a time". Its author did not trust a squash tool; they migrated an empty database to that version, dumped the schema, used the dump as the new initial migration, and compared schema output from the branch and from main. The comparison "yields no differences", and the SQL dump showed one: a renamed foreign key constraint.

What GitLab's pages do not say, in what I read: what happens technically if a user skips a stop (the upgrade-paths page lists the sequence but states no consequence), and the exact error a below-floor database produces. The developer guide does mention that skipping a stop can force a migration to run synchronously, "causing downtime if the migration runtime exceeds the maintenance window".

### 2.5 Sentry self-hosted: hard stops for people who upgrade rarely

Sentry's self-hosted documentation lists "hard stops" (for example 9.1.2, 21.5.0, 23.6.2, 23.11.0, 24.8.0 and later ones) and says "When upgrading one must upgrade to **each** hard stop to pick up significant database changes". It also warns: "If you upgrade infrequently, it's less likely that upgrading to the latest version will work." The example path from 22.8.0 to 24.2.0 is `22.8.0 -> 23.6.2 -> 23.11.0 -> 24.2.0`, each step being `git checkout <version>`, `./install.sh`, then start the stack. It also lists specific versions to avoid because of migration errors and `InconsistentMigrationHistory` problems. That last list is a useful reminder: stepping stones need maintenance as well, and a stone that is itself broken is worse than none.

The page does not say how the install script detects the version being upgraded from, so I cannot report how Sentry enforces the stops technically.

### 2.6 Nextcloud: no skipping majors, no downgrades, and the server decides what to offer

Nextcloud's admin manual says "You cannot skip major releases", tells admins to upgrade to the latest point release of the current major first, and gives a path example `18.0.5 -> 18.0.11 -> 19.0.5 -> 20.0.2`. It also says "Downgrading is not supported and risks corrupting your data!" and recommends a fresh install plus restore from backup to go back.

Two details about enforcement. First, the updater's source I read has a guard against installing a lower version over a higher one (`version_compare(...) '<'` throws "Downloaded version is lower than installed version"), but it has no explicit check against skipping majors; that restriction presumably lives elsewhere. A search-result summary of the update-server repository suggests the client sends its exact version and the server answers with what to offer, and that one major step is offered at a time. I did not read the server code, so treat that as unconfirmed. Second, the updater can be told by the server that automatic update is disabled for a release ("The updater is disabled for this update - please update manually"). Both show a design option: let a small manifest outside the binary decide the allowed next step, so that the rule can be changed without shipping new client code.

### 2.7 Synapse: compatibility stamps, and a skipped-release bug

Synapse stores a "compatibility version" in the database. The docs define it as the schema version "of the oldest version of Synapse which will work with the database", and "if `compat_version` is found to be newer than `SCHEMA_VERSION`, Synapse will refuse to start." This is the rollback direction, covered in the companion article, but it shows the idea of stamping the data with what it needs.

On the old-data direction, Synapse's upgrade notes take a looser line than the others: you must read the notes for each version between yours and the latest, but "you do not need to perform an upgrade to each individual version that was missed", although "we recommend that you upgrade through each incompatible database schema version" because that "would give you the ability to roll back the maximum number of versions should anything go wrong". It explicitly says "We do not have a list of which versions must be installed". Its schema documentation keeps full-schema snapshots for fresh installs ("only the most recently-numbered snapshot is used").

The upgrade notes also include a real example of what a floor protects against. A bug introduced in 1.4.0 "could cause the room directory to be incomplete or empty if Synapse was upgraded directly from v1.2.1 or earlier, to versions between v1.4.0 and v1.12.x". Installs created at 1.4.0 or later, upgraded via 1.3.x, or upgraded straight to 1.13.0 or later were fine; the notes provide a SQL repair. That is a migration that was correct for the common path and wrong for one skipping path, found afterwards. A floor does not remove that risk; it moves it to the line you draw.

### 2.8 Kubernetes and PostgreSQL: floors expressed as supported ranges

These two are not self-hosted-app migrations, but they show how to word the rule.

- **Kubernetes.** The version skew policy says "Project policies for API deprecation and API change guidelines require `kube-apiserver` to not skip minor versions when upgrading, even in single-instance clusters." It also defines supported skew for other components and says the project maintains release branches for the three most recent minor versions. The lesson for wording is that "which versions may talk to each other" and "which versions may upgrade to which" are two policies; the page also notes that deployment tools "may place additional restrictions".
- **PostgreSQL.** `pg_upgrade` "supports upgrades from 9.2.X and later to the current major release". Its `--check` option "check clusters only, don't change any data". Its revert section is a good model for a refusal's rollback story: if only `--check` was used, or neither link nor swap mode, the old cluster is unmodified and can be restarted; in link mode, once the new cluster starts, "it is unsafe to use the old cluster" and a backup restore is needed. That is a documentation pattern worth copying: state exactly at which step the old data stops being safe to reuse.

### 2.9 SQLite: `PRAGMA user_version`

SQLite documents `user_version` as an integer at offset 60 in the database header, "available to applications to use however they want. SQLite makes no use of the user-version itself." It is a first-class place to stamp an application's schema level in each database file. `application_id` identifies a file format to tools such as `file(1)`. By contrast, `schema_version` is SQLite's own counter and the docs warn that setting it "can lead to incorrect answers and/or database corruption". I did not find, in the pages I read, any guidance on using `user_version` for migration floors, so the application of it below is my own.

### 2.10 A public example of the classifier outliving the converter

A recent pull request in a public desktop app (an Electron-style application with local profile data) shows what happens after a legacy converter is deleted. The old v1-to-v2 converter was removed, but code remained that classifies a profile and, if it looks legacy, blocks startup and offers a pinned older installer. The PR fixes the classifier: a profile counts as ready only on positive evidence (a `completed` status or seed journal entries); any other non-empty database is treated as "recovery", including failed, in-progress and markerless crash states. Its stated principle is that "clearing a populated database can never be proven safe when the legacy source cannot be located." Reviewers noted two non-blocking edge cases, such as a fresh profile interrupted before its first seed entry being stuck in recovery. This is an open pull request, not a policy document, so it is evidence of the pattern, not of an outcome.

### 2.11 Summary

| Project | Floor mechanism | Old migration removal | Notice |
|---|---|---|---|
| Django | `replaces` squash; users upgrade in order | Second release, after systems upgraded | Docs process |
| Rails | None built in | Delete freely; schema file authoritative | Docs |
| Flyway | Baseline version | `B` baseline ignored on existing DBs | Docs |
| GitLab | Required stops, upgrade check, minimum schema version | Squash up to a shipped stop; no in-place deletion | At least two milestones |
| Sentry self-hosted | Hard stops list | Not examined | Docs list |
| Nextcloud | No skipping majors; server offers next step | Not examined | Docs |
| Synapse | Compat stamp (rollback direction) | Snapshots for fresh install | Upgrade notes |
| PostgreSQL | Stated supported-from range, `--check` | n/a | Docs |

## 3. Design elements for a small self-hosted product

The rest is my reasoning from the sources above, applied to a CLI plus services plus SQLite plus a per-user data directory.

### 3.1 Two versions, and which one decides

There are two candidates for "the version I am upgrading from":

- **Package version:** what `package.json` of the installed code says.
- **Data version:** what the data directory says it has been through.

They differ whenever an upgrade was interrupted, the package was reinstalled or downgraded by hand, the data directory was restored from a backup, or the data was copied to another machine. The floor must be checked against the **data version**, because the floor is a statement about what state the data is in. Practical shape:

- One small state file in the data directory records the product version that last completed a full upgrade, written atomically (write temp file, fsync, rename) as the very last step. Each SQLite database also carries `PRAGMA user_version` for its own schema level. The state file answers "which release's migrations has this data been through"; `user_version` answers "does this database match the schema the code expects", per database.
- An "upgrade in progress" marker is written first, naming the source and target versions, and removed only at the end. An existing marker on the next start means a previous run did not finish; that is the half-migrated case (section 5).
- Compare with semver precedence, not string comparison: `1.0.0-rc.1` is lower than `1.0.0`. Decide explicitly whether pre-release data may upgrade; "no" is the safe answer.
- If the stamp is missing (data from before the stamp existed), do not guess from the package version. Fall back to a small legacy detector that looks at structure (tables, columns, file names) and returns either "at least floor", "below floor", or "unknown". "Unknown" should refuse with a message, not proceed.

Trade-off: two stamps can disagree with each other, and the code must say which wins. My inference: the state file is authoritative for "has this data directory completed upgrades up to X", and `user_version` mismatches are an error that stops startup, not something to repair silently.

### 3.2 Where the refusal runs

Order matters more than anything else on the refusal path. From the prior art, the strongest property is that the refusal changes nothing, as `pg_upgrade --check` does. For a CLI that replaces its own code, I see three layers:

1. **Pre-install check in the old CLI, from target metadata.** Before replacing any code, the running CLI reads the target release's declared upgrade-from floor (for example a field in the published package metadata or a small manifest) and compares it to the data version. This protects users who run an old CLI that already understands floors. It only works for CLI versions that shipped this code, which is why the release before the floor moves matters (section 3.7). I have not verified whether the package manager used for distribution exposes such a field cheaply; that is an implementation detail to check.
2. **Pre-mutation check in the new code.** Whatever replaces the code must, before touching data, read the data version and refuse if it is below the floor. This catches users whose old CLI cannot do layer 1. Because the new code is already installed at this point, the refusal message must say how to put the old code back, not just that the upgrade failed.
3. **Startup guard in every service.** If services start on new code against below-floor data (for example after a manual package update followed by a restart), they must refuse to run rather than "try". PM2 services that crash-loop on refusal are noisy but safe; a clear single log line and a non-restarting exit status is better (a design choice with a trade-off: a service that stays down silently is a different failure).

The message itself should be mechanical and specific: current data version, required minimum, the exact stepping-stone version to install first, the exact command to install it, what that step will do, and the fact that nothing was changed. The stepping-stone should be the latest patch of the floor line, as GitLab and Nextcloud advise ("the latest available patch release", "latest point release of your current major version").

### 3.3 What to keep forever and what to delete

| Keep | Delete (after the floor is enforced) |
|---|---|
| Data-version read, semver compare, floor constant | Per-release migrations for versions below the floor |
| The refusal message and its stepping-stone text | Shims that translate old config keys, file names, enum values |
| A read-only classifier for unstamped or ambiguous data | Code that rewrites old data formats |
| The "upgrade in progress" marker handling | Tests for states that can no longer be reached |
| A baseline/init schema stamped as the floor version | Repair steps whose target states cannot occur at the floor |
| Migrations at or above the floor | Compatibility readers for formats that floor-version code no longer writes |

The right-hand column has a condition that is easy to miss: "formats that floor-version code no longer writes". The floor does not describe the oldest *code*, it describes the oldest *data you accept*. Data created by pre-1.0 code and still carried unchanged through 1.0.x upgrades is floor-version data. If the floor release never rewrote an old-format file, the new code still has to read it (section 5.4).

Choose the floor at the **latest release whose migrations or repairs you still depend on**, not at the first stable release. If a 1.0.3 patch added a repair migration and 1.0.0 data skips it, a floor of 1.0.0 lets unrepaired data through (this is the Synapse skipped-release shape). Either set the floor at 1.0.3, or keep that repair in 1.1.

### 3.4 Baseline schema for fresh installs

A fresh install should not replay history. Rails and Flyway both document the schema-snapshot approach; GitLab squashes into an init schema. For SQLite, the equivalent is a single "create schema at floor version" script, stamped with the floor's `user_version`, followed by the migrations at or above the floor.

Two conditions make this safe:

- **Equivalence:** a fresh install must produce the same schema as a floor-version install that migrates to the same target. GitLab's squash was checked by dumping and diffing the schema; the one difference found was a constraint name. For SQLite, compare `sqlite_schema` text (normalized for whitespace) plus indexes and triggers; this is a cheap test.
- **Do not generate the baseline by hand.** Create it by running the floor release on an empty directory and dumping the result, as the GitLab author did. Hand-written baselines drift from reality.

Django's squash process offers an alternative if you want to avoid a risky one-shot: ship the baseline alongside the old files for a release, then remove. With a floor enforced in a prior release, you have already waited, so the second release can simply delete.

### 3.5 Testing the floor

Tests should guard the rules, not every historical state. A proportionate set:

1. **Real floor fixture.** A data directory produced by installing and running the floor release, with enough data to exercise every table and state file (a few rows per table, one of each file type), committed as a compressed fixture or produced by a script that checks out the floor tag. Do not hand-write it; the sources repeatedly show that replay assumptions fail on real data.
2. **Upgrade from the floor.** Copy the fixture, run the upgrade, assert the schema equals a fresh install and the data version is stamped. Also run it twice to confirm the second run is a no-op.
3. **Refusal changes nothing.** For a below-floor fixture (and for "unstamped", "unknown", and "interrupted marker present"), run the upgrade, assert the exit status and message, and compare a hash of the whole data directory before and after. This is the test that protects the "no corruption" promise.
4. **Fresh vs floor-plus-migrations schema equivalence** (section 3.4).
5. **Interrupted upgrade.** Kill the upgrade after the marker is written and before the stamp, then rerun; assert it either completes or refuses cleanly (section 5.1).

Everything else (per-migration tests for removed versions) is deleted with the migrations. Inference: five tests is enough because they guard the rules (version check, atomic stamp, schema equivalence), not the edge cases.

### 3.6 Knowing who is below the floor without central telemetry

The sources mostly solve this by policy rather than measurement: GitLab publishes stops and reports users trailing by years; Django says wait until "all systems are upgraded" or require in-order upgrades. A product with no central telemetry can use these signals, each of them weak:

- **Package download counts per version.** npm's registry documentation describes `GET https://api.npmjs.org/versions/{package}/last-week`, with the caveat that "Download count for specific versions of a package are only available for the previous 7 days". It does not define what counts as a download (the page links to a separate explanation), and downloads are not installs: CI, mirrors and reinstalls inflate them. Useful as a ceiling on how old versions are still being fetched, not as a count of users.
- **A local, offline warning.** The release before the floor can print, during `upgrade` and in status output, "the next minor will not upgrade from versions below X; you are on Y". This needs no network and reaches exactly the people who matter. It cannot reach people who never run upgrade, which is the group the floor will strand anyway.
- **An opt-in, anonymous version ping.** This gives data but costs trust and adds a service to run and secure; for a privacy-sensitive self-hosted agent product it needs explicit consent and a clear description of what is sent. Whether it is worth it depends on how you feel about the privacy trade-off; the sources do not settle it.
- **Support channels.** Issue forms that ask for the version, release-note comment threads. Biased toward people who are already in trouble.

Be honest in the release notes about what you do not know: "we cannot see how many installations are below 1.0.0; if you are, do this first."

### 3.7 Communication: the stop is announced one release ahead

GitLab's rule is at least two milestones of notice; Django's is a whole release between squashing and deleting. For a small team with a slower cadence, I would argue for at least one full released minor of notice plus the stepping-stone documentation in place before the floor moves. Concretely:

- In the last release that still contains the migrations (a 1.0.x patch, or 1.0 final), add the warning from 3.6 and a release-notes section titled "Upgrade floor" that gives the date or release at which the floor moves and the stepping-stone version.
- In the release that moves the floor, put the floor in the first paragraph of the notes, again with the stepping-stone command, and in the docs page for upgrades.
- Keep a short "upgrading from older versions" page permanently. Sentry's and Nextcloud's pages are the model: an explicit path example.
- If there is a machine-readable list of floors (GitLab's single-source-of-truth file), make the CLI's refusal read that, so docs and enforcement cannot drift.

### 3.8 A maintenance branch for the old line

The stepping stone has to stay usable. That means:

- Keep the last pre-floor line (here, 1.0.x) installable: do not unpublish it, and keep its tag and release artifacts. A broken stone is worse than no stone (Sentry's own list of versions to avoid shows how this goes wrong).
- Take fixes on that line only for what the stepping-stone role needs: data-safety bugs in migrations, install failures, security issues. Do not add features, and do not change the schema. A schema change on the stone line changes what "floor" means and invalidates your fixtures.
- Branch from the release tag, fix on the branch and tag directly from it. That keeps the line's history auditable and avoids merging old-line fixes into the new line by accident.
- Say how long the line is supported. A floor with an indefinite stone is a promise you will not keep.

## 4. Why this matters especially for AI agent runtimes

This is short, because the general design above applies. Three agent-specific points:

- **Unattended upgrades.** Agent runtimes are often upgraded by a script or by an agent itself following a runbook. A refusal must be machine-readable (a distinct exit status and a stable message prefix), so an automated caller can tell "refused for floor reasons" from "failed", and must never prompt interactively.
- **Long-lived state with user meaning.** The data directory holds memory, conversation history and schedules that users value more than the code. "Delete and reinstall" is not an acceptable stepping stone for below-floor users; the stone must preserve data.
- **Agents invent workarounds.** An agent that sees a refusal may try to bypass it (edit the stamp, force-install) because the goal says "upgrade". The refusal text should say not to edit the stamp, and the override, if there is one, should be a deliberate, logged, human-level action. This is an inference from how automated runbooks behave, not from a source.

## 5. Failure modes

### 5.1 Half-migrated data directories

The upgrade touches several databases and files; it can die between them. The "upgrade in progress" marker (3.1) turns this from silent into detectable. On the next run the code must decide between "resume" and "refuse". Resume is only safe if each step is idempotent and was designed to be rerun (SQLite DDL in a transaction, file moves done with check-then-rename). Otherwise refuse and point at the pre-upgrade backup, which the upgrade should take before the first write (PostgreSQL's `pg_upgrade` documentation is clear about which steps invalidate the old data; borrow that precision). Floor deletion makes this worse in one way: the resume path for a below-floor partial state has just been deleted, so the code must identify such a state and refuse, not attempt the missing migration.

### 5.2 Users who skipped releases

The Synapse 1.4.0 bug is the concrete example from this research: correct for the usual path, wrong for those who skipped. Skipping is the majority case for infrequent upgraders (Sentry's page says as much). Defences, in order of cost: set the floor above releases whose skip paths you cannot test; test the upgrade from the floor *and* from one middle release; document a stepping-stone path; and keep a post-upgrade check that reports anomalies (for example, a table that should be non-empty) rather than assuming success.

### 5.3 Rollback after a refused upgrade

A refusal must leave the old version runnable. The companion article covers data written by a newer binary; here the case is simpler if enforcement runs before any mutation, and harder if layer 2 (3.2) refuses after the code was replaced. Then rollback means reinstalling the old package against untouched data, and the message must state that. Nextcloud's warning is the reminder of what happens otherwise: "Downgrading is not supported and risks corrupting your data". Rehearse the layer-2 refusal and the reinstall once. PostgreSQL's pattern of stating exactly when the old data stops being reusable is the model.

### 5.4 Data written by old code paths that later code still reads

This is the failure that a floor does not fix and deletion can create. Data written by pre-1.0 code and *never rewritten* by any 1.0.x release is floor-version data that new code must still read. Examples of shapes: an old enum value stored in a text column, a config key that older code wrote and the new code still reads with a fallback, a file layout. Before deleting a compatibility reader:

1. List every place where the product reads persisted data (database columns, state files, config).
2. For each, ask whether floor-version code can have written an old shape that only this reader understands.
3. If yes, either keep the reader, or add a migration at or above the floor that rewrites it (and then the floor must be at the release that contains that migration).

Django's note that migrations keep referencing functions and field classes is the same effect inside migration code: deleting an apparently unused helper breaks replay.

### 5.5 Deleting a migration that also repaired data

Migrations are written to change schema, but in practice many also repair data written wrongly by an earlier release. GitLab's no-op rule and "remove only after a planned required stop" address this: the schema change might be recorded in the squash, but the repair is not. The check before removing any migration is to read its body for data statements (updates, deletes, inserts, file writes) and ask whether the floor version can still produce the broken data it fixes. If yes, move the repair into code that runs on floor-version data (and test it), or raise the floor. This is why the baseline must be generated from a floor-version database (3.4), not from the migration files: a dump contains the schema, not the repair.

### 5.6 Dependencies that moved

Rails' warning that old migrations "may fail to apply correctly if those migrations use changing external dependencies" and Django's historical-models warning describe the reason deleting is attractive, and why testing replay of old migrations is not a substitute for deletion plus a floor. If the migrations stay but call live code, they rot invisibly.

## 6. Trade-offs, honestly

- **You may not need to delete anything.** For a small product, frozen migration files that touch only SQL and no live application code cost little to keep. The strongest sources for deletion (Rails, Django) say replay breaks when migrations use evolving code or models; if yours do not, the benefit is smaller. The actual cost of keeping them is test and review time, and the confusion of states nobody can reach. I cannot quantify that; no source gives a number I could verify.
- **A floor strands someone.** Rails does not refuse; GitLab and Sentry do and explain how to hop. The stepping stone costs maintenance of the old line, and the more people below the floor, the more that costs. If you cannot afford the old line, set the floor lower.
- **Early refusal vs best-effort upgrade.** Synapse's looser stance ("you do not need to perform an upgrade to each individual version") is cheaper for users but relies on testing every skip path or accepting bugs like the 1.4.0 case. Strict stops (Nextcloud, GitLab) cost users more steps and reduce your test matrix. For a small team I lean towards strict, because the matrix grows quadratically with versions you accept (a simple counting argument, not a measured fact).
- **One release of notice may be too little for a slow-moving user base.** Self-hosted users of an agent platform may upgrade rarely; one released minor is a minimum. GitLab's two milestones is a reference point from a project with a fixed cadence.
- **A tiny classifier is code you must keep correct.** The Electron-style example above shows that even the "ready or recovery" decision needs review. Keep it small, and test it with the fixtures from 3.5.

## 7. A recommended checklist for a small team

Before the release that moves the floor (1.0.x or the release right before):

1. Choose the floor as the latest release whose migrations or repairs you still depend on; write it in one place (a constant plus a short manifest or docs entry).
2. Ship the data-version stamp (atomic state file plus `user_version` per database) and the "upgrade in progress" marker in the line that is still below the floor, so data has the stamp when users arrive at the floor.
3. Ship the offline warning, the release-notes "Upgrade floor" section and the stepping-stone docs; state when the line will stop receiving fixes.
4. Produce the real floor fixture from the floor release; record its schema dump.
5. Audit persisted-data readers (5.4) and data-touching migrations (5.5); list what must be kept or moved.

In the release that moves the floor:

6. Implement the three enforcement layers (pre-install check if possible, pre-mutation check, startup guard); refuse before any write; message gives current, required, stepping-stone, command, "nothing was changed", and whether to edit the stamp (never).
7. Generate the baseline from the floor release, not by hand; diff fresh-install schema against floor-plus-migrations.
8. Delete migrations and shims below the floor only after items 4 and 5 are done; keep the version check, the classifier and the marker handling.
9. Test: upgrade from floor; refusal changes nothing (hash before and after); fresh versus upgraded schema equality; interrupted upgrade. Run only these, plus anything the diff touches.
10. Tag the old line's last release, keep it installable, and keep fixes there schema-free.

After:

11. Watch the signals from 3.6; answer below-floor reports with the stepping-stone command, not a custom fix.
12. Before raising the floor again, repeat items 1 to 5 and give a full release of notice.

## 8. What I could not confirm

- **GitLab:** the upgrade-paths page states the sequence but no consequence for skipping a stop; the exact refusal behavior and error text of a below-minimum database were not in what I read. The pre-15.0 and pre-16.3 removals and the pre-2019 squash were read from the issue and merge-request pages; the earlier removal issue itself I did not open, only its reference in the later one.
- **Nextcloud:** I did not read the update-server code; "one major step offered at a time" and staged rollout rely on a search-result summary of its repository and one issue thread that I did not open. The updater source I read contains a downgrade guard but no explicit skip-major check.
- **Sentry:** how the install script detects the version being upgraded from is not stated on the page I read.
- **Synapse:** the upgrade notes page is long; I read the first 100,000 characters through the fetch tool, the 1.13.0 note from the raw document, and the remainder only for a few specific questions. The schema page does not say when old deltas are deleted.
- **Flyway:** I read the documentation, not the source. The Flyway baseline-migrations page on the documentation site was not retrievable at the URL I tried; the tutorial in the project repository covers the behaviour.
- **Home Assistant, Discourse and Chromium:** I searched for each project's minimum-upgrade policy and found nothing I could cite, so they are not covered. I also found no authoritative source on how Chromium or Electron apps delete profile migration code after a number of releases.
- **SQLite and `user_version` use for floors:** the page says nothing on this; my application of it is design reasoning. The last 1,343 characters of the SQLite PRAGMA page were not read.
- **npm per-version download counts:** I read the registry documentation page for the endpoint and window; what counts as a download is defined on a separate page I did not open.
- **Cost claims:** no source gives numbers on how much maintenance old migration code costs, or how many installs sit below a given version. I did not invent any.
- **All design elements in sections 3, 4 and 7** (the three-layer enforcement, the stamp and marker design, the five-test set, the notice length, the quadratic-matrix argument) are my own reasoning from the sources above; I ran no upgrade, migration, SQLite or rollback test to check them.

## Sources

- https://docs.djangoproject.com/en/5.1/topics/migrations/
- https://docs.djangoproject.com/en/5.1/ref/django-admin/#squashmigrations
- https://guides.rubyonrails.org/active_record_migrations.html
- https://github.com/flyway/flyway/blob/main/documentation/Reference/Tutorials/Tutorial%20-%20Baseline%20Migrations.md
- https://documentation.red-gate.com/fd/baselines-273973441.html
- https://documentation.red-gate.com/fd/flyway-baseline-on-migrate-setting-277578974.html
- https://docs.gitlab.com/update/upgrade_paths/
- https://docs.gitlab.com/development/avoiding_required_stops/
- https://docs.gitlab.com/development/database/required_stops/
- https://docs.gitlab.com/development/database/deleting_migrations/
- https://gitlab.com/gitlab-org/gitlab/-/issues/409574
- https://gitlab.com/gitlab-org/gitlab/-/merge_requests/31936
- https://develop.sentry.dev/self-hosted/releases/
- https://docs.nextcloud.com/server/latest/admin_manual/maintenance/upgrade.html
- https://raw.githubusercontent.com/nextcloud/updater/master/index.php
- https://github.com/nextcloud-releases/updater_server
- https://element-hq.github.io/synapse/latest/upgrade.html
- https://element-hq.github.io/synapse/develop/development/database_schema.html
- https://raw.githubusercontent.com/element-hq/synapse/develop/docs/upgrade.md
- https://kubernetes.io/releases/version-skew-policy/
- https://www.postgresql.org/docs/current/pgupgrade.html
- https://www.sqlite.org/pragma.html#pragma_user_version
- https://raw.githubusercontent.com/npm/registry/main/docs/download-counts.md
- https://github.com/CherryHQ/cherry-studio/pull/25469
- https://docs.mattermost.com/administration-guide/upgrade/upgrading-mattermost-server.html (read; it defers the upgrade-path rules to other pages and so supports no claim above beyond the backup advice)
