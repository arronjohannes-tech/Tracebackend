import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import type { Pool, PoolClient, QueryResult } from "pg";
import { buildApp } from "../src/application.js";
import type { AppConfig } from "../src/config.js";
import { signAccessToken } from "../src/security.js";
import type { Role } from "../src/types.js";

const organizationId = "b23815e3-8701-41bc-b0a4-168f07521dd5";
const userId = "c2314a55-b213-4dce-8754-f144cd93848a";
const farmerId = "37b69e74-9033-44eb-a833-cb0f8bb3fe94";
const config: AppConfig = {
  NODE_ENV: "test",
  HOST: "127.0.0.1",
  PORT: 4300,
  DATABASE_URL: "postgres://unused",
  DATABASE_SSL: false,
  JWT_SECRET: "a-secret-that-is-at-least-thirty-two-bytes-long",
  JWT_ISSUER: "test",
  ACCESS_TOKEN_TTL_SECONDS: 900,
  REFRESH_TOKEN_TTL_DAYS: 30,
  CONFIG_ENCRYPTION_KEY: randomBytes(32),
  PUBLIC_BASE_URL: "http://127.0.0.1:4300",
  TRACEHUB_BASE_URL: "http://127.0.0.1:4173",
  STORAGE_DIR: "storage",
  ADMIN_ORIGIN: "http://127.0.0.1:4300",
};

const row = (overrides: Record<string, unknown> = {}) => ({
  id: farmerId,
  code: 1,
  name: "Naziif Kaliil",
  sex: "dhi",
  kebele: "Dapara",
  total_land_holding_size: null,
  coffee_farm_unit_size: "0.0100",
  geometry_type: "point",
  latitude: "7.800300",
  longitude: "36.144248",
  altitude: null,
  deforestation_risk: "low",
  deforestation_risk_reason: "Low risk: nearest protected area X is 36.2 km away.",
  deforestation_risk_distance_m: 36200,
  deforestation_risk_feature_id: "8",
  deforestation_risk_feature_layer: "naturschutzgebiete",
  deforestation_risk_feature_name: "Test area",
  deforestation_risk_updated_at: new Date("2026-10-01T10:00:00.000Z"),
  created_at: new Date("2026-10-01T10:00:00.000Z"),
  updated_at: new Date("2026-10-01T10:00:00.000Z"),
  ...overrides,
});

function fakePool(role: Role, calls: Array<{ text: string; values: unknown[] }>): Pool {
  const client = {
    async query(text: string, values: unknown[] = []): Promise<QueryResult> {
      calls.push({ text, values });
      if (text.includes("FROM users WHERE id")) {
        return {
          rows: [{ active: true, organization_active: true, token_version: 0, organization_id: organizationId, role }],
          rowCount: 1,
        } as QueryResult;
      }
      if (text.includes("MAX(code)")) return { rows: [{ next: 476 }], rowCount: 1 } as QueryResult;
      if (text.includes("INSERT INTO farmers") && text.includes("ON CONFLICT")) {
        return { rows: [{ inserted: values[2] === 1 }], rowCount: 1 } as QueryResult;
      }
      if (text.includes("DELETE FROM farmers")) {
        return { rows: (values[1] as string[]).map((id) => ({ id })), rowCount: 1 } as QueryResult;
      }
      if (text.includes("FROM farmers") || text.includes("INTO farmers") || text.includes("UPDATE farmers")) {
        return { rows: [row()], rowCount: 1 } as QueryResult;
      }
      return { rows: [], rowCount: 0 } as unknown as QueryResult;
    },
    release() { },
  } as unknown as PoolClient;
  return { connect: async () => client } as unknown as Pool;
}

async function request(
  role: Role,
  options: { method: "GET" | "POST" | "PATCH" | "DELETE"; url: string; payload?: unknown },
) {
  const calls: Array<{ text: string; values: unknown[] }> = [];
  const app = await buildApp(config, fakePool(role, calls));
  const accessToken = await signAccessToken(config, { userId, organizationId, role, tokenVersion: 0 });
  try {
    const response = await app.inject({
      method: options.method,
      url: options.url,
      headers: { authorization: `Bearer ${accessToken}` },
      ...(options.payload === undefined ? {} : { payload: options.payload as Record<string, unknown> }),
    });
    return { response, calls };
  } finally {
    await app.close();
  }
}

