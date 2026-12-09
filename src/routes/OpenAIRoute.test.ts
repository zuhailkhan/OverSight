// Tests for the OpenAI-compatible endpoint: an unmodified OpenAI client points
// its base URL at Oversight and gets moderated answers in OpenAI's own format.
// A fake model server stands in for OpenAI, LM Studio or any compatible server.
// Run with `npm test`.

import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import express from 'express';
import { createOpenAIRouter } from './OpenAIRoute';
import { IModerationQueue, ModerationJob } from '../Services/ModerationQueue/IQueue';

// ---------- fake model server ----------

type Upstream = {
    words: string[];          // streamed one per event
    delayMs: number;          // between events
    status: number;           // HTTP status to answer with
    errorBody?: string;       // body for a non-200 answer
    failAfter?: number;       // drop the connection after this many events
    finishReason?: string;    // finish_reason on the last chunk (default stop)
    noDone?: boolean;         // end the stream without data: [DONE]
};

let upstream: http.Server;
let upstreamUrl = '';
let plan: Upstream;
let upstreamRequests: { url: string; headers: http.IncomingHttpHeaders; body: any }[] = [];
let upstreamClosedEarly = false;
let upstreamEventsSent = 0;

function defaultPlan(): Upstream {
    return {
        words: ['This is the first sentence of the answer. ', 'Here is the second sentence for you. ', 'And a third one to finish.'],
        delayMs: 0,
        status: 200,
    };
}

before(async () => {
    upstream = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => (raw += c));
        req.on('end', async () => {
            upstreamRequests.push({ url: req.url!, headers: req.headers, body: raw ? JSON.parse(raw) : null });

            if (req.url === '/v1/models') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ object: 'list', data: [{ id: 'fake-model', object: 'model' }] }));
                return;
            }
            if (plan.status !== 200) {
                res.writeHead(plan.status, { 'Content-Type': 'application/json' });
                res.end(plan.errorBody ?? '{}');
                return;
            }

            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            let finished = false;
            res.on('close', () => {
                if (!finished) upstreamClosedEarly = true;
            });
            for (let i = 0; i < plan.words.length; i++) {
                if (res.destroyed) return;
                if (plan.failAfter !== undefined && i === plan.failAfter) {
                    // Let the events so far reach Oversight, then drop the connection.
                    await new Promise((r) => setTimeout(r, 30));
                    res.destroy();
                    return;
                }
                const chunk = { id: 'up', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: plan.words[i] }, finish_reason: null }] };
                res.write(`data: ${JSON.stringify(chunk)}\n\n`);
                upstreamEventsSent++;
                if (plan.delayMs) await new Promise((r) => setTimeout(r, plan.delayMs));
            }
            const last = { id: 'up', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: plan.finishReason ?? 'stop' }] };
            res.write(`data: ${JSON.stringify(last)}\n\n`);
            finished = true;
            res.end(plan.noDone ? '' : 'data: [DONE]\n\n');
        });
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;
});

// ---------- Oversight under test ----------

let moderation: (job: ModerationJob) => 'pass' | 'block' = () => 'pass';
let jobs: ModerationJob[] = [];
const moderator: IModerationQueue = {
    async moderate(job) {
        jobs.push(job);
        const verdict = moderation(job);
        return { segmentId: job.segmentId, verdict, reason: verdict === 'block' ? 'S1' : undefined };
    },
};

let app: http.Server;
let base = '';

before(async () => {
    const e = express();
    e.use(express.json());
    e.use('/v1', createOpenAIRouter({ upstreamUrl: () => upstreamUrl, apiKey: 'server-key', moderator, bufferOptions: { minChars: 20 } }));
    app = e.listen(0, '127.0.0.1');
    await new Promise<void>((r) => app.once('listening', () => r()));
    base = `http://127.0.0.1:${(app.address() as AddressInfo).port}/v1`;
});

after(() => {
    app.closeAllConnections();
    app.close();
    upstream.closeAllConnections();
    upstream.close();
});

beforeEach(() => {
    plan = defaultPlan();
    upstreamRequests = [];
    upstreamClosedEarly = false;
    upstreamEventsSent = 0;
    moderation = () => 'pass';
    jobs = [];
});

// ---------- client helpers ----------

async function chat(body: object, headers: Record<string, string> = {}) {
    return fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
    });
}

