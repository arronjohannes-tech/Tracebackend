import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import { writeAudit } from "../audit.js";
import type { AppConfig } from "../config.js";
import { queryMany, queryOne, withContext } from "../db.js";
import { badRequest, conflict, forbidden, notFound } from "../errors.js";
import { parsePolygon } from "../geo.js";
import {
  organizationFor,
  parse,
  requireRoles,
  sendData,
  uuidSchema,
} from "../http.js";
import { assertPermission, type Section } from "../permissions.js";
import { encryptSecret } from "../security.js";
import { roles, type Role } from "../types.js";
import { createUserManagementService, createUserSchema, updateUserSchema } from "../services/user-management-service.js";
import { createGoogleMapsService, googleMapsConfigSchema } from "../services/google-maps-service.js";
import { createEvidencePackGeoPackageService } from "../services/evidence-pack-geopackage-service.js";

const isUndefinedTableError = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  (error as { code?: string }).code === "42P01";

const organizationSchema = z.object({
  name: z.string().trim().min(2).max(120),
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/),
});
const organizationPatchSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  active: z.boolean().optional(),
}).refine((value) => Object.keys(value).length > 0);
const adminUserQuerySchema = z.object({
  organizationId: uuidSchema.optional(),
});
const configSchema = z.object({
  satelliteEnabled: z.boolean(),
  satelliteComparisonEnabled: z.boolean().optional(),
  satelliteEndpoint: z.string().url().nullable().default(null),
  satelliteApiKey: z.string().max(2048).nullable().optional(),
  evidencePackEnabled: z.boolean(),
  eudrV2Enabled: z.boolean().default(false),
  eudrV2AssessmentsEnabled: z.boolean().default(false),
  eudrV2UiEnabled: z.boolean().default(false),
  eu: z.object({
    mode: z.enum(["mock", "live"]),
    endpoint: z.string().url().nullable(),
    timeoutMs: z.number().int().min(1000).max(60000),
    username: z.string().max(512).nullable().optional(),
    password: z.string().max(2048).nullable().optional(),
    clientId: z.string().max(512).nullable().optional(),
  }),
  extra: z.record(z.unknown()).default({}),
}).superRefine((value, context) => {
  if (value.eu.mode === "live" && !value.eu.endpoint?.startsWith("https://")) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["eu", "endpoint"],
      message: "Live mode requires an HTTPS endpoint.",
    });
  }
  if (Object.keys(value.extra).some((key) => /(secret|password|token|api.?key|credential)/i.test(key))) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["extra"],
      message: "Secrets are not allowed in extra settings; use an encrypted secret field.",
    });
  }
});
const geofenceSchema = z.object({
  name: z.string().trim().min(1).max(120),
  polygon: z.unknown(),
  active: z.boolean().default(true),
});
const reviewSchema = z.object({
  decision: z.enum(["approved", "rejected"]),
  note: z.string().trim().max(2000).default(""),
});
const reconciliationSchema = z.object({
  decision: z.enum(["reset_not_submitted", "confirm_submitted"]),
  externalReference: z.string().trim().min(1).max(300).optional(),
  note: z.string().trim().min(1).max(2000),
}).superRefine((value, context) => {
  if (value.decision === "confirm_submitted" && !value.externalReference) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["externalReference"],
      message: "An external reference is required to confirm submission.",
    });
  }
});
const groupKindSchema = z.enum(["partner", "product", "user"]);
const groupModeSchema = z.enum(["equivalent", "different"]);
const groupMemberEntrySchema = z.object({
  sequenceId: z.number().int().min(1).max(9999),
  memberKeys: z.array(z.string().trim().min(1).max(200)).min(1).max(200),
  organizationRoles: z.array(z.enum(roles)).max(10).default([]),
});
const groupUpsertSchema = z.object({
  groupId: z.string().trim().min(1).max(120).regex(/^[A-Za-z0-9._-]+$/),
  mode: groupModeSchema,
  entries: z.array(groupMemberEntrySchema).min(1).max(200),
}).superRefine((value, context) => {
  const duplicateSequence = value.entries
    .map((entry) => entry.sequenceId)
    .find((sequenceId, index, list) => list.indexOf(sequenceId) !== index);
  if (duplicateSequence !== undefined) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["entries"],
      message: `Duplicate sequenceId ${duplicateSequence} is not allowed.`,
    });
  }
  if (value.mode === "equivalent" && value.entries.length !== 1) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["entries"],
      message: "Equivalent groups require exactly one entry.",
    });
  }
  if (value.mode === "equivalent" && value.entries[0] && value.entries[0].organizationRoles.length > 0) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["entries", 0, "organizationRoles"],
      message: "Equivalent groups do not use organization roles.",
    });
  }
  if (value.mode === "different" && value.entries.some((entry) => entry.organizationRoles.length === 0)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["entries"],
      message: "Different groups require at least one organization role per entry.",
    });
  }
});

function ensureOrgAdministration(request: FastifyRequest, organizationId: string): void {
  const auth = requireRoles(request, ["system_admin", "org_admin"]);
  if (auth.role !== "system_admin" && auth.organizationId !== organizationId) throw forbidden();
}

