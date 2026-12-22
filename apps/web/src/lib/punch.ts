export interface MyShift { id: string; facilityId: string; positionId: string; localStartsAt: string; localEndsAt: string; startsAt: string; endsAt: string; facility: { name: string }; position: { name: string; nameFr: string | null } }

const EARLY_MS = 30 * 60_000; // clock in up to 30 minutes before a shift

/** The shift to clock in for right now: underway, or starting within 30 minutes. */
export function currentShift(shifts: MyShift[], now: number): MyShift | null {
  return shifts.find((s) => Date.parse(s.startsAt) - EARLY_MS <= now && now < Date.parse(s.endsAt)) ?? null;
}

/** A punch longer than this is probably a missed clock-out: the timeclock and approvals flag it to check. */
export const LONG_PUNCH_HOURS = 16;

type Loc = { lat: number; lon: number; accuracyM: number | null } | null;

/** One position fix at the moment of punching; never watched or tracked. */
export function locate(): Promise<Loc> {
  return new Promise((resolve) => {
    if (!('geolocation' in navigator)) return resolve(null);
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ lat: p.coords.latitude, lon: p.coords.longitude, accuracyM: Math.round(p.coords.accuracy) }),
      () => resolve(null),
      { enableHighAccuracy: true, timeout: 10_000, maximumAge: 30_000 },
    );
  });
}
