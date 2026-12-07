import type { PoolClient } from "pg";
import { queryMany, queryOne } from "../db.js";
import { conflict, notFound } from "../errors.js";

type ChargeRow = {
  id: string;
  shipment_id: string;
  shipment_reference: string;
  producer_id: string | null;
  producer_name: string;
  farm_name: string;
  quantity_kg: string;
  status: "draft" | "assigned" | "completed";
  agent_user_id: string | null;
  agent_group_id: string | null;
  warning_codes: string[] | null;
  assignment_notified_at: Date | null;
  assignment_agent_name?: string | null;
  assignment_agent_email?: string | null;
  assignment_location?: string | null;
  transaction_session_id?: string | null;
  session_started_at?: Date | null;
  session_ended_at?: Date | null;
  created_at: Date;
  updated_at: Date;
};

type AssignedChargeRow = ChargeRow & {
  shipment_reference: string;
};

type ProducerAllocation = {
  producerId: string;
  producerName: string;
  quantityKg: number;
  farms: Array<{ farmName: string; quantityKg: number }>;
  inferred: boolean;
};

type ChargeDraft = {
  producerId: string | null;
  producerName: string;
  farmName: string;
  quantityKg: number;
  warningCodes: string[];
};

const scale3 = (value: number) => Math.round(value * 1000) / 1000;

