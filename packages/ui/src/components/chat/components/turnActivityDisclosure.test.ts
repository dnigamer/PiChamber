import { describe, expect, test } from 'bun:test';

import { resolveTurnActivityDisclosure } from './turnActivityDisclosure';

describe('resolveTurnActivityDisclosure', () => {
    test('collapses when final output starts even after a manual disclosure change', () => {
        expect(resolveTurnActivityDisclosure({
            isExpanded: true,
            userToggled: true,
            wasAutoCollapsed: false,
            hasActivity: true,
            showWorkingStatus: true,
            hasFinalText: true,
            previousHadFinalText: false,
            hasNewActivity: false,
        })).toEqual({
            isExpanded: false,
            wasAutoCollapsed: true,
            resetUserToggle: true,
        });
    });

    test('reopens for later activity after an automatic final-output collapse', () => {
        expect(resolveTurnActivityDisclosure({
            isExpanded: false,
            userToggled: false,
            wasAutoCollapsed: true,
            hasActivity: true,
            showWorkingStatus: true,
            hasFinalText: false,
            previousHadFinalText: true,
            hasNewActivity: true,
        })).toEqual({
            isExpanded: true,
            wasAutoCollapsed: false,
            resetUserToggle: false,
        });
    });

    test('preserves a manual reopen after final output has already started', () => {
        expect(resolveTurnActivityDisclosure({
            isExpanded: true,
            userToggled: true,
            wasAutoCollapsed: true,
            hasActivity: true,
            showWorkingStatus: true,
            hasFinalText: true,
            previousHadFinalText: true,
            hasNewActivity: false,
        }).isExpanded).toBe(true);
    });

    test('keeps activity expanded when final output starts if keepExpanded is set', () => {
        expect(resolveTurnActivityDisclosure({
            isExpanded: true,
            userToggled: false,
            wasAutoCollapsed: false,
            hasActivity: true,
            showWorkingStatus: true,
            hasFinalText: true,
            previousHadFinalText: false,
            hasNewActivity: false,
            keepExpanded: true,
        })).toEqual({
            isExpanded: true,
            wasAutoCollapsed: false,
            resetUserToggle: false,
        });
    });

    test('does not collapse a finished turn when keepExpanded is set', () => {
        expect(resolveTurnActivityDisclosure({
            isExpanded: true,
            userToggled: false,
            wasAutoCollapsed: false,
            hasActivity: true,
            showWorkingStatus: true,
            hasFinalText: true,
            previousHadFinalText: true,
            hasNewActivity: false,
            keepExpanded: true,
        }).isExpanded).toBe(true);
    });

    test('still allows a manual collapse when keepExpanded is set', () => {
        expect(resolveTurnActivityDisclosure({
            isExpanded: false,
            userToggled: true,
            wasAutoCollapsed: false,
            hasActivity: true,
            showWorkingStatus: true,
            hasFinalText: true,
            previousHadFinalText: true,
            hasNewActivity: false,
            keepExpanded: true,
        })).toEqual({
            isExpanded: false,
            wasAutoCollapsed: false,
            resetUserToggle: false,
        });
    });
});
