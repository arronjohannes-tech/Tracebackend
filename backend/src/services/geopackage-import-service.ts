import initSqlJs from "sql.js/dist/sql-asm.js";
import { badRequest } from "../errors.js";

type GeoJsonPolygonGeometry = {
  type: "Polygon";
  coordinates: Array<Array<[number, number]>>;
};

type GeoJsonMultiPolygonGeometry = {
  type: "MultiPolygon";
  coordinates: number[][][][];
};

type GeoJsonFeatureCollection = {
  type: "FeatureCollection";
  features: Array<{
    type: "Feature";
    geometry: GeoJsonPolygonGeometry | GeoJsonMultiPolygonGeometry;
    properties: Record<string, unknown>;
  }>;
};

const gpkgEnvelopeBytes = [0, 32, 48, 48, 64] as const;
const base64Pattern = /^[A-Za-z0-9+/=]+$/;

type GeometryLayer = {
  tableName: string;
  columnName: string;
};

let sqlRuntimePromise: Promise<SqlJsStatic> | null = null;

const loadSqlRuntime = () => {
  if (!sqlRuntimePromise) sqlRuntimePromise = initSqlJs({}) as Promise<SqlJsStatic>;
  return sqlRuntimePromise;
};

const quoteIdentifier = (value: string) => `"${value.replaceAll("\"", "\"\"")}"`;

function readUint32(view: DataView, offset: number, littleEndian: boolean) {
  if (offset + 4 > view.byteLength) throw badRequest("GPKG_INVALID_GEOMETRY", "The GeoPackage geometry is incomplete.");
  return view.getUint32(offset, littleEndian);
}

function readFloat64(view: DataView, offset: number, littleEndian: boolean) {
  if (offset + 8 > view.byteLength) throw badRequest("GPKG_INVALID_GEOMETRY", "The GeoPackage geometry is incomplete.");
  return view.getFloat64(offset, littleEndian);
}

function wkbDimensions(typeCode: number) {
  const dimensionCode = Math.floor(typeCode / 1000);
  if (dimensionCode === 0) return 2;
  if (dimensionCode === 1 || dimensionCode === 2) return 3;
  if (dimensionCode === 3) return 4;
  throw badRequest("GPKG_INVALID_GEOMETRY", "Unsupported WKB dimensions in GeoPackage geometry.");
}

function parseWkbGeometryBytes(bytes: Uint8Array): GeoJsonFeatureCollection["features"][number]["geometry"] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  const parsePoint = (offset: number, littleEndian: boolean, dimensions: number) => {
    const x = readFloat64(view, offset, littleEndian);
    const y = readFloat64(view, offset + 8, littleEndian);
    const consumed = dimensions * 8;
    if (offset + consumed > view.byteLength) {
      throw badRequest("GPKG_INVALID_GEOMETRY", "The GeoPackage geometry point is incomplete.");
    }
    return { point: [x, y] as [number, number], nextOffset: offset + consumed };
  };

  const parsePolygon = (offset: number, littleEndian: boolean, dimensions: number) => {
    const ringCount = readUint32(view, offset, littleEndian);
    let cursor = offset + 4;
    const rings: Array<Array<[number, number]>> = [];
    for (let ringIndex = 0; ringIndex < ringCount; ringIndex += 1) {
      const pointCount = readUint32(view, cursor, littleEndian);
      cursor += 4;
      const ring: Array<[number, number]> = [];
      for (let pointIndex = 0; pointIndex < pointCount; pointIndex += 1) {
        const parsed = parsePoint(cursor, littleEndian, dimensions);
        ring.push(parsed.point);
        cursor = parsed.nextOffset;
      }
      rings.push(ring);
    }
    return { coordinates: rings, nextOffset: cursor };
  };

  const parseGeometryAt = (offset: number): { geometry: GeoJsonFeatureCollection["features"][number]["geometry"]; nextOffset: number } => {
    if (offset + 5 > view.byteLength) throw badRequest("GPKG_INVALID_GEOMETRY", "The GeoPackage geometry is incomplete.");
    const byteOrder = view.getUint8(offset);
    if (byteOrder !== 0 && byteOrder !== 1) {
      throw badRequest("GPKG_INVALID_GEOMETRY", "Unsupported WKB byte order in GeoPackage geometry.");
    }
    const littleEndian = byteOrder === 1;
    const fullType = readUint32(view, offset + 1, littleEndian);
    const baseType = fullType % 1000;
    const dimensions = wkbDimensions(fullType);
    let cursor = offset + 5;
    if (baseType === 3) {
      const polygon = parsePolygon(cursor, littleEndian, dimensions);
      return {
        geometry: { type: "Polygon", coordinates: polygon.coordinates },
        nextOffset: polygon.nextOffset,
      };
    }
    if (baseType === 6) {
      const polygonCount = readUint32(view, cursor, littleEndian);
      cursor += 4;
      const polygons: Array<Array<Array<[number, number]>>> = [];
      for (let index = 0; index < polygonCount; index += 1) {
        const nested = parseGeometryAt(cursor);
        if (nested.geometry.type !== "Polygon") {
          throw badRequest("GPKG_INVALID_GEOMETRY", "MultiPolygon contains a non-polygon geometry.");
        }
        polygons.push(nested.geometry.coordinates);
        cursor = nested.nextOffset;
      }
      return {
        geometry: { type: "MultiPolygon", coordinates: polygons },
        nextOffset: cursor,
      };
    }
    throw badRequest("GPKG_UNSUPPORTED_GEOMETRY", "Only Polygon and MultiPolygon geometries are supported.");
  };

  const parsed = parseGeometryAt(0);
  if (parsed.nextOffset > view.byteLength) {
    throw badRequest("GPKG_INVALID_GEOMETRY", "The GeoPackage geometry extends beyond the payload.");
  }
  return parsed.geometry;
}

