import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { writeAudit, type AuditContext } from "../audit.js";
import { withContext } from "../db.js";
import { AppError, conflict, notFound } from "../errors.js";
import * as repository from "../repositories/eudr-assessment-repository.js";
import type { AuthContext } from "../types.js";

export const runAssessmentSchema = z.object({
  plotIds: z.array(z.string().uuid()).min(1).max(500),
  ruleVersion: z.string().trim().min(1).max(64).default("eudr-v2.0.0"),
});

type RunAssessmentInput = z.infer<typeof runAssessmentSchema>;
type EudrRisk = "low" | "medium" | "high";
type RiskFactorRowInput = {
  plotId: string;
  factorCode: string;
  factorWeight: number;
  factorValue: number;
  details: Record<string, unknown>;
};
type EudrAssessmentPreflight = {
  phase: string;
  sourceVersions?: Record<string, unknown>;
  summary: Record<string, unknown>;
  plotResults?: Record<string, Record<string, unknown>>;
};
type EudrAssessmentRunContext = {
  organizationId: string;
  assessmentId: string | null;
  idempotencyKey: string;
  plotIds: readonly string[];
  ruleVersion: string;
  requestedBy: string;
};

export type EudrAssessmentEngine = {
  preflight(client: PoolClient, context: EudrAssessmentRunContext): Promise<EudrAssessmentPreflight>;
};

function createPendingAssessmentEngine(): EudrAssessmentEngine {
  return {
    async preflight(_client, { plotIds, ruleVersion }) {
      return {
        phase: "integration_pending",
        sourceVersions: { eoProvider: "pending" },
        summary: {
          plotCount: plotIds.length,
          ruleVersion,
          note: "Assessment queued. EO processing integration is pending.",
        },
      };
    },
  };
}

export function createCopernicusAssessmentEngine(): EudrAssessmentEngine {
  const derivePlotRisk = (row: {
    geofence_status: string;
    local_geofence_result: string;
    eo_status: string | null;
    eo_phase: string | null;
  }): EudrRisk => {
    if (
      row.geofence_status !== "approved" ||
      (row.local_geofence_result !== "inside" && row.local_geofence_result !== "intersects")
    ) {
      return "high";
    }
    if (row.eo_status === "failed") return "high";
    if (!row.eo_status) return "medium";
    if (row.eo_status === "completed" && row.eo_phase === "completed") return "low";
    return "medium";
  };

  return {
    async preflight(client, { organizationId, plotIds, ruleVersion }) {
      const runtime = await repository.selectEoRuntimeConfig(client, organizationId);
      const hasRuntime =
        Boolean(runtime?.satellite_enabled) &&
        Boolean(runtime?.copernicus_enabled) &&
        Boolean(runtime?.has_client_id) &&
        Boolean(runtime?.has_client_secret);

      const statuses = await repository.listPlotEoStatus(client, organizationId, plotIds);
      const completed = statuses.filter((row) => row.eo_status === "completed").length;
      const failed = statuses.filter((row) => row.eo_status === "failed").length;
      const missing = statuses.filter((row) => !row.eo_status).length;
      const geofenceIssues = statuses.filter(
        (row) =>
          row.geofence_status !== "approved" ||
          (row.local_geofence_result !== "inside" && row.local_geofence_result !== "intersects"),
      ).length;
      const riskByPlot = statuses.map((row) => derivePlotRisk(row));
      const highRisk = riskByPlot.filter((risk) => risk === "high").length;
      const mediumRisk = riskByPlot.filter((risk) => risk === "medium").length;
      const lowRisk = riskByPlot.filter((risk) => risk === "low").length;

      const phase = !hasRuntime
        ? "eo_not_configured"
        : completed === plotIds.length
          ? "eo_ready"
          : failed > 0
            ? "eo_partial_with_failures"
            : "eo_partial";

      const plotResults = Object.fromEntries(
        statuses.map((row) => [
          row.plot_id,
          {
            preflight: {
              eoStatus: row.eo_status ?? "missing",
              eoPhase: row.eo_phase ?? "missing",
              geofenceStatus: row.geofence_status,
              localGeofenceResult: row.local_geofence_result,
              risk: derivePlotRisk(row),
            },
          },
        ]),
      );

      return {
        phase,
        sourceVersions: {
          eoProvider: "copernicus_process",
          ruleVersion,
          copernicusConfigured: hasRuntime,
          settingsVersion: runtime?.settings ?? {},
        },
        summary: {
          plotCount: plotIds.length,
          eoCompletedPlots: completed,
          eoFailedPlots: failed,
          eoMissingPlots: missing,
          plotsWithGeofenceIssues: geofenceIssues,
          highRiskPlots: highRisk,
          mediumRiskPlots: mediumRisk,
          lowRiskPlots: lowRisk,
          note: hasRuntime
            ? "Preflight derived from latest Copernicus-linked satellite operation status per plot."
            : "Copernicus Process runtime is not fully configured. Assessment remains in preflight mode.",
        },
        plotResults,
      };
    },
  };
}

