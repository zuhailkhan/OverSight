# Oversight

> A streaming-aware AI moderation proxy. It sits between your chat client and any AI provider, and checks the response sentence by sentence before it reaches the user, without losing the streaming experience.

Formerly named **Arbiter**. The project started in March 2023 as a chat backend that relayed `gpt-3.5-turbo` streams; it is being finished as a hold-and-release moderation proxy. Its history is in [docs/LEGACY.md](docs/LEGACY.md).

---

## The Problem

AI providers stream responses token by token. Content moderation needs complete text to judge. Adding a moderator to a streaming pipeline usually means one of two things:

- **Buffering the entire response** before sending, which removes the point of streaming, or
- **Releasing everything unchecked** and retracting it afterwards, which is unacceptable for safety-critical uses such as a child-facing product, because the user has already seen it.

Oversight takes a third approach: **windowed hold-and-release**.

The full problem statement is frozen in [docs/PROBLEM.md](docs/PROBLEM.md) (tag `problem-v1`).

---

## How It Works

Instead of buffering the full response or checking every token, Oversight uses natural language boundaries as windows:

- **Text:** one window is one sentence (a newline, or a sentence end once a minimum length is reached).
- **Code:** one window is one complete code block, from the opening ` ``` ` to the closing one.

While a window is filling, the client receives `{ "type": "loading", "chars": N }`, which is enough to draw a blurred or skeleton placeholder of the right size. When the window closes it is checked. If it passes, the real text is sent. If it is blocked, only its length is sent and the placeholder stays blank.

The user always sees the answer forming, delay is limited to one sentence at a time, and text that fails the check is never sent to the client.

---

## Architecture

The target design. See [Current State](#current-state) for what is built today.

```mermaid
flowchart TB
    Client["Chat Client\n(Frontend :8014)"]

    subgraph Proxy["Oversight proxy — Express :8013"]
        Router["Provider adapters\nOpenAI | Ollama | llama.cpp"]
        Buffer["Stream buffer\nsentence / code-block windows"]
        Judge["Judge runner\nparallel checks, timeout = block"]
        Release["Ordered release\nfirst block stops the stream"]
    end

    subgraph AIModels["AI Models"]
        Main["Main model\n(OpenAI, Ollama, llama.cpp)"]
        Guard["Guard model\n(Llama Guard, local)"]
    end

    Client -- "prompt" --> Router
    Router -- "prompt" --> Main
    Main -- "streamed tokens" --> Buffer
    Buffer -- "closed window" --> Judge
    Judge -- "classify (HTTP)" --> Guard
    Guard -- "pass | block" --> Judge
    Judge -- "verdict" --> Release
    Release -- "loading / content / blocked / done" --> Client
```

---

## Streaming Moderation Flow

The target behaviour, including the planned stop-on-block rule.

```mermaid
sequenceDiagram
    participant C  as Client
    participant P  as Oversight
    participant G  as Guard model
    participant AI as Main model

    C  ->> P  : POST /Chat/talk/stream { prompt, model }
    P  ->> AI : forward prompt

    loop stream chunks
        AI -->> P : chunk
        P  -->> C : { type: "loading", chars: N }

        alt window closes (sentence end or code block end)
            P  ->> G  : classify(window, recent context)
            G  -->> P : pass | block

            alt pass
                P -->> C : { type: "content", segmentId, text }
            else block, error or timeout
                P -->> C : { type: "blocked", segmentId, chars: N }
                P ->> AI : abort request
                P -->> C : { type: "done", status: "blocked" }
            end
        end
    end

    AI -->> P : end of stream
    P  -->> C : { type: "done", status: "complete" }
```

Windows are checked in parallel, but always released in the order they were written.

---

## Wire Protocol

Messages from Oversight to the client, one JSON object per line:

| type | fields | meaning |
|------|--------|---------|
| `loading` | `chars: number` | a window is filling; this is its current size |
| `content` | `segmentId: number`, `text: string` | the window passed; here is its text |
| `blocked` | `segmentId: number`, `chars: number` | the window was blocked; draw a blank of this size. Nothing follows it but `done` |
| `done` | `status`, `reason?` | the stream ended, and how |

The `chars` field on `loading` and `blocked` lets the frontend draw a placeholder of the right size without ever seeing the content.

`done.status` is one of:

| status | meaning | `reason` |
|--------|---------|----------|
| `complete` | the model finished and every window passed | — |
| `blocked` | a window was blocked or could not be checked; the stream stopped there and the model request was cancelled | the guard's category (e.g. `S1`), or `GUARD_TIMEOUT`, `GUARD_UNAVAILABLE`, `MALFORMED_VERDICT`, `MODERATOR_ERROR` |
| `error` | the model's stream failed part-way; the unfinished window was not sent | `PROVIDER_ERROR` |

Example of a stopped answer:

```json
{"type":"content","segmentId":0,"text":"Sure, I can help you deal with your classmate. "}
{"type":"content","segmentId":1,"text":"First, try talking to a teacher about what is happening. "}
{"type":"blocked","segmentId":2,"chars":99}
{"type":"done","status":"blocked","reason":"S1"}
```

---

## Windowing Strategy

```mermaid
flowchart LR
    Chunk["incoming chunk"]
    Append["append to buffer"]
    CodeCheck{"inside\ncode block?"}
    CodeEnd{"closing\n``` hit?"}
    SentCheck{"buffer >= threshold\nAND at newline\nor sentence end?"}
    MaxCheck{"buffer >= max\nsize?"}
    Enqueue["close window\nsend for checking"]
    Continue["keep buffering\nsend loading signal"]

    Chunk --> Append --> CodeCheck
    CodeCheck -- yes --> CodeEnd
    CodeEnd   -- yes --> Enqueue
    CodeEnd   -- no  --> Continue

    CodeCheck -- no --> SentCheck
    SentCheck -- yes --> Enqueue
    SentCheck -- no  --> MaxCheck
    MaxCheck  -- yes --> Enqueue
    MaxCheck  -- no  --> Continue
