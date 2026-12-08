import { describe, expect, test } from 'bun:test';

import { materializeOpenDraftSession } from './session-ui-draft-helpers';
import type { NewSessionDraftState } from './session-ui-types';

const openDraft = (
  overrides: Partial<NewSessionDraftState> = {}
): NewSessionDraftState => ({
  id: null,
  open: true,
  directoryOverride: '/workspace/proj-1',
  branchIntent: null,
  worktreeIntent: null,
  parentID: null,
  ...overrides,
});

const createTitleFor = async (
  draft: NewSessionDraftState,
  initialPrompt?: string
): Promise<string | undefined> => {
  const createTitles: Array<string | undefined> = [];
  const created = await materializeOpenDraftSession(
    { providerID: 'provider', modelID: 'model', initialPrompt, draftSnapshot: draft },
    {
      getState: () => ({
        newSessionDraft: draft,
        // Another session is open, so materializing keeps the new one hidden.
        currentSessionId: 'session-other',
        createSession: async (title) => {
          createTitles.push(title);
          return { id: 'session-new', directory: '/workspace/proj-1' };
        },
        setCurrentSession: () => undefined,
      }),
    }
  );

  expect(created?.sessionId).toBe('session-new');
  expect(createTitles).toHaveLength(1);
  return createTitles[0];
};

describe('materializeOpenDraftSession session title', () => {
  test('creates a session with the title the user typed', async () => {
    const title = await createTitleFor(
      openDraft({ title: 'Payroll' }),
      'ooh what is showing on this one'
    );

    expect(title).toBe('Payroll');
  });

  test('creates a session without a title when only the prompt is known', async () => {
    const title = await createTitleFor(
      openDraft(),
      'ooh what is showing on this one'
    );

    // Unnamed, not an empty name: a generated title replaces the derived one.
    expect(title).toBeUndefined();
  });

  test('still creates without a title for a slash-prefixed prompt', async () => {
    const title = await createTitleFor(openDraft(), '/balance');

    expect(title).toBeUndefined();
  });
});
