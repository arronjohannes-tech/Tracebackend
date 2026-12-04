import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import type { AppConfig } from "../config.js";
import { AppError } from "../errors.js";
import { authOf, parse, sendData, uuidSchema } from "../http.js";
import {
  createCopernicusAssessmentEngine,
  createEudrAssessmentService,
  runAssessmentSchema,
} from "../services/eudr-assessment-service.js";

function requireIdempotencyKey(request: FastifyRequest): string {
  const key = request.headers["idempotency-key"];
  if (typeof key !== "string" || key.length < 8 || key.length > 200) {
    throw new AppError(400, "IDEMPOTENCY_KEY_REQUIRED", "A valid Idempotency-Key header is required.");
  }
  return key;
}

export async function registerEudrAssessmentRoutes(
  app: FastifyInstance,
  pool: Pool,
  _config: AppConfig,
  authenticate: (request: FastifyRequest) => Promise<void>,
): Promise<void> {
  const protectedRoute = { preHandler: authenticate };
  const service = createEudrAssessmentService(pool, createCopernicusAssessmentEngine());

  app.post("/api/v1/eudr/assessments/run", protectedRoute, async (request, reply) => {
    const body = parse(runAssessmentSchema, request.body);
    const idempotencyKey = requireIdempotencyKey(request);
    const result = await service.run(authOf(request), request, body, idempotencyKey);
    return sendData(reply, result.assessment, result.created ? 201 : 200);
  });

  app.get("/api/v1/eudr/assessments/:id", protectedRoute, async (request, reply) => {
    const { id } = parse(z.object({ id: uuidSchema }), request.params);
    return sendData(reply, await service.get(authOf(request), id));
  });

  app.get("/api/v1/eudr/evidence/:id", protectedRoute, async (request, reply) => {
    const { id } = parse(z.object({ id: uuidSchema }), request.params);
    return sendData(reply, await service.evidence(authOf(request), id));
  });
}

