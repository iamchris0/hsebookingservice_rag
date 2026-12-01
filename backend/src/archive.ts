// Course offers go to the archive by themselves once their last module is over.
//
// Module end dates (day and month) within an academic year:
//   1 — 31 October, 2 — 31 December (same calendar year as the start of the academic year),
//   3 — 31 March,   4 — 20 June     (the next calendar year).
// An offer belongs to the academic year it was created in. The year switches on 1 July,
// after module 4 is over, so an offer created in summer is already for the coming year.
// With several modules the last one counts; an offer without modules never expires.
// The offer stays open through its end date and is archived from the next day (Moscow time).

type QueryClient = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export const MODULE_ENDS: Record<number, { month: number; day: number; nextYear: boolean }> = {
  1: { month: 10, day: 31, nextYear: false },
  2: { month: 12, day: 31, nextYear: false },
  3: { month: 3, day: 31, nextYear: true },
  4: { month: 6, day: 20, nextYear: true },
};
const ACADEMIC_YEAR_STARTS_MONTH = 7;
const TZ = "Europe/Moscow";

// Postgres arrays are indexed from 1, like the module numbers: (months)[3] is module 3's month
const modules = [1, 2, 3, 4];
const pgArray = (values: (number | boolean)[]) => `ARRAY[${values.join(",")}]`;
const months = pgArray(modules.map((m) => MODULE_ENDS[m]!.month));
const days = pgArray(modules.map((m) => MODULE_ENDS[m]!.day));
const nextYear = pgArray(modules.map((m) => MODULE_ENDS[m]!.nextYear));

/** SQL expression: the date an offer's last module ends (NULL when it has no modules). `co` is the offer alias. */
export function offerEndsOnSql(co = "co") {
  const created = `(${co}.created_at AT TIME ZONE '${TZ}')`;
  const startYear = `(EXTRACT(year FROM ${created})::int - CASE WHEN EXTRACT(month FROM ${created}) < ${ACADEMIC_YEAR_STARTS_MONTH} THEN 1 ELSE 0 END)`;
  return `(SELECT make_date(
      ${startYear} + CASE WHEN (${nextYear})[lm.n] THEN 1 ELSE 0 END,
      (${months})[lm.n], (${days})[lm.n])
    FROM (SELECT max(m.number) AS n
          FROM dc_new.course_offer_modules com JOIN dc_new.modules m ON m.id = com.module_id
          WHERE com.offer_id = ${co}.id) lm)`;
}

/** Today in Moscow, as SQL. */
export const TODAY_SQL = `(now() AT TIME ZONE '${TZ}')::date`;

/**
 * Archives every open offer whose last module is over. Returns the archived offer ids.
 * `today` (YYYY-MM-DD) is for tests; by default it's today in Moscow.
 */
export async function archiveFinishedOffers(client: QueryClient, today: string | null = null): Promise<number[]> {
  const { rows } = await client.query(
    `UPDATE dc_new.course_offers co
        SET status = 'archived', updated_at = now()
      WHERE co.status = 'open'
        AND ${offerEndsOnSql("co")} < COALESCE($1::date, ${TODAY_SQL})
      RETURNING co.id`,
    [today]
  );
  return rows.map((r) => Number(r.id));
}
