import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import type { Pool, PoolClient, QueryResult } from "pg";
import { buildApp } from "../src/application.js";
import type { AppConfig } from "../src/config.js";
import { signAccessToken } from "../src/security.js";

const organizationId = "6faecd70-13e1-4ad0-96c8-46689ad36d58";
const userId = "9ac705c0-bfd8-4059-9b5b-4b2f3b2b0b09";
const plotA = "2f5ee9e9-4af0-42a4-97c4-5c45f68f9477";
const plotB = "d3c8e50a-a39d-4ed1-bf89-3ccf638cb336";

const config: AppConfig = {
  NODE_ENV: "test",
  HOST: "127.0.0.1",
  PORT: 4300,
  DATABASE_URL: "postgres://unused",
  DATABASE_SSL: false,
  JWT_SECRET: "a-secret-that-is-at-least-thirty-two-bytes-long",
  JWT_ISSUER: "test",
  ACCESS_TOKEN_TTL_SECONDS: 900,
  REFRESH_TOKEN_TTL_DAYS: 30,
  CONFIG_ENCRYPTION_KEY: randomBytes(32),
  PUBLIC_BASE_URL: "http://127.0.0.1:4300",
  TRACEHUB_BASE_URL: "http://127.0.0.1:4173",
  STORAGE_DIR: "storage",
  ADMIN_ORIGIN: "http://127.0.0.1:4300",
};

