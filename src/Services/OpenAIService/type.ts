// Any OpenAI-compatible server: OpenAI itself, or a local one such as LM Studio
// (http://localhost:1234/v1), llama.cpp, Ollama or vLLM.
export const openAiBaseUrl = (process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(/\/+$/, "");
export const openAiUrl = `${openAiBaseUrl}/chat/completions`;
export const openAiModelsUrl = `${openAiBaseUrl}/models`;

// Older default kept from the original code; set OPENAI_MODEL to choose another.
export const defaultOpenAiModel = process.env.OPENAI_MODEL ?? "gpt-3.5-turbo";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export function openAiHeaders(): Record<string, string> {
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${process.env.OPENAI_API_KEY ?? ""}`,
  };
}
