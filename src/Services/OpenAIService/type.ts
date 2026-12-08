export const openAiUrl = "https://api.openai.com/v1/chat/completions";
export const openAiModelsUrl = "https://api.openai.com/v1/models";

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
