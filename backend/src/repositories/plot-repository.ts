import type { PoolClient } from "pg";
import { queryMany } from "../db.js";
import { validatePlot } from "../domain/plot-validation.js";
import type { PlotGeometry } from "../types.js";

type PlotRow = {
    id: string;
    supplier_id: string | null;
    supplier_name: string | null;
    producer: string;
    farm_name: string;
    area_ha: string;
    document_id: string | null;
    track_points: unknown;
    geofence_status: string;
    local_geofence_result: string;
    revision: number;
    captured_at: Date;
    source_updated_at: Date;
    polygon: PlotGeometry;
    lat: number | null;
    lng: number | null;
    computed_area_ha: string | number | null;
    valid: boolean;
    simple: boolean;
    duplicate_count: number;
    eo_status: string | null;
    eo_phase: string | null;
    eo_operation_id: string | null;
    open_corrections: number;
    deforestation_risk: string;
    deforestation_risk_reason: string;
    deforestation_risk_distance_m: number | null;
    deforestation_risk_feature_id: string | null;
    deforestation_risk_feature_layer: string | null;
    deforestation_risk_feature_name: string | null;
    deforestation_risk_updated_at: Date | null;
};

export function plotDetailJson(row: PlotRow) {
    const areaHa = Number(row.area_ha);
    return {
        id: row.id,
        supplierId: row.supplier_id,
        supplierName: row.supplier_name,
        producer: row.producer,
        farmName: row.farm_name,
        areaHa: String(row.area_ha),
        geofenceStatus: row.geofence_status,
        localGeofenceResult: row.local_geofence_result,
        revision: Number(row.revision),
        polygon: row.polygon,
        documentId: row.document_id,
        trackPoints: row.track_points ?? [],
        centroid: row.lat === null || row.lng === null ? null : { lat: Number(row.lat), lng: Number(row.lng) },
        capturedAt: row.captured_at.toISOString(),
        updatedAt: row.source_updated_at.toISOString(),
        openCorrectionCount: Number(row.open_corrections),
        satelliteOperationId: row.eo_operation_id,
        deforestationRisk: row.deforestation_risk,
        deforestationRiskReason: row.deforestation_risk_reason,
        deforestationRiskDistanceM: row.deforestation_risk_distance_m,
        deforestationRiskFeatureId: row.deforestation_risk_feature_id === null ? null : Number(row.deforestation_risk_feature_id),
        deforestationRiskFeatureLayer: row.deforestation_risk_feature_layer,
        deforestationRiskFeatureName: row.deforestation_risk_feature_name,
        deforestationRiskUpdatedAt: row.deforestation_risk_updated_at?.toISOString() ?? null,
        validation: validatePlot({
            geofenceStatus: row.geofence_status,
            areaHa,
            computedAreaHa: row.polygon.type === "Point" ? null : Number(row.computed_area_ha ?? 0),
            valid: row.valid,
            simple: row.simple,
            duplicateCount: Number(row.duplicate_count),
            eoStatus: row.eo_status,
            eoPhase: row.eo_phase,
        }),
    };
}

// Plots are duplicates when another plot of the organization covers at least 90 % of the smaller one.
export async function listPlots(client: PoolClient, organizationId: string, plotId: string | null = null) {
    const rows = await queryMany<PlotRow>(client, `
    SELECT p.id, p.supplier_id, s.name AS supplier_name, p.producer, p.farm_name, p.area_ha,
           p.geofence_status, p.local_geofence_result, p.revision, p.captured_at, p.source_updated_at,
           ST_AsGeoJSON(p.polygon)::jsonb AS polygon, p.document_id, p.track_points,
           ST_Y(ST_Centroid(p.polygon)) AS lat, ST_X(ST_Centroid(p.polygon)) AS lng,
           ST_Area(p.polygon::geography) / 10000 AS computed_area_ha,
           ST_IsValid(p.polygon) AS valid, ST_IsSimple(p.polygon) AS simple,
           (SELECT count(*)::int FROM plots o
             WHERE o.organization_id = p.organization_id AND o.id <> p.id
               AND o.polygon && p.polygon AND ST_Intersects(o.polygon, p.polygon)
               AND GeometryType(o.polygon) = 'POLYGON' AND GeometryType(p.polygon) = 'POLYGON'
               AND ST_Area(ST_Intersection(o.polygon, p.polygon))
                   >= 0.9 * LEAST(ST_Area(o.polygon), ST_Area(p.polygon))) AS duplicate_count,
           eo.status AS eo_status, eo.phase AS eo_phase, eo.id AS eo_operation_id,
           (SELECT count(*)::int FROM plot_correction_items i
             WHERE i.organization_id = p.organization_id AND i.plot_id = p.id AND i.status = 'open') AS open_corrections,
           p.deforestation_risk, p.deforestation_risk_reason, p.deforestation_risk_distance_m,
           p.deforestation_risk_feature_id, p.deforestation_risk_feature_layer,
           p.deforestation_risk_feature_name, p.deforestation_risk_updated_at
      FROM plots p
      LEFT JOIN suppliers s ON s.organization_id = p.organization_id AND s.id = p.supplier_id
      LEFT JOIN LATERAL (
        SELECT r.id, r.status, r.phase FROM operational_requests r
         WHERE r.organization_id = p.organization_id AND r.kind = 'satellite'
           AND (r.subject_id = p.id::text
                OR r.metadata->'results' @> jsonb_build_array(jsonb_build_object('plotId', p.id::text)))
         ORDER BY r.updated_at DESC LIMIT 1
      ) eo ON true
     WHERE p.organization_id = $1 AND ($2::uuid IS NULL OR p.id = $2)
     ORDER BY p.source_updated_at DESC, p.id
     LIMIT 500
  `, [organizationId, plotId]);
    return rows.map(plotDetailJson);
}