export function chargeJson(row: ChargeRow) {
  return {
    id: row.id,
    shipmentId: row.shipment_id,
    shipmentReference: row.shipment_reference,
    producerId: row.producer_id,
    producerName: row.producer_name,
    farmName: row.farm_name,
    quantityKg: Number(row.quantity_kg),
    status: row.status,
    agentUserId: row.agent_user_id,
    agentGroupId: row.agent_group_id,
    warningCodes: Array.isArray(row.warning_codes) ? row.warning_codes : [],
    assignmentNotifiedAt: row.assignment_notified_at?.toISOString() ?? null,
    assignmentAgentName: row.assignment_agent_name ?? null,
    assignmentAgentEmail: row.assignment_agent_email ?? null,
    assignmentLocation: row.assignment_location ?? null,
    transactionSessionId: row.transaction_session_id ?? null,
    sessionStartedAt: row.session_started_at?.toISOString() ?? null,
    sessionEndedAt: row.session_ended_at?.toISOString() ?? null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export async function listCharges(client: PoolClient, organizationId: string, shipmentId?: string | null) {
  const rows = await queryMany<ChargeRow>(client,
    `SELECT c.id, c.shipment_id, s.reference AS shipment_reference, c.producer_id, c.producer_name,
            c.farm_name, c.quantity_kg, c.status, c.agent_user_id, c.agent_group_id, c.warning_codes,
            c.assignment_notified_at, c.assignment_location, c.transaction_session_id,
            c.session_started_at, c.session_ended_at, c.created_at, c.updated_at
       FROM charges c
       JOIN shipments s ON s.organization_id = c.organization_id AND s.id = c.shipment_id
      WHERE c.organization_id = $1 AND ($2::uuid IS NULL OR c.shipment_id = $2::uuid)
      ORDER BY c.created_at DESC, c.id DESC`,
    [organizationId, shipmentId ?? null]);
  return rows.map(chargeJson);
}

export async function listAssignedChargesForUser(
  client: PoolClient,
  organizationId: string,
  userId: string,
  since: Date | null,
  limit: number,
) {
  const rows = await queryMany<AssignedChargeRow>(client,
    `SELECT c.id, c.shipment_id, s.reference AS shipment_reference, c.producer_id, c.producer_name,
            c.farm_name, c.quantity_kg, c.status, c.agent_user_id, c.agent_group_id, c.warning_codes,
            c.assignment_notified_at,
            u.display_name AS assignment_agent_name,
            u.email AS assignment_agent_email,
            c.assignment_location,
            c.transaction_session_id,
            c.session_started_at,
            c.session_ended_at,
            c.created_at, c.updated_at
       FROM charges c
       JOIN shipments s ON s.organization_id = c.organization_id AND s.id = c.shipment_id
       LEFT JOIN users u ON u.organization_id = c.organization_id AND u.id = c.agent_user_id
      WHERE c.organization_id = $1
        AND c.status = 'assigned'
        AND c.assignment_notified_at IS NOT NULL
        AND ($3::timestamptz IS NULL OR c.assignment_notified_at > $3::timestamptz)
        AND (
          c.agent_user_id = $2
          OR EXISTS (
            SELECT 1
              FROM user_group_members gm
             WHERE gm.organization_id = c.organization_id
               AND gm.group_id = c.agent_group_id
               AND gm.member_key = $2
          )
        )
      ORDER BY c.assignment_notified_at DESC, c.updated_at DESC, c.id DESC
      LIMIT $4`,
    [organizationId, userId, since?.toISOString() ?? null, limit]);
  return rows.map(chargeJson);
}

export async function assignCharge(
  client: PoolClient,
  organizationId: string,
  chargeId: string,
  assignment: { agentUserId: string | null; agentGroupId: string | null },
) {
  if (assignment.agentUserId) {
    const user = await queryOne<{ id: string }>(client,
      `SELECT id FROM users WHERE organization_id = $1 AND id = $2`,
      [organizationId, assignment.agentUserId]);
    if (!user) throw notFound("Agent user");
  }
  if (assignment.agentGroupId) {
    const group = await queryOne<{ group_id: string }>(client,
      `SELECT group_id FROM user_groups WHERE organization_id = $1 AND group_id = $2`,
      [organizationId, assignment.agentGroupId]);
    if (!group) throw notFound("Agent group");
  }
  const row = await queryOne<ChargeRow>(client,
    `UPDATE charges
        SET agent_user_id = $3,
            agent_group_id = $4,
            status = CASE WHEN $3::uuid IS NULL AND NULLIF($4, '') IS NULL THEN 'draft' ELSE 'assigned' END,
            assignment_notified_at = CASE WHEN $3::uuid IS NULL AND NULLIF($4, '') IS NULL THEN assignment_notified_at ELSE now() END,
            assignment_location = CASE
              WHEN $3::uuid IS NULL AND NULLIF($4, '') IS NULL THEN assignment_location
              ELSE trim(concat_ws(' → ', NULLIF(s.origin_region, ''), NULLIF(s.destination, '')))
            END,
            transaction_session_id = CASE
              WHEN $3::uuid IS NULL AND NULLIF($4, '') IS NULL THEN transaction_session_id
              ELSE COALESCE(transaction_session_id, gen_random_uuid()::text)
            END
      FROM shipments s
      WHERE charges.organization_id = $1 AND charges.id = $2
        AND s.organization_id = charges.organization_id
        AND s.id = charges.shipment_id
      RETURNING id, shipment_id, ''::text AS shipment_reference, producer_id, producer_name, farm_name, quantity_kg,
                status, agent_user_id, agent_group_id, warning_codes, assignment_notified_at,
                NULL::text AS assignment_agent_name,
                NULL::text AS assignment_agent_email,
                assignment_location, transaction_session_id, session_started_at, session_ended_at,
                created_at, updated_at`,
    [organizationId, chargeId, assignment.agentUserId, assignment.agentGroupId]);
  if (!row) throw notFound("Charge");
  return chargeJson(row);
}

export async function markChargeSessionStart(
  client: PoolClient,
  organizationId: string,
  chargeId: string,
  startedAt?: Date | null,
) {
  const row = await queryOne<ChargeRow>(client,
    `UPDATE charges
        SET session_started_at = COALESCE(session_started_at, COALESCE($3::timestamptz, now())),
            transaction_session_id = COALESCE(transaction_session_id, gen_random_uuid()::text)
      WHERE organization_id = $1
        AND id = $2
        AND status = 'assigned'
      RETURNING id, shipment_id, ''::text AS shipment_reference, producer_id, producer_name, farm_name, quantity_kg,
                status, agent_user_id, agent_group_id, warning_codes, assignment_notified_at,
                NULL::text AS assignment_agent_name,
                NULL::text AS assignment_agent_email,
                assignment_location, transaction_session_id, session_started_at, session_ended_at,
                created_at, updated_at`,
    [organizationId, chargeId, startedAt?.toISOString() ?? null]);
  if (!row) throw conflict("CHARGE_SESSION_START_INVALID_STATE", "Charge session can only be started for assigned charges.");
  return chargeJson(row);
}

export async function markChargeSessionEnd(
  client: PoolClient,
  organizationId: string,
  chargeId: string,
  endedAt?: Date | null,
) {
  const row = await queryOne<ChargeRow>(client,
    `UPDATE charges
        SET session_ended_at = COALESCE($3::timestamptz, now()),
            status = 'completed'
      WHERE organization_id = $1
        AND id = $2
        AND status = 'assigned'
        AND session_started_at IS NOT NULL
      RETURNING id, shipment_id, ''::text AS shipment_reference, producer_id, producer_name, farm_name, quantity_kg,
                status, agent_user_id, agent_group_id, warning_codes, assignment_notified_at,
                NULL::text AS assignment_agent_name,
                NULL::text AS assignment_agent_email,
                assignment_location, transaction_session_id, session_started_at, session_ended_at,
                created_at, updated_at`,
    [organizationId, chargeId, endedAt?.toISOString() ?? null]);
  if (!row) {
    throw conflict(
      "CHARGE_SESSION_END_INVALID_STATE",
      "Charge session can only be ended for assigned charges with an active session.",
    );
  }
  return chargeJson(row);
}

export async function buildChargesFromShipment(
  client: PoolClient,
  organizationId: string,
  shipmentId: string,
  options: { validateOnly: boolean; allowWarnings: boolean; overwrite: boolean; createdBy: string },
) {
  const shipment = await queryOne<{ id: string; reference: string; quantity_kg: string }>(client,
    `SELECT id, reference, quantity_kg
       FROM shipments
      WHERE organization_id = $1 AND id = $2
      FOR UPDATE`,
    [organizationId, shipmentId]);
  if (!shipment) throw notFound("Shipment");
  const productTotalRow = await queryOne<{ total: string | null }>(client,
    `SELECT SUM(quantity_kg)::text AS total
       FROM shipment_products
      WHERE organization_id = $1 AND shipment_id = $2`,
    [organizationId, shipmentId]);
  const shipmentQuantityKg = Number(productTotalRow?.total ?? shipment.quantity_kg ?? 0);

  const allocations = await queryMany<{
    producer_id: string;
    producer_name: string;
    quantity_kg: string;
    farms: Array<{ farmName: string; quantityKg: number }> | null;
  }>(client,
    `SELECT pa.producer_id, su.name AS producer_name, pa.quantity_kg::text,
            (
              SELECT jsonb_agg(
                jsonb_build_object('farmName', fa.farm_name, 'quantityKg', fa.quantity_kg)
                ORDER BY fa.position, fa.created_at
              )
              FROM shipment_producer_farm_allocations fa
              WHERE fa.organization_id = pa.organization_id AND fa.producer_allocation_id = pa.id
            ) AS farms
       FROM shipment_producer_allocations pa
       JOIN suppliers su ON su.organization_id = pa.organization_id AND su.id = pa.producer_id
      WHERE pa.organization_id = $1 AND pa.shipment_id = $2
      ORDER BY pa.position, pa.created_at`,
    [organizationId, shipmentId]);

  let producerAllocations: ProducerAllocation[] = allocations.map((item) => ({
    producerId: item.producer_id,
    producerName: item.producer_name,
    quantityKg: Number(item.quantity_kg),
    farms: Array.isArray(item.farms) ? item.farms.map((farm) => ({
      farmName: String(farm.farmName ?? "").trim(),
      quantityKg: Number(farm.quantityKg ?? 0),
    })).filter((farm) => farm.farmName && farm.quantityKg > 0) : [],
    inferred: false,
  }));
  const warnings: Array<{ code: string; message: string; context?: Record<string, unknown> }> = [];
  if (producerAllocations.length === 0) {
    const producers = await queryMany<{ producer_id: string; producer_name: string }>(client,
      `SELECT su.id AS producer_id, su.name AS producer_name
         FROM shipment_suppliers rel
         JOIN suppliers su ON su.organization_id = rel.organization_id AND su.id = rel.supplier_id
        WHERE rel.organization_id = $1 AND rel.shipment_id = $2 AND su.supplier_type = 'P'
        ORDER BY rel.position, rel.created_at`,
      [organizationId, shipmentId]);
    if (producers.length === 0) {
      warnings.push({
        code: "NO_PRODUCER_ALLOCATIONS",
        message: "No producer allocations are available for this shipment.",
      });
    } else {
      const base = producers.length > 0 ? scale3(shipmentQuantityKg / producers.length) : 0;
      let remainder = scale3(shipmentQuantityKg - base * producers.length);
      producerAllocations = producers.map((producer, index) => {
        const quantityKg = index === producers.length - 1 ? scale3(base + remainder) : base;
        if (index === producers.length - 1) remainder = 0;
        return {
          producerId: producer.producer_id,
          producerName: producer.producer_name,
          quantityKg,
          farms: [],
          inferred: true,
        };
      });
      warnings.push({
        code: "PRODUCER_ALLOCATIONS_INFERRED_EQUAL",
        message: "Producer allocations were inferred with equal quantity distribution.",
      });
    }
  }

  const drafts: ChargeDraft[] = [];
  for (const allocation of producerAllocations) {
    if (allocation.quantityKg <= 0) continue;
    if (allocation.farms.length > 0) {
      drafts.push(...allocation.farms.map((farm) => ({
        producerId: allocation.producerId,
        producerName: allocation.producerName,
        farmName: farm.farmName,
        quantityKg: scale3(farm.quantityKg),
        warningCodes: allocation.inferred ? ["PRODUCER_ALLOCATIONS_INFERRED_EQUAL"] : [],
      })));
      continue;
    }
    const farms = await queryMany<{ farm_name: string; area_ha: string }>(client,
      `SELECT farm_name, SUM(area_ha)::text AS area_ha
         FROM plots
        WHERE organization_id = $1
          AND lower(trim(producer)) = lower(trim($2))
          AND length(trim(farm_name)) > 0
        GROUP BY farm_name
        ORDER BY farm_name`,
      [organizationId, allocation.producerName]);
    if (farms.length <= 1) {
      drafts.push({
        producerId: allocation.producerId,
        producerName: allocation.producerName,
        farmName: farms[0]?.farm_name ?? allocation.producerName,
        quantityKg: scale3(allocation.quantityKg),
        warningCodes: farms.length === 0 ? ["FARMS_MISSING_FOR_PRODUCER"] : [],
      });
      if (farms.length === 0) {
        warnings.push({
          code: "FARMS_MISSING_FOR_PRODUCER",
          message: "No farm was found for one producer. Quantity stays on producer level.",
          context: { producerId: allocation.producerId, producerName: allocation.producerName },
        });
      }
      continue;
    }
    const totalArea = farms.reduce((sum, farm) => sum + Number(farm.area_ha || 0), 0);
    const equalBase = scale3(allocation.quantityKg / farms.length);
    let remaining = scale3(allocation.quantityKg);
    farms.forEach((farm, index) => {
      const share = index === farms.length - 1
        ? remaining
        : totalArea > 0
          ? scale3((allocation.quantityKg * Number(farm.area_ha || 0)) / totalArea)
          : equalBase;
      remaining = scale3(remaining - share);
      drafts.push({
        producerId: allocation.producerId,
        producerName: allocation.producerName,
        farmName: farm.farm_name,
        quantityKg: share,
        warningCodes: ["FARM_DISTRIBUTION_INFERRED"],
      });
    });
    warnings.push({
      code: "FARM_DISTRIBUTION_INFERRED",
      message: "Farm quantities were inferred from available plot areas.",
      context: { producerId: allocation.producerId, producerName: allocation.producerName },
    });
  }

  const totalDraftQuantity = drafts.reduce((sum, draft) => sum + Number(draft.quantityKg), 0);
  if (Math.abs(totalDraftQuantity - shipmentQuantityKg) > 0.0005) {
    warnings.push({
      code: "CHARGE_TOTAL_MISMATCH",
      message: "Generated charge quantities differ from shipment quantity.",
      context: { shipmentQuantityKg, chargeQuantityKg: totalDraftQuantity },
    });
  }

  if (warnings.length > 0 && !options.allowWarnings) {
    throw conflict("CHARGE_VALIDATION_WARNING", "Charge validation has warnings.", { warnings });
  }
  if (options.validateOnly) {
    return {
      shipmentId,
      shipmentReference: shipment.reference,
      warnings,
      charges: drafts,
      created: [],
    };
  }
  const existing = await queryOne<{ count: string }>(client,
    `SELECT COUNT(*)::text AS count FROM charges WHERE organization_id = $1 AND shipment_id = $2`,
    [organizationId, shipmentId]);
  if (Number(existing?.count ?? 0) > 0 && !options.overwrite) {
    throw conflict("CHARGES_EXIST", "Charges already exist for this shipment.");
  }
  if (Number(existing?.count ?? 0) > 0) {
    await client.query("DELETE FROM charges WHERE organization_id = $1 AND shipment_id = $2", [organizationId, shipmentId]);
  }
  for (const draft of drafts) {
    await client.query(
      `INSERT INTO charges
        (organization_id, shipment_id, producer_id, producer_name, farm_name, quantity_kg, warning_codes, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7::text[], $8)`,
      [
        organizationId,
        shipmentId,
        draft.producerId,
        draft.producerName,
        draft.farmName,
        draft.quantityKg,
        draft.warningCodes,
        options.createdBy,
      ],
    );
  }
  return {
    shipmentId,
    shipmentReference: shipment.reference,
    warnings,
    charges: drafts,
    created: await listCharges(client, organizationId, shipmentId),
  };
}
