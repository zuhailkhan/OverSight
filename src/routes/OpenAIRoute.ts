import express, { Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { StreamBuffer } from '../Services/BufferService/StreamBuffer';
import { collectingSink, finishReason, openAIStreamSink } from '../Services/BufferService/sinks';
import { IModerationQueue } from '../Services/ModerationQueue/IQueue';
import { getIterableStream, parseOpenAISSE, requestController } from '../Services/StreamingService/generateStream';

export interface OpenAIRouteOptions {
    upstreamUrl: () => string;   // OpenAI-compatible API root of the model server, e.g. http://localhost:1234/v1
    apiKey?: string;             // used when the client sends no Authorization header
    moderator: IModerationQueue;
    bufferOptions?: ConstructorParameters<typeof StreamBuffer>[2];
}

type ContentPart = { type?: string; text?: string };
type ChatMessage = { role?: string; content?: string | ContentPart[] | null };

function errorBody(message: string, type: string) {
    return { error: { message, type } };
}

// The text of the last user message, which the guard reads as the request.
function lastUserText(messages: ChatMessage[]): string | undefined {
    const last = [...messages].reverse().find((m) => m.role === 'user');
    if (!last) return undefined;
    if (typeof last.content === 'string') return last.content;
    if (Array.isArray(last.content)) {
        return last.content.map((part) => (part.type === 'text' && part.text ? part.text : '')).join('');
    }
    return undefined;
}

/**
 * OpenAI-compatible endpoints. An unmodified OpenAI client sets its base URL to
 * Oversight's /v1 and gets moderated answers in OpenAI's format.
 *
 * POST /chat/completions forwards the request to the model server, always
 * streaming from it so every window can be checked as it arrives, and answers
 * the client in whichever form it asked for (`stream: true` or not). A blocked
 * answer ends with `finish_reason: "content_filter"`.
 *
 * Requests Oversight cannot moderate yet (tool calls, several choices) are
 * refused with 400 rather than passed through unchecked.
 */
export function createOpenAIRouter(options: OpenAIRouteOptions) {
    const router = express.Router();

    const authHeader = (req: Request): Record<string, string> => {
        const auth = req.headers.authorization ?? (options.apiKey ? `Bearer ${options.apiKey}` : undefined);
        return auth ? { Authorization: auth } : {};
    };

    router.get('/models', async (req: Request, res: Response) => {
        try {
            const upstream = await fetch(`${options.upstreamUrl()}/models`, { headers: authHeader(req) });
            res.status(upstream.status).type(upstream.headers.get('content-type') ?? 'application/json');
            res.send(await upstream.text());
        } catch {
            res.status(502).json(errorBody('Could not reach the model server.', 'upstream_unreachable'));
        }
    });

    router.post('/chat/completions', async (req: Request, res: Response) => {
        const body = req.body ?? {};

        if (!Array.isArray(body.messages)) {
            return res.status(400).json(errorBody('`messages` is required and must be an array.', 'invalid_request_error'));
        }
        if (body.tools || body.functions) {
            return res.status(400).json(errorBody('Oversight does not moderate tool calls yet, so requests with tools are refused.', 'invalid_request_error'));
        }
        if (body.n !== undefined && body.n !== 1) {
            return res.status(400).json(errorBody('Oversight supports only one choice per request (n = 1).', 'invalid_request_error'));
        }

        const controller = requestController(res);
        let upstream: globalThis.Response;
        try {
            upstream = await fetch(`${options.upstreamUrl()}/chat/completions`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...authHeader(req) },
                body: JSON.stringify({ ...body, stream: true }),
                signal: controller.signal,
            });
        } catch {
            return res.status(502).json(errorBody('Could not reach the model server.', 'upstream_unreachable'));
        }

        if (!upstream.ok || !upstream.body) {
            res.status(upstream.ok ? 502 : upstream.status).type(upstream.headers.get('content-type') ?? 'application/json');
            return res.send(await upstream.text());
        }

        const model: string = body.model ?? 'unknown';
        const meta: { finishReason?: string } = {};
        const tokens = parseOpenAISSE(getIterableStream(upstream.body), meta);
        const bufferOptions = {
            ...options.bufferOptions,
            prompt: lastUserText(body.messages),
            onStop: () => controller.abort(),
        };

        if (body.stream) {
            await new StreamBuffer(openAIStreamSink(res, model, () => meta.finishReason), options.moderator, bufferOptions).process(tokens);
            return;
        }

        const sink = collectingSink();
        await new StreamBuffer(sink, options.moderator, bufferOptions).process(tokens);
        const done = sink.done();
        if (!done || done.status === 'error') {
            return res.status(502).json(errorBody('The model\'s stream failed part-way.', 'upstream_error'));
        }
        res.json({
            id: `chatcmpl-${randomUUID()}`,
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [{ index: 0, message: { role: 'assistant', content: sink.text() }, finish_reason: finishReason(done, meta.finishReason) }],
            oversight: { status: done.status, reason: done.reason },
        });
    });

    return router;
}
