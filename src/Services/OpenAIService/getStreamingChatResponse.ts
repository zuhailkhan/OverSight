import { Response } from "express";
import { ChatMessage, defaultOpenAiModel, openAiHeaders, openAiUrl } from "./type";
import { getIterableStream, parseOpenAISSE } from "../StreamingService/generateStream";
import { StreamBuffer } from "../BufferService/StreamBuffer";
import { moderator } from "../ModerationQueue/moderator";

async function getStreamingChatResponse(
  res: Response,
  { messages, model }: { messages?: ChatMessage[]; model?: string }
): Promise<void> {
  const response = await fetch(openAiUrl, {
    method: "POST",
    headers: openAiHeaders(),
    body: JSON.stringify({
      messages,
      model: model ?? defaultOpenAiModel,
      stream: true,
    }),
  });

  if (!response.ok) throw new Error(`OpenAI returned ${response.status}`);
  if (!response.body) throw new Error("OpenAI response body is empty");

  const rawStream = getIterableStream(response.body);
  const tokenStream = parseOpenAISSE(rawStream);
  const lastUser = [...(messages ?? [])].reverse().find((m) => m.role === "user");
  const buffer = new StreamBuffer(res, moderator, { prompt: lastUser?.content });
  await buffer.process(tokenStream);
}

export default getStreamingChatResponse;
