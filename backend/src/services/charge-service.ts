import type { Pool } from "pg";
import { z } from "zod";
import { writeAudit, type AuditContext } from "../audit.js";
import { withContext } from "../db.js";
import { uuidSchema } from "../http.js";
import type { AuthContext } from "../types.js";
import * as repository from "../repositories/charge-repository.js";

export const generateChargesSchema = z.object({
  validateOnly: z.boolean().default(false),
  allowWarnings: z.boolean().default(false),
  overwrite: z.boolean().default(false),
});

export const assignChargeSchema = z.object({
  agentUserId: uuidSchema.nullable().default(null),
  agentGroupId: z.string().trim().max(120).nullable().default(null),
});

export const assignedChargeQuerySchema = z.object({
  since: z.coerce.date().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

export const chargeSessionEventSchema = z.object({
  occurredAt: z.coerce.date().optional(),
});

export function createChargeService(pool: Pool) {
  return {
    list: (auth: AuthContext, organizationId: string, shipmentId?: string | null) =>
      withContext(pool, auth, (client) => repository.listCharges(client, organizationId, shipmentId)),

    listAssignedForUser: (
      auth: AuthContext,
      organizationId: string,
      since: Date | null,
      limit: number,
    ) => withContext(pool, auth, (client) =>
      repository.listAssignedChargesForUser(client, organizationId, auth.userId, since, limit)),

    generateFromShipment: (
      auth: AuthContext,
      request: AuditContext,
      organizationId: string,
      shipmentId: string,
      payload: z.infer<typeof generateChargesSchema>,
    ) => withContext(pool, auth, async (client) => {
      const result = await repository.buildChargesFromShipment(client, organizationId, shipmentId, {
        validateOnly: payload.validateOnly,
        allowWarnings: payload.allowWarnings,
        overwrite: payload.overwrite,
        createdBy: auth.userId,
      });
      await writeAudit(
        client,
        request,
        auth,
        payload.validateOnly ? "charge.validate" : "charge.generate",
        "shipment",
        shipmentId,
        {
          organizationId,
          shipmentId,
          validateOnly: payload.validateOnly,
          overwrite: payload.overwrite,
          warningCount: result.warnings.length,
          chargeCount: result.charges.length,
        },
      );
      return result;
    }),

    assign: (
      auth: AuthContext,
      request: AuditContext,
      organizationId: string,
      chargeId: string,
      payload: z.infer<typeof assignChargeSchema>,
    ) => withContext(pool, auth, async (client) => {
      const assigned = await repository.assignCharge(client, organizationId, chargeId, {
        agentUserId: payload.agentUserId,
        agentGroupId: payload.agentGroupId,
      });
      await writeAudit(client, request, auth, "charge.assign", "charge", chargeId, {
        organizationId,
        chargeId,
        agentUserId: payload.agentUserId,
        agentGroupId: payload.agentGroupId,
      });
      return assigned;
    }),

    startSession: (
      auth: AuthContext,
      request: AuditContext,
      organizationId: string,
      chargeId: string,
      payload: z.infer<typeof chargeSessionEventSchema>,
    ) => withContext(pool, auth, async (client) => {
      const charge = await repository.markChargeSessionStart(
        client,
        organizationId,
        chargeId,
        payload.occurredAt ?? null,
      );
      await writeAudit(client, request, auth, "charge.session.start", "charge", chargeId, {
        organizationId,
        chargeId,
        occurredAt: payload.occurredAt?.toISOString() ?? null,
      });
      return charge;
    }),

    endSession: (
      auth: AuthContext,
      request: AuditContext,
      organizationId: string,
      chargeId: string,
      payload: z.infer<typeof chargeSessionEventSchema>,
    ) => withContext(pool, auth, async (client) => {
      const charge = await repository.markChargeSessionEnd(
        client,
        organizationId,
        chargeId,
        payload.occurredAt ?? null,
      );
      await writeAudit(client, request, auth, "charge.session.end", "charge", chargeId, {
        organizationId,
        chargeId,
        occurredAt: payload.occurredAt?.toISOString() ?? null,
      });
      return charge;
    }),
  };
}
