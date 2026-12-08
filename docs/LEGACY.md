# Legacy Arbiter: History, Current State, and Why We Are Diverging

Written: 2026-11-07, against commit `e6d9089` (last pre-revival commit).
Naming note: the revived project is named **Oversight**. This document uses "Arbiter", the name the legacy code and README used, when describing that code.
This is a record of what exists. It is descriptive and may be corrected if found wrong.
The governing document for the revival is `docs/PROBLEM.md` (tag `problem-v1`).

> **Update 2026-12-09.** The decision to diverge was reversed (`docs/DESIGN.md`, D9). The project continues on this TypeScript codebase. Section 4 below records the earlier reasoning and is kept for history. The defect list in section 3 is now the work list.

## 1. History

| Date | Commit | What happened |
|------|--------|---------------|
| 2023-03-03 | `2e62dae` | Basic Express + TypeScript backend. Package name `imgbackend`, described as a backend for an arbitrary frontend project |
| 2023-03-12/13 | `9ef9cd2`, `9542e61` | JWT auth (register, login, logout) with MongoDB |
| 2023-03-15 | `9b15657` | ChatGPT completions handler (`gpt-3.5-turbo` era, `openai@3` SDK) |
| 2023-03-17 | `21275c8` | OpenAI chat streaming: a hand-rolled SSE relay (`EventSource`) between the client and OpenAI; model listing |
| 2024-07-20 | `e87d544`, PR #1 | Ollama integration (local models); async-iterable stream wrapper |
| 2025-04-10 | `8daac65`, `7622800` | Unmerged branches `monorepo-migration` and `nest-server-init`: file moves and Nx setup only, no behaviour change |
| 2026-05-04 | `70e4f1a`, `e6d9089` | README with the moderation-proxy vision; auth fixes; llama.cpp integration; `StreamBuffer` and moderation queue interface added |

The project began in the first weeks after the ChatGPT API became available, as a chat backend with a server in the middle of the model's stream. Until May 2026 that server only relays: each chunk is written to the client as it arrives. The first code that holds text and releases it on a verdict (`StreamBuffer`) is in the 2026-05-04 commit, along with the README that describes the moderation idea. Git records what was committed, not what was intended, so it cannot show whether hold-and-release was the goal earlier.

## 2. Original idea (from the README)

A streaming-aware moderation proxy between a chat client and any AI provider:
- accumulate model output into windows (one sentence for text, one fenced block for code);
- while a window accumulates, send the client `{type:"loading", chars}`;
- classify each closed window with a guard model (LlamaGuard), via a BullMQ + Redis worker pool;
- send `content` if it passes, or `blocked` (char count only) if not;
- end with `done`.

## 3. Current state (as of `e6d9089`)

**Stack:** Node.js, Express 4, TypeScript 4.9, MongoDB via Mongoose 7, `openai@3`, JWT in httpOnly cookies. Port 8013. No tests.

**What works**
- User register, login, refresh, verify, logout.
- Basic and streaming chat via OpenAI, Ollama, and llama.cpp.
- Model listing for OpenAI and Ollama.
- `StreamBuffer`: windowing logic, code-fence tracking, min/max size flush, wire-protocol messages (`loading`, `content`, `blocked`, `done`) written as newline-delimited JSON.
- `IModerationQueue` interface, with one implementation.

**Wiring of moderation**
- The Ollama and llama.cpp streaming paths run through `StreamBuffer`.
- The OpenAI streaming path (`/Chat/talkStream`) does **not**. It bypasses the buffer and moderation entirely.
- The only queue implementation, `InMemoryQueue`, returns `pass` for every segment. So no moderation actually occurs on any path.

**Not built**
- Any real classifier, BullMQ/Redis, worker pool, input (prompt) moderation, tool-call handling, audit log, configurable policy, tests, or frontend.

**Known defects**
1. Stream parsers (`parseOllamaNDJSON`, `parseLlamaCppSSE`) split each network chunk on newlines and drop any JSON line cut across two chunks. Text is silently lost, which is unacceptable for a layer whose purpose is to see all output.
2. Code-fence detection counts ` ``` ` inside single tokens. A fence split across tokens is missed.
3. The sentence-boundary regex requires the next sentence's capital letter to have arrived, so that letter lands in the previous segment. It misses boundaries followed by lowercase, quotes, or digits.
4. `StreamBuffer.process` awaits each moderation verdict inside the token loop, so the stream is not read while a classifier runs.
5. Its `finally` block sends `done` and ends the response even after an error, so the client cannot tell a failed stream from a complete one.
6. The README describes SSE; the code writes NDJSON.
7. The authenticator accepts a valid refresh token as authentication but does not issue a new access token in that path.
8. After streaming starts, the controllers' `res.status(500).json(error)` throws (headers already sent) and may expose error internals.
9. Repo hygiene: `dist/` is committed, both `bun.lockb` and `package-lock.json` exist, and the README's status table is out of date.

## 4. Why we are diverging

Measured against the requirements in `docs/PROBLEM.md`:

| Req | Legacy state | Gap |
|-----|--------------|-----|
| R1 Rejected content never released or executed | No classifier; all segments pass; OpenAI path unmoderated | Not met |
| R2 Per-unit bounded latency | Windowing exists, but verdicts block the token loop, so latency stacks | Partly met |
| R3 Text and actions under one mechanism | Text only; no concept of tool calls | Not met |
| R4 Any provider | Three hand-written provider integrations, each with its own parsing | Partly met; not a clean adapter model |
| R5 Deployer-supplied policy | None | Not met |
| R6 Fail closed and signal | Errors still end with `done`; no fail-closed behavior | Not met |
| R7 Auditable decisions | None | Not met |

Reasons for a different approach rather than finishing the roadmap:
1. **Scope.** The legacy design covers text only. The problem now includes agent actions, which require a different unit of decision (a tool call, not a sentence) and a different failure mode (it cannot be retracted).
2. **Foundation.** Auth, user storage, and chat endpoints are application concerns, not part of the problem. They make the proxy a chat backend instead of a policy layer, and the problem statement names replacing auth as out of scope.
3. **Correctness.** The defects above sit in the core path (parsing, windowing, error handling). Fixing them means rewriting those parts regardless.
4. **Infrastructure.** BullMQ + Redis was planned for a job that lives only as long as one HTTP stream. It adds latency and a dependency for no stated benefit.
5. **Age.** Much of the stack (`openai@3`, TS 4.9, Mongoose 7) predates current SDKs and APIs.

## 5. What is worth carrying forward

- The wire-protocol idea: `loading` / `content` / `blocked` / `done`, with placeholder size but no content for blocked segments.
- The windowing concept, as an idea to re-test against R2, not as code to keep.
- The `IModerationQueue` seam between buffering and judging.
- The adapter-per-provider layout, as a starting point for R4.

Everything else is to be treated as replaceable.
