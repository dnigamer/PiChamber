import { describe, expect, test } from 'bun:test';
import type { Message, Part } from '@/lib/chat/types';
import { summarizeSessionTokens } from './sessionTokenSummary';

const entry = (info: Record<string, unknown>): { info: Message; parts: Part[] } => ({
    info: { time: { created: 1 }, ...info } as Message,
    parts: [] as Part[],
});

const user = (id: string) => entry({ id, role: 'user' });

const assistant = (
    id: string,
    usage: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number },
    cost = 0,
) => entry({
    id,
    role: 'assistant',
    usage: {
        input: usage.input ?? 0,
        output: usage.output ?? 0,
        cacheRead: usage.cacheRead ?? 0,
        cacheWrite: usage.cacheWrite ?? 0,
    },
    cost,
});

describe('summarizeSessionTokens', () => {
    test('sums every assistant message and ignores user messages', () => {
        const summary = summarizeSessionTokens([
            user('u1'),
            assistant('a1', { input: 10, output: 4, cacheRead: 100, cacheWrite: 20 }, 0.01),
            assistant('a2', { input: 3, output: 6, cacheRead: 200, cacheWrite: 0 }, 0.02),
        ]);

        expect(summary.session.tokens).toEqual({
            input: 13,
            output: 10,
            reasoning: 0,
            cacheRead: 300,
            cacheWrite: 20,
            total: 343,
            cost: 0.03,
        });
        expect(summary.session.messageCount).toBe(2);
    });

    test('a turn is everything after the last user message', () => {
        const summary = summarizeSessionTokens([
            user('u1'),
            assistant('a1', { input: 1_000, output: 500, cacheRead: 50_000 }, 0.5),
            user('u2'),
            assistant('a2', { input: 10, output: 20, cacheRead: 800 }),
            assistant('a3', { input: 5, output: 7, cacheRead: 900 }),
        ]);

        expect(summary.hasLastTurn).toBe(true);
        expect(summary.lastTurn.tokens.input).toBe(15);
        expect(summary.lastTurn.tokens.output).toBe(27);
        expect(summary.lastTurn.tokens.cacheRead).toBe(1_700);
        expect(summary.lastTurn.tokens.total).toBe(1_742);
        expect(summary.lastTurn.messageCount).toBe(2);
        // The session still covers the earlier turn.
        expect(summary.session.tokens.input).toBe(1_015);
        expect(summary.session.tokens.cost).toBe(0.5);
    });

    test('reports more for a multi-message turn than for its final message', () => {
        const messages = [
            user('u1'),
            assistant('a1', { input: 514, output: 510, cacheRead: 360_704 }),
            assistant('a2', { input: 2_000, output: 1_000, cacheRead: 500_000 }),
        ];

        const summary = summarizeSessionTokens(messages);
        const finalMessageTotal = 514 + 510 + 360_704;

        expect(summary.lastTurn.tokens.total).toBeGreaterThan(finalMessageTotal);
        expect(summary.lastTurn.tokens.cacheRead).toBe(860_704);
    });

    test('cache hit rate divides cache read by input plus cache traffic', () => {
        const summary = summarizeSessionTokens([
            user('u1'),
            // input 100 (non-cached), cache read 300, cache write 100 => 300 / 500
            assistant('a1', { input: 100, output: 10, cacheRead: 300, cacheWrite: 100 }),
        ]);

        expect(summary.session.cacheHitRate.hasInput).toBe(true);
        expect(Math.round(summary.session.cacheHitRate.percent)).toBe(60);
        expect(Math.round(summary.lastTurn.cacheHitRate.percent)).toBe(60);
    });

    test('has no hit rate without input traffic', () => {
        const summary = summarizeSessionTokens([user('u1')]);

        expect(summary.session.cacheHitRate.hasInput).toBe(false);
        expect(summary.session.cacheHitRate.percent).toBe(0);
        expect(summary.session.tokens.total).toBe(0);
        expect(summary.lastTurn.tokens.total).toBe(0);
    });

    test('normalises Pi reasoning, which is null, to zero', () => {
        const summary = summarizeSessionTokens([user('u1'), assistant('a1', { output: 5 })]);

        expect(summary.session.tokens.reasoning).toBe(0);
        expect(summary.session.tokens.total).toBe(5);
        expect(Number.isNaN(summary.session.tokens.total)).toBe(false);
    });

    test('falls back to the legacy tokens field when usage is absent', () => {
        const legacy = entry({
            id: 'a1',
            role: 'assistant',
            tokens: { input: 5, output: 5, cache: { read: 90, write: 0 } },
        });

        const summary = summarizeSessionTokens([user('u1'), legacy]);

        expect(summary.session.tokens.input).toBe(5);
        expect(summary.session.tokens.cacheRead).toBe(90);
        expect(summary.session.tokens.total).toBe(100);
    });

    test('treats a session without a user message as having no turn', () => {
        const summary = summarizeSessionTokens([assistant('a1', { input: 1, output: 2 })]);

        expect(summary.hasLastTurn).toBe(false);
        expect(summary.lastTurn.messageCount).toBe(0);
        expect(summary.lastTurn.tokens.total).toBe(0);
        // The session total still counts the assistant message.
        expect(summary.session.tokens.total).toBe(3);
    });

    test('ignores negative and non-finite cost values', () => {
        const withBadCost = entry({ id: 'a1', role: 'assistant', usage: { output: 1 }, cost: -5 });
        const withNaNCost = entry({ id: 'a2', role: 'assistant', usage: { output: 1 }, cost: Number.NaN });

        const summary = summarizeSessionTokens([user('u1'), withBadCost, withNaNCost]);

        expect(summary.session.tokens.cost).toBe(0);
        expect(summary.session.tokens.output).toBe(2);
    });
});
