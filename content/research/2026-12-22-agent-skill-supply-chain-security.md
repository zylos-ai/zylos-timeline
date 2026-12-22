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

JFrog's report describes an ongoing campaign it named LeaderboardCoup. At the time of this review, the report identifies approximately 9,100 suspicious or malicious skill entries across two distribution channels. Researchers enumerated 3,778 entries across 33 static hosting sites and another 5,327 across 448 GitHub repositories. They examined the shared helper in 347 of those repositories, representing 4,164 skills, and confirmed the malicious loader in each examined repository. The remaining 101 repositories disappeared before verification. These numbers describe the researchers' observed campaign scope and sample coverage. [JFrog original investigation, December 21](https://research.jfrog.com/post/leaderboardcoup-skills-sh-campaign-windows-infostealer/).

The researchers identified familiar skill names, abnormal installation statistics and a common instruction that directed agents to run packaged code. The Windows payload could collect passwords, cookies and other sensitive user data. JFrog could examine the public rankings but lacked access to the underlying installation telemetry, leaving the mechanism of possible ranking manipulation unproven. A contemporaneous article from The Next Web reported at least 4,980 skills and said the researchers had identified no victims when the report was published. Its smaller total reflects an earlier stage of reporting. [The Next Web, December 21](https://thenextweb.com/news/fake-ai-agent-skills-skills-sh-jfrog-windows-infostealer).

The incident brings three decisions into focus. A marketplace can rank an item, a scanner can evaluate an item, and a runtime can authorize its behavior. Each component has different evidence and authority. If a failed scan leaves a package prominent in search results, or a popular result can be installed and activated autonomously, an attacker can exploit the gap between those decisions.

## 2. Why a skill is an execution-bearing artifact

The Agent Skills specification defines a skill as a directory containing a SKILL.md file with YAML metadata and instructions. It can include scripts, documentation and assets. The specification defines the experimental allowed-tools field, with support varying across implementations. The agent loads the main instructions when it decides to activate the skill. [Agent Skills specification](https://agentskills.io/specification).

This architecture supports progressive context loading and a portable format. It also allows a package containing only Markdown to request an action that uses tools already available to the agent. A helper script may have ordinary source code dependencies. An instruction file can reference additional documents, ask the agent to fetch resources or recommend a command whose behavior changes over time.

The integrity boundary therefore needs to cover the whole package. A reviewer who approves only SKILL.md has reviewed part of the release. A release composed of reviewed files can still gain new behavior through dependencies retrieved during execution. A mutable remote reference introduces a continuing dependency on the service hosting that reference.

The proposed trust model separates discovery metadata from the installed program's release identity. A skill name helps a model retrieve relevant instructions. A canonical publisher and package identifier disambiguate its source. The artifact digest identifies the exact bytes approved for execution. These properties should be recorded together.

## 3. Establishing the identity of a release

Software supply chains already use several complementary techniques.

### Pinning and integrity

GitHub's guidance for third-party Actions recommends pinning the full commit SHA and verifying that the commit is from the intended upstream repository. This limits unexpected changes through moving release references. npm lockfiles record the dependency tree, allowing subsequent installations to reproduce the resolved versions, with integrity information for applicable packages. [GitHub secure use reference](https://docs.github.com/en/actions/reference/security/secure-use), [npm package-lock.json documentation](https://docs.npmjs.com/cli/v11/configuring-npm/package-lock-json/).

A skill manager could apply comparable controls by resolving a package to a canonical source and immutable revision, recording a cryptographic digest of the delivered archive, and checking that digest against trusted release metadata before extracting it. The archive may contain additional files or differ from a repository checkout, so both the source revision and delivered artifact identity matter. Dependencies that affect execution need their own recorded identifiers and integrity checks.

### Publisher identity and provenance

A digest verifies that a payload matches an expected value. To establish who authorized that value, consumers need authenticated release metadata. Sigstore supports signing and verifying arbitrary files against an expected certificate identity and identity provider. npm provenance links a package to information about its build and source. SLSA's verification guidance describes checking attestations against expectations for the artifact, such as an established relationship between a package and its repository. [Sigstore verification documentation](https://docs.sigstore.dev/cosign/verifying/verify/), [npm provenance](https://docs.npmjs.com/generating-provenance-statements/), [SLSA artifact verification](https://slsa.dev/spec/v1.2/verifying-artifacts).

A marketplace could bind a skill package to a publisher identity, accepted signing authority, source repository and release artifact. Its installer would verify that relationship locally or rely on an authenticated policy verdict from a trusted verifier. An otherwise valid signature from an unrelated publisher would fail the policy. Transfer of ownership or a change in build identity would need separate consideration.

Provenance can authenticate a deliberately malicious release by its actual author. A valid signature supports attribution and integrity. Assessing the contents remains a distinct decision.

## 4. Review before activation

A proposed skill ingestion pipeline would fetch packages as data into a location inaccessible to the active agent's skill discovery mechanism. It would inspect safely extracted archive contents for instructions, scripts, embedded executable assets, external references and dependency declarations. Review should include the behavior requested by natural-language instructions as well as the behavior implemented by code.

An automated scanner can provide findings and reduce review cost. The incident demonstrates the limits of relying on a badge alone. JFrog documented examples where the directory's scanners missed malicious samples and entries remained listed despite a malicious assessment. [JFrog investigation](https://research.jfrog.com/post/leaderboardcoup-skills-sh-campaign-windows-infostealer/).

A review record should identify the exact digest examined, the scanner versions or reviewer, the decision and permitted capabilities. More expensive analysis can be reserved for packages with executable files, external dependencies or requests involving sensitive resources. A document-only skill still needs analysis of its intent because the agent already has executable tools.

Changes to user-visible descriptions also deserve review. Those descriptions participate in skill selection, where a deceptive description could prompt discovery of an otherwise unauthorized package. Marketplace rankings can aid discovery after identity and eligibility checks. Unusual popularity patterns and new publisher accounts are signals for investigation, while established provenance and review records provide evidence for activation decisions.

## 5. Constrain the execution authority

Runtime permission checking provides a separate defense if a reviewed package is compromised or a reviewer misses dangerous behavior. Current Codex documentation describes operating-system-enforced filesystem and network restrictions combined with approval policies. Claude Code documents tool permissions and shell-command sandboxing, including the limits of the Bash sandbox as a boundary against hostile instructions. Both illustrate the distinction between authorizing a tool call and controlling the resources accessible to a process. [Codex agent approvals and security](https://learn.chatgpt.com/docs/agent-approvals-security), [Claude Code permissions](https://code.claude.com/docs/en/permissions), [Claude Code Bash sandboxing](https://code.claude.com/docs/en/sandboxing).

A skill's own capability declaration is input to a trusted policy decision. The effective grant should be the intersection of the user or organization's policy, the current task's authorization, and the reviewed release's capabilities. For example, a document-conversion skill might need access to supplied documents, an output directory and a local converter. The same task ordinarily needs neither unrestricted network access nor access to credentials stored elsewhere on the machine.

The host must enforce this grant across tool calls, spawned processes and delegated agent actions. A process-level boundary should constrain readable data and outbound destinations. External service credentials can be provided through narrowly scoped broker operations rather than inherited from the host. Administrative permissions must remain outside the reach of the documents being interpreted.

In mixed-skill workflows a model may combine instructions from several packages and lose reliable attribution for a particular action. Where fine-grained origin tracking is unavailable, a task-level policy with isolated workers for higher-risk capabilities provides an enforceable boundary. The runtime can record which releases were loaded and which permissions were exercised. A skill's markdown should never acquire the ability to expand those permissions by requesting an escalation on its own behalf.

## 6. Updates, withdrawal and offline installations

Pinning creates stability across invocations, while security response requires a way to withdraw trust from an installed digest.

The Update Framework (TUF) offers a model for authenticating software update metadata. Its specification defines separate signing roles, versioned and expiring metadata, target hashes, delegated authority, and protections intended to detect stale or inconsistent updates. Those properties are valuable when a marketplace has multiple mirrors or relies on publisher-managed distribution. [TUF specification](https://theupdateframework.github.io/specification/latest/).

A proposed skill distribution policy can combine immutable releases with authenticated, versioned revocation decisions. A marketplace withdrawal would identify the affected publisher, release or digest, the effective time, reason and any replacement. The installer and runtime would check this policy independently of the package's presence in search results. Removing a listing alone leaves installed copies and existing sessions untouched.

An agent with a cached package needs a defined policy for unavailable revocation information. A short validity window limits the interval in which a disconnected client continues trusting its last policy. Teams that need long offline operation can preauthorize a narrow set of pinned packages with limited capabilities and explicit expiry. A revocation should prevent new activations, invalidate the affected policy grant and, where appropriate, stop in-flight operations that depend on the package. Recovery may also involve identifying affected machines and rotating credentials exposed during execution.

An update retains the skill's package identity but changes its release identity. Review and approval can be reused for an identical verified artifact. A change in contents or requested capabilities should trigger proportionate reevaluation before activation. Keeping an inventory of installed and activated digests makes both updates and incident response more precise.

## 7. A worked lifecycle

Consider a hypothetical skill that prepares a PDF summary. A developer finds an attractive result in a public directory. The directory supplies its publisher identifier, repository, release digest and evidence of provenance. The installer fetches the archive into quarantine and validates the expected publisher, revision and digest against organizational policy.

A reviewer examines the instructions and local helper, confirms that its declared capabilities cover its legitimate behavior, and authorizes that particular release for read access to selected documents and write access to an output directory. Runtime isolation applies that grant to the converter and any subprocess it starts. Since the documents can be processed locally, the task receives no network grant.

A week later the publisher adds an online rendering service. The new release receives a different digest and requests an additional capability. The existing approval cannot authorize the additional data transfer by itself. The reviewer can decide whether to accept the updated behavior and destination based on the task's data sensitivity.

If the original release is subsequently flagged as malicious, a policy withdrawal causes the runtime to deny subsequent activation even when the package is still available locally. An activation history identifies which users and jobs could have been exposed. Previously generated outputs can be assessed independently of the current installation state.

This is a design example using established supply-chain and execution controls. It assumes trustworthy release metadata, policy enforcement, and an inventory that records the releases actually used. Those mechanisms would need to be implemented and tested by each marketplace and runtime.

## 8. Operational measures

A marketplace or application developer can validate the proposed controls with a small set of acceptance scenarios.

- A similarly named package from a different publisher fails canonical identity verification.
- An archive containing altered files fails verification against an approved digest.
- A legitimately signed release containing a harmful instruction is rejected by the review process or confined by the runtime's permissions.
- A previously approved release that requests a new network destination requires another capability decision.
- A withdrawn release stops activating from the local cache after the runtime receives the authenticated withdrawal.
- Expired policy metadata is handled according to the declared offline policy, including detection of older metadata presented by a stale mirror.

Teams can track the share of active releases with verified provenance, the proportion of reviewed releases with reproducible identities, and the time between revocation and effective enforcement. These measures describe the health of the distribution and authorization system. Popularity counts and scanner verdicts can continue to help users discover and evaluate packages, while artifact identity and enforceable permissions govern execution.

## Sources

- JFrog Security Research, December 21, 2026. [LeaderboardCoup research report](https://research.jfrog.com/post/leaderboardcoup-skills-sh-campaign-windows-infostealer/).
- The Next Web, December 21, 2026. [Contemporaneous coverage of the skills.sh campaign](https://thenextweb.com/news/fake-ai-agent-skills-skills-sh-jfrog-windows-infostealer).
- Agent Skills. [Format specification](https://agentskills.io/specification).
- GitHub. [Secure use reference for Actions](https://docs.github.com/en/actions/reference/security/secure-use).
- npm. [Lockfile documentation](https://docs.npmjs.com/cli/v11/configuring-npm/package-lock-json/) and [provenance documentation](https://docs.npmjs.com/generating-provenance-statements/).
- Sigstore. [Signature verification](https://docs.sigstore.dev/cosign/verifying/verify/).
- SLSA v1.2. [Artifact verification](https://slsa.dev/spec/v1.2/verifying-artifacts).
- OpenAI. [Agent approvals and security](https://learn.chatgpt.com/docs/agent-approvals-security).
- Anthropic. [Permissions](https://code.claude.com/docs/en/permissions) and [Bash sandboxing](https://code.claude.com/docs/en/sandboxing).
- The Update Framework. [Specification 1.0.37](https://theupdateframework.github.io/specification/latest/).
