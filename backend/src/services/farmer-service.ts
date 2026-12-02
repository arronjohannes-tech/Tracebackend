import type { Pool } from "pg";
import { z } from "zod";
import { writeAudit, type AuditContext } from "../audit.js";
import { withContext } from "../db.js";
import { notFound } from "../errors.js";
import { uuidSchema } from "../http.js";
import * as repository from "../repositories/farmer-repository.js";
import type { AuthContext } from "../types.js";

const text = (max: number) => z.string().trim().max(max);
const size = z.number().min(0).max(99_999_999).nullable();

const farmerFields = {
    code: z.number().int().positive().max(2_000_000_000),
    name: z.string().trim().min(1).max(200),
    sex: text(20).default(""),
    kebele: text(100).default(""),
    totalLandHoldingSize: size.default(null),
    coffeeFarmUnitSize: size.default(null),
    geometryType: text(40).default("point"),
    latitude: z.number().min(-90).max(90).nullable().default(null),
    longitude: z.number().min(-180).max(180).nullable().default(null),
    altitude: z.number().min(-1000).max(9000).nullable().default(null),
};

export const farmerCreateSchema = z.object({ ...farmerFields, code: farmerFields.code.optional() });
export const farmerPatchSchema = z.object(farmerFields).partial().refine(
    (value) => Object.keys(value).length > 0,
    "At least one field is required.",
);
export const farmerImportSchema = z.object({
    farmers: z.array(z.object(farmerFields)).min(1).max(2000),
});
export const farmerDeleteSchema = z.object({ ids: z.array(uuidSchema).min(1).max(500) });

export function createFarmerService(pool: Pool) {
    return {
        list: (auth: AuthContext, organizationId: string) =>
            withContext(pool, auth, (client) => repository.listFarmers(client, organizationId)),

        async get(auth: AuthContext, organizationId: string, id: string) {
            const farmer = await withContext(pool, auth, (client) =>
                repository.getFarmer(client, organizationId, id));
            if (!farmer) throw notFound("Farmer");
            return farmer;
        },

        create(
            auth: AuthContext,
            request: AuditContext,
            organizationId: string,
            input: z.infer<typeof farmerCreateSchema>,
        ) {
            return withContext(pool, auth, async (client) => {
                const code = input.code ?? await repository.nextFarmerCode(client, organizationId);
                const farmer = await repository.insertFarmer(client, organizationId, auth.userId, { ...input, code });
                await writeAudit(client, request, auth, "farmer.create", "farmer", farmer.id, {
                    organizationId,
                    code: farmer.code,
                });
                return farmer;
            });
        },

        update(
            auth: AuthContext,
            request: AuditContext,
            organizationId: string,
            id: string,
            patch: z.infer<typeof farmerPatchSchema>,
        ) {
            return withContext(pool, auth, async (client) => {
                const current = await repository.getFarmer(client, organizationId, id);
                if (!current) throw notFound("Farmer");
                const merged = z.object(farmerFields).parse({
                    code: current.code,
                    name: current.name,
                    sex: current.sex,
                    kebele: current.kebele,
                    totalLandHoldingSize: current.totalLandHoldingSize,
                    coffeeFarmUnitSize: current.coffeeFarmUnitSize,
                    geometryType: current.geometryType,
                    latitude: current.latitude,
                    longitude: current.longitude,
                    altitude: current.altitude,
                    ...patch,
                });
                const farmer = await repository.updateFarmer(client, organizationId, id, merged);
                if (!farmer) throw notFound("Farmer");
                await writeAudit(client, request, auth, "farmer.update", "farmer", id, {
                    organizationId,
                    fields: Object.keys(patch),
                });
                return farmer;
            });
        },

        remove(auth: AuthContext, request: AuditContext, organizationId: string, ids: readonly string[]) {
            return withContext(pool, auth, async (client) => {
                const deleted = await repository.deleteFarmers(client, organizationId, ids);
                if (deleted.length === 0) throw notFound("Farmer");
                await writeAudit(client, request, auth, "farmer.delete", "farmer", deleted.length === 1 ? deleted[0]! : null, {
                    organizationId,
                    count: deleted.length,
                });
                return { deleted: deleted.length, ids: deleted };
            });
        },

        importMany(
            auth: AuthContext,
            request: AuditContext,
            organizationId: string,
            farmers: z.infer<typeof farmerImportSchema>["farmers"],
        ) {
            return withContext(pool, auth, async (client) => {
                let created = 0;
                let updated = 0;
                for (const farmer of farmers) {
                    if (await repository.upsertFarmer(client, organizationId, auth.userId, farmer)) created += 1;
                    else updated += 1;
                }
                await writeAudit(client, request, auth, "farmer.import", "farmer", null, {
                    organizationId,
                    created,
                    updated,
                });
                return { created, updated };
            });
        },
    };
}