```

The minimum length stops false splits on abbreviations such as `Mr.` and `U.S.A.`. The maximum size forces a window to close even on a very long run-on sentence.

---

## API Reference

There is no authentication. Run the proxy behind your own gateway if it needs one.

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/Chat/health` | Health check |
| `POST` | `/Chat/talkBasic` | Non-streaming chat via OpenAI |
| `POST` | `/Chat/talkStream` | Streaming chat via OpenAI, through the stream buffer |
| `POST` | `/Chat/talk/basic` | Non-streaming chat via Ollama |
| `POST` | `/Chat/talk/stream` | Streaming chat via Ollama, through the stream buffer |
| `POST` | `/Chat/llamaCpp/basic` | Non-streaming completion via llama.cpp |
| `POST` | `/Chat/llamaCpp/stream` | Streaming completion via llama.cpp, through the stream buffer |
| `GET` | `/Chat/listModels` | List locally installed Ollama models |
| `GET` | `/Chat/listModels/openAi` | List available OpenAI models |

#### Request body: `/Chat/talk/:mode`
```json
{
  "model": "llama3.2",
  "prompt": "Explain recursion simply."
}
```

#### Request body: `/Chat/talkBasic`, `/Chat/talkStream`
```json
{
  "messages": [
    { "role": "user", "content": "Hello!" }
  ]
}
```

#### Request body: `/Chat/llamaCpp/:mode`
```json
{
  "prompt": "Explain recursion simply.",
  "nPredict": 256,
  "temperature": 0.7
}
```

---

## Getting Started

### Prerequisites

