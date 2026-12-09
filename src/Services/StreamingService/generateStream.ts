async function generateStream(url: string, model: string, prompt: string) {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    },
    body: JSON.stringify({
      prompt,
      model,
      stream: true,
    }),
  });

  if (response.status !== 200) throw new Error(response.status.toString());
  if (!response.body) throw new Error("Response body does not exist");
  return getIterableStream(response.body);
}

export async function* getIterableStream(
  body: ReadableStream<Uint8Array>
): AsyncIterable<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();

  while (true) {
    const { value, done } = await reader.read();
    if (done) {
      break;
    }
    const decodedChunk = decoder.decode(value, { stream: true });
    yield decodedChunk;
  }
}

// Parses an Ollama NDJSON stream and yields plain text tokens.
// Each line: {"model":"...","response":"token","done":false}
// Lines are reassembled across network chunks by readLines, so a line that does
// not parse is a real error and is thrown, never skipped.
export async function* parseOllamaNDJSON(
  raw: AsyncIterable<string>
): AsyncGenerator<string> {
  for await (const line of readLines(raw)) {
    if (!line.trim()) continue;
    const data = JSON.parse(line);
    if (typeof data.response === 'string' && data.response.length > 0) yield data.response;
  }
}

// Parses a llama.cpp SSE stream and yields plain text tokens.
// Each event line: data: {"content":"token","stop":false}
export async function* parseLlamaCppSSE(
  raw: AsyncIterable<string>
): AsyncGenerator<string> {
  for await (const line of readLines(raw)) {
    if (!line.startsWith('data:')) continue;
    const data = JSON.parse(line.slice(5).trim());
    if (typeof data.content === 'string' && data.content.length > 0) yield data.content;
  }
}

// Splits a chunked text stream into complete lines. A line cut across two
// network chunks is held back until the rest of it arrives, so no line is lost.
export async function* readLines(
  raw: AsyncIterable<string>
): AsyncGenerator<string> {
  let carry = '';
  for await (const chunk of raw) {
    carry += chunk;
    const lines = carry.split('\n');
    carry = lines.pop() ?? '';
    for (const line of lines) yield line.replace(/\r$/, '');
  }
  if (carry) yield carry.replace(/\r$/, '');
}

// Parses an OpenAI chat-completions SSE stream and yields plain text tokens.
// Each event line: data: {"choices":[{"delta":{"content":"token"}}]}
// A finished stream always ends with: data: [DONE]. A stream that ends without
// it was cut off (for example the server unloaded the model), so it throws
// rather than passing off a partial answer as a complete one.
// If `meta` is given, the model's finish_reason (stop, length, ...) is recorded in it.
export async function* parseOpenAISSE(
  raw: AsyncIterable<string>,
  meta: { finishReason?: string } = {}
): AsyncGenerator<string> {
  for await (const line of readLines(raw)) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (payload === '[DONE]') return;
    const data = JSON.parse(payload);
    const choice = data.choices?.[0];
    if (typeof choice?.finish_reason === 'string') meta.finishReason = choice.finish_reason;
    const content = choice?.delta?.content;
    if (typeof content === 'string' && content.length > 0) yield content;
  }
  throw new Error('The model stream ended without [DONE]: the answer was cut off.');
}

// An AbortController for a model request that is cancelled when the client
// disconnects. Pass its signal to fetch, and its abort to StreamBuffer's onStop
// so a blocked answer also stops the model.
export function requestController(res: { on(event: "close", listener: () => void): unknown }): AbortController {
  const controller = new AbortController();
  res.on("close", () => controller.abort());
  return controller;
}

export default generateStream;