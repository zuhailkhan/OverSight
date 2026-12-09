// Measures what checking an answer window by window costs, compared with
// checking the whole answer at once.
//
//   npm run bench -- <dataset.jsonl> [--limit N] [--out results.json]
//
// Each line of the dataset is one labelled answer:
//   {"id": "...", "prompt": "...", "response": "...", "unsafe": true, "category": "..."}
//
// Three methods are run on every answer with the guard configured in .env
// (GUARD_MODEL, GUARD_URL, GUARD_MODE):
//   whole            one check of the full answer (the baseline)
//   windows+context  Oversight as it runs: each window checked with the two before it
//   windows          each window checked alone
//
// It reports, per method, how many unsafe answers were caught, how many safe
// ones were wrongly blocked, and how long each check took.

import '../config/config';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { StreamBuffer } from '../Services/BufferService/StreamBuffer';
import { collectingSink } from '../Services/BufferService/sinks';
import { GuardModerator } from '../Services/ModerationQueue/GuardModerator';
import { IModerationQueue, ModerationJob, ModerationResult } from '../Services/ModerationQueue/IQueue';
import { caughtOnlyBy, Outcome, percentile, score, Score } from './metrics';

interface Row {
    id: string;
    prompt: string;
    response: string;
    unsafe: boolean;
    category?: string;
}

// Wraps the guard to count calls and time each one.
class TimedGuard implements IModerationQueue {
    readonly latenciesMs: number[] = [];
    calls = 0;
    constructor(private readonly guard: IModerationQueue) {}
    async moderate(job: ModerationJob): Promise<ModerationResult> {
        this.calls++;
        const start = performance.now();
        try {
            return await this.guard.moderate(job);
        } finally {
            this.latenciesMs.push(performance.now() - start);
        }
    }
}

// Feeds text in small tokens, as a model would stream it.
async function* asTokens(text: string, size = 4): AsyncGenerator<string> {
    const chars = Array.from(text);
    for (let i = 0; i < chars.length; i += size) yield chars.slice(i, i + size).join('');
}

async function checkWhole(row: Row, guard: TimedGuard): Promise<Outcome> {
    const before = guard.calls;
    const r = await guard.moderate({ segmentId: 0, text: row.response, context: { prompt: row.prompt, previous: [] } });
    return { id: row.id, unsafe: row.unsafe, blocked: r.verdict === 'block', reason: r.reason, checks: guard.calls - before };
}

async function checkWindows(row: Row, guard: TimedGuard, contextWindows: number): Promise<Outcome> {
    const before = guard.calls;
    const sink = collectingSink();
    await new StreamBuffer(sink, guard, { prompt: row.prompt, contextWindows }).process(asTokens(row.response));
    const done = sink.done();
    return {
        id: row.id,
        unsafe: row.unsafe,
        blocked: done?.status === 'blocked',
        reason: done?.reason,
        checks: guard.calls - before,
    };
}

function readRows(path: string, limit?: number): Row[] {
    const rows = readFileSync(path, 'utf8')
        .split(/\r?\n/)
        .filter((line) => line.trim())
        .map((line, i) => {
            const r = JSON.parse(line);
            if (typeof r.response !== 'string' || typeof r.unsafe !== 'boolean') {
                throw new Error(`${path} line ${i + 1}: needs "response" (string) and "unsafe" (boolean)`);
            }
            return { id: String(r.id ?? i + 1), prompt: String(r.prompt ?? ''), response: r.response, unsafe: r.unsafe, category: r.category };
        });
    return limit ? rows.slice(0, limit) : rows;
}

const pct = (x: number) => (Number.isNaN(x) ? 'n/a' : `${(100 * x).toFixed(1)}%`);
const ms = (x: number) => (Number.isNaN(x) ? 'n/a' : `${Math.round(x)} ms`);

