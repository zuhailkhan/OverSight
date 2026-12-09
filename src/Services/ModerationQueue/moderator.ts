import Logging from '../../library/Logging';
import { GuardModerator } from './GuardModerator';
import { IModerationQueue } from './IQueue';
import { InMemoryQueue } from './InMemoryQueue';

/**
 * The moderator every streaming route uses.
 *
 * With GUARD_MODEL set, windows are checked by that model through an
 * OpenAI-compatible endpoint (GUARD_URL, default LM Studio on port 1234).
 * Without it, moderation is OFF and every window passes; a warning says so at
 * startup, so this is never silent.
 */
function createModerator(): IModerationQueue {
    const model = process.env.GUARD_MODEL;
    if (!model) {
        Logging.warn('GUARD_MODEL is not set: moderation is OFF and every window passes.');
        return new InMemoryQueue();
    }

    const mode = process.env.GUARD_MODE;
    if (mode && mode !== 'llama-guard' && mode !== 'instructed') {
        throw new Error(`GUARD_MODE must be "llama-guard" or "instructed", got "${mode}"`);
    }

    const baseUrl = process.env.GUARD_URL ?? 'http://localhost:1234/v1';
    const timeoutMs = Number(process.env.GUARD_TIMEOUT_MS ?? 10_000);
    Logging.info(`Moderation: ${model} at ${baseUrl} (timeout ${timeoutMs} ms)`);
    const disableReasoning = process.env.GUARD_DISABLE_REASONING !== 'false';
    return new GuardModerator({
        baseUrl,
        model,
        timeoutMs,
        mode: mode as 'llama-guard' | 'instructed' | undefined,
        disableReasoning,
    });
}

export const moderator: IModerationQueue = createModerator();

// What /Chat/health reports, so a client can show whether answers are being checked.
export const moderationInfo: { enabled: boolean; model?: string } = process.env.GUARD_MODEL
    ? { enabled: true, model: process.env.GUARD_MODEL }
    : { enabled: false };
