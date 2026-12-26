import type { ReviewItem } from './review';

// Router state accepted by the home page
export interface HomeLocationState {
  showLogin?: boolean;
  // Path to return to after signing in
  from?: string;
  // Message shown when a role-gated page redirected here
  accessDenied?: string;
}

// Router state accepted by the rating page
export interface RatingPageState {
  // Any character-like object; normalized with normalizeCharacter
  character?: unknown;
  editReviewData?: ReviewItem;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

// Only same-origin absolute paths are accepted as redirect targets (reject "//" and "/\")
export function isSafeRedirectPath(value: unknown): value is string {
  return typeof value === 'string' && /^\/(?![/\\])/.test(value);
}

export function readHomeState(state: unknown): HomeLocationState {
  if (!isRecord(state)) return {};
  return {
    showLogin: state.showLogin === true,
    from: isSafeRedirectPath(state.from) ? state.from : undefined,
    accessDenied: typeof state.accessDenied === 'string' ? state.accessDenied : undefined,
  };
}

export function readRatingPageState(state: unknown): RatingPageState {
  if (!isRecord(state)) return {};
  const edit = state.editReviewData;
  return {
    character: state.character,
    editReviewData:
      isRecord(edit) && typeof edit.id === 'string' && typeof edit.rating === 'number'
        ? (edit as unknown as ReviewItem)
        : undefined,
  };
}
