import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import type { AppConfig } from "../config.js";
import { authOf, organizationFromRequest, parse, requireRoles, sendData, uuidSchema } from "../http.js";
import {
    createFarmerService,
    farmerCreateSchema,
    farmerDeleteSchema,
    farmerImportSchema,
    farmerPatchSchema,
} from "../services/farmer-service.js";

const idParams = z.object({ id: uuidSchema });

export async function registerFarmerRoutes(
    app: FastifyInstance,
    pool: Pool,
    _config: AppConfig,
    authenticate: (request: FastifyRequest) => Promise<void>,
): Promise<void> {
    const service = createFarmerService(pool);
    const secured = { preHandler: authenticate };
    const writers = ["system_admin", "org_admin", "reviewer"] as const;
    const removers = ["system_admin", "org_admin"] as const;

    app.get("/api/v1/farmers", secured, async (request, reply) =>
        sendData(reply, await service.list(authOf(request), organizationFromRequest(request))));

    app.get("/api/v1/farmers/:id", secured, async (request, reply) => {
        const { id } = parse(idParams, request.params);
        return sendData(reply, await service.get(authOf(request), organizationFromRequest(request), id));
    });

    app.post("/api/v1/farmers", secured, async (request, reply) => {
        const auth = requireRoles(request, writers);
        const body = parse(farmerCreateSchema, request.body);
        return sendData(reply, await service.create(auth, request, organizationFromRequest(request), body), 201);
    });

    app.post("/api/v1/farmers/import", secured, async (request, reply) => {
        const auth = requireRoles(request, writers);
        const body = parse(farmerImportSchema, request.body);
        return sendData(reply, await service.importMany(auth, request, organizationFromRequest(request), body.farmers));
    });

    app.post("/api/v1/farmers/delete", secured, async (request, reply) => {
        const auth = requireRoles(request, removers);
        const body = parse(farmerDeleteSchema, request.body);
        return sendData(reply, await service.remove(auth, request, organizationFromRequest(request), body.ids));
    });

    app.patch("/api/v1/farmers/:id", secured, async (request, reply) => {
        const auth = requireRoles(request, writers);
        const { id } = parse(idParams, request.params);
        const body = parse(farmerPatchSchema, request.body);
        return sendData(reply, await service.update(auth, request, organizationFromRequest(request), id, body));
    });

    app.delete("/api/v1/farmers/:id", secured, async (request, reply) => {
        const auth = requireRoles(request, removers);
        const { id } = parse(idParams, request.params);
        return sendData(reply, await service.remove(auth, request, organizationFromRequest(request), [id]));
    });
}
