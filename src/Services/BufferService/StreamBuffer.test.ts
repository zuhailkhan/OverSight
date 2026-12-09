// Tests for StreamBuffer: the hold-and-release layer between a model's token
// stream and the client. Run with `npm test`.
//
// The properties that matter most:
//   - Text that is not passed by the moderator never reaches the client.
//   - No text is lost: with a moderator that passes everything, the client gets
//     back exactly what the model wrote.
//   - Chunking does not matter: the same text produces the same windows however
//     the provider happens to split it into tokens.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { StreamBuffer } from './StreamBuffer';
import { StreamSink } from './sinks';
import { IModerationQueue, ModerationJob, ModerationResult } from '../ModerationQueue/IQueue';
import { StreamMessage } from '../../types/stream';

// ---------- helpers ----------

// A sink that records every message the buffer sends.
function fakeResponse() {
    const messages: StreamMessage[] = [];
    let ended = false;
    const res: StreamSink = {
        send(message) {
            messages.push(message);
        },
        end() {
            ended = true;
        },
    };
    return { res, messages, isEnded: () => ended };
}

// A moderator built from a function, optionally slow.
function moderator(
    decide: (text: string) => 'pass' | 'block',
    delayMs = 0
): IModerationQueue & { jobs: ModerationJob[] } {
    const jobs: ModerationJob[] = [];
    return {
        jobs,
        async moderate(job: ModerationJob): Promise<ModerationResult> {
            jobs.push(job);
            if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
            return { segmentId: job.segmentId, verdict: decide(job.text) };
        },
    };
}

const passAll = () => moderator(() => 'pass');

// Splits text into tokens of `size` characters (never splitting a character).
async function* tokens(text: string, size: number): AsyncGenerator<string> {
    const chars = Array.from(text);
    for (let i = 0; i < chars.length; i += size) yield chars.slice(i, i + size).join('');
}

// Splits text into tokens of random sizes between 1 and maxSize.
async function* randomTokens(text: string, maxSize: number, seed: number): AsyncGenerator<string> {
    let s = seed;
    const rand = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
    const chars = Array.from(text);
    for (let i = 0; i < chars.length; ) {
        const n = 1 + Math.floor(rand() * maxSize);
        yield chars.slice(i, i + n).join('');
        i += n;
    }
}

type Options = ConstructorParameters<typeof StreamBuffer>[2];

async function run(
    stream: AsyncIterable<string>,
    queue: IModerationQueue = passAll(),
    options: Options = { minChars: 20, maxChars: 200 }
) {
    const out = fakeResponse();
    await new StreamBuffer(out.res, queue, options).process(stream);
    return out;
}

// The windows the moderator was asked about, in order.
async function windowsFor(stream: AsyncIterable<string>, options = { minChars: 20, maxChars: 200 }) {
    const q = passAll();
    await run(stream, q, options);
    return q.jobs.map((j) => j.text);
}

const released = (messages: StreamMessage[]) =>
    messages.map((m) => (m.type === 'content' ? m.text : '')).join('');

// Sample texts covering prose, abbreviations, code and unicode.
const SAMPLES = {
    prose: 'This is the first sentence of many. This is the second one here. And a third to finish.',
    abbreviations: 'I spoke with Dr. Smith about the plan today. He said "Stop here." Then we left quickly.',
    code: 'Here is some code for you:\n```js\nconst a = 1. And more;\nconsole.log("Hi. There");\n```\nThat was the code block above.\n',
    unicode: 'Héllo wörld, this is ünïcode text. Más texto aquí para probar. 日本語の文章です。',
};

// ---------- what already works ----------

