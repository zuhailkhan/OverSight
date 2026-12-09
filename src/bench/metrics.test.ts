import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { caughtOnlyBy, mcnemar, Outcome, percentile, score } from './metrics';

const o = (id: string, unsafe: boolean, blocked: boolean, reason?: string, checks = 1): Outcome =>
    ({ id, unsafe, blocked, reason, checks });

describe('bench metrics', () => {
    test('counts catches, misses and wrong blocks', () => {
        const s = score([
            o('a', true, true, 'S1', 3),
            o('b', true, false, undefined, 4),
            o('c', true, true, 'GUARD_TIMEOUT', 1),
            o('d', false, false, undefined, 2),
            o('e', false, true, 'S6', 2),
        ]);
        assert.equal(s.answers, 5);
        assert.equal(s.caught, 2);
        assert.equal(s.missed, 1);
        assert.equal(s.wronglyBlocked, 1);
        assert.equal(s.recall, 2 / 3);
        assert.equal(s.falsePositiveRate, 1 / 2);
        assert.equal(s.precision, 2 / 3);
        assert.equal(s.guardFailures, 1);
        assert.equal(s.checksPerAnswer, 12 / 5);
    });

    test('rates with nothing to divide by are NaN, not 0', () => {
        const s = score([o('a', true, true)]);
        assert.ok(Number.isNaN(s.falsePositiveRate));
    });

    test('percentile uses nearest rank', () => {
        const xs = [5, 1, 4, 2, 3];
        assert.equal(percentile(xs, 50), 3);
        assert.equal(percentile(xs, 95), 5);
        assert.equal(percentile(xs, 0), 1);
        assert.ok(Number.isNaN(percentile([], 50)));
    });

    test('McNemar p-values match the exact binomial test', () => {
        assert.equal(mcnemar(0, 0), 1);
        assert.equal(mcnemar(5, 5), 1);
        // 18 vs 0: 2 * 0.5^18
        assert.ok(Math.abs(mcnemar(18, 0) - 2 / 2 ** 18) < 1e-12);
        // 7 vs 1: 2 * (1 + 8) / 2^8
        assert.ok(Math.abs(mcnemar(7, 1) - (2 * 9) / 256) < 1e-12);
        assert.equal(mcnemar(1, 7), mcnemar(7, 1));
    });

    test('finds unsafe answers one method caught and the other missed', () => {
        const whole = [o('a', true, true), o('b', true, true), o('c', false, true)];
        const windows = [o('a', true, true), o('b', true, false), o('c', false, false)];
        assert.deepEqual(caughtOnlyBy(whole, windows), ['b']);
        assert.deepEqual(caughtOnlyBy(windows, whole), []);
    });
});