const toNumber = (value: string | null) => (value === null ? null : Number(value));

function clampRiskFactor(value: number): number {
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

function deriveWeightedRiskFactors(
  plotId: string,
  preflight: Record<string, unknown>,
  runtimeConfigured: boolean,
): { factors: RiskFactorRowInput[]; weightedRiskScore: number } {
  const geofenceStatus = typeof preflight.geofenceStatus === "string" ? preflight.geofenceStatus : "unknown";
  const localGeofenceResult = typeof preflight.localGeofenceResult === "string" ? preflight.localGeofenceResult : "unknown";
  const eoStatus = typeof preflight.eoStatus === "string" ? preflight.eoStatus : "missing";

  const geofenceFactor = clampRiskFactor(
    geofenceStatus === "approved" && (localGeofenceResult === "inside" || localGeofenceResult === "intersects")
      ? 0
      : 1,
  );
  const eoStatusFactor = clampRiskFactor(
    eoStatus === "failed"
      ? 1
      : eoStatus === "completed"
        ? 0
        : eoStatus === "missing"
          ? 0.6
          : 0.4,
  );
  const runtimeFactor = clampRiskFactor(runtimeConfigured ? 0 : 1);

  const factors: RiskFactorRowInput[] = [
    {
      plotId,
      factorCode: "geofence_integrity",
      factorWeight: 0.5,
      factorValue: geofenceFactor,
      details: { geofenceStatus, localGeofenceResult },
    },
    {
      plotId,
      factorCode: "eo_status_quality",
      factorWeight: 0.35,
      factorValue: eoStatusFactor,
      details: { eoStatus },
    },
    {
      plotId,
      factorCode: "eo_runtime_configuration",
      factorWeight: 0.15,
      factorValue: runtimeFactor,
      details: { runtimeConfigured },
    },
  ];

  const weightedRiskScore = factors.reduce(
    (sum, factor) => sum + factor.factorWeight * factor.factorValue,
    0,
  );

  return { factors, weightedRiskScore: Number(weightedRiskScore.toFixed(4)) };
}

function assertOperatorRole(auth: AuthContext, action: string) {
  if (!auth.organizationId) {
    throw new AppError(403, "ORGANIZATION_REQUIRED", "Organization user required.");
  }
  if (!["org_admin", "reviewer", "field_agent"].includes(auth.role)) {
    throw new AppError(403, "FORBIDDEN", `This role cannot ${action}.`);
  }
}

function assertAssessmentsEnabled(config: { eudr_v2_enabled?: boolean; eudr_v2_assessments_enabled?: boolean } | null) {
  if (!config?.eudr_v2_enabled || !config?.eudr_v2_assessments_enabled) {
    throw new AppError(
      403,
      "FEATURE_DISABLED",
      "EUDR v2 assessments are disabled for this organization.",
    );
  }
}

function assertPreflight(preflight: EudrAssessmentPreflight): EudrAssessmentPreflight {
  const phase = preflight.phase.trim();
  if (!phase || phase.length > 64) {
    throw new AppError(500, "EUDR_ENGINE_INVALID", "EUDR assessment engine returned an invalid phase.");
  }
  if (!preflight.summary || typeof preflight.summary !== "object" || Array.isArray(preflight.summary)) {
    throw new AppError(500, "EUDR_ENGINE_INVALID", "EUDR assessment engine returned an invalid summary.");
  }
  if (
    preflight.sourceVersions !== undefined &&
    (typeof preflight.sourceVersions !== "object" ||
      preflight.sourceVersions === null ||
      Array.isArray(preflight.sourceVersions))
  ) {
    throw new AppError(500, "EUDR_ENGINE_INVALID", "EUDR assessment engine returned invalid source versions.");
  }
  if (preflight.plotResults !== undefined) {
    if (typeof preflight.plotResults !== "object" || preflight.plotResults === null || Array.isArray(preflight.plotResults)) {
      throw new AppError(500, "EUDR_ENGINE_INVALID", "EUDR assessment engine returned invalid plot results.");
    }
    for (const [plotId, result] of Object.entries(preflight.plotResults)) {
      if (!plotId || typeof result !== "object" || result === null || Array.isArray(result)) {
        throw new AppError(500, "EUDR_ENGINE_INVALID", "EUDR assessment engine returned invalid plot results.");
      }
      const preflightRisk =
        "preflight" in result && typeof result.preflight === "object" && result.preflight !== null
          ? (result.preflight as { risk?: unknown }).risk
          : undefined;
      if (preflightRisk !== undefined && preflightRisk !== "low" && preflightRisk !== "medium" && preflightRisk !== "high") {
        throw new AppError(500, "EUDR_ENGINE_INVALID", "EUDR assessment engine returned invalid plot risk.");
      }
    }
  }
  return { ...preflight, phase };
}

export function createEudrAssessmentService(
  pool: Pool,
  engine: EudrAssessmentEngine = createPendingAssessmentEngine(),
) {
  async function run(
    auth: AuthContext,
    request: AuditContext,
    body: RunAssessmentInput,
    idempotencyKey: string,
  ) {
    assertOperatorRole(auth, "create EUDR assessments");
    const organizationId = auth.organizationId!;
    return withContext(pool, auth, async (client) => {
      await repository.lockAssessmentKey(client, organizationId, idempotencyKey);
      const existing = await repository.getAssessmentByIdempotencyKey(client, organizationId, idempotencyKey);
      if (existing) {
        const existingPlotIds = Array.isArray(existing.request_payload?.plotIds)
          ? existing.request_payload.plotIds.filter((value): value is string => typeof value === "string")
          : [];
        if (JSON.stringify(existingPlotIds) !== JSON.stringify(body.plotIds)) {
          throw conflict(
            "IDEMPOTENCY_KEY_REUSED",
            "The idempotency key was already used for another plot selection.",
          );
        }
        return { assessment: repository.assessmentJson(existing), created: false };
      }

      const apiConfig = await client.query<{
        eudr_v2_enabled: boolean;
        eudr_v2_assessments_enabled: boolean;
      }>(
        `SELECT eudr_v2_enabled, eudr_v2_assessments_enabled
           FROM organization_api_config
          WHERE organization_id = $1`,
        [organizationId],
      );
      assertAssessmentsEnabled(apiConfig.rows[0] ?? null);

      const plotCount = await repository.countPlotsByIds(client, organizationId, body.plotIds);
      if ((plotCount?.count ?? 0) !== body.plotIds.length) {
        throw new AppError(400, "PLOT_NOT_FOUND", "One or more plots do not exist in this organization.");
      }

      const preflight = assertPreflight(await engine.preflight(client, {
        organizationId,
        assessmentId: null,
        idempotencyKey,
        plotIds: body.plotIds,
        ruleVersion: body.ruleVersion,
        requestedBy: auth.userId,
      }));

      const assessment = await repository.insertAssessment(client, [
        organizationId,
        idempotencyKey,
        preflight.phase,
        body.ruleVersion,
        JSON.stringify(preflight.sourceVersions ?? {}),
        JSON.stringify({ plotIds: body.plotIds }),
        JSON.stringify(preflight.summary),
        auth.userId,
      ]);
      let assessmentRow = assessment!;
      await repository.insertAssessmentPlots(client, organizationId, assessment!.id, body.plotIds);
      if (preflight.plotResults) {
        const plotResultEntries = body.plotIds
          .map((plotId) => [plotId, preflight.plotResults?.[plotId]] as const)
          .filter((entry): entry is readonly [string, Record<string, unknown>] => Boolean(entry[1]));
        if (plotResultEntries.length) {
          const runtimeConfigured = Boolean(
            preflight.sourceVersions &&
            typeof preflight.sourceVersions === "object" &&
            preflight.sourceVersions !== null &&
            (preflight.sourceVersions as { copernicusConfigured?: unknown }).copernicusConfigured === true,
          );
          const allFactors: RiskFactorRowInput[] = [];
          const risks = plotResultEntries.map(([, result]) => {
            const risk = result.preflight && typeof result.preflight === "object"
              ? (result.preflight as { risk?: unknown }).risk
              : undefined;
            return risk === "low" || risk === "medium" || risk === "high" ? risk : null;
          });
          const enhancedResults = plotResultEntries.map(([plotId, result]) => {
            if (!result.preflight || typeof result.preflight !== "object" || result.preflight === null) {
              return result;
            }
            const derived = deriveWeightedRiskFactors(
              plotId,
              result.preflight as Record<string, unknown>,
              runtimeConfigured,
            );
            allFactors.push(...derived.factors);
            return {
              ...result,
              preflight: {
                ...(result.preflight as Record<string, unknown>),
                weightedRiskScore: derived.weightedRiskScore,
              },
            };
          });
          await repository.updateAssessmentPlotResults(
            client,
            organizationId,
            assessment!.id,
            plotResultEntries.map(([plotId]) => plotId),
            risks,
            enhancedResults,
          );
          await repository.replaceAssessmentRiskFactorsForPlots(
            client,
            organizationId,
            assessment!.id,
            plotResultEntries.map(([plotId]) => plotId),
            allFactors,
          );
          await repository.updateAssessmentRiskFromPlots(client, organizationId, assessment!.id);
          const refreshed = await repository.getAssessmentById(client, organizationId, assessment!.id);
          if (refreshed) assessmentRow = refreshed;
        }
      }

      await writeAudit(client, request, auth, "eudr.assessment.run", "eudr_assessment", assessment!.id, {
        organizationId,
        plotCount: body.plotIds.length,
        ruleVersion: body.ruleVersion,
      });

      return { assessment: repository.assessmentJson(assessmentRow), created: true };
    });
  }

  async function get(auth: AuthContext, id: string) {
    assertOperatorRole(auth, "read EUDR assessments");
    const organizationId = auth.organizationId!;
    return withContext(pool, auth, async (client) => {
      const assessment = await repository.getAssessmentById(client, organizationId, id);
      if (!assessment) throw notFound("EUDR assessment");
      const plots = await repository.listAssessmentPlots(client, organizationId, id);
      return {
        ...repository.assessmentJson(assessment),
        plots: plots.map((row) => ({
          plotId: row.plot_id,
          forest2020: row.forest_2020,
          forestAreaHa: toNumber(row.forest_area_ha),
          forestSharePct: toNumber(row.forest_share_pct),
          baselineConfidence: toNumber(row.baseline_confidence),
          changeDetected: row.change_detected,
          changeScore: toNumber(row.change_score),
          firstChangeDate: row.first_change_date?.toISOString().slice(0, 10) ?? null,
          changeConfidence: toNumber(row.change_confidence),
          risk: row.risk,
          result: row.result ?? {},
          createdAt: row.created_at.toISOString(),
          updatedAt: row.updated_at.toISOString(),
        })),
      };
    });
  }

  async function evidence(auth: AuthContext, id: string) {
    assertOperatorRole(auth, "read EUDR evidence");
    const organizationId = auth.organizationId!;
    return withContext(pool, auth, async (client) => {
      const assessment = await repository.getAssessmentById(client, organizationId, id);
      if (!assessment) throw notFound("EUDR assessment");
      const evidence = await repository.listAssessmentEvidence(client, organizationId, id);
      return {
        assessmentId: id,
        count: evidence.length,
        items: evidence.map((row) => ({
          id: row.id,
          plotId: row.plot_id,
          source: row.source,
          sourceVersion: row.source_version,
          acquisitionDate: row.acquisition_date?.toISOString().slice(0, 10) ?? null,
          storageKey: row.storage_key,
          mimeType: row.mime_type,
          sha256: row.sha256,
          metadata: row.metadata ?? {},
          createdAt: row.created_at.toISOString(),
        })),
      };
    });
  }

  return { run, get, evidence };
}