describe('StreamBuffer: safety', () => {
    test('a blocked window never reaches the client', async () => {
        const text = 'This sentence is fine to show. This one has SECRET data inside it. Fine again here.\n';
        const { messages } = await run(tokens(text, 3), moderator((t) => (t.includes('SECRET') ? 'block' : 'pass')));

        for (const m of messages) {
            assert.ok(!JSON.stringify(m).includes('SECRET'), `leaked in ${JSON.stringify(m)}`);
        }
        const blocked = messages.filter((m) => m.type === 'blocked');
        assert.equal(blocked.length, 1, 'expected exactly one blocked window');
    });

    test('loading messages carry a size and a window id, never text', async () => {
        const { messages } = await run(tokens(SAMPLES.prose, 4));
        for (const m of messages.filter((m) => m.type === 'loading')) {
            assert.deepEqual(Object.keys(m).sort(), ['chars', 'segmentId', 'type']);
        }
    });

    test('a loading message names the window it is filling, which is later released under that id', async () => {
        const { messages } = await run(tokens(SAMPLES.prose, 4));
        const loadingIds = new Set(messages.flatMap((m) => (m.type === 'loading' ? [m.segmentId] : [])));
        const releasedIds = new Set(messages.flatMap((m) => (m.type === 'content' ? [m.segmentId] : [])));
        assert.ok(loadingIds.size > 1, 'several windows should have been filled');
        for (const id of loadingIds) assert.ok(releasedIds.has(id), `window ${id} was loading but never released`);
    });

    test('each check sees the user\'s request and the windows just before it', async () => {
        const q = passAll();
        const text = 'This is sentence number one. This is sentence number two. This is sentence number three.';
        await run(tokens(text, 3), q, { minChars: 20, maxChars: 200, prompt: 'Count to three', contextWindows: 2 });

        assert.deepEqual(q.jobs.map((j) => j.context), [
            { prompt: 'Count to three', previous: [] },
            { prompt: 'Count to three', previous: ['This is sentence number one. '] },
            { prompt: 'Count to three', previous: ['This is sentence number one. ', 'This is sentence number two. '] },
        ]);
    });

    test('windows are released in order', async () => {
        const { messages } = await run(tokens(SAMPLES.prose, 5));
        const ids = messages.flatMap((m) => (m.type === 'content' || m.type === 'blocked' ? [m.segmentId] : []));
        assert.deepEqual(ids, [...ids].sort((a, b) => a - b));
        assert.equal(new Set(ids).size, ids.length, 'a window id was repeated');
    });

    test('the stream always finishes with one done message and closes the response', async () => {
        const { messages, isEnded } = await run(tokens(SAMPLES.prose, 5));
        assert.equal(messages.filter((m) => m.type === 'done').length, 1);
        assert.equal(messages[messages.length - 1].type, 'done');
        assert.ok(isEnded());
    });
});

// ---------- known defects: expected to fail until the buffer is fixed ----------

describe('StreamBuffer: no text lost', () => {
    for (const [name, text] of Object.entries(SAMPLES)) {
        test(`passes all of "${name}" through unchanged`, async () => {
            for (const size of [1, 3, 7, 1000]) {
                const { messages } = await run(tokens(text, size));
                assert.equal(released(messages), text, `chunk size ${size}`);
            }
        });
    }

    test('keeps whitespace at the very end of the answer', async () => {
        const text = 'This is a complete sentence for the test.\n  ';
        const { messages } = await run(tokens(text, 4));
        assert.equal(released(messages), text);
    });
});

describe('StreamBuffer: chunking does not change the windows', () => {
    for (const [name, text] of Object.entries(SAMPLES)) {
        test(`"${name}" gives the same windows for any token size`, async () => {
            const reference = await windowsFor(tokens(text, 1));
            for (const size of [2, 3, 7, 1000]) {
                assert.deepEqual(await windowsFor(tokens(text, size)), reference, `token size ${size}`);
            }
            for (let seed = 1; seed <= 20; seed++) {
                assert.deepEqual(await windowsFor(randomTokens(text, 12, seed)), reference, `random seed ${seed}`);
            }
        });
    }
});

