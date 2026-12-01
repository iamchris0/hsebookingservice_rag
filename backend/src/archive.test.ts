// Auto-archive of finished courses against a real Postgres.
// Run: TEST_DATABASE_URL=postgres://… pnpm test   (the database is wiped: use a throwaway one)
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { archiveFinishedOffers, offerEndsOnSql } from "./archive.js";

const url = process.env.TEST_DATABASE_URL;
const client = new pg.Client({ connectionString: url });

async function offer(createdAt: string, modules: number[], status = "open"): Promise<number> {
  const { rows } = await client.query(
    `INSERT INTO dc_new.course_offers (teacher_id, program_id, discipline_id, total_groups, status, created_at)
     VALUES (1, 1, 1, 2, $1, $2) RETURNING id`, [status, createdAt]);
  const id = Number(rows[0].id);
  // link by module number, not id: the ids are deliberately out of order below
  for (const n of modules) {
    await client.query(
      `INSERT INTO dc_new.course_offer_modules (offer_id, module_id) SELECT $1, id FROM dc_new.modules WHERE number = $2`, [id, n]);
  }
  return id;
}

async function endsOn(id: number): Promise<string | null> {
  const { rows } = await client.query(`SELECT to_char(${offerEndsOnSql("co")}, 'YYYY-MM-DD') AS d FROM dc_new.course_offers co WHERE co.id = $1`, [id]);
  return rows[0].d;
}

async function statusOf(id: number): Promise<string> {
  return (await client.query("SELECT status FROM dc_new.course_offers WHERE id = $1", [id])).rows[0].status;
}

describe("archive of finished courses", { skip: !url && "TEST_DATABASE_URL is not set" }, () => {
  before(async () => {
    await client.connect();
    await client.query("DROP SCHEMA IF EXISTS dc_new CASCADE");
    for (const f of ["01_schema.sql", "02_tables.sql"]) {
      await client.query(await readFile(new URL(`../../deploy/db/init/${f}`, import.meta.url), "utf8"));
    }
    await client.query(`
      INSERT INTO dc_new.users (id, email, password_hash, first_name, last_name, role) VALUES (1, 't@x', '-', 'T', 'T', 'teacher');
      INSERT INTO dc_new.faculties (id, name) VALUES (1, 'F');
      INSERT INTO dc_new.programs (id, faculty_id, name) VALUES (1, 1, 'P');
      INSERT INTO dc_new.disciplines (id, name) VALUES (1, 'D');
      INSERT INTO dc_new.modules (id, number) VALUES (1, 4), (2, 3), (3, 2), (4, 1);`);
  });
  beforeEach(() => client.query("TRUNCATE dc_new.course_offers CASCADE"));
  after(() => client.end());

  test("end date is the end of the last module in the offer's academic year", async () => {
    const cases: [string, number[], string | null][] = [
      ["2026-10-10T12:00:00+03:00", [1], "2026-10-31"],
      ["2026-10-10T12:00:00+03:00", [1, 2], "2026-12-31"],
      ["2026-10-10T12:00:00+03:00", [2, 3], "2027-03-31"],
      ["2026-10-10T12:00:00+03:00", [3, 4], "2027-06-20"],
      ["2026-10-10T12:00:00+03:00", [1, 2, 4], "2027-06-20"],
      ["2027-02-15T12:00:00+03:00", [3], "2027-03-31"], // spring: still the 2026/27 year
      ["2027-07-15T12:00:00+03:00", [1], "2027-10-31"], // summer: already the 2027/28 year
      ["2026-06-30T23:30:00Z", [1], "2026-10-31"], //       1 July in Moscow → the new year
      ["2026-10-10T12:00:00+03:00", [], null], //           no modules → never ends
    ];
    for (const [createdAt, modules, expected] of cases) {
      assert.equal(await endsOn(await offer(createdAt, modules)), expected, `${createdAt} ${modules}`);
    }
  });

  test("an offer stays open through its end date and is archived the next day", async () => {
    const m1 = await offer("2026-10-10T12:00:00+03:00", [1]);
    const m12 = await offer("2026-10-10T12:00:00+03:00", [1, 2]);

    assert.deepEqual(await archiveFinishedOffers(client, "2026-10-31"), []);
    assert.deepEqual(await archiveFinishedOffers(client, "2026-11-01"), [m1]);
    assert.equal(await statusOf(m1), "archived");
    assert.equal(await statusOf(m12), "open");

    assert.deepEqual(await archiveFinishedOffers(client, "2026-12-31"), []);
    assert.deepEqual(await archiveFinishedOffers(client, "2027-01-01"), [m12]);
  });

  test("only open offers change; offers without modules stay; bookings are untouched", async () => {
    const closed = await offer("2026-10-10T12:00:00+03:00", [1], "closed");
    const none = await offer("2026-10-10T12:00:00+03:00", []);
    const booked = await offer("2026-10-10T12:00:00+03:00", [1]);
    await client.query(`INSERT INTO dc_new.users (id, email, password_hash, first_name, last_name, role)
                        VALUES (2, 's@x', '-', 'S', 'S', 'student') ON CONFLICT DO NOTHING`);
    await client.query(`INSERT INTO dc_new.bookings (offer_id, student_id, payment_type, status, created_by_teacher_id)
                        VALUES ($1, 2, 'money', 'active', 1)`, [booked]);

    assert.deepEqual(await archiveFinishedOffers(client, "2030-01-01"), [booked]);
    assert.equal(await statusOf(closed), "closed");
    assert.equal(await statusOf(none), "open");
    const { rows } = await client.query("SELECT status FROM dc_new.bookings WHERE offer_id = $1", [booked]);
    assert.equal(rows[0].status, "active");
  });

  test("without a date it uses today in Moscow", async () => {
    const past = await offer("2020-10-10T12:00:00+03:00", [4]);
    const future = await offer(new Date().toISOString(), [4]);
    assert.deepEqual(await archiveFinishedOffers(client), [past]);
    assert.equal(await statusOf(future), "open");
  });
});