function apiConfig(row: Record<string, unknown>) {
  return {
    organizationId: row.organization_id,
    satelliteEnabled: row.satellite_enabled,
    satelliteComparisonEnabled: row.satellite_comparison_enabled ?? false,
    satelliteEndpoint: row.satellite_endpoint,
    hasSatelliteApiKey: Boolean(row.satellite_api_key_ciphertext),
    evidencePackEnabled: row.evidence_pack_enabled,
    eudrV2Enabled: row.eudr_v2_enabled ?? false,
    eudrV2AssessmentsEnabled: row.eudr_v2_assessments_enabled ?? false,
    eudrV2UiEnabled: row.eudr_v2_ui_enabled ?? false,
    eu: {
      mode: row.eu_mode,
      endpoint: row.eu_endpoint,
      timeoutMs: row.eu_timeout_ms,
      hasUsername: Boolean(row.eu_username_ciphertext),
      hasPassword: Boolean(row.eu_password_ciphertext),
      hasClientId: Boolean(row.eu_client_id_ciphertext),
    },
    extra: row.extra_config,
    updatedAt: row.updated_at,
  };
}

export async function registerAdminRoutes(
  app: FastifyInstance,
  pool: Pool,
  config: AppConfig,
  authenticate: (request: FastifyRequest) => Promise<void>,
): Promise<void> {
  const protectedRoute = { preHandler: authenticate };
  const userManagement = createUserManagementService(pool);
  const googleMaps = createGoogleMapsService(pool, config);
  const evidencePackGeoPackage = createEvidencePackGeoPackageService(pool, config);

  app.get("/api/v1/admin/organizations/:organizationId/google-maps", protectedRoute, async (request, reply) => {
    const { organizationId } = parse(z.object({ organizationId: uuidSchema }), request.params);
    ensureOrgAdministration(request, organizationId);
    reply.header("Cache-Control", "no-store");
    return sendData(reply, await googleMaps.adminConfig(request.auth!, organizationId));
  });

  app.put("/api/v1/admin/organizations/:organizationId/google-maps", protectedRoute, async (request, reply) => {
    const { organizationId } = parse(z.object({ organizationId: uuidSchema }), request.params);
    ensureOrgAdministration(request, organizationId);
    return sendData(reply, await googleMaps.save(
      request.auth!, organizationId, parse(googleMapsConfigSchema, request.body), request));
  });

  app.get("/api/v1/admin/organizations/:organizationId/evidence-pack-geopackage", protectedRoute, async (request, reply) => {
    const { organizationId } = parse(z.object({ organizationId: uuidSchema }), request.params);
    ensureOrgAdministration(request, organizationId);
    return sendData(reply, await evidencePackGeoPackage.getConfig(request.auth!, organizationId));
  });

  app.put("/api/v1/admin/organizations/:organizationId/evidence-pack-geopackage", protectedRoute, async (request, reply) => {
    const { organizationId } = parse(z.object({ organizationId: uuidSchema }), request.params);
    ensureOrgAdministration(request, organizationId);
    return sendData(reply, await evidencePackGeoPackage.updateConfig(
      request.auth!,
      request,
      organizationId,
      request.body,
    ));
  });

  app.post("/api/v1/admin/organizations/:organizationId/evidence-pack-geopackage/refresh", {
    ...protectedRoute,
    config: { rateLimit: { max: 5, timeWindow: "1 minute" } },
  }, async (request, reply) => {
    const { organizationId } = parse(z.object({ organizationId: uuidSchema }), request.params);
    ensureOrgAdministration(request, organizationId);
    return sendData(reply, await evidencePackGeoPackage.refreshFromEndpoint(request.auth!, request, organizationId));
  });

  app.post("/api/v1/admin/organizations/:organizationId/evidence-pack-geopackage/import", {
    ...protectedRoute,
    bodyLimit: 12 * 1024 * 1024,
    config: { rateLimit: { max: 5, timeWindow: "1 minute" } },
  }, async (request, reply) => {
    const { organizationId } = parse(z.object({ organizationId: uuidSchema }), request.params);
    ensureOrgAdministration(request, organizationId);
    return sendData(reply, await evidencePackGeoPackage.importFromPayload(
      request.auth!,
      request,
      organizationId,
      request.body,
    ));
  });

  app.get("/api/v1/admin/organizations", protectedRoute, async (request, reply) => {
    const auth = requireRoles(request, ["system_admin", "org_admin", "reviewer", "auditor"]);
    const organizations = await withContext(pool, auth, (client) =>
      queryMany(client,
        `SELECT id, name, slug, active, created_at AS "createdAt", updated_at AS "updatedAt"
           FROM organizations ORDER BY name`));
    return sendData(reply, organizations);
  });

  app.post("/api/v1/admin/organizations", protectedRoute, async (request, reply) => {
    const auth = requireRoles(request, ["system_admin"]);
    const body = parse(organizationSchema, request.body);
    const organization = await withContext(pool, auth, async (client) => {
      const result = await queryOne<Record<string, unknown>>(client,
        `INSERT INTO organizations(name, slug) VALUES ($1, $2)
         RETURNING id, name, slug, active, created_at AS "createdAt", updated_at AS "updatedAt"`,
        [body.name, body.slug]);
      await client.query(
        "INSERT INTO organization_api_config(organization_id) VALUES ($1) ON CONFLICT DO NOTHING",
        [result!.id]);
      await writeAudit(client, request, auth, "organization.create", "organization", String(result!.id), {
        organizationId: result!.id,
      });
      return result;
    });
    return sendData(reply, organization, 201);
  });

  app.patch("/api/v1/admin/organizations/:organizationId", protectedRoute, async (request, reply) => {
    const auth = requireRoles(request, ["system_admin"]);
    const { organizationId } = parse(z.object({ organizationId: uuidSchema }), request.params);
    const body = parse(organizationPatchSchema, request.body);
    const organization = await withContext(pool, auth, async (client) => {
      const result = await queryOne(client,
        `UPDATE organizations
            SET name = COALESCE($2, name), active = COALESCE($3, active)
          WHERE id = $1
          RETURNING id, name, slug, active, created_at AS "createdAt", updated_at AS "updatedAt"`,
        [organizationId, body.name ?? null, body.active ?? null]);
      if (!result) throw notFound("Organization");
      await writeAudit(client, request, auth, "organization.update", "organization", organizationId, {
        organizationId,
        ...body,
      });
      return result;
    });
    return sendData(reply, organization);
  });

  const resolveManagedOrganizationId = (
    request: FastifyRequest,
    organizationIdFromPath?: string,
    requireAdministrativeRole = true,
  ) => {
    if (requireAdministrativeRole) requireRoles(request, ["system_admin", "org_admin"]);
    const { organizationId: organizationIdFromQuery } = parse(adminUserQuerySchema, request.query);
    if (organizationIdFromPath && organizationIdFromQuery && organizationIdFromPath !== organizationIdFromQuery) {
      throw badRequest(
        "ORGANIZATION_MISMATCH",
        "organizationId in query must match the organizationId in the path.",
      );
    }
    return organizationFor(request, organizationIdFromPath ?? organizationIdFromQuery);
  };

  const sectionByGroupKind: Record<z.infer<typeof groupKindSchema>, Section> = {
    partner: "partner-groups",
    product: "product-groups",
    user: "user-groups",
  };

  const listOrganizationUsers = async (
    request: FastifyRequest,
    reply: Parameters<typeof sendData>[0],
    organizationIdFromPath?: string,
  ) => {
    const organizationId = resolveManagedOrganizationId(request, organizationIdFromPath);
    const auth = request.auth!;
    const users = await userManagement.list(auth, organizationId);
    return sendData(reply, users);
  };

  const createOrganizationUser = async (
    request: FastifyRequest,
    reply: Parameters<typeof sendData>[0],
    organizationIdFromPath?: string,
  ) => {
    const organizationId = resolveManagedOrganizationId(request, organizationIdFromPath);
    const auth = request.auth!;
    const body = parse(createUserSchema, request.body);
    const user = await userManagement.create(auth, request, organizationId, body);
    return sendData(reply, user, 201);
  };

  const updateOrganizationUser = async (
    request: FastifyRequest,
    reply: Parameters<typeof sendData>[0],
    userId: string,
    organizationIdFromPath?: string,
  ) => {
    const organizationId = resolveManagedOrganizationId(request, organizationIdFromPath);
    const auth = request.auth!;
    const body = parse(updateUserSchema, request.body);
    const user = await userManagement.update(auth, request, organizationId, userId, body);
    return sendData(reply, user);
  };

  app.get("/api/v1/admin/organizations/:organizationId/users", protectedRoute, async (request, reply) => {
    const { organizationId } = parse(z.object({ organizationId: uuidSchema }), request.params);
    return listOrganizationUsers(request, reply, organizationId);
  });

  app.get("/api/v1/admin/users", protectedRoute, async (request, reply) =>
    listOrganizationUsers(request, reply));

  app.post("/api/v1/admin/organizations/:organizationId/users", protectedRoute, async (request, reply) => {
    const { organizationId } = parse(z.object({ organizationId: uuidSchema }), request.params);
    return createOrganizationUser(request, reply, organizationId);
  });

  app.post("/api/v1/admin/users", protectedRoute, async (request, reply) =>
    createOrganizationUser(request, reply));

  app.patch("/api/v1/admin/organizations/:organizationId/users/:userId", protectedRoute, async (request, reply) => {
    const { organizationId, userId } = parse(
      z.object({ organizationId: uuidSchema, userId: uuidSchema }),
      request.params,
    );
    return updateOrganizationUser(request, reply, userId, organizationId);
  });

  app.patch("/api/v1/admin/users/:userId", protectedRoute, async (request, reply) => {
    const { userId } = parse(z.object({ userId: uuidSchema }), request.params);
    return updateOrganizationUser(request, reply, userId);
  });

  app.delete("/api/v1/admin/users/:userId", protectedRoute, async (request, reply) => {
    const organizationId = resolveManagedOrganizationId(request);
    const { userId } = parse(z.object({ userId: uuidSchema }), request.params);
    await userManagement.update(request.auth!, request, organizationId, userId, {}, true);
    return sendData(reply, { deleted: true });
  });

  const selectGroupOptions = async (
    client: Parameters<typeof queryMany>[0],
    organizationId: string,
    kind: z.infer<typeof groupKindSchema>,
  ) => {
    if (kind === "partner") {
      const rows = await queryMany<Record<string, unknown>>(client,
        `SELECT id::text AS key,
                COALESCE(NULLIF(trim(name), ''), id::text) AS label,
                region,
                supplier_type AS "supplierType",
                producer_count AS "producerCount",
                plot_count AS "plotCount"
           FROM suppliers
          WHERE organization_id = $1
          ORDER BY lower(name), id`,
        [organizationId]);
      return rows.map((row) => ({
        key: String(row.key),
        label: String(row.label),
        details: {
          region: String(row.region ?? ""),
          supplierType: String(row.supplierType ?? ""),
          producerCount: Number(row.producerCount ?? 0),
          plotCount: Number(row.plotCount ?? 0),
        },
      }));
    }
    if (kind === "product") {
      const rows = await queryMany<Record<string, unknown>>(client,
        `SELECT id::text AS key,
                COALESCE(NULLIF(trim(name_json->>'de'), ''), NULLIF(trim(name_json->>'en'), ''), id::text) AS label,
                product_type AS "productType",
                legal_requirement AS "legalRequirement",
                legal_requirement_name AS "legalRequirementName",
                weight,
                volume
           FROM products
          WHERE organization_id = $1
          ORDER BY lower(COALESCE(name_json->>'de', name_json->>'en', '')), id`,
        [organizationId]);
      return rows.map((row) => ({
        key: String(row.key),
        label: String(row.label),
        details: {
          productType: String(row.productType ?? ""),
          legalRequirement: Boolean(row.legalRequirement),
          legalRequirementName: String(row.legalRequirementName ?? ""),
          weight: row.weight === null ? null : Number(row.weight),
          volume: row.volume === null ? null : Number(row.volume),
        },
      }));
    }
    const rows = await queryMany<Record<string, unknown>>(client,
      `SELECT id::text AS key,
              display_name AS label,
              email,
              role::text AS "primaryRole",
              assigned_roles AS "assignedRoles",
              active
         FROM users
        WHERE organization_id = $1
        ORDER BY lower(display_name), lower(email), id`,
      [organizationId]);
    return rows.map((row) => ({
      key: String(row.key),
      label: String(row.label),
      details: {
        email: String(row.email ?? ""),
        primaryRole: String(row.primaryRole ?? ""),
        assignedRoles: (Array.isArray(row.assignedRoles) ? row.assignedRoles : []).map((value) => String(value)),
        active: Boolean(row.active),
      },
    }));
  };

  const listManagedGroups = async (
    request: FastifyRequest,
    reply: Parameters<typeof sendData>[0],
    kind: z.infer<typeof groupKindSchema>,
  ) => {
    assertPermission(request.auth!, sectionByGroupKind[kind], false);
    const organizationId = resolveManagedOrganizationId(request, undefined, false);
    const auth = request.auth!;
    const payload = await withContext(pool, auth, async (client) => {
      try {
        const groups = await queryMany<Record<string, unknown>>(client,
          `SELECT group_id AS "groupId", mode, created_at AS "createdAt", updated_at AS "updatedAt"
             FROM ${kind}_groups
            WHERE organization_id = $1
            ORDER BY lower(group_id)`,
          [organizationId]);
        const rows = await queryMany<Record<string, unknown>>(client,
          `SELECT group_id AS "groupId", sequence_id AS "sequenceId",
                  member_key AS "memberKey", organization_roles AS "organizationRoles"
             FROM ${kind}_group_members
            WHERE organization_id = $1
            ORDER BY lower(group_id), sequence_id, member_key`,
          [organizationId]);
        const groupedEntries = new Map<string, Map<number, { sequenceId: number; memberKeys: string[]; organizationRoles: string[] }>>();
        for (const row of rows) {
          const groupId = String(row.groupId);
          const sequenceId = Number(row.sequenceId);
          const groupBucket = groupedEntries.get(groupId) ?? new Map<number, {
            sequenceId: number;
            memberKeys: string[];
            organizationRoles: string[];
          }>();
          if (!groupedEntries.has(groupId)) groupedEntries.set(groupId, groupBucket);
          const entry = groupBucket.get(sequenceId) ?? {
            sequenceId,
            memberKeys: [],
            organizationRoles: (Array.isArray(row.organizationRoles) ? row.organizationRoles : []).map((value) => String(value)),
          };
          if (!groupBucket.has(sequenceId)) groupBucket.set(sequenceId, entry);
          entry.memberKeys.push(String(row.memberKey));
        }
        const options = await selectGroupOptions(client, organizationId, kind);
        return {
          groups: groups.map((group) => ({
            groupId: String(group.groupId),
            mode: String(group.mode),
            createdAt: group.createdAt,
            updatedAt: group.updatedAt,
            entries: [...(groupedEntries.get(String(group.groupId))?.values() ?? [])],
          })),
          options,
          roleOptions: roles,
        };
      } catch (error) {
        if (!isUndefinedTableError(error)) throw error;
        const options = await selectGroupOptions(client, organizationId, kind);
        return {
          groups: [],
          options,
          roleOptions: roles,
        };
      }
    });
    return sendData(reply, payload);
  };

  const upsertManagedGroup = async (
    request: FastifyRequest,
    reply: Parameters<typeof sendData>[0],
    kind: z.infer<typeof groupKindSchema>,
    groupIdFromPath?: string,
  ) => {
    assertPermission(request.auth!, sectionByGroupKind[kind], true);
    const organizationId = resolveManagedOrganizationId(request, undefined, false);
    const auth = request.auth!;
    const body = parse(groupUpsertSchema, request.body);
    if (groupIdFromPath && groupIdFromPath !== body.groupId) {
      throw badRequest("GROUP_ID_MISMATCH", "groupId in path must match groupId in body.");
    }
    const response = await withContext(pool, auth, async (client) => {
      if (!groupIdFromPath) {
        const existing = await queryOne(client,
          `SELECT 1 FROM ${kind}_groups WHERE organization_id = $1 AND group_id = $2`,
          [organizationId, body.groupId]);
        if (existing) throw conflict("GROUP_ID_EXISTS", `Group '${body.groupId}' already exists.`);
      }
      const group = await queryOne<Record<string, unknown>>(client,
        groupIdFromPath
          ? `UPDATE ${kind}_groups
                SET mode = $3
              WHERE organization_id = $1 AND group_id = $2
              RETURNING group_id AS "groupId", mode, created_at AS "createdAt", updated_at AS "updatedAt"`
          : `INSERT INTO ${kind}_groups(organization_id, group_id, mode)
             VALUES ($1, $2, $3)
             RETURNING group_id AS "groupId", mode, created_at AS "createdAt", updated_at AS "updatedAt"`,
        [organizationId, body.groupId, body.mode]);
      if (!group) throw notFound("Group");
      await client.query(
        `DELETE FROM ${kind}_group_members WHERE organization_id = $1 AND group_id = $2`,
        [organizationId, body.groupId],
      );
      for (const entry of body.entries) {
        for (const memberKey of entry.memberKeys) {
          await client.query(
            `INSERT INTO ${kind}_group_members
              (organization_id, group_id, sequence_id, member_key, organization_roles)
             VALUES ($1, $2, $3, $4, $5::user_role[])`,
            [
              organizationId,
              body.groupId,
              entry.sequenceId,
              memberKey,
              JSON.stringify(body.mode === "equivalent" ? [] : entry.organizationRoles),
            ],
          );
        }
      }
      await writeAudit(
        client,
        request,
        auth,
        `${kind}_group.${groupIdFromPath ? "update" : "create"}`,
        `${kind}_group`,
        body.groupId,
        {
          organizationId,
          groupId: body.groupId,
          mode: body.mode,
          entries: body.entries.length,
        },
      );
      return {
        ...group,
        entries: body.entries,
      };
    });
    return sendData(reply, response, groupIdFromPath ? 200 : 201);
  };

  const deleteManagedGroup = async (
    request: FastifyRequest,
    reply: Parameters<typeof sendData>[0],
    kind: z.infer<typeof groupKindSchema>,
    groupId: string,
  ) => {
    assertPermission(request.auth!, sectionByGroupKind[kind], true);
    const organizationId = resolveManagedOrganizationId(request, undefined, false);
    const auth = request.auth!;
    await withContext(pool, auth, async (client) => {
      const deleted = await queryOne<Record<string, unknown>>(client,
        `DELETE FROM ${kind}_groups
          WHERE organization_id = $1 AND group_id = $2
          RETURNING group_id`,
        [organizationId, groupId]);
      if (!deleted) throw notFound("Group");
      await writeAudit(client, request, auth, `${kind}_group.delete`, `${kind}_group`, groupId, {
        organizationId,
        groupId,
      });
    });
    return sendData(reply, { deleted: true, groupId });
  };

  for (const kind of groupKindSchema.options) {
    const basePath = `/api/v1/admin/${kind}-groups`;
    app.get(basePath, protectedRoute, async (request, reply) => {
      return listManagedGroups(request, reply, kind);
    });

    app.post(basePath, protectedRoute, async (request, reply) => {
      return upsertManagedGroup(request, reply, kind);
    });

    app.patch(`${basePath}/:groupId`, protectedRoute, async (request, reply) => {
      const { groupId } = parse(z.object({ groupId: z.string().trim().min(1).max(120) }), request.params);
      return upsertManagedGroup(request, reply, kind, groupId);
    });

    app.delete(`${basePath}/:groupId`, protectedRoute, async (request, reply) => {
      const { groupId } = parse(z.object({ groupId: z.string().trim().min(1).max(120) }), request.params);
      return deleteManagedGroup(request, reply, kind, groupId);
    });
  }

  app.get("/api/v1/admin/organizations/:organizationId/config", protectedRoute, async (request, reply) => {
    const { organizationId } = parse(z.object({ organizationId: uuidSchema }), request.params);
    ensureOrgAdministration(request, organizationId);
    const auth = request.auth!;
    const row = await withContext(pool, auth, (client) =>
      queryOne<Record<string, unknown>>(client,
        `SELECT * FROM organization_api_config WHERE organization_id = $1`,
        [organizationId]));
    if (!row) throw notFound("API configuration");
    return sendData(reply, apiConfig(row));
  });

  app.put("/api/v1/admin/organizations/:organizationId/config", protectedRoute, async (request, reply) => {
    const { organizationId } = parse(z.object({ organizationId: uuidSchema }), request.params);
    ensureOrgAdministration(request, organizationId);
    const auth = request.auth!;
    const body = parse(configSchema, request.body);
    const encrypt = (value: string | null | undefined) =>
      value === undefined ? undefined : value === null || value === ""
        ? null
        : encryptSecret(config.CONFIG_ENCRYPTION_KEY, value);
    const username = encrypt(body.eu.username);
    const password = encrypt(body.eu.password);
    const clientId = encrypt(body.eu.clientId);
    const satelliteApiKey = encrypt(body.satelliteApiKey);
    const row = await withContext(pool, auth, async (client) => {
      const result = await queryOne<Record<string, unknown>>(client,
        `INSERT INTO organization_api_config (
           organization_id, satellite_enabled, satellite_endpoint,
           satellite_api_key_ciphertext, evidence_pack_enabled, eu_mode, eu_endpoint,
           eu_timeout_ms, eu_username_ciphertext, eu_password_ciphertext,
           eu_client_id_ciphertext, extra_config, satellite_comparison_enabled,
           eudr_v2_enabled, eudr_v2_assessments_enabled, eudr_v2_ui_enabled
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, COALESCE($17::boolean, false),
           $18, $19, $20
         )
         ON CONFLICT (organization_id) DO UPDATE SET
           satellite_enabled = EXCLUDED.satellite_enabled,
           satellite_endpoint = EXCLUDED.satellite_endpoint,
           satellite_api_key_ciphertext = CASE WHEN $13 THEN EXCLUDED.satellite_api_key_ciphertext ELSE organization_api_config.satellite_api_key_ciphertext END,
           evidence_pack_enabled = EXCLUDED.evidence_pack_enabled,
           eu_mode = EXCLUDED.eu_mode,
           eu_endpoint = EXCLUDED.eu_endpoint,
           eu_timeout_ms = EXCLUDED.eu_timeout_ms,
           eu_username_ciphertext = CASE WHEN $14 THEN EXCLUDED.eu_username_ciphertext ELSE organization_api_config.eu_username_ciphertext END,
           eu_password_ciphertext = CASE WHEN $15 THEN EXCLUDED.eu_password_ciphertext ELSE organization_api_config.eu_password_ciphertext END,
           eu_client_id_ciphertext = CASE WHEN $16 THEN EXCLUDED.eu_client_id_ciphertext ELSE organization_api_config.eu_client_id_ciphertext END,
           extra_config = EXCLUDED.extra_config,
           satellite_comparison_enabled = COALESCE($17::boolean, organization_api_config.satellite_comparison_enabled),
           eudr_v2_enabled = EXCLUDED.eudr_v2_enabled,
           eudr_v2_assessments_enabled = EXCLUDED.eudr_v2_assessments_enabled,
           eudr_v2_ui_enabled = EXCLUDED.eudr_v2_ui_enabled
         RETURNING *`,
        [
          organizationId,
          body.satelliteEnabled,
          body.satelliteEndpoint,
          satelliteApiKey ?? null,
          body.evidencePackEnabled,
          body.eu.mode,
          body.eu.endpoint,
          body.eu.timeoutMs,
          username ?? null,
          password ?? null,
          clientId ?? null,
          JSON.stringify(body.extra),
          satelliteApiKey !== undefined,
          username !== undefined,
          password !== undefined,
          clientId !== undefined,
          body.satelliteComparisonEnabled ?? null,
          body.eudrV2Enabled,
          body.eudrV2AssessmentsEnabled,
          body.eudrV2UiEnabled,
        ]);
      await writeAudit(client, request, auth, "api_config.update", "organization", organizationId, {
        organizationId,
        satelliteEnabled: body.satelliteEnabled,
        satelliteComparisonEnabled: body.satelliteComparisonEnabled,
        satelliteEndpoint: body.satelliteEndpoint,
        evidencePackEnabled: body.evidencePackEnabled,
        eudrV2Enabled: body.eudrV2Enabled,
        eudrV2AssessmentsEnabled: body.eudrV2AssessmentsEnabled,
        eudrV2UiEnabled: body.eudrV2UiEnabled,
        euMode: body.eu.mode,
        euEndpoint: body.eu.endpoint,
        secretsChanged: {
          username: username !== undefined,
          password: password !== undefined,
          clientId: clientId !== undefined,
          satelliteApiKey: satelliteApiKey !== undefined,
        },
      });
      return result!;
    });
    return sendData(reply, apiConfig(row));
  });

  app.get("/api/v1/admin/organizations/:organizationId/geofences", protectedRoute, async (request, reply) => {
    const { organizationId } = parse(z.object({ organizationId: uuidSchema }), request.params);
    organizationFor(request, organizationId);
    requireRoles(request, ["system_admin", "org_admin", "reviewer", "auditor"]);
    const rows = await withContext(pool, request.auth!, (client) =>
      queryMany(client,
        `SELECT id, organization_id AS "organizationId", name,
                ST_AsGeoJSON(polygon)::jsonb AS polygon, active,
                created_at AS "createdAt", updated_at AS "updatedAt"
           FROM geofences WHERE organization_id = $1 ORDER BY name`,
        [organizationId]));
    return sendData(reply, rows);
  });

  app.post("/api/v1/admin/organizations/:organizationId/geofences", protectedRoute, async (request, reply) => {
    const { organizationId } = parse(z.object({ organizationId: uuidSchema }), request.params);
    ensureOrgAdministration(request, organizationId);
    const auth = request.auth!;
    const body = parse(geofenceSchema, request.body);
    const polygon = parsePolygon(body.polygon);
    const row = await withContext(pool, auth, async (client) => {
      const result = await queryOne(client,
        `INSERT INTO geofences(organization_id, name, polygon, active, created_by)
         VALUES ($1, $2, ST_SetSRID(ST_GeomFromGeoJSON($3), 4326), $4, $5)
         RETURNING id, organization_id AS "organizationId", name,
                   ST_AsGeoJSON(polygon)::jsonb AS polygon, active, created_at AS "createdAt"`,
        [organizationId, body.name, JSON.stringify(polygon), body.active, auth.userId]);
      await writeAudit(client, request, auth, "geofence.create", "geofence", String(result!.id), {
        organizationId,
        name: body.name,
      });
      return result;
    });
    return sendData(reply, row, 201);
  });

  app.patch("/api/v1/admin/organizations/:organizationId/geofences/:geofenceId", protectedRoute, async (request, reply) => {
    const { organizationId, geofenceId } = parse(
      z.object({ organizationId: uuidSchema, geofenceId: uuidSchema }),
      request.params,
    );
    ensureOrgAdministration(request, organizationId);
    const auth = request.auth!;
    const body = parse(geofenceSchema.partial().refine((value) => Object.keys(value).length > 0), request.body);
    const polygon = body.polygon === undefined ? null : parsePolygon(body.polygon);
    const row = await withContext(pool, auth, async (client) => {
      const result = await queryOne(client,
        `UPDATE geofences
            SET name = COALESCE($3, name),
                polygon = CASE WHEN $4::text IS NULL THEN polygon
                  ELSE ST_SetSRID(ST_GeomFromGeoJSON($4), 4326) END,
                active = COALESCE($5, active)
          WHERE id = $1 AND organization_id = $2
          RETURNING id, organization_id AS "organizationId", name,
                    ST_AsGeoJSON(polygon)::jsonb AS polygon, active, updated_at AS "updatedAt"`,
        [geofenceId, organizationId, body.name ?? null, polygon ? JSON.stringify(polygon) : null, body.active ?? null]);
      if (!result) throw notFound("Geofence");
      await writeAudit(client, request, auth, "geofence.update", "geofence", geofenceId, {
        organizationId,
        name: body.name,
        active: body.active,
        geometryChanged: Boolean(polygon),
      });
      return result;
    });
    return sendData(reply, row);
  });

  app.get("/api/v1/admin/organizations/:organizationId/reviews", protectedRoute, async (request, reply) => {
    const { organizationId } = parse(z.object({ organizationId: uuidSchema }), request.params);
    organizationFor(request, organizationId);
    requireRoles(request, ["system_admin", "org_admin", "reviewer", "auditor"]);
    const rows = await withContext(pool, request.auth!, async (client) => {
      const geofence = await queryMany(client,
        `SELECT id, 'geofence' AS type, entity_id AS "subjectId", status, reason,
                review_note AS "reviewNote", created_at AS "createdAt", reviewed_at AS "reviewedAt"
           FROM geofence_violations WHERE organization_id = $1`,
        [organizationId]);
      const dds = await queryMany(client,
        `SELECT r.id, 'dds' AS type, r.subject_id AS "subjectId", r.status,
                'DDS submission approval' AS reason, r.review_note AS "reviewNote",
                r.created_at AS "createdAt", r.reviewed_at AS "reviewedAt"
           FROM review_requests r WHERE r.organization_id = $1`,
        [organizationId]);
      return [...geofence, ...dds].sort((a: any, b: any) =>
        String(b.createdAt).localeCompare(String(a.createdAt)));
    });
    return sendData(reply, rows);
  });

  app.post("/api/v1/admin/reviews/:type/:reviewId/decision", protectedRoute, async (request, reply) => {
    const auth = requireRoles(request, ["system_admin", "org_admin", "reviewer"]);
    const { type, reviewId } = parse(
      z.object({ type: z.enum(["geofence", "dds"]), reviewId: uuidSchema }),
      request.params,
    );
    const body = parse(reviewSchema, request.body);
    const result = await withContext(pool, auth, async (client) => {
      const table = type === "geofence" ? "geofence_violations" : "review_requests";
      const row = await queryOne<{ id: string; organization_id: string }>(client,
        `SELECT id, organization_id FROM ${table} WHERE id = $1`,
        [reviewId]);
      if (!row) throw notFound("Review");
      organizationFor(request, row.organization_id);
      const updated = await queryOne(client,
        `UPDATE ${table}
            SET status = $2::review_status, reviewed_by = $3, review_note = $4, reviewed_at = now()
          WHERE id = $1
          RETURNING id, organization_id AS "organizationId", status, review_note AS "reviewNote",
                    reviewed_at AS "reviewedAt"`,
        [reviewId, body.decision, auth.userId, body.note]);
      await writeAudit(client, request, auth, `review.${body.decision}`, type, reviewId, {
        organizationId: row.organization_id,
        note: body.note,
      });
      return updated;
    });
    return sendData(reply, result);
  });

  app.get("/api/v1/admin/organizations/:organizationId/dds-reconciliation", protectedRoute, async (request, reply) => {
    const auth = requireRoles(request, ["system_admin", "org_admin"]);
    const { organizationId } = parse(z.object({ organizationId: uuidSchema }), request.params);
    organizationFor(request, organizationId);
    const actions = await withContext(pool, auth, (client) =>
      queryMany(client,
        `SELECT a.id, a.operation_id AS "operationId", a.idempotency_key AS "idempotencyKey",
                a.status, a.error_code AS "errorCode", a.created_at AS "createdAt",
                a.updated_at AS "updatedAt", o.subject_id AS "subjectId",
                o.phase AS "operationPhase", o.message, o.external_reference AS "externalReference"
           FROM dds_actions a
           JOIN operational_requests o
             ON o.organization_id = a.organization_id AND o.id = a.operation_id
          WHERE a.organization_id = $1
            AND a.action = 'submit'
            AND a.status IN ('processing', 'uncertain')
          ORDER BY a.updated_at`,
        [organizationId]));
    return sendData(reply, actions);
  });

  app.post("/api/v1/admin/dds-actions/:actionId/reconcile", protectedRoute, async (request, reply) => {
    const auth = requireRoles(request, ["system_admin", "org_admin"]);
    const { actionId } = parse(z.object({ actionId: uuidSchema }), request.params);
    const body = parse(reconciliationSchema, request.body);
    const result = await withContext(pool, auth, async (client) => {
      const action = await queryOne<{
        id: string;
        organization_id: string;
        operation_id: string;
        action: string;
        status: string;
        updated_at: Date;
      }>(client,
        `SELECT id, organization_id, operation_id, action, status, updated_at
           FROM dds_actions WHERE id = $1 FOR UPDATE`,
        [actionId]);
      if (!action || action.action !== "submit") throw notFound("DDS reconciliation action");
      organizationFor(request, action.organization_id);
      if (!["processing", "uncertain"].includes(action.status)) {
        throw conflict("DDS_ACTION_ALREADY_RESOLVED", "This DDS action has already been resolved.");
      }
      if (
        action.status === "processing" &&
        Date.now() - action.updated_at.getTime() < 120_000
      ) {
        throw conflict(
          "DDS_ACTION_STILL_PROCESSING",
          "Wait two minutes before reconciling a still-processing submission.",
        );
      }
      const operation = await queryOne<{
        id: string;
        kind: "dds";
        subject_id: string;
        status: string;
        phase: string | null;
        download_url: string | null;
        message: string | null;
        external_reference: string | null;
        updated_at: Date;
      }>(client,
        body.decision === "confirm_submitted"
          ? `UPDATE operational_requests
                SET status = 'completed', phase = 'submitted',
                    external_reference = $2, message = 'Submission confirmed by administrator reconciliation.'
              WHERE id = $1 RETURNING *`
          : `UPDATE operational_requests
                SET status = 'completed', phase = 'validated',
                    external_reference = NULL, message = 'Submission marked as not submitted by administrator reconciliation.'
              WHERE id = $1 RETURNING *`,
        body.decision === "confirm_submitted"
          ? [action.operation_id, body.externalReference]
          : [action.operation_id]);
      if (!operation) throw notFound("DDS draft");
      const operationData = {
        id: operation.id,
        kind: operation.kind,
        subjectId: operation.subject_id,
        status: operation.status,
        ...(operation.message ? { message: operation.message } : {}),
        ...(operation.external_reference
          ? { externalReference: operation.external_reference }
          : {}),
        phase: operation.phase,
        updatedAt: operation.updated_at.toISOString(),
      };
      const storedResponse = body.decision === "confirm_submitted"
        ? { ok: true, statusCode: 200, data: operationData }
        : {
            ok: false,
            statusCode: 409,
            error: {
              code: "DDS_RECONCILED_NOT_SUBMITTED",
              message: "The submission was reconciled as not submitted; use a new idempotency key to retry.",
            },
          };
      await client.query(
        `UPDATE dds_actions
            SET status = $2, response = $3::jsonb, error_code = $4,
                resolved_by = $5, resolution_note = $6, resolved_at = now()
          WHERE id = $1`,
        [
          action.id,
          body.decision === "confirm_submitted" ? "completed" : "failed",
          JSON.stringify(storedResponse),
          body.decision === "confirm_submitted" ? null : "DDS_RECONCILED_NOT_SUBMITTED",
          auth.userId,
          body.note,
        ],
      );
      await writeAudit(
        client,
        request,
        auth,
        body.decision === "confirm_submitted"
          ? "dds.reconcile.confirm_submitted"
          : "dds.reconcile.reset_not_submitted",
        "dds",
        action.operation_id,
        {
          organizationId: action.organization_id,
          actionId: action.id,
          externalReference: body.externalReference,
          note: body.note,
        },
      );
      return {
        actionId: action.id,
        decision: body.decision,
        operation: operationData,
      };
    });
    return sendData(reply, result);
  });

  app.get("/api/v1/admin/organizations/:organizationId/audit-logs", protectedRoute, async (request, reply) => {
    const { organizationId } = parse(z.object({ organizationId: uuidSchema }), request.params);
    organizationFor(request, organizationId);
    requireRoles(request, ["system_admin", "org_admin", "auditor"]);
    const query = parse(z.object({
      limit: z.coerce.number().int().min(1).max(200).default(100),
      before: z.coerce.date().optional(),
    }), request.query);
    const rows = await withContext(pool, request.auth!, (client) =>
      queryMany(client,
        `SELECT id, actor_user_id AS "actorUserId", action, resource_type AS "resourceType",
                resource_id AS "resourceId", ip::text, details, created_at AS "createdAt"
           FROM audit_logs
          WHERE organization_id = $1 AND ($2::timestamptz IS NULL OR created_at < $2)
          ORDER BY created_at DESC LIMIT $3`,
        [organizationId, query.before ?? null, query.limit]));
    return sendData(reply, rows);
  });
}