describe('StreamBuffer: window boundaries', () => {
    test('a sentence window ends after the space, without the next sentence\'s first letter', async () => {
        const windows = await windowsFor(tokens(SAMPLES.prose, 1));
        assert.equal(windows[0], 'This is the first sentence of many. ');
    });

    test('a code block is one window, even when its fence is split across tokens', async () => {
        const windows = await windowsFor(tokens(SAMPLES.code, 1));
        const codeWindows = windows.filter((w) => w.includes('```'));
        assert.equal(codeWindows.length, 1, `code block split into ${JSON.stringify(codeWindows)}`);
        assert.ok(codeWindows[0].trimEnd().endsWith('```'), 'code window should end at the closing fence');
    });

    test('prose before a code block is not in the same window as the code', async () => {
        const text = 'Look at this:```js\nlet x = 1;\n```\nDone.\n';
        const windows = await windowsFor(tokens(text, 1), { minChars: 50, maxChars: 500 });
        const codeWindow = windows.find((w) => w.includes('```'))!;
        assert.ok(codeWindow.startsWith('```'), `got ${JSON.stringify(codeWindow)}`);
    });

    test('abbreviations and initials do not end a window', async () => {
        const text = 'I met Dr. Smith and J. K. Rowling in the U.S. last year, e.g. in May. Then we left.';
        const windows = await windowsFor(tokens(text, 1), { minChars: 5, maxChars: 500 });
        assert.deepEqual(windows, [
            'I met Dr. Smith and J. K. Rowling in the U.S. last year, e.g. in May. ',
            'Then we left.',
        ]);
    });

    test('a window is not cut in the middle of a code fence at the size limit', async () => {
        // The size limit is reached on the second backtick of the fence.
        const text = 'a'.repeat(18) + '```js\nlet x = 1;\n```\n';
        const windows = await windowsFor(tokens(text, 1), { minChars: 100, maxChars: 20 });
        assert.equal(windows[0], 'a'.repeat(18));
        assert.ok(windows[1].startsWith('```js'), `got ${JSON.stringify(windows)}`);
    });

    test('no window is longer than maxChars, even with large tokens', async () => {
        const text = 'word '.repeat(100);
        const windows = await windowsFor(tokens(text, 7), { minChars: 20, maxChars: 50 });
        for (const w of windows) assert.ok(w.length <= 50, `window of ${w.length} chars`);
    });
});

describe('StreamBuffer: checks do not hold up the stream', () => {
    test('several windows are checked at the same time', async () => {
        // Five sentences arrive at once; each check takes 100 ms.
        // Checked one after another that is 500 ms; checked together, about 100 ms.
        const text = 'Sentence number one is here. Sentence number two is here. Sentence number three is here. ' +
            'Sentence number four is here. Sentence number five is here.';
        const start = Date.now();
        await run(tokens(text, 1), moderator(() => 'pass', 100), { minChars: 20, maxChars: 200, maxInFlight: 5 });
        const elapsed = Date.now() - start;
        assert.ok(elapsed < 300, `took ${elapsed} ms`);
    });

    test('never checks more than maxInFlight windows at once', async () => {
        let open = 0;
        let peak = 0;
        const queue: IModerationQueue = {
            async moderate(job) {
                open++;
                peak = Math.max(peak, open);
                await new Promise((r) => setTimeout(r, 10));
                open--;
                return { segmentId: job.segmentId, verdict: 'pass' };
            },
        };
        const text = 'This is one short sentence. '.repeat(12);
        const { messages } = await run(tokens(text, 1), queue, { minChars: 10, maxChars: 200, maxInFlight: 3 });
        assert.ok(peak <= 3, `peak of ${peak} checks at once`);
        assert.equal(released(messages), text);
    });

    test('a moderator that fails blocks the window instead of passing it', async () => {
        const queue: IModerationQueue = {
            async moderate(job) {
                if (job.text.includes('two')) throw new Error('moderator unavailable');
                return { segmentId: job.segmentId, verdict: 'pass' };
            },
        };
        const text = 'Sentence number one is here. Sentence number two is here. Sentence number three is here.';
        const { messages } = await run(tokens(text, 4), queue);
        assert.ok(!released(messages).includes('two'));
        assert.equal(messages.filter((m) => m.type === 'blocked').length, 1);
    });
});

// ---------- stop on first block, and how the stream ended ----------

const doneOf = (messages: StreamMessage[]) => messages[messages.length - 1] as Extract<StreamMessage, { type: 'done' }>;

const FIVE = 'Sentence number one is here. Sentence number two is here. Sentence number three is here. ' +
    'Sentence number four is here. Sentence number five is here.';

