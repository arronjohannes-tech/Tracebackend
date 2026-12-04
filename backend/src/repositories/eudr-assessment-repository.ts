import type { PoolClient } from "pg";
import { queryMany, queryOne } from "../db.js";

type RiskFactorRowInput = {
  plotId: string;
  factorCode: string;
  factorWeight: number;
  factorValue: number;
  details: Record<string, unknown>;
};

type AssessmentRow = {
  id: string;
  organization_id: string;
  status: string;
  phase: string;
  risk: string | null;
  rule_version: string;
  source_versions: Record<string, unknown>;
  request_payload: Record<string, unknown>;
  summary: Record<string, unknown>;
  created_by: string;
  created_at: Date;
  updated_at: Date;
};

const assessmentColumns = `id, organization_id, status, phase, risk, rule_version,
  source_versions, request_payload, summary, created_by, created_at, updated_at`;

export function assessmentJson(row: AssessmentRow) {
  return {
    id: row.id,
    organizationId: row.organization_id,
    status: row.status,
    phase: row.phase,
    risk: row.risk,
    ruleVersion: row.rule_version,
    sourceVersions: row.source_versions ?? {},
    request: row.request_payload ?? {},
    summary: row.summary ?? {},
    createdBy: row.created_by,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export async function lockAssessmentKey(
  client: PoolClient,
  organizationId: string,
  idempotencyKey: string,
) {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
    `eudr:${organizationId}:${idempotencyKey}`,
  ]);
}

export function countPlotsByIds(client: PoolClient, organizationId: string, plotIds: readonly string[]) {
  return queryOne<{ count: number }>(
    client,
    "SELECT count(*)::int AS count FROM plots WHERE organization_id = $1 AND id = ANY($2::uuid[])",
    [organizationId, plotIds],
  );
}

export function getAssessmentByIdempotencyKey(client: PoolClient, organizationId: string, idempotencyKey: string) {
  return queryOne<AssessmentRow>(
    client,
    `SELECT ${assessmentColumns}
       FROM eudr_assessments
      WHERE organization_id = $1 AND idempotency_key = $2`,
    [organizationId, idempotencyKey],
  );
}

export function insertAssessment(
  client: PoolClient,
  values: [string, string, string, string, string, string, string, string],
) {
  return queryOne<AssessmentRow>(
    client,
    `INSERT INTO eudr_assessments(
       organization_id, idempotency_key, status, phase, rule_version,
       source_versions, request_payload, summary, created_by
     ) VALUES (
       $1, $2, 'queued', $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8
     )
     RETURNING ${assessmentColumns}`,
    values,
  );
}

export function insertAssessmentPlots(
  client: PoolClient,
  organizationId: string,
  assessmentId: string,
  plotIds: readonly string[],
) {
  return client.query(
    `INSERT INTO eudr_assessment_plots(assessment_id, organization_id, plot_id)
     SELECT $1, $2, unnest($3::uuid[])`,
    [assessmentId, organizationId, plotIds],
  );
}

export function updateAssessmentPlotResults(
  client: PoolClient,
  organizationId: string,
  assessmentId: string,
  plotIds: readonly string[],
  risks: readonly (string | null)[],
  results: readonly Record<string, unknown>[],
) {
  if (!plotIds.length) return Promise.resolve();
  return client.query(
    `UPDATE eudr_assessment_plots ap
        SET risk = updates.risk,
            result = COALESCE(ap.result, '{}'::jsonb) || updates.result
       FROM (
         SELECT unnest($3::uuid[]) AS plot_id,
                unnest($4::text[]) AS risk,
                unnest($5::jsonb[]) AS result
       ) updates
      WHERE ap.assessment_id = $1
        AND ap.organization_id = $2
        AND ap.plot_id = updates.plot_id`,
    [assessmentId, organizationId, plotIds, risks, results.map((value) => JSON.stringify(value))],
  );
}

export function updateAssessmentRiskFromPlots(
  client: PoolClient,
  organizationId: string,
  assessmentId: string,
) {
  return client.query(
    `UPDATE eudr_assessments a
        SET risk = agg.risk
       FROM (
         SELECT
           CASE
             WHEN bool_or(ap.risk = 'high') THEN 'high'
             WHEN bool_or(ap.risk = 'medium') THEN 'medium'
             WHEN bool_or(ap.risk = 'low') THEN 'low'
             ELSE NULL
           END AS risk
         FROM eudr_assessment_plots ap
         WHERE ap.organization_id = $1
           AND ap.assessment_id = $2
       ) agg
      WHERE a.organization_id = $1
        AND a.id = $2`,
    [organizationId, assessmentId],
  );
}

