import { IModerationQueue, ModerationJob, ModerationResult } from './IQueue';

// Lets every window through. Used only when no guard model is configured
// (see moderator.ts), and in tests.
export class InMemoryQueue implements IModerationQueue {
    async moderate(job: ModerationJob): Promise<ModerationResult> {
        return { segmentId: job.segmentId, verdict: 'pass' };
    }
}
