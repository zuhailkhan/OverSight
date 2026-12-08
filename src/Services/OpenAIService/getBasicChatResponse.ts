import { ChatMessage, defaultOpenAiModel, openAiHeaders, openAiUrl } from "./type";

async function getBasicChatResponse(messages: ChatMessage[], model?: string) {
  const response = await fetch(openAiUrl, {
    method: "POST",
    headers: openAiHeaders(),
    body: JSON.stringify({ model: model ?? defaultOpenAiModel, messages }),
  });

  if (!response.ok) throw new Error(`OpenAI returned ${response.status}`);
  return response.json();
}

export default getBasicChatResponse;
