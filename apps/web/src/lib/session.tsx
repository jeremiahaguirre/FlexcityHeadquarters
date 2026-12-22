'use client';

import { usePathname, useRouter } from 'next/navigation';
import { type ReactNode, createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { SessionTimeout } from '@/components/auth/SessionTimeout';
import { ApiError, CONSENT_EVENT, SIGNED_OUT_EVENT, api, clearCached, logout } from './api';
import { setTimeFormat } from './format';
import { LOCALE_COOKIE } from './i18n';

export interface Me {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  phone: string | null;
  locale: 'en-CA' | 'fr-CA';
  /** The city's clock: "auto" (the language's usual style), "12h" or "24h". */
  timeFormat?: 'auto' | '12h' | '24h';
  roles: string[];
  customRoles?: Array<{ id: string; name: string; nameFr: string | null }>;
  permissions: string[];
  /** The organization's feature switches (seniority, text alerts…). */
  features?: Record<string, boolean>;
  /** Menu items the city hid for this person's roles (Dev console). */
  hiddenMenu?: string[];
  /** The organization requires a passkey for this account and this session hasn't used one. */
  mfaRequired?: boolean;
  /** This person hasn't signed the current information and consent agreement. */
  consentRequired?: boolean;
  /** Limited to some departments, positions or facilities (whole-organization screens are hidden). */
  scoped?: boolean;
  /** The words for the built-in roles: the organization's profile and its own names (lib/vocabulary.ts). */
  vocabulary?: import('./vocabulary').Vocabulary;
  /** For whoever handles billing: screens their plan doesn't include yet, and the add-on that unlocks each. */
  lockedMenu?: Array<{ href: string; key: string; group: 'mine' | 'deck' | 'manage' | 'union'; addOn: 'hr' | 'ops' | 'union' }>;
  billing?: { stage: 'unbilled' | 'trial' | 'ok' | 'overdue' | 'suspended'; overdueSince: string | null; suspendsOn: string | null; trialEndsAt: string | null; canPay: boolean };
  /** An FH support visit (read-only, with the organization's consent). */
  support?: { admin: string; level: 'SETUP' | 'FULL'; endsAt: string };
  /** The organization is closed (offboarded): only the data export is open. */
  closed?: { exportUntil: string | null };
  employmentStatus: string;
  positions: Array<{ id: string; name: string; nameFr: string | null }>;
  certifications: Array<{ id: string; certification: { id: string; name: string; nameFr: string | null }; issueDate: string; expiryDate: string | null; verified: boolean }>;
}

interface SessionValue {
  me: Me | null;
  can: (permission: string) => boolean;
  reload: () => Promise<void>;
  signOut: () => Promise<void>;
}

const Ctx = createContext<SessionValue>({ me: null, can: () => false, reload: async () => undefined, signOut: async () => undefined });

/** Loads the signed-in person once for every app screen; sends anyone signed out to /login. */
export function SessionProvider({ children, fallback }: { children: ReactNode; fallback: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  const router = useRouter();
  const pathname = usePathname();
  const { i18n } = useTranslation();
  // Already on the way to the sign-in page, with the reason.
  const leaving = useRef(false);

  const reload = useCallback(async () => {
    try {
      const m = await api<Me>('/api/me');
      setTimeFormat(m.timeFormat);
      setMe(m);
      // Use the person's own language unless they picked one on this device.
      const chosen = document.cookie.includes(`${LOCALE_COOKIE}=`);
      if (!chosen && m.locale !== i18n.language) {
        document.documentElement.lang = m.locale;
        void i18n.changeLanguage(m.locale);
      }
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 401)) throw e;
      if (!leaving.current) router.replace(`/login?next=${encodeURIComponent(pathname)}`);
    }
  }, [i18n, pathname, router]);

  useEffect(() => {
    void reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // The server asks for the agreement (a new version came out mid-session): show it.
  useEffect(() => {
    const again = () => void reload();
    window.addEventListener(CONSENT_EVENT, again);
    return () => window.removeEventListener(CONSENT_EVENT, again);
  }, [reload]);
  // Signed out by the API (not used for a while, the longest sign-in allowed, or ended elsewhere). This
  // device keeps its notifications and quick punch: only signing out by hand gives those up.
  useEffect(() => {
    const over = (e: Event) => {
      // Several requests can hear it at once; the first one carries the reason.
      if (leaving.current) return;
      leaving.current = true;
      const why = (e as CustomEvent<string | null>).detail;
      void clearCached();
      router.replace(`/login?next=${encodeURIComponent(pathname)}${why ? `&ended=${why}` : ''}`);
    };
    window.addEventListener(SIGNED_OUT_EVENT, over);
    return () => window.removeEventListener(SIGNED_OUT_EVENT, over);
  }, [pathname, router]);
  // This device's push subscription follows whoever is signed in.
  const meId = me?.id;
  useEffect(() => {
    if (meId) void import('./device').then((d) => d.syncPush());
  }, [meId]);
  // …and quick punch on the sign-in page (once fully signed in; the API decides who has anything to open there).
  const quick = !!me && !me.mfaRequired && !me.support && !me.closed;
  useEffect(() => {
    if (meId && quick) void import('./quick').then((q) => q.rememberDevice());
    // Attendance they took before a sign-out, whichever page they open now.
    if (meId && quick) void import('./offlineAttendance').then((o) => o.syncQueue(meId));
  }, [meId, quick]);

  const value: SessionValue = {
    me,
    can: (p) => !!me?.permissions.includes(p),
    reload,
    signOut: async () => {
      await logout();
      router.replace('/login');
    },
  };
  return (
    <Ctx.Provider value={value}>
      {me ? children : fallback}
      {me && !me.support ? <SessionTimeout /> : null}
    </Ctx.Provider>
  );
}

export const useSession = () => useContext(Ctx);
