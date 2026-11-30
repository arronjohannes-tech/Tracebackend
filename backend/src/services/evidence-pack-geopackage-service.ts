import { z } from "zod";
import type { Pool, PoolClient } from "pg";
import type { AppConfig } from "../config.js";
import type { AuthContext } from "../types.js";
import type { AuditContext } from "../audit.js";
import { writeAudit } from "../audit.js";
import { badRequest, AppError } from "../errors.js";
import { decryptSecret, encryptSecret } from "../security.js";
import { queryMany, queryOne, withContext } from "../db.js";
import { createGeoPackageImportService, type GeoPackageConvertInput } from "./geopackage-import-service.js";

const configUpdateSchema = z.object({
  enabled: z.boolean(),
  sourceEndpoint: z.string().trim().url().max(800).nullable().default(null),
  sourceApiKey: z.string().trim().max(4096).nullable().optional(),
  sourceApiKeyHeader: z.string().trim().min(1).max(120).default("Authorization"),
  sourceApiKeyPrefix: z.string().max(80).default("Bearer "),
  layers: z.array(z.string().trim().min(1).max(120)).max(50).default([]),
});

const importPayloadSchema = z.object({
  fileName: z.string().trim().min(1).max(200).optional(),
  contentBase64: z.string().trim().min(1).max(20_000_000),
  layers: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
});

const endpointMaxBytes = 20 * 1024 * 1024;
const allowedHeaderPattern = /^[A-Za-z0-9-]+$/;
const defaultLayers = ["waldschutzgebiete", "naturschutzgebiete"];

type StoredAdminConfig = {
  enabled: boolean;
  source_endpoint: string | null;
  source_api_key_ciphertext: string | null;
  source_api_key_header: string;
  source_api_key_prefix: string;
  layers: string[] | null;
  updated_at: string;
};

type ImportOptions = {
  source: "upload" | "endpoint";
  sourceEndpoint: string | null;
  sourceFileName: string | null;
  importedBy: string;
};

type GeoJsonFeature = {
  type: "Feature";
  geometry: { type: "Polygon"; coordinates: number[][][] } | { type: "MultiPolygon"; coordinates: number[][][][] };
  properties: Record<string, unknown>;
};

function uniqueLayers(input: string[] | undefined) {
  const cleaned = (input ?? []).map((value) => value.trim()).filter(Boolean);
  return [...new Set(cleaned)];
}

function mapConfig(row: StoredAdminConfig | null) {
  const layers = row?.layers?.length ? row.layers : defaultLayers;
  return {
    enabled: row?.enabled ?? false,
    sourceEndpoint: row?.source_endpoint ?? null,
    hasSourceApiKey: Boolean(row?.source_api_key_ciphertext),
    sourceApiKeyHeader: row?.source_api_key_header ?? "Authorization",
    sourceApiKeyPrefix: row?.source_api_key_prefix ?? "Bearer ",
    layers,
    updatedAt: row?.updated_at ?? null,
  };
}

function toMultiPolygonGeometry(geometry: GeoJsonFeature["geometry"]) {
  return geometry.type === "Polygon"
    ? { type: "MultiPolygon", coordinates: [geometry.coordinates] }
    : geometry;
}

async function storeImport(
  client: PoolClient,
  organizationId: string,
  layers: string[],
  features: GeoJsonFeature[],
  options: ImportOptions,
) {
  const imported = await queryOne<{ id: string; imported_at: string }>(client, `
    INSERT INTO evidence_pack_geopackage_imports(
      organization_id, source, source_endpoint, source_file_name,
      layer_names, feature_count, imported_by
    ) VALUES ($1, $2, $3, $4, $5::text[], $6, $7)
    RETURNING id, imported_at
  `, [
    organizationId,
    options.source,
    options.sourceEndpoint,
    options.sourceFileName,
    layers,
    features.length,
    options.importedBy,
  ]);
  if (!imported) throw new AppError(500, "IMPORT_PERSIST_FAILED", "GeoPackage import could not be stored.");

  let index = 0;
  for (const feature of features) {
    const layerName = String(feature.properties.layer ?? "default");
    const geometry = toMultiPolygonGeometry(feature.geometry);
    await client.query(`
      INSERT INTO evidence_pack_geopackage_features(
        organization_id, import_id, layer_name, feature_index, geometry, properties
      ) VALUES (
        $1, $2, $3, $4,
        ST_SetSRID(ST_Multi(ST_GeomFromGeoJSON($5)), 4326),
        $6::jsonb
      )
    `, [
      organizationId,
      imported.id,
      layerName,
      index,
      JSON.stringify(geometry),
      JSON.stringify(feature.properties ?? {}),
    ]);
    index += 1;
  }
  return { importId: imported.id, importedAt: imported.imported_at, featureCount: features.length, layers };
}

