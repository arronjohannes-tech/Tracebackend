import type { PoolClient } from "pg";
import { queryMany, queryOne } from "../db.js";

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