test("farmers are listed with numeric fields", async () => {
  const { response } = await request("auditor", { method: "GET", url: "/api/v1/farmers" });
  assert.equal(response.statusCode, 200);
  const [farmer] = response.json().data;
  assert.equal(farmer.name, "Naziif Kaliil");
  assert.equal(farmer.coffeeFarmUnitSize, 0.01);
  assert.equal(farmer.totalLandHoldingSize, null);
  assert.equal(farmer.latitude, 7.8003);
  assert.equal(farmer.deforestationRisk, "low");
  assert.equal(farmer.deforestationRiskDistanceM, 36200);
});

test("a farmer without a code receives the next free number", async () => {
  const { response, calls } = await request("org_admin", {
    method: "POST", url: "/api/v1/farmers", payload: { name: " New Farmer ", kebele: "Dapara", latitude: 7.8, longitude: 36.1 },
  });
  assert.equal(response.statusCode, 201);
  const insert = calls.find((call) => call.text.includes("INSERT INTO farmers"));
  assert.ok(insert);
  assert.deepEqual(insert.values.slice(0, 4), [organizationId, userId, 476, "New Farmer"]);
  assert.ok(calls.some((call) => call.text.includes("INSERT INTO audit_logs")));
});

test("farmer validation rejects bad names, sizes and coordinates", async () => {
  for (const payload of [{ name: "" }, { name: "A", latitude: 95 }, { name: "A", longitude: -181 }, { name: "A", coffeeFarmUnitSize: -1 }, { name: "A", code: 0 }]) {
    const { response } = await request("org_admin", { method: "POST", url: "/api/v1/farmers", payload });
    assert.equal(response.statusCode, 400, JSON.stringify(payload));
  }
});

test("farmers can be patched partially and merge existing values", async () => {
  const { response, calls } = await request("reviewer", {
    method: "PATCH", url: `/api/v1/farmers/${farmerId}`, payload: { kebele: "Gowaay" },
  });
  assert.equal(response.statusCode, 200);
  const update = calls.find((call) => call.text.includes("UPDATE farmers"));
  assert.ok(update);
  assert.equal(update.values[3], "Naziif Kaliil");
  assert.equal(update.values[5], "Gowaay");
  const empty = await request("reviewer", { method: "PATCH", url: `/api/v1/farmers/${farmerId}`, payload: {} });
  assert.equal(empty.response.statusCode, 400);
});

test("imports upsert by code and report created and updated rows", async () => {
  const { response } = await request("reviewer", {
    method: "POST",
    url: "/api/v1/farmers/import",
    payload: { farmers: [{ code: 1, name: "A" }, { code: 2, name: "B" }] },
  });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json().data, { created: 1, updated: 1 });
  const empty = await request("reviewer", { method: "POST", url: "/api/v1/farmers/import", payload: { farmers: [] } });
  assert.equal(empty.response.statusCode, 400);
});

test("only administrators may delete farmers, singly or in bulk", async () => {
  const denied = await request("reviewer", { method: "DELETE", url: `/api/v1/farmers/${farmerId}` });
  assert.equal(denied.response.statusCode, 403);
  const single = await request("org_admin", { method: "DELETE", url: `/api/v1/farmers/${farmerId}` });
  assert.deepEqual(single.response.json().data, { deleted: 1, ids: [farmerId] });
  const bulk = await request("org_admin", { method: "POST", url: "/api/v1/farmers/delete", payload: { ids: [farmerId] } });
  assert.equal(bulk.response.statusCode, 200);
  const deniedBulk = await request("reviewer", { method: "POST", url: "/api/v1/farmers/delete", payload: { ids: [farmerId] } });
  assert.equal(deniedBulk.response.statusCode, 403);
});

test("read-only roles cannot create farmers", async () => {
  for (const role of ["auditor"] as const) {
    const { response } = await request(role, { method: "POST", url: "/api/v1/farmers", payload: { name: "X" } });
    assert.equal(response.statusCode, 403, role);
  }
});
