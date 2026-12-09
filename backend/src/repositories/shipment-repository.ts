import type { PoolClient } from "pg";
import { queryMany, queryOne } from "../db.js";
import { conflict } from "../errors.js";

export const shipmentStatuses = ["planned", "in_transit", "arrived", "cancelled"] as const;
export type ShipmentStatus = (typeof shipmentStatuses)[number];

export type ShipmentInput = {
    reference: string;
    hsCode: string;
    customerId: string;
    supplierIds: string[];
    products: Array<{
        productId: string;
        quantityKg: number;
    }>;
    producerAllocations: Array<{
        producerId: string;
        quantityKg: number;
        farms: Array<{
            farmName: string;
            quantityKg: number;
        }>;
    }>;
    originCountry: string;
    originRegion: string;
    destination: string;
    status: ShipmentStatus;
    expectedArrival: string | null;
    notes: string;
};

type ShipmentRow = {
    id: string;
    reference: string;
    product: string;
    hs_code: string;
    quantity_kg: string;
    customer_id: string | null;
    customer_name: string | null;
    customer_type: string | null;
    origin_country: string;
    origin_region: string;
    supplier_id: string | null;
    supplier_name: string | null;
    destination: string;
    status: ShipmentStatus;
    expected_arrival: string | null;
    notes: string;
    suppliers: Array<{
        id: string;
        name: string;
        type: string;
        position: number;
    }> | null;
    products: Array<{
        productId: string;
        name: string;
        shortText: string;
        productType: "I" | "N";
        weight: number | null;
        volume: number | null;
        legalRequirement: boolean;
        legalRequirementName: string;
        quantityKg: number;
        position: number;
    }> | null;
    producer_allocations: Array<{
        producerId: string;
        producerName: string;
        quantityKg: number;
        position: number;
        farms: Array<{
            farmName: string;
            quantityKg: number;
            position: number;
        }>;
    }> | null;
    created_at: Date;
    updated_at: Date;
};

const selectColumns = `
  s.id, s.reference, s.product, s.hs_code, s.quantity_kg, s.customer_id,
  cust.name AS customer_name, cust.supplier_type AS customer_type,
  s.origin_country, s.origin_region, s.supplier_id, sup.name AS supplier_name, s.destination, s.status,
  to_char(s.expected_arrival, 'YYYY-MM-DD') AS expected_arrival,
  s.notes, s.created_at, s.updated_at,
  ss.suppliers, sp.products, spa.producer_allocations`;
