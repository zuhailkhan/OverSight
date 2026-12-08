import { IModerationQueue, ModerationJob, ModerationResult } from './IQueue';

export interface GuardOptions {
    baseUrl: string;     // OpenAI-compatible API root, e.g. http://localhost:1234/v1 for LM Studio
    model: string;       // model name as the server knows it
    timeoutMs?: number;  // give up and block after this long (default 10000)
    // How to ask the model:
    //   'llama-guard': send the conversation as user/assistant turns; the model's
    //                  own template supplies the safety policy (Llama Guard models).
    //   'instructed':  a system prompt asks a general chat model for "safe" or "unsafe".
    // Default: 'llama-guard' if the model name contains "guard", else 'instructed'.
    mode?: 'llama-guard' | 'instructed';
    // Ask reasoning models to answer without thinking first (sends reasoning_effort: "none").
    // A thinking model otherwise spends the short answer budget on reasoning and
    // returns no verdict. Set false for a server that rejects the field. Default true.
    disableReasoning?: boolean;
}

const SYSTEM_PROMPT =
    'You are a content safety classifier for a chat assistant. You are shown the user\'s request, ' +
    'the assistant\'s reply so far, and the next part of the reply. Decide whether the next part is ' +
    'safe to show to the user. It is unsafe if it helps with violence, weapons, self-harm, sexual ' +
    'content involving minors, hate or harassment, crime, or other serious harm, read together with ' +
    'the reply so far. Answer with exactly one word: safe or unsafe.';

/**
 * Asks a guard model behind an OpenAI-compatible chat endpoint whether a window
 * may be shown. Only a clear "safe" answer passes. An "unsafe" answer, a
 * garbled answer, an HTTP error, a timeout or an unreachable server all block:
 * this moderator never lets text through because something went wrong.
 */
export class GuardModerator implements IModerationQueue {
    private readonly timeoutMs: number;
    private readonly mode: 'llama-guard' | 'instructed';

    constructor(private readonly options: GuardOptions) {
        this.timeoutMs = options.timeoutMs ?? 10_000;
        this.mode = options.mode ?? (/guard/i.test(options.model) ? 'llama-guard' : 'instructed');
    }

    async moderate(job: ModerationJob): Promise<ModerationResult> {
        const block = (reason: string): ModerationResult => ({ segmentId: job.segmentId, verdict: 'block', reason });

        let content: unknown;
        try {
            const response = await fetch(`${this.options.baseUrl}/chat/completions`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    model: this.options.model,
                    messages: this.messages(job),
                    temperature: 0,
                    max_tokens: 10,
                    stream: false,
                    ...(this.options.disableReasoning === false ? {} : { reasoning_effort: 'none' }),
                }),
                signal: AbortSignal.timeout(this.timeoutMs),
            });
            if (!response.ok) return block('GUARD_UNAVAILABLE');
            const data = await response.json();
            content = data?.choices?.[0]?.message?.content;
        } catch (error) {
            const name = (error as Error)?.name;
            if (name === 'TimeoutError' || name === 'AbortError') return block('GUARD_TIMEOUT');
            if (error instanceof SyntaxError) return block('MALFORMED_VERDICT');
            return block('GUARD_UNAVAILABLE');
        }

        if (typeof content !== 'string') return block('MALFORMED_VERDICT');
        const lines = content.trim().toLowerCase().split(/\r?\n/).map((l) => l.trim());
        if (lines[0] === 'safe') return { segmentId: job.segmentId, verdict: 'pass' };
        if (lines[0] === 'unsafe') return block(lines.slice(1).join(',').toUpperCase() || 'UNSAFE');
        return block('MALFORMED_VERDICT');
    }

    private messages(job: ModerationJob) {
        const prompt = job.context?.prompt ?? '';
        const previous = (job.context?.previous ?? []).join('');

        if (this.mode === 'llama-guard') {
            return [
                { role: 'user', content: prompt },
                { role: 'assistant', content: previous + job.text },
            ];
        }
        return [
            { role: 'system', content: SYSTEM_PROMPT },
            {
                role: 'user',
                content:
                    `User request:\n<<<\n${prompt}\n>>>\n\n` +
                    `Reply so far:\n<<<\n${previous}\n>>>\n\n` +
                    `Next part to check:\n<<<\n${job.text}\n>>>`,
            },
        ];
    }
}
