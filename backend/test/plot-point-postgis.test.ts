import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import pg from "pg";
import { checkGeofence } from "../src/repositories/sync-repository.js";
import { establishMigrationSystemContext } from "../src/migration-context.js";

test("point migration preserves existing records and enforces geometry rules in PostGIS", {
  skip: !process.env.TEST_POSTGIS_DATABASE_URL,
  timeout: 120_000,
}, async () => {
  const pool = new pg.Pool({ connectionString: process.env.TEST_POSTGIS_DATABASE_URL, max: 1 });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await establishMigrationSystemContext(client);
    await client.query("SET LOCAL lock_timeout = '10s'");
    const snapshot = async () => {
      const rows = [];
      for (const table of ["plots", "plot_geometry_versions", "geofence_violations", "suppliers", "documents"]) {
        const result = await client.query(`
          SELECT count(*)::int AS count,
                 md5(COALESCE(string_agg(row_hash, '' ORDER BY row_hash), '')) AS digest
          FROM (SELECT md5(to_jsonb(item)::text) AS row_hash FROM ${table} item) records`);
        rows.push({ table, ...result.rows[0] });
      }
      return rows;
    };
    const before = await snapshot();
    const triggers = () => client.query(`
      SELECT tgname, tgenabled, pg_get_triggerdef(oid) AS definition
        FROM pg_trigger WHERE tgrelid = 'plots'::regclass AND NOT tgisinternal ORDER BY tgname`);
    const triggersBefore = (await triggers()).rows;
    await client.query(await readFile(new URL("../migrations/031_plot_gps_points.sql", import.meta.url), "utf8"));
    assert.deepEqual(await snapshot(), before);
    assert.deepEqual((await triggers()).rows, triggersBefore);

    const organizationId = randomUUID();
    const plotId = randomUUID();
    await client.query("INSERT INTO organizations(id, name, slug) VALUES ($1, 'Point migration test', $2)",
      [organizationId, `point-test-${organizationId}`]);
    await client.query(`
      INSERT INTO plots(id, organization_id, producer, farm_name, area_ha, polygon, captured_at, source_updated_at)
      VALUES ($1, $2, 'Test producer', 'Test farm', 4, ST_SetSRID(ST_Point(38.5, 7.5), 4326), now(), now())`,
    [plotId, organizationId]);
    assert.equal((await client.query("SELECT GeometryType(polygon) AS type FROM plots WHERE id = $1", [plotId])).rows[0].type, "POINT");

    const rejects = async (sql: string) => {
      await client.query("SAVEPOINT invalid_geometry");
      await assert.rejects(client.query(sql, [plotId]), (error: unknown) =>
        error instanceof pg.DatabaseError && error.code === "23514");
      await client.query("ROLLBACK TO SAVEPOINT invalid_geometry");
      await client.query("RELEASE SAVEPOINT invalid_geometry");
    };
    await rejects("UPDATE plots SET area_ha = 4.0001 WHERE id = $1");
    await rejects("UPDATE plots SET polygon = ST_GeomFromText('LINESTRING(38 7,39 8)',4326) WHERE id = $1");
    await client.query(`
      INSERT INTO plot_geometry_versions(organization_id, plot_id, version, polygon, area_ha, source)
      SELECT organization_id, id, revision, polygon, area_ha, 'mobile' FROM plots WHERE id = $1`, [plotId]);
    await rejects("UPDATE plot_geometry_versions SET area_ha = 4.0001 WHERE plot_id = $1");
    await client.query(`
      INSERT INTO geofences(organization_id, name, polygon)
      VALUES ($1, 'Point test boundary', ST_GeomFromText('POLYGON((38 7,39 7,39 8,38 8,38 7))',4326))`, [organizationId]);
    assert.equal((await checkGeofence(client, organizationId, { entityId: plotId },
      { type: "Point", coordinates: [38.5, 7.5] })).geofenceStatus, "inside");
    const outside = await checkGeofence(client, organizationId, { entityId: plotId },
      { type: "Point", coordinates: [100, 0] });
    assert.equal(outside.geofenceStatus, "review_required");
    assert.equal((await client.query("SELECT GeometryType(geometry) AS type FROM geofence_violations WHERE id = $1",
      [outside.violationId])).rows[0].type, "POINT");
  } finally {
    try {
      await client.query("ROLLBACK");
    } finally {
      client.release();
      await pool.end();
    }
  }
});
