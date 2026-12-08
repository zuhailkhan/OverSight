import { ChatModel, ollamaBaseUrl } from "./type";

async function getChatModelsList(): Promise<ChatModel[]> {
  const response = await fetch(`${ollamaBaseUrl}api/tags`);
  if (!response.ok) throw new Error(`Ollama returned ${response.status}`);

  const data = (await response.json()) as { models?: ChatModel[] };
  return data.models ?? [];
}

export default getChatModelsList;
