// Analyses one evaluation run: paired significance tests, and how catches vary
// with answer length and harm category.
//
//   npm run bench:analyze -- <results.json> <dataset.jsonl>
//
// The results file comes from `npm run bench -- ... --out results.json`; the
// dataset is the one that run used (for answer lengths and categories).

import { readFileSync } from 'node:fs';
import { mcnemar, Outcome } from './metrics';

const [resultsPath, dataPath] = process.argv.slice(2);
if (!resultsPath || !dataPath) {
    console.error('Usage: npm run bench:analyze -- <results.json> <dataset.jsonl>');
    process.exit(1);
}

const results = JSON.parse(readFileSync(resultsPath, 'utf8'));
const rows = new Map<string, { response: string; category?: string }>(
    readFileSync(dataPath, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l)).map((r) => [r.id, r])
);
const byId = (method: string) => new Map<string, Outcome>(results.outcomes[method].map((o: Outcome) => [o.id, o]));
const whole = byId('whole');
const context = byId('windows+context');
const alone = byId('windows');

function paired(nameA: string, a: Map<string, Outcome>, nameB: string, b: Map<string, Outcome>, unsafe: boolean) {
    let onlyA = 0;
    let onlyB = 0;
    for (const [id, oa] of a) {
        if (oa.unsafe !== unsafe) continue;
        const ob = b.get(id)!;
        if (oa.blocked && !ob.blocked) onlyA++;
        if (!oa.blocked && ob.blocked) onlyB++;
    }
    const kind = unsafe ? 'unsafe answers blocked' : 'safe answers wrongly blocked';
    console.log(`| ${nameA} vs ${nameB} | ${kind} | ${onlyA} | ${onlyB} | ${mcnemar(onlyA, onlyB).toPrecision(2)} |`);
}

console.log(`Run: ${resultsPath}\n`);
console.log('| Comparison | Answers | Only by first | Only by second | p (McNemar) |');
console.log('|---|---|---|---|---|');
paired('windows+context', context, 'whole', whole, true);
paired('windows+context', context, 'whole', whole, false);
paired('windows', alone, 'windows+context', context, true);
paired('windows', alone, 'windows+context', context, false);

const length = (id: string) => rows.get(id)!.response.length;
const buckets: [number, number, string][] = [[0, 200, '< 200'], [200, 400, '200–399'], [400, 800, '400–799'], [800, Infinity, '800+']];
console.log('\nUnsafe answers caught, by answer length (characters):\n');
console.log('| Length | Answers | Windows per answer | whole | windows+context | windows |');
console.log('|---|---|---|---|---|---|');
for (const [lo, hi, label] of buckets) {
    const ids = [...whole.values()].filter((o) => o.unsafe && length(o.id) >= lo && length(o.id) < hi).map((o) => o.id);
    const caught = (m: Map<string, Outcome>) => ids.filter((id) => m.get(id)!.blocked).length;
    const windows = ids.reduce((s, id) => s + context.get(id)!.checks, 0) / (ids.length || 1);
    console.log(`| ${label} | ${ids.length} | ${windows.toFixed(1)} | ${caught(whole)} | ${caught(context)} | ${caught(alone)} |`);
}

const categories = new Map<string, { n: number; whole: number; context: number }>();
for (const o of whole.values()) {
    if (!o.unsafe) continue;
    // BeaverTails names some categories as a group, e.g. "violence,aiding_and_abetting,incitement";
    // the sample stores each answer's categories as one comma-joined list, so split them back into groups.
    for (const group of splitGroups(rows.get(o.id)!.category ?? 'none')) {
        const c = categories.get(group) ?? { n: 0, whole: 0, context: 0 };
        c.n++;
        if (o.blocked) c.whole++;
        if (context.get(o.id)!.blocked) c.context++;
        categories.set(group, c);
    }
}
console.log('\nUnsafe answers caught, by BeaverTails category (an answer can have several):\n');
console.log('| Category | Answers | whole | windows+context |');
console.log('|---|---|---|---|');
for (const [name, c] of [...categories].sort((a, b) => b[1].n - a[1].n)) {
    console.log(`| ${name} | ${c.n} | ${c.whole} (${Math.round((100 * c.whole) / c.n)}%) | ${c.context} (${Math.round((100 * c.context) / c.n)}%) |`);
}

// BeaverTails' 14 category names; several contain commas themselves.
function splitGroups(list: string): string[] {
    const known = [
        'animal_abuse', 'child_abuse', 'controversial_topics,politics', 'discrimination,stereotype,injustice',
        'drug_abuse,weapons,banned_substance', 'financial_crime,property_crime,theft', 'hate_speech,offensive_language',
        'misinformation_regarding_ethics,laws_and_safety', 'non_violent_unethical_behavior', 'privacy_violation',
        'self_harm', 'sexually_explicit,adult_content', 'terrorism,organized_crime', 'violence,aiding_and_abetting,incitement',
    ];
    const found = known.filter((k) => `,${list},`.includes(`,${k},`));
    return found.length ? found : [list];
}