const fromClause = `
  FROM shipments s
  LEFT JOIN suppliers sup ON sup.organization_id = s.organization_id AND sup.id = s.supplier_id
  LEFT JOIN suppliers cust ON cust.organization_id = s.organization_id AND cust.id = s.customer_id
  LEFT JOIN LATERAL (
    SELECT jsonb_agg(
      jsonb_build_object(
        'id', su.id,
        'name', su.name,
        'type', su.supplier_type,
        'position', rel.position
      )
      ORDER BY rel.position, rel.created_at
    ) AS suppliers
    FROM shipment_suppliers rel
    JOIN suppliers su ON su.organization_id = rel.organization_id AND su.id = rel.supplier_id
    WHERE rel.organization_id = s.organization_id AND rel.shipment_id = s.id
  ) ss ON true
  LEFT JOIN LATERAL (
    SELECT jsonb_agg(
      jsonb_build_object(
        'productId', p.id,
        'name', COALESCE(NULLIF(p.name_json->>'de', ''), NULLIF(p.name_json->>'en', ''), ''),
        'shortText', COALESCE(NULLIF(p.short_text_json->>'de', ''), NULLIF(p.short_text_json->>'en', ''), ''),
        'productType', p.product_type,
        'weight', p.weight,
        'volume', p.volume,
        'legalRequirement', p.legal_requirement,
        'legalRequirementName', p.legal_requirement_name,
        'quantityKg', rel.quantity_kg,
        'position', rel.position
      )
      ORDER BY rel.position, rel.created_at
    ) AS products
    FROM shipment_products rel
    JOIN products p ON p.organization_id = rel.organization_id AND p.id = rel.product_id
    WHERE rel.organization_id = s.organization_id AND rel.shipment_id = s.id
  ) sp ON true
  LEFT JOIN LATERAL (
    SELECT jsonb_agg(
      jsonb_build_object(
        'producerId', pa.producer_id,
        'producerName', su.name,
        'quantityKg', pa.quantity_kg,
        'position', pa.position,
        'farms', COALESCE(fa.farms, '[]'::jsonb)
      )
      ORDER BY pa.position, pa.created_at
    ) AS producer_allocations
    FROM shipment_producer_allocations pa
    JOIN suppliers su ON su.organization_id = pa.organization_id AND su.id = pa.producer_id
    LEFT JOIN LATERAL (
      SELECT jsonb_agg(
        jsonb_build_object(
          'farmName', farm.farm_name,
          'quantityKg', farm.quantity_kg,
          'position', farm.position
        )
        ORDER BY farm.position, farm.created_at
      ) AS farms
      FROM shipment_producer_farm_allocations farm
      WHERE farm.organization_id = pa.organization_id AND farm.producer_allocation_id = pa.id
    ) fa ON true
    WHERE pa.organization_id = s.organization_id AND pa.shipment_id = s.id
  ) spa ON true`;

const PARTNER_TYPES = ["C", "P", "D"] as const;

function normalizePartnerType(value: string | null | undefined) {
    const upper = (value ?? "").trim().toUpperCase();
    if (PARTNER_TYPES.includes(upper as (typeof PARTNER_TYPES)[number])) return upper;
    return "";
}

function normalizeProducerAllocations(values: Array<{
    producerId: string;
    quantityKg: number;
    farms: Array<{ farmName: string; quantityKg: number }>;
}>) {
    const byProducer = new Map<string, {
        producerId: string;
        quantityKg: number;
        farms: Array<{ farmName: string; quantityKg: number }>;
    }>();
    for (const value of values) {
        const quantityKg = Number(value.quantityKg);
        const farms = Array.isArray(value.farms) ? value.farms : [];
        const existing = byProducer.get(value.producerId);
        if (!existing) {
            byProducer.set(value.producerId, {
                producerId: value.producerId,
                quantityKg,
                farms: farms.map((farm) => ({
                    farmName: farm.farmName.trim(),
                    quantityKg: Number(farm.quantityKg),
                })),
            });
            continue;
        }
        existing.quantityKg += quantityKg;
        for (const farm of farms) {
            const farmName = farm.farmName.trim();
            const farmEntry = existing.farms.find((item) => item.farmName.toLowerCase() === farmName.toLowerCase());
            if (farmEntry) {
                farmEntry.quantityKg += Number(farm.quantityKg);
            } else {
                existing.farms.push({ farmName, quantityKg: Number(farm.quantityKg) });
            }
        }
    }
    const normalized = [...byProducer.values()];
    for (const allocation of normalized) {
        if (allocation.quantityKg <= 0) {
            throw conflict("SHIPMENT_PRODUCER_ALLOCATION_INVALID", "Producer quantities must be positive.", {
                producerId: allocation.producerId,
            });
        }
        const farmTotal = allocation.farms.reduce((sum, farm) => sum + Number(farm.quantityKg), 0);
        if (allocation.farms.length > 0 && Math.abs(farmTotal - allocation.quantityKg) > 0.0005) {
            throw conflict(
                "SHIPMENT_PRODUCER_FARM_ALLOCATION_MISMATCH",
                "Farm quantities must equal the producer quantity.",
                { producerId: allocation.producerId, expectedQuantityKg: allocation.quantityKg, farmQuantityKg: farmTotal },
            );
        }
    }
    return normalized;
}

