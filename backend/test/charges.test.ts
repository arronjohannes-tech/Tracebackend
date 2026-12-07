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
const chargeId = "37b69e74-9033-44eb-a833-cb0f8bb3fe94";
const shipmentId = "b2278f8b-f789-4855-bf0f-1eb2a8eb11b2";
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

function fakePool(
  role: Role,
  calls: Array<{ text: string; values: unknown[] }>,
): Pool {
  const client = {
    async query(text: string, values: unknown[] = []): Promise<QueryResult> {
      calls.push({ text, values });
      if (text.includes("FROM users WHERE id")) {
        return {
          rows: [{
            active: true,
            organization_active: true,
            token_version: 0,
            organization_id: organizationId,
            role,
          }],
          rowCount: 1,
        } as QueryResult;
      }
      if (text.includes("FROM charges c") && text.includes("c.status = 'assigned'")) {
        return {
          rows: [{
            id: chargeId,
            shipment_id: shipmentId,
            shipment_reference: "IMP-2026-0142",
            producer_id: null,
            producer_name: "Producer A",
            farm_name: "Farm 1",
            quantity_kg: "120.500",
            status: "assigned",
            agent_user_id: userId,
            agent_group_id: null,
            warning_codes: [],
            assignment_notified_at: new Date("2026-11-02T10:00:00.000Z"),
            created_at: new Date("2026-11-01T10:00:00.000Z"),
            updated_at: new Date("2026-11-02T10:00:00.000Z"),
          }],
          rowCount: 1,
        } as QueryResult;
      }
      if (text.includes("SET session_started_at = COALESCE")) {
        return {
          rows: [{
            id: chargeId,
            shipment_id: shipmentId,
            shipment_reference: "",
            producer_id: null,
            producer_name: "Producer A",
            farm_name: "Farm 1",
            quantity_kg: "120.500",
            status: "assigned",
            agent_user_id: userId,
            agent_group_id: null,
            warning_codes: [],
            assignment_notified_at: new Date("2026-11-02T10:00:00.000Z"),
            assignment_location: "Jimma → Hamburg",
            transaction_session_id: "ts-1",
            session_started_at: new Date("2026-11-02T10:05:00.000Z"),
            session_ended_at: null,
            created_at: new Date("2026-11-01T10:00:00.000Z"),
            updated_at: new Date("2026-11-02T10:05:00.000Z"),
          }],
          rowCount: 1,
        } as QueryResult;
      }
      if (text.includes("SET session_ended_at = COALESCE")) {
        return {
          rows: [{
            id: chargeId,
            shipment_id: shipmentId,
            shipment_reference: "",
            producer_id: null,
            producer_name: "Producer A",
            farm_name: "Farm 1",
            quantity_kg: "120.500",
            status: "completed",
            agent_user_id: userId,
            agent_group_id: null,
            warning_codes: [],
            assignment_notified_at: new Date("2026-11-02T10:00:00.000Z"),
            assignment_location: "Jimma → Hamburg",
            transaction_session_id: "ts-1",
            session_started_at: new Date("2026-11-02T10:05:00.000Z"),
            session_ended_at: new Date("2026-11-02T11:00:00.000Z"),
            created_at: new Date("2026-11-01T10:00:00.000Z"),
            updated_at: new Date("2026-11-02T11:00:00.000Z"),
          }],
          rowCount: 1,
        } as QueryResult;
      }
      return { rows: [], rowCount: 0 } as unknown as QueryResult;
    },
    release() { },
  } as unknown as PoolClient;
  return { connect: async () => client } as unknown as Pool;
}

async function request(
  role: Role,
  options: { method: "GET" | "PATCH"; url: string; payload?: unknown },
) {
  const calls: Array<{ text: string; values: unknown[] }> = [];
  const app = await buildApp(config, fakePool(role, calls));
  const accessToken = await signAccessToken(config, {
    userId,
    organizationId,
    role,
    tokenVersion: 0,
  });
  try {
    const response = await app.inject({
      method: options.method,
      url: options.url,
      payload: options.payload,
      headers: { authorization: `Bearer ${accessToken}` },
    });
    return { response, calls };
  } finally {
    await app.close();
  }
}

test("assigned charge notifications are filtered for the signed-in user", async () => {
  const since = "2026-11-01T00:00:00.000Z";
  const { response, calls } = await request("field_agent", {
    method: "GET",
    url: `/api/v1/charges/assigned?since=${encodeURIComponent(since)}&limit=10`,
  });
  assert.equal(response.statusCode, 200);
  const [charge] = response.json().data;
  assert.equal(charge.id, chargeId);
  assert.equal(charge.shipmentId, shipmentId);
  assert.equal(charge.quantityKg, 120.5);
  const query = calls.find((call) => call.text.includes("FROM charges c") && call.text.includes("c.status = 'assigned'"));
  assert.ok(query);
  assert.equal(query.values[1], userId);
  assert.equal(query.values[2], since);
  assert.equal(query.values[3], 10);
});

test("field agent can start and end a charge session", async () => {
  const start = await request("field_agent", {
    method: "PATCH",
    url: `/api/v1/charges/${chargeId}/session/start`,
    payload: {},
  });
  assert.equal(start.response.statusCode, 200);
  assert.equal(start.response.json().data.id, chargeId);
  const startQuery = start.calls.find((call) => call.text.includes("SET session_started_at = COALESCE"));
  assert.ok(startQuery);

  const end = await request("field_agent", {
    method: "PATCH",
    url: `/api/v1/charges/${chargeId}/session/end`,
    payload: {},
  });
  assert.equal(end.response.statusCode, 200);
  assert.equal(end.response.json().data.status, "completed");
  const endQuery = end.calls.find((call) => call.text.includes("SET session_ended_at = COALESCE"));
  assert.ok(endQuery);
});
