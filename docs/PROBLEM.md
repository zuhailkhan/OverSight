# Problem Statement

Status: FROZEN once tagged `problem-v1`. This file is never edited after that.
To change the problem, add `docs/PROBLEM-v2.md` that states what it supersedes and why.

Date: 2026-11-07

## The problem

Applications built on language models need to control what the model does before the effects reach a user or a system. That control is hard to apply today for two reasons.

1. **Output arrives as a stream.** Moderation needs enough text to judge, but streaming exists so users don't wait for complete text. Developers currently pick one of two bad options. They buffer the whole response, which removes the benefit of streaming. Or they release text immediately and retract it afterward, which means harmful content has already been seen.

2. **Models now act, not just write.** Agents emit tool calls and structured output that execute side effects (sending messages, running commands, changing data). Text moderation does not cover these, and an action cannot be retracted the way displayed text can be hidden.

The two cases are the same problem: **a model produces a sequence, and a decision about each part of it must be made before that part takes effect, without making the whole sequence wait.** Today they are handled separately, if at all, and each provider offers its own incompatible, vendor-locked tooling.

## Who has this problem

Developers building products or agents on top of one or more models, including self-hosted ones, who need a safety or policy layer that:

- works across providers rather than inside one;
- can run on their own infrastructure when data can't leave it;
- lets them define their own policy instead of accepting a fixed classifier.

## What a solution must do (requirements, not design)

- R1. Nothing the policy rejects is ever released to the client or executed. Rejection is decided before release, never after.
- R2. The user still sees the response progress. Added latency is bounded per unit of output, not proportional to total response length.
- R3. The same policy mechanism covers text and agent actions.
- R4. It works with any model provider, including local models, without changes to the provider.
- R5. The policy (what counts as allowed) is supplied by the deployer and is swappable.
- R6. When the policy check fails or is unavailable, the default is to withhold, and the client is told explicitly. It is never silent.
- R7. Every decision can be recorded for later audit.

## Out of scope

- Training or improving the classifiers themselves.
- Judging whether model output is factually correct.
- Replacing application-level authentication or authorization.
- Defending against a compromised host or a malicious deployer.

## Known limits to be honest about

- Judging a small window of text loses context. A solution must say how much context it uses and what it cannot catch.
- No policy check is perfect. This problem statement concerns *where and when* decisions are enforced, not guaranteeing the decisions are right.

## How we will know the problem is solved

A developer can put the system in front of a model, define a policy, and demonstrate on a streaming conversation that (a) rejected text and rejected actions never reach the client or execute, (b) the response visibly progresses without waiting for completion, and (c) forcing the policy check to fail withholds output and signals the failure.
