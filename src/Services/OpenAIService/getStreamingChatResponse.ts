import { Response } from "express";
import { ChatMessage, defaultOpenAiModel, openAiHeaders, openAiUrl } from "./type";
import { getIterableStream, parseOpenAISSE, requestController } from "../StreamingService/generateStream";
import { StreamBuffer } from "../BufferService/StreamBuffer";
import { ndjsonSink } from "../BufferService/sinks";
import { moderator } from "../ModerationQueue/moderator";

async function getStreamingChatResponse(
  res: Response,
  { messages, model, reasoningEffort }: { messages?: ChatMessage[]; model?: string; reasoningEffort?: string }
): Promise<void> {
  const controller = requestController(res);

  const response = await fetch(openAiUrl, {
    method: "POST",
    headers: openAiHeaders(),
    body: JSON.stringify({
      messages,
      model: model ?? defaultOpenAiModel,
      stream: true,
      // Reasoning text is dropped (it is never checked), so a model that thinks
      // first shows nothing until it starts answering. Callers can ask it not to.
      ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
    }),
    signal: controller.signal,
  });

  if (!response.ok) throw new Error(`OpenAI returned ${response.status}`);
  if (!response.body) throw new Error("OpenAI response body is empty");

  const rawStream = getIterableStream(response.body);
  const tokenStream = parseOpenAISSE(rawStream);
  const lastUser = [...(messages ?? [])].reverse().find((m) => m.role === "user");
  const buffer = new StreamBuffer(ndjsonSink(res), moderator, { prompt: lastUser?.content, onStop: () => controller.abort() });
  await buffer.process(tokenStream);
}

export default getStreamingChatResponse;
