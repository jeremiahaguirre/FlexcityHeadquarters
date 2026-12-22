/**
 * What strangers type into a public form, made safe to store before anything is looked up. The
 * program sign-up form must answer the same whether or not the child is enrolled (SEC-27), and the
 * two cases are stored in different columns: a value one of them refuses would tell them apart.
 */
import { z } from 'zod';
import type { Tx } from './db.js';

/**
 * Text as stored: without halves of a surrogate pair (JSON can carry "\ud800", which a JSON column
 * refuses and a text column silently changes), and with each control character (NUL, which no
 * column takes, tabs, line breaks) as a space.
 */
export const cleanText = (s: string) => s.replace(/\p{Cs}/gu, '').replace(/\p{Cc}/gu, ' ').trim();

/** One line of typed text, cleaned first, so its length is checked on what is kept. */
export const formText = (min: number, max: number) => z.string().transform(cleanText).pipe(z.string().min(min).max(max));

/** A birth date that exists: "2020-02-31" would be read as March 2, so no longer the date it is compared as. */
export const birthDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((s) => {
  const d = new Date(`${s}T00:00:00Z`);
  return s >= '1900-01-01' && !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}, 'Check the birth date.');

/**
 * The form as PostgreSQL gives it back from its strictest type for text, JSON: a value it can't
 * hold fails here, before the child is looked up, so the same way for everyone. What comes back fits
 * the text and the JSON columns alike. Nothing is kept: a stranger's details aren't stored twice.
 */
export async function asStored<T extends object>(tx: Tx, form: T): Promise<T> {
  const [row] = await tx.$queryRaw<Array<{ form: string }>>`SELECT (${JSON.stringify(form)}::jsonb)::text AS "form"`;
  return JSON.parse(row!.form) as T;
}
