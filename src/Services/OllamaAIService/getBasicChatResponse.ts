import { BasicChatRequestConfig, ollamaUrl } from './type';

async function getBasicChatResponseFromCustomModel(config: BasicChatRequestConfig) {
  const { model, prompt } = config;

  const response = await fetch(ollamaUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, prompt, stream: false }),
  });

  if (!response.ok) throw new Error(`Ollama returned ${response.status}`);
  return response.json();
}

export default getBasicChatResponseFromCustomModel;
