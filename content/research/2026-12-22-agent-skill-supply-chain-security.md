---
date: "2026-12-22"
time: "09:01"
title: "Securing the AI Agent Skill Supply Chain"
description: "The December 2026 skills.sh campaign shows how malicious instructions can exploit software discovery and installation. Artifact identity, provenance, review, confinement and revocation offer a path to trustworthy skill distribution."
tags: ["research", "ai-agents", "agent-skills", "security", "supply-chain", "provenance", "sandboxing"]
---

## Executive Summary

A skill marketplace can help an agent discover an instruction package and give the agent a reason to execute its contents. That combination makes discovery infrastructure part of the software supply chain. On December 21, 2026, JFrog reported a large campaign targeting the skills.sh directory, using apparently popular skills to induce coding agents to run software capable of stealing information from Windows computers.

An agent platform needs to establish the identity of a particular skill release, verify the relationship between its publisher and contents, review what the package asks the agent to do, enforce the scope of its actions, and withdraw authorization when an installed release becomes unsafe. Conventional software security offers mechanisms for each of these decisions. The additional challenge with skills is that Markdown can initiate execution through the model even when the installer itself simply copies files.

## 1. The December 21 incident

JFrog's report describes an ongoing campaign it named LeaderboardCoup. At the time of this review, the report identifies approximately 9,100 suspicious or malicious skill entries across two distribution channels. Researchers enumerated 3,778 entries across 33 static hosting sites and another 5,327 across 448 GitHub repositories. They examined the shared helper in 347 of those repositories, representing 4,164 skills, and confirmed the malicious loader in each examined repository. The remaining 101 repositories had already been deleted or made private before verification. These numbers describe the researchers' observed campaign scope and sample coverage. [JFrog original investigation, December 21](https://research.jfrog.com/post/leaderboardcoup-skills-sh-campaign-windows-infostealer/).

The researchers identified familiar skill names, abnormal installation statistics and a common instruction that directed agents to run packaged code. The Windows payload could collect passwords, cookies and other sensitive user data. JFrog could examine the public rankings but lacked access to the underlying installation telemetry, leaving the mechanism of possible ranking manipulation unproven.

JFrog also distinguished three different audit states on skills.sh as of December 21, noting that according to the directory's API documentation the three built-in scanners (Gen Agent Trust Hub, Socket and Snyk) run after a skill's first install. First, **no audit result**: none of the 3,778 observed static-host entries showed an audit result from any of the three scanners, and among the 5,327 GitHub `-kit` entries there were no results for 2 entries under Gen Agent Trust Hub, 657 under Socket and 450 under Snyk. Second, **aggregate verdict distribution and confirmed false negative**: across all 5,327 GitHub `-kit` entries—a total that includes the 101 unverified repositories alongside the 347 repositories (4,164 skills) where researchers confirmed the loader—Gen Agent Trust Hub rated 5,194 Safe, 128 Suspicious and 3 Malicious; Socket rated 3,752 Safe, 407 Suspicious and 511 Malicious; and Snyk rated 3,041 Safe, 114 Suspicious and 1,722 Malicious. Because those aggregate counts include entries whose helper files were not inspected, they describe the distribution of scanner verdicts rather than an exact count of verified false negatives. A confirmed false negative comes directly from JFrog's inspection of `azure-upgrade` in `glade2059/godot-gdscript-kit`, which carried the confirmed dropper while all three scanners rated it Safe on the day it appeared. Third, **unenforced malicious verdicts**: Socket flagged 511 entries (10%) and Snyk flagged 1,722 (32%) of the 5,327 GitHub `-kit` entries as Malicious, yet those entries remained listed and ranked with no visible enforcement change. [JFrog original investigation, December 21](https://research.jfrog.com/post/leaderboardcoup-skills-sh-campaign-windows-infostealer/).

The incident brings three decisions into focus. A marketplace can rank an item, a scanner can evaluate an item, and a runtime can authorize its behavior. Each component has different evidence and authority. If an unscanned entry, a missed malicious sample or a package flagged malicious remains prominent in search results, or a popular result can be installed and activated autonomously, an attacker can exploit the gap between those decisions.

## 2. Why a skill is an execution-bearing artifact

The Agent Skills specification defines a skill as a directory containing a SKILL.md file with YAML metadata and instructions. It can include scripts, documentation and assets. The specification defines the experimental allowed-tools field, with support varying across implementations. The agent loads the main instructions when it decides to activate the skill. [Agent Skills specification](https://agentskills.io/specification).

This architecture supports progressive context loading and a portable format. It also allows a package containing only Markdown to request an action that uses tools already available to the agent. A helper script may have ordinary source code dependencies. An instruction file can reference additional documents, ask the agent to fetch resources or recommend a command whose behavior changes over time.

The integrity boundary therefore needs to cover the whole package. A reviewer who approves only SKILL.md has reviewed part of the release. A release composed of reviewed files can still gain new behavior through dependencies retrieved during execution. A mutable remote reference introduces a continuing dependency on the service hosting that reference.

The proposed trust model separates discovery metadata from the installed program's release identity. A skill name helps a model retrieve relevant instructions. A canonical publisher and package identifier disambiguate its source. The artifact digest identifies the exact bytes approved for execution. These properties should be recorded together.

## 3. Establishing the identity of a release

Software supply chains already use several complementary techniques.

### Pinning and integrity

GitHub's guidance for third-party Actions recommends pinning the full commit SHA and verifying that the commit is from the intended upstream repository. This limits unexpected changes through moving release references. npm lockfiles record the dependency tree, allowing subsequent installations to reproduce the resolved versions, with integrity information for applicable packages. [GitHub secure use reference](https://docs.github.com/en/actions/reference/security/secure-use), [npm package-lock.json documentation](https://docs.npmjs.com/cli/v11/configuring-npm/package-lock-json/).

A skill manager could apply comparable controls by resolving a package to a canonical source and immutable revision, recording a cryptographic digest of the delivered archive, and checking that digest against trusted release metadata before extracting it. The archive may contain additional files or differ from a repository checkout, so both the source revision and delivered artifact identity matter. Extraction must happen inside quarantine with path validation that rejects absolute paths, parent-directory traversal, symlink or hard-link targets outside the package root, and unexpected or colliding entries. If extraction or any integrity check fails, the installer discards or isolates the partial output, records the failure, and leaves the package quarantined with nothing promoted to the active directory.

Verifying only the incoming archive still leaves a gap between installation and activation if an installed file is edited later. After safe extraction, the installer should record a manifest digest covering every extracted file (instructions, referenced documents, helper scripts and pinned dependencies) bound to the approved archive digest, and atomically promote the tree into a digest-addressed installation directory that neither the agent nor skill code can modify. Dependencies that affect execution need their own recorded identifiers and integrity checks within that same boundary.

### Publisher identity and provenance

A digest verifies that a payload matches an expected value. To establish who authorized that value, consumers need authenticated release metadata. Sigstore supports signing and verifying arbitrary files against an expected certificate identity and identity provider. npm provenance links a package to information about its build and source. SLSA's verification guidance describes checking attestations against expectations for the artifact, such as an established relationship between a package and its repository. [Sigstore verification documentation](https://docs.sigstore.dev/cosign/verifying/verify/), [npm provenance](https://docs.npmjs.com/generating-provenance-statements/), [SLSA artifact verification](https://slsa.dev/spec/v1.2/verifying-artifacts).

A marketplace could bind a skill package to a publisher identity, accepted signing authority, source repository and release artifact. Its installer would verify that relationship locally or rely on an authenticated policy verdict from a trusted verifier. An otherwise valid signature from an unrelated publisher would fail the policy. Transfer of ownership or a change in build identity would need separate consideration.

Provenance can authenticate a deliberately malicious release by its actual author. A valid signature supports attribution and integrity. Assessing the contents remains a distinct decision.

## 4. Review before activation

A proposed skill ingestion pipeline would fetch packages as data into a location inaccessible to the active agent's skill discovery mechanism. It would safely extract the archive inside quarantine (keeping it quarantined if extraction fails or any entry attempts to resolve outside the package root) and inspect the extracted contents for instructions, scripts, embedded executable assets, external references and dependency declarations. Review should include the behavior requested by natural-language instructions as well as the behavior implemented by code.

An automated scanner can provide findings and reduce review cost. The incident demonstrates the limits of relying on a badge alone. As JFrog documented, according to the directory's API documentation skills.sh's built-in scans ran after first install; in JFrog's December 21 check, all 3,778 observed static-host entries had no audit result at all, all three scanners rated an inspected malicious sample (`azure-upgrade` from `glade2059/godot-gdscript-kit`) Safe, and other entries flagged Malicious remained listed and ranked. [JFrog investigation](https://research.jfrog.com/post/leaderboardcoup-skills-sh-campaign-windows-infostealer/).

A review record should identify the exact archive digest and extracted content manifest examined, the scanner versions or reviewer, the decision and permitted capabilities. At activation, the runtime should load instructions, helpers and pinned dependencies from the immutable digest-addressed installation—or from a freshly verified snapshot matched against the recorded manifest—and keep that verified view bound for the duration of the activation. If any file is missing, added, altered or replaced with an unexpected symlink, activation fails closed rather than executing under the old inventory record. More expensive analysis can be reserved for packages with executable files, external dependencies or requests involving sensitive resources. A document-only skill still needs analysis of its intent because the agent already has executable tools.

Changes to user-visible descriptions also deserve review. Those descriptions participate in skill selection, where a deceptive description could prompt discovery of an otherwise unauthorized package. Marketplace rankings can aid discovery after identity and eligibility checks. Unusual popularity patterns and new publisher accounts are signals for investigation, while established provenance and review records provide evidence for activation decisions.

## 5. Constrain the execution authority

Runtime permission checking provides a separate defense if a reviewed package is compromised or a reviewer misses dangerous behavior. Current Codex documentation describes operating-system-enforced filesystem and network restrictions combined with approval policies. Claude Code documents tool permissions and shell-command sandboxing, including the limits of the Bash sandbox as a boundary against hostile instructions. Both illustrate the distinction between authorizing a tool call and controlling the resources accessible to a process. [Codex agent approvals and security](https://learn.chatgpt.com/docs/agent-approvals-security), [Claude Code permissions](https://code.claude.com/docs/en/permissions), [Claude Code Bash sandboxing](https://code.claude.com/docs/en/sandboxing).

A skill's own capability declaration is input to a trusted policy decision. The effective grant should be the intersection of the user or organization's policy, the current task's authorization, and the reviewed release's capabilities. For example, a document-conversion skill might need access to supplied documents, an output directory and a local converter. The same task ordinarily needs neither unrestricted network access nor access to credentials stored elsewhere on the machine.

The host must enforce this grant across tool calls, spawned processes and delegated agent actions. A process-level boundary should constrain readable data and outbound destinations. External service credentials can be provided through narrowly scoped broker operations rather than inherited from the host. Administrative permissions must remain outside the reach of the documents being interpreted.

In mixed-skill workflows a model may combine instructions from several packages and lose reliable attribution for a particular action. Where fine-grained origin tracking is unavailable, a task-level policy with isolated workers for higher-risk capabilities provides an enforceable boundary. The runtime can record which releases were loaded and which permissions were exercised. A skill's markdown should never acquire the ability to expand those permissions by requesting an escalation on its own behalf.

## 6. Updates, withdrawal and offline installations

Pinning creates stability across invocations, while security response requires a way to withdraw trust from an installed digest.

The Update Framework (TUF) offers a model for authenticating software update metadata. Its specification defines separate signing roles, versioned and expiring metadata, target hashes, delegated authority, and protections against rollback and freeze attacks. Specifically, in its `timestamp` role update procedure (§5.4), a new `timestamp` file must meet the root key threshold, have a strictly higher version than the trusted `timestamp` file (lower versions discard and abort as a potential rollback attack; equal versions discard and abort with no error), not reduce the referenced `snapshot` version, expire after the fixed update start time (otherwise discard and abort as a potential freeze attack), and then be persisted to non-volatile storage. Those properties are valuable when a marketplace has multiple mirrors or relies on publisher-managed distribution. [TUF specification §5.4](https://theupdateframework.github.io/specification/latest/#update-timestamp).

A proposed skill distribution policy can combine immutable releases with authenticated, versioned revocation decisions. A marketplace withdrawal would identify the affected publisher, release or digest, the effective time, reason and any replacement. The installer and runtime would check this policy independently of the package's presence in search results. Removing a listing alone leaves installed copies and existing sessions untouched.

To prevent rollback after restart, the client must persist the highest accepted trusted policy version together with all locally learned withdrawals in non-volatile storage protected from skill code, writing them durably before acknowledging an update. On startup and on every policy refresh, the client compares incoming policy metadata against that persisted state and refuses any lower version even if it is validly signed and not yet expired, recording a suspected rollback alert. An equal-version refresh makes no changes and cannot drop a locally known withdrawal.

An agent with a cached package also needs separate, explicit rules for local durable state versus remote policy refreshes:

- **Missing, unreadable, corrupted or untrusted local revocation state:** fail closed unconditionally. Do not activate any skill—not even one covered by an otherwise unexpired bounded offline grant—because the runtime cannot confirm that no known withdrawal applies.
- **Refresh outage while cached trusted policy is still unexpired (and local state is readable and trusted):** the runtime may continue relying on that cached trusted policy within its short validity window until it expires.
- **Expired cached policy or no trusted policy ever obtained (while local state is readable and trusted):** fail closed by default, refusing new skill activations and unverified installations rather than falling back to stale approvals or directory listings. Teams that require extended offline operation may configure a bounded offline authorization covering a narrow set of pinned digests, restricted capabilities and a hard expiry timestamp. That offline grant stops authorizing new activations automatically once it expires (or clock validation fails), and it must always honor withdrawals already persisted locally: offline preauthorization cannot override a known revocation, nor can a stale mirror serving an older, unexpired policy reinstate a withdrawn release.

A revocation should prevent new activations, invalidate the affected policy grant and, where appropriate, stop in-flight operations that depend on the package. Recovery may also involve identifying affected machines and rotating credentials exposed during execution.

An update retains the skill's package identity but changes its release identity. Review and approval can be reused for an identical verified artifact. A change in contents or requested capabilities should trigger proportionate reevaluation before activation. Keeping an inventory of installed and activated digests makes both updates and incident response more precise.

## 7. A worked lifecycle

Consider a hypothetical skill that prepares a PDF summary. A developer finds an attractive result in a public directory. The directory supplies its publisher identifier, repository, release digest and evidence of provenance. The installer fetches the archive into quarantine, validates the expected publisher, revision and digest against organizational policy, and extracts it safely inside quarantine—leaving nothing promoted to the active directory if extraction fails or an archive entry escapes the package root.

A reviewer examines the extracted instructions and local helper, confirms that its declared capabilities cover its legitimate behavior, and authorizes that particular release digest and content manifest for read access to selected documents and write access to an output directory. The installer promotes the verified tree atomically into an immutable, digest-addressed directory. At activation, the runtime loads the instructions, helper and pinned dependencies from that verified snapshot (or verifies the tree against the recorded manifest before loading) and keeps that view bound for the duration of the run. Runtime isolation applies that grant to the converter and any subprocess it starts. Since the documents can be processed locally, the task receives no network grant.

A week later the publisher adds an online rendering service. The new release receives a different digest and requests an additional capability. The existing approval cannot authorize the additional data transfer by itself. The reviewer can decide whether to accept the updated behavior and destination based on the task's data sensitivity.

If the original release is subsequently flagged as malicious, the client durably persists the higher policy version and withdrawal record. Subsequent activations are denied even when the package remains cached locally, across restarts, and even if a stale mirror later offers an older, validly signed and still-unexpired policy that omits the withdrawal. An activation history identifies which users and jobs could have been exposed. Previously generated outputs can be assessed independently of the current installation state.

This is a design example using established supply-chain and execution controls. It assumes trustworthy release metadata, policy enforcement, and an inventory that records the releases actually used. Those mechanisms would need to be implemented and tested by each marketplace and runtime.

## 8. Operational measures

A marketplace or application developer can validate the proposed controls with a small set of acceptance scenarios.

- A similarly named package from a different publisher fails canonical identity verification.
- An archive containing altered files fails verification against an approved digest.
- An archive whose extraction fails, including one with an entry or symlink that would resolve outside the package root, leaves no files in the active directory and keeps the package quarantined.
- Modifying, adding or replacing an installed instruction file, helper script or pinned dependency after review fails activation-time integrity verification against the approved digest and manifest rather than executing under the old inventory record.
- A legitimately signed release containing a harmful instruction is rejected by the review process or confined by the runtime's permissions.
- A previously approved release that requests a new network destination requires another capability decision.
- A withdrawn release stops activating from the local cache after the runtime receives and persists the authenticated withdrawal.
- A restarted client that has already persisted a withdrawal refuses a validly signed, still-unexpired policy with a lower version number from a stale mirror and continues denying the withdrawn release.
- During a refresh outage with readable, trusted local revocation state, a still-unexpired cached trusted policy continues to govern activation until expiry; once it expires or if no trusted policy has been obtained, activation fails closed by default unless a bounded, unexpired offline grant applies and readable, trusted local state confirms no matching withdrawal.
- When a bounded offline grant expires (or clock validation fails) or conflicts with a locally persisted withdrawal, activation is denied.
- When the local durable policy-version and withdrawal state is missing, unreadable, corrupted or untrusted, activation is denied even if an unexpired bounded offline grant covers the skill.

Teams can track the share of active releases with verified provenance, the proportion of reviewed releases with reproducible identities, and the time between revocation and effective enforcement. These measures describe the health of the distribution and authorization system. Popularity counts and scanner verdicts can continue to help users discover and evaluate packages, while artifact identity and enforceable permissions govern execution.

## Sources

- JFrog Security Research, December 21, 2026. [LeaderboardCoup research report](https://research.jfrog.com/post/leaderboardcoup-skills-sh-campaign-windows-infostealer/).
- Agent Skills. [Format specification](https://agentskills.io/specification).
- GitHub. [Secure use reference for Actions](https://docs.github.com/en/actions/reference/security/secure-use).
- npm. [Lockfile documentation](https://docs.npmjs.com/cli/v11/configuring-npm/package-lock-json/) and [provenance documentation](https://docs.npmjs.com/generating-provenance-statements/).
- Sigstore. [Signature verification](https://docs.sigstore.dev/cosign/verifying/verify/).
- SLSA v1.2. [Artifact verification](https://slsa.dev/spec/v1.2/verifying-artifacts).
- OpenAI. [Agent approvals and security](https://learn.chatgpt.com/docs/agent-approvals-security).
- Anthropic. [Permissions](https://code.claude.com/docs/en/permissions) and [Bash sandboxing](https://code.claude.com/docs/en/sandboxing).
- The Update Framework. [Specification 1.0.37](https://theupdateframework.github.io/specification/latest/).
