import type { Pool } from "pg";
import { z } from "zod";
import { writeAudit, type AuditContext } from "../audit.js";
import { withContext } from "../db.js";
import { notFound } from "../errors.js";
import * as repository from "../repositories/shipment-repository.js";
import type { AuthContext } from "../types.js";
import { uuidSchema } from "../http.js";

const text = (max: number) => z.string().trim().max(max);
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
    const date = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}, "Invalid calendar date.");
const shipmentProductSchema = z.object({
    productId: uuidSchema,
    quantityKg: z.number().positive().max(999_999_999),
});
const shipmentProducerFarmSchema = z.object({
    farmName: z.string().trim().min(1).max(200),
    quantityKg: z.number().positive().max(999_999_999),
});
const shipmentProducerAllocationSchema = z.object({
    producerId: uuidSchema,
    quantityKg: z.number().positive().max(999_999_999),
    farms: z.array(shipmentProducerFarmSchema).default([]),
});

export const shipmentCreateSchema = z.object({
    reference: z.string().trim().min(1).max(80),
    hsCode: text(20).default("0901"),
    customerId: uuidSchema,
    supplierIds: z.array(uuidSchema).min(1),
    products: z.array(shipmentProductSchema).min(1),
    producerAllocations: z.array(shipmentProducerAllocationSchema).default([]),
    originCountry: text(100).default(""),
    originRegion: text(200).default(""),
    destination: text(200).default(""),
    status: z.enum(repository.shipmentStatuses).default("planned"),
    expectedArrival: isoDate.nullable().default(null),
    notes: text(4000).default(""),
});

export const shipmentPatchSchema = shipmentCreateSchema.partial().refine(
    (value) => Object.keys(value).length > 0,
    "At least one field is required.",
);

export function createShipmentService(pool: Pool) {
    return {
        list: (auth: AuthContext, organizationId: string) =>
            withContext(pool, auth, (client) => repository.listShipments(client, organizationId)),

        listAssigned: (auth: AuthContext, organizationId: string) =>
            withContext(pool, auth, (client) =>
                repository.listAssignedShipments(client, organizationId, auth.userId)),

        async get(auth: AuthContext, organizationId: string, id: string) {
            const shipment = await withContext(pool, auth, (client) =>
                repository.getShipment(client, organizationId, id));
            if (!shipment) throw notFound("Shipment");
            return shipment;
        },

        create(
            auth: AuthContext,
            request: AuditContext,
            organizationId: string,
            input: z.infer<typeof shipmentCreateSchema>,
        ) {
            return withContext(pool, auth, async (client) => {
                const shipment = await repository.insertShipment(client, organizationId, auth.userId, input);
                await writeAudit(client, request, auth, "shipment.create", "shipment", shipment!.id, {
                    organizationId,
                    reference: input.reference,
                });
                return shipment!;
            });
        },

        update(
            auth: AuthContext,
            request: AuditContext,
            organizationId: string,
            id: string,
            patch: z.infer<typeof shipmentPatchSchema>,
        ) {
            return withContext(pool, auth, async (client) => {
                const current = await repository.getShipment(client, organizationId, id);
                if (!current) throw notFound("Shipment");
                const merged = shipmentCreateSchema.parse({
                    reference: current.reference,
                    hsCode: current.hsCode,
                    customerId: current.customerId,
                    supplierIds: current.supplierIds ?? [],
                    products: current.products?.map((product) => ({
                        productId: product.productId,
                        quantityKg: product.quantityKg,
                    })) ?? [],
                    producerAllocations: current.producerAllocations?.map((item) => ({
                        producerId: item.producerId,
                        quantityKg: item.quantityKg,
                        farms: (item.farms ?? []).map((farm) => ({
                            farmName: farm.farmName,
                            quantityKg: farm.quantityKg,
                        })),
                    })) ?? [],
                    originCountry: current.originCountry,
                    originRegion: current.originRegion,
                    destination: current.destination,
                    status: current.status,
                    expectedArrival: current.expectedArrival,
                    notes: current.notes,
                    ...patch,
                });
                const shipment = await repository.updateShipment(client, organizationId, id, merged);
                if (!shipment) throw notFound("Shipment");
                await writeAudit(client, request, auth, "shipment.update", "shipment", id, {
                    organizationId,
                    fields: Object.keys(patch),
                });
                return shipment;
            });
        },

        listProducts: (auth: AuthContext, organizationId: string) =>
            withContext(pool, auth, (client) => repository.listProducts(client, organizationId)),

        remove(auth: AuthContext, request: AuditContext, organizationId: string, id: string) {
            return withContext(pool, auth, async (client) => {
                const deleted = await repository.deleteShipment(client, organizationId, id);
                if (!deleted) throw notFound("Shipment");
                await writeAudit(client, request, auth, "shipment.delete", "shipment", id, { organizationId });
                return { deleted: true as const, id };
            });
        },
    };
}
