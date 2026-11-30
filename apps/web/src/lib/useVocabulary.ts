'use client';
/** The vocabulary hook (lib/vocabulary.ts holds the pure word choices, which tests import without React). */
import { useTranslation } from 'react-i18next';
import { useSession } from './session';
import { groupLabel, roleLabel } from './vocabulary';

/** The signed-in organization's role and group names. */
export function useVocabulary() {
  const { t, i18n } = useTranslation();
  const { me } = useSession();
  const vocab = me?.vocabulary ?? null;
  return { role: (r: string) => roleLabel(t, i18n.language, vocab, r), group: (g: string) => groupLabel(t, vocab, g), vocabulary: vocab };
}
