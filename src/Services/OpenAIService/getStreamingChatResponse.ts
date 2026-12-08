import { Response } from "express";
import { ChatMessage, defaultOpenAiModel, openAiHeaders, openAiUrl } from "./type";
import { getIterableStream, parseOpenAISSE } from "../StreamingService/generateStream";
import { StreamBuffer } from "../BufferService/StreamBuffer";
import { defaultQueue } from "../ModerationQueue/InMemoryQueue";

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
  const buffer = new StreamBuffer(res, defaultQueue);
  await buffer.process(tokenStream);
}

export default getStreamingChatResponse;
