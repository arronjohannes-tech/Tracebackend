import type { PoolClient } from "pg";
import { queryOne, queryMany } from "../db.js";
import { conflict } from "../errors.js";
import { geometryHash } from "../geo.js";
import type { GeoJsonPolygon } from "../types.js";
import { versionMatches } from "../domain/sync.js";
import { classifyGeofenceResult, type PushOperation, type GeofenceCheckResult, type GeofenceEvaluation } from "../domain/sync-contract.js";
export function supplierJson(row: Record<string, unknown>) {
  return {
    id: row.id,
    revision: Number(row.revision),
    name: row.name,
    type: typeof row.supplier_type === "string" ? row.supplier_type : "",
    region: row.region,
    producerCount: row.producer_count,
    plotCount: row.plot_count,
    updatedAt: row.source_updated_at instanceof Date
      ? row.source_updated_at.toISOString()
      : row.source_updated_at,
    syncStatus: "synced",
  };
}

export function plotJson(row: Record<string, unknown>) {
  return {
    id: row.id,
    revision: Number(row.revision),
    ...(row.supplier_id ? { supplierId: row.supplier_id } : {}),
    ...(row.shipment_id ? { shipmentId: row.shipment_id } : {}),
    ...(row.document_id ? { documentId: row.document_id } : {}),
    producer: row.producer,
    farmName: row.farm_name,
    ...(row.region ? { region: row.region } : {}),
    areaHa: String(row.area_ha),
    polygon: row.polygon,
    trackPoints: row.track_points ?? [],
    geofenceStatus: row.geofence_status,
    localGeofenceResult: row.local_geofence_result,
    capturedAt: row.captured_at instanceof Date ? row.captured_at.toISOString() : row.captured_at,
    updatedAt: row.source_updated_at instanceof Date
      ? row.source_updated_at.toISOString()
      : row.source_updated_at,
    syncStatus: "synced",
  };
}

export async function checkGeofence(
  client: PoolClient,
  organizationId: string,
  operation: Pick<Extract<PushOperation, { entityType: "plot" }>, "entityId">,
  polygon: GeoJsonPolygon,
): Promise<GeofenceCheckResult> {
  const hash = geometryHash(polygon);
  const check = await queryOne<{ geofences_exist: boolean; covered: boolean; approved: boolean }>(
    client,
    `SELECT
       EXISTS(SELECT 1 FROM geofences WHERE organization_id = $1 AND active) AS geofences_exist,
       EXISTS(
         SELECT 1 FROM geofences
          WHERE organization_id = $1 AND active
            AND ST_Covers(polygon, ST_SetSRID(ST_GeomFromGeoJSON($2), 4326))
       ) AS covered,
       EXISTS(
         SELECT 1 FROM geofence_violations
          WHERE organization_id = $1 AND entity_type = 'plot'
            AND entity_id = $3 AND payload_hash = $4
            AND status = 'approved'
       ) AS approved`,
    [organizationId, JSON.stringify(polygon), operation.entityId, hash],
  );
  const evaluation = classifyGeofenceResult({
    geofencesExist: Boolean(check?.geofences_exist),
    covered: Boolean(check?.covered),
    approved: Boolean(check?.approved),
  });
  if (evaluation.geofenceStatus !== "review_required") {
    return { ...evaluation, violationId: null };
  }
  const violation = await queryOne<{ id: string }>(client,
    `INSERT INTO geofence_violations(
       organization_id, entity_type, entity_id, payload_hash, geometry, reason
     ) VALUES (
       $1, 'plot', $2, $3, ST_SetSRID(ST_GeomFromGeoJSON($4), 4326),
       'Plot is outside all active organization geofences'
     )
     ON CONFLICT (organization_id, entity_type, entity_id, payload_hash)
     DO UPDATE SET reason = EXCLUDED.reason
     RETURNING id`,
    [organizationId, operation.entityId, hash, JSON.stringify(polygon)]);
  return { ...evaluation, violationId: violation!.id };
}

