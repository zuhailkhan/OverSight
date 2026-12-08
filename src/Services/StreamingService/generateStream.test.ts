// Tests for the provider stream parsers. Each parser turns a provider's raw
// network chunks into plain text tokens. A network chunk can end anywhere,
// including in the middle of a JSON line, so the parsers must give the same
// text however the raw stream is split. Run with `npm test`.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parseLlamaCppSSE, parseOllamaNDJSON, parseOpenAISSE } from './generateStream';

async function* split(raw: string, size: number): AsyncGenerator<string> {
    for (let i = 0; i < raw.length; i += size) yield raw.slice(i, i + size);
}

async function collect(stream: AsyncIterable<string>): Promise<string> {
    let out = '';
    for await (const t of stream) out += t;
    return out;
}

const WORDS = ['Hello', ' world', '. This is', ' a "quoted" token', ' and ünïcode', '.'];
const EXPECTED = WORDS.join('');
const SIZES = [1, 2, 5, 13, 64, 100_000];

const ollamaRaw =
    WORDS.map((w) => JSON.stringify({ model: 'm', response: w, done: false }) + '\n').join('') +
    JSON.stringify({ model: 'm', response: '', done: true }) + '\n';

const llamaCppRaw =
    WORDS.map((w) => 'data: ' + JSON.stringify({ content: w, stop: false }) + '\n\n').join('') +
    'data: ' + JSON.stringify({ content: '', stop: true }) + '\n\n';

const openAiRaw =
    WORDS.map((w) => 'data: ' + JSON.stringify({ choices: [{ delta: { content: w } }] }) + '\n\n').join('') +
    'data: [DONE]\n\n';

describe('stream parsers: no text lost when lines are split across chunks', () => {
    for (const size of SIZES) {
        test(`Ollama, chunk size ${size}`, async () => {
            assert.equal(await collect(parseOllamaNDJSON(split(ollamaRaw, size))), EXPECTED);
        });
        test(`llama.cpp, chunk size ${size}`, async () => {
            assert.equal(await collect(parseLlamaCppSSE(split(llamaCppRaw, size))), EXPECTED);
        });
        test(`OpenAI, chunk size ${size}`, async () => {
            assert.equal(await collect(parseOpenAISSE(split(openAiRaw, size))), EXPECTED);
        });
    }

    test('Windows-style line endings (\\r\\n) are handled', async () => {
        const raw = openAiRaw.replace(/\n/g, '\r\n');
        assert.equal(await collect(parseOpenAISSE(split(raw, 3))), EXPECTED);
        assert.equal(await collect(parseLlamaCppSSE(split(llamaCppRaw.replace(/\n/g, '\r\n'), 3))), EXPECTED);
    });
});
