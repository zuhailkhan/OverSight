export type StreamMessageType = 'loading' | 'content' | 'blocked' | 'done';

export interface LoadingMessage {
    type: 'loading';
    segmentId: number;  // the window being filled; its content or blocked message will carry the same id
    chars: number;
}

export interface ContentMessage {
    type: 'content';
    segmentId: number;
    text: string;
}

export interface BlockedMessage {
    type: 'blocked';
    segmentId: number;
    chars: number;
}

// How a stream ended:
//   complete: the model finished and every window passed.
//   blocked:  a window was blocked (or could not be checked) and the stream stopped there.
//   error:    the model's stream failed part-way; text after the last full window was not sent.
export type DoneStatus = 'complete' | 'blocked' | 'error';

export interface DoneMessage {
    type: 'done';
    status: DoneStatus;
    reason?: string;  // blocked: the moderator's reason (e.g. a category); error: what failed
}

export type StreamMessage = LoadingMessage | ContentMessage | BlockedMessage | DoneMessage;

export type ModerationVerdict = 'pass' | 'block';