export async function applySupplier(
  client: PoolClient,
  organizationId: string,
  operation: Extract<PushOperation, { entityType: "supplier" }>,
) {
  const existing = await queryOne<Record<string, unknown>>(client,
    "SELECT * FROM suppliers WHERE organization_id = $1 AND id = $2 FOR UPDATE",
    [organizationId, operation.entityId]);
  if (
    existing && !versionMatches(Number(existing.revision), operation.baseVersion)
  ) {
    return { conflict: supplierJson(existing) };
  }
  if (!existing && operation.baseVersion !== 0) throw conflict("ENTITY_VERSION_MISSING", "The referenced base version does not exist.");
  const row = await queryOne<Record<string, unknown>>(client,
    `INSERT INTO suppliers(
       id, organization_id, name, supplier_type, region, producer_count, plot_count, source_updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (organization_id, id) DO UPDATE SET
       revision = suppliers.revision + 1,
       name = EXCLUDED.name, supplier_type = EXCLUDED.supplier_type, region = EXCLUDED.region,
       producer_count = EXCLUDED.producer_count, plot_count = EXCLUDED.plot_count,
       source_updated_at = EXCLUDED.source_updated_at
     RETURNING *`,
    [
      operation.entityId,
      organizationId,
      operation.payload.name,
      operation.payload.type,
      operation.payload.region,
      operation.payload.producerCount,
      operation.payload.plotCount,
      operation.payload.updatedAt,
    ]);
  const payload = supplierJson(row!);
  await client.query(
    "INSERT INTO sync_changes(organization_id, entity_type, entity_id, payload) VALUES ($1, 'supplier', $2, $3::jsonb)",
    [organizationId, operation.entityId, JSON.stringify(payload)],
  );
  return { payload };
}

export async function completeAssignedPartner(
  client: PoolClient,
  organizationId: string,
  userId: string,
  shipmentId: string,
  supplierId: string,
  plotId: string,
) {
  const allowed = await queryOne<{ allowed: boolean }>(client, `
    SELECT EXISTS (
      SELECT 1 FROM charges c
      JOIN suppliers su ON su.organization_id = c.organization_id AND su.id = $4::uuid
      WHERE c.organization_id = $1 AND c.shipment_id = $3::uuid
        AND su.supplier_type = 'P' AND c.status = 'assigned'
        AND c.assignment_notified_at IS NOT NULL
        AND (c.agent_user_id = $2::uuid OR EXISTS (
          SELECT 1 FROM user_group_members gm
           WHERE gm.organization_id = c.organization_id AND gm.group_id = c.agent_group_id
             AND gm.member_key = $2::text
        ))
    ) AS allowed`, [organizationId, userId, shipmentId, supplierId]);
  if (!allowed?.allowed) {
    throw conflict("ASSIGNMENT_NOT_AVAILABLE", "The shipment is no longer assigned to this user.");
  }
  await client.query(`
    INSERT INTO assigned_partner_completions(organization_id, user_id, shipment_id, supplier_id, plot_id)
    VALUES ($1, $2, $3, $4, $5)
    ON CONFLICT (organization_id, user_id, shipment_id, supplier_id) DO NOTHING`,
    [organizationId, userId, shipmentId, supplierId, plotId]);
}