type AssessmentRecord = {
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

function createEudrPool(featureEnabled: boolean, runtimeConfigured = true) {
  const empty = { rows: [], rowCount: 0 } as unknown as QueryResult;
  const assessmentsByKey = new Map<string, AssessmentRecord>();
  const assessmentsById = new Map<string, AssessmentRecord>();
  const plotsByAssessment = new Map<string, Array<{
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
  }>>();
  const evidenceByAssessment = new Map<string, Array<{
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
  }>>();
  const riskFactorsByAssessment = new Map<string, Array<{
    plot_id: string;
    factor_code: string;
    factor_weight: number;
    factor_value: number;
    details: Record<string, unknown>;
  }>>();
  let assessmentCounter = 0;
  let evidenceCounter = 0;

  const client = {
    async query(text: string, values: unknown[] = []): Promise<QueryResult> {
      if (text === "BEGIN" || text === "COMMIT" || text === "ROLLBACK") return empty;
      if (text.includes("set_config('app.is_system_admin'")) return empty;
      if (text.includes("FROM users WHERE id")) {
        return {
          rows: [{
            active: true,
            organization_active: true,
            token_version: 0,
            organization_id: organizationId,
            role: "org_admin",
            assigned_roles: ["org_admin"],
          }],
          rowCount: 1,
        } as QueryResult;
      }
      if (text.includes("FROM role_permissions")) return empty;
      if (text.includes("pg_advisory_xact_lock")) return empty;
      if (text.includes("FROM eudr_assessments") && text.includes("idempotency_key")) {
        const key = String(values[1]);
        const row = assessmentsByKey.get(key);
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 } as QueryResult;
      }
      if (text.includes("SELECT count(*)::int AS count FROM plots")) {
        const plotIds = values[1] as unknown[];
        return { rows: [{ count: plotIds.length }], rowCount: 1 } as QueryResult;
      }
      if (text.includes("FROM organization_api_config api")) {
        return {
          rows: [{
            satellite_enabled: runtimeConfigured,
            copernicus_enabled: runtimeConfigured,
            has_client_id: runtimeConfigured,
            has_client_secret: runtimeConfigured,
            settings: { profile: "test" },
          }],
          rowCount: 1,
        } as QueryResult;
      }
      if (text.includes("FROM organization_api_config")) {
        return {
          rows: [{
            eudr_v2_enabled: featureEnabled,
            eudr_v2_assessments_enabled: featureEnabled,
          }],
          rowCount: 1,
        } as QueryResult;
      }
      if (text.includes("FROM plots p") && text.includes("LEFT JOIN LATERAL")) {
        const plotIds = values[1] as string[];
        const rows = plotIds.map((plotId) => ({
          plot_id: plotId,
          geofence_status: "approved",
          local_geofence_result: "inside",
          eo_status: runtimeConfigured ? "completed" : null,
          eo_phase: runtimeConfigured ? "completed" : null,
        }));
        return { rows, rowCount: rows.length } as QueryResult;
      }
      if (text.includes("INSERT INTO eudr_assessments")) {
        assessmentCounter += 1;
        const now = new Date();
        const row: AssessmentRecord = {
          id: `00000000-0000-0000-0000-${String(assessmentCounter).padStart(12, "0")}`,
          organization_id: String(values[0]),
          status: "queued",
          phase: String(values[2]),
          risk: null,
          rule_version: String(values[3]),
          source_versions: JSON.parse(String(values[4])),
          request_payload: JSON.parse(String(values[5])),
          summary: JSON.parse(String(values[6])),
          created_by: String(values[7]),
          created_at: now,
          updated_at: now,
        };
        assessmentsByKey.set(String(values[1]), row);
        assessmentsById.set(row.id, row);
        return { rows: [row], rowCount: 1 } as QueryResult;
      }
      if (text.includes("INSERT INTO eudr_assessment_plots")) {
        const assessmentId = String(values[0]);
        const now = new Date();
        const rows = ((values[2] as string[]) ?? []).map((plotId) => ({
          plot_id: plotId,
          forest_2020: null,
          forest_area_ha: null,
          forest_share_pct: null,
          baseline_confidence: null,
          change_detected: null,
          change_score: null,
          first_change_date: null,
          change_confidence: null,
          risk: null,
          result: {},
          created_at: now,
          updated_at: now,
        }));
        plotsByAssessment.set(assessmentId, rows);
        return empty;
      }
      if (text.includes("UPDATE eudr_assessment_plots ap") && text.includes("unnest($3::uuid[])")) {
        const assessmentId = String(values[0]);
        const plotIds = values[2] as string[];
        const risks = values[3] as Array<string | null>;
        const results = (values[4] as string[]).map((value) => JSON.parse(value) as Record<string, unknown>);
        const existing = plotsByAssessment.get(assessmentId) ?? [];
        const mapped = new Map(
          plotIds.map((plotId, index) => [plotId, { risk: risks[index] ?? null, result: results[index] ?? {} }]),
        );
        for (const row of existing) {
          const next = mapped.get(row.plot_id);
          if (next) {
            row.risk = next.risk;
            row.result = { ...(row.result ?? {}), ...next.result };
          }
        }
        return empty;
      }
      if (text.includes("DELETE FROM eudr_risk_factors")) {
        const assessmentId = String(values[1]);
        const plotIds = values[2] as string[];
        const existing = riskFactorsByAssessment.get(assessmentId) ?? [];
        riskFactorsByAssessment.set(
          assessmentId,
          existing.filter((row) => !plotIds.includes(row.plot_id)),
        );
        return empty;
      }
      if (text.includes("INSERT INTO eudr_risk_factors") && text.includes("jsonb_to_recordset")) {
        const assessmentId = String(values[1]);
        const payload = JSON.parse(String(values[2])) as Array<{
          plot_id: string;
          factor_code: string;
          factor_weight: number;
          factor_value: number;
          details: Record<string, unknown>;
        }>;
        const current = riskFactorsByAssessment.get(assessmentId) ?? [];
        current.push(...payload);
        riskFactorsByAssessment.set(assessmentId, current);
        return empty;
      }
      if (text.includes("UPDATE eudr_assessments a") && text.includes("bool_or(ap.risk = 'high')")) {
        const assessmentId = String(values[1]);
        const assessment = assessmentsById.get(assessmentId);
        const plotRows = plotsByAssessment.get(assessmentId) ?? [];
        const risks = plotRows.map((row) => row.risk);
        const hasHigh = risks.includes("high");
        const hasMedium = risks.includes("medium");
        const hasLow = risks.includes("low");
        if (assessment) {
          assessment.risk = hasHigh ? "high" : hasMedium ? "medium" : hasLow ? "low" : null;
          assessmentsById.set(assessmentId, assessment);
          for (const [key, row] of assessmentsByKey.entries()) {
            if (row.id === assessmentId) assessmentsByKey.set(key, assessment);
          }
        }
        return empty;
      }
      if (text.includes("INSERT INTO audit_logs")) return empty;
      if (text.includes("FROM eudr_assessments") && text.includes("id = $2")) {
        const row = assessmentsById.get(String(values[1]));
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 } as QueryResult;
      }
      if (text.includes("FROM eudr_assessment_plots")) {
        const rows = plotsByAssessment.get(String(values[1])) ?? [];
        return { rows, rowCount: rows.length } as QueryResult;
      }
      if (text.includes("FROM eudr_satellite_evidence")) {
        const rows = evidenceByAssessment.get(String(values[1])) ?? [];
        return { rows, rowCount: rows.length } as QueryResult;
      }
      return empty;
    },
    release() { },
  } as unknown as PoolClient;

  return {
    pool: { connect: async () => client } as unknown as Pool,
    addEvidence(assessmentId: string, plotId: string) {
      evidenceCounter += 1;
      const current = evidenceByAssessment.get(assessmentId) ?? [];
      current.push({
        id: `evidence-${evidenceCounter}`,
        plot_id: plotId,
        source: "sentinel2_l2a",
        source_version: "test-v1",
        acquisition_date: new Date("2026-03-01T00:00:00.000Z"),
        storage_key: "evidence/test.tif",
        mime_type: "image/tiff",
        sha256: "abc123",
        metadata: { band: "B8" },
        created_at: new Date("2026-03-01T12:00:00.000Z"),
      });
      evidenceByAssessment.set(assessmentId, current);
    },
    riskFactors(assessmentId: string) {
      return riskFactorsByAssessment.get(assessmentId) ?? [];
    },
  };
}

