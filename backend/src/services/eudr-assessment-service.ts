import type { Pool } from "pg";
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
type EudrAssessmentPreflight = {
  phase: string;
  sourceVersions?: Record<string, unknown>;
  summary: Record<string, unknown>;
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
  preflight(context: EudrAssessmentRunContext): Promise<EudrAssessmentPreflight>;
};

function createPendingAssessmentEngine(): EudrAssessmentEngine {
  return {
    async preflight({ plotIds, ruleVersion }) {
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

const toNumber = (value: string | null) => (value === null ? null : Number(value));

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

      const preflight = assertPreflight(await engine.preflight({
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
      await repository.insertAssessmentPlots(client, organizationId, assessment!.id, body.plotIds);

      await writeAudit(client, request, auth, "eudr.assessment.run", "eudr_assessment", assessment!.id, {
        organizationId,
        plotCount: body.plotIds.length,
        ruleVersion: body.ruleVersion,
      });

      return { assessment: repository.assessmentJson(assessment!), created: true };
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