export async function applyPlot(
  client: PoolClient,
  organizationId: string,
  operation: Extract<PushOperation, { entityType: "plot" }>,
  polygon: GeoJsonPolygon,
  geofence: GeofenceEvaluation,
) {
  const existing = await queryOne<Record<string, unknown>>(client,
    `SELECT *, ST_AsGeoJSON(polygon)::jsonb AS polygon
       FROM plots WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
    [organizationId, operation.entityId]);
  if (
    existing && !versionMatches(Number(existing.revision), operation.baseVersion)
  ) {
    return { conflict: plotJson(existing) };
  }

  if (!existing && operation.baseVersion !== 0) throw conflict("ENTITY_VERSION_MISSING", "The referenced base version does not exist.");
  if (operation.payload.shipmentId) {
    const shipment = await queryOne<{ supplier_matches: boolean }>(client,
      `SELECT (s.supplier_id IS NOT DISTINCT FROM $3::uuid OR s.customer_id = $3::uuid OR EXISTS (
         SELECT 1 FROM shipment_suppliers ss
          WHERE ss.organization_id = s.organization_id AND ss.shipment_id = s.id
            AND ss.supplier_id = $3::uuid
       ) OR EXISTS (
         SELECT 1 FROM shipment_producer_allocations pa
          WHERE pa.organization_id = s.organization_id AND pa.shipment_id = s.id
            AND pa.producer_id = $3::uuid
       )) AS supplier_matches
       FROM shipments s WHERE s.organization_id = $1 AND s.id = $2 FOR KEY SHARE OF s`,
      [organizationId, operation.payload.shipmentId, operation.payload.supplierId ?? null]);
    if (!shipment) throw conflict("SHIPMENT_NOT_AVAILABLE", "The linked shipment must belong to this organization.");
    if (!shipment.supplier_matches) {
      throw conflict("SHIPMENT_SUPPLIER_MISMATCH", "The plot supplier must match the linked shipment supplier.");
    }
  }
  if (operation.payload.documentId) {
    const document = await queryOne<{ id: string }>(client,
      "SELECT id FROM documents WHERE organization_id = $1 AND id = $2 AND status = 'completed'",
      [organizationId, operation.payload.documentId]);
    if (!document) throw conflict("DOCUMENT_NOT_AVAILABLE", "The linked document must be completed and belong to this organization.");
  }
  const row = await queryOne<Record<string, unknown>>(client,
    `INSERT INTO plots(
       id, organization_id, supplier_id, shipment_id, document_id, producer, farm_name, area_ha,
       polygon, track_points, geofence_status, local_geofence_result, captured_at, source_updated_at, region
     ) VALUES (
       $1, $2, $3, $4, $5, $6, $7, $8,
       ST_SetSRID(ST_GeomFromGeoJSON($9), 4326), $10::jsonb, $11, $12, $13, $14, $15
     )
     ON CONFLICT (organization_id, id) DO UPDATE SET
       revision = plots.revision + 1,
       supplier_id = EXCLUDED.supplier_id, shipment_id = EXCLUDED.shipment_id,
       document_id = EXCLUDED.document_id,
       producer = EXCLUDED.producer,
       farm_name = EXCLUDED.farm_name, area_ha = EXCLUDED.area_ha,
       region = COALESCE(EXCLUDED.region, plots.region),
       polygon = EXCLUDED.polygon, track_points = EXCLUDED.track_points,
       geofence_status = EXCLUDED.geofence_status,
       local_geofence_result = EXCLUDED.local_geofence_result,
       captured_at = EXCLUDED.captured_at,
       source_updated_at = EXCLUDED.source_updated_at
     RETURNING *, ST_AsGeoJSON(polygon)::jsonb AS polygon`,
    [
      operation.entityId,
      organizationId,
      operation.payload.supplierId ?? null,
      operation.payload.shipmentId ?? null,
      operation.payload.documentId ?? null,
      operation.payload.producer,
      operation.payload.farmName,
      operation.payload.areaHa,
      JSON.stringify(polygon),
      JSON.stringify(operation.payload.trackPoints ?? []),
      geofence.geofenceStatus,
      geofence.localGeofenceResult,
      operation.payload.capturedAt,
      operation.payload.updatedAt,
      operation.payload.region ?? null,
    ]);
  const payload = plotJson(row!);
  await client.query(
    "INSERT INTO sync_changes(organization_id, entity_type, entity_id, payload) VALUES ($1, 'plot', $2, $3::jsonb)",
    [organizationId, operation.entityId, JSON.stringify(payload)],
  );
  return { payload };
}


export async function lockTenantSync(client: PoolClient, organizationId: string) {
 await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", ["sync:" + organizationId]);
}
export function previousOperation(client: PoolClient, organizationId: string, key: string) {
 return queryOne<{operation_id: string; request_hash: string | null; response: { accepted?: boolean; remote?: unknown; resource?: unknown }}>(client,
 "SELECT operation_id, request_hash, response FROM sync_operations WHERE organization_id = $1 AND idempotency_key = $2", [organizationId, key]);
}
export async function saveOperation(client: PoolClient, organizationId: string, op: PushOperation, hash: string, response: unknown) {
 await client.query("INSERT INTO sync_operations(organization_id, idempotency_key, operation_id, response, request_hash) VALUES ($1, $2, $3, $4::jsonb, $5)", [organizationId, op.idempotencyKey, op.id, JSON.stringify(response), hash]);
}
export function getChanges(client: PoolClient, organizationId: string, cursor: string, limit: number) {
 return queryMany<{sequence_id: string; entity_type: "supplier" | "plot"; payload: unknown}>(client,
 "SELECT sequence_id::text AS sequence_id, entity_type, payload FROM sync_changes WHERE organization_id = $1 AND sequence_id > $2::bigint ORDER BY sequence_id LIMIT $3", [organizationId, cursor, limit]);
}
export function getGeofences(client: PoolClient, organizationId: string) {
 return queryMany(client, `SELECT id, organization_id AS "organizationId", name, ST_AsGeoJSON(polygon)::jsonb AS polygon, updated_at AS "updatedAt" FROM geofences WHERE organization_id = $1 AND active = true ORDER BY name`, [organizationId]);
}
