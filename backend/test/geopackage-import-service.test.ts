import assert from "node:assert/strict";
import test from "node:test";
import initSqlJs from "sql.js/dist/sql-asm.js";
import { AppError } from "../src/errors.js";
import { createGeoPackageImportService } from "../src/services/geopackage-import-service.js";

function uint32(value: number) {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, true);
  return bytes;
}

function float64(value: number) {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setFloat64(0, value, true);
  return bytes;
}

function concat(...parts: Uint8Array[]) {
  const size = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return bytes;
}

function polygonWkb(ring: Array<[number, number]>) {
  const points = ring.map(([lng, lat]) => concat(float64(lng), float64(lat)));
  return concat(
    Uint8Array.from([1]),
    uint32(3),
    uint32(1),
    uint32(points.length),
    ...points,
  );
}

function gpkgGeometryBlob(wkb: Uint8Array, srsId = 4326) {
  const header = Uint8Array.from([
    0x47, 0x50,
    0x00,
    0x01,
    ...uint32(srsId),
  ]);
  return concat(header, wkb);
}

async function buildSampleGeoPackage() {
  const SQL = await initSqlJs({});
  const db = new SQL.Database();
  db.run(`
    CREATE TABLE gpkg_geometry_columns (
      table_name TEXT NOT NULL,
      column_name TEXT NOT NULL
    );
    CREATE TABLE protected_areas (
      fid INTEGER PRIMARY KEY,
      geom BLOB,
      name TEXT
    );
    INSERT INTO gpkg_geometry_columns (table_name, column_name) VALUES ('protected_areas', 'geom');
  `);
  const ring: Array<[number, number]> = [
    [8.1, 50.1],
    [8.2, 50.1],
    [8.2, 50.2],
    [8.1, 50.2],
    [8.1, 50.1],
  ];
  db.run(
    "INSERT INTO protected_areas (fid, geom, name) VALUES (?, ?, ?)",
    [1, gpkgGeometryBlob(polygonWkb(ring)), "Sample reserve"],
  );
  const bytes = db.export();
  db.close();
  return bytes;
}

test("GeoPackage conversion extracts polygon features for PolygonAudit", async () => {
  const service = createGeoPackageImportService();
  const bytes = await buildSampleGeoPackage();
  const output = await service.convert({ contentBase64: Buffer.from(bytes).toString("base64") });
  assert.equal(output.featureCount, 1);
  assert.deepEqual(output.layers, ["protected_areas"]);
  assert.equal(output.geojson.type, "FeatureCollection");
  assert.equal(output.geojson.features[0]?.geometry.type, "Polygon");
  assert.equal(output.geojson.features[0]?.properties?.name, "Sample reserve");
});

test("GeoPackage conversion returns a clear error when no requested layer exists", async () => {
  const service = createGeoPackageImportService();
  const bytes = await buildSampleGeoPackage();
  await assert.rejects(
    () => service.convert({
      contentBase64: Buffer.from(bytes).toString("base64"),
      layers: ["does_not_exist"],
    }),
    (error: unknown) =>
      error instanceof AppError
      && error.code === "GPKG_LAYER_NOT_FOUND"
      && error.statusCode === 400,
  );
});