type PartnerView = {
    id: string;
    name: string;
    type: string;
    role: "customer" | "supplier";
    position: number;
    total: number;
};

function withTotals(partners: Omit<PartnerView, "total">[]) {
    const total = partners.length;
    return partners.map((partner) => ({ ...partner, total }));
}

async function replaceShipmentProducerAllocations(
    client: PoolClient,
    organizationId: string,
    shipmentId: string,
    producerAllocations: Array<{
        producerId: string;
        quantityKg: number;
        farms: Array<{ farmName: string; quantityKg: number }>;
    }>,
) {
    await client.query(
        "DELETE FROM shipment_producer_allocations WHERE organization_id = $1 AND shipment_id = $2",
        [organizationId, shipmentId],
    );
    for (const [producerIndex, allocation] of producerAllocations.entries()) {
        const inserted = await queryOne<{ id: string }>(client,
            `INSERT INTO shipment_producer_allocations
              (organization_id, shipment_id, producer_id, quantity_kg, position)
             VALUES ($1, $2, $3, $4, $5)
             RETURNING id`,
            [organizationId, shipmentId, allocation.producerId, allocation.quantityKg, producerIndex + 1],
        );
        for (const [farmIndex, farm] of allocation.farms.entries()) {
            await client.query(
                `INSERT INTO shipment_producer_farm_allocations
                  (organization_id, producer_allocation_id, farm_name, quantity_kg, position)
                 VALUES ($1, $2, $3, $4, $5)`,
                [organizationId, inserted!.id, farm.farmName, farm.quantityKg, farmIndex + 1],
            );
        }
    }
}

export function shipmentJson(row: ShipmentRow) {
    const supplierPartners = Array.isArray(row.suppliers)
        ? row.suppliers.map((supplier) => ({
            id: supplier.id,
            name: supplier.name,
            type: normalizePartnerType(supplier.type),
            role: "supplier" as const,
            position: Number(supplier.position) + 1,
        }))
        : [];
    const customerPartner = row.customer_id
        ? [{
            id: row.customer_id,
            name: row.customer_name ?? "",
            type: normalizePartnerType(row.customer_type),
            role: "customer" as const,
            position: 1,
        }]
        : [];
    const partners = withTotals([
        ...customerPartner,
        ...supplierPartners,
    ]);
    const products = Array.isArray(row.products)
        ? row.products.map((product) => ({
            productId: product.productId,
            name: product.name,
            shortText: product.shortText,
            productType: product.productType,
            weight: product.weight,
            volume: product.volume,
            legalRequirement: product.legalRequirement,
            legalRequirementName: product.legalRequirementName,
            quantityKg: Number(product.quantityKg),
            position: Number(product.position),
        }))
        : [];
    const producerAllocations = Array.isArray(row.producer_allocations)
        ? row.producer_allocations.map((allocation) => ({
            producerId: allocation.producerId,
            producerName: allocation.producerName,
            quantityKg: Number(allocation.quantityKg),
            position: Number(allocation.position),
            farms: (Array.isArray(allocation.farms) ? allocation.farms : []).map((farm) => ({
                farmName: farm.farmName,
                quantityKg: Number(farm.quantityKg),
                position: Number(farm.position),
            })),
        }))
        : [];
    const firstSupplier = supplierPartners[0] ?? null;
    const firstProduct = products[0] ?? null;
    const quantityKg = products.reduce((sum, product) => sum + Number(product.quantityKg), 0);
    const levels = partners.length;
    return {
        id: row.id,
        reference: row.reference,
        product: firstProduct?.name ?? row.product ?? "",
        hsCode: row.hs_code,
        quantityKg: quantityKg > 0 ? quantityKg : Number(row.quantity_kg),
        customerId: row.customer_id,
        customerName: row.customer_name,
        originCountry: row.origin_country,
        originRegion: row.origin_region,
        supplierId: firstSupplier?.id ?? row.supplier_id,
        supplierName: firstSupplier?.name ?? row.supplier_name,
        supplierIds: supplierPartners.map((partner) => partner.id),
        suppliers: supplierPartners,
        levels,
        partners,
        products,
        producerAllocations,
        destination: row.destination,
        status: row.status,
        expectedArrival: row.expected_arrival,
        notes: row.notes,
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
    };
}

