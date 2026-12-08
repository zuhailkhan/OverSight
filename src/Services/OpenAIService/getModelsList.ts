import { openAiHeaders, openAiModelsUrl } from './type';

async function getOpenAIModelsList() {
    const response = await fetch(openAiModelsUrl, { headers: openAiHeaders() });
    if (!response.ok) throw new Error(`OpenAI returned ${response.status}`);
    return response.json();
}

export default getOpenAIModelsList;