async function readAdminConfig(pool: Pool, auth: AuthContext, organizationId: string) {
  return withContext(pool, auth, (client) => queryOne<StoredAdminConfig>(client, `
    SELECT enabled, source_endpoint, source_api_key_ciphertext, source_api_key_header,
           source_api_key_prefix, layers, updated_at
      FROM organization_evidence_pack_geopackage_config
     WHERE organization_id = $1
  `, [organizationId]));
}

export function createEvidencePackGeoPackageService(pool: Pool, config: AppConfig) {
  const geopackage = createGeoPackageImportService();

  return {
    configUpdateSchema,
    importPayloadSchema,
    async getConfig(auth: AuthContext, organizationId: string) {
      const row = await readAdminConfig(pool, auth, organizationId);
      return mapConfig(row);
    },
    async updateConfig(auth: AuthContext, request: AuditContext, organizationId: string, payload: unknown) {
      const body = configUpdateSchema.parse(payload);
      if (body.sourceEndpoint && !body.sourceEndpoint.toLowerCase().startsWith("https://")) {
        throw badRequest("EVIDENCE_PACK_GPKG_INVALID_ENDPOINT", "The endpoint must use HTTPS.");
      }
      if (!allowedHeaderPattern.test(body.sourceApiKeyHeader)) {
        throw badRequest("EVIDENCE_PACK_GPKG_INVALID_HEADER", "The API key header contains invalid characters.");
      }
      const layers = uniqueLayers(body.layers);
      const apiKeyCiphertext =
        body.sourceApiKey === undefined
          ? undefined
          : body.sourceApiKey === null || body.sourceApiKey === ""
            ? null
            : encryptSecret(config.CONFIG_ENCRYPTION_KEY, body.sourceApiKey);

      const row = await withContext(pool, auth, async (client) => {
        const saved = await queryOne<StoredAdminConfig>(client, `
          INSERT INTO organization_evidence_pack_geopackage_config(
            organization_id, enabled, source_endpoint, source_api_key_ciphertext,
            source_api_key_header, source_api_key_prefix, layers
          ) VALUES ($1, $2, $3, $4, $5, $6, $7::text[])
          ON CONFLICT (organization_id) DO UPDATE SET
            enabled = EXCLUDED.enabled,
            source_endpoint = EXCLUDED.source_endpoint,
            source_api_key_ciphertext = CASE
              WHEN $8 THEN EXCLUDED.source_api_key_ciphertext
              ELSE organization_evidence_pack_geopackage_config.source_api_key_ciphertext
            END,
            source_api_key_header = EXCLUDED.source_api_key_header,
            source_api_key_prefix = EXCLUDED.source_api_key_prefix,
            layers = EXCLUDED.layers
          RETURNING enabled, source_endpoint, source_api_key_ciphertext, source_api_key_header,
                    source_api_key_prefix, layers, updated_at
        `, [
          organizationId,
          body.enabled,
          body.sourceEndpoint,
          apiKeyCiphertext ?? null,
          body.sourceApiKeyHeader,
          body.sourceApiKeyPrefix,
          layers,
          apiKeyCiphertext !== undefined,
        ]);
        if (!saved) throw new AppError(500, "EVIDENCE_PACK_GPKG_CONFIG_NOT_SAVED", "GeoPackage config could not be saved.");
        await writeAudit(client, request, auth, "evidence_pack_geopackage.config.update", "organization", organizationId, {
          organizationId,
          enabled: body.enabled,
          sourceEndpoint: body.sourceEndpoint,
          sourceApiKeyHeader: body.sourceApiKeyHeader,
          sourceApiKeyPrefix: body.sourceApiKeyPrefix,
          layers,
          sourceApiKeyChanged: apiKeyCiphertext !== undefined,
        });
        return saved;
      });
      return mapConfig(row);
    },
    async importFromPayload(auth: AuthContext, request: AuditContext, organizationId: string, payload: unknown) {
      const body = importPayloadSchema.parse(payload);
      const conversion = await geopackage.convert({
        contentBase64: body.contentBase64,
        layers: body.layers,
      } satisfies GeoPackageConvertInput);
      const result = await withContext(pool, auth, async (client) => {
        const stored = await storeImport(client, organizationId, conversion.layers, conversion.geojson.features as GeoJsonFeature[], {
          source: "upload",
          sourceEndpoint: null,
          sourceFileName: body.fileName ?? null,
          importedBy: auth.userId,
        });
        await writeAudit(client, request, auth, "evidence_pack_geopackage.import.upload", "organization", organizationId, {
          organizationId,
          sourceFileName: body.fileName ?? null,
          featureCount: stored.featureCount,
          layers: stored.layers,
          importId: stored.importId,
        });
        return stored;
      });
      return { ...result, source: "upload" as const };
    },
    async refreshFromEndpoint(auth: AuthContext, request: AuditContext, organizationId: string) {
      const row = await readAdminConfig(pool, auth, organizationId);
      if (!row?.enabled) {
        throw badRequest("EVIDENCE_PACK_GPKG_DISABLED", "The Evidence Pack GeoPackage endpoint is disabled.");
      }
      if (!row.source_endpoint) {
        throw badRequest("EVIDENCE_PACK_GPKG_ENDPOINT_MISSING", "No GeoPackage endpoint is configured.");
      }
      const headers = new Headers({ Accept: "application/geopackage+sqlite3,application/octet-stream,*/*" });
      if (row.source_api_key_ciphertext) {
        const apiKey = decryptSecret(config.CONFIG_ENCRYPTION_KEY, row.source_api_key_ciphertext);
        const header = row.source_api_key_header || "Authorization";
        const prefix = row.source_api_key_prefix || "";
        headers.set(header, `${prefix}${apiKey}`);
      }
      const response = await fetch(row.source_endpoint, { method: "GET", headers });
      if (!response.ok) {
        throw new AppError(502, "EVIDENCE_PACK_GPKG_FETCH_FAILED", `GeoPackage endpoint returned HTTP ${response.status}.`);
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (!bytes.byteLength || bytes.byteLength > endpointMaxBytes) {
        throw badRequest("EVIDENCE_PACK_GPKG_SIZE_INVALID", "Downloaded GeoPackage has an invalid size.");
      }
      const layers = uniqueLayers(row.layers ?? defaultLayers);
      const conversion = await geopackage.convert({
        contentBase64: Buffer.from(bytes).toString("base64"),
        layers: layers.length ? layers : undefined,
      });

      const result = await withContext(pool, auth, async (client) => {
        const stored = await storeImport(client, organizationId, conversion.layers, conversion.geojson.features as GeoJsonFeature[], {
          source: "endpoint",
          sourceEndpoint: row.source_endpoint,
          sourceFileName: null,
          importedBy: auth.userId,
        });
        await writeAudit(client, request, auth, "evidence_pack_geopackage.import.endpoint", "organization", organizationId, {
          organizationId,
          sourceEndpoint: row.source_endpoint,
          featureCount: stored.featureCount,
          layers: stored.layers,
          importId: stored.importId,
        });
        return stored;
      });
      return { ...result, source: "endpoint" as const };
    },
    async latestFeatureCollection(auth: AuthContext, organizationId: string, layers?: string[]) {
      const selectedLayers = uniqueLayers(layers);
      return withContext(pool, auth, async (client) => {
        const latestImport = await queryOne<{ id: string; imported_at: string; source: string; source_endpoint: string | null }>(client, `
          SELECT id, imported_at, source, source_endpoint
            FROM evidence_pack_geopackage_imports
           WHERE organization_id = $1
           ORDER BY imported_at DESC
           LIMIT 1
        `, [organizationId]);
        if (!latestImport) {
          return {
            import: null,
            geojson: { type: "FeatureCollection", features: [] as Array<Record<string, unknown>> },
            featureCount: 0,
          };
        }
        const rows = await queryMany<{
          layer_name: string;
          geometry: Record<string, unknown>;
          properties: Record<string, unknown>;
        }>(client, `
          SELECT layer_name, ST_AsGeoJSON(geometry)::jsonb AS geometry, properties
            FROM evidence_pack_geopackage_features
           WHERE import_id = $1
             AND ($2::text[] IS NULL OR layer_name = ANY($2))
           ORDER BY feature_index
        `, [latestImport.id, selectedLayers.length ? selectedLayers : null]);
        return {
          import: {
            id: latestImport.id,
            importedAt: latestImport.imported_at,
            source: latestImport.source,
            sourceEndpoint: latestImport.source_endpoint,
          },
          geojson: {
            type: "FeatureCollection",
            features: rows.map((row) => ({
              type: "Feature",
              geometry: row.geometry,
              properties: {
                ...(row.properties ?? {}),
                layer: row.layer_name,
              },
            })),
          },
          featureCount: rows.length,
        };
      });
    },
  };
}