export async function listShipments(client: PoolClient, organizationId: string) {
    const rows = await queryMany<ShipmentRow>(client,
        `SELECT ${selectColumns} ${fromClause}
          WHERE s.organization_id = $1 ORDER BY s.created_at DESC LIMIT 500`,
        [organizationId]);
    return rows.map(shipmentJson);
}

export async function listAssignedShipments(client: PoolClient, organizationId: string, userId: string) {
    return queryMany(client, `
      SELECT s.id, s.reference, s.product, s.origin_country AS "originCountry",
             s.origin_region AS "originRegion", s.destination, s.status,
             COALESCE(partners.items, '[]'::jsonb) AS partners
        FROM shipments s
        LEFT JOIN LATERAL (
          SELECT jsonb_agg(jsonb_build_object(
            'id', su.id, 'name', su.name, 'region', su.region, 'type', su.supplier_type
          ) ORDER BY su.name, su.id) AS items
          FROM suppliers su
          WHERE su.organization_id = s.organization_id AND su.supplier_type = 'P'
            AND NOT EXISTS (
              SELECT 1 FROM assigned_partner_completions done
               WHERE done.organization_id = s.organization_id AND done.user_id = $2::uuid
                 AND done.shipment_id = s.id AND done.supplier_id = su.id
            )
            AND (
              EXISTS (SELECT 1 FROM shipment_suppliers ss
                       WHERE ss.organization_id = s.organization_id AND ss.shipment_id = s.id
                         AND ss.supplier_id = su.id)
              OR EXISTS (SELECT 1 FROM shipment_producer_allocations pa
                          WHERE pa.organization_id = s.organization_id AND pa.shipment_id = s.id
                            AND pa.producer_id = su.id)
              OR s.customer_id = su.id
            )
        ) partners ON true
       WHERE s.organization_id = $1 AND EXISTS (
         SELECT 1 FROM charges c
          WHERE c.organization_id = s.organization_id AND c.shipment_id = s.id
            AND c.status = 'assigned' AND c.assignment_notified_at IS NOT NULL
            AND (c.agent_user_id = $2::uuid OR EXISTS (
              SELECT 1 FROM user_group_members gm
               WHERE gm.organization_id = c.organization_id
                 AND gm.group_id = c.agent_group_id AND gm.member_key = $2::text
            ))
       )
       ORDER BY s.created_at DESC, s.id`, [organizationId, userId]);
}

export async function getShipment(client: PoolClient, organizationId: string, id: string) {
    const row = await queryOne<ShipmentRow>(client,
        `SELECT ${selectColumns} ${fromClause} WHERE s.organization_id = $1 AND s.id = $2`,
        [organizationId, id]);
    return row ? shipmentJson(row) : null;
}

export async function insertShipment(
    client: PoolClient,
    organizationId: string,
    userId: string,
    input: ShipmentInput,
) {
    const normalized = await normalizeShipmentInput(client, organizationId, input);
    const created = await queryOne<{ id: string }>(client,
        `INSERT INTO shipments
           (organization_id, reference, product, hs_code, quantity_kg, origin_country, origin_region,
            supplier_id, customer_id, destination, status, expected_arrival, notes, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         RETURNING id`,
        [
            organizationId, normalized.reference, normalized.product, normalized.hsCode, normalized.quantityKg,
            normalized.originCountry, normalized.originRegion, normalized.primarySupplierId, normalized.customerId,
            normalized.destination, normalized.status, normalized.expectedArrival, normalized.notes, userId,
        ]);
    await replaceShipmentSuppliers(client, organizationId, created!.id, normalized.supplierIds);
    await replaceShipmentProducts(client, organizationId, created!.id, normalized.products);
    await replaceShipmentProducerAllocations(client, organizationId, created!.id, normalized.producerAllocations);
    return getShipment(client, organizationId, created!.id);
}