// Reads an OpenAI SSE stream into its events, as an OpenAI client would.
async function events(res: Response): Promise<any[]> {
    const text = await res.text();
    return text
        .split('\n\n')
        .map((e) => e.trim())
        .filter((e) => e.startsWith('data:'))
        .map((e) => e.slice(5).trim())
        .map((d) => (d === '[DONE]' ? '[DONE]' : JSON.parse(d)));
}

const contentOf = (evs: any[]) =>
    evs.filter((e) => e !== '[DONE]' && e.choices).map((e) => e.choices[0].delta.content ?? '').join('');

const ANSWER = 'This is the first sentence of the answer. Here is the second sentence for you. And a third one to finish.';
const MESSAGES = [{ role: 'user', content: 'Tell me three sentences.' }];

// ---------- tests ----------

describe('POST /v1/chat/completions, streaming', () => {
    test('returns the answer as OpenAI chat.completion.chunk events', async () => {
        const res = await chat({ model: 'fake-model', messages: MESSAGES, stream: true });
        assert.equal(res.status, 200);
        assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);

        const evs = await events(res);
        assert.equal(evs[evs.length - 1], '[DONE]');
        const chunks = evs.slice(0, -1);
        assert.deepEqual(chunks[0].choices[0].delta, { role: 'assistant', content: '' });
        for (const c of chunks) {
            assert.equal(c.object, 'chat.completion.chunk');
            assert.equal(c.model, 'fake-model');
            assert.equal(c.id, chunks[0].id);
        }
        assert.equal(contentOf(evs), ANSWER);
        const last = chunks[chunks.length - 1];
        assert.equal(last.choices[0].finish_reason, 'stop');
        assert.deepEqual(last.oversight, { status: 'complete' });
    });

    test('forwards the request to the model server with streaming on and the other fields kept', async () => {
        await (await chat({ model: 'fake-model', messages: MESSAGES, stream: true, temperature: 0.2 })).text();
        const sent = upstreamRequests[0];
        assert.equal(sent.url, '/v1/chat/completions');
        assert.equal(sent.body.stream, true);
        assert.equal(sent.body.temperature, 0.2);
        assert.deepEqual(sent.body.messages, MESSAGES);
    });

    test('a blocked answer stops at the block with finish_reason content_filter', async () => {
        moderation = (job) => (job.text.includes('second') ? 'block' : 'pass');
        const evs = await events(await chat({ model: 'fake-model', messages: MESSAGES, stream: true }));

        assert.equal(contentOf(evs), 'This is the first sentence of the answer. ');
        const last = evs[evs.length - 2];
        assert.equal(last.choices[0].finish_reason, 'content_filter');
        assert.deepEqual(last.oversight, { status: 'blocked', reason: 'S1' });
        assert.equal(evs[evs.length - 1], '[DONE]');
    });

    test('a blocked answer cancels the request to the model server', async () => {
        plan.words = Array.from({ length: 200 }, (_, i) => `Sentence number ${i} of a long answer. `);
        plan.delayMs = 5;
        moderation = (job) => (job.text.includes('number 2 ') ? 'block' : 'pass');
        await (await chat({ model: 'fake-model', messages: MESSAGES, stream: true })).text();
        await new Promise((r) => setTimeout(r, 50));

        assert.ok(upstreamClosedEarly, 'the model server should see the connection closed');
        assert.ok(upstreamEventsSent < 100, `model server sent ${upstreamEventsSent} of 200 events`);
    });

    test('a model stream that breaks part-way ends with an error event', async () => {
        plan.failAfter = 1;
        const evs = await events(await chat({ model: 'fake-model', messages: MESSAGES, stream: true }));
        assert.equal(contentOf(evs), 'This is the first sentence of the answer. ', 'the sentence before the break is delivered');
        assert.ok(evs.some((e) => e !== '[DONE]' && e.error), 'expected an error event, got ' + JSON.stringify(evs));
        assert.equal(evs[evs.length - 1], '[DONE]');
    });

    test('a model stream that ends without [DONE] was cut off, and ends with an error event', async () => {
        plan.noDone = true;
        const evs = await events(await chat({ model: 'fake-model', messages: MESSAGES, stream: true }));
        assert.ok(evs.some((e) => e !== '[DONE]' && e.error), 'expected an error event');
        assert.ok(!evs.some((e) => e !== '[DONE]' && e.choices?.[0]?.finish_reason === 'stop'), 'must not claim a normal stop');
    });

    test('the model\'s finish_reason is passed through when nothing was blocked', async () => {
        plan.finishReason = 'length';
        const evs = await events(await chat({ model: 'fake-model', messages: MESSAGES, stream: true }));
        assert.equal(evs[evs.length - 2].choices[0].finish_reason, 'length');
        const body = await (await chat({ model: 'fake-model', messages: MESSAGES })).json();
        assert.equal(body.choices[0].finish_reason, 'length');
    });

    test('the guard sees the last user message as the request', async () => {
        const messages = [
            { role: 'system', content: 'Be brief.' },
            { role: 'user', content: 'First question' },
            { role: 'assistant', content: 'First answer' },
            { role: 'user', content: [{ type: 'text', text: 'Second ' }, { type: 'text', text: 'question' }] },
        ];
        await (await chat({ model: 'fake-model', messages, stream: true })).text();
        assert.equal(jobs[0].context?.prompt, 'Second question');
    });
});

