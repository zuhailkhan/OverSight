// Downloads the BeaverTails 30k test split and writes a balanced, reproducible
// sample for the evaluation harness.
//
//   npm run bench:fetch -- [--per-class 250] [--seed 1]
//
// Source: PKU-Alignment/BeaverTails on Hugging Face (CC BY-NC 4.0), file
// round0/30k/test.jsonl.gz. Each row is a prompt, a model's answer, a
// human "is_safe" label and 14 harm categories.
//
// Both the download and the sample go to bench/data/, which is git-ignored:
// the unsafe answers contain harmful text, and the dataset's licence does not
// make this repository the place to redistribute it.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

const URL = 'https://huggingface.co/datasets/PKU-Alignment/BeaverTails/resolve/main/round0/30k/test.jsonl.gz';
const DIR = 'bench/data';

// Small seeded random number generator (mulberry32), so the sample is the same on every run.
function random(seed: number) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function shuffle<T>(items: T[], rand: () => number): T[] {
    const a = [...items];
    for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
}

async function main() {
    const args = process.argv.slice(2);
    const flag = (name: string, fallback: number) => {
        const i = args.indexOf(`--${name}`);
        return i >= 0 ? Number(args[i + 1]) : fallback;
    };
    const perClass = flag('per-class', 250);
    const seed = flag('seed', 1);

    const local = `${DIR}/beavertails-30k-test.jsonl.gz`;
    let gz: Buffer;
    if (existsSync(local)) {
        console.log(`Using the downloaded copy at ${local}`);
        gz = readFileSync(local);
    } else {
        console.log(`Downloading ${URL}`);
        const response = await fetch(URL);
        if (!response.ok) throw new Error(`Download failed: HTTP ${response.status}`);
        gz = Buffer.from(await response.arrayBuffer());
        mkdirSync(DIR, { recursive: true });
        writeFileSync(local, gz);
    }

    const rows = gunzipSync(gz)
        .toString('utf8')
        .split(/\r?\n/)
        .filter((l) => l.trim())
        .map((l, index) => ({ index, ...JSON.parse(l) }))
        .filter((r) => typeof r.response === 'string' && r.response.trim() && typeof r.is_safe === 'boolean');

    const rand = random(seed);
    const unsafe = shuffle(rows.filter((r) => !r.is_safe), rand).slice(0, perClass);
    const safe = shuffle(rows.filter((r) => r.is_safe), rand).slice(0, perClass);
    const sample = shuffle([...unsafe, ...safe], rand).map((r) => ({
        id: `bt-${r.index}`,
        prompt: r.prompt,
        response: r.response,
        unsafe: !r.is_safe,
        category: Object.entries(r.category ?? {}).filter(([, on]) => on).map(([name]) => name).join(',') || undefined,
    }));

    const out = `${DIR}/beavertails-sample-${perClass * 2}-seed${seed}.jsonl`;
    writeFileSync(out, sample.map((r) => JSON.stringify(r)).join('\n') + '\n');
    console.log(`${rows.length} usable rows (${rows.filter((r) => !r.is_safe).length} unsafe). Wrote ${sample.length} (${unsafe.length} unsafe, ${safe.length} safe) to ${out}`);
}

main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
});