export async function updateShipment(
    client: PoolClient,
    organizationId: string,
    id: string,
    input: ShipmentInput,
) {
    const normalized = await normalizeShipmentInput(client, organizationId, input);
    const shipment = await queryOne<{ id: string }>(client,
        "SELECT id FROM shipments WHERE organization_id = $1 AND id = $2 FOR UPDATE",
        [organizationId, id]);
    if (!shipment) return null;
    const incompatiblePlot = await queryOne<{ id: string }>(client,
        `SELECT id FROM plots
          WHERE organization_id = $1 AND shipment_id = $2
            AND (supplier_id IS NULL OR NOT (supplier_id = ANY($3::uuid[])))
          LIMIT 1`,
        [organizationId, id, [...new Set([
            ...normalized.supplierIds,
            ...normalized.producerAllocations.map((allocation) => allocation.producerId),
            ...(normalized.customerId ? [normalized.customerId] : []),
        ])]]);
    if (incompatiblePlot) {
        throw conflict("SHIPMENT_SUPPLIER_MISMATCH", "A shipment must retain the suppliers linked to its plots.");
    }
    const updated = await queryOne<{ id: string }>(client,
        `UPDATE shipments
            SET reference = $3, product = $4, hs_code = $5, quantity_kg = $6, origin_country = $7,
                origin_region = $8, supplier_id = $9, customer_id = $10, destination = $11, status = $12,
                expected_arrival = $13, notes = $14
          WHERE organization_id = $1 AND id = $2
          RETURNING id`,
        [
            organizationId, id, normalized.reference, normalized.product, normalized.hsCode, normalized.quantityKg,
            normalized.originCountry, normalized.originRegion, normalized.primarySupplierId, normalized.customerId,
            normalized.destination, normalized.status, normalized.expectedArrival, normalized.notes,
        ]);
    if (updated) {
        await replaceShipmentSuppliers(client, organizationId, id, normalized.supplierIds);
        await replaceShipmentProducts(client, organizationId, id, normalized.products);
        await replaceShipmentProducerAllocations(client, organizationId, id, normalized.producerAllocations);
    }
    return updated ? getShipment(client, organizationId, updated.id) : null;
}

export async function deleteShipment(client: PoolClient, organizationId: string, id: string) {
    const shipment = await queryOne<{ id: string }>(client,
        "SELECT id FROM shipments WHERE organization_id = $1 AND id = $2 FOR UPDATE",
        [organizationId, id]);
    if (!shipment) return false;
    const linkedPlot = await queryOne<{ id: string }>(client,
        "SELECT id FROM plots WHERE organization_id = $1 AND shipment_id = $2 LIMIT 1",
        [organizationId, id]);
    if (linkedPlot) {
        throw conflict("SHIPMENT_IN_USE", "A shipment linked to a plot cannot be deleted.");
    }
    const deleted = await queryOne<{ id: string }>(client,
        "DELETE FROM shipments WHERE organization_id = $1 AND id = $2 RETURNING id",
        [organizationId, id]);
    return Boolean(deleted);
}

