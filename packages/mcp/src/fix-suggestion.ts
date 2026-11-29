import type { PublicEvent } from './evidence';

export interface LocatorFixSuggestion {
  status: 'human_review_required';
  autoApply: false;
  eventId: string;
  testFile?: string;
  test?: string;
  originalSelector: string;
  suggestedLocator: string;
  guidance: string;
}

export function createLocatorFixSuggestion(
  event: PublicEvent | undefined
): LocatorFixSuggestion | undefined {
  if (
    !event ||
    event.outcome !== 'healed' ||
    !event.originalSelector ||
    !event.acceptedLocator
  ) {
    return undefined;
  }

  return {
    status: 'human_review_required',
    autoApply: false,
    eventId: event.id,
    ...(event.testFile ? { testFile: event.testFile } : {}),
    ...(event.test ? { test: event.test } : {}),
    originalSelector: event.originalSelector,
    suggestedLocator: event.acceptedLocator,
    guidance:
      'Review the suggested locator in the test source, update it manually if appropriate, keep all assertions unchanged, then rerun the test and suite.',
  };
}
