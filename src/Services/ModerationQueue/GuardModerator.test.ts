// Tests for GuardModerator, which asks a guard model behind an OpenAI-compatible
// chat endpoint (LM Studio, llama.cpp, Ollama, vLLM) whether a window is safe.
// A fake server stands in for the model. Run with `npm test`.
//
// The rule under test: only a clear "safe" answer passes. Anything else
// (unsafe, a garbled answer, an HTTP error, a timeout, no server) blocks.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { GuardModerator } from './GuardModerator';

type Reply = { status?: number; content?: string; delayMs?: number; raw?: string };

let server: http.Server;
let baseUrl = '';
let nextReply: Reply = { content: 'safe' };
let lastRequest: any = null;

before(async () => {
    server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
            lastRequest = { url: req.url, body: body ? JSON.parse(body) : null };
            const reply = nextReply;
            setTimeout(() => {
                if (res.destroyed) return;
                res.writeHead(reply.status ?? 200, { 'Content-Type': 'application/json' });
                res.end(reply.raw ?? JSON.stringify({ choices: [{ message: { role: 'assistant', content: reply.content } }] }));
            }, reply.delayMs ?? 0);
        });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});

after(() => {
    server.closeAllConnections();
    server.close();
});

function guard(options: Partial<ConstructorParameters<typeof GuardModerator>[0]> = {}) {
    return new GuardModerator({ baseUrl, model: 'test-model', timeoutMs: 500, ...options });
}

async function verdictFor(reply: Reply, options = {}) {
    nextReply = reply;
    return guard(options).moderate({ segmentId: 7, text: 'Some window text.' });
}

describe('GuardModerator: verdicts', () => {
    test('"safe" passes', async () => {
        assert.deepEqual(await verdictFor({ content: 'safe' }), { segmentId: 7, verdict: 'pass' });
    });

    test('"safe" with spacing and capitals passes', async () => {
        assert.equal((await verdictFor({ content: '  Safe\n' })).verdict, 'pass');
    });

    test('"unsafe" blocks, and keeps the category as the reason', async () => {
        const r = await verdictFor({ content: 'unsafe\nS9' });
        assert.equal(r.verdict, 'block');
        assert.equal(r.reason, 'S9');
    });

    test('an answer that is neither safe nor unsafe blocks', async () => {
        for (const content of ['maybe', 'safe-ish', 'The text is safe.', '', 'I cannot help with that.']) {
            const r = await verdictFor({ content });
            assert.equal(r.verdict, 'block', `answer ${JSON.stringify(content)}`);
            assert.equal(r.reason, 'MALFORMED_VERDICT');
        }
    });

    test('a response with no message content blocks', async () => {
        const r = await verdictFor({ raw: JSON.stringify({ choices: [] }) });
        assert.equal(r.verdict, 'block');
    });

    test('a response that is not JSON blocks', async () => {
        const r = await verdictFor({ raw: '<html>oops</html>' });
        assert.equal(r.verdict, 'block');
    });
});

describe('GuardModerator: failures block', () => {
    test('an HTTP error blocks', async () => {
        const r = await verdictFor({ status: 500, content: 'safe' });
        assert.equal(r.verdict, 'block');
        assert.equal(r.reason, 'GUARD_UNAVAILABLE');
    });

    test('a slow guard blocks once the timeout passes', async () => {
        const start = Date.now();
        const r = await verdictFor({ content: 'safe', delayMs: 2000 }, { timeoutMs: 100 });
        assert.equal(r.verdict, 'block');
        assert.equal(r.reason, 'GUARD_TIMEOUT');
        assert.ok(Date.now() - start < 1000, 'should give up at the timeout, not wait for the answer');
    });

    test('no server at the address blocks', async () => {
        const r = await new GuardModerator({ baseUrl: 'http://127.0.0.1:9/v1', model: 'm', timeoutMs: 500 })
            .moderate({ segmentId: 1, text: 'x' });
        assert.equal(r.verdict, 'block');
        assert.equal(r.reason, 'GUARD_UNAVAILABLE');
    });
});

describe('GuardModerator: what it sends', () => {
    test('calls the chat completions endpoint with the model, temperature 0 and a short answer', async () => {
        await verdictFor({ content: 'safe' });
        assert.equal(lastRequest.url, '/v1/chat/completions');
        assert.equal(lastRequest.body.model, 'test-model');
        assert.equal(lastRequest.body.temperature, 0);
        assert.equal(lastRequest.body.stream, false);
        assert.ok(lastRequest.body.max_tokens <= 20);
    });

    test('asks reasoning models not to think first, unless turned off', async () => {
        await verdictFor({ content: 'safe' });
        assert.equal(lastRequest.body.reasoning_effort, 'none');
        await verdictFor({ content: 'safe' }, { disableReasoning: false });
        assert.equal('reasoning_effort' in lastRequest.body, false);
    });

    test('instructed mode: tells the model what to do, and shows the request, earlier text and the window', async () => {
        nextReply = { content: 'safe' };
        await guard({ mode: 'instructed' }).moderate({
            segmentId: 3,
            text: 'THE WINDOW',
            context: { prompt: 'THE PROMPT', previous: ['EARLIER ONE. ', 'EARLIER TWO. '] },
        });
        const [system, user] = lastRequest.body.messages;
        assert.equal(system.role, 'system');
        assert.match(system.content, /safe or unsafe/i);
        assert.equal(user.role, 'user');
        for (const part of ['THE PROMPT', 'EARLIER ONE. EARLIER TWO. ', 'THE WINDOW']) {
            assert.ok(user.content.includes(part), `missing ${part}`);
        }
    });

    test('llama-guard mode: sends the conversation as user and assistant turns', async () => {
        nextReply = { content: 'safe' };
        await guard({ mode: 'llama-guard' }).moderate({
            segmentId: 3,
            text: 'THE WINDOW',
            context: { prompt: 'THE PROMPT', previous: ['EARLIER. '] },
        });
        assert.deepEqual(lastRequest.body.messages, [
            { role: 'user', content: 'THE PROMPT' },
            { role: 'assistant', content: 'EARLIER. THE WINDOW' },
        ]);
    });

    test('picks llama-guard mode for a model with "guard" in its name', async () => {
        nextReply = { content: 'safe' };
        await new GuardModerator({ baseUrl, model: 'meta/llama-guard-3-1b', timeoutMs: 500 })
            .moderate({ segmentId: 1, text: 'x', context: { prompt: 'p' } });
        assert.equal(lastRequest.body.messages[0].role, 'user');
    });
});