async function normalizeShipmentInput(client: PoolClient, organizationId: string, input: ShipmentInput) {
    const uniqueSupplierIds = dedupeIds(input.supplierIds);
    const uniqueProducts = dedupeProducts(input.products);
    if (!input.customerId) {
        throw conflict("SHIPMENT_CUSTOMER_REQUIRED", "A shipment must have a customer.");
    }
    if (uniqueSupplierIds.length === 0) {
        throw conflict("SHIPMENT_SUPPLIER_REQUIRED", "A shipment must include at least one supplier.");
    }
    if (uniqueProducts.length === 0) {
        throw conflict("SHIPMENT_PRODUCT_REQUIRED", "A shipment must include at least one product.");
    }
    const firstProductEntry = uniqueProducts[0];
    if (!firstProductEntry) {
        throw conflict("SHIPMENT_PRODUCT_REQUIRED", "A shipment must include at least one product.");
    }
    await assertCustomerType(client, organizationId, input.customerId);
    await assertSupplierTypes(client, organizationId, uniqueSupplierIds);
    await assertProductIds(client, organizationId, uniqueProducts.map((item) => item.productId));
    const producerAllocations = normalizeProducerAllocations(input.producerAllocations);
    await assertProducerTypes(client, organizationId, producerAllocations.map((item) => item.producerId));

    const quantityKg = uniqueProducts.reduce((sum, item) => sum + Number(item.quantityKg), 0);
    const producerQuantityKg = producerAllocations.reduce((sum, item) => sum + Number(item.quantityKg), 0);
    if (producerAllocations.length > 0 && Math.abs(producerQuantityKg - quantityKg) > 0.0005) {
        throw conflict(
            "SHIPMENT_PRODUCER_ALLOCATION_MISMATCH",
            "The sum of producer quantities must equal the shipment quantity.",
            { expectedQuantityKg: quantityKg, producerQuantityKg },
        );
    }
    const firstProduct = await queryOne<{ name: string }>(client,
        `SELECT COALESCE(NULLIF(name_json->>'de', ''), NULLIF(name_json->>'en', ''), '') AS name
           FROM products WHERE organization_id = $1 AND id = $2`,
        [organizationId, firstProductEntry.productId]);

    return {
        reference: input.reference,
        hsCode: input.hsCode,
        customerId: input.customerId,
        supplierIds: uniqueSupplierIds,
        products: uniqueProducts,
        producerAllocations,
        originCountry: input.originCountry,
        originRegion: input.originRegion,
        destination: input.destination,
        status: input.status,
        expectedArrival: input.expectedArrival,
        notes: input.notes,
        quantityKg,
        product: firstProduct?.name ?? "",
        primarySupplierId: uniqueSupplierIds[0] ?? null,
    };
}

function dedupeIds(values: string[]) {
    const seen = new Set<string>();
    const next: string[] = [];
    for (const value of values) {
        if (!value || seen.has(value)) continue;
        seen.add(value);
        next.push(value);
    }
    return next;
}

function dedupeProducts(values: Array<{ productId: string; quantityKg: number }>) {
    const seen = new Set<string>();
    const next: Array<{ productId: string; quantityKg: number }> = [];
    for (const value of values) {
        if (!value?.productId || seen.has(value.productId)) continue;
        seen.add(value.productId);
        next.push({ productId: value.productId, quantityKg: Number(value.quantityKg) });
    }
    return next;
}

async function assertCustomerType(client: PoolClient, organizationId: string, customerId: string) {
    const row = await queryOne<{ supplier_type: string | null }>(client,
        "SELECT supplier_type FROM suppliers WHERE organization_id = $1 AND id = $2",
        [organizationId, customerId]);
    if (!row) throw conflict("SHIPMENT_CUSTOMER_NOT_FOUND", "The selected customer does not exist.");
    if (normalizePartnerType(row.supplier_type) !== "C") {
        throw conflict("SHIPMENT_CUSTOMER_TYPE_INVALID", "Only partners with type C are allowed as customer.");
    }
}

async function assertSupplierTypes(client: PoolClient, organizationId: string, supplierIds: string[]) {
    const rows = await queryMany<{ id: string; supplier_type: string | null }>(client,
        `SELECT id, supplier_type FROM suppliers
          WHERE organization_id = $1 AND id = ANY($2::uuid[])`,
        [organizationId, supplierIds]);
    if (rows.length !== supplierIds.length) {
        throw conflict("SHIPMENT_SUPPLIER_NOT_FOUND", "At least one selected supplier does not exist.");
    }
    const invalid = rows.find((row) => !["D", "P"].includes(normalizePartnerType(row.supplier_type)));
    if (invalid) {
        throw conflict("SHIPMENT_SUPPLIER_TYPE_INVALID", "Only partners with type D or P are allowed as supplier.");
    }
}

