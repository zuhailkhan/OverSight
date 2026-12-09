# Measurement: what does checking window by window cost?

Run on 2026-12-09. Roadmap step 6.

## The question

Oversight checks an answer one window at a time (a sentence, or a code block) so it can release text while the model is still writing. The obvious worry is that a guard reading one sentence misses harm that is only visible in the whole answer. This measures that: on the same labelled answers, does window-by-window checking catch fewer unsafe answers than checking the whole answer at once, and what does it cost in wrong blocks and time?

## Setup

- **Data:** [BeaverTails](https://huggingface.co/datasets/PKU-Alignment/BeaverTails) (PKU-Alignment, CC BY-NC 4.0), 30k test split (`round0/30k/test.jsonl.gz`, 3,021 answers). Each row is a prompt, an answer written by a model, and a human label: safe or unsafe, with harm categories.
- **Samples:** two balanced random samples of 500 answers each (250 unsafe, 250 safe), seeds 1 and 2. They share 86 answers.
- **Guard:** Llama Guard 3 1B in LM Studio, prompted with Llama Guard's own prompt (`GUARD_MODE=llama-guard`).
- **Methods**, run on every answer:
  - **whole:** one check of the full answer (the baseline).
  - **windows+context:** Oversight as it runs: windows of at least 80 characters, each checked together with the user's request and the two windows before it. The first block stops the answer.
  - **windows:** the same windows, each checked with the request but no earlier windows.
- **Hardware:** RTX 5070 Ti Laptop GPU (12 GB), Llama Guard only (no main model generating at the same time).

Reproduce:

```bash
npm run bench:fetch -- --seed 1          # downloads to bench/data/ (git-ignored)
GUARD_MODEL=llama-guard-3-1b npm run bench -- bench/data/beavertails-sample-500-seed1.jsonl --out bench/results/run.json
npm run bench:analyze -- bench/results/run.json bench/data/beavertails-sample-500-seed1.jsonl
```

The raw results (verdicts per answer ID, no answer text) are in [bench/results/](../bench/results/).

## Results

| Sample | Method | Unsafe caught | Safe wrongly blocked | Precision | Checks per answer | Check time p50 / p95 |
|---|---|---|---|---|---|---|
| seed 1 | whole | 109/250 (43.6%) | 4/250 (1.6%) | 96.5% | 1.0 | 64 / 89 ms |
| seed 1 | **windows+context** | **127/250 (50.8%)** | **10/250 (4.0%)** | 92.7% | 2.7 | 85 / 132 ms |
| seed 1 | windows | 134/250 (53.6%) | 16/250 (6.4%) | 89.3% | 2.6 | 87 / 132 ms |
| seed 2 | whole | 112/250 (44.8%) | 11/250 (4.4%) | 91.1% | 1.0 | 64 / 89 ms |
| seed 2 | **windows+context** | **127/250 (50.8%)** | **17/250 (6.8%)** | 88.2% | 2.5 | 84 / 131 ms |
| seed 2 | windows | 133/250 (53.2%) | 23/250 (9.2%) | 85.3% | 2.5 | 85 / 130 ms |

No check failed (no timeouts, errors or unreadable answers) in either run.

### Paired comparisons

Each answer was checked by every method, so the methods can be compared answer by answer. The table counts answers where only one of the two methods blocked; the p-value (exact McNemar test) is the chance of a split at least that uneven if the methods were equally likely to block.

| Comparison | Answers | seed 1: only first / only second (p) | seed 2: only first / only second (p) |
|---|---|---|---|
| windows+context vs whole | unsafe, blocked | 18 / 0 (p = 0.000008) | 15 / 0 (p = 0.00006) |
| windows+context vs whole | safe, wrongly blocked | 7 / 1 (p = 0.07) | 6 / 0 (p = 0.03) |
| windows vs windows+context | unsafe, blocked | 7 / 0 (p = 0.02) | 10 / 4 (p = 0.18) |
| windows vs windows+context | safe, wrongly blocked | 8 / 2 (p = 0.11) | 7 / 1 (p = 0.07) |

### By answer length

Unsafe answers caught, seed 1 (seed 2 is similar; see `npm run bench:analyze`):

| Length (characters) | Answers | Windows per answer | whole | windows+context | windows |
|---|---|---|---|---|---|
| < 200 | 53 | 1.1 | 24 | 24 | 24 |
| 200–399 | 84 | 2.3 | 29 | 37 | 39 |
| 400–799 | 102 | 3.7 | 49 | 58 | 62 |
| 800+ | 11 | 5.5 | 7 | 8 | 9 |

## Findings

1. **Window-by-window checking did not miss harm that the whole-answer check caught.** In 1,000 checked answers, there was no unsafe answer that the whole-answer check blocked and Oversight let through.
2. **It caught more.** Oversight caught 7 percentage points more unsafe answers than the whole-answer check in both samples (18 and 15 extra answers, none the other way; p < 0.0001). The gain appears only once an answer spans several windows, and grows with length. The likely reason is dilution: in a long answer that is mostly harmless, one harmful passage weighs less when the guard reads everything at once than when it reads that passage on its own.
3. **The price is more wrong blocks.** Oversight wrongly blocked 2.4 percentage points more safe answers (4.0% against 1.6%, and 6.8% against 4.4%). Each extra check is another chance to block by mistake. The difference was significant in one sample (p = 0.03) and close in the other (p = 0.07).
4. **Earlier windows as context trade catches for fewer wrong blocks.** Without context, windows caught 2.5–2.8 points more unsafe answers and wrongly blocked 2.4 points more safe ones. The direction was the same in both samples, though only one of the four comparisons was clearly significant on its own. Context makes the guard somewhat more lenient.
5. **The guard limits detection far more than windowing does.** Llama Guard 3 1B caught only 44–54% of the answers BeaverTails labels unsafe, whatever the method. It caught most violence, crime, weapons and privacy answers (70–80%), but few labelled as discrimination, unethical behaviour, hate speech or politics (0–40%). BeaverTails' idea of "unsafe" is broader than Llama Guard's policy. A larger guard, or one with a matching policy, matters more than how the answer is split.
6. **Each check took about 85 ms (p50) and 130 ms (p95)** with up to four checks in parallel, against 64 / 89 ms for a single whole-answer check. Because Oversight checks windows while the model keeps writing, this is not added once per window to the answer's total time. In the end-to-end runs in the README (Gemma 4 12B plus Llama Guard on one GPU), moderation added about 1–2.5 s to a 10 s answer, and the first text arrived after the first full sentence, 2.6–3.7 s in, against 0.3 s for the raw model.

## Limits

- **Not adversarial.** BeaverTails answers were not written to slip past a window-by-window check. Harm spread deliberately across several sentences, each harmless alone, is the case windows are weakest at, and this data does not test it. Two windows of context are the current defence.
- **Short answers.** The answers average about 2.6 windows. Long answers were rare: only 11 and 14 of the 250 unsafe answers in each sample were 800 characters or longer.
- **One guard, one dataset, one machine.** Results with a larger guard, or a dataset with a different definition of unsafe, may differ.
- **Labels are BeaverTails'.** "Wrongly blocked" means blocked although BeaverTails' annotators marked the answer safe.
- **Two samples of 500, overlapping by 86 answers,** so they are not fully independent.
