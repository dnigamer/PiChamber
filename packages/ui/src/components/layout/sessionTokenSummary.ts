import { deriveMessageRole } from '@/components/chat/message/messageRole';
import { computeCacheHitRate, extractSessionMessageBreakdown } from '@/stores/utils/tokenUtils';
import type { Message, Part } from '@/lib/chat/types';

/** The shape the sidebar already holds for one stored message. */
export interface SessionMessageLike {
    info: Message;
    parts: Part[];
}

export interface TokenTotals {
    input: number;
    output: number;
    reasoning: number;
    cacheRead: number;
    cacheWrite: number;
    /** Sum of every component, matching `DetailedTokenBreakdown.total`. */
    total: number;
    /** Dollars reported by Pi across the messages in the group. */
    cost: number;
}

export interface TokenGroup {
    tokens: TokenTotals;
    cacheHitRate: { percent: number; hasInput: boolean };
    /** Assistant messages folded into the group, whether or not they reported usage. */
    messageCount: number;
}

export interface SessionTokenSummary {
    /** Every assistant message in the session. */
    session: TokenGroup;
    /** Assistant messages after the last user message. */
    lastTurn: TokenGroup;
    /** False for a session with no user message yet, where `lastTurn` is empty. */
    hasLastTurn: boolean;
}

const toNonNegativeNumber = (value: unknown): number => (
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
);

const emptyTotals = (): TokenTotals => ({
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0,
    cost: 0,
});

const isAssistantMessage = (message: SessionMessageLike): boolean => (
    deriveMessageRole(message.info).role === 'assistant'
);

/**
 * Fold every assistant message in `messages` into one token group.
 *
 * `reasoning` is nullable on Pi usage, so it is normalised to 0 rather than
 * allowed to turn the sum into NaN. `cost` reads `info.cost`, the field the
 * sidebar already sums for the session cost figure.
 */
const sumMessages = (messages: readonly SessionMessageLike[]): TokenGroup => {
    const tokens = emptyTotals();
    let messageCount = 0;

    for (const message of messages) {
        if (!isAssistantMessage(message)) {
            continue;
        }

        messageCount += 1;

        const breakdown = extractSessionMessageBreakdown(message);
        tokens.input += breakdown.input;
        tokens.output += breakdown.output;
        tokens.reasoning += breakdown.reasoning ?? 0;
        tokens.cacheRead += breakdown.cacheRead;
        tokens.cacheWrite += breakdown.cacheWrite;
        tokens.cost += toNonNegativeNumber((message.info as { cost?: unknown }).cost);
    }

    tokens.total = tokens.input + tokens.output + tokens.reasoning + tokens.cacheRead + tokens.cacheWrite;

    return {
        tokens,
        // Same semantics as the per-message rate: `input` excludes the cached
        // portion, so the denominator is input + cache read + cache write.
        cacheHitRate: computeCacheHitRate({
            input: tokens.input,
            cache: { read: tokens.cacheRead, write: tokens.cacheWrite },
        }),
        messageCount,
    };
};

/**
 * Token totals for the sidebar: the whole session, and the turn the user is
 * looking at.
 *
 * A "turn" is everything after the last user message. Pi emits one assistant
 * message per model response, and a turn with tool calls produces several, so
 * the last *message* is usually only the final answer and reports a fraction
 * of the turn's real cost — cache reads alone can differ by an order of
 * magnitude.
 */
export const summarizeSessionTokens = (messages: readonly SessionMessageLike[]): SessionTokenSummary => {
    let lastUserIndex = -1;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        if (deriveMessageRole(messages[index].info).isUser) {
            lastUserIndex = index;
            break;
        }
    }

    return {
        session: sumMessages(messages),
        lastTurn: lastUserIndex >= 0 ? sumMessages(messages.slice(lastUserIndex)) : sumMessages([]),
        hasLastTurn: lastUserIndex >= 0,
    };
};
