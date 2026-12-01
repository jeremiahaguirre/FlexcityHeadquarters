/**
 * Front-desk money rules (SEC-28): the person who took a payment doesn't also give it back, every
 * refund has a reason, and a sale that brings in no money now (complimentary, or on account) needs
 * someone who manages the price list.
 */
import type { AuthContext } from '../../auth/middleware.js';
import { HttpError } from '../../lib/errors.js';

/** Refused to someone without `fees.manage`: front desk alone can't give a sale away or defer it. */
export function assertMayTake(a: Pick<AuthContext, 'permissions'>, paymentMethod: string) {
  if ((paymentMethod === 'COMPLIMENTARY' || paymentMethod === 'ON_ACCOUNT') && !a.permissions.has('fees.manage')) {
    throw new HttpError(403, 'COMP_NEEDS_SUPERVISOR', 'A complimentary or on-account sale needs someone who manages the price list.');
  }
}

/** The person who rang a sale up doesn't refund it: someone else does, with the reason. */
export function assertNotOwnSale(a: Pick<AuthContext, 'userId'>, soldById: string) {
  if (soldById === a.userId) throw new HttpError(403, 'SELF_REFUND', 'Someone else has to refund a sale you rang up.');
}
