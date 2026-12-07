import type { PoolClient } from "pg";
import { queryMany, queryOne } from "../db.js";

export type FarmerInput = {
    code: number;
    name: string;
    sex: string;
    kebele: string;
    totalLandHoldingSize: number | null;
    coffeeFarmUnitSize: number | null;
    geometryType: string;
    latitude: number | null;
    longitude: number | null;
    altitude: number | null;
};

type FarmerRow = {
    id: string;
    code: number;
    name: string;
    sex: string;
    kebele: string;
    total_land_holding_size: string | null;
    coffee_farm_unit_size: string | null;
    geometry_type: string;
    latitude: string | null;
    longitude: string | null;
    altitude: string | null;
    deforestation_risk: string;
    deforestation_risk_reason: string;
    deforestation_risk_distance_m: number | null;
    deforestation_risk_feature_id: string | null;
    deforestation_risk_feature_layer: string | null;
    deforestation_risk_feature_name: string | null;
    deforestation_risk_updated_at: Date | null;
    created_at: Date;
    updated_at: Date;
};

const columns = `id, code, name, sex, kebele, total_land_holding_size, coffee_farm_unit_size,
  geometry_type, latitude, longitude, altitude, deforestation_risk, deforestation_risk_reason,
  deforestation_risk_distance_m, deforestation_risk_feature_id, deforestation_risk_feature_layer,
  deforestation_risk_feature_name, deforestation_risk_updated_at, created_at, updated_at`;
const maxFarmers = 5000;
const toNumber = (value: string | null) => (value === null ? null : Number(value));

export function farmerJson(row: FarmerRow) {
    return {
        id: row.id,
        code: row.code,
        name: row.name,
        sex: row.sex,
        kebele: row.kebele,
        totalLandHoldingSize: toNumber(row.total_land_holding_size),
        coffeeFarmUnitSize: toNumber(row.coffee_farm_unit_size),
        geometryType: row.geometry_type,
        latitude: toNumber(row.latitude),
        longitude: toNumber(row.longitude),
        altitude: toNumber(row.altitude),
        deforestationRisk: row.deforestation_risk,
        deforestationRiskReason: row.deforestation_risk_reason,
        deforestationRiskDistanceM: row.deforestation_risk_distance_m,
        deforestationRiskFeatureId: row.deforestation_risk_feature_id === null ? null : Number(row.deforestation_risk_feature_id),
        deforestationRiskFeatureLayer: row.deforestation_risk_feature_layer,
        deforestationRiskFeatureName: row.deforestation_risk_feature_name,
        deforestationRiskUpdatedAt: row.deforestation_risk_updated_at?.toISOString() ?? null,
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
    };
}

const values = (input: FarmerInput) => [
    input.code, input.name, input.sex, input.kebele, input.totalLandHoldingSize, input.coffeeFarmUnitSize,
    input.geometryType, input.latitude, input.longitude, input.altitude,
];

export async function listFarmers(client: PoolClient, organizationId: string) {
    const rows = await queryMany<FarmerRow>(client,
        `SELECT ${columns} FROM farmers WHERE organization_id = $1 ORDER BY code LIMIT ${maxFarmers}`,
        [organizationId]);
    return rows.map(farmerJson);
}

export async function getFarmer(client: PoolClient, organizationId: string, id: string) {
    const row = await queryOne<FarmerRow>(client,
        `SELECT ${columns} FROM farmers WHERE organization_id = $1 AND id = $2`,
        [organizationId, id]);
    return row ? farmerJson(row) : null;
}

export async function nextFarmerCode(client: PoolClient, organizationId: string) {
    const row = await queryOne<{ next: number }>(client,
        "SELECT COALESCE(MAX(code), 0) + 1 AS next FROM farmers WHERE organization_id = $1",
        [organizationId]);
    return Number(row!.next);
}

export async function insertFarmer(
    client: PoolClient,
    organizationId: string,
    userId: string,
    input: FarmerInput,
) {
    const row = await queryOne<FarmerRow>(client,
        `INSERT INTO farmers
           (organization_id, created_by, code, name, sex, kebele, total_land_holding_size,
            coffee_farm_unit_size, geometry_type, latitude, longitude, altitude)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         RETURNING ${columns}`,
        [organizationId, userId, ...values(input)]);
    return farmerJson(row!);
}

export async function updateFarmer(
    client: PoolClient,
    organizationId: string,
    id: string,
    input: FarmerInput,
) {
    const row = await queryOne<FarmerRow>(client,
        `UPDATE farmers
            SET code = $3, name = $4, sex = $5, kebele = $6, total_land_holding_size = $7,
                coffee_farm_unit_size = $8, geometry_type = $9, latitude = $10, longitude = $11, altitude = $12
          WHERE organization_id = $1 AND id = $2
          RETURNING ${columns}`,
        [organizationId, id, ...values(input)]);
    return row ? farmerJson(row) : null;
}

export async function upsertFarmer(
    client: PoolClient,
    organizationId: string,
    userId: string,
    input: FarmerInput,
) {
    const row = await queryOne<{ inserted: boolean }>(client,
        `INSERT INTO farmers
           (organization_id, created_by, code, name, sex, kebele, total_land_holding_size,
            coffee_farm_unit_size, geometry_type, latitude, longitude, altitude)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         ON CONFLICT (organization_id, code) DO UPDATE
            SET name = EXCLUDED.name, sex = EXCLUDED.sex, kebele = EXCLUDED.kebele,
                total_land_holding_size = EXCLUDED.total_land_holding_size,
                coffee_farm_unit_size = EXCLUDED.coffee_farm_unit_size,
                geometry_type = EXCLUDED.geometry_type, latitude = EXCLUDED.latitude,
                longitude = EXCLUDED.longitude, altitude = EXCLUDED.altitude
         RETURNING (xmax = 0) AS inserted`,
        [organizationId, userId, ...values(input)]);
    return Boolean(row?.inserted);
}

export async function deleteFarmers(client: PoolClient, organizationId: string, ids: readonly string[]) {
    const rows = await queryMany<{ id: string }>(client,
        "DELETE FROM farmers WHERE organization_id = $1 AND id = ANY($2::uuid[]) RETURNING id",
        [organizationId, ids]);
    return rows.map((row) => row.id);
}