function stripGeoPackageHeader(blob: Uint8Array) {
  if (blob.byteLength < 8 || blob[0] !== 0x47 || blob[1] !== 0x50) {
    throw badRequest("GPKG_INVALID_FILE", "The uploaded file is not a valid GeoPackage geometry payload.");
  }
  const flags = blob[3] ?? 0;
  const envelopeType = (flags >> 1) & 0b111;
  if (envelopeType >= gpkgEnvelopeBytes.length) {
    throw badRequest("GPKG_INVALID_GEOMETRY", "GeoPackage geometry uses an unsupported envelope type.");
  }
  if ((flags & 0b00010000) !== 0) return null;
  const envelopeBytes = gpkgEnvelopeBytes[envelopeType];
  if (envelopeBytes === undefined) {
    throw badRequest("GPKG_INVALID_GEOMETRY", "GeoPackage geometry uses an unsupported envelope type.");
  }
  const headerBytes = 8 + envelopeBytes;
  if (headerBytes >= blob.byteLength) {
    throw badRequest("GPKG_INVALID_GEOMETRY", "GeoPackage geometry payload is empty.");
  }
  return blob.subarray(headerBytes);
}

function decodeBase64Payload(payload: string) {
  const normalized = payload.replace(/\s+/g, "");
  if (!normalized || normalized.length % 4 !== 0 || !base64Pattern.test(normalized)) {
    throw badRequest("GPKG_INVALID_BASE64", "The GeoPackage payload is not valid base64.");
  }
  return Uint8Array.from(Buffer.from(normalized, "base64"));
}

function listGeometryLayers(db: Database): GeometryLayer[] {
  const result = db.exec(`
    SELECT table_name, column_name
      FROM gpkg_geometry_columns
     ORDER BY table_name
  `);
  if (!result.length) return [];
  return result[0]!.values.map((row: unknown[]) => ({
    tableName: String(row[0]),
    columnName: String(row[1]),
  }));
}

function listColumnNames(db: Database, tableName: string) {
  const statement = db.prepare(`PRAGMA table_info(${quoteIdentifier(tableName)})`);
  const columns: string[] = [];
  while (statement.step()) {
    const row = statement.getAsObject() as Record<string, unknown>;
    columns.push(String(row.name));
  }
  statement.free();
  return columns;
}

export type GeoPackageConvertInput = {
  contentBase64: string;
  layers?: string[] | undefined;
};

export function createGeoPackageImportService() {
  return {
    async convert(input: GeoPackageConvertInput) {
      const bytes = decodeBase64Payload(input.contentBase64);
      const SQL = await loadSqlRuntime();
      const db = new SQL.Database(bytes);
      try {
        const layers = listGeometryLayers(db);
        if (!layers.length) {
          throw badRequest("GPKG_NO_GEOMETRY", "The GeoPackage contains no geometry layer.");
        }
        const selectedLayers = input.layers?.length
          ? layers.filter((layer) => input.layers!.includes(layer.tableName))
          : layers;
        if (!selectedLayers.length) {
          throw badRequest("GPKG_LAYER_NOT_FOUND", "None of the requested GeoPackage layers exists.");
        }

        const features: GeoJsonFeatureCollection["features"] = [];
        for (const layer of selectedLayers) {
          const columns = listColumnNames(db, layer.tableName);
          if (!columns.includes(layer.columnName)) {
            throw badRequest("GPKG_INVALID_LAYER", `Layer ${layer.tableName} has no geometry column ${layer.columnName}.`);
          }
          const projectedColumns = columns.map((column) => quoteIdentifier(column)).join(", ");
          const statement = db.prepare(`SELECT ${projectedColumns} FROM ${quoteIdentifier(layer.tableName)}`);
          while (statement.step()) {
            const row = statement.getAsObject() as Record<string, unknown>;
            const blob = row[layer.columnName];
            if (!(blob instanceof Uint8Array)) continue;
            const wkb = stripGeoPackageHeader(blob);
            if (!wkb) continue;
            const geometry = parseWkbGeometryBytes(wkb);
            const properties: Record<string, unknown> = { layer: layer.tableName };
            for (const column of columns) {
              if (column === layer.columnName) continue;
              properties[column] = row[column] ?? null;
            }
            features.push({
              type: "Feature",
              geometry,
              properties,
            });
          }
          statement.free();
        }
        if (!features.length) {
          throw badRequest("GPKG_NO_POLYGONS", "The selected GeoPackage layers contain no polygon geometry.");
        }
        return {
          geojson: {
            type: "FeatureCollection",
            features,
          } satisfies GeoJsonFeatureCollection,
          layers: selectedLayers.map((layer) => layer.tableName),
          featureCount: features.length,
        };
      } finally {
        db.close();
      }
    },
  };
}
type SqlJsStatic = {
  Database: new (data?: Uint8Array) => Database;
};

type Statement = {
  step: () => boolean;
  getAsObject: () => Record<string, unknown>;
  free: () => void;
};

type QueryResult = {
  values: unknown[][];
};

type Database = {
  exec: (sql: string) => QueryResult[];
  prepare: (sql: string) => Statement;
  close: () => void;
};

