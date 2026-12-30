// The dashboard's getting-started checklist for new companies. Each step is
// worked out from real data, so it ticks itself off as the company uses the
// app — nothing to keep in sync by hand.

export const ONBOARDING_STEPS = ["client", "worker", "job", "clockIn", "invoice"] as const;
export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];

export interface OnboardingChecklist {
    steps: { id: OnboardingStep; done: boolean }[];
    doneCount: number;
    total: number;
    complete: boolean;
    hidden: boolean;
    /** Whether the dashboard should show it at all. */
    show: boolean;
}

export function buildOnboardingChecklist(
    done: Partial<Record<OnboardingStep, boolean>>,
    hiddenAt: Date | null | undefined,
): OnboardingChecklist {
    const steps = ONBOARDING_STEPS.map(id => ({ id, done: !!done[id] }));
    const doneCount = steps.filter(s => s.done).length;
    const complete = doneCount === steps.length;
    const hidden = !!hiddenAt;
    return { steps, doneCount, total: steps.length, complete, hidden, show: !complete && !hidden };
}