export async function replaceAssessmentRiskFactorsForPlots(
  client: PoolClient,
  organizationId: string,
  assessmentId: string,
  plotIds: readonly string[],
  factors: readonly RiskFactorRowInput[],
) {
  if (!plotIds.length || !factors.length) return;
  await client.query(
    `DELETE FROM eudr_risk_factors
      WHERE organization_id = $1
        AND assessment_id = $2
        AND plot_id = ANY($3::uuid[])`,
    [organizationId, assessmentId, plotIds],
  );

  await client.query(
    `INSERT INTO eudr_risk_factors(
       organization_id, assessment_id, plot_id, factor_code, factor_weight, factor_value, details
     )
     SELECT
       $1,
       $2,
       r.plot_id::uuid,
       r.factor_code,
       r.factor_weight::numeric,
       r.factor_value::numeric,
       r.details
     FROM jsonb_to_recordset($3::jsonb) AS r(
       plot_id text,
       factor_code text,
       factor_weight numeric,
       factor_value numeric,
       details jsonb
     )`,
    [
      organizationId,
      assessmentId,
      JSON.stringify(
        factors.map((factor) => ({
          plot_id: factor.plotId,
          factor_code: factor.factorCode,
          factor_weight: factor.factorWeight,
          factor_value: factor.factorValue,
          details: factor.details,
        })),
      ),
    ],
  );
}

export function getAssessmentById(client: PoolClient, organizationId: string, assessmentId: string) {
  return queryOne<AssessmentRow>(
    client,
    `SELECT ${assessmentColumns}
       FROM eudr_assessments
      WHERE organization_id = $1 AND id = $2`,
    [organizationId, assessmentId],
  );
}

export function listAssessmentPlots(client: PoolClient, organizationId: string, assessmentId: string) {
  return queryMany<{
    plot_id: string;
    forest_2020: boolean | null;
    forest_area_ha: string | null;
    forest_share_pct: string | null;
    baseline_confidence: string | null;
    change_detected: boolean | null;
    change_score: string | null;
    first_change_date: Date | null;
    change_confidence: string | null;
    risk: string | null;
    result: Record<string, unknown>;
    created_at: Date;
    updated_at: Date;
  }>(
    client,
    `SELECT plot_id, forest_2020, forest_area_ha, forest_share_pct, baseline_confidence,
            change_detected, change_score, first_change_date, change_confidence, risk, result,
            created_at, updated_at
       FROM eudr_assessment_plots
      WHERE organization_id = $1 AND assessment_id = $2
      ORDER BY plot_id`,
    [organizationId, assessmentId],
  );
}

export function listAssessmentEvidence(client: PoolClient, organizationId: string, assessmentId: string) {
  return queryMany<{
    id: string;
    plot_id: string;
    source: string;
    source_version: string | null;
    acquisition_date: Date | null;
    storage_key: string | null;
    mime_type: string | null;
    sha256: string | null;
    metadata: Record<string, unknown>;
    created_at: Date;
  }>(
    client,
    `SELECT id, plot_id, source, source_version, acquisition_date, storage_key, mime_type,
            sha256, metadata, created_at
       FROM eudr_satellite_evidence
      WHERE organization_id = $1 AND assessment_id = $2
      ORDER BY created_at DESC`,
    [organizationId, assessmentId],
  );
}

export function selectEoRuntimeConfig(client: PoolClient, organizationId: string) {
  return queryOne<{
    satellite_enabled: boolean;
    copernicus_enabled: boolean | null;
    has_client_id: boolean | null;
    has_client_secret: boolean | null;
    settings: Record<string, unknown> | null;
  }>(
    client,
    `SELECT
       api.satellite_enabled,
       cfg.enabled AS copernicus_enabled,
       (cfg.client_id_ciphertext IS NOT NULL) AS has_client_id,
       (cfg.client_secret_ciphertext IS NOT NULL) AS has_client_secret,
       cfg.settings
     FROM organization_api_config api
     LEFT JOIN organization_copernicus_process_config cfg ON cfg.organization_id = api.organization_id
     WHERE api.organization_id = $1`,
    [organizationId],
  );
}

export function listPlotEoStatus(client: PoolClient, organizationId: string, plotIds: readonly string[]) {
  return queryMany<{
    plot_id: string;
    geofence_status: string;
    local_geofence_result: string;
    eo_status: string | null;
    eo_phase: string | null;
  }>(
    client,
    `SELECT
       p.id AS plot_id,
       p.geofence_status,
       p.local_geofence_result,
       eo.status AS eo_status,
       eo.phase AS eo_phase
     FROM plots p
     LEFT JOIN LATERAL (
       SELECT r.status, r.phase
       FROM operational_requests r
       WHERE r.organization_id = p.organization_id
         AND r.kind = 'satellite'
         AND (
           r.subject_id = p.id::text OR
           r.metadata->'results' @> jsonb_build_array(jsonb_build_object('plotId', p.id::text))
         )
       ORDER BY r.updated_at DESC
       LIMIT 1
     ) eo ON true
     WHERE p.organization_id = $1 AND p.id = ANY($2::uuid[])`,
    [organizationId, plotIds],
  );
}

