import { Response } from 'express';
import { IModerationQueue, ModerationResult } from '../ModerationQueue/IQueue';
import { StreamMessage } from '../../types/stream';

interface BufferOptions {
    minChars?: number;      // minimum chars before a sentence end or newline closes a window (default 80)
    maxChars?: number;      // a text window closes at this size at the latest (default 500)
    maxCodeChars?: number;  // a code-block window closes at this size at the latest (default 4000)
    maxInFlight?: number;   // most windows being checked at the same time (default 4)
    prompt?: string;        // the user's request, passed to the moderator as context
    contextWindows?: number; // how many earlier windows the moderator also sees (default 2)
}

// Words ending in "." that do not end a sentence.
const ABBREVIATIONS = new Set(['mr.', 'mrs.', 'ms.', 'dr.', 'prof.', 'sr.', 'jr.', 'st.', 'vs.', 'e.g.', 'i.e.']);

// Characters that may follow a sentence end before the space: closing quotes and brackets.
const CLOSERS = /["')\]}’”]+$/;

/**
 * Holds a model's streamed text in windows and releases each window only after
 * the moderator has passed it.
 *
 * Windows:
 *   - A text window closes at a sentence end followed by whitespace, or at a
 *     newline, once it holds at least `minChars`. Abbreviations ("Dr.", "e.g.")
 *     and initials ("J.", "U.S.") are not sentence ends.
 *   - A code block (``` to ```) is one window, however many sentences it holds.
 *     Text before an opening fence is closed off first, so prose and code are
 *     never checked together.
 *   - A window is forced closed at `maxChars` (`maxCodeChars` inside code).
 *
 * Every decision is made one character at a time, so the windows depend only on
 * the text, never on how the provider split it into tokens. Joined together,
 * the windows are exactly the text that came in.
 *
 * Checks run in parallel, up to `maxInFlight` at once, but windows are always
 * released in the order they were written. A moderator that throws counts as a
 * block, so a failure never lets text through.
 *
 * Each check also gets context: the user's request and the last
 * `contextWindows` windows, so the moderator does not judge a sentence alone.
 */
export class StreamBuffer {
    private readonly written: string[] = [];  // the last few windows, for context
    private buffer = '';
    private chars = 0;           // characters (code points) in buffer
    private inCode = false;      // inside a fenced code block
    private backtickRun = 0;     // consecutive backticks at the end of buffer
    private segmentId = 0;

    private releaseChain: Promise<void> = Promise.resolve();
    private readonly inFlight: Promise<void>[] = [];

    private readonly minChars: number;
    private readonly maxChars: number;
    private readonly maxCodeChars: number;
    private readonly maxInFlight: number;
    private readonly prompt?: string;
    private readonly contextWindows: number;

    constructor(
        private readonly res: Response,
        private readonly queue: IModerationQueue,
        options: BufferOptions = {}
    ) {
        this.minChars = options.minChars ?? 80;
        this.maxChars = options.maxChars ?? 500;
        this.maxCodeChars = options.maxCodeChars ?? 4000;
        this.maxInFlight = Math.max(1, options.maxInFlight ?? 4);
        this.prompt = options.prompt;
        this.contextWindows = Math.max(0, options.contextWindows ?? 2);
    }

    async process(tokenStream: AsyncIterable<string>): Promise<void> {
        try {
            for await (const token of tokenStream) {
                for (const char of token) {
                    await this.addChar(char);
                }
                if (this.chars > 0) this.send({ type: 'loading', chars: this.chars });
            }

            if (this.buffer.length > 0) {
                await this.closeWindow(this.takeBuffer());
            }
        } finally {
            // Release every window already being checked, then finish.
            await this.releaseChain;
            this.send({ type: 'done' });
            this.res.end();
        }
    }

    private async addChar(char: string): Promise<void> {
        this.buffer += char;
        this.chars++;
        this.backtickRun = char === '`' ? this.backtickRun + 1 : 0;

        // Three backticks open or close a code block. Resetting the run means
        // "````" counts as one fence, not two.
        if (this.backtickRun === 3) {
            this.backtickRun = 0;
            if (!this.inCode) {
                this.inCode = true;
                const fenceStart = this.buffer.length - 3;
                if (fenceStart > 0) {
                    const prose = this.buffer.slice(0, fenceStart);
                    this.buffer = this.buffer.slice(fenceStart);
                    this.chars = 3;
                    await this.closeWindow(prose);
                }
            } else {
                this.inCode = false;
                await this.closeWindow(this.takeBuffer());
            }
            return;
        }

        // Never close while backticks are pending: they may be the start of a fence.
        if (this.backtickRun > 0) return;

        if (this.inCode) {
            if (this.chars >= this.maxCodeChars) await this.closeWindow(this.takeBuffer());
            return;
        }

        const atNewline = char === '\n';
        const atSentenceEnd = /\s/.test(char) && this.endsSentence(char);

        if ((atNewline || atSentenceEnd) && this.chars >= this.minChars) {
            await this.closeWindow(this.takeBuffer());
        } else if (this.chars >= this.maxChars) {
            await this.closeWindow(this.takeBuffer());
        }
    }

    // True if the buffer, before the whitespace just added, ends a sentence.
    private endsSentence(whitespace: string): boolean {
        const body = this.buffer.slice(0, -whitespace.length).replace(CLOSERS, '');
        const last = body.slice(-1);
        if (last === '!' || last === '?') return true;
        if (last !== '.') return false;

        const word = body.split(/\s/).pop() ?? '';
        if (ABBREVIATIONS.has(word.toLowerCase())) return false;
        if (/^(\p{L}\.)+$/u.test(word)) return false; // initials: "J." or "U.S."
        return true;
    }

    // Empties the buffer and returns what it held.
    private takeBuffer(): string {
        const text = this.buffer;
        this.buffer = '';
        this.chars = 0;
        return text;
    }

    // Sends a window to the moderator and queues its release in order.
    private async closeWindow(text: string): Promise<void> {
        const id = this.segmentId++;

        // Backpressure: wait for the oldest check to be released if too many are open.
        if (this.inFlight.length >= this.maxInFlight) {
            await this.inFlight.shift();
        }

        const previous = this.contextWindows > 0 ? this.written.slice(-this.contextWindows) : [];
        this.written.push(text);
        if (this.written.length > this.contextWindows) this.written.shift();

        const verdict: Promise<ModerationResult> = this.queue
            .moderate({ segmentId: id, text, context: { prompt: this.prompt, previous } })
            .catch(() => ({ segmentId: id, verdict: 'block' as const }));

        const released = this.releaseChain.then(async () => {
            const result = await verdict;
            if (result.verdict === 'pass') {
                this.send({ type: 'content', segmentId: id, text });
            } else {
                this.send({ type: 'blocked', segmentId: id, chars: Array.from(text).length });
            }
        });
        this.releaseChain = released;
        this.inFlight.push(released);
    }

    private send(message: StreamMessage): void {
        this.res.write(JSON.stringify(message) + '\n');
    }
}