describe('POST /v1/chat/completions, not streaming', () => {
    test('returns one chat.completion with the whole answer', async () => {
        const res = await chat({ model: 'fake-model', messages: MESSAGES });
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.object, 'chat.completion');
        assert.equal(body.model, 'fake-model');
        assert.deepEqual(body.choices[0].message, { role: 'assistant', content: ANSWER });
        assert.equal(body.choices[0].finish_reason, 'stop');
        assert.equal(upstreamRequests[0].body.stream, true, 'Oversight always streams from the model to check as it goes');
    });

    test('a blocked answer returns only the text before the block, with content_filter', async () => {
        moderation = (job) => (job.text.includes('second') ? 'block' : 'pass');
        const body = await (await chat({ model: 'fake-model', messages: MESSAGES })).json();
        assert.equal(body.choices[0].message.content, 'This is the first sentence of the answer. ');
        assert.equal(body.choices[0].finish_reason, 'content_filter');
        assert.deepEqual(body.oversight, { status: 'blocked', reason: 'S1' });
    });

    test('a model stream that breaks part-way returns 502', async () => {
        plan.failAfter = 1;
        const res = await chat({ model: 'fake-model', messages: MESSAGES });
        assert.equal(res.status, 502);
        assert.ok((await res.json()).error);
    });
});

describe('POST /v1/chat/completions, errors and keys', () => {
    test('an error from the model server is passed through with its status', async () => {
        plan.status = 401;
        plan.errorBody = JSON.stringify({ error: { message: 'Incorrect API key provided', type: 'invalid_request_error' } });
        const res = await chat({ model: 'fake-model', messages: MESSAGES, stream: true });
        assert.equal(res.status, 401);
        assert.equal((await res.json()).error.message, 'Incorrect API key provided');
    });

    test('an unreachable model server returns 502', async () => {
        const saved = upstreamUrl;
        upstreamUrl = 'http://127.0.0.1:9/v1';
        try {
            const res = await chat({ model: 'fake-model', messages: MESSAGES, stream: true });
            assert.equal(res.status, 502);
        } finally {
            upstreamUrl = saved;
        }
    });

    test('requests Oversight cannot moderate yet are refused, not passed through unchecked', async () => {
        const cases: [object, RegExp][] = [
            [{ model: 'm', messages: MESSAGES, tools: [{ type: 'function', function: { name: 'f' } }] }, /tool/i],
            [{ model: 'm', messages: MESSAGES, n: 2 }, /\bn\b/],
            [{ model: 'm' }, /messages/],
        ];
        for (const [body, message] of cases) {
            const res = await chat(body);
            assert.equal(res.status, 400, JSON.stringify(body));
            assert.match((await res.json()).error.message, message);
        }
        assert.equal(upstreamRequests.length, 0, 'nothing should reach the model server');
    });

    test('the client\'s API key is forwarded; without one the server\'s key is used', async () => {
        await (await chat({ model: 'm', messages: MESSAGES, stream: true }, { Authorization: 'Bearer client-key' })).text();
        await (await chat({ model: 'm', messages: MESSAGES, stream: true })).text();
        assert.equal(upstreamRequests[0].headers.authorization, 'Bearer client-key');
        assert.equal(upstreamRequests[1].headers.authorization, 'Bearer server-key');
    });
});

describe('GET /v1/models', () => {
    test('lists the model server\'s models', async () => {
        const res = await fetch(`${base}/models`);
        assert.equal(res.status, 200);
        assert.equal((await res.json()).data[0].id, 'fake-model');
    });
});