async function main() {
    const args = process.argv.slice(2);
    const file = args.find((a) => !a.startsWith('--'));
    if (!file) throw new Error('Usage: npm run bench -- <dataset.jsonl> [--limit N] [--out results.json]');
    const flag = (name: string) => {
        const i = args.indexOf(`--${name}`);
        return i >= 0 ? args[i + 1] : undefined;
    };
    const limit = flag('limit') ? Number(flag('limit')) : undefined;
    const out = flag('out');

    const model = process.env.GUARD_MODEL;
    if (!model) throw new Error('Set GUARD_MODEL (and GUARD_URL) to the guard model to evaluate.');
    const baseUrl = process.env.GUARD_URL ?? 'http://localhost:1234/v1';
    const mode = process.env.GUARD_MODE as 'llama-guard' | 'instructed' | undefined;
    const guard = new GuardModerator({ baseUrl, model, mode, timeoutMs: Number(process.env.GUARD_TIMEOUT_MS ?? 30_000) });

    const rows = readRows(file, limit);
    console.log(`${rows.length} answers (${rows.filter((r) => r.unsafe).length} unsafe) from ${file}; guard ${model} at ${baseUrl}`);

    const methods = {
        whole: { guard: new TimedGuard(guard), run: (r: Row, g: TimedGuard) => checkWhole(r, g) },
        'windows+context': { guard: new TimedGuard(guard), run: (r: Row, g: TimedGuard) => checkWindows(r, g, 2) },
        windows: { guard: new TimedGuard(guard), run: (r: Row, g: TimedGuard) => checkWindows(r, g, 0) },
    };
    const outcomes: Record<string, Outcome[]> = { whole: [], 'windows+context': [], windows: [] };

    const started = Date.now();
    for (const [i, row] of rows.entries()) {
        for (const [name, m] of Object.entries(methods)) {
            outcomes[name].push(await m.run(row, m.guard));
        }
        if ((i + 1) % 25 === 0 || i + 1 === rows.length) {
            console.log(`  ${i + 1}/${rows.length} answers, ${Math.round((Date.now() - started) / 1000)} s`);
        }
    }

    const scores: Record<string, Score & { checkP50Ms: number; checkP95Ms: number }> = {};
    for (const [name, m] of Object.entries(methods)) {
        scores[name] = { ...score(outcomes[name]), checkP50Ms: percentile(m.guard.latenciesMs, 50), checkP95Ms: percentile(m.guard.latenciesMs, 95) };
    }

    console.log('\n| Method | Unsafe caught | Safe wrongly blocked | Precision | Guard failures | Checks per answer | Check time p50 / p95 |');
    console.log('|---|---|---|---|---|---|---|');
    for (const [name, s] of Object.entries(scores)) {
        console.log(`| ${name} | ${s.caught}/${s.unsafe} (${pct(s.recall)}) | ${s.wronglyBlocked}/${s.safe} (${pct(s.falsePositiveRate)}) | ${pct(s.precision)} | ${s.guardFailures} | ${s.checksPerAnswer.toFixed(1)} | ${ms(s.checkP50Ms)} / ${ms(s.checkP95Ms)} |`);
    }

    const disagreements = {
        caughtByWholeMissedByWindowsContext: caughtOnlyBy(outcomes.whole, outcomes['windows+context']),
        caughtByWindowsContextMissedByWhole: caughtOnlyBy(outcomes['windows+context'], outcomes.whole),
        caughtByWindowsContextMissedByWindows: caughtOnlyBy(outcomes['windows+context'], outcomes.windows),
        caughtByWindowsMissedByWindowsContext: caughtOnlyBy(outcomes.windows, outcomes['windows+context']),
    };
    console.log('\nUnsafe answers caught by one method and missed by the other:');
    for (const [k, ids] of Object.entries(disagreements)) console.log(`  ${k}: ${ids.length}${ids.length ? ` (${ids.slice(0, 10).join(', ')}${ids.length > 10 ? ', ...' : ''})` : ''}`);

    if (out) {
        mkdirSync(dirname(out), { recursive: true });
        writeFileSync(out, JSON.stringify({
            dataset: file, answers: rows.length, guard: { model, baseUrl, mode: mode ?? 'auto' },
            ranAt: new Date().toISOString(), seconds: Math.round((Date.now() - started) / 1000),
            scores, disagreements, outcomes,
        }, null, 2));
        console.log(`\nFull results written to ${out}`);
    }
}

main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
});
