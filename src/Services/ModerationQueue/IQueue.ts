export interface ModerationJob {
    segmentId: number;
    text: string;
    userId?: string;
    // What the moderator may look at besides the window itself.
    context?: {
        prompt?: string;       // the user's request that produced this answer
        previous?: string[];   // the windows written just before this one, oldest first
    };
}

export interface ModerationResult {
    segmentId: number;
    verdict: 'pass' | 'block';
    reason?: string;  // why a window was blocked, e.g. a policy category or GUARD_TIMEOUT
}

export interface IModerationQueue {
    moderate(job: ModerationJob): Promise<ModerationResult>;
}