test("EUDR v2 run rejects requests when feature flags are disabled", async () => {
  const fake = createEudrPool(false);
  const app = await buildApp(config, fake.pool);
  const accessToken = await signAccessToken(config, {
    userId,
    organizationId,
    role: "org_admin",
    tokenVersion: 0,
  });
  try {
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/eudr/assessments/run",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "idempotency-key": "eudr-disabled-key",
      },
      payload: { plotIds: [plotA] },
    });
    assert.equal(response.statusCode, 403);
    assert.equal(response.json().error.code, "FEATURE_DISABLED");
  } finally {
    await app.close();
  }
});

test("EUDR v2 run is idempotent and rejects key reuse with a different payload", async () => {
  const fake = createEudrPool(true);
  const app = await buildApp(config, fake.pool);
  const accessToken = await signAccessToken(config, {
    userId,
    organizationId,
    role: "org_admin",
    tokenVersion: 0,
  });
  const headers = {
    authorization: `Bearer ${accessToken}`,
    "idempotency-key": "eudr-idempotency-key",
  };
  try {
    const first = await app.inject({
      method: "POST",
      url: "/api/v1/eudr/assessments/run",
      headers,
      payload: { plotIds: [plotA] },
    });
    assert.equal(first.statusCode, 201);
    const repeated = await app.inject({
      method: "POST",
      url: "/api/v1/eudr/assessments/run",
      headers,
      payload: { plotIds: [plotA] },
    });
    assert.equal(repeated.statusCode, 200);
    assert.deepEqual(repeated.json().data, first.json().data);
    assert.equal(first.json().data.phase, "eo_ready");
    assert.equal(first.json().data.risk, "low");

    const conflict = await app.inject({
      method: "POST",
      url: "/api/v1/eudr/assessments/run",
      headers,
      payload: { plotIds: [plotB] },
    });
    assert.equal(conflict.statusCode, 409);
    assert.equal(conflict.json().error.code, "IDEMPOTENCY_KEY_REUSED");
  } finally {
    await app.close();
  }
});

test("EUDR v2 run marks assessments as eo_not_configured when Copernicus runtime is incomplete", async () => {
  const fake = createEudrPool(true, false);
  const app = await buildApp(config, fake.pool);
  const accessToken = await signAccessToken(config, {
    userId,
    organizationId,
    role: "org_admin",
    tokenVersion: 0,
  });
  try {
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/eudr/assessments/run",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "idempotency-key": "eudr-runtime-missing-key",
      },
      payload: { plotIds: [plotA] },
    });
    assert.equal(response.statusCode, 201);
    assert.equal(response.json().data.phase, "eo_not_configured");
    assert.equal(response.json().data.risk, "medium");
  } finally {
    await app.close();
  }
});

test("EUDR v2 assessment and evidence endpoints return persisted records", async () => {
  const fake = createEudrPool(true);
  const app = await buildApp(config, fake.pool);
  const accessToken = await signAccessToken(config, {
    userId,
    organizationId,
    role: "org_admin",
    tokenVersion: 0,
  });
  const headers = {
    authorization: `Bearer ${accessToken}`,
    "idempotency-key": "eudr-read-key",
  };
  try {
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/eudr/assessments/run",
      headers,
      payload: { plotIds: [plotA], ruleVersion: "eudr-v2.1.0" },
    });
    assert.equal(created.statusCode, 201);
    const assessmentId = created.json().data.id as string;
    fake.addEvidence(assessmentId, plotA);

    const assessment = await app.inject({
      method: "GET",
      url: `/api/v1/eudr/assessments/${assessmentId}`,
      headers: { authorization: `Bearer ${accessToken}` },
    });
    assert.equal(assessment.statusCode, 200);
    assert.equal(assessment.json().data.ruleVersion, "eudr-v2.1.0");
    assert.equal(assessment.json().data.plots.length, 1);
    assert.equal(assessment.json().data.plots[0].plotId, plotA);
    assert.equal(assessment.json().data.plots[0].risk, "low");
    assert.equal(assessment.json().data.plots[0].result.preflight.eoStatus, "completed");
    assert.equal(assessment.json().data.plots[0].result.preflight.geofenceStatus, "approved");
    assert.equal(typeof assessment.json().data.plots[0].result.preflight.weightedRiskScore, "number");
    const factors = fake.riskFactors(assessmentId);
    assert.equal(factors.length, 3);
    assert.deepEqual(
      factors.map((row) => row.factor_code).sort(),
      ["eo_runtime_configuration", "eo_status_quality", "geofence_integrity"],
    );

    const evidence = await app.inject({
      method: "GET",
      url: `/api/v1/eudr/evidence/${assessmentId}`,
      headers: { authorization: `Bearer ${accessToken}` },
    });
    assert.equal(evidence.statusCode, 200);
    assert.equal(evidence.json().data.count, 1);
    assert.equal(evidence.json().data.items[0].source, "sentinel2_l2a");
  } finally {
    await app.close();
  }
});
