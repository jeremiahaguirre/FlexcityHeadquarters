/**
 * What the announcements list shows. On Today it is one card among many, so it shows only when there
 * is something to read. On the Announcements page it is the whole page (notifications open it), so it
 * always says something: loading, an error with a retry, "nothing yet", or the list.
 */
export type AnnouncementsView = 'hidden' | 'loading' | 'error' | 'empty' | 'list';

export function announcementsView({ all, loaded, error, shown }: { all: boolean; loaded: boolean; error: boolean; shown: number }): AnnouncementsView {
  if (shown > 0) return 'list';
  if (!all) return 'hidden';
  if (error) return 'error';
  return loaded ? 'empty' : 'loading';
}
