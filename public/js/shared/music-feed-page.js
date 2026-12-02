export const MAX_MUSIC_HOME_PAGE = 50;
export const PERSONALIZED_PAGE_SIZE = 12;

export function feedPageOptions(action, page) {
  return { page, limit: action === 'personalized' ? PERSONALIZED_PAGE_SIZE : 100, refresh: true };
}
