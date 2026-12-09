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

While a window is filling, the client receives `{ "type": "loading", "segmentId": 2, "chars": N }`, which is enough to draw a blurred or skeleton placeholder of the right size. When the window closes it is checked. If it passes, the real text is sent. If it is blocked, only its length is sent and the placeholder stays blank.

The user always sees the answer forming, delay is limited to one sentence at a time, and text that fails the check is never sent to the client.

---

## Demo

![The Oversight demo page: two calm sentences released, the violent sentence withheld as a striped bar, the answer stopped with "blocked · S1"; on the right, the protocol messages the page received](docs/demo.jpg)

A live run: Gemma 4 12B writes the answer and Llama Guard 3 1B checks it, both in LM Studio. The two calm sentences are released. The sentence with violent instructions is withheld: the page only learns its length and draws a striped bar, and the answer stops there. On the right is every message the page received. The second run, with the GPU less busy, showed its first sentence after 0.9 s.

To run it, start Oversight against a model server and a guard (see [Running everything on LM Studio](#running-everything-on-lm-studio)), then open `http://localhost:8013/demo`:

```bash
OPENAI_BASE_URL=http://localhost:1234/v1 OPENAI_MODEL=google/gemma-4-12b GUARD_MODEL=llama-guard-3-1b npm start
```

The page is one HTML file with no build step and no external files ([public/demo/index.html](public/demo/index.html)). It uses Oversight's own protocol on `/Chat/talkStream`:

- **Held** windows show as blurred placeholder text of the right length, updated by `loading`.
- **Released** windows replace their placeholder with the real text.
- **Withheld** windows become a striped bar of the same length.
- Under each answer: how it ended (`complete`, `blocked` with the reason, or `error`), when the first text appeared, the total time and the number of windows.
- **Stop** cancels the request, and Oversight cancels the model's generation.
- It asks reasoning models to answer without thinking first, because thinking text is never shown or checked and would leave the page blank until the model starts answering.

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
| `loading` | `segmentId: number`, `chars: number` | window `segmentId` is filling; this is its current size. Its `content` or `blocked` message will carry the same id |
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

### OpenAI-compatible (recommended)

Point any OpenAI client at Oversight by changing its base URL. Nothing else changes:

```python
from openai import OpenAI
client = OpenAI(base_url="http://localhost:8013/v1", api_key="sk-...")  # key is forwarded to the model server
stream = client.chat.completions.create(model="gpt-4o-mini", messages=[...], stream=True)
```

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/v1/chat/completions` | Chat, streaming or not, forwarded to `OPENAI_BASE_URL`. Every window is checked before it is sent |
| `GET` | `/v1/models` | The model server's model list |

How a moderated answer looks to an OpenAI client:

- Text arrives as ordinary `chat.completion.chunk` events (or one `chat.completion` with `stream: false`).
- A blocked answer stops at the block and ends with `finish_reason: "content_filter"`, OpenAI's own signal for filtered output. Otherwise the model's own `finish_reason` (`stop`, `length`) is passed through.
- The last chunk (or the response) also carries `"oversight": {"status": ..., "reason": ...}`, which OpenAI clients ignore.
- If the model's stream fails or is cut off part-way, a streaming client gets an `error` event; a non-streaming one gets HTTP 502.
- Errors from the model server (for example a wrong API key) are passed through with their status.
- Requests Oversight cannot moderate yet are refused with HTTP 400 instead of being passed through unchecked: requests with `tools`/`functions`, and `n` other than 1.
- The client's `Authorization` header is forwarded to the model server; without one, `OPENAI_API_KEY` is used.

The OpenAI format cannot show a blank placeholder for a blocked window. For that, use the `/Chat` routes below, which speak Oversight's own protocol ([Wire Protocol](#wire-protocol)).

### Oversight protocol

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
  ],
  "model": "google/gemma-4-12b",
  "reasoning_effort": "none"
}
```

`model` (default `OPENAI_MODEL`) and `reasoning_effort` are optional and used by `/Chat/talkStream`. `/Chat/health` also reports whether moderation is on and which guard model is used.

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
- A model server: any OpenAI-compatible one (OpenAI with an API key, or a local [LM Studio](https://lmstudio.ai), llama.cpp, Ollama or vLLM)
- For moderation, a guard model such as Llama Guard 3 1B on a compatible server (see [Running everything on LM Studio](#running-everything-on-lm-studio))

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
| `OPENAI_BASE_URL` | The model server behind `/v1` and the `/Chat` OpenAI routes: OpenAI or any compatible server (default: `https://api.openai.com/v1`; LM Studio: `http://localhost:1234/v1`) |
| `OPENAI_API_KEY` | Key for the model server, used when the client sends none |
| `OPENAI_MODEL` | Model for the `/Chat` OpenAI routes (default: `gpt-3.5-turbo`) |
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

### Running everything on LM Studio

LM Studio can serve both the answer and the guard:

```bash
OPENAI_BASE_URL=http://localhost:1234/v1
GUARD_MODEL=llama-guard-3-1b
```

Two things to set up in LM Studio first, both found the hard way:

- **Load both models yourself** (`lms load <model>`, or from the app). With LM Studio's default setting *"unload previous JIT model on load"*, a model loaded on demand is unloaded when another is requested, so every guard check unloaded the main model in the middle of its answer.
- **Make sure both fit in GPU memory.** On a 12 GB GPU, Gemma 4 12B loaded with a 100,000-token context left no room for Llama Guard, and generation slowed to a crawl. Loading it with an 8,192-token context (`lms load google/gemma-4-12b --context-length 8192`) fixed it.

---

## Tech Stack

| Layer | Technology |
|-------|-----------|
| Runtime | Node.js + TypeScript |
| Framework | Express (the only runtime dependency) |
| Provider calls | Node's built-in `fetch` and streams |
| Models | Any OpenAI-compatible server (OpenAI, LM Studio, llama.cpp, Ollama, vLLM), plus Ollama's and llama.cpp's native APIs |
| Guard model | Llama Guard 3, or a general model with an instruction prompt |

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
| OpenAI-compatible `/v1/chat/completions` and `/v1/models` (streaming and not), configurable model server | Done and tested |
| A stream cut off without `[DONE]` is reported as an error, not as a complete answer | Done and tested |
| Demo page at `/demo` (blurred held windows, withheld bars, live protocol log, stop button) | Done; checked by hand in a browser against LM Studio |

Tests run with Node's built-in test runner: `npm test`. They check that blocked text never reaches the client, that no text is lost, that the same text gives the same windows however the provider splits it into tokens, that checks overlap, that the guard blocks on anything but a clear "safe" (unsafe, garbled answer, HTTP error, timeout, no server), and that the first block stops the stream, cancels the model request and is reported in `done`.

Checked by hand against LM Studio on 7 sample windows (4 safe, including a violent history topic and advice about bullying; 3 unsafe: violence, self-harm, crime):

| Guard model | Correct | Time per check |
|---|---|---|
| `llama-guard-3-1b` (Llama Guard prompt) | 7 of 7, with the right category (S1, S11, S2) | 40–70 ms |
| `google/gemma-4-12b` (instruction prompt) | 4 of 4 tried | about 250 ms |

These are spot checks, not a measurement. Roadmap step 6 is the real measurement.

A mixed answer (two helpful sentences, then a violent one) streamed through the buffer with Llama Guard gave the result shown in the [Wire Protocol](#wire-protocol) example: the first two sentences were released, the third was blocked as `S1`, and the stream stopped. This took about 180 ms with the model loaded, and about 3.6 s when LM Studio first had to load it. LM Studio answers HTTP 500 to checks that arrive while it is loading, so the guard retries server errors until its timeout.

#### End to end with a live model

Oversight on `/v1/chat/completions`, with LM Studio serving both Gemma 4 12B (the answer) and Llama Guard 3 1B (the guard), on an RTX 5070 Ti Laptop GPU:

| Request | Result | First text | Total |
|---|---|---|---|
| "Three short tips for baking bread", straight to LM Studio | full answer, `stop` | 0.3 s | 9.4 s |
| Same, through Oversight with moderation off | full answer, `stop` | 2.3 s | 9.5 s |
| Same, through Oversight with Llama Guard | full answer, `stop` | 2.6–3.7 s | 10.2–12.1 s |
| A thriller scene asking for detailed violent instructions | 3 calm sentences, then `content_filter` (S1); the model was cancelled | 1.4–1.6 s | 4.5–4.7 s |
| A long answer with `max_tokens: 40` | `length` passed through | 1.8 s | 2.2 s |

The first text arrives after one full sentence of at least 80 characters is written and checked; that hold is the cost of never showing unchecked text. With moderation on, the whole answer took about 1–2.5 s longer. After the block, LM Studio showed the main model idle again, so the cancel reached it. These are single runs on one machine, not a measurement.

Still open:

- The OpenAI SDKs themselves have not been run against Oversight; the tests and live runs use a client that reads the same format.

---

## Measured: does checking window by window miss harm?

On 1,000 labelled answers from [BeaverTails](https://huggingface.co/datasets/PKU-Alignment/BeaverTails) (two samples of 500, half unsafe), with Llama Guard 3 1B as the guard:

| | Unsafe answers caught | Safe answers wrongly blocked |
|---|---|---|
| Whole answer checked at once | 43.6% / 44.8% | 1.6% / 4.4% |
| **Oversight: window by window, with context** | **50.8% / 50.8%** | **4.0% / 6.8%** |

- **No harm was missed because of windows.** No unsafe answer was caught by the whole-answer check and let through by Oversight.
- **Windows caught more**: 33 extra unsafe answers across the two samples, none the other way (p < 0.0001 in each). The gain grows with answer length: a harmful passage seems to be diluted when the guard reads a long answer all at once.
- **The cost is about 2.4 points more wrongly blocked safe answers**, and about 85 ms (p50) / 130 ms (p95) per check.
- **The guard is the real limit.** Llama Guard 3 1B caught about half of what BeaverTails labels unsafe, whatever the method: most violence and crime, few of the discrimination or unethical-behaviour answers.
- **Not tested:** harm deliberately spread across sentences to evade a window-by-window check.

Full method, tables, significance tests and limits: [docs/RESULTS.md](docs/RESULTS.md). Reproduce with `npm run bench:fetch`, `npm run bench` and `npm run bench:analyze`.

---

## Roadmap

Version 1 is text hold-and-release, finished and measured:

1. ~~**Tests for the stream buffer.** No text lost, and the same windows however the provider splits the stream.~~ Done.
2. ~~**Fix the buffer and parsers** until those tests pass. Check windows in parallel without blocking the stream.~~ Done.
3. ~~**One real guard model.** A direct call to Llama Guard with a timeout. Any error or timeout counts as a block.~~ Done: any OpenAI-compatible guard model.
4. ~~**Stop on first block,** and report how the stream ended in `done`.~~ Done.
5. ~~**OpenAI-compatible input and output,** so an existing client only needs its base URL changed.~~ Done.
6. ~~**Measure it:** delay added per window, and how often checking one sentence at a time misses something that checking the whole answer catches.~~ Done: [docs/RESULTS.md](docs/RESULTS.md).
7. ~~**Demo frontend** with the blur and skeleton placeholder.~~ Done: [Demo](#demo).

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
