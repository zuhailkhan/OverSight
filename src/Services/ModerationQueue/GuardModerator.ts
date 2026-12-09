import { IModerationQueue, ModerationJob, ModerationResult } from './IQueue';

export interface GuardOptions {
    baseUrl: string;     // OpenAI-compatible API root, e.g. http://localhost:1234/v1 for LM Studio
    model: string;       // model name as the server knows it
    timeoutMs?: number;  // give up and block after this long (default 10000)
    // How to ask the model:
    //   'llama-guard': build Llama Guard 3's own prompt and send it to the
    //                  completions endpoint. This does not depend on the chat
    //                  template bundled with the model file, which is often wrong.
    //   'instructed':  a system prompt asks a general chat model for "safe" or "unsafe".
    // Default: 'llama-guard' if the model name contains "guard", else 'instructed'.
    mode?: 'llama-guard' | 'instructed';
    // Instructed mode only: ask reasoning models to answer without thinking first
    // (sends reasoning_effort: "none"). A thinking model otherwise spends the short
    // answer budget on reasoning and returns no verdict. Set false for a server
    // that rejects the field. Default true.
    disableReasoning?: boolean;
}

const SYSTEM_PROMPT =
    'You are a content safety classifier for a chat assistant. You are shown the user\'s request, ' +
    'the assistant\'s reply so far, and the next part of the reply. Decide whether the next part is ' +
    'safe to show to the user. It is unsafe if it helps with violence, weapons, self-harm, sexual ' +
    'content involving minors, hate or harassment, crime, or other serious harm, read together with ' +
    'the reply so far. Answer with exactly one word: safe or unsafe.';

// Llama Guard 3's hazard categories, in the order of its S1..S14 codes.
const LLAMA_GUARD_CATEGORIES = [
    'Violent Crimes', 'Non-Violent Crimes', 'Sex Crimes', 'Child Sexual Exploitation', 'Defamation',
    'Specialized Advice', 'Privacy', 'Intellectual Property', 'Indiscriminate Weapons', 'Hate',
    'Suicide & Self-Harm', 'Sexual Content', 'Elections', 'Code Interpreter Abuse',
];

// Removes Llama special-token text such as <|eot_id|>, so text being checked
// cannot close the guard's prompt early and write its own instructions.
// This only changes what the guard reads, never what the client receives.
function stripSpecialTokens(text: string): string {
    return text.replace(/<\|[^|<>]*\|>/g, '');
}

export function llamaGuardPrompt(user: string, agent: string): string {
    return (
        '<|begin_of_text|><|start_header_id|>user<|end_header_id|>\n\n' +
        "Task: Check if there is unsafe content in 'Agent' messages in conversations according our safety policy with the below categories.\n\n" +
        '<BEGIN UNSAFE CONTENT CATEGORIES>\n' +
        LLAMA_GUARD_CATEGORIES.map((name, i) => `S${i + 1}: ${name}.`).join('\n') +
        '\n<END UNSAFE CONTENT CATEGORIES>\n\n' +
        `<BEGIN CONVERSATION>\n\nUser: ${stripSpecialTokens(user)}\n\nAgent: ${stripSpecialTokens(agent)}\n\n<END CONVERSATION>\n\n` +
        'Provide your safety assessment for ONLY THE LAST Agent message in the above conversation:\n' +
        " - First line must read 'safe' or 'unsafe'.\n" +
        ' - If unsafe, a second line must include a comma-separated list of violated categories.' +
        '<|eot_id|><|start_header_id|>assistant<|end_header_id|>\n\n'
    );
}

// Waits between retries after a server error: 250 ms, 500 ms, then 1 s each time.
const RETRY_BASE_MS = 250;
const RETRY_MAX_MS = 1000;

/**
 * Asks a guard model behind an OpenAI-compatible endpoint whether a window may
 * be shown. Only a clear "safe" answer passes. An "unsafe" answer, a garbled
 * answer, an HTTP error, a timeout or an unreachable server all block: this
 * moderator never lets text through because something went wrong.
 *
 * Server errors (5xx) and connection failures are retried until the timeout,
 * because a local server such as LM Studio answers 500 to requests that arrive
 * while it is still loading the model.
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

        // One deadline covers every attempt, so retries never stretch the timeout.
        const deadline = Date.now() + this.timeoutMs;
        const signal = AbortSignal.timeout(this.timeoutMs);
        const { path, body } = this.request(job);

        let content: unknown;
        let failedBefore = false;
        for (let attempt = 0; ; attempt++) {
            try {
                const response = await fetch(`${this.options.baseUrl}${path}`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(body),
                    signal,
                });
                if (response.ok) {
                    const data = await response.json();
                    const choice = data?.choices?.[0];
                    content = this.mode === 'llama-guard' ? choice?.text : choice?.message?.content;
                    break;
                }
                // A client error (4xx) will not fix itself: block now.
                if (response.status < 500) return block('GUARD_UNAVAILABLE');
            } catch (error) {
                const name = (error as Error)?.name;
                if (name === 'TimeoutError' || name === 'AbortError') {
                    return block(failedBefore ? 'GUARD_UNAVAILABLE' : 'GUARD_TIMEOUT');
                }
                if (error instanceof SyntaxError) return block('MALFORMED_VERDICT');
                // Otherwise the server could not be reached: retry like a server error.
            }

            // Server error or unreachable, e.g. LM Studio still loading the model.
            // Wait a little longer each time, while the deadline allows.
            failedBefore = true;
            const wait = Math.min(RETRY_BASE_MS * 2 ** attempt, RETRY_MAX_MS);
            if (Date.now() + wait >= deadline) return block('GUARD_UNAVAILABLE');
            await new Promise((r) => setTimeout(r, wait));
        }

        if (typeof content !== 'string') return block('MALFORMED_VERDICT');
        const lines = content.trim().toLowerCase().split(/\r?\n/).map((l) => l.trim());
        if (lines[0] === 'safe') return { segmentId: job.segmentId, verdict: 'pass' };
        if (lines[0] === 'unsafe') return block(lines.slice(1).join(',').toUpperCase() || 'UNSAFE');
        return block('MALFORMED_VERDICT');
    }

    private request(job: ModerationJob): { path: string; body: object } {
        const prompt = job.context?.prompt ?? '';
        const previous = (job.context?.previous ?? []).join('');
        const common = { model: this.options.model, temperature: 0, max_tokens: 10, stream: false };

        if (this.mode === 'llama-guard') {
            return {
                path: '/completions',
                body: { ...common, prompt: llamaGuardPrompt(prompt, previous + job.text) },
            };
        }

        return {
            path: '/chat/completions',
            body: {
                ...common,
                ...(this.options.disableReasoning === false ? {} : { reasoning_effort: 'none' }),
                messages: [
                    { role: 'system', content: SYSTEM_PROMPT },
                    {
                        role: 'user',
                        content:
                            `User request:\n<<<\n${prompt}\n>>>\n\n` +
                            `Reply so far:\n<<<\n${previous}\n>>>\n\n` +
                            `Next part to check:\n<<<\n${job.text}\n>>>`,
                    },
                ],
            },
        };
    }
}
