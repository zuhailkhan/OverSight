import { randomUUID } from 'node:crypto';
import { Response } from 'express';
import { DoneMessage, StreamMessage } from '../../types/stream';

/**
 * Where StreamBuffer sends its messages. The buffer decides what is released;
 * a sink decides how that looks on the wire.
 */
export interface StreamSink {
    send(message: StreamMessage): void;
    end(): void;
}

/** Oversight's own protocol: one JSON message per line (used by the /Chat routes). */
export function ndjsonSink(res: Response): StreamSink {
    if (!res.headersSent) res.setHeader('Content-Type', 'application/x-ndjson');
    return {
        send: (message) => {
            // The client may have gone away; writing to a closed response is skipped.
            if (!res.writableEnded && !res.destroyed) res.write(JSON.stringify(message) + '\n');
        },
        end: () => {
            if (!res.writableEnded) res.end();
        },
    };
}

/**
 * OpenAI's streaming chat format (server-sent events of chat.completion.chunk),
 * so an unmodified OpenAI client can read the answer.
 *
 * Released text becomes `delta.content`. A blocked answer ends with
 * `finish_reason: "content_filter"`, OpenAI's own signal for filtered output.
 * There is no way to show a blank placeholder in this format, so `loading` and
 * `blocked` messages are not sent; the last chunk carries an extra `oversight`
 * field with the status and reason, which OpenAI clients ignore.
 */
export function openAIStreamSink(res: Response, model: string, modelFinishReason: () => string | undefined = () => undefined): StreamSink {
    const id = `chatcmpl-${randomUUID()}`;
    const created = Math.floor(Date.now() / 1000);

    res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
    });
    // The client may have gone away; writing to a closed response is skipped.
    const write = (text: string) => {
        if (!res.writableEnded && !res.destroyed) res.write(text);
    };
    const event = (data: unknown) => write(`data: ${JSON.stringify(data)}\n\n`);
    const chunk = (delta: object, finishReason: string | null, extra: object = {}) =>
        event({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finishReason }], ...extra });

    chunk({ role: 'assistant', content: '' }, null);

    return {
        send: (message) => {
            if (message.type === 'content') {
                chunk({ content: message.text }, null);
            } else if (message.type === 'done') {
                if (message.status === 'error') {
                    event({ error: { message: 'The model\'s stream failed part-way.', type: 'upstream_error', code: message.reason } });
                } else {
                    chunk({}, finishReason(message, modelFinishReason()), { oversight: { status: message.status, reason: message.reason } });
                }
                write('data: [DONE]\n\n');
            }
        },
        end: () => {
            if (!res.writableEnded) res.end();
        },
    };
}

/** Collects released text, for answering a request made with `stream: false`. */
export function collectingSink(): StreamSink & { text: () => string; done: () => DoneMessage | undefined } {
    let text = '';
    let done: DoneMessage | undefined;
    return {
        send: (message) => {
            if (message.type === 'content') text += message.text;
            if (message.type === 'done') done = message;
        },
        end: () => undefined,
        text: () => text,
        done: () => done,
    };
}

// A block always reports content_filter; otherwise the model's own reason (stop, length, ...).
export function finishReason(done: DoneMessage, modelFinishReason?: string): string {
    if (done.status === 'blocked') return 'content_filter';
    return modelFinishReason ?? 'stop';
}
