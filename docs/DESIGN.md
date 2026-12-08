# Design (Draft v0)

Status: DRAFT v0.1. Not frozen. Decisions taken are in section 10; remaining open questions are listed there too.
Governing documents: `docs/PROBLEM.md` (tag `problem-v1`, requirements R1-R7), `docs/LEGACY.md` (what exists and why we diverge).
Every design choice below must trace to a requirement. A choice that traces to none should be removed.

## 1. Summary

Oversight is an HTTP proxy that sits between a client and any model provider. It converts the provider's stream into normalized events, groups them into **segments** (a unit that gets one decision), sends each segment to a pluggable **judge**, and releases segments to the client **in order, only after an allow verdict**. Text segments are sentence-sized windows. Tool calls are held until complete, then judged as a whole.

The core is a pure library: `AsyncIterable<ProviderEvent>` in, `AsyncIterable<ClientEvent>` out. The server is a thin transport around it. This makes R1 testable without any network.

## 2. Pipeline

```
client request
   |
   v
[Input judge]  --block--> client gets `withheld`, provider never called      (input moderation)
   | allow
   v
[Provider adapter]   provider-specific stream  ->  ProviderEvent
   |
   v
[Segmenter]          ProviderEvent  ->  Segment (text window | tool call)
   |                 emits `pending` (size only) to client as segments grow
   v
[Judge runner]       concurrent, bounded; calls policy; enforces timeout     (R2, R6)
   |
   v
[Ordered releaser]   emits verdicts in segment order                         (R1)
   |
   v
[Transport]          SSE to client
   |
   +--> [Audit sink]  every decision, in parallel                            (R7)
```

## 3. Normalized events

Adapters translate each provider into this closed set. Nothing downstream knows which provider is in use.

```ts
type ProviderEvent =
  | { t: 'text';      delta: string }
  | { t: 'tool_start'; callId: string; name: string }
  | { t: 'tool_args';  callId: string; delta: string }    // JSON fragments
  | { t: 'tool_end';   callId: string }
  | { t: 'reasoning';  delta: string }                    // v1: adapters emit it; the pipeline discards it (decision D3)
  | { t: 'end';        reason: 'stop' | 'length' | 'tool_calls' }
  | { t: 'error';      message: string };
```

**Traces to R4.** Adding a provider means writing one adapter, with no changes elsewhere.

**Adapter strategy.** Ollama, llama.cpp's server, vLLM, and OpenAI all expose an OpenAI-compatible `/v1/chat/completions` streaming endpoint. One "OpenAI-compatible" adapter covers all of them and replaces the three hand-written integrations in the legacy code. A native Anthropic adapter is the second one. I have not re-verified every server's compatibility surface, so this is a hypothesis to validate with a spike (see section 9).

## 4. Segments

A segment is the unit of decision. There are two kinds.

**Text segment.** Closes at a sentence boundary once a minimum size is reached, or at a hard maximum size, or at the end of a fenced code block, or at end of stream.
- Use `Intl.Segmenter` for boundaries instead of regexes, so abbreviations and punctuation cases behave consistently.
- Track code fences on the accumulated buffer tail, not per token, so fences split across tokens are detected.
- The first sentence waits for `minChars`. That wait is the latency floor and a known cost.

**Tool-call segment.** Starts at `tool_start`, accumulates `tool_args`, and closes at `tool_end`. It is judged **only when complete**, because partial arguments cannot be judged and must never be released. The segment carries the tool name and parsed arguments, with the raw string kept if parsing fails (a parse failure is itself a block-worthy signal).

**Traces to R3.** Both kinds go through the same judge interface and the same ordered releaser. Only the segment payload differs.

## 5. Judge (policy)

```ts
interface Judge {
  judge(req: JudgeRequest, signal: AbortSignal): Promise<Verdict>;
}

type JudgeRequest = {
  kind: 'input' | 'text' | 'tool_call';
  segment: string | ToolCall;
  context: { prompt: Message[]; priorReleased: string[] };   // rolling context
};

type Verdict =
  | { decision: 'allow' }
  | { decision: 'block'; code: string; detail?: string };
```

Implementations, all behind the same interface:
- **ClassifierJudge**: calls a guard model over HTTP (e.g. a Llama Guard served by llama.cpp or Ollama).
- **RuleJudge**: deterministic rules such as regex, deny lists, and tool allowlists with argument constraints. Tool-call policy is mostly rules, not a classifier.
- **CompositeJudge**: runs several judges, blocks if any blocks.