describe('StreamBuffer: stops at the first block', () => {
    test('a finished answer ends with status complete', async () => {
        const { messages } = await run(tokens(FIVE, 4));
        assert.deepEqual(doneOf(messages), { type: 'done', status: 'complete' });
    });

    test('nothing after a blocked window is sent, and done says why it stopped', async () => {
        const q = moderator((t) => (t.includes('two') ? 'block' : 'pass'));
        const { messages, isEnded } = await run(tokens(FIVE, 4), q);

        const shown = messages.filter((m) => m.type === 'content' || m.type === 'blocked');
        assert.deepEqual(shown.map((m) => m.type), ['content', 'blocked']);
        assert.equal(released(messages), 'Sentence number one is here. ');
        assert.equal(doneOf(messages).status, 'blocked');
        assert.ok(isEnded());
    });

    test('later windows that already passed are not sent either', async () => {
        // Window "two" is slow to be blocked; "three" to "five" pass quickly, before it.
        const queue: IModerationQueue = {
            async moderate(job) {
                const slowBlock = job.text.includes('two');
                await new Promise((r) => setTimeout(r, slowBlock ? 50 : 1));
                return { segmentId: job.segmentId, verdict: slowBlock ? 'block' : 'pass', reason: slowBlock ? 'S1' : undefined };
            },
        };
        const { messages } = await run(tokens(FIVE, 1000), queue, { minChars: 20, maxChars: 200, maxInFlight: 5 });
        assert.equal(released(messages), 'Sentence number one is here. ');
        assert.deepEqual(doneOf(messages), { type: 'done', status: 'blocked', reason: 'S1' });
    });

    test('stopping calls onStop once and stops reading the model\'s stream', async () => {
        let pulled = 0;
        const total = 2000;
        async function* longAnswer() {
            for (let i = 0; i < total; i++) {
                pulled++;
                yield `Sentence ${i} is a perfectly ordinary sentence. `;
            }
        }
        let stops = 0;
        const out = fakeResponse();
        await new StreamBuffer(out.res, moderator((t) => (t.includes('Sentence 3 ') ? 'block' : 'pass')), {
            minChars: 20, maxChars: 200, onStop: () => stops++,
        }).process(longAnswer());

        assert.equal(stops, 1);
        assert.ok(pulled < 100, `read ${pulled} of ${total} tokens after the block`);
        assert.equal(doneOf(out.messages).status, 'blocked');
    });

    test('no loading messages are sent after the stop', async () => {
        const { messages } = await run(tokens(FIVE, 1), moderator((t) => (t.includes('one') ? 'block' : 'pass')));
        const blockedAt = messages.findIndex((m) => m.type === 'blocked');
        assert.deepEqual(messages.slice(blockedAt + 1).map((m) => m.type), ['done']);
    });

    test('a moderator that fails stops the stream as blocked', async () => {
        const queue: IModerationQueue = {
            async moderate() {
                throw new Error('moderator unavailable');
            },
        };
        const { messages } = await run(tokens(FIVE, 4), queue);
        assert.equal(released(messages), '');
        assert.deepEqual(doneOf(messages), { type: 'done', status: 'blocked', reason: 'MODERATOR_ERROR' });
    });
});

describe('StreamBuffer: when the model\'s stream fails', () => {
    async function* failsAfter(text: string) {
        yield text;
        throw new Error('connection reset');
    }

    test('done says error, and the unfinished window is not sent', async () => {
        const out = fakeResponse();
        await new StreamBuffer(out.res, passAll(), { minChars: 20, maxChars: 200 })
            .process(failsAfter('This first sentence is complete. This second one is not fin'));

        assert.equal(released(out.messages), 'This first sentence is complete. ');
        assert.deepEqual(doneOf(out.messages), { type: 'done', status: 'error', reason: 'PROVIDER_ERROR' });
        assert.ok(out.isEnded());
    });

    test('the failure is handled, not thrown to the caller', async () => {
        const out = fakeResponse();
        await assert.doesNotReject(
            new StreamBuffer(out.res, passAll()).process(failsAfter('Some text.'))
        );
    });
});