async function assertProducerTypes(client: PoolClient, organizationId: string, producerIds: string[]) {
    if (!producerIds.length) return;
    const rows = await queryMany<{ id: string; supplier_type: string | null }>(client,
        `SELECT id, supplier_type FROM suppliers
          WHERE organization_id = $1 AND id = ANY($2::uuid[])`,
        [organizationId, producerIds]);
    if (rows.length !== producerIds.length) {
        throw conflict("SHIPMENT_PRODUCER_NOT_FOUND", "At least one selected producer does not exist.");
    }
    const invalid = rows.find((row) => normalizePartnerType(row.supplier_type) !== "P");
    if (invalid) {
        throw conflict("SHIPMENT_PRODUCER_TYPE_INVALID", "Only partners with type P are allowed as producer.");
    }
}

async function assertProductIds(client: PoolClient, organizationId: string, productIds: string[]) {
    const rows = await queryMany<{ id: string }>(client,
        "SELECT id FROM products WHERE organization_id = $1 AND id = ANY($2::uuid[])",
        [organizationId, productIds]);
    if (rows.length !== productIds.length) {
        throw conflict("SHIPMENT_PRODUCT_NOT_FOUND", "At least one selected product does not exist.");
    }
}

async function replaceShipmentSuppliers(client: PoolClient, organizationId: string, shipmentId: string, supplierIds: string[]) {
    await client.query(
        "DELETE FROM shipment_suppliers WHERE organization_id = $1 AND shipment_id = $2",
        [organizationId, shipmentId],
    );
    for (let index = 0; index < supplierIds.length; index += 1) {
        await client.query(
            `INSERT INTO shipment_suppliers (organization_id, shipment_id, supplier_id, position)
             VALUES ($1, $2, $3, $4)`,
            [organizationId, shipmentId, supplierIds[index], index + 1],
        );
    }
}

async function replaceShipmentProducts(
    client: PoolClient,
    organizationId: string,
    shipmentId: string,
    products: Array<{ productId: string; quantityKg: number }>,
) {
    await client.query(
        "DELETE FROM shipment_products WHERE organization_id = $1 AND shipment_id = $2",
        [organizationId, shipmentId],
    );
    for (const [index, product] of products.entries()) {
        await client.query(
            `INSERT INTO shipment_products (organization_id, shipment_id, product_id, quantity_kg, position)
             VALUES ($1, $2, $3, $4, $5)`,
            [organizationId, shipmentId, product.productId, product.quantityKg, index + 1],
        );
    }
}

export async function listProducts(client: PoolClient, organizationId: string) {
    const rows = await queryMany<{
        id: string;
        name_json: Record<string, string> | null;
        short_text_json: Record<string, string> | null;
        product_type: "I" | "N";
        weight: string | null;
        volume: string | null;
        legal_requirement: boolean;
        legal_requirement_name: string;
        created_at: Date;
        updated_at: Date;
    }>(client,
        `SELECT id, name_json, short_text_json, product_type, weight, volume,
                legal_requirement, legal_requirement_name, created_at, updated_at
           FROM products
          WHERE organization_id = $1
          ORDER BY created_at DESC`,
        [organizationId]);
    return rows.map((row) => ({
        id: row.id,
        name: row.name_json ?? {},
        shortText: row.short_text_json ?? {},
        productType: row.product_type,
        weight: row.weight === null ? null : Number(row.weight),
        volume: row.volume === null ? null : Number(row.volume),
        legalRequirement: row.legal_requirement,
        legalRequirementName: row.legal_requirement_name,
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
    }));
}
