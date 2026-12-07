import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import type { AppConfig } from "../config.js";
import { authOf, organizationFromRequest, parse, requireRoles, sendData, uuidSchema } from "../http.js";
import {
  createChargeService,
  generateChargesSchema,
  assignChargeSchema,
  assignedChargeQuerySchema,
  chargeSessionEventSchema,
} from "../services/charge-service.js";

const shipmentQuerySchema = z.object({
  shipmentId: uuidSchema.optional(),
});
const shipmentParamsSchema = z.object({
  shipmentId: uuidSchema,
});
const chargeParamsSchema = z.object({
  id: uuidSchema,
});

export async function registerChargeRoutes(
  app: FastifyInstance,
  pool: Pool,
  _config: AppConfig,
  authenticate: (request: FastifyRequest) => Promise<void>,
): Promise<void> {
  const service = createChargeService(pool);
  const secured = { preHandler: authenticate };
  const writers = ["system_admin", "org_admin", "reviewer", "manager"] as const;
  const sessionActors = ["system_admin", "org_admin", "reviewer", "manager", "field_agent"] as const;

  app.get("/api/v1/charges", secured, async (request, reply) => {
    const query = parse(shipmentQuerySchema, request.query);
    return sendData(reply, await service.list(authOf(request), organizationFromRequest(request), query.shipmentId ?? null));
  });

  app.get("/api/v1/charges/assigned", secured, async (request, reply) => {
    const auth = authOf(request);
    const query = parse(assignedChargeQuerySchema, request.query);
    return sendData(reply, await service.listAssignedForUser(
      auth,
      organizationFromRequest(request),
      query.since ?? null,
      query.limit,
    ));
  });

  app.post("/api/v1/charges/from-shipment/:shipmentId", secured, async (request, reply) => {
    const auth = requireRoles(request, writers);
    const { shipmentId } = parse(shipmentParamsSchema, request.params);
    const body = parse(generateChargesSchema, request.body ?? {});
    return sendData(reply, await service.generateFromShipment(auth, request, organizationFromRequest(request), shipmentId, body), 201);
  });

  app.patch("/api/v1/charges/:id/assignment", secured, async (request, reply) => {
    const auth = requireRoles(request, writers);
    const { id } = parse(chargeParamsSchema, request.params);
    const body = parse(assignChargeSchema, request.body ?? {});
    return sendData(reply, await service.assign(auth, request, organizationFromRequest(request), id, body));
  });

  app.patch("/api/v1/charges/:id/session/start", secured, async (request, reply) => {
    const auth = requireRoles(request, sessionActors);
    const { id } = parse(chargeParamsSchema, request.params);
    const body = parse(chargeSessionEventSchema, request.body ?? {});
    return sendData(reply, await service.startSession(auth, request, organizationFromRequest(request), id, body));
  });

  app.patch("/api/v1/charges/:id/session/end", secured, async (request, reply) => {
    const auth = requireRoles(request, sessionActors);
    const { id } = parse(chargeParamsSchema, request.params);
    const body = parse(chargeSessionEventSchema, request.body ?? {});
    return sendData(reply, await service.endSession(auth, request, organizationFromRequest(request), id, body));
  });
}
