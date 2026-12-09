import { Response } from 'express';
import { llamaCppCompletionUrl, LlamaCppRequestConfig } from './type';
import { getIterableStream, parseLlamaCppSSE, requestController } from '../StreamingService/generateStream';
import { StreamBuffer } from '../BufferService/StreamBuffer';
import { ndjsonSink } from '../BufferService/sinks';
import { moderator } from '../ModerationQueue/moderator';

async function getStreamingChatResponseFromLlamaCpp(
    config: LlamaCppRequestConfig,
    res: Response
): Promise<void> {
    const controller = requestController(res);

    const response = await fetch(llamaCppCompletionUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            prompt: config.prompt,
            stream: true,
            n_predict: config.nPredict ?? 512,
            temperature: config.temperature ?? 0.7,
        }),
        signal: controller.signal,
    });

    if (!response.ok) throw new Error(`llama.cpp returned ${response.status}`);
    if (!response.body) throw new Error('llama.cpp response body is empty');

    const rawStream = getIterableStream(response.body);
    const tokenStream = parseLlamaCppSSE(rawStream);
    const buffer = new StreamBuffer(ndjsonSink(res), moderator, { prompt: config.prompt, onStop: () => controller.abort() });
    await buffer.process(tokenStream);
}

export default getStreamingChatResponseFromLlamaCpp;