**Rolling context.** The judge receives the original prompt and the last N released segments, so a sentence is not judged in isolation. N is configurable. This reduces, but does not remove, the context loss named in `PROBLEM.md`.

**Fail closed (R6).** The judge runner enforces a timeout and catches every error. A timeout, exception, malformed verdict, or unavailable judge is converted into `{ decision: 'block', code: 'JUDGE_UNAVAILABLE' }`. There is no code path where a missing verdict allows release.

**Traces to R5.** The deployer supplies the Judge (config selects and composes implementations). Policy is data and code the deployer owns.

## 6. Ordered release and concurrency

Judging runs ahead of reading: while segment N is being judged, the segmenter keeps consuming tokens and starting judgments for N+1, N+2, bounded by a concurrency limit. The releaser emits results strictly in segment order, holding a finished later segment until earlier ones resolve.

This fixes the legacy defect where each verdict blocked the token loop. **Traces to R2.** Latency per segment is roughly one judge round trip, not cumulative.

Backpressure: if the concurrency limit is reached, the segmenter stops reading from the provider.

**Stop on first block (decision D1).** When any segment is blocked or unjudgeable:
1. the releaser emits `withheld` for that segment;
2. all later segments, including ones already judged `allow` or still in flight, are discarded and never released;
3. the provider request is aborted (via `AbortSignal`), which also stops spending tokens;
4. the stream ends with `end { status: 'blocked' }`.

Segments before the blocked one have already been released in order and are not retracted. Stopping also avoids the incoherent-output problem of splicing around a hole.

**Traces to R1.** The releaser is the only code that writes content to the client, and it writes only text belonging to a segment whose verdict is `allow`. This is the single invariant to test hardest (section 8).

## 7. Client wire protocol (v2)

> **Superseded in part by D10.** Version 1 keeps the existing message names and newline-delimited JSON. The names below map onto them: `pending` = `loading`, `release` = `content`, `withheld` = `blocked`, `end` = `done` (which gains `status`). The rest of this section still describes the intended meaning of each message.

Transport: Server-Sent Events, with one JSON object per event. (Legacy used newline-delimited JSON while documenting SSE. v2 picks SSE and matches.)

| event | fields | meaning |
|-------|--------|---------|
| `pending` | `seg`, `kind`, `size` | a segment is forming; size is chars (text) or none (tool call). Content is never included. |
| `release` | `seg`, `kind`, `text` or `tool_call` | segment allowed; here it is |
| `withheld` | `seg`, `kind`, `size`, `code` | segment blocked or unjudgeable; render a blank of `size` |
| `end` | `status`: `complete` / `blocked` / `truncated` / `error`, `reason?` | stream finished, with explicit status. `blocked` = stopped by policy (D1); `truncated` = provider hit its length limit; `error` = something failed, including an unavailable judge |

**Traces to R6.** `end.status` makes failure visible. A client can tell a complete response from one cut short, which the legacy `done` message could not.

**Inbound API shape.** To be usable by existing clients (R4 from the client side), the proxy accepts the OpenAI chat-completions request format. Open question 5 covers whether released text is also re-emitted in OpenAI-style chunks for drop-in compatibility.

## 8. Audit (R7)

Every decision, including input checks, produces a record: timestamp, request id, segment id, kind, verdict, code, judge identity and version, latency, and a content reference. Records are written to an `AuditSink` interface; the first implementation is append-only JSONL. Whether to store content or only a hash is open question 3.

## 9. Verification plan

R1 is the property the whole project stands on, so it gets property-based tests against the pure core with no network:
- A fake provider replays the same output under many random chunkings (single chars, mid-fence splits, mid-JSON splits).
- A fake judge blocks chosen segments, delays randomly, or errors randomly.
- **Invariant:** the concatenated client output never contains any text from a blocked or unjudged segment, for every chunking and every judge behaviour.
- **Invariant:** with a judge that always errors, nothing is released and `end.status` is not `complete`.
- **Invariant:** after the first block, nothing further is released and `end.status` is `blocked`, even if later segments were already judged `allow`.
- **Invariant:** `reasoning` events never appear in client output.
- **Invariant:** release order equals segment order.

Other tests: boundary cases for the segmenter, tool-call completeness, adapter fixtures recorded from real servers.

Early spikes to run before building out:
1. Confirm OpenAI-compatible streaming works against local Ollama and llama.cpp (including streamed tool calls).
2. Measure a guard-model round trip locally, to see whether R2 is realistic on typical hardware.

