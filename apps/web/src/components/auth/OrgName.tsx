'use client';

import { useTranslation } from 'react-i18next';
import { DEMO } from '@/lib/demo';
import { localizedOrgName } from '@/lib/demoFrench';

/** An organization's name; the demo's sample city follows the language on screen. */
export function OrgName({ name }: { name: string }) {
  const { i18n } = useTranslation();
  return <>{DEMO ? localizedOrgName(name, i18n.language) : name}</>;
}