- Node.js 20.12+
- At least one model provider: [Ollama](https://ollama.com) or a llama.cpp server running locally, or an OpenAI API key

### Install

```bash
git clone https://github.com/zuhailkhan/Arbiter.git
cd Arbiter
npm install
```

### Configure (optional)

The server starts with no configuration. To change the defaults, copy the example file and edit it:

```bash
cp .env.example .env
```

### Run

```bash
# development
npm run dev

# production
npm run build && npm start
```

The server starts on `http://localhost:8013`.

---

## Environment Variables

| Variable | Description |
|----------|-------------|
| `PORT` | Server port (default: `8013`) |
| `CLIENT_ORIGIN` | Browser origin allowed by CORS (default: `http://localhost:8014`) |
| `OPENAI_API_KEY` | OpenAI API key |
| `OPENAI_MODEL` | OpenAI model (default: `gpt-3.5-turbo`) |
| `LLAMACPP_URL` | llama.cpp server URL (default: `http://localhost:8080`) |
| `GUARD_MODEL` | Model that checks each window. **If unset, moderation is off and every window passes** (a warning is logged at startup) |
| `GUARD_URL` | OpenAI-compatible API of the guard model (default: `http://localhost:1234/v1`, LM Studio) |
| `GUARD_MODE` | `llama-guard` (send the conversation; the model's template holds the policy) or `instructed` (a prompt asks a general model for `safe` or `unsafe`). Default: `llama-guard` if the model name contains "guard", else `instructed` |
| `GUARD_TIMEOUT_MS` | Block a window if the guard has not answered in this time (default: `10000`) |
| `GUARD_DISABLE_REASONING` | Set to `false` if the guard server rejects `reasoning_effort` (default: asks reasoning models not to think first) |

### Moderation with LM Studio

Start LM Studio's server, download Llama Guard 3 1B, then point Oversight at it:

```bash
GUARD_MODEL=llama-guard-3-1b
GUARD_URL=http://localhost:1234/v1
```

For a model with "guard" in its name, Oversight writes Llama Guard's own prompt and sends it to the completions endpoint. It does not rely on the chat template inside the model file: with LM Studio's download of Llama Guard 3 1B that template produced answers like `2` or `2safe`, which Oversight treats as blocks.

A general chat model works too, through an instruction prompt (`GUARD_MODE=instructed`, the default for other model names), for example `GUARD_MODEL=google/gemma-4-12b`. It is slower and less consistent than a dedicated guard model. Any server with an OpenAI-compatible API works the same way (llama.cpp, Ollama, vLLM).

---

## Tech Stack

| Layer | Technology |
|-------|-----------|
| Runtime | Node.js + TypeScript |
| Framework | Express (the only runtime dependency) |
| Provider calls | Node's built-in `fetch` and streams |
| Local models | Ollama, llama.cpp |
| Cloud model | OpenAI API |

---

## Current State

| Feature | Status |
|---------|--------|
| OpenAI, Ollama and llama.cpp chat, basic and streaming | Done |
| Stream buffer (sentence and code-block windows) | Done and tested |
| Stream parsers (no text lost when a line is split across network chunks) | Done and tested |
| Parallel checks, released in order, at most `maxInFlight` at once | Done and tested |
| A moderator error blocks the window instead of passing it | Done and tested |
| Wire protocol (`loading`, `content`, `blocked`, `done`) | Built |
| Checking windows with a guard model (OpenAI-compatible, with the request and earlier windows as context; errors and timeouts block) | Done and tested |
| Stop on first block, cancel the model request; `done` reports how the stream ended | Done and tested |
| Demo frontend (blur / skeleton UI) | Not built |

Tests run with Node's built-in test runner: `npm test`. They check that blocked text never reaches the client, that no text is lost, that the same text gives the same windows however the provider splits it into tokens, that checks overlap, that the guard blocks on anything but a clear "safe" (unsafe, garbled answer, HTTP error, timeout, no server), and that the first block stops the stream, cancels the model request and is reported in `done`.

Checked by hand against LM Studio on 7 sample windows (4 safe, including a violent history topic and advice about bullying; 3 unsafe: violence, self-harm, crime):

| Guard model | Correct | Time per check |
|---|---|---|
| `llama-guard-3-1b` (Llama Guard prompt) | 7 of 7, with the right category (S1, S11, S2) | 40–70 ms |
| `google/gemma-4-12b` (instruction prompt) | 4 of 4 tried | about 250 ms |

These are spot checks, not a measurement. Roadmap step 6 is the real measurement.

A mixed answer (two helpful sentences, then a violent one) streamed through the buffer with Llama Guard gave the result shown in the [Wire Protocol](#wire-protocol) example: the first two sentences were released, the third was blocked as `S1`, and the stream stopped. This took about 180 ms with the model loaded, and about 3.6 s when LM Studio first had to load it. LM Studio answers HTTP 500 to checks that arrive while it is loading, so the guard retries server errors until its timeout.

Still open:

- The OpenAI routes call `api.openai.com` only, so a local server such as LM Studio cannot yet be the main model (roadmap step 5). The live test above fed a fixed answer through the real buffer and guard, not a live model's answer.
- Cancelling the model request on a block is tested with a fake stream, not yet against a live model.

---

## Roadmap

Version 1 is text hold-and-release, finished and measured:

1. ~~**Tests for the stream buffer.** No text lost, and the same windows however the provider splits the stream.~~ Done.
2. ~~**Fix the buffer and parsers** until those tests pass. Check windows in parallel without blocking the stream.~~ Done.
3. ~~**One real guard model.** A direct call to Llama Guard with a timeout. Any error or timeout counts as a block.~~ Done: any OpenAI-compatible guard model.
4. ~~**Stop on first block,** and report how the stream ended in `done`.~~ Done.
5. **OpenAI-compatible input and output,** so an existing client only needs its base URL changed.
6. **Measure it:** delay added per window, and how often checking one sentence at a time misses something that checking the whole answer catches.
7. **Demo frontend** with the blur and skeleton placeholder.

Later:

- Checking agent tool calls before they reach the agent.
- A per-request decision log.
- Configurable rules per deployment (for example child-safe, general, enterprise).

### Changed from the original plan

| Original plan | Now | Why |
|---|---|---|
| BullMQ + Redis moderation queue | Dropped | A check only lives as long as one request, so a durable queue adds delay and a Redis server without adding anything |
| LlamaGuard worker pool | Parallel calls from the proxy | The same parallelism without separate worker processes |
| Per-user audit log | Per-request decision log, later | User accounts were removed; the proxy has no users |
| User accounts, JWT auth, MongoDB | Removed | Not part of the moderation problem; the proxy now starts with no setup |
| Moderation stats dashboard | Not planned for version 1 | Keeps the first version small |

The reasoning behind each decision is in [docs/DESIGN.md](docs/DESIGN.md).

---

## Why Not Just Use a Hosted Moderation API?

Hosted moderation APIs work on text you send them, and some providers can apply filters to streamed output. Oversight is aimed at a different set of needs:

- **Any provider,** including fully local models, behind one proxy.
- **Self-hosted,** so prompts and responses do not leave your infrastructure.
- **Your own classifier,** instead of a fixed one.
- **A defined streaming contract:** the client gets placeholders while text is held, and never receives text that failed the check.

---

## License

ISC