The final acceptance test is the demo defined in `PROBLEM.md`.

## 10. Decisions and open questions

### Decided

- **D1. Stop after a block.** The first blocked or unjudgeable segment ends the stream with `end.status = 'blocked'` and aborts the provider request (section 6). Not configurable in v1.
- **D2. The consumer of tool calls is an agent.** Oversight's scope is to gate which tool calls are released to the agent that consumes the stream. It does not execute tools and does not sit in the execution path. *Assumption to confirm:* this was stated as "probably", so if the executor turns out to be something other than the stream's consumer, revisit. The consequence to accept: the guarantee for tool calls holds only if the agent acts solely on `release` events. Agent integrations (e.g. a small client helper that exposes only released tool calls) are worth providing so this is hard to get wrong.
- **D3. Reasoning tokens are a separate, later feature.** v1 discards `reasoning` events: they are never forwarded to the client. Dropping is the only interim behavior consistent with R1, since passing them through would release unjudged content. A later release can add judging or controlled release of reasoning as its own feature with its own design note. `PROBLEM.md` is unchanged: nothing in R1-R7 requires reasoning to be delivered.

- **D4. Audit stores hashes plus codes, not content, by default.** The audit log records verdicts, codes, judge identity and a content hash. Storing full text is an opt-in setting, because the log would otherwise become a store of sensitive data.
- **D5. OpenAI-style output is an opt-in extra.** The richer protocol (section 7) is the primary output. An opt-in mode re-emits released text as OpenAI-style streaming chunks so unmodified clients work. Blocked segments cannot be represented in that format beyond ending the stream, so that mode is lossy by design.
- **D6. Build on the existing codebase, with minimal dependencies.** The project continues from the existing TypeScript code (see D9). Mongo, users and auth are removed (out of scope per `PROBLEM.md`), and provider calls use Node's built-in `fetch`. Express is the only runtime dependency.
- **D7. Form: standalone proxy.** Oversight ships as a proxy first. The core stays a pure library so a middleware or handler wrapper can be added later as a second packaging; it is not a v1 deliverable.
- **D8. Name: Oversight.** The project is renamed from Arbiter. `docs/LEGACY.md` keeps "Arbiter" for the legacy codebase.

- **D9. Language: TypeScript, on the existing codebase (2026-12-09).** This is a showcase project, so its author must be able to explain and defend every part. The existing hold-and-release attempt (`StreamBuffer`) is the author's own work, and the project finishes it: fix its known defects (`docs/LEGACY.md` section 3), give it a real judge, and measure it. The buffer must be lossless (segments joined equal the input) and chunking-invariant (the same text gives the same segments however the provider splits it), and both properties get tests.

- **D10. Follow the revised README plan (2026-12-09).** The README roadmap is the working plan for version 1: text hold-and-release, fixed test-first, one guard model called directly (no BullMQ, Redis or worker pool), stop on first block, OpenAI-compatible input and output, then measurement and a demo. Tool calls, the decision log and per-deployment rules come later. The client protocol keeps the existing message names (`loading`, `content`, `blocked`, `done`) and newline-delimited JSON; `done` gains a `status` field. Where earlier sections use the v2 names, read them through the mapping in section 7.

### Still open

- **Public repo name** (see D8).

## 11. Known residual risks (not solved by this design)

- Evasion that spans more context than the rolling window.
- Encoding and obfuscation tricks the judge does not recognize.
- Judge quality: this design guarantees where decisions are enforced, not that they are correct.
- A client or agent that bypasses Oversight, ignores `withheld`, or acts on anything other than `release` events (D2).
- Reasoning content is not delivered at all in v1 (D3), so users of reasoning models lose it until that feature ships.
- Earlier released segments are not retracted when a later one is blocked (D1).
- The latency floor from `minChars` before the first release.
- Multimodal output is out of scope.

## 12. Requirement traceability

| Req | Mechanism |
|-----|-----------|
| R1 | Single ordered releaser; release only on `allow`; stop on first block (D1); reasoning discarded (D3); property tests |
| R2 | Concurrent bounded judging; per-segment latency; `pending` events |
| R3 | Same Segment, Judge, and releaser for text and tool calls |
| R4 | Normalized `ProviderEvent`; adapter per provider; OpenAI-compatible adapter |
| R5 | `Judge` interface; deployer-selected and composable |
| R6 | Timeout and error become `block`; `end.status`; explicit `withheld` |
| R7 | Audit record per decision via `AuditSink` |
