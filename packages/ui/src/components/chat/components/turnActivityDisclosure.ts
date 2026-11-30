interface TurnActivityDisclosureInput {
    isExpanded: boolean;
    userToggled: boolean;
    wasAutoCollapsed: boolean;
    hasActivity: boolean;
    showWorkingStatus: boolean;
    hasFinalText: boolean;
    previousHadFinalText: boolean;
    hasNewActivity: boolean;
    /**
     * Keep the activity open once a turn finishes instead of auto-collapsing it.
     * A manual toggle from the user still wins, so collapsing by hand sticks.
     */
    keepExpanded?: boolean;
}

interface TurnActivityDisclosureResult {
    isExpanded: boolean;
    wasAutoCollapsed: boolean;
    resetUserToggle: boolean;
}

export const resolveTurnActivityDisclosure = ({
    isExpanded,
    userToggled,
    wasAutoCollapsed,
    hasActivity,
    showWorkingStatus,
    hasFinalText,
    previousHadFinalText,
    hasNewActivity,
    keepExpanded = false,
}: TurnActivityDisclosureInput): TurnActivityDisclosureResult => {
    if (!hasActivity) {
        return { isExpanded, wasAutoCollapsed, resetUserToggle: false };
    }

    // When activity stays open after completion there is nothing to auto-collapse,
    // so the final-output transition no longer overrides the user's choice.
    const finalOutputStarted = showWorkingStatus && hasFinalText && !previousHadFinalText;
    if (finalOutputStarted && !keepExpanded) {
        return {
            isExpanded: false,
            wasAutoCollapsed: true,
            resetUserToggle: userToggled,
        };
    }

    if (userToggled) {
        return { isExpanded, wasAutoCollapsed, resetUserToggle: false };
    }

    if (keepExpanded) {
        return { isExpanded: true, wasAutoCollapsed: false, resetUserToggle: false };
    }

    if (hasNewActivity && wasAutoCollapsed) {
        return { isExpanded: true, wasAutoCollapsed: false, resetUserToggle: false };
    }

    if (showWorkingStatus && !hasFinalText && !isExpanded) {
        return { isExpanded: true, wasAutoCollapsed, resetUserToggle: false };
    }

    if (showWorkingStatus && hasFinalText && isExpanded) {
        return { isExpanded: false, wasAutoCollapsed: true, resetUserToggle: false };
    }

    return { isExpanded, wasAutoCollapsed, resetUserToggle: false };
};

/**
 * Fork default: finished turns keep their thinking and tool calls open, so nothing
 * has to be expanded by hand. Set PI_CHAMBER_KEEP_ACTIVITY_EXPANDED=0 to restore the
 * upstream auto-collapse behaviour without touching code.
 */
export const KEEP_ACTIVITY_EXPANDED_BY_DEFAULT =
    (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
        ?.PICHAMBER_KEEP_ACTIVITY_EXPANDED !== '0';
