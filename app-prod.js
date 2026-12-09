import { calculateCompletion } from "./src/domain.mjs?v=1";
import {
  SUPPORTED_LANGUAGES,
  applyTranslations,
  translate,
} from "./src/i18n.mjs?v=6";
import { format } from "./src/i18n-prod.mjs?v=10";
import { initEditionSwitch } from "./src/edition.mjs?v=1";
import {
  backgroundAreas, backgroundResolution, backgroundBbox, bboxContains, bboxKey, bboxTooLarge, buildMapSvg, clampToBbox, createProjection,
  geoJsonFeature, groupOptions, maxDisplacementMetres, metresToDegrees, moveVertex, outerRing, plotTone,
  plotsInGroup, plotsForPolygonView, ringIsSimple, ringPath, sameRing, translateRing,
} from "./src/plot-map.mjs?v=5";
import { canRequestSatellite, satelliteOutcome } from "./src/satellite.mjs?v=1";
import { initAccessManagement } from "./src/access-management.mjs?v=1";
import { initRegistrationManagement } from "./src/registration-management.mjs?v=1";
import { initFarmerManagement } from "./src/farmer-management.mjs?v=3";
import { initPasswordRecovery } from "./src/password-recovery.mjs?v=2";
import { initGooglePlotMap } from "./src/google-plot-map.mjs?v=2";
import { enhanceFrontpage } from "./src/frontpage-ui.mjs?v=1";
import {
  DEVICE_ACTIVITY_THROTTLE_MS,
  DEVICE_SESSION_ABSOLUTE_MS,
  DEVICE_SESSION_IDLE_MS,
  clearDeviceAuth,
  deviceSessionExpired,
  getOrCreateDeviceId,
  isValidDeviceSession,
} from "./src/device-session.mjs?v=1";

const SHIPMENT_STATUSES = ["planned", "in_transit", "arrived", "cancelled"];
const CORRECTION_SCOPES = ["plot", "group", "all"];
const CORRECTION_GROUP_TYPES = ["supplier", "producer"];
const CORRECTION_CATEGORIES = ["geometry", "area", "geofence", "duplicate", "evidence", "other"];
const CHECK_GLYPH = { ok: "✓", fail: "!", pending: "·" };
const WRITE_ROLES = ["system_admin", "org_admin", "reviewer"];
const ADMIN_ROLES = ["system_admin", "org_admin"];
const DEFAULT_PLOT_PANEL_PREFERENCES = Object.freeze({
  automatedEvidenceVisible: true,
  polygonAuditVisible: true,
  automatedEvidenceCollapsed: false,
  polygonAuditCollapsed: false,
});
const STATUS_TONE = {
  planned: "neutral", in_transit: "warning", arrived: "success", cancelled: "danger",
  pending: "neutral", inside: "success", approved: "success", outside: "warning",
  review_required: "warning", rejected: "danger", queued: "neutral", processing: "neutral",
  completed: "success", failed: "danger", not_configured: "warning", initiated: "neutral",
  uploaded: "neutral", open: "warning", resolved: "success",
};
const DETAIL_VIEW = {
  supplier: "suppliers", correction: "plots", shipment: "shipments",
  review: "risk", operation: "dds", document: "dds",
};

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const escapeHtml = (value) => String(value ?? "")
  .replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");

function normalizePath(path) {
  if (/^https?:\/\//i.test(path)) {
    return new URL(path).pathname.replace(/^\/+/, "");
  }
  return String(path).replace(/^\/+/, "");
}

function normalizeBaseUrl(value) {
  if (typeof value !== "string" || value.trim() === "") return null;
  const parsed = new URL(value.trim(), window.location.origin);
  return parsed.toString().replace(/\/+$/, "");
}

function resolveApiBaseUrl() {
  const configuredBaseUrl = normalizeBaseUrl(window.TRACEBACKEND_API_BASE_URL)
    ?? normalizeBaseUrl(document.querySelector("meta[name='tracebackend-api-base-url']")?.content);
  return configuredBaseUrl ?? window.location.origin;
}

function buildApiUrl(path) {
  const normalizedPath = normalizePath(path);
  return new URL(normalizedPath, `${apiBaseUrl}/`).toString();
}

const apiBaseUrl = resolveApiBaseUrl();

const state = {
  language: initialLanguage(),
  user: null,
  organizationId: null,
  organizations: [],
  organization: null,
  dashboard: null,
  shipments: [],
  charges: [],
  products: [],
  plots: [],
  plotsFailed: false,
  corrections: [],
  plotTab: "all",
  mapProvider: "copernicus",
  mapSatellite: true,
  mapComparison: "off",
  comparisonPosition: 50,
  comparisonConfig: null,
  selectedPlotIds: new Set(),
  backgrounds: new Map(),
  plotBboxes: new Map(),
  plotVersions: new Map(),
  edit: null,
  dragging: false,
  redrawAfterDrag: false,
  satelliteBusy: false,
  satelliteLoading: new Set(),
  satelliteStatusLoaded: new Set(),
  satelliteOperations: new Map(),
  satelliteKeys: new Map(),
  satelliteErrors: new Map(),
  satelliteImages: new Map(),
  plotPanels: loadPlotPanelPreferences(),
  plotAudit: {
    running: false,
    statusKey: "prod.audit.idle",
    statusMessage: "",
    results: new Map(),
  },
  polygonAudit: {
    running: false,
    statusKey: "prod.polygonAudit.idle",
    statusMessage: "",
    items: new Map(),
    selectedId: null,
    editing: null,
    evidenceLayer: "all",
  },
  editingShipmentId: null,
  deletingShipmentId: null,
  chargeGeneration: null,
  chargeGroups: null,
  chargeNotifications: [],
};
const deviceId = getOrCreateDeviceId(localStorage);
const appVersion = document.querySelector('meta[name="application-version"]')?.content;
const deviceHeaders = () => ({
  "X-Device-Id": deviceId,
  "X-Device-Platform": "web",
  ...(appVersion ? { "X-App-Version": appVersion } : {}),
});

class ApiError extends Error {
  constructor(message, status, code, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function chargesByShipmentId(shipmentId) {
  return state.charges.filter((charge) => charge.shipmentId === shipmentId);
}

function shipmentReferenceById(shipmentId) {
  return state.shipments.find((shipment) => shipment.id === shipmentId)?.reference ?? shortId(shipmentId);
}

function warningLabel(code, fallbackMessage) {
  const key = `charge.warning.${code}`;
  const translated = translate(state.language, key);
  if (translated !== key) return translated;
  return fallbackMessage || code;
}

function warningContextText(context) {
  if (!context || typeof context !== "object") return "";
  const entries = Object.entries(context).filter(([, value]) => value !== null && value !== undefined && value !== "");
  if (!entries.length) return "";
  return entries.map(([key, value]) => `${key}: ${value}`).join(" · ");
}

function closeChargeWarningDialog() {
  const dialog = $("#charge-warning-dialog");
  if (!dialog?.open) return;
  dialog.close();
}

function chargeNotificationStorageKey() {
  if (!state.organizationId || !state.user?.id) return null;
  return `charge.notifications.lastSeen.${state.organizationId}.${state.user.id}`;
}

function readChargeNotificationSince() {
  const key = chargeNotificationStorageKey();
  return key ? sessionStorage.getItem(key) : null;
}

function writeChargeNotificationSince(value) {
  const key = chargeNotificationStorageKey();
  if (!key || !value) return;
  sessionStorage.setItem(key, value);
}

function closeChargeNotificationDialog() {
  const dialog = $("#charge-notification-dialog");
  if (!dialog?.open) return;
  dialog.close();
}

function renderChargeNotificationDialog() {
  const title = $("#charge-notification-title");
  const head = $("#charge-notification-head");
  const list = $("#charge-notification-list");
  const status = $("#charge-notification-status");
  const latest = state.chargeNotifications[0] || null;
  const fallbackAgent = (item) => (item.assignmentAgentName
    ? `${item.assignmentAgentName}${item.assignmentAgentEmail ? ` · ${item.assignmentAgentEmail}` : ""}`
    : (item.agentGroupId ? `${t("charge.assignment.group")}: ${item.agentGroupId}` : "—"));
  if (title) title.textContent = t("charge.notification.title");
  if (head) {
    if (!latest) {
      head.innerHTML = "";
    } else {
      const agentLabel = fallbackAgent(latest);
      head.innerHTML = `
        <dl class="detail-list">
          <div><dt>${escapeHtml(t("charge.notification.agent"))}</dt><dd>${escapeHtml(agentLabel)}</dd></div>
          <div><dt>${escapeHtml(t("charge.notification.time"))}</dt><dd>${escapeHtml(formatDateTime(latest.assignmentNotifiedAt || latest.updatedAt))}</dd></div>
          <div><dt>${escapeHtml(t("charge.notification.location"))}</dt><dd>${escapeHtml(latest.assignmentLocation || "—")}</dd></div>
          <div><dt>${escapeHtml(t("charge.notification.sessionId"))}</dt><dd>${escapeHtml(latest.transactionSessionId || "—")}</dd></div>
          <div><dt>${escapeHtml(t("charge.notification.sessionStart"))}</dt><dd>${escapeHtml(formatDateTime(latest.sessionStartedAt))}</dd></div>
          <div><dt>${escapeHtml(t("charge.notification.sessionEnd"))}</dt><dd>${escapeHtml(formatDateTime(latest.sessionEndedAt))}</dd></div>
        </dl>
      `;
    }
  }
  if (list) {
    list.innerHTML = state.chargeNotifications.map((charge) => `
      <li class="charge-notification-item">
        <strong>${escapeHtml(charge.shipmentReference || shortId(charge.shipmentId))}</strong>
        <dl class="detail-list">
          <div><dt>${escapeHtml(t("charge.notification.shipment"))}</dt><dd>${escapeHtml(charge.shipmentReference || shortId(charge.shipmentId))}</dd></div>
          <div><dt>${escapeHtml(t("charge.notification.producer"))}</dt><dd>${escapeHtml(charge.producerName || "—")}</dd></div>
          <div><dt>${escapeHtml(t("charge.notification.farm"))}</dt><dd>${escapeHtml(charge.farmName || "—")}</dd></div>
          <div><dt>${escapeHtml(t("charge.notification.quantity"))}</dt><dd>${escapeHtml(`${formatNumber(charge.quantityKg, 3)} kg`)}</dd></div>
          <div><dt>${escapeHtml(t("charge.notification.agent"))}</dt><dd>${escapeHtml(fallbackAgent(charge))}</dd></div>
          <div><dt>${escapeHtml(t("prod.common.status"))}</dt><dd>${escapeHtml(labelFor("prod.status", charge.status))}</dd></div>
          <div><dt>${escapeHtml(t("charge.notification.time"))}</dt><dd>${escapeHtml(formatDateTime(charge.assignmentNotifiedAt || charge.updatedAt))}</dd></div>
          <div><dt>${escapeHtml(t("charge.notification.location"))}</dt><dd>${escapeHtml(charge.assignmentLocation || "—")}</dd></div>
          <div><dt>${escapeHtml(t("charge.notification.sessionId"))}</dt><dd>${escapeHtml(charge.transactionSessionId || "—")}</dd></div>
          <div><dt>${escapeHtml(t("charge.notification.sessionStart"))}</dt><dd>${escapeHtml(formatDateTime(charge.sessionStartedAt))}</dd></div>
          <div><dt>${escapeHtml(t("charge.notification.sessionEnd"))}</dt><dd>${escapeHtml(formatDateTime(charge.sessionEndedAt))}</dd></div>
        </dl>
        <div class="row-actions">
          ${!charge.sessionStartedAt
    ? `<button type="button" class="secondary-button" data-charge-session-start="${escapeHtml(charge.id)}">${escapeHtml(t("charge.notification.accept"))}</button>`
    : ""}
          ${charge.sessionStartedAt && !charge.sessionEndedAt
    ? `<button type="button" class="primary-button" data-charge-session-end="${escapeHtml(charge.id)}">${escapeHtml(t("charge.notification.markSynced"))}</button>`
    : ""}
          ${charge.sessionEndedAt
    ? `<small>${escapeHtml(t("charge.notification.completed"))}</small>`
    : ""}
        </div>
      </li>`).join("");
  }
  if (status) {
    status.textContent = t("charge.notification.count", { count: state.chargeNotifications.length });
  }

  async function startChargeSession(chargeId, button) {
    const status = $("#charge-notification-status");
    button.disabled = true;
    if (status) status.textContent = "";
    try {
      const updated = await api(`/api/v1/charges/${chargeId}/session/start`, { method: "PATCH", body: {} });
      const index = state.chargeNotifications.findIndex((item) => item.id === chargeId);
      if (index >= 0) state.chargeNotifications[index] = updated;
      renderChargeNotificationDialog();
      showToast(t("charge.notification.sessionStarted"));
    } catch (error) {
      if (status) status.textContent = describeError(error, "charge.notification.sessionStartFailed");
    } finally {
      button.disabled = false;
    }
  }

  async function endChargeSession(chargeId, button) {
    const status = $("#charge-notification-status");
    button.disabled = true;
    if (status) status.textContent = "";
    try {
      await api(`/api/v1/charges/${chargeId}/session/end`, { method: "PATCH", body: {} });
      state.chargeNotifications = state.chargeNotifications.filter((item) => item.id !== chargeId);
      renderChargeNotificationDialog();
      showToast(t("charge.notification.sessionEnded"));
      if (!state.chargeNotifications.length) {
        closeChargeNotificationDialog();
        void refreshWorkspace();
      }
    } catch (error) {
      if (status) status.textContent = describeError(error, "charge.notification.sessionEndFailed");
    } finally {
      button.disabled = false;
    }
  }
}

async function checkChargeNotifications() {
  if (!canRead("charges")) return;
  try {
    const since = readChargeNotificationSince();
    const params = new URLSearchParams({ limit: "25" });
    if (since) params.set("since", since);
    const notifications = await api(`/api/v1/charges/assigned?${params.toString()}`).catch((error) => {
      if (error.status === 404) return null;
      throw error;
    });
    const assigned = Array.isArray(notifications) ? notifications : [];
    if (!assigned.length) return;
    state.chargeNotifications = assigned;
    renderChargeNotificationDialog();
    $$("dialog[open]").forEach((dialog) => dialog.close());
    $("#charge-notification-dialog")?.showModal();
  } catch (error) {
    console.warn("Charge notifications unavailable", error);
  }
}

function showChargeWarnings(shipmentId, warnings) {
  state.chargeGeneration = { shipmentId, warnings };
  const list = $("#charge-warning-list");
  const title = $("#charge-warning-title");
  const status = $("#charge-warning-status");
  if (title) title.textContent = t("charge.warning.title", { ref: shipmentReferenceById(shipmentId) });
  if (list) {
    list.innerHTML = (warnings || []).map((warning) => {
      const code = String(warning.code || "WARNING");
      const text = warningLabel(code, warning.message);
      const context = warningContextText(warning.context);
      return `<li><strong>${escapeHtml(code)}</strong> · ${escapeHtml(text)}${context ? `<br><small>${escapeHtml(context)}</small>` : ""}</li>`;
    }).join("");
  }
  if (status) status.textContent = "";
  $$("dialog[open]").forEach((dialog) => dialog.close());
  $("#charge-warning-dialog")?.showModal();
}

async function createChargesFromShipment(shipmentId, overwrite) {
  await api(`/api/v1/charges/from-shipment/${shipmentId}`, {
    method: "POST",
    body: {
      validateOnly: false,
      allowWarnings: true,
      overwrite,
    },
  });
  await refreshWorkspace();
  renderCharges();
  showToast(t("charge.generated"));
}

async function generateChargesFromShipment(shipmentId) {
  try {
    await api(`/api/v1/charges/from-shipment/${shipmentId}`, {
      method: "POST",
      body: {
        validateOnly: true,
        allowWarnings: false,
        overwrite: false,
      },
    });
  } catch (error) {
    if (error?.code === "CHARGE_VALIDATION_WARNING") {
      const warnings = Array.isArray(error?.details?.warnings) ? error.details.warnings : [];
      showChargeWarnings(shipmentId, warnings);
      return;
    }
    showToast(describeError(error, "charge.generateFailed"));
    return;
  }
  try {
    await createChargesFromShipment(shipmentId, false);
  } catch (error) {
    if (error?.code === "CHARGES_EXIST") {
      const overwrite = window.confirm(t("charge.overwriteConfirm", { ref: shipmentReferenceById(shipmentId) }));
      if (!overwrite) return;
      try {
        await createChargesFromShipment(shipmentId, true);
      } catch (overwriteError) {
        showToast(describeError(overwriteError, "charge.generateFailed"));
      }
      return;
    }
    showToast(describeError(error, "charge.generateFailed"));
  }
}

function renderChargeAssignmentDialog(shipmentId) {
  const shipment = state.shipments.find((item) => item.id === shipmentId);
  if (!shipment) return;
  const charges = chargesByShipmentId(shipmentId);
  const members = (state.organization?.members || []).filter((member) => member.active !== false);
  $("#charge-assignment-title").textContent = t("charge.assignment.title", { ref: shipment.reference });
  const rows = $("#charge-assignment-body");
  if (rows) {
    rows.innerHTML = charges.length
      ? charges.map((charge) => `
        <tr data-charge-id="${escapeHtml(charge.id)}">
          <td>${escapeHtml(charge.producerName || "—")}</td>
          <td>${escapeHtml(charge.farmName || "—")}</td>
          <td>${formatNumber(charge.quantityKg, 3)} kg</td>
          <td><span class="badge ${STATUS_TONE[charge.status] ?? "neutral"}">${escapeHtml(labelFor("prod.status", charge.status))}</span></td>
          <td>
            <select data-charge-agent>
              <option value="">${escapeHtml(t("charge.assignment.none"))}</option>
              ${members.map((member) => `
                <option value="${escapeHtml(member.id)}"${member.id === charge.agentUserId ? " selected" : ""}>
                  ${escapeHtml(member.displayName)} · ${escapeHtml(member.email)}
                </option>`).join("")}
            </select>
          </td>
          <td><input data-charge-group value="${escapeHtml(charge.agentGroupId || "")}" list="charge-group-options" maxlength="120" placeholder="${escapeHtml(t("charge.assignment.groupPlaceholder"))}"></td>
          <td>
            <button type="button" class="secondary-button" data-charge-assignment-save="${escapeHtml(charge.id)}">${escapeHtml(t("charge.assignment.save"))}</button>
          </td>
        </tr>`).join("")
      : emptyRow(7, "prod.shipment.empty");
  }
  const datalist = $("#charge-group-options");
  if (datalist) {
    const groups = state.chargeGroups || [];
    datalist.innerHTML = groups.map((groupId) => `<option value="${escapeHtml(groupId)}"></option>`).join("");
  }
  $("#charge-assignment-status").textContent = "";
  $$("dialog[open]").forEach((dialog) => dialog.close());
  $("#charge-assignment-dialog")?.showModal();
}

async function ensureChargeGroupsLoaded() {
  if (Array.isArray(state.chargeGroups)) return;
  state.chargeGroups = [];
  if (!canRead("user-groups")) return;
  try {
    const response = await api("/api/v1/admin/user-groups");
    const groups = Array.isArray(response?.groups) ? response.groups : [];
    state.chargeGroups = groups
      .map((group) => String(group.groupId || "").trim())
      .filter(Boolean);
  } catch (error) {
    if (error?.status !== 404) showToast(describeError(error, "prod.common.loadFailed"));
  }
}

async function openChargeAssignment(shipmentId) {
  await ensureChargeGroupsLoaded();
  renderChargeAssignmentDialog(shipmentId);
}

async function saveChargeAssignment(button) {
  const row = button.closest("tr[data-charge-id]");
  if (!row) return;
  const chargeId = row.dataset.chargeId;
  const agentUserId = row.querySelector("[data-charge-agent]")?.value || null;
  const groupValue = row.querySelector("[data-charge-group]")?.value ?? "";
  const agentGroupId = String(groupValue).trim() || null;
  const status = $("#charge-assignment-status");
  button.disabled = true;
  if (status) status.textContent = "";
  try {
    const updated = await api(`/api/v1/charges/${chargeId}/assignment`, {
      method: "PATCH",
      body: { agentUserId, agentGroupId },
    });
    const index = state.charges.findIndex((charge) => charge.id === chargeId);
    if (index >= 0) state.charges[index] = updated;
    if (status) status.textContent = t("charge.assignment.saved");
    renderChargeAssignmentDialog(updated.shipmentId);
    renderCharges();
  } catch (error) {
    if (error.status === 401) return showLogin();
    if (status) status.textContent = describeError(error, "charge.assignment.failed");
  } finally {
    button.disabled = false;
  }
}

function renderCharges() {
  const rows = $("#charges-body");
  if (!rows) return;
  const grouped = new Map();
  for (const charge of state.charges) {
    const key = charge.shipmentId;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(charge);
  }
  const canGenerate = canEdit("charges");
  rows.innerHTML = state.shipments.length
    ? state.shipments.map((shipment) => {
      const charges = grouped.get(shipment.id) ?? [];
      const total = charges.reduce((sum, item) => sum + Number(item.quantityKg || 0), 0);
      const status = charges.length ? "ready" : "draft";
      const updated = charges.length
        ? charges.reduce((max, item) => max > item.updatedAt ? max : item.updatedAt, charges[0].updatedAt)
        : shipment.updatedAt;
      return `
        <tr>
          <td><strong>${escapeHtml(shipment.reference)}</strong></td>
          <td>${formatNumber(total, 3)} kg</td>
          <td>${escapeHtml(String(charges.length))}</td>
          <td>${statusBadge(status)}</td>
          <td>${escapeHtml(formatDateTime(updated))}</td>
          <td>
            ${canGenerate ? `<button type="button" class="secondary-button" data-charge-generate="${escapeHtml(shipment.id)}">${escapeHtml(t("charge.generate"))}</button>` : ""}
            ${canGenerate && charges.length ? `<button type="button" class="secondary-button" data-charge-assign="${escapeHtml(shipment.id)}">${escapeHtml(t("charge.assignment.open"))}</button>` : ""}
          </td>
        </tr>`;
    }).join("")
    : emptyRow(6, "prod.shipment.empty");
}

function initialLanguage() {
  const stored = localStorage.getItem("sctracker.language");
  if (SUPPORTED_LANGUAGES.includes(stored)) return stored;
  const browser = navigator.language.toLowerCase();
  if (browser.startsWith("am")) return "am";
  if (browser.startsWith("en")) return "en";
  return "de";
}

function loadPlotPanelPreferences() {
  try {
    const raw = localStorage.getItem("sctracker.plotPanels");
    if (!raw) return { ...DEFAULT_PLOT_PANEL_PREFERENCES };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return { ...DEFAULT_PLOT_PANEL_PREFERENCES };
    return {
      automatedEvidenceVisible: parsed.automatedEvidenceVisible !== false,
      polygonAuditVisible: parsed.polygonAuditVisible !== false,
      automatedEvidenceCollapsed: parsed.automatedEvidenceCollapsed === true,
      polygonAuditCollapsed: parsed.polygonAuditCollapsed === true,
    };
  } catch {
    return { ...DEFAULT_PLOT_PANEL_PREFERENCES };
  }
}

function savePlotPanelPreferences() {
  localStorage.setItem("sctracker.plotPanels", JSON.stringify(state.plotPanels));
}

function setPlotPanelPreference(key, value, { rerender = true } = {}) {
  if (!(key in DEFAULT_PLOT_PANEL_PREFERENCES)) return;
  state.plotPanels[key] = Boolean(value);
  savePlotPanelPreferences();
  if (rerender) renderPlots();
}

const t = (key, values) => {
  const text = translate(state.language, key);
  return values ? format(text, values) : text;
};
enhanceFrontpage(document, t);
const labelFor = (prefix, value) => {
  const key = `${prefix}.${value}`;
  const text = translate(state.language, key);
  return text === key ? String(value ?? "—") : text;
};
const formatDate = (iso) => (iso ? new Date(iso).toLocaleDateString(state.language) : "—");
const formatDateTime = (iso) => (iso
  ? new Date(iso).toLocaleString(state.language, { dateStyle: "medium", timeStyle: "short" })
  : "—");
const formatNumber = (value, digits = 3) =>
  Number(value ?? 0).toLocaleString(state.language, { maximumFractionDigits: digits });
const shortId = (id) => String(id ?? "").slice(0, 8);
const statusBadge = (status) =>
  `<span class="badge ${STATUS_TONE[status] ?? "neutral"}">${escapeHtml(labelFor("prod.status", status))}</span>`;
const DEFORESTATION_RISK_TONE = {
  high: "danger",
  medium: "warning",
  low: "success",
  unclassified_no_gps: "neutral",
  unavailable_no_evidence: "neutral",
};
const deforestationRiskLabel = (risk) => labelFor("prod.risk", risk ?? "unavailable_no_evidence");
const deforestationRiskExplanation = (plot) =>
  String(plot?.deforestationRiskReason || t("prod.risk.explainFallback"));
const deforestationRiskBadge = (plot) => {
  const risk = plot?.deforestationRisk ?? "unavailable_no_evidence";
  const tone = DEFORESTATION_RISK_TONE[risk] ?? "neutral";
  return `<button type="button" class="risk-badge ${tone}" data-plot-risk="${escapeHtml(plot.id)}"
    title="${escapeHtml(t("prod.risk.showExplain"))}" aria-label="${escapeHtml(t("prod.risk.showExplain"))}">
    ${escapeHtml(deforestationRiskLabel(risk))}</button>`;
};
const userRoles = () => state.user?.roles ?? [state.user?.role];
const canRead = (section) => Boolean(state.user?.permissions?.[section]?.read);
const canEdit = (section) => Boolean(state.user?.permissions?.[section]?.write);
const canWrite = (section = "plots") => canEdit(section) && userRoles().some((role) => WRITE_ROLES.includes(role));
const canDelete = () => canEdit("shipments") && userRoles().some((role) => ADMIN_ROLES.includes(role));
const normalizePartnerType = (value) => String(value ?? "").trim().toUpperCase();
const SHIPMENT_PARTNER_SELECTION_LIMIT = 10;
const partnerLabel = (type) => {
  const normalized = normalizePartnerType(type);
  if (normalized === "C") return "Kunde";
  if (normalized === "D") return "Lieferant";
  if (normalized === "P") return "Produzent";
  return "—";
};
const SHIPMENT_PARTNER_FIELD_DEFINITIONS = [
  { key: "name", labelKey: "prod.common.name", fallback: "Name", getValue: (partner) => partner.name },
  { key: "type", labelKey: "prod.common.type", fallback: "Type", getValue: (partner) => partnerLabel(partner.type) },
  { key: "region", labelKey: "prod.f.region", fallback: "Region", getValue: (partner) => partner.region },
  { key: "tradingName", labelKey: "prod.f.tradingName", fallback: "Trading name", getValue: (partner) => partner.tradingName },
  { key: "registrationNumber", labelKey: "prod.f.registrationNumber", fallback: "Registration number", getValue: (partner) => partner.registrationNumber },
  { key: "taxId", labelKey: "prod.f.taxId", fallback: "Tax ID", getValue: (partner) => partner.taxId },
  { key: "countryCode", labelKey: "prod.shipment.originCountry", fallback: "Country", getValue: (partner) => partner.countryCode },
  { key: "streetAddress", labelKey: "prod.f.address", fallback: "Address", getValue: (partner) => partner.streetAddress },
  { key: "city", labelKey: "prod.shipment.destination", fallback: "City", getValue: (partner) => partner.city },
  { key: "postalCode", labelKey: "prod.partner.postalCode", fallback: "Postal code", getValue: (partner) => partner.postalCode },
  { key: "contactName", labelKey: "prod.f.contactName", fallback: "Contact person", getValue: (partner) => partner.contactName },
  { key: "contactEmail", labelKey: "prod.f.email", fallback: "Email", getValue: (partner) => partner.contactEmail },
  { key: "contactPhone", labelKey: "prod.f.phone", fallback: "Phone", getValue: (partner) => partner.contactPhone },
  { key: "website", labelKey: "prod.f.website", fallback: "Website", getValue: (partner) => partner.website },
];
const SHIPMENT_PARTNER_DEFAULT_FIELDS = ["name", "type", "region", "contactName", "contactPhone", "contactEmail"];
const shipmentPartnerSelectorState = {
  partners: [],
  selectedIds: new Set(),
  visibleFieldKeys: new Set(SHIPMENT_PARTNER_DEFAULT_FIELDS),
  query: "",
};
const shipmentPartnerProfileStorageKey = () => {
  const orgId = state.organizationId || state.organization?.id || "org";
  const userId = state.user?.id || state.user?.email || "user";
  return `tracehub.shipment.partnerFields.${orgId}.${userId}`;
};
const loadShipmentPartnerFieldProfile = () => {
  try {
    const raw = localStorage.getItem(shipmentPartnerProfileStorageKey());
    if (!raw) return new Set(SHIPMENT_PARTNER_DEFAULT_FIELDS);
    const values = JSON.parse(raw);
    if (!Array.isArray(values)) return new Set(SHIPMENT_PARTNER_DEFAULT_FIELDS);
    const allowed = new Set(SHIPMENT_PARTNER_FIELD_DEFINITIONS.map((entry) => entry.key));
    const picked = values.filter((value) => allowed.has(value));
    return new Set(picked.length ? picked : SHIPMENT_PARTNER_DEFAULT_FIELDS);
  } catch {
    return new Set(SHIPMENT_PARTNER_DEFAULT_FIELDS);
  }
};
const saveShipmentPartnerFieldProfile = () => {
  const orderedKeys = SHIPMENT_PARTNER_FIELD_DEFINITIONS
    .map((entry) => entry.key)
    .filter((key) => shipmentPartnerSelectorState.visibleFieldKeys.has(key));
  localStorage.setItem(shipmentPartnerProfileStorageKey(), JSON.stringify(orderedKeys));
};
const shipmentPartnerFieldLabel = (definition) => {
  if (!definition.labelKey) return definition.fallback;
  const text = t(definition.labelKey);
  return text === definition.labelKey ? definition.fallback : text;
};
const shipmentPartnerFieldValue = (definition, partner) => {
  const raw = definition.getValue(partner);
  return raw == null || raw === "" ? "—" : String(raw);
};
const shipmentPartnerSearchText = (partner) => SHIPMENT_PARTNER_FIELD_DEFINITIONS
  .map((definition) => shipmentPartnerFieldValue(definition, partner))
  .join(" ")
  .toLowerCase();
const partnerLevelText = (partner) => `${partner.position} von ${partner.total}`;
const productName = (product) => {
  const names = product?.name ?? {};
  return names[state.language] || names.de || names.en || Object.values(names)[0] || "—";
};

/* ---------- session ---------- */

const accessToken = () => sessionStorage.getItem("accessToken");

function saveSession(payload) {
  if (!isValidDeviceSession(payload?.session)) {
    throw new ApiError(t("prod.session.reauthenticate"), 401, "SESSION_REQUIRED");
  }
  sessionStorage.setItem("accessToken", payload.accessToken);
  sessionStorage.setItem("refreshToken", payload.refreshToken);
  sessionStorage.setItem("deviceSession", JSON.stringify(payload.session));
  if (!sessionStorage.getItem("deviceSessionLastActivityAt")) {
    sessionStorage.setItem("deviceSessionLastActivityAt", String(Date.now()));
  }
  if (payload.selectedOrganizationId) {
    sessionStorage.setItem("selectedOrganizationId", payload.selectedOrganizationId);
  }
  if (payload.user) sessionStorage.setItem("user", JSON.stringify(payload.user));
  scheduleSessionExpiry();
}

function storedUser() {
  try {
    return JSON.parse(sessionStorage.getItem("user") ?? "null");
  } catch {
    return null;
  }
}

let refreshing = null;
function refreshSession() {
  refreshing ??= (async () => {
    const refreshToken = sessionStorage.getItem("refreshToken");
    if (!refreshToken) return false;
    try {
      const response = await fetch(buildApiUrl("/api/v1/auth/refresh"), {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          ...deviceHeaders(),
        },
        body: JSON.stringify({ refreshToken }),
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => null);
        if (payload?.error?.code === "SESSION_EXPIRED") expireDeviceSession();
        return false;
      }
      const payload = await response.json();
      if (!isValidDeviceSession(payload?.data?.session)) {
        expireDeviceSession();
        return false;
      }
      saveSession(payload.data);
      return true;
    } catch {
      return false;
    }
  })().finally(() => { refreshing = null; });
  return refreshing;
}

function storedDeviceSession() {
  try {
    return JSON.parse(sessionStorage.getItem("deviceSession") ?? "null");
  } catch {
    return null;
  }
}

function sessionLastActivityAt() {
  const parsed = Number(sessionStorage.getItem("deviceSessionLastActivityAt"));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : Date.now();
}

function sessionDeadline() {
  const session = storedDeviceSession();
  if (!isValidDeviceSession(session)) return 0;
  return Math.min(
    Date.parse(session.expiresAt),
    Date.parse(session.createdAt) + DEVICE_SESSION_ABSOLUTE_MS,
    Date.parse(session.idleExpiresAt),
    sessionLastActivityAt() + DEVICE_SESSION_IDLE_MS,
  );
}

let sessionExpiryTimer = null;
let lastActivityRequestAt = 0;
let lastProactiveRefreshAt = 0;
let activitySync = null;

function scheduleSessionExpiry() {
  clearTimeout(sessionExpiryTimer);
  if (!accessToken()) return;
  const deadline = sessionDeadline();
  if (!deadline) {
    expireDeviceSession();
    return;
  }
  sessionExpiryTimer = setTimeout(() => {
    if (deviceSessionExpired(storedDeviceSession(), sessionLastActivityAt())) {
      expireDeviceSession();
    } else {
      scheduleSessionExpiry();
    }
  }, Math.max(0, deadline - Date.now()));
}

function expireDeviceSession() {
  clearTimeout(sessionExpiryTimer);
  if (!accessToken()) return;
  registrationManagement.invalidate();
  clearDeviceAuth(sessionStorage);
  showLogin();
  setAuthMessage(t("prod.session.expired"));
}

function tokenExpiresSoon() {
  try {
    const token = accessToken()?.split(".")[1];
    if (!token) return false;
    const claims = JSON.parse(atob(token.replace(/-/g, "+").replace(/_/g, "/")));
    return Number(claims.exp) * 1000 <= Date.now() + 5 * 60 * 1000;
  } catch {
    return false;
  }
}

async function syncDeviceActivity() {
  if (activitySync) return activitySync;
  activitySync = (async () => {
    const now = Date.now();
    if (deviceSessionExpired(storedDeviceSession(), sessionLastActivityAt(), now)) {
      expireDeviceSession();
      return;
    }
    if (tokenExpiresSoon() && now - lastProactiveRefreshAt >= DEVICE_ACTIVITY_THROTTLE_MS) {
      lastProactiveRefreshAt = now;
      if (!await refreshSession()) return;
    }
    if (now - lastActivityRequestAt < DEVICE_ACTIVITY_THROTTLE_MS) return;
    lastActivityRequestAt = now;
    try {
      const response = await fetch(buildApiUrl("/api/v1/auth/activity"), {
        method: "POST",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${accessToken()}`,
          ...deviceHeaders(),
          ...(state.organizationId ? { "X-Organization-Id": state.organizationId } : {}),
        },
      });
      const payload = await response.json().catch(() => null);
      if (response.status === 401) {
        if (payload?.error?.code === "SESSION_EXPIRED" || !await refreshSession()) {
          expireDeviceSession();
        }
        return;
      }
      if (!response.ok || !isValidDeviceSession(payload?.data?.session)) return;
      sessionStorage.setItem("deviceSession", JSON.stringify(payload.data.session));
      scheduleSessionExpiry();
    } catch {
      // Local idle and absolute deadlines remain authoritative while offline.
    }
  })().finally(() => { activitySync = null; });
  return activitySync;
}

function recordDeviceActivity() {
  if (!accessToken() || document.visibilityState !== "visible") return;
  const now = Date.now();
  if (deviceSessionExpired(storedDeviceSession(), sessionLastActivityAt(), now)) {
    expireDeviceSession();
    return;
  }
  sessionStorage.setItem("deviceSessionLastActivityAt", String(now));
  scheduleSessionExpiry();
  void syncDeviceActivity();
}

function checkDeviceSession() {
  if (accessToken() && deviceSessionExpired(storedDeviceSession(), sessionLastActivityAt())) {
    expireDeviceSession();
  }
}

async function api(path, {
  method = "GET", body, headers = {}, responseType = "json", organizationScoped = true,
} = {}) {
  const url = new URL(path, apiBaseUrl);
  // Most system-admin requests are organization-scoped; global admin views opt out.
  if (organizationScoped && state.organizationId && state.user?.role === "system_admin") {
    url.searchParams.set("organizationId", state.organizationId);
  }
  const send = () => fetch(buildApiUrl(url.pathname + url.search), {
    method,
    headers: {
      Accept: "application/json",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...headers,
      ...deviceHeaders(),
      Authorization: `Bearer ${accessToken()}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let response = await send();
  if (response.status === 401) {
    const errorPayload = await response.clone().json().catch(() => null);
    if (errorPayload?.error?.code === "SESSION_EXPIRED") {
      expireDeviceSession();
    } else if (await refreshSession()) {
      response = await send();
    }
  }
  if (response.ok && responseType === "blob") return response.blob();
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    throw new ApiError(
      payload?.error?.message ?? `Request failed (${response.status}).`,
      response.status, payload?.error?.code, payload?.error?.details,
    );
  }
  return payload?.data;
}

function describeError(error, fallbackKey) {
  const fields = error?.details?.fieldErrors;
  if (fields && Object.keys(fields).length) {
    return Object.entries(fields).map(([field, messages]) => `${field}: ${messages.join(", ")}`).join(" · ");
  }
  return error?.message || t(fallbackKey);
}

/* ---------- elements ---------- */

const authGate = $("#auth-gate");
const appShell = $("#app-shell");
const authStatus = $("#auth-status");
const toast = $("#toast");
const pageTitle = $("#page-title");
const layoutToggle = $("#layout-toggle");
const layoutLabel = $("#layout-label");
const accountToggle = $("#account-toggle");
const accountDropdown = $("#account-dropdown");
const orgName = $("#org-name");
let toastTimer;
const accessManagement = initAccessManagement({
  api, t, labelFor, escapeHtml, canRead, canEdit, currentUser: () => state.user, refresh: refreshWorkspace,
  reauthenticate: () => {
    clearDeviceAuth(sessionStorage);
    showLogin();
    setAuthMessage(t("prod.access.signInAgain"));
  },
});
const registrationManagement = initRegistrationManagement({
  api, t, labelFor, escapeHtml, formatDateTime, currentUser: () => state.user,
  refresh: refreshWorkspace,
});
const farmerManagement = initFarmerManagement({
  api,
  t,
  escapeHtml,
  canRead,
  canWrite: () => canWrite("farmers"),
  canDelete: () => canEdit("farmers") && userRoles().some((role) => ADMIN_ROLES.includes(role)),
  showToast,
  describeError,
  onUnauthorized: () => {
    clearDeviceAuth(sessionStorage);
    showLogin();
    setAuthMessage(t("prod.access.signInAgain"));
  },
});
const passwordRecovery = initPasswordRecovery({ t, onReset: showLogin });
const googlePlotMap = initGooglePlotMap({ api, t, onSelect: selectPlotTab });

function showToast(text, duration = 3200) {
  toast.textContent = text;
  toast.classList.add("visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("visible"), duration);
}

const setAuthMessage = (text = "") => { authStatus.textContent = text; };

function showApp() {
  authGate.classList.add("production-hidden");
  appShell.classList.remove("production-hidden");
}

function showLogin() {
  googlePlotMap.clear();
  registrationManagement.invalidate();
  accessManagement.clear();
  farmerManagement.clear();
  state.dashboard = null;
  state.organization = null;
  state.shipments = [];
  state.charges = [];
  state.plots = [];
  state.plotsFailed = false;
  state.corrections = [];
  state.plotTab = "all";
  state.mapProvider = "copernicus";
  state.mapSatellite = true;
  state.mapComparison = "off";
  state.comparisonConfig = null;
  state.selectedPlotIds.clear();
  state.backgrounds.clear();
  state.plotBboxes.clear();
  state.plotVersions.clear();
  state.edit = null;
  state.dragging = false;
  state.satelliteBusy = false;
  state.satelliteLoading.clear();
  state.satelliteStatusLoaded.clear();
  state.satelliteOperations.clear();
  state.satelliteKeys.clear();
  state.satelliteErrors.clear();
  for (const url of state.satelliteImages.values()) URL.revokeObjectURL(url);
  state.satelliteImages.clear();
  state.plotAudit.running = false;
  state.plotAudit.statusKey = "prod.audit.idle";
  state.plotAudit.statusMessage = "";
  state.plotAudit.results.clear();
  state.polygonAudit.running = false;
  state.polygonAudit.statusKey = "prod.polygonAudit.idle";
  state.polygonAudit.statusMessage = "";
  state.polygonAudit.items.clear();
  state.polygonAudit.selectedId = null;
  state.polygonAudit.editing = null;
  state.user = null;
  state.organizationId = null;
  state.chargeGeneration = null;
  state.chargeGroups = null;
  $$("dialog[open]").forEach((dialog) => dialog.close());
  orgName.dataset.i18n = "prod.org.loading";
  orgName.textContent = t("prod.org.loading");
  authGate.classList.remove("production-hidden");
  appShell.classList.add("production-hidden");
}

/* ---------- data loading ---------- */

async function resolveOrganization() {
  if (state.user.role !== "system_admin") {
    state.organizationId = state.user.organizationId;
    return;
  }
  state.organizations = await api("/api/v1/admin/organizations");
  const stored = sessionStorage.getItem("selectedOrganizationId");
  const selected = state.organizations.find((item) => item.id === stored) ?? state.organizations[0];
  if (!selected) throw new Error(t("prod.login.noOrganization"));
  state.organizationId = selected.id;
  sessionStorage.setItem("selectedOrganizationId", selected.id);
}

async function reloadData() {
  // Geometries and corrections are optional: the rest of the workspace stays usable if they fail to load.
  const optional = (path) => api(path).catch((error) => {
    if (error.status === 401) throw error;
    return null;
  });
  const optionalIfMissing = (path) => api(path).catch((error) => {
    if (error.status === 401) throw error;
    if (error.status === 404) return null;
    throw error;
  });
  let plots;
  let corrections;
  let products;
  [state.dashboard, state.shipments, state.charges, state.organization, products, plots, corrections] = await Promise.all([
    api("/api/v1/dashboard"),
    canRead("shipments") ? api("/api/v1/shipments") : [],
    canRead("charges") ? optional("/api/v1/charges") : [],
    api("/api/v1/organization"),
    canRead("shipments") ? optionalIfMissing("/api/v1/products") : [],
    canRead("plots") ? optional("/api/v1/plots") : [],
    canRead("plots") ? optional("/api/v1/plot-corrections") : [],
  ]);
  state.charges = state.charges ?? [];
  state.products = products ?? [];
  state.plotsFailed = plots === null || corrections === null;
  state.plots = plots ?? [];
  state.corrections = corrections ?? [];
  state.plotAudit.running = false;
  state.plotAudit.statusMessage = "";
  state.plotAudit.statusKey = state.plots.length ? "prod.audit.idle" : "prod.audit.noPlots";
  state.plotAudit.results.clear();
  await Promise.all([
    accessManagement.load(),
    canRead("farmers") ? farmerManagement.load() : Promise.resolve(farmerManagement.clear()),
  ]);
}

async function loadWorkspace() {
  setAuthMessage(t("prod.login.loading"));
  try {
    if (!accessToken() || !isValidDeviceSession(storedDeviceSession())) {
      clearDeviceAuth(sessionStorage);
      throw new ApiError("", 401);
    }
    if (deviceSessionExpired(storedDeviceSession(), sessionLastActivityAt())) {
      expireDeviceSession();
      return;
    }
    scheduleSessionExpiry();
    state.user = await api("/api/v1/auth/me");
    sessionStorage.setItem("user", JSON.stringify(state.user));
    await resolveOrganization();
    await reloadData();
    await registrationManagement.load();
    showApp();
    setAuthMessage("");
    renderAll();
    showView(location.hash.slice(1) || "overview");
    await checkChargeNotifications();
  } catch (error) {
    if (error.status === 401) clearDeviceAuth(sessionStorage);
    showLogin();
    setAuthMessage(error.status === 401 && !error.message ? "" : describeError(error, "prod.common.loadFailed"));
  }
}

async function refreshWorkspace() {
  try {
    state.user = await api("/api/v1/auth/me");
    sessionStorage.setItem("user", JSON.stringify(state.user));
    await reloadData();
    const [registrationsRefreshed] = await Promise.all([
      registrationManagement.load(),
      canRead("farmers") ? farmerManagement.load() : Promise.resolve(farmerManagement.clear()),
    ]);
    if (!canRead("plots")) {
      state.selectedPlotIds.clear();
      state.satelliteOperations.clear();
      state.satelliteErrors.clear();
      for (const url of state.satelliteImages.values()) URL.revokeObjectURL(url);
      state.satelliteImages.clear();
      state.plotAudit.running = false;
      state.plotAudit.statusKey = "prod.audit.noAccess";
      state.plotAudit.statusMessage = "";
      state.plotAudit.results.clear();
      state.polygonAudit.running = false;
      state.polygonAudit.statusKey = "prod.audit.noAccess";
      state.polygonAudit.statusMessage = "";
      state.polygonAudit.items.clear();
      state.polygonAudit.selectedId = null;
      state.polygonAudit.editing = null;
    }
    $$("dialog[open]").forEach((dialog) => dialog.close());
    renderAll();
    showView(location.hash.slice(1) || "overview");
    await checkChargeNotifications();
    return registrationsRefreshed;
  } catch (error) {
    if (error.status !== 401) throw error;
    clearDeviceAuth(sessionStorage);
    showLogin();
    setAuthMessage(t("prod.access.signInAgain"));
  }
}

/* ---------- rendering ---------- */

function emptyRow(columns, key) {
  return `<tr><td colspan="${columns}"><div class="live-empty">${escapeHtml(t(key))}</div></td></tr>`;
}

function renderHeader() {
  const name = state.organization?.name ?? "—";
  delete orgName.dataset.i18n;
  orgName.textContent = name;
  const user = state.user;
  $("#account-name").textContent = user?.displayName ?? "—";
  $("#account-role").textContent = labelFor("prod.role", user?.role);
  accountToggle.textContent = (user?.displayName ?? "?").trim().slice(0, 2).toUpperCase();
  $("#new-shipment-button").hidden = !canWrite("shipments");
  $("#invite-supplier-button").hidden = !canEdit("suppliers") || !userRoles().some((role) => ADMIN_ROLES.includes(role));
}

function renderOverview() {
  const { dashboard, organization, shipments } = state;
  $("#overview-title").textContent = organization?.name ?? "—";
  $("#overview-route").textContent =
    `${organization?.slug ?? ""} · ${t("prod.overview.updated")} ${formatDateTime(dashboard.generatedAt)}`;
  const totalKg = shipments.filter((item) => item.status !== "cancelled")
    .reduce((sum, item) => sum + item.quantityKg, 0);
  $("#hero-meta").innerHTML = [
    t("prod.overview.shipmentCount", { n: dashboard.shipmentCount }),
    `${formatNumber(totalKg, 0)} kg`,
    t("prod.overview.supplierCount", { n: dashboard.supplierCount }),
    t("prod.overview.plotCount", { n: dashboard.plotCount }),
  ].map((text) => `<span>${escapeHtml(text)}</span>`).join("");

  const completion = calculateCompletion({
    supplier: dashboard.supplierCount > 0,
    plots: dashboard.plotCount > 0,
    shipments: dashboard.shipmentCount > 0,
    evidence: dashboard.documentCount > 0,
    reviews: dashboard.openReviewCount === 0,
    dds: dashboard.operations.some((item) => item.kind === "dds" && item.status === "completed"),
  });
  $("#completion-score").textContent = `${completion}%`;
  $(".score-ring").setAttribute("aria-label", `${completion}% ${t("overview.complete")}`);

  $("#metric-suppliers").textContent = formatNumber(dashboard.supplierCount, 0);
  $("#metric-plots").textContent = formatNumber(dashboard.plotCount, 0);
  $("#metric-shipments").textContent = formatNumber(dashboard.shipmentCount, 0);
  $("#metric-reviews").textContent = formatNumber(dashboard.openReviewCount, 0);
  $("#metric-documents").textContent = formatNumber(dashboard.documentCount, 0);

  $("#lineage").innerHTML = shipments.length
    ? shipments.slice(0, 4).map((shipment) => `
        <button type="button" class="lineage-node" data-detail="shipment" data-id="${escapeHtml(shipment.id)}">
          <small>${escapeHtml(labelFor("prod.status", shipment.status))}</small>
          <strong>${escapeHtml(shipment.reference)}</strong>
          <em>${escapeHtml([shipment.product, `${formatNumber(shipment.quantityKg)} kg`].filter(Boolean).join(" · "))}</em>
        </button>`).join("")
    : `<div class="live-empty">${escapeHtml(t("prod.shipment.empty"))}</div>`;

  const tasks = [
    ...dashboard.reviews.filter((review) => review.status === "pending").map((review) => ({
      detail: "review", id: review.id, high: false,
      title: t("prod.task.review"),
      text: `${labelFor("prod.review", review.type)} · ${review.reason}`,
    })),
    ...dashboard.operations.filter((operation) => operation.status === "failed").map((operation) => ({
      detail: "operation", id: operation.id, high: true,
      title: t("prod.task.failedOperation"),
      text: `${labelFor("prod.kind", operation.kind)} · ${shortId(operation.subjectId)}`,
    })),
  ];
  $("#worklist-count").textContent = String(tasks.length);
  $("#worklist").innerHTML = tasks.length
    ? tasks.slice(0, 6).map((task) => `
        <li data-detail="${task.detail}" data-id="${escapeHtml(task.id)}" tabindex="0" role="button">
          <span class="task-priority ${task.high ? "high" : "low"}"></span>
          <div><strong>${escapeHtml(task.title)}</strong><small>${escapeHtml(task.text)}</small></div>
        </li>`).join("")
    : `<li><div><strong>${escapeHtml(t("prod.overview.noTasks"))}</strong></div></li>`;
}

function renderSuppliers() {
  const { suppliers } = state.dashboard;
  $("#suppliers-body").innerHTML = suppliers.length
    ? suppliers.map((supplier) => `
        <tr data-detail="supplier" data-id="${escapeHtml(supplier.id)}" tabindex="0">
          <td><strong>${escapeHtml(supplier.name)}</strong><small>${escapeHtml(supplier.registrationNumber || shortId(supplier.id))}</small></td>
          <td>${escapeHtml(supplier.type || "—")}</td>
          <td>${escapeHtml(supplier.countryCode || supplier.region || "—")}</td>
          <td>${formatNumber(supplier.producerCount, 0)}</td>
          <td>${formatNumber(supplier.plotCount, 0)}</td>
          <td><strong>${escapeHtml(supplier.contactName || "—")}</strong><small>${escapeHtml(supplier.contactEmail ?? "")}</small></td>
          <td>${escapeHtml(formatDateTime(supplier.updatedAt))}</td>
        </tr>`).join("")
    : emptyRow(7, "prod.supplier.empty");
}

const scopeText = (correction) => {
  if (correction.scope === "group") {
    return `${labelFor("prod.corr.group", correction.groupType)}: ${correction.groupLabel}`;
  }
  if (correction.scope === "plot") {
    const plot = state.plots.find((item) => item.id === correction.plots[0]?.plotId);
    return `${t("prod.corr.scope.plot")}${plot ? `: ${plot.farmName}` : ""}`;
  }
  return t("prod.corr.scope.all");
};

/* ---------- satellite background ---------- */

const backgroundQueue = [];
let activeBackgroundLoads = 0;
let backgroundResizeTimer;
window.addEventListener("resize", () => {
  clearTimeout(backgroundResizeTimer);
  if (state.plotTab === "all") return;
  backgroundResizeTimer = setTimeout(redrawPlots, 200);
});

function pumpBackgroundQueue() {
  while (activeBackgroundLoads < 3 && backgroundQueue.length) {
    const job = backgroundQueue.shift();
    if (state.user !== job.user || state.organizationId !== job.organizationId) continue;
    const needed = job.comparison
      ? state.mapComparison !== "off" && (job.comparison === "baseline" || state.mapComparison === "current")
      : state.mapComparison === "off" && state.mapProvider === "copernicus" && state.mapSatellite;
    if (!needed || state.plotTab === "all") {
      state.backgrounds.delete(job.key);
      continue;
    }
    activeBackgroundLoads += 1;
    void loadBackground(job).finally(() => {
      activeBackgroundLoads -= 1;
      pumpBackgroundQueue();
    });
  }
}

function mapResolution(bbox, viewBbox, selector) {
  const element = $(selector);
  return backgroundResolution(bbox, viewBbox,
    element?.clientWidth || Math.min(window.innerWidth, 1000),
    element?.clientHeight || 700, window.devicePixelRatio || 1);
}

// The map area of a plot stays fixed once chosen, so the image does not jump while its points are moved.
function plotBbox(plot) {
  const stored = state.plotBboxes.get(plot.id);
  if (stored && bboxContains(stored, [plot])) return stored;
  const bbox = backgroundBbox([plot]);
  if (bbox) state.plotBboxes.set(plot.id, bbox);
  return bbox;
}

function backgroundEntry(bbox, size, comparison) {
  if (!bbox) return null;
  if (bboxTooLarge(bbox)) return { status: "tooLarge" };
  const key = `${state.organizationId}:${comparison ?? "standard"}:${bboxKey(bbox)}:${size}`;
  const entry = state.backgrounds.get(key);
  if (entry?.status === "loading" && entry.user !== state.user) state.backgrounds.delete(key);
  if (!state.backgrounds.has(key)) {
    state.backgrounds.set(key, { status: "loading", key, user: state.user });
    backgroundQueue.push({ bbox, size, comparison, key, user: state.user, organizationId: state.organizationId });
    pumpBackgroundQueue();
  }
  return state.backgrounds.get(key);
}

async function loadBackground({ bbox, size, comparison, key, user, organizationId }) {
  try {
    const data = await api(`/api/v1/plots/satellite-background?bbox=${bbox.join(",")}&size=${size}${comparison ? `&comparison=${comparison}` : ""}`);
    if (state.user !== user || state.organizationId !== organizationId) return;
    if (!/^image\/(jpeg|png)$/.test(data?.contentType ?? "")) throw new Error("Unexpected image type.");
    if (comparison && data.projection !== "EPSG:3857") throw new Error("Unexpected comparison projection.");
    state.backgrounds.set(key, {
      status: "ready", key, bbox, comparison, href: `data:${data.contentType};base64,${data.image}`, from: data.from, to: data.to,
    });
  } catch (error) {
    if (state.user !== user || state.organizationId !== organizationId) return;
    if (error.status === 401) { showLogin(); return; }
    state.backgrounds.set(key, {
      status: error.code === "SATELLITE_NOT_CONFIGURED" ? "unconfigured"
        : error.code === "SATELLITE_NO_IMAGERY" ? "noImagery" : "failed",
      message: error.message, key, comparison,
    });
  }
  redrawPlots();
}

// A late answer must not rebuild the map while a point is being dragged.
function redrawPlots() {
  if (state.dragging) { state.redrawAfterDrag = true; return; }
  if (state.dashboard) renderPlots();
}

function backgroundChip(entry) {
  if (!entry) return "";
  const text = {
    loading: t("prod.bg.loading"),
    ready: t("prod.bg.credit", { from: formatDate(entry.from), to: formatDate(entry.to) }),
    unconfigured: t("prod.bg.unconfigured"),
    tooLarge: t("prod.bg.tooLarge"),
    failed: t("prod.bg.failed"),
    noImagery: t(entry.comparison === "baseline" ? "prod.compare.noBaseline" : "prod.compare.noCurrent"),
  }[entry.status];
  const retry = entry.status === "failed"
    ? ` <button type="button" class="link-button" data-bg-retry="${escapeHtml(entry.key)}">${escapeHtml(t("prod.bg.retry"))}</button>`
    : "";
  return `<div class="map-attribution ${entry.status}" role="status" title="${escapeHtml(entry.message ?? "")}">${escapeHtml(text)}${retry}</div>`;
}

function renderGoogleMap(container, plots, options = {}) {
  void googlePlotMap.render(container, plots, {
    organizationId: state.organizationId, satellite: state.mapSatellite, ...options,
  }).catch((error) => {
    if (error.status === 401) showLogin();
    else showToast(t("prod.map.failed"));
  });
}

async function loadComparisonConfig() {
  const organizationId = state.organizationId;
  const user = state.user;
  const entry = { organizationId, status: "loading", enabled: false };
  state.comparisonConfig = entry;
  try {
    const config = await api("/api/v1/plots/map-comparison-config");
    if (state.organizationId !== organizationId || state.user !== user) return;
    Object.assign(entry, { status: "ready", enabled: config.enabled });
  } catch (error) {
    if (state.organizationId !== organizationId || state.user !== user) return;
    if (error.status === 401) { showLogin(); return; }
    Object.assign(entry, { status: "failed", message: error.message });
  }
  redrawPlots();
}

function renderComparison(container, plots, bbox) {
  const areas = backgroundAreas(plots);
  const entries = areas.map((area) => {
    const size = mapResolution(area, bbox, `#${container.id}`);
    return {
      baseline: backgroundEntry(area, size, "baseline"),
      current: state.mapComparison === "current" ? backgroundEntry(area, size, "current") : null,
    };
  });
  const all = entries.flatMap(({ baseline, current }) => [baseline, ...(current ? [current] : [])]);
  const missing = all.find((entry) => ["noImagery", "failed", "unconfigured", "tooLarge"].includes(entry.status))
    ?? all.find((entry) => entry.status !== "ready");
  if (missing) {
    container.innerHTML = buildMapSvg(plots, { bbox, interactive: true }, escapeHtml) + backgroundChip(missing);
    googlePlotMap.hide();
    return;
  }
  const baseline = entries.map((entry) => entry.baseline);
  const left = t("prod.compare.baseline");
  const right = t(state.mapComparison === "google" ? "prod.compare.google" : "prod.compare.current");
  container.style.setProperty("--comparison-position", `${state.comparisonPosition}%`);
  const svg = (backgrounds) => buildMapSvg(plots, { bbox, mercator: true, interactive: true, backgrounds }, escapeHtml);
  const current = entries.map((entry) => entry.current);
  container.innerHTML = (state.mapComparison === "google"
    ? '<div class="comparison-google-host"></div>'
    : `<div class="comparison-layer">${svg(current)}</div><div class="comparison-layer comparison-top">${svg(baseline)}</div>`)
    + '<div class="comparison-divider" aria-hidden="true"></div>'
    + `<div class="comparison-labels"><span>${escapeHtml(left)}</span><span>${escapeHtml(right)}</span></div>`
    + `<div class="map-attribution" role="status">${escapeHtml(t("prod.compare.credit"))}`
    + (state.mapComparison === "current"
      ? `<br>${escapeHtml(t("prod.compare.range", { from: formatDate(current[0].from), to: formatDate(current[0].to) }))}` : "")
    + "</div>";
  if (state.mapComparison === "google") {
    renderGoogleMap($(".comparison-google-host", container), plots, {
      comparisonImages: baseline, swipe: state.comparisonPosition,
    });
  }
}

/* ---------- plot audit ---------- */

function toFiniteNumber(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function ringToPolygon(ring) {
  return {
    type: "Polygon",
    coordinates: [closeRing(ring)],
  };
}

function createPlotAuditPayloadFromPlot(plot) {
  const ring = outerRing(plot);
  if (!ring || !ring.length) return null;
  return {
    id: plot.id,
    polygon: ringToPolygon(ring),
    gpsPoints: plot.trackPoints?.length ?? ring.length ?? 0,
    areaHa: toFiniteNumber(plot.areaHa),
    geofenceOk: plot.validation?.geofence?.state === "ok",
  };
}

function createPlotAuditPayloadFromPolygonItem(item) {
  if (!item.ring?.length) return null;
  return {
    id: item.id,
    polygon: ringToPolygon(item.ring),
    gpsPoints: item.ring.length,
    areaHa: null,
    geofenceOk: false,
  };
}

async function runPlotAuditOnServer(items, user, organizationId) {
  try {
    const response = await api("/api/v1/plots/polygon-audit/run", {
      method: "POST",
      body: { items },
    });
    if (state.user !== user || state.organizationId !== organizationId) return null;
    return new Map((response?.results ?? []).map((entry) => [entry.id, entry]));
  } catch (error) {
    if (state.user !== user || state.organizationId !== organizationId) return null;
    if (error.status === 401) {
      showLogin();
      return null;
    }
    throw error;
  }
}

function renderPlotAuditPanel() {
  const panel = $("#plot-audit-panel");
  if (!panel) return;
  const visible = state.plotTab === "all" && canRead("plots") && state.plotPanels.automatedEvidenceVisible;
  panel.hidden = !visible;
  if (!visible) return;

  const runButton = $("[data-plot-audit-run]", panel);
  if (runButton) runButton.disabled = state.plotAudit.running || !state.plots.length;

  const collapsed = state.plotPanels.automatedEvidenceCollapsed;
  const toggleButton = $("[data-panel-toggle='plot-audit']", panel);
  const content = $("[data-panel-content]", panel);
  if (toggleButton) {
    toggleButton.setAttribute("aria-expanded", String(!collapsed));
    const text = $("span", toggleButton);
    if (text) text.textContent = t(collapsed ? "prod.panel.expand" : "prod.panel.collapse");
  }
  if (content) content.hidden = collapsed;

  const entries = state.plots
    .map((plot) => ({ plot, result: state.plotAudit.results.get(plot.id) ?? null }))
    .filter((entry) => entry.result);
  const flagged = entries.filter((entry) => ["high", "medium"].includes(entry.result.level)).length;
  const high = entries.filter((entry) => entry.result.level === "high").length;

  $("#plot-audit-scanned").textContent = formatNumber(entries.length, 0);
  $("#plot-audit-flagged").textContent = formatNumber(flagged, 0);
  $("#plot-audit-high").textContent = formatNumber(high, 0);

  const status = $("#plot-audit-status");
  status.hidden = !(state.plotAudit.statusMessage || state.plotAudit.statusKey);
  status.textContent = state.plotAudit.statusMessage || t(state.plotAudit.statusKey);

  $("#plot-audit-body").innerHTML = entries.length
    ? entries.map(({ plot, result }) => `
        <tr>
          <td><strong>${escapeHtml(plot.farmName)}</strong><small>${escapeHtml(shortId(plot.id))}</small></td>
          <td>${escapeHtml(t("prod.audit.points", { n: formatNumber(result.gpsPoints ?? 0, 0) }))}</td>
          <td>${escapeHtml(result.baselineFrom ? formatDate(result.baselineFrom) : "—")}
            ${result.baselineTo ? `– ${escapeHtml(formatDate(result.baselineTo))}` : ""}</td>
          <td>${escapeHtml(result.currentFrom ? formatDate(result.currentFrom) : "—")}
            ${result.currentTo ? `– ${escapeHtml(formatDate(result.currentTo))}` : ""}</td>
          <td>${result.change === undefined ? "—" : `${formatNumber(result.change, 1)}%`}</td>
          <td>${result.confidence === undefined ? "—" : `${formatNumber(result.confidence, 0)}%`}</td>
          <td><span class="audit-badge ${escapeHtml(result.level)}">${escapeHtml(t(result.reason ?? `prod.audit.level.${result.level}`))}</span></td>
        </tr>`).join("")
    : emptyRow(7, "prod.audit.empty");
}

async function runPlotAudit() {
  if (state.plotAudit.running || !canRead("plots")) return;
  if (!state.organization?.config?.satelliteEnabled) {
    state.plotAudit.statusKey = "prod.audit.notConfigured";
    state.plotAudit.statusMessage = "";
    renderPlotAuditPanel();
    return;
  }
  const items = state.plots
    .map((plot) => createPlotAuditPayloadFromPlot(plot))
    .filter(Boolean);
  if (!items.length) {
    state.plotAudit.statusKey = "prod.audit.noPlots";
    state.plotAudit.statusMessage = "";
    state.plotAudit.results.clear();
    renderPlotAuditPanel();
    return;
  }

  const user = state.user;
  const organizationId = state.organizationId;
  state.plotAudit.running = true;
  state.plotAudit.statusKey = "prod.audit.running";
  state.plotAudit.statusMessage = "";
  state.plotAudit.results.clear();
  renderPlotAuditPanel();

  try {
    const resultMap = await runPlotAuditOnServer(items, user, organizationId);
    if (!resultMap || state.user !== user || state.organizationId !== organizationId) return;
    for (const item of items) {
      const result = resultMap.get(item.id) ?? {
        level: "unavailable",
        reason: "prod.audit.unavailable",
        gpsPoints: item.gpsPoints,
      };
      state.plotAudit.results.set(item.id, result);
    }
    const flagged = [...state.plotAudit.results.values()]
      .filter((result) => ["high", "medium"].includes(result.level)).length;
    state.plotAudit.statusKey = "prod.audit.completed";
    state.plotAudit.statusMessage = t("prod.audit.completed", { n: state.plotAudit.results.size, flagged });
  } catch (error) {
    const reason = error.code === "SATELLITE_NOT_CONFIGURED" ? "prod.audit.notConfigured"
      : error.code === "SATELLITE_NO_IMAGERY" ? "prod.audit.noImagery"
        : "prod.audit.unavailable";
    state.plotAudit.statusKey = reason;
    state.plotAudit.statusMessage = "";
  } finally {
    if (state.user === user && state.organizationId === organizationId) {
      state.plotAudit.running = false;
      renderPlotAuditPanel();
    }
  }
}

/* ---------- polygon audit ---------- */

function polygonAuditItems() {
  return [...state.polygonAudit.items.values()];
}

function layerName(value) {
  const text = typeof value === "string" ? value.trim() : "";
  return text || "default";
}

function polygonAuditLayers(items = polygonAuditItems()) {
  return [...new Set(items
    .map((item) => item.layer)
    .filter((layer) => typeof layer === "string" && layer.trim())
    .map((layer) => layerName(layer)))]
    .sort((left, right) => left.localeCompare(right));
}

function pointInRing(point, ring) {
  const [px, py] = point;
  let inside = false;
  for (let index = 0, previous = ring.length - 1; index < ring.length; previous = index, index += 1) {
    const [x1, y1] = ring[index];
    const [x2, y2] = ring[previous];
    const intersects = ((y1 > py) !== (y2 > py))
      && (px < ((x2 - x1) * (py - y1)) / ((y2 - y1) || Number.EPSILON) + x1);
    if (intersects) inside = !inside;
  }
  return inside;
}

function ringCentroid(ring) {
  const open = ring.slice(0, -1);
  if (!open.length) return null;
  const lng = open.reduce((sum, point) => sum + point[0], 0) / open.length;
  const lat = open.reduce((sum, point) => sum + point[1], 0) / open.length;
  return [lng, lat];
}

function contextLayersForItem(item) {
  const center = ringCentroid(item.ring);
  if (!center) return item.source === "evidence_pack" ? [layerName(item.layer)] : [];
  const layers = polygonAuditItems()
    .filter((entry) => entry.id !== item.id && entry.source === "evidence_pack")
    .filter((entry) => pointInRing(center, entry.ring))
    .map((entry) => layerName(entry.layer));
  if (item.source === "evidence_pack") layers.push(layerName(item.layer));
  return [...new Set(layers)].sort((left, right) => left.localeCompare(right));
}

function closeRing(ring) {
  if (!ring.length) return ring;
  const [firstLng, firstLat] = ring[0];
  const [lastLng, lastLat] = ring[ring.length - 1];
  if (firstLng === lastLng && firstLat === lastLat) return ring;
  return [...ring, [firstLng, firstLat]];
}

function normalizePolygonRing(value) {
  if (!Array.isArray(value)) throw new Error(t("prod.polygonAudit.invalid"));
  const ring = value.map((pair) => {
    if (!Array.isArray(pair) || pair.length < 2) throw new Error(t("prod.polygonAudit.invalid"));
    const lng = Number(pair[0]);
    const lat = Number(pair[1]);
    if (!Number.isFinite(lng) || !Number.isFinite(lat)) throw new Error(t("prod.polygonAudit.invalid"));
    return [lng, lat];
  });
  const closed = closeRing(ring);
  if (closed.length < 4) throw new Error(t("prod.polygonAudit.tooFewPoints"));
  if (!ringIsSimple(closed)) throw new Error(t("prod.polygonAudit.selfIntersection"));
  return closed;
}

function geometriesFromGeoJson(data) {
  if (!data || typeof data !== "object") throw new Error(t("prod.polygonAudit.invalid"));
  if (data.type === "FeatureCollection") return (data.features ?? []).flatMap((feature) => geometriesFromGeoJson(feature));
  if (data.type === "Feature") return geometriesFromGeoJson(data.geometry);
  if (data.type === "GeometryCollection") return (data.geometries ?? []).flatMap((geometry) => geometriesFromGeoJson(geometry));
  if (data.type === "Polygon" || data.type === "MultiPolygon") return [data];
  return [];
}

function ringsFromGeoJson(data) {
  const geometries = geometriesFromGeoJson(data);
  const rings = [];
  for (const geometry of geometries) {
    if (geometry.type === "Polygon" && Array.isArray(geometry.coordinates?.[0])) {
      rings.push(geometry.coordinates[0]);
    }
    if (geometry.type === "MultiPolygon") {
      for (const polygon of geometry.coordinates ?? []) {
        if (Array.isArray(polygon?.[0])) rings.push(polygon[0]);
      }
    }
  }
  return rings;
}

function polygonAuditPlot(item) {
  return {
    id: item.id,
    farmName: item.name,
    areaHa: 0,
    validation: {},
    trackPoints: item.ring.map(([lng, lat]) => ({ lng, lat })),
    polygon: { type: "Polygon", coordinates: [item.ring] },
  };
}

function createPolygonAuditItem(ring, source = "manual", name = null, layer = null) {
  const id = `poly-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const item = {
    id,
    name: name || `Polygon ${polygonAuditItems().length + 1}`,
    source,
    layer: layerName(layer),
    ring,
    result: null,
  };
  state.polygonAudit.items.set(id, item);
  if (!state.polygonAudit.selectedId) state.polygonAudit.selectedId = id;
}

async function runPolygonAudit(itemId = null) {
  if (state.polygonAudit.running || !canRead("plots")) return;
  if (!state.organization?.config?.satelliteEnabled) {
    state.polygonAudit.statusKey = "prod.audit.notConfigured";
    state.polygonAudit.statusMessage = "";
    renderPolygonAuditPanel();
    return;
  }
  const selectedItems = itemId ? polygonAuditItems().filter((item) => item.id === itemId) : polygonAuditItems();
  if (!selectedItems.length) {
    state.polygonAudit.statusKey = "prod.polygonAudit.empty";
    state.polygonAudit.statusMessage = "";
    renderPolygonAuditPanel();
    return;
  }
  const payloadItems = selectedItems
    .map((item) => createPlotAuditPayloadFromPolygonItem(item))
    .filter(Boolean);
  if (!payloadItems.length) {
    state.polygonAudit.statusKey = "prod.audit.unavailable";
    state.polygonAudit.statusMessage = "";
    renderPolygonAuditPanel();
    return;
  }
  state.polygonAudit.running = true;
  state.polygonAudit.statusKey = "prod.audit.running";
  state.polygonAudit.statusMessage = "";
  renderPolygonAuditPanel();
  try {
    const resultMap = await runPlotAuditOnServer(payloadItems, state.user, state.organizationId);
    if (!resultMap) return;
    for (const item of selectedItems) {
      const current = state.polygonAudit.items.get(item.id);
      if (!current) continue;
      current.result = resultMap.get(item.id) ?? {
        level: "unavailable",
        reason: "prod.audit.unavailable",
        gpsPoints: item.ring?.length ?? 0,
      };
      state.polygonAudit.items.set(item.id, current);
    }
    const flagged = selectedItems.filter((item) => ["high", "medium"].includes(item.result?.level)).length;
    state.polygonAudit.statusKey = "prod.audit.completed";
    state.polygonAudit.statusMessage = t("prod.audit.completed", { n: selectedItems.length, flagged });
  } catch (error) {
    const reason = error.code === "SATELLITE_NOT_CONFIGURED" ? "prod.audit.notConfigured"
      : error.code === "SATELLITE_NO_IMAGERY" ? "prod.audit.noImagery"
        : "prod.audit.unavailable";
    state.polygonAudit.statusKey = reason;
    state.polygonAudit.statusMessage = "";
  } finally {
    state.polygonAudit.running = false;
    renderPolygonAuditPanel();
  }
}

function renderPolygonAuditPanel() {
  const panel = $("#polygon-audit-panel");
  if (!panel) return;
  const visible = state.plotTab === "all" && canRead("plots") && state.plotPanels.polygonAuditVisible;
  panel.hidden = !visible;
  if (!visible) return;

  const collapsed = state.plotPanels.polygonAuditCollapsed;
  const toggleButton = $("[data-panel-toggle='polygon-audit']", panel);
  const content = $("[data-panel-content]", panel);
  if (toggleButton) {
    toggleButton.setAttribute("aria-expanded", String(!collapsed));
    const text = $("span", toggleButton);
    if (text) text.textContent = t(collapsed ? "prod.panel.expand" : "prod.panel.collapse");
  }
  if (content) content.hidden = collapsed;

  const items = polygonAuditItems();
  const status = $("#polygon-audit-status");
  status.hidden = !(state.polygonAudit.statusMessage || state.polygonAudit.statusKey);
  status.textContent = state.polygonAudit.statusMessage || t(state.polygonAudit.statusKey);

  const runAllButton = $("[data-polygon-audit-run-all]", panel);
  if (runAllButton) runAllButton.disabled = state.polygonAudit.running || !items.length;
  const layerSelect = $("#polygon-audit-layer-select");
  if (layerSelect) {
    const layers = polygonAuditLayers();
    const options = [`<option value="all">${escapeHtml(t("prod.polygonAudit.allLayers"))}</option>`]
      .concat(layers.map((layer) => `<option value="${escapeHtml(layer)}">${escapeHtml(layer)}</option>`));
    const preferred = state.polygonAudit.evidenceLayer;
    layerSelect.innerHTML = options.join("");
    layerSelect.value = layers.includes(preferred) || preferred === "all" ? preferred : "all";
    state.polygonAudit.evidenceLayer = layerSelect.value;
  }

  $("#polygon-audit-body").innerHTML = items.length
    ? items.map((item) => {
      const selected = item.id === state.polygonAudit.selectedId;
      return `<tr>
          <td><strong>${escapeHtml(item.name)}</strong><small>${escapeHtml(labelFor("prod.polygonAudit.source", item.source))}</small></td>
          <td>${escapeHtml(layerName(item.layer))}</td>
          <td>${escapeHtml(t("prod.audit.points", { n: formatNumber(Math.max(0, item.ring.length - 1), 0) }))}</td>
          <td>${item.result?.change === undefined ? "—" : `${formatNumber(item.result.change, 1)}%`}</td>
          <td>${item.result?.confidence === undefined ? "—" : `${formatNumber(item.result.confidence, 0)}%`}</td>
          <td>${item.result
          ? `<span class="audit-badge ${escapeHtml(item.result.level)}">${escapeHtml(t(item.result.reason ?? `prod.audit.level.${item.result.level}`))}</span>`
          : "—"}</td>
          <td class="table-actions">
            <button type="button" class="secondary-button" data-polygon-audit-select="${escapeHtml(item.id)}">${escapeHtml(selected ? t("prod.polygonAudit.selected") : t("prod.polygonAudit.select"))}</button>
            <button type="button" class="secondary-button" data-polygon-audit-analyze="${escapeHtml(item.id)}">${escapeHtml(t("prod.polygonAudit.analyze"))}</button>
            <button type="button" class="secondary-button danger" data-polygon-audit-remove="${escapeHtml(item.id)}">${escapeHtml(t("prod.polygonAudit.remove"))}</button>
          </td>
        </tr>`;
    }).join("")
    : emptyRow(7, "prod.polygonAudit.empty");

  const selected = state.polygonAudit.items.get(state.polygonAudit.selectedId);
  const mapCard = $("#polygon-audit-map-card");
  mapCard.hidden = !selected;
  if (!selected) return;

  const plot = polygonAuditPlot(selected);
  const mapHost = $("#polygon-audit-map");
  const editing = state.polygonAudit.editing && state.polygonAudit.editing.id === selected.id;
  const bbox = backgroundBbox([plot]);
  const originalGeometry = editing ? {
    type: "Polygon",
    coordinates: [state.polygonAudit.editing.original],
  } : null;
  const activeGeometry = editing ? {
    type: "Polygon",
    coordinates: [state.polygonAudit.editing.ring],
  } : plot.polygon;
  mapHost.innerHTML = buildMapSvg([{
    ...plot,
    polygon: activeGeometry,
  }], {
    bbox,
    interactive: editing,
    showVertices: editing,
    vertexDataAttribute: "data-polygon-vertex",
    ghost: originalGeometry?.coordinates?.[0] ?? null,
    contextPolygons: items
      .filter((entry) => entry.id !== selected.id && entry.source === "evidence_pack")
      .map((entry) => ({
        ring: entry.ring,
        label: `${entry.name} · ${layerName(entry.layer)}`,
      })),
  }, escapeHtml);
  mapHost.classList.toggle("editing", editing);

  const controls = $("#polygon-audit-edit-controls");
  controls.hidden = !editing;
  const editButton = $("[data-polygon-audit-edit]", panel);
  if (editButton) editButton.textContent = editing ? t("prod.polygonAudit.stopEditing") : t("prod.polygonAudit.edit");
  $("#polygon-audit-selected-name").textContent = selected.name;
  const contextList = $("#polygon-audit-layer-list");
  const contextNote = $("#polygon-audit-layer-note");
  if (contextList && contextNote) {
    const layers = contextLayersForItem(selected);
    contextNote.textContent = t("prod.polygonAudit.layerContext");
    if (layers.length) {
      contextList.innerHTML = layers.map((layer) => `<li>${escapeHtml(layer)}</li>`).join("");
    } else {
      contextList.innerHTML = `<li>${escapeHtml(t("prod.polygonAudit.layerContextEmpty"))}</li>`;
    }
  }
}

function startPolygonEdit(id) {
  const item = state.polygonAudit.items.get(id);
  if (!item || state.polygonAudit.running || state.edit?.saving) return;
  state.polygonAudit.selectedId = id;
  if (state.polygonAudit.editing?.id === id) {
    state.polygonAudit.editing = null;
  } else {
    state.polygonAudit.editing = {
      id,
      ring: deepClone(item.ring),
      original: deepClone(item.ring),
    };
  }
  renderPolygonAuditPanel();
}

function savePolygonEdit() {
  const editing = state.polygonAudit.editing;
  if (!editing) return;
  try {
    const ring = normalizePolygonRing(editing.ring);
    const item = state.polygonAudit.items.get(editing.id);
    if (!item) return;
    item.ring = ring;
    item.result = null;
    state.polygonAudit.items.set(editing.id, item);
    state.polygonAudit.editing = null;
    state.polygonAudit.statusKey = "prod.polygonAudit.saved";
    state.polygonAudit.statusMessage = "";
  } catch (error) {
    state.polygonAudit.statusKey = "";
    state.polygonAudit.statusMessage = error.message || t("prod.polygonAudit.invalid");
  }
  renderPolygonAuditPanel();
}

function resetPolygonEdit() {
  if (!state.polygonAudit.editing) return;
  state.polygonAudit.editing.ring = deepClone(state.polygonAudit.editing.original);
  renderPolygonAuditPanel();
}

function cancelPolygonEdit() {
  if (!state.polygonAudit.editing) return;
  state.polygonAudit.editing = null;
  renderPolygonAuditPanel();
}

function nudgePolygonVertex(event) {
  const editing = state.polygonAudit.editing;
  if (!editing) return false;
  const handle = event.target.closest("[data-polygon-vertex]");
  if (!handle) return false;
  const index = Number(handle.dataset.polygonVertex);
  if (!Number.isInteger(index) || index < 0 || index >= editing.ring.length - 1) return false;
  if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.key)) return false;
  event.preventDefault();
  const step = event.shiftKey ? 0.0005 : 0.0001;
  const [lng, lat] = editing.ring[index];
  let nextLng = lng;
  let nextLat = lat;
  if (event.key === "ArrowUp") nextLat += step;
  if (event.key === "ArrowDown") nextLat -= step;
  if (event.key === "ArrowLeft") nextLng -= step;
  if (event.key === "ArrowRight") nextLng += step;
  editing.ring[index] = [nextLng, nextLat];
  editing.ring[editing.ring.length - 1] = deepClone(editing.ring[0]);
  renderPolygonAuditPanel();
  return true;
}

function beginPolygonDrag(event) {
  const editing = state.polygonAudit.editing;
  if (!editing) return false;
  const handle = event.target.closest("[data-polygon-vertex]");
  if (!handle) return false;
  const index = Number(handle.dataset.polygonVertex);
  if (!Number.isInteger(index) || index < 0 || index >= editing.ring.length - 1) return false;
  const map = $("#polygon-audit-map .geo-map");
  if (!map) return false;
  event.preventDefault();
  state.dragging = { type: "polygon-vertex", vertexIndex: index, map };
  return true;
}

function movePolygonDrag(event) {
  const drag = state.dragging;
  const editing = state.polygonAudit.editing;
  if (!drag || drag.type !== "polygon-vertex" || !editing) return false;
  const point = svgPoint(drag.map, event.clientX, event.clientY);
  if (!point) return true;
  const bbox = backgroundBbox([polygonAuditPlot(state.polygonAudit.items.get(editing.id))]);
  const projection = createProjection([], bbox);
  const vertex = projection.unproject(point);
  if (!vertex) return true;
  editing.ring[drag.vertexIndex] = vertex;
  editing.ring[editing.ring.length - 1] = deepClone(editing.ring[0]);
  renderPolygonAuditPanel();
  return true;
}

function endPolygonDrag() {
  if (state.dragging?.type !== "polygon-vertex") return false;
  state.dragging = false;
  return true;
}

const geopackageFile = (file) => /\.gpkg$/i.test(file?.name || "");

function bytesToBase64(bytes) {
  const chunk = 0x8000;
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return btoa(binary);
}

async function addPolygonFromFile(file) {
  let parsed;
  if (geopackageFile(file)) {
    const payload = await file.arrayBuffer();
    const converted = await api("/api/v1/plots/geopackage/convert", {
      method: "POST",
      body: {
        fileName: file.name,
        contentBase64: bytesToBase64(new Uint8Array(payload)),
      },
    });
    parsed = converted.geojson;
  } else {
    const text = await file.text();
    parsed = JSON.parse(text);
  }
  const rings = ringsFromGeoJson(parsed).map((ring) => normalizePolygonRing(ring));
  if (!rings.length) throw new Error(t("prod.polygonAudit.noPolygons"));
  rings.forEach((ring) => createPolygonAuditItem(ring, "upload"));
}

function addManualPolygon() {
  const input = $("#polygon-audit-manual");
  const value = input.value.trim();
  if (!value) throw new Error(t("prod.polygonAudit.emptyManual"));
  const parsed = JSON.parse(value);
  const rings = Array.isArray(parsed) && Array.isArray(parsed[0]) ? [normalizePolygonRing(parsed)] : ringsFromGeoJson(parsed).map((ring) => normalizePolygonRing(ring));
  if (!rings.length) throw new Error(t("prod.polygonAudit.noPolygons"));
  rings.forEach((ring) => createPolygonAuditItem(ring, "manual"));
  input.value = "";
}

function polygonNameFromProperties(properties, fallbackIndex) {
  const record = properties && typeof properties === "object" ? properties : {};
  const keys = ["name", "Name", "NAME", "site_name", "protected_area", "gebiet", "id", "ID"];
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return `Polygon ${fallbackIndex}`;
}

async function addPolygonFromEvidencePack() {
  const selectedLayer = state.polygonAudit.evidenceLayer;
  const query = selectedLayer && selectedLayer !== "all"
    ? `?layers=${encodeURIComponent(selectedLayer)}`
    : "";
  const payload = await api(`/api/v1/plots/polygon-audit/evidence-pack${query}`);
  const features = Array.isArray(payload?.geojson?.features) ? payload.geojson.features : [];
  let added = 0;
  for (const feature of features) {
    const rings = ringsFromGeoJson(feature).map((ring) => normalizePolygonRing(ring));
    if (!rings.length) continue;
    const baseName = polygonNameFromProperties(feature?.properties, polygonAuditItems().length + 1);
    const layer = layerName(feature?.properties?.layer);
    for (let index = 0; index < rings.length; index += 1) {
      const suffix = rings.length > 1 ? ` #${index + 1}` : "";
      createPolygonAuditItem(rings[index], "evidence_pack", `${baseName}${suffix}`, layer);
      added += 1;
    }
  }
  if (!added) throw new Error(t("prod.polygonAudit.noEvidence"));
  return added;
}

/* ---------- GeoJSON versions ---------- */

function versionsFor(plot) {
  const entry = state.plotVersions.get(plot.id);
  if (entry?.status === "ready" && entry.items[0]?.version !== plot.revision) state.plotVersions.delete(plot.id);
  if (!state.plotVersions.has(plot.id)) void loadVersions(plot.id);
  return state.plotVersions.get(plot.id);
}

async function loadVersions(plotId) {
  const user = state.user;
  state.plotVersions.set(plotId, { status: "loading" });
  try {
    const items = await api(`/api/v1/plots/${encodeURIComponent(plotId)}/versions`);
    if (state.user !== user) return;
    state.plotVersions.set(plotId, { status: "ready", items });
  } catch (error) {
    if (state.user !== user) return;
    if (error.status === 401) { showLogin(); return; }
    state.plotVersions.set(plotId, { status: "failed" });
  }
  redrawPlots();
}

function versionsPanel(plot) {
  const entry = versionsFor(plot);
  const rows = entry?.status === "ready" ? entry.items.map((item) => `
        <tr>
          <td><strong>${escapeHtml(String(item.version))}</strong>${item.version === plot.revision
            ? ` <span class="badge success">${escapeHtml(t("prod.ver.current"))}</span>` : ""}</td>
          <td>${escapeHtml(labelFor("prod.ver.source", item.source))}</td>
          <td>${escapeHtml(formatDateTime(item.createdAt))}</td>
          <td>${escapeHtml(item.createdBy ?? "—")}</td>
          <td>${formatNumber(item.areaHa, 4)}</td>
          <td class="cell-message">${escapeHtml(item.note || "—")}</td>
          <td><button type="button" class="secondary-button" data-geojson-version="${escapeHtml(String(item.version))}"
            data-plot-id="${escapeHtml(plot.id)}">${escapeHtml(t("prod.ver.download"))}</button></td>
        </tr>`).join("") : "";
  const status = entry?.status === "failed" ? emptyRow(7, "prod.ver.failed")
    : entry?.status === "ready" ? rows : emptyRow(7, "prod.ver.loading");
  return `
    <article class="panel table-panel">
      <div class="panel-header table-heading"><h3>${escapeHtml(t("prod.ver.title"))}</h3></div>
      <p class="muted table-note">${escapeHtml(t("prod.ver.hint"))}</p>
      <table>
        <thead><tr>
          <th>${escapeHtml(t("prod.ver.version"))}</th>
          <th>${escapeHtml(t("prod.ver.source"))}</th>
          <th>${escapeHtml(t("prod.common.created"))}</th>
          <th>${escapeHtml(t("prod.ver.by"))}</th>
          <th>${escapeHtml(t("prod.plot.area"))}</th>
          <th>${escapeHtml(t("prod.ver.note"))}</th>
          <th></th>
        </tr></thead>
        <tbody>${status}</tbody>
      </table>
    </article>`;
}

function downloadVersion(plotId, versionNumber) {
  const plot = state.plots.find((item) => item.id === plotId);
  const version = state.plotVersions.get(plotId)?.items?.find((item) => item.version === versionNumber);
  if (!plot || !version) return;
  const blob = new Blob([JSON.stringify(geoJsonFeature(plot, version), null, 2)], { type: "application/geo+json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `plot-${shortId(plot.id)}-v${version.version}.geojson`;
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ---------- manual position editing ---------- */

const editIsDirty = (edit) => !sameRing(edit.ring, edit.original);

// Returns false when the user wants to keep editing.
function discardEdit() {
  const edit = state.edit;
  if (!edit) return true;
  if (editIsDirty(edit) && !window.confirm(t("prod.geo.discard"))) return false;
  state.edit = null;
  return true;
}

function startEdit(plotId) {
  const plot = state.plots.find((item) => item.id === plotId);
  const ring = outerRing(plot);
  const bbox = plot ? plotBbox(plot) : null;
  if (!plot || !ring || !bbox || !canWrite()) return;
  if (state.edit && !discardEdit()) return;
  if (state.mapProvider === "google" || state.mapComparison !== "off") {
    state.mapComparison = "off";
    state.mapProvider = "copernicus";
    showToast(t("prod.map.editExisting"));
  }
  state.edit = {
    plotId, baseRevision: plot.revision, bbox, note: "", saving: false, error: "", drag: null,
    original: ring.map((point) => [...point]), ring: ring.map((point) => [...point]),
  };
  if (state.plotTab !== plotId) openPlotTab(plotId);
  else renderPlots();
}

const editProjection = () => createProjection([], state.edit.bbox);

function svgPoint(input, clientX = null, clientY = null) {
  const map = input instanceof SVGGraphicsElement ? input : $("#plot-map .geo-map");
  const x = input instanceof SVGGraphicsElement ? clientX : input.clientX;
  const y = input instanceof SVGGraphicsElement ? clientY : input.clientY;
  if (!map || x === null || y === null) return null;
  const matrix = map.getScreenCTM();
  if (!matrix) return null;
  const point = new DOMPoint(x, y).matrixTransform(matrix.inverse());
  return [point.x, point.y];
}

function updateEditorUi() {
  const edit = state.edit;
  if (!edit || !$("#geo-moved")) return;
  const dirty = editIsDirty(edit);
  const simple = ringIsSimple(edit.ring);
  $("#geo-moved").textContent = dirty
    ? t("prod.geo.moved", { m: formatNumber(maxDisplacementMetres(edit.original, edit.ring), 1) })
    : t("prod.geo.unchanged");
  $("#geo-error").textContent = edit.error || (simple ? "" : t("prod.geo.selfIntersect"));
  $("#geo-save").disabled = !dirty || !simple || edit.saving;
  $("#geo-reset").disabled = !dirty || edit.saving;
  $("#geo-cancel").disabled = edit.saving;
}

// Updates the existing SVG nodes so that a running drag is never interrupted by a re-render.
function syncEditGeometry() {
  const edit = state.edit;
  const svg = $("#plot-map .geo-map");
  if (!edit || !svg) return;
  const { project } = editProjection();
  svg.querySelector(".geo-plot path")?.setAttribute("d", ringPath(edit.ring, project));
  for (const handle of $$(".geo-handle", svg)) {
    const [x, y] = project(edit.ring[Number(handle.dataset.vertex)]);
    handle.setAttribute("cx", x.toFixed(1));
    handle.setAttribute("cy", y.toFixed(1));
  }
  updateEditorUi();
}

function beginDrag(event) {
  if (beginPolygonDrag(event)) return;
  const edit = state.edit;
  if (!edit || edit.saving) return;
  const handle = event.target.closest?.("[data-vertex]");
  const body = handle ? null : event.target.closest?.("[data-drag-all]");
  const start = handle || body ? svgPoint(event) : null;
  if (!start) return;
  event.preventDefault();
  edit.drag = handle
    ? { kind: "vertex", index: Number(handle.dataset.vertex) }
    : { kind: "all", origin: editProjection().unproject(start), ring: edit.ring };
  state.dragging = true;
  event.target.setPointerCapture?.(event.pointerId);
}

function moveDrag(event) {
  if (movePolygonDrag(event)) return;
  const edit = state.edit;
  if (!edit?.drag) return;
  const point = svgPoint(event);
  if (!point) return;
  const [lng, lat] = editProjection().unproject(point);
  edit.error = "";
  edit.ring = edit.drag.kind === "vertex"
    ? moveVertex(edit.ring, edit.drag.index, clampToBbox([lng, lat], edit.bbox))
    : translateRing(edit.drag.ring, lng - edit.drag.origin[0], lat - edit.drag.origin[1], edit.bbox);
  syncEditGeometry();
}

function endDrag() {
  if (endPolygonDrag()) return;
  if (state.edit) state.edit.drag = null;
  state.dragging = false;
  if (state.redrawAfterDrag) {
    state.redrawAfterDrag = false;
    redrawPlots();
  }
}

function nudgeVertex(event) {
  const edit = state.edit;
  const handle = event.target.closest?.("[data-vertex]");
  const arrows = { ArrowRight: [1, 0], ArrowLeft: [-1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] };
  if (!edit || edit.saving || !handle || !arrows[event.key]) return false;
  event.preventDefault();
  const index = Number(handle.dataset.vertex);
  const [lng, lat] = edit.ring[index];
  const metres = event.shiftKey ? 10 : 1;
  const [dLng, dLat] = metresToDegrees(lat, arrows[event.key][0] * metres, arrows[event.key][1] * metres);
  edit.error = "";
  edit.ring = moveVertex(edit.ring, index, clampToBbox([lng + dLng, lat + dLat], edit.bbox));
  syncEditGeometry();
  return true;
}

function resetEdit() {
  const edit = state.edit;
  if (!edit || edit.saving) return;
  edit.ring = edit.original.map((point) => [...point]);
  edit.error = "";
  syncEditGeometry();
}

function cancelEdit() {
  if (!state.edit || state.edit.saving || !discardEdit()) return;
  renderPlots();
}

async function saveEdit() {
  const edit = state.edit;
  if (!edit || edit.saving || !editIsDirty(edit) || !ringIsSimple(edit.ring)) return;
  edit.saving = true;
  edit.error = "";
  updateEditorUi();
  $("#geo-error").textContent = t("prod.geo.saving");
  try {
    const result = await api(`/api/v1/plots/${encodeURIComponent(edit.plotId)}/geometry`, {
      method: "PUT",
      body: {
        polygon: { type: "Polygon", coordinates: [edit.ring] },
        baseRevision: edit.baseRevision,
        note: edit.note.trim(),
      },
    });
    state.edit = null;
    state.plotVersions.delete(edit.plotId);
    try {
      await refreshWorkspace();
    } catch (error) {
      showToast(describeError(error, "prod.common.loadFailed"));
    }
    showToast(t("prod.geo.saved", { n: result.version }));
  } catch (error) {
    if (error.status === 401) { showLogin(); return; }
    edit.saving = false;
    edit.error = error.code === "PLOT_REVISION_CONFLICT" ? t("prod.geo.conflict")
      : error.code === "INVALID_GEOMETRY" ? t("prod.geo.selfIntersect")
        : describeError(error, "prod.geo.saveFailed");
    updateEditorUi();
  }
}

function editorPanel(edit) {
  return `
    <div class="geo-editor">
      <p class="muted">${escapeHtml(t("prod.geo.editHint"))}</p>
      <p id="geo-moved" role="status">${escapeHtml(t("prod.geo.unchanged"))}</p>
      <label class="geo-note"><span>${escapeHtml(t("prod.geo.noteLabel"))}</span>
        <input id="geo-note" maxlength="500" value="${escapeHtml(edit.note)}"></label>
      <p class="form-status" id="geo-error" role="alert"></p>
      <div class="invite-actions">
        <button type="button" class="secondary-button" id="geo-cancel" data-geo-cancel>${escapeHtml(t("prod.common.cancel"))}</button>
        <button type="button" class="secondary-button" id="geo-reset" data-geo-reset>${escapeHtml(t("prod.geo.reset"))}</button>
        <button type="button" class="primary-button" id="geo-save" data-geo-save>${escapeHtml(t("prod.geo.save"))}</button>
      </div>
    </div>`;
}
function selectPlotTab(tab) {
  if (state.edit && state.edit.plotId !== tab && !discardEdit()) return;
  state.plotTab = tab;
  renderPlots();
}

function openPlotTab(id) {
  $$("dialog[open]").forEach((dialog) => dialog.close());
  history.replaceState(null, "", "#plots");
  showView("plots");
  selectPlotTab(id);
  window.scrollTo({ top: 0 });
}

function renderPlotTabs() {
  const tab = (id, label, { tone = "", flag = false, hint = "" } = {}) => {
    const active = id === state.plotTab;
    return `<button type="button" role="tab" class="plot-tab${active ? " active" : ""}" data-plot-tab="${escapeHtml(id)}"
        aria-selected="${active}" tabindex="${active ? 0 : -1}" title="${escapeHtml(hint || label)}">
        ${tone ? `<i class="tone-dot ${tone}"></i>` : ""}<span>${escapeHtml(label)}</span>
        ${flag ? `<em class="tab-flag" aria-hidden="true">!</em>` : ""}</button>`;
  };
  $("#plot-tabs").innerHTML = tab("all", t("prod.pv.backToList"))
    + (state.plotTab === "selection" ? tab("selection", t("prod.pv.selectedPolygons")) : "")
    + state.plots.map((plot) => tab(plot.id, plot.farmName, {
      tone: plotTone(plot),
      flag: plot.openCorrectionCount > 0,
      hint: `${plot.farmName} · ${plot.producer} · ${shortId(plot.id)}`,
    })).join("");
}

function renderPlots() {
  if (!state.dashboard) return;
  if (state.edit && !state.plots.some((item) => item.id === state.edit.plotId)) state.edit = null;
  const plot = state.plots.find((item) => item.id === state.plotTab);
  if (!plot && (state.plotTab !== "selection" || !state.plots.length)) state.plotTab = "all";
  const polygonView = state.plotTab !== "all";
  if (state.comparisonConfig?.organizationId !== state.organizationId) {
    state.comparisonConfig = null;
    state.mapComparison = "off";
  }
  if (!state.comparisonConfig) void loadComparisonConfig();
  const comparisonConfig = state.comparisonConfig;
  const comparing = state.mapComparison !== "off";
  $("#plot-map-controls").hidden = !polygonView;
  $("#plot-map-provider").value = state.mapProvider;
  $("#plot-map-provider").disabled = Boolean(state.edit?.saving) || comparing;
  $("#plot-map-satellite").checked = state.mapSatellite;
  $("#plot-map-satellite").disabled = comparing;
  $("#plot-map-comparison").value = state.mapComparison;
  $("#plot-map-comparison").disabled = !comparisonConfig?.enabled || Boolean(state.edit?.saving);
  $("#plot-comparison-position").hidden = !comparing;
  $("#plot-comparison-position input").value = state.comparisonPosition;
  $("#plot-comparison-status").textContent = comparisonConfig?.status === "failed" ? comparisonConfig.message
    : comparisonConfig?.status === "loading" ? t("prod.compare.loading")
    : comparisonConfig && !comparisonConfig.enabled ? t("prod.compare.disabled") : "";
  $("#plot-comparison-retry").hidden = comparisonConfig?.status !== "failed";
  if (!polygonView || (comparing ? state.mapComparison !== "google" : state.mapProvider !== "google")) googlePlotMap.hide();
  $("#show-polygons-button").hidden = polygonView;
  $("#show-polygons-button").disabled = !state.plots.length || state.plotsFailed;
  $("#plots-load-status").hidden = !state.plotsFailed;
  $("#plot-tabs").hidden = !polygonView;
  $("#plots-list").hidden = polygonView;
  $("#plots-map-view").hidden = state.plotTab !== "selection";
  $("#plots-all").hidden = Boolean(plot);
  $("#plot-pane").hidden = !plot;
  renderPlotTabs();
  if (plot) renderPlotPane(plot);
  else renderPlotsOverview();
  renderSatellitePanel();
  renderPlotAuditPanel();
  renderPolygonAuditPanel();
}

function visibleSatellitePlots() {
  if (state.plotTab === "all") return [];
  return state.plotTab === "selection"
    ? plotsForPolygonView(state.plots, state.selectedPlotIds)
    : state.plots.filter((plot) => plot.id === state.plotTab);
}

function renderSatellitePanel() {
  const plots = visibleSatellitePlots();
  const panel = $("#satellite-panel");
  panel.hidden = !plots.length;
  if (!plots.length) return;
  const enabled = state.organization?.config?.satelliteEnabled === true;
  const allowed = canEdit("plots") && userRoles().some(canRequestSatellite);
  const pending = plots.some((plot) =>
    ["queued", "processing"].includes(state.satelliteOperations.get(plot.id)?.status));
  panel.innerHTML = `
    <h3>${escapeHtml(t("prod.kind.satellite"))}</h3>
    <p class="muted">${escapeHtml(t("prod.sat.notice"))}</p>
    ${!enabled ? `<p role="status">${escapeHtml(t("prod.sat.notConfigured"))}</p>` : ""}
    ${!allowed ? `<p class="muted">${escapeHtml(t("prod.sat.readOnly"))}</p>` : ""}
    ${allowed ? `<button class="primary-button" type="button" data-satellite-start
      ${!enabled || state.satelliteBusy || pending || state.satelliteLoading.size ? "disabled" : ""}>
      ${escapeHtml(t(state.satelliteBusy || pending ? "prod.sat.running" : "prod.sat.start", { n: plots.length }))}</button>` : ""}
    <div class="satellite-results">${plots.map((plot) => {
      const operation = state.satelliteOperations.get(plot.id);
      const outcome = operation ? satelliteOutcome(operation, plot.id) : null;
      const result = operation?.results?.find((item) => item.plotId === plot.id);
      const imageKey = result ? `${operation.id}/${plot.id}` : null;
      const image = state.satelliteImages.get(imageKey);
      const error = state.satelliteErrors.get(plot.id);
      const failure = operation?.failures?.find((item) => item.plotId === plot.id);
      return `<article class="satellite-result">
        <h4>${escapeHtml(plot.farmName)}</h4>
        <p role="status">${escapeHtml(outcome ? t(`prod.sat.${outcome}`)
          : t(plot.satelliteOperationId ? "prod.sat.available" : "plot.eoPending"))}</p>
        ${state.satelliteStatusLoaded.has(plot.id) ? `<p role="status">${escapeHtml(t("prod.sat.refreshed"))}</p>` : ""}
        ${outcome === "failed" ? `<p>${escapeHtml(t("prod.sat.retryHint"))}</p>` : ""}
        ${operation?.message ? `<p class="muted">${escapeHtml(operation.message)}</p>` : ""}
        ${failure ? `<p class="form-status">${escapeHtml(failure.stage ? `${failure.stage}: ` : "")}${escapeHtml(failure.message)}</p>` : ""}
        ${error ? `<p class="form-status" role="alert">${escapeHtml(error)}</p>` : ""}
        ${plot.satelliteOperationId && !state.satelliteBusy ? `<button class="secondary-button" type="button"
          data-satellite-load="${escapeHtml(plot.id)}" ${state.satelliteLoading.has(plot.id) ? "disabled" : ""}>
          ${escapeHtml(t(state.satelliteLoading.has(plot.id) ? "prod.sat.loading" : "prod.sat.load"))}</button>` : ""}
        ${result ? `<p>${escapeHtml(formatDate(result.from))} – ${escapeHtml(formatDate(result.to))}</p>
          <button class="secondary-button" type="button" data-satellite-image="${escapeHtml(plot.id)}"
            ${state.satelliteBusy || state.satelliteLoading.has(plot.id) ? "disabled" : ""}>
            ${escapeHtml(t(result.contentType === "image/tiff" ? "prod.sat.download" : "prod.sat.image"))}</button>` : ""}
        ${image && result?.contentType !== "image/tiff" ? `<img src="${escapeHtml(image)}"
          alt="${escapeHtml(t("prod.sat.imageAlt", { name: plot.farmName }))}">` : ""}
      </article>`;
    }).join("")}</div>`;
}

async function startSatelliteAnalysis() {
  if (state.satelliteBusy || state.satelliteLoading.size) return;
  const plots = visibleSatellitePlots();
  if (!plots.length || !canEdit("plots") || !userRoles().some(canRequestSatellite)
    || !state.organization?.config?.satelliteEnabled) return;
  if (plots.some((plot) => ["queued", "processing"].includes(state.satelliteOperations.get(plot.id)?.status))) return;
  const user = state.user;
  state.satelliteBusy = true;
  renderSatellitePanel();
  try {
    // One operation per plot avoids silently skipping selections above the provider's per-run limit.
    for (const plot of plots) {
      if (state.user !== user) break;
      const key = state.satelliteKeys.get(plot.id) ?? crypto.randomUUID();
      state.satelliteKeys.set(plot.id, key);
      state.satelliteErrors.delete(plot.id);
      state.satelliteStatusLoaded.delete(plot.id);
      try {
        const operation = await api("/api/v1/satellite/analyses", {
          method: "POST",
          headers: { "Idempotency-Key": key },
          body: { subjectId: plot.id, plotIds: [plot.id] },
        });
        if (state.user !== user) break;
        state.satelliteOperations.set(plot.id, operation);
        plot.satelliteOperationId = operation.id;
        if (!["queued", "processing"].includes(operation.status)) state.satelliteKeys.delete(plot.id);
      } catch (error) {
        if (state.user !== user) break;
        if (error.status === 401) { showLogin(); return; }
        state.satelliteErrors.set(plot.id, describeError(error, "prod.sat.failed"));
      }
      renderSatellitePanel();
    }
    if (state.user === user) {
      try {
        await refreshWorkspace();
      } catch (error) {
        if (error.status === 401) { showLogin(); return; }
        showToast(describeError(error, "prod.common.loadFailed"));
      }
    }
  } finally {
    if (state.user === user) {
      state.satelliteBusy = false;
      renderSatellitePanel();
    }
  }
}

async function loadSatelliteResult(plotId, imageOnly = false) {
  if (state.satelliteBusy || state.satelliteLoading.has(plotId)) return;
  const plot = state.plots.find((item) => item.id === plotId);
  if (!plot?.satelliteOperationId) return;
  const user = state.user;
  state.satelliteLoading.add(plotId);
  state.satelliteErrors.delete(plot.id);
  if (!imageOnly) state.satelliteStatusLoaded.delete(plot.id);
  renderSatellitePanel();
  try {
    const operation = imageOnly ? state.satelliteOperations.get(plotId)
      : await api(`/api/v1/satellite/analyses/${encodeURIComponent(plot.satelliteOperationId)}`);
    if (state.user !== user) return;
    state.satelliteOperations.set(plot.id, operation);
    if (!["queued", "processing"].includes(operation.status)) state.satelliteKeys.delete(plot.id);
    if (!imageOnly) state.satelliteStatusLoaded.add(plot.id);
    if (imageOnly) {
      const result = operation.results?.find((item) => item.plotId === plot.id);
      if (!result) throw new Error(t("prod.sat.noResult"));
      const blob = await api(`/api/v1/satellite/analyses/${encodeURIComponent(operation.id)}/images/${encodeURIComponent(plot.id)}`,
        { responseType: "blob", headers: { Accept: result.contentType } });
      if (state.user !== user) return;
      const key = `${operation.id}/${plot.id}`;
      const previous = state.satelliteImages.get(key);
      if (previous) URL.revokeObjectURL(previous);
      const url = URL.createObjectURL(blob);
      state.satelliteImages.set(key, url);
      if (result.contentType === "image/tiff") {
        const link = document.createElement("a");
        link.href = url;
        link.download = `satellite-${plot.id}.tiff`;
        link.hidden = true;
        document.body.append(link);
        link.click();
        link.remove();
      }
    }
  } catch (error) {
    if (state.user !== user) return;
    if (error.status === 401) { showLogin(); return; }
    state.satelliteErrors.set(plot.id, describeError(error, "prod.sat.failed"));
  } finally {
    if (state.user === user) {
      state.satelliteLoading.delete(plotId);
      renderSatellitePanel();
    }
  }
}

function renderPlotsOverview() {
  const { corrections } = state;
  const tableRows = state.plots.length || !state.plotsFailed ? state.plots : state.dashboard.plots;
  const plots = plotsForPolygonView(state.plots, state.selectedPlotIds);
  const message = !plots.length
    ? `<div class="live-empty map-empty">${escapeHtml(t(state.plotsFailed ? "prod.pv.loadFailed" : "prod.plot.empty"))}</div>`
    : "";
  const legend = ["ok", "fail", "pending"].map((tone) =>
    `<span><i class="${tone}"></i>${escapeHtml(t(`prod.pv.legend.${tone}`))}</span>`).join("");
  // The list view hides this map; only the visible selection map may trigger a satellite request.
  const area = state.plotTab === "selection" ? backgroundBbox(plots) : null;
  const backgrounds = area && state.mapComparison === "off" && state.mapProvider === "copernicus" && state.mapSatellite ? backgroundAreas(plots).map((bbox) =>
    backgroundEntry(bbox, mapResolution(bbox, area, "#plots-map"))) : [];
  const background = backgrounds.find((entry) => entry.status === "failed")
    ?? backgrounds.find((entry) => entry.status !== "ready") ?? backgrounds[0];
  $("#plots-map").innerHTML = `<span class="terrain terrain-one"></span><span class="terrain terrain-two"></span>
    ${buildMapSvg(plots, {
      interactive: true, numbers: "index", bbox: area,
      backgrounds: backgrounds.filter((entry) => entry.status === "ready"),
    }, escapeHtml)}${message}${backgroundChip(background)}
    <div class="map-key"><strong>${escapeHtml(t("prod.pv.count", { n: formatNumber(plots.length, 0) }))}</strong>${legend}</div>`;
  if (area && state.mapComparison !== "off") {
    renderComparison($("#plots-map"), plots, area);
  } else if (area && state.mapProvider === "google") {
    renderGoogleMap($("#plots-map"), plots);
  }

  const checkRow = (tone, text) =>
    `<div><span class="check ${tone}">${CHECK_GLYPH[tone]}</span><span>${escapeHtml(text)}</span></div>`;
  const openRequests = corrections.filter((item) => item.status === "open"
    && item.plots.some((entry) => plots.some((plot) => plot.id === entry.plotId))).length;
  $("#plots-summary-title").textContent = t("prod.pv.summaryOpen", { n: formatNumber(openRequests, 0) });
  $("#plots-summary").innerHTML = [
    checkRow("ok", t("prod.pv.summaryClean", { n: plots.filter((item) => plotTone(item) === "ok").length })),
    checkRow("fail", t("prod.pv.summaryIssues", { n: plots.filter((item) => plotTone(item) === "fail").length })),
    checkRow("pending", t("prod.pv.summaryOpenPlots", { n: plots.filter((item) => item.openCorrectionCount > 0).length })),
  ].join("");
  $("#request-all-button").hidden = !canWrite() || !plots.length;
  $("#request-group-button").hidden = !canWrite()
    || !CORRECTION_GROUP_TYPES.some((type) => groupOptions(plots, type).length);
  $("#request-selected-buttons").innerHTML = canWrite() ? plots.map((plot) =>
    `<button class="secondary-button" type="button" data-correction-plot="${escapeHtml(plot.id)}">
      ${escapeHtml(t("plot.requestCorrection"))} · ${escapeHtml(plot.farmName)}</button>
    <button class="secondary-button" type="button" data-plot-edit="${escapeHtml(plot.id)}">
      ${escapeHtml(t("prod.geo.edit"))} · ${escapeHtml(plot.farmName)}</button>`).join("") : "";

  $("#plots-body").innerHTML = tableRows.length
    ? tableRows.map((plot) => `
        <tr>
          <td><input type="checkbox" data-plot-select="${escapeHtml(plot.id)}"
            aria-label="${escapeHtml(t("prod.pv.selectPlot", { name: plot.farmName }))}"
            ${state.selectedPlotIds.has(plot.id) ? "checked" : ""}
            ${state.plotsFailed ? "disabled" : ""}></td>
          <td><strong>${escapeHtml(plot.farmName)}</strong><small>${escapeHtml(shortId(plot.id))}</small></td>
          <td>${escapeHtml(plot.producer)}</td>
          <td>${escapeHtml(plot.supplierName ?? "—")}</td>
          <td>${formatNumber(plot.areaHa, 4)}</td>
          <td>${statusBadge(plot.geofenceStatus)}</td>
          <td>${deforestationRiskBadge(plot)}</td>
          <td>${escapeHtml(formatDate(plot.capturedAt))}</td>
          <td>${plot.openCorrectionCount > 0 ? statusBadge("open") : "—"}</td>
        </tr>`).join("")
    : emptyRow(9, "prod.plot.empty");

  $("#corrections-body").innerHTML = corrections.length
    ? corrections.map((correction) => `
        <tr data-detail="correction" data-id="${escapeHtml(correction.id)}" tabindex="0">
          <td>${statusBadge(correction.status)}</td>
          <td>${escapeHtml(scopeText(correction))}</td>
          <td>${escapeHtml(labelFor("prod.corr.category", correction.category))}</td>
          <td class="cell-message">${escapeHtml(correction.message)}</td>
          <td>${escapeHtml(t("prod.corr.openOf", { n: correction.openPlotCount, m: correction.plotCount }))}</td>
          <td>${escapeHtml(formatDateTime(correction.createdAt))}</td>
        </tr>`).join("")
    : emptyRow(6, "prod.corr.empty");
}

function validationRows(plot) {
  const v = plot.validation;
  const row = (checkState, text) =>
    `<div><span class="check ${checkState}">${CHECK_GLYPH[checkState]}</span><span>${escapeHtml(text)}</span></div>`;
  const eoText = { ok: t("prod.val.eo.ok"), fail: t("prod.val.eo.fail"), pending: t("plot.eoPending") };
  return [
    row(v.geofence.state, labelFor("prod.val.geofence", v.geofence.status)),
    row(v.area.state, v.area.state === "ok"
      ? t("prod.val.area.ok", { ha: formatNumber(v.area.storedHa, 2) })
      : t("prod.val.area.fail", { stored: formatNumber(v.area.storedHa, 2), computed: formatNumber(v.area.computedHa, 2) })),
    row(v.selfIntersection.state, v.selfIntersection.state === "ok"
      ? t("prod.val.self.ok") : t("plot.selfIntersection")),
    row(v.duplicate.state, v.duplicate.state === "ok"
      ? t("plot.noDuplicate") : t("prod.val.dup.fail", { n: v.duplicate.count })),
    row(v.eo.state, eoText[v.eo.state]),
  ].join("");
}

function renderPlotPane(plot) {
  const tone = plotTone(plot);
  const key = plot.centroid ? `${plot.centroid.lat.toFixed(5)}, ${plot.centroid.lng.toFixed(5)}` : plot.farmName;
  const requests = state.corrections.filter((item) => item.plots.some((entry) => entry.plotId === plot.id));
  const actions = (request, entry) => (canWrite() && entry.status === "open"
    ? `<div class="row-actions">
        <button type="button" class="secondary-button" data-correction-close data-request-id="${escapeHtml(request.id)}"
          data-plot-id="${escapeHtml(plot.id)}" data-status="resolved">${escapeHtml(t("prod.corr.resolve"))}</button>
        <button type="button" class="danger-button" data-correction-close data-request-id="${escapeHtml(request.id)}"
          data-plot-id="${escapeHtml(plot.id)}" data-status="cancelled">${escapeHtml(t("prod.corr.cancel"))}</button>
      </div>` : "");
  const requestRows = requests.map((request) => {
    const entry = request.plots.find((item) => item.plotId === plot.id);
    return `
        <tr>
          <td>${statusBadge(entry.status)}</td>
          <td>${escapeHtml(labelFor("prod.corr.category", request.category))}</td>
          <td class="cell-message">${escapeHtml(request.message)}${entry.status === "open" && entry.plotUpdated
            ? `<small class="plot-updated">${escapeHtml(t("prod.corr.plotUpdated"))}</small>` : ""}</td>
          <td><strong>${escapeHtml(scopeText(request))}</strong><small>${escapeHtml(request.requestedBy?.displayName ?? "—")}</small></td>
          <td>${escapeHtml(formatDateTime(request.createdAt))}</td>
          <td>${actions(request, entry)}</td>
        </tr>`;
  }).join("");
  const editing = state.edit?.plotId === plot.id ? state.edit : null;
  const shown = editing ? { ...plot, polygon: { type: "Polygon", coordinates: [editing.ring] } } : plot;
  const bbox = plotBbox(plot);
  const mapElement = $("#plot-map");
  const background = bbox && mapElement && state.mapComparison === "off" && state.mapProvider === "copernicus" && state.mapSatellite
    ? backgroundEntry(bbox, mapResolution(bbox, bbox, "#plot-map")) : null;
  if (bbox && !mapElement && state.mapComparison === "off" && state.mapProvider === "copernicus" && state.mapSatellite) requestAnimationFrame(redrawPlots);
  $("#plot-pane").innerHTML = `
    <div class="map-layout">
      <article class="map-card">
        <div class="map-placeholder${editing ? " is-editing" : ""}" id="plot-map" role="group"
          aria-label="${escapeHtml(t("prod.pv.mapOne", { name: plot.farmName }))}">
          <span class="terrain terrain-one"></span><span class="terrain terrain-two"></span>
          ${buildMapSvg([shown], {
            vertices: true, bbox, editing: Boolean(editing), ghost: editing?.original ?? null,
            background: background?.status === "ready" ? background : null,
          }, escapeHtml)}
          ${backgroundChip(background)}
          <div class="map-key"><i class="${tone}"></i> ${escapeHtml(key)}</div>
        </div>
      </article>
      <article class="panel">
        <p class="eyebrow">${escapeHtml(t("plot.validationResult"))}</p>
        <h3>${escapeHtml(plot.farmName)}</h3>
        <div class="validation-list">${validationRows(plot)}</div>
        ${canWrite() ? `<div class="stacked-actions">
          <button class="secondary-button" type="button" data-correction-plot="${escapeHtml(plot.id)}">
            <span>${escapeHtml(t("plot.requestCorrection"))}</span></button>
          ${editing ? "" : `<button class="secondary-button" type="button" data-plot-edit="${escapeHtml(plot.id)}">
            <span>${escapeHtml(t("prod.geo.edit"))}</span></button>`}</div>` : ""}
        ${editing ? editorPanel(editing) : ""}
      </article>
    </div>
    <article class="panel">
      <p class="eyebrow">${escapeHtml(t("prod.pv.facts"))}</p>
      <dl class="detail-list">${detailRows([
        [t("prod.plot.producer"), plot.producer],
        [t("prod.plot.supplier"), plot.supplierName],
        [t("prod.plot.area"), formatNumber(plot.areaHa, 4)],
        [t("prod.plot.geofence"), statusBadge(plot.geofenceStatus), true],
        [t("prod.plot.deforestationRisk"), deforestationRiskBadge(plot), true],
        [t("prod.plot.localResult"), statusBadge(plot.localGeofenceResult), true],
        [t("prod.plot.position"), plot.centroid ? key : ""],
        [t("prod.plot.captured"), formatDateTime(plot.capturedAt)],
        [t("prod.plot.revision"), String(plot.revision)],
        [t("prod.common.updated"), formatDateTime(plot.updatedAt)],
        [t("prod.common.id"), plot.id],
      ])}</dl>
    </article>
    ${versionsPanel(plot)}
    <article class="panel table-panel">
      <div class="panel-header table-heading"><h3>${escapeHtml(t("prod.corr.title"))}</h3></div>
      <table>
        <thead><tr>
          <th>${escapeHtml(t("prod.common.status"))}</th>
          <th>${escapeHtml(t("prod.corr.category"))}</th>
          <th>${escapeHtml(t("prod.corr.message"))}</th>
          <th>${escapeHtml(t("prod.corr.scope"))}</th>
          <th>${escapeHtml(t("prod.common.created"))}</th>
          <th></th>
        </tr></thead>
        <tbody>${requestRows || emptyRow(6, "prod.corr.emptyPlot")}</tbody>
      </table>
    </article>`;
  if (bbox && state.mapComparison !== "off") renderComparison($("#plot-map"), [plot], bbox);
  else if (state.mapProvider === "google") renderGoogleMap($("#plot-map"), [plot]);
  if (editing) updateEditorUi();
}

function renderShipments() {
  const summarizedProducts = (shipment) => {
    const names = (shipment.products || []).map((item) => item.name).filter(Boolean);
    if (names.length) return names.join(", ");
    return shipment.product || "—";
  };
  const totalQuantity = (shipment) => {
    const relationalTotal = (shipment.products || [])
      .reduce((sum, item) => sum + Number(item.quantityKg || 0), 0);
    return relationalTotal > 0 ? relationalTotal : Number(shipment.quantityKg || 0);
  };
  const partnerIcon = (shipment) => {
    const partners = shipment.partners || [];
    if (!partners.length) return "—";
    const label = t("prod.shipment.openPartners", { n: String(partners.length) });
    return `<button type="button" class="link-button shipment-partner-icon" data-partners="${shipment.id}" aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}">👥 ${escapeHtml(String(partners.length))}</button>`;
  };
  $("#shipments-body").innerHTML = state.shipments.length
    ? state.shipments.map((shipment) => `
        <tr data-detail="shipment" data-id="${escapeHtml(shipment.id)}" tabindex="0">
          <td><strong>${escapeHtml(shipment.reference)}</strong><small>${escapeHtml(formatDate(shipment.expectedArrival))}</small></td>
          <td>${escapeHtml(summarizedProducts(shipment))}</td>
          <td>${formatNumber(totalQuantity(shipment))} kg</td>
          <td>${escapeHtml(String(shipment.levels ?? (shipment.partners?.length ?? 0)))}</td>
          <td>${escapeHtml([shipment.originRegion, shipment.originCountry].filter(Boolean).join(", ") || "—")}</td>
          <td>${partnerIcon(shipment)}</td>
          <td>${statusBadge(shipment.status)}</td>
        </tr>`).join("")
    : emptyRow(7, "prod.shipment.empty");

  const productsBody = $("#shipment-products-body");
  if (productsBody) {
    productsBody.innerHTML = state.products.length
      ? state.products.map((product) => `
          <tr>
            <td><strong>${escapeHtml(productName(product))}</strong></td>
            <td>${escapeHtml(labelFor("prod.product.type", product.productType))}</td>
            <td>${escapeHtml(t(product.legalRequirement ? "prod.common.yes" : "prod.common.no"))}</td>
            <td>${product.weight == null ? "—" : `${formatNumber(product.weight)} kg`}</td>
            <td>${product.volume == null ? "—" : formatNumber(product.volume)}</td>
          </tr>`).join("")
      : emptyRow(5, "prod.shipment.empty");
  }

  const invoiceSummary = $("#shipment-invoice-summary");
  if (invoiceSummary) {
    if (!state.shipments.length) {
      invoiceSummary.textContent = t("prod.shipment.invoiceEmpty");
      return;
    }
    const shipmentCount = state.shipments.length;
    const quantityTotal = state.shipments.reduce((sum, shipment) => sum + totalQuantity(shipment), 0);
    invoiceSummary.textContent = t("prod.shipment.invoiceSummary", {
      n: formatNumber(shipmentCount, 0),
      total: formatNumber(quantityTotal, 2),
    });
  }
}

function renderRisk() {
  const { plots, documents, operations, reviews, openReviewCount } = state.dashboard;
  const compliant = plots.filter((plot) => ["inside", "approved"].includes(plot.geofenceStatus)).length;
  const completedDocuments = documents.filter((item) => item.status === "completed").length;
  const failedOperations = operations.filter((item) => item.status === "failed").length;
  const percent = (part, total) => (total ? `${Math.round((part / total) * 100)}%` : "—");
  const cards = [
    {
      label: t("prod.risk.geofence"), value: percent(compliant, plots.length),
      detail: t("prod.risk.geofenceDetail", { n: compliant, m: plots.length }),
      warning: plots.length > 0 && compliant < plots.length, goto: "plots",
    },
    {
      label: t("prod.risk.reviews"), value: formatNumber(openReviewCount, 0),
      detail: t("prod.risk.reviewsDetail", { n: openReviewCount }),
      warning: openReviewCount > 0, goto: "risk", scroll: "#reviews-panel",
    },
    {
      label: t("prod.risk.documents"), value: percent(completedDocuments, documents.length),
      detail: t("prod.risk.documentsDetail", { n: completedDocuments, m: documents.length }),
      warning: documents.length > 0 && completedDocuments < documents.length, goto: "dds",
    },
    {
      label: t("prod.risk.operations"), value: formatNumber(failedOperations, 0),
      detail: t("prod.risk.operationsDetail", { n: failedOperations, m: operations.length }),
      warning: failedOperations > 0, goto: "dds",
    },
  ];
  $("#risk-grid").innerHTML = cards.map((card) => `
    <button type="button" class="risk-card ${card.warning ? "warning" : ""}" data-goto="${card.goto}"${card.scroll ? ` data-scroll="${card.scroll}"` : ""}>
      <small>${escapeHtml(card.label)}</small>
      <strong>${escapeHtml(card.value)}</strong>
      <small>${escapeHtml(card.detail)}</small>
    </button>`).join("");
  $("#reviews-body").innerHTML = reviews.length
    ? reviews.map((review) => `
        <tr data-detail="review" data-id="${escapeHtml(review.id)}" tabindex="0">
          <td>${escapeHtml(labelFor("prod.review", review.type))}</td>
          <td><small>${escapeHtml(shortId(review.subjectId))}</small></td>
          <td>${escapeHtml(review.reason)}</td>
          <td>${statusBadge(review.status)}</td>
          <td>${escapeHtml(formatDateTime(review.createdAt))}</td>
        </tr>`).join("")
    : emptyRow(5, "prod.review.empty");
}

function renderDds() {
  const { operations, documents } = state.dashboard;
  $("#operations-body").innerHTML = operations.length
    ? operations.map((operation) => `
        <tr data-detail="operation" data-id="${escapeHtml(operation.id)}" tabindex="0">
          <td>${escapeHtml(labelFor("prod.kind", operation.kind))}</td>
          <td><small>${escapeHtml(shortId(operation.subjectId))}</small></td>
          <td>${statusBadge(operation.status)}</td>
          <td>${escapeHtml(operation.phase ?? "—")}</td>
          <td>${escapeHtml(formatDateTime(operation.updatedAt))}</td>
        </tr>`).join("")
    : emptyRow(5, "prod.op.empty");
  $("#documents-body").innerHTML = documents.length
    ? documents.map((file) => `
        <tr data-detail="document" data-id="${escapeHtml(file.id)}" tabindex="0">
          <td><strong>${escapeHtml(file.fileName)}</strong></td>
          <td>${escapeHtml(file.mimeType)}</td>
          <td>${formatNumber(file.byteSize / 1024, 1)} KB</td>
          <td>${statusBadge(file.status)}</td>
          <td>${escapeHtml(formatDateTime(file.createdAt))}</td>
        </tr>`).join("")
    : emptyRow(5, "prod.doc.empty");
}

function renderAll() {
  if (!state.dashboard) return;
  renderHeader();
  renderOverview();
  renderSuppliers();
  renderPlots();
  renderShipments();
  renderCharges();
  renderRisk();
  renderDds();
  accessManagement.render();
  registrationManagement.render();
  farmerManagement.render();
  applyTranslations(document, state.language);
  applyAccessVisibility();
}

/* ---------- details ---------- */

function detailRows(rows) {
  return rows.filter(Boolean).map(([label, value, isHtml]) =>
    `<div><dt>${escapeHtml(label)}</dt><dd>${isHtml ? value : escapeHtml(value || "—")}</dd></div>`).join("");
}

function buildDetail(kind, id) {
  const { dashboard } = state;
  if (kind === "supplier") {
    const s = dashboard.suppliers.find((item) => item.id === id);
    if (!s) return null;
    const address = [s.streetAddress, [s.postalCode, s.city].filter(Boolean).join(" "), s.countryCode]
      .filter(Boolean).join(", ");
    return {
      eyebrow: t("prod.detail.supplier"), title: s.name,
      rows: [
        [t("prod.f.tradingName"), s.tradingName],
        [t("prod.common.type"), s.type],
        [t("prod.f.registrationNumber"), s.registrationNumber],
        [t("prod.f.taxId"), s.taxId],
        [t("prod.f.region"), s.region],
        [t("prod.f.address"), address],
        [t("prod.f.contactName"), s.contactName],
        [t("prod.f.email"), s.contactEmail],
        [t("prod.f.phone"), s.contactPhone],
        [t("prod.f.website"), s.website],
        [t("supplier.producers"), formatNumber(s.producerCount, 0)],
        [t("supplier.plots"), formatNumber(s.plotCount, 0)],
        [t("prod.plot.revision"), String(s.revision)],
        [t("prod.common.created"), formatDateTime(s.createdAt)],
        [t("prod.common.updated"), formatDateTime(s.updatedAt)],
        [t("prod.common.id"), s.id],
      ],
    };
  }
  if (kind === "correction") {
    const c = state.corrections.find((item) => item.id === id);
    if (!c) return null;
    const plotList = `<ul class="plain-list">${c.plots.map((entry) => {
      const plot = state.plots.find((item) => item.id === entry.plotId);
      return `<li><button type="button" class="link-button" data-plot-tab="${escapeHtml(entry.plotId)}">${escapeHtml(plot?.farmName ?? shortId(entry.plotId))}</button>
        ${statusBadge(entry.status)}</li>`;
    }).join("")}</ul>`;
    const open = canWrite() && c.status === "open";
    return {
      eyebrow: t("prod.detail.correction"), title: scopeText(c),
      rows: [
        [t("prod.common.status"), statusBadge(c.status), true],
        [t("prod.corr.category"), labelFor("prod.corr.category", c.category)],
        [t("prod.corr.message"), c.message],
        [t("prod.corr.plots"), plotList, true],
        [t("prod.corr.requestedBy"), c.requestedBy?.displayName],
        [t("prod.common.created"), formatDateTime(c.createdAt)],
        c.resolvedAt && [t("prod.corr.resolvedBy"), c.resolvedBy],
        c.resolvedAt && [t("prod.corr.resolvedAt"), formatDateTime(c.resolvedAt)],
        c.resolutionNote && [t("prod.review.note"), c.resolutionNote],
        [t("prod.common.id"), c.id],
      ],
      actions: [
        open && { action: "resolve-correction", label: t("prod.corr.resolve"), className: "secondary-button" },
        open && { action: "cancel-correction", label: t("prod.corr.cancel"), className: "danger-button" },
      ],
    };
  }
  if (kind === "shipment") {
    const s = state.shipments.find((item) => item.id === id);
    if (!s) return null;
    const products = (s.products || [])
      .map((item) => `${item.name}: ${formatNumber(Number(item.quantityKg || 0))} kg`)
      .join(" · ");
    const partners = (s.partners || [])
      .map((partner) => `${partner.position} von ${partner.total} · ${partner.name} (${partnerLabel(partner.type)})`)
      .join(" · ");
    const partnerNames = (s.partners || [])
      .map((item) => `${item.name} (${partnerLabel(item.type)})`)
      .join(", ");
    return {
      eyebrow: t("prod.detail.shipment"), title: s.reference,
      rows: [
        [t("prod.common.status"), statusBadge(s.status), true],
        [t("prod.shipment.product"), products || s.product],
        [t("prod.shipment.hsCode"), s.hsCode],
        [t("shipment.quantity"), `${formatNumber(s.quantityKg)} kg`],
        [t("shipment.origin"), [s.originRegion, s.originCountry].filter(Boolean).join(", ")],
        [t("prod.shipment.customer"), s.customerName || "—"],
        [t("prod.shipment.partners"), partnerNames || partners || "—"],
        [t("prod.shipment.levels"), String(s.levels ?? (s.partners?.length ?? 0))],
        [t("prod.shipment.destination"), s.destination],
        [t("prod.shipment.expectedArrival"), formatDate(s.expectedArrival)],
        [t("prod.shipment.notes"), s.notes],
        [t("prod.common.created"), formatDateTime(s.createdAt)],
        [t("prod.common.updated"), formatDateTime(s.updatedAt)],
        [t("prod.common.id"), s.id],
      ],
      actions: [
        canWrite("shipments") && { action: "edit-shipment", label: t("prod.common.edit"), className: "secondary-button" },
        canDelete() && { action: "delete-shipment", label: t("prod.common.delete"), className: "danger-button" },
      ],
    };
  }
  if (kind === "review") {
    const r = dashboard.reviews.find((item) => item.id === id);
    if (!r) return null;
    return {
      eyebrow: t("prod.detail.review"), title: `${labelFor("prod.review", r.type)} · ${shortId(r.subjectId)}`,
      rows: [
        [t("prod.common.status"), statusBadge(r.status), true],
        [t("prod.review.reason"), r.reason],
        [t("prod.review.note"), r.reviewNote],
        [t("prod.common.created"), formatDateTime(r.createdAt)],
        [t("prod.review.reviewedAt"), formatDateTime(r.reviewedAt)],
        [t("prod.review.subject"), r.subjectId],
        [t("prod.common.id"), r.id],
      ],
    };
  }
  if (kind === "operation") {
    const o = dashboard.operations.find((item) => item.id === id);
    if (!o) return null;
    return {
      eyebrow: t("prod.detail.operation"), title: labelFor("prod.kind", o.kind),
      rows: [
        [t("prod.common.status"), statusBadge(o.status), true],
        [t("prod.op.phase"), o.phase],
        [t("prod.op.message"), o.message],
        [t("prod.op.externalReference"), o.externalReference],
        [t("prod.op.subject"), o.subjectId],
        [t("prod.common.created"), formatDateTime(o.createdAt)],
        [t("prod.common.updated"), formatDateTime(o.updatedAt)],
        [t("prod.common.id"), o.id],
      ],
    };
  }
  if (kind === "document") {
    const d = dashboard.documents.find((item) => item.id === id);
    if (!d) return null;
    return {
      eyebrow: t("prod.detail.document"), title: d.fileName,
      rows: [
        [t("prod.common.status"), statusBadge(d.status), true],
        [t("prod.common.type"), d.mimeType],
        [t("prod.doc.size"), `${formatNumber(d.byteSize / 1024, 1)} KB`],
        [t("prod.doc.sha256"), d.sha256],
        [t("prod.common.created"), formatDateTime(d.createdAt)],
        [t("prod.common.updated"), formatDateTime(d.updatedAt)],
        [t("prod.common.id"), d.id],
      ],
    };
  }
  return null;
}

let openDetailRef = null;
function openDetail(kind, id) {
  const operation = kind === "operation" ? state.dashboard?.operations?.find((item) => item.id === id) : null;
  const section = operation?.kind === "satellite" ? "plots" : DETAIL_VIEW[kind];
  if (!canRead(section)) { showToast(t("prod.access.denied")); return; }
  const detail = buildDetail(kind, id);
  if (!detail) return;
  openDetailRef = { kind, id };
  showView(section);
  $("#detail-eyebrow").textContent = detail.eyebrow;
  $("#detail-title").textContent = detail.title;
  $("#detail-body").innerHTML = detailRows(detail.rows);
  const actions = (detail.actions ?? []).filter(Boolean).map((item) =>
    `<button type="button" class="${item.className}" data-action="${item.action}">${escapeHtml(item.label)}</button>`);
  actions.push(`<button type="button" class="primary-button" data-dialog-close>${escapeHtml(t("prod.common.close"))}</button>`);
  $("#detail-actions").innerHTML = actions.join("");
  const dialog = $("#detail-dialog");
  if (!dialog.open) dialog.showModal();
}

function openOrganization() {
  const org = state.organization;
  if (!org) return;
  $("#org-title").textContent = org.name;
  const tile = (labelKey, value, goto) => `
    <${goto ? `a href="#${goto}" data-goto="${goto}"` : "div"} class="metric-card">
      <span class="metric-label">${escapeHtml(t(labelKey))}</span>
      <strong>${formatNumber(value, 0)}</strong>
    </${goto ? "a" : "div"}>`;
  const enabled = (flag) => escapeHtml(t(flag ? "prod.orgDetail.enabled" : "prod.orgDetail.disabled"));
  const switcher = state.user.role === "system_admin" && state.organizations.length > 1
    ? `<label class="org-switch"><span>${escapeHtml(t("prod.orgDetail.switch"))}</span>
        <select id="org-switch">${state.organizations.map((item) =>
          `<option value="${escapeHtml(item.id)}"${item.id === org.id ? " selected" : ""}>${escapeHtml(item.name)}</option>`).join("")}</select></label>`
    : "";
  $("#org-body").innerHTML = `
    <dl class="detail-list">${detailRows([
      [t("prod.orgDetail.slug"), org.slug],
      [t("prod.common.status"), `<span class="badge ${org.active ? "success" : "danger"}">${escapeHtml(t(org.active ? "prod.orgDetail.active" : "prod.orgDetail.inactive"))}</span>`, true],
      [t("prod.common.created"), formatDateTime(org.createdAt)],
      [t("prod.common.updated"), formatDateTime(org.updatedAt)],
      [t("prod.common.id"), org.id],
    ])}</dl>
    <div class="org-tiles">
      ${tile("prod.orgDetail.users", org.counts.users)}
      ${tile("prod.metric.suppliers", org.counts.suppliers, "suppliers")}
      ${tile("prod.metric.plots", org.counts.plots, "plots")}
      ${tile("prod.metric.shipments", org.counts.shipments, "shipments")}
      ${tile("prod.metric.documents", org.counts.documents, "dds")}
      ${tile("prod.op.title", org.counts.operations, "dds")}
    </div>
    ${org.config ? `<h3 class="dialog-subtitle">${escapeHtml(t("prod.orgDetail.config"))}</h3>
      <dl class="detail-list">${detailRows([
        [t("prod.orgDetail.satellite"), enabled(org.config.satelliteEnabled), true],
        [t("prod.orgDetail.evidencePack"), enabled(org.config.evidencePackEnabled), true],
        [t("prod.orgDetail.euMode"), org.config.euMode],
      ])}</dl>` : ""}
    ${org.members.length ? `<h3 class="dialog-subtitle">${escapeHtml(t("prod.orgDetail.members"))}</h3>
      <ul class="member-list">${org.members.map((member) => `
        <li><div><strong>${escapeHtml(member.displayName)}</strong><small>${escapeHtml(member.email)}</small></div>
        <span class="badge ${member.active ? "neutral" : "danger"}">${escapeHtml(labelFor("prod.role", member.role))}</span></li>`).join("")}</ul>` : ""}
    ${switcher}`;
  $("#org-switch")?.addEventListener("change", async (event) => {
    registrationManagement.invalidate();
    state.organizationId = event.target.value;
    sessionStorage.setItem("selectedOrganizationId", state.organizationId);
    try {
      await reloadData();
      await registrationManagement.load();
      renderAll();
      $("#org-dialog").close();
    } catch (error) {
      showToast(describeError(error, "prod.common.loadFailed"));
    }
  });
  const dialog = $("#org-dialog");
  if (!dialog.open) dialog.showModal();
}

/* ---------- shipments ---------- */

function openShipmentForm(shipment = null) {
  const createProductRow = (item = null) => {
    const options = state.products.map((product) =>
      `<option value="${escapeHtml(product.id)}">${escapeHtml(productName(product))}</option>`).join("");
    const row = document.createElement("div");
    row.className = "form-grid shipment-product-row";
    row.dataset.productRow = "true";
    row.innerHTML = `
      <label>${escapeHtml(t("prod.shipment.product"))}
        <select name="productId" required>
          <option value="">${escapeHtml(t("prod.common.select"))}</option>
          ${options}
        </select>
      </label>
      <label>${escapeHtml(t("shipment.quantity"))}
        <input type="number" step="0.01" min="0.01" name="productQuantityKg" required>
      </label>
      <div class="form-actions"><button type="button" class="secondary-button" data-remove-product>${escapeHtml(t("prod.common.delete"))}</button></div>`;
    if (item) {
      row.querySelector('[name="productId"]').value = item.productId || "";
      row.querySelector('[name="productQuantityKg"]').value = String(item.quantityKg ?? "");
    }
    return row;
  };
  state.editingShipmentId = shipment?.id ?? null;
  const form = $("#shipment-form");
  form.reset();
  $("#shipment-dialog-title").textContent = t(shipment ? "prod.shipment.editTitle" : "prod.shipment.createTitle");
  const customers = state.dashboard.suppliers.filter((supplier) => normalizePartnerType(supplier.type) === "C");
  $("#shipment-customer").innerHTML =
    `<option value="">${escapeHtml(t("prod.common.select"))}</option>` +
    customers.map((customer) =>
      `<option value="${escapeHtml(customer.id)}">${escapeHtml(customer.name)}</option>`).join("");
  const suppliers = state.dashboard.suppliers.filter((supplier) => normalizePartnerType(supplier.type) === "D");
  shipmentPartnerSelectorState.partners = suppliers;
  shipmentPartnerSelectorState.selectedIds = new Set();
  shipmentPartnerSelectorState.visibleFieldKeys = loadShipmentPartnerFieldProfile();
  shipmentPartnerSelectorState.query = "";
  $("#shipment-suppliers").innerHTML = suppliers.map((supplier) =>
    `<option value="${escapeHtml(supplier.id)}">${escapeHtml(supplier.name)}</option>`).join("");
  $("#shipment-status").innerHTML = SHIPMENT_STATUSES.map((status) =>
    `<option value="${status}">${escapeHtml(labelFor("prod.status", status))}</option>`).join("");
  const rowsContainer = $("#shipment-product-rows");
  rowsContainer.innerHTML = "";
  if (shipment) {
    const values = {
      reference: shipment.reference,
      hsCode: shipment.hsCode,
      customerId: shipment.customerId ?? "",
      originCountry: shipment.originCountry,
      originRegion: shipment.originRegion,
      destination: shipment.destination,
      status: shipment.status,
      expectedArrival: shipment.expectedArrival ?? "",
      notes: shipment.notes,
    };
    for (const [name, value] of Object.entries(values)) form.elements[name].value = value;
    shipmentPartnerSelectorState.selectedIds = new Set(shipment.supplierIds ?? []);
    (shipment.products || []).forEach((product) => rowsContainer.append(createProductRow(product)));
  }
  syncShipmentSuppliersSelect();
  renderShipmentPartnerSelector();
  if (!rowsContainer.children.length) rowsContainer.append(createProductRow());
  $("#shipment-form-status").textContent = "";
  $$("dialog[open]").forEach((dialog) => dialog.close());
  $("#shipment-dialog").showModal();
}

$("#shipment-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const data = new FormData(form);
  const products = [...$$("[data-product-row]", $("#shipment-product-rows"))]
    .map((row) => ({
      productId: String(row.querySelector('[name="productId"]').value || "").trim(),
      quantityKg: Number(row.querySelector('[name="productQuantityKg"]').value),
    }))
    .filter((item) => item.productId && Number.isFinite(item.quantityKg) && item.quantityKg > 0);
  const supplierIds = [...shipmentPartnerSelectorState.selectedIds];
  const payload = {
    reference: String(data.get("reference")).trim(),
    hsCode: String(data.get("hsCode")).trim(),
    customerId: String(data.get("customerId") || "").trim(),
    supplierIds,
    products,
    originCountry: String(data.get("originCountry")).trim(),
    originRegion: String(data.get("originRegion")).trim(),
    destination: String(data.get("destination")).trim(),
    status: data.get("status"),
    expectedArrival: data.get("expectedArrival") || null,
    notes: String(data.get("notes")).trim(),
  };
  const status = $("#shipment-form-status");
  if (!payload.customerId || !payload.supplierIds.length || !payload.products.length) {
    status.textContent = t("prod.common.required");
    return;
  }
  if (payload.supplierIds.length > SHIPMENT_PARTNER_SELECTION_LIMIT) {
    status.textContent = t("prod.shipment.partnerLimit", { n: String(SHIPMENT_PARTNER_SELECTION_LIMIT) });
    return;
  }
  const submit = form.querySelector('[type="submit"]');
  const editing = state.editingShipmentId;
  submit.disabled = true;
  status.textContent = t("prod.shipment.saving");
  try {
    await api(editing ? `/api/v1/shipments/${editing}` : "/api/v1/shipments", {
      method: editing ? "PATCH" : "POST", body: payload,
    });
    $("#shipment-dialog").close();
    await refreshWorkspace();
    showToast(t(editing ? "prod.shipment.saved" : "prod.shipment.created"));
  } catch (error) {
    if (error.status === 401) return showLogin();
    status.textContent = describeError(error, "prod.shipment.saveFailed");
  } finally {
    submit.disabled = false;
  }
});

$("#confirm-delete").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  const status = $("#confirm-status");
  button.disabled = true;
  status.textContent = "";
  try {
    await api(`/api/v1/shipments/${state.deletingShipmentId}`, { method: "DELETE" });
    $("#confirm-dialog").close();
    await refreshWorkspace();
    showToast(t("prod.shipment.deleted"));
  } catch (error) {
    if (error.status === 401) return showLogin();
    status.textContent = describeError(error, "prod.shipment.deleteFailed");
  } finally {
    button.disabled = false;
  }
});

function confirmShipmentDelete(shipment) {
  state.deletingShipmentId = shipment.id;
  $("#confirm-text").textContent = t("prod.shipment.deleteText", { ref: shipment.reference });
  $("#confirm-status").textContent = "";
  $$("dialog[open]").forEach((dialog) => dialog.close());
  $("#confirm-dialog").showModal();
}

function openShipmentPartners(shipmentId) {
  const shipment = state.shipments.find((item) => item.id === shipmentId);
  if (!shipment) return;
  const partners = shipment.partners || [];
  $("#shipment-partners-title").textContent = t("prod.shipment.partners");
  const eyebrow = $("#shipment-partners-eyebrow");
  if (eyebrow) eyebrow.textContent = t("prod.shipment.levels");
  $("#shipment-partners-body").innerHTML = partners.length
    ? partners.map((partner) => `
      <li><strong>${escapeHtml(partnerLevelText(partner))}</strong> · ${escapeHtml(partner.name)} · ${escapeHtml(partnerLabel(partner.type))}</li>`).join("")
    : `<li>${escapeHtml("—")}</li>`;
  $$("dialog[open]").forEach((dialog) => dialog.close());
  $("#shipment-partners-dialog").showModal();
}

function syncShipmentSuppliersSelect() {
  const options = [...$("#shipment-suppliers").options];
  options.forEach((option) => { option.selected = shipmentPartnerSelectorState.selectedIds.has(option.value); });
}

function renderShipmentPartnerSelector() {
  const query = shipmentPartnerSelectorState.query.trim().toLowerCase();
  const visibleFields = SHIPMENT_PARTNER_FIELD_DEFINITIONS
    .filter((definition) => shipmentPartnerSelectorState.visibleFieldKeys.has(definition.key));
  const filteredPartners = shipmentPartnerSelectorState.partners.filter((partner) => {
    if (!query) return true;
    return shipmentPartnerSearchText(partner).includes(query);
  });
  const fieldContainer = $("#shipment-partner-field-options");
  if (fieldContainer) {
    fieldContainer.innerHTML = SHIPMENT_PARTNER_FIELD_DEFINITIONS.map((definition) => `
      <label class="partner-field-option">
        <input type="checkbox" value="${escapeHtml(definition.key)}"${shipmentPartnerSelectorState.visibleFieldKeys.has(definition.key) ? " checked" : ""}>
        <span>${escapeHtml(shipmentPartnerFieldLabel(definition))}</span>
      </label>`).join("");
  }
  const selectedCount = shipmentPartnerSelectorState.selectedIds.size;
  const summary = $("#shipment-partner-summary");
  if (summary) {
    summary.textContent = t("prod.shipment.partnerSummary", {
      selected: String(selectedCount),
      total: String(SHIPMENT_PARTNER_SELECTION_LIMIT),
    });
  }
  $("#shipment-partner-list").innerHTML = filteredPartners.length
    ? filteredPartners.map((partner) => {
      const selected = shipmentPartnerSelectorState.selectedIds.has(partner.id);
      const disableUnchecked = !selected && selectedCount >= SHIPMENT_PARTNER_SELECTION_LIMIT;
      const details = visibleFields
        .filter((definition) => definition.key !== "name")
        .map((definition) => {
          const value = shipmentPartnerFieldValue(definition, partner);
          if (value === "—") return null;
          return `<span><strong>${escapeHtml(shipmentPartnerFieldLabel(definition))}:</strong> ${escapeHtml(value)}</span>`;
        })
        .filter(Boolean)
        .join(" · ");
      return `
        <label class="partner-option">
          <input type="checkbox" data-partner-id="${escapeHtml(partner.id)}"${selected ? " checked" : ""}${disableUnchecked ? " disabled" : ""}>
          <div>
            <strong>${escapeHtml(partner.name || "—")}</strong>
            <small>${details || escapeHtml(partnerLabel(partner.type))}</small>
          </div>
        </label>`;
    }).join("")
    : `<p class="muted">${escapeHtml(t("prod.shipment.partnerNoMatch"))}</p>`;
  syncShipmentSuppliersSelect();
}

$("#new-shipment-button").addEventListener("click", () => openShipmentForm());
$("#shipment-add-product").addEventListener("click", () => {
  const rowsContainer = $("#shipment-product-rows");
  const options = state.products.map((product) =>
    `<option value="${escapeHtml(product.id)}">${escapeHtml(productName(product))}</option>`).join("");
  const row = document.createElement("div");
  row.className = "form-grid shipment-product-row";
  row.dataset.productRow = "true";
  row.innerHTML = `
    <label>${escapeHtml(t("prod.shipment.product"))}
      <select name="productId" required>
        <option value="">${escapeHtml(t("prod.common.select"))}</option>
        ${options}
      </select>
    </label>
    <label>${escapeHtml(t("shipment.quantity"))}
      <input type="number" step="0.01" min="0.01" name="productQuantityKg" required>
    </label>
    <div class="form-actions"><button type="button" class="secondary-button" data-remove-product>${escapeHtml(t("prod.common.delete"))}</button></div>`;
  rowsContainer.append(row);
});
$("#shipment-product-rows").addEventListener("click", (event) => {
  const button = event.target.closest("[data-remove-product]");
  if (!button) return;
  const rows = $$("[data-product-row]", $("#shipment-product-rows"));
  if (rows.length <= 1) return;
  button.closest("[data-product-row]")?.remove();
});
$("#shipment-partner-search")?.addEventListener("input", (event) => {
  shipmentPartnerSelectorState.query = String(event.target.value || "");
  renderShipmentPartnerSelector();
});
$("#shipment-partner-field-options")?.addEventListener("change", (event) => {
  const target = event.target.closest("input[type='checkbox'][value]");
  if (!target) return;
  if (target.checked) shipmentPartnerSelectorState.visibleFieldKeys.add(target.value);
  else shipmentPartnerSelectorState.visibleFieldKeys.delete(target.value);
  if (!shipmentPartnerSelectorState.visibleFieldKeys.size) {
    shipmentPartnerSelectorState.visibleFieldKeys.add(SHIPMENT_PARTNER_DEFAULT_FIELDS[0]);
  }
  renderShipmentPartnerSelector();
});
$("#shipment-partner-save-profile")?.addEventListener("click", () => {
  saveShipmentPartnerFieldProfile();
  showToast(t("prod.shipment.partnerProfileSaved"));
});
$("#shipment-partner-toggle-fields")?.addEventListener("click", () => {
  const panel = $("#shipment-partner-field-panel");
  if (!panel) return;
  panel.hidden = !panel.hidden;
});
$("#shipment-partner-list")?.addEventListener("change", (event) => {
  const input = event.target.closest("input[data-partner-id]");
  if (!input) return;
  const partnerId = input.dataset.partnerId;
  if (!partnerId) return;
  if (input.checked) shipmentPartnerSelectorState.selectedIds.add(partnerId);
  else shipmentPartnerSelectorState.selectedIds.delete(partnerId);
  if (shipmentPartnerSelectorState.selectedIds.size > SHIPMENT_PARTNER_SELECTION_LIMIT) {
    shipmentPartnerSelectorState.selectedIds.delete(partnerId);
  }
  renderShipmentPartnerSelector();
});
$("#shipment-partners-close")?.addEventListener("click", () => $("#shipment-partners-dialog").close());

$("#detail-actions").addEventListener("click", (event) => {
  const action = event.target.closest("[data-action]")?.dataset.action;
  if (!action || !openDetailRef) return;
  if (openDetailRef.kind === "correction") {
    if (action === "resolve-correction") closeCorrection(openDetailRef.id, "resolved");
    if (action === "cancel-correction") closeCorrection(openDetailRef.id, "cancelled");
    return;
  }
  const shipment = openDetailRef.kind === "shipment"
    ? state.shipments.find((item) => item.id === openDetailRef.id)
    : null;
  if (!shipment) return;
  if (action === "edit-shipment") openShipmentForm(shipment);
  if (action === "delete-shipment") confirmShipmentDelete(shipment);
});

/* ---------- plot corrections ---------- */

async function closeCorrection(requestId, status, plotId = null) {
  const path = `/api/v1/plot-corrections/${requestId}${plotId ? `/plots/${plotId}` : ""}`;
  try {
    await api(path, { method: "PATCH", body: { status } });
    $$("dialog[open]").forEach((dialog) => dialog.close());
    await refreshWorkspace();
    showToast(status === "resolved" ? t("prod.corr.resolved") : t("prod.corr.cancelled"));
  } catch (error) {
    if (error.status === 401) return showLogin();
    showToast(describeError(error, "prod.corr.closeFailed"));
  }
}

const correctionForm = $("#correction-form");

function correctionAffectedCount() {
  const scope = $("#correction-scope").value;
  if (scope === "all") return state.plots.length;
  if (scope === "plot") return $("#correction-plot").value ? 1 : 0;
  return plotsInGroup(state.plots, $("#correction-grouptype").value, $("#correction-group").value).length;
}

function updateCorrectionForm({ refillGroups = false } = {}) {
  const scope = $("#correction-scope").value;
  if (refillGroups) {
    const groups = groupOptions(state.plots, $("#correction-grouptype").value);
    $("#correction-group").innerHTML = groups.length
      ? groups.map((group) =>
        `<option value="${escapeHtml(group.key)}">${escapeHtml(`${group.label} (${group.count})`)}</option>`).join("")
      : `<option value="">${escapeHtml(t("prod.corr.noGroups"))}</option>`;
  }
  $("#correction-plot-field").hidden = scope !== "plot";
  $("#correction-grouptype-field").hidden = scope !== "group";
  $("#correction-group-field").hidden = scope !== "group";
  $("#correction-affects").textContent = t("prod.corr.affects", { n: formatNumber(correctionAffectedCount(), 0) });
}

function openCorrectionForm(scope = "all", plotId = null) {
  if (!canWrite() || !state.plots.length) return;
  correctionForm.reset();
  const options = (values, labelOf) =>
    values.map((value) => `<option value="${escapeHtml(value)}">${escapeHtml(labelOf(value))}</option>`).join("");
  $("#correction-scope").innerHTML = options(CORRECTION_SCOPES, (value) => labelFor("prod.corr.scope", value));
  $("#correction-grouptype").innerHTML = options(CORRECTION_GROUP_TYPES, (value) => labelFor("prod.corr.group", value));
  $("#correction-category").innerHTML = options(CORRECTION_CATEGORIES, (value) => labelFor("prod.corr.category", value));
  $("#correction-plot").innerHTML = state.plots.map((plot) =>
    `<option value="${escapeHtml(plot.id)}">${escapeHtml(`${plot.farmName} · ${plot.producer}`)}</option>`).join("");
  $("#correction-scope").value = scope;
  if (plotId) $("#correction-plot").value = plotId;
  if (scope === "group") {
    const supplierGroups = groupOptions(state.plots, "supplier").length;
    $("#correction-grouptype").value = supplierGroups ? "supplier" : "producer";
  }
  $("#correction-form-status").textContent = "";
  updateCorrectionForm({ refillGroups: true });
  $$("dialog[open]").forEach((dialog) => dialog.close());
  $("#correction-dialog").showModal();
}

$("#correction-scope").addEventListener("change", () => updateCorrectionForm());
$("#correction-plot").addEventListener("change", () => updateCorrectionForm());
$("#correction-group").addEventListener("change", () => updateCorrectionForm());
$("#correction-grouptype").addEventListener("change", () => updateCorrectionForm({ refillGroups: true }));
$("#request-all-button").addEventListener("click", () => openCorrectionForm("all"));
$("#request-group-button").addEventListener("click", () => openCorrectionForm("group"));
$("#show-polygons-button").addEventListener("click", () => {
  const plots = plotsForPolygonView(state.plots, state.selectedPlotIds);
  if (plots.length) selectPlotTab(plots.length === 1 ? plots[0].id : "selection");
});
$("#plot-map-provider").addEventListener("change", (event) => {
  const provider = event.target.value;
  if (state.edit?.saving || (provider === "google" && !discardEdit())) {
    event.target.value = state.mapProvider;
    return;
  }
  state.mapProvider = provider;
  renderPlots();
});
$("#plot-map-satellite").addEventListener("change", (event) => {
  state.mapSatellite = event.target.checked;
  renderPlots();
});
$("#plot-map-comparison").addEventListener("change", (event) => {
  const mode = event.target.value;
  if (!state.comparisonConfig?.enabled || state.edit?.saving || (mode !== "off" && !discardEdit())) {
    event.target.value = state.mapComparison;
    return;
  }
  state.mapComparison = mode;
  if (mode !== "off") state.mapSatellite = true;
  renderPlots();
});
$("#plot-comparison-retry").addEventListener("click", () => { void loadComparisonConfig(); renderPlots(); });
$("#plot-comparison-position input").addEventListener("input", (event) => {
  state.comparisonPosition = Number(event.target.value);
  for (const map of [$("#plots-map"), $("#plot-map")].filter(Boolean)) {
    map.style.setProperty("--comparison-position", `${state.comparisonPosition}%`);
  }
  googlePlotMap.setSwipe(state.comparisonPosition);
});
$("#plots-body").addEventListener("change", (event) => {
  const checkbox = event.target.closest("[data-plot-select]");
  if (!checkbox) return;
  if (checkbox.checked) state.selectedPlotIds.add(checkbox.dataset.plotSelect);
  else state.selectedPlotIds.delete(checkbox.dataset.plotSelect);
});

$("#polygon-audit-upload")?.addEventListener("change", (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  event.target.value = "";
  void (async () => {
    try {
      await addPolygonFromFile(file);
      state.polygonAudit.statusKey = "prod.polygonAudit.uploaded";
      state.polygonAudit.statusMessage = t("prod.polygonAudit.uploaded");
    } catch (error) {
      state.polygonAudit.statusKey = "";
      state.polygonAudit.statusMessage = error.message || t("prod.polygonAudit.invalid");
    }
    renderPolygonAuditPanel();
  })();
});

$("#polygon-audit-layer-select")?.addEventListener("change", (event) => {
  state.polygonAudit.evidenceLayer = event.target.value || "all";
});

correctionForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const data = new FormData(correctionForm);
  const scope = String(data.get("scope"));
  const body = { scope, category: data.get("category"), message: String(data.get("message")).trim() };
  if (scope === "plot") body.plotId = data.get("plotId");
  if (scope === "group") {
    body.groupType = data.get("groupType");
    body.groupKey = data.get("groupKey");
  }
  const status = $("#correction-form-status");
  const submit = correctionForm.querySelector('[type="submit"]');
  submit.disabled = true;
  status.textContent = t("prod.corr.sending");
  try {
    const created = await api("/api/v1/plot-corrections", { method: "POST", body });
    $("#correction-dialog").close();
    await refreshWorkspace();
    showToast(t("prod.corr.created", { n: created.plotCount }));
  } catch (error) {
    if (error.status === 401) return showLogin();
    status.textContent = describeError(error, "prod.corr.createFailed");
  } finally {
    submit.disabled = false;
  }
});

/* ---------- supplier invitation ---------- */

$("#invite-supplier-button").addEventListener("click", () => {
  $("#invite-supplier-status").textContent = "";
  $("#invite-supplier-dialog").showModal();
});

$("#invite-supplier-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const data = new FormData(form);
  const status = $("#invite-supplier-status");
  const submit = form.querySelector('[type="submit"]');
  submit.disabled = true;
  status.textContent = t("supplier.inviteSending");
  try {
    await api("/api/v1/supplier-invitations", {
      method: "POST",
      body: {
        legalName: String(data.get("name")).trim(),
        email: String(data.get("email")).trim(),
        ...(state.organizationId ? { organizationId: state.organizationId } : {}),
      },
    });
    $("#invite-supplier-dialog").close();
    form.reset();
    showToast(t("supplier.inviteSuccess"));
  } catch (error) {
    status.textContent = describeError(error, "supplier.inviteFailed");
  } finally {
    submit.disabled = false;
  }
});

/* ---------- navigation and chrome ---------- */

function showView(viewId) {
  const views = $$(".view");
  const permitted = views.filter((view) => canRead(view.id));
  const selected = permitted.find((view) => view.id === viewId) ?? permitted[0];
  views.forEach((view) => view.classList.toggle("active", view === selected));
  $$(".nav-link").forEach((link) => link.classList.toggle("active", link.dataset.view === selected?.id));
  pageTitle.textContent = selected ? translate(state.language, selected.dataset.titleKey) : t("prod.access.denied");
}

function applyAccessVisibility() {
  $$("[data-view], [data-goto]").forEach((element) => {
    const section = element.dataset.view ?? element.dataset.goto;
    element.hidden = !canRead(section);
  });
  $$(".view").forEach((view) => { view.hidden = !canRead(view.id); });
  syncNavFoldersVisibility();
}

function setNavFolderExpanded(folder, expanded) {
  const toggle = $(".nav-folder-toggle", folder);
  const content = $(".nav-folder-content", folder);
  if (!toggle || !content) return;
  toggle.setAttribute("aria-expanded", String(expanded));
  content.hidden = !expanded;
}

function setupNavFolders() {
  $$("[data-nav-folder]").forEach((folder, index) => {
    const toggle = $(".nav-folder-toggle", folder);
    const content = $(".nav-folder-content", folder);
    if (!toggle || !content) return;
    if (!content.id) content.id = `nav-folder-${index + 1}`;
    toggle.setAttribute("aria-controls", content.id);
    setNavFolderExpanded(folder, false);
  });
}

function syncNavFoldersVisibility() {
  $$("[data-nav-folder]").forEach((folder) => {
    const content = $(".nav-folder-content", folder);
    if (!content) return;
    const hasVisibleEntry = !!content.querySelector(".nav-link:not([hidden]), .nav-link-button:not([hidden]), [data-account-action]:not([hidden]), #org-nav-dynamic > *:not([hidden]), [data-nav-folder]:not([hidden])");
    folder.hidden = !hasVisibleEntry;
    if (!hasVisibleEntry) setNavFolderExpanded(folder, false);
  });
}

function goTo(viewId, scrollSelector) {
  $$("dialog[open]").forEach((dialog) => dialog.close());
  history.replaceState(null, "", `#${viewId}`);
  showView(viewId);
  if (scrollSelector) $(scrollSelector)?.scrollIntoView({ behavior: "smooth", block: "start" });
  else window.scrollTo({ top: 0 });
}

function setLanguage(language) {
  if (!SUPPORTED_LANGUAGES.includes(language)) return;
  state.language = language;
  localStorage.setItem("sctracker.language", language);
  document.documentElement.lang = language;
  applyTranslations(document, language);
  renderAll();
  showView(location.hash.slice(1) || "overview");
  $$("[data-language]").forEach((button) => {
    const active = button.dataset.language === language;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  });
  if (openDetailRef && $("#detail-dialog").open) openDetail(openDetailRef.kind, openDetailRef.id);
}

function setLayout(layout) {
  const next = layout === "classic" ? "classic" : "command";
  document.documentElement.dataset.layout = next;
  localStorage.setItem("sctracker.layout", next);
  layoutToggle.setAttribute("aria-pressed", String(next === "command"));
  layoutLabel.textContent = next === "command" ? "COMMAND" : "CLASSIC";
}

function closeAccountMenu() {
  accountDropdown.hidden = true;
  accountToggle.setAttribute("aria-expanded", "false");
}

async function logout() {
  registrationManagement.invalidate();
  clearTimeout(sessionExpiryTimer);
  const refreshToken = sessionStorage.getItem("refreshToken");
  let serverLogoutFailed = false;
  if (refreshToken) {
    try {
      const response = await fetch(buildApiUrl("/api/v1/auth/logout"), {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken()}`,
          ...deviceHeaders(),
        },
        body: JSON.stringify({ refreshToken }),
      });
      serverLogoutFailed = !response.ok && response.status !== 401;
    } catch {
      serverLogoutFailed = true;
    }
  }
  clearDeviceAuth(sessionStorage);
  showLogin();
  showToast(t(serverLogoutFailed ? "prod.account.signedOutLocal" : "prod.account.signedOut"));
}

function openProfile() {
  const user = state.user;
  $("#profile-name").textContent = user?.displayName ?? "—";
  $("#profile-role").textContent = labelFor("prod.role", user?.role);
  $("#profile-email").textContent = user?.email ?? "—";
  $("#profile-organization").textContent = state.organization?.name ?? "—";
  const showPlotAudit = $("#profile-toggle-plot-audit");
  const showPolygonAudit = $("#profile-toggle-polygon-audit");
  if (showPlotAudit) showPlotAudit.checked = state.plotPanels.automatedEvidenceVisible;
  if (showPolygonAudit) showPolygonAudit.checked = state.plotPanels.polygonAuditVisible;
  $("#profile-dialog").showModal();
}

accountToggle.addEventListener("click", (event) => {
  event.stopPropagation();
  const open = !accountDropdown.hidden;
  accountDropdown.hidden = open;
  accountToggle.setAttribute("aria-expanded", String(!open));
});

document.addEventListener("click", (event) => {
  if (!event.target.closest(".account-menu")) closeAccountMenu();

  if (event.target.closest("[data-satellite-start]")) {
    void startSatelliteAnalysis();
    return;
  }
  if (event.target.closest("[data-plot-audit-run]")) {
    void runPlotAudit();
    return;
  }
  if (event.target.closest("[data-polygon-upload-trigger]")) {
    $("#polygon-audit-upload")?.click();
    return;
  }
  if (event.target.closest("[data-polygon-evidence-load]")) {
    void (async () => {
      try {
        const added = await addPolygonFromEvidencePack();
        state.polygonAudit.statusKey = "prod.polygonAudit.loadedEvidence";
        state.polygonAudit.statusMessage = t("prod.polygonAudit.loadedEvidence", { n: added });
      } catch (error) {
        state.polygonAudit.statusKey = "";
        state.polygonAudit.statusMessage = error.message || t("prod.polygonAudit.invalid");
      }
      renderPolygonAuditPanel();
    })();
    return;
  }
  if (event.target.closest("[data-polygon-manual-add]")) {
    try {
      addManualPolygon();
      state.polygonAudit.statusKey = "prod.polygonAudit.added";
      state.polygonAudit.statusMessage = t("prod.polygonAudit.added");
    } catch (error) {
      state.polygonAudit.statusKey = "";
      state.polygonAudit.statusMessage = error.message || t("prod.polygonAudit.invalid");
    }
    renderPolygonAuditPanel();
    return;
  }
  if (event.target.closest("[data-polygon-audit-run-all]")) {
    void runPolygonAudit();
    return;
  }
  const panelToggle = event.target.closest("[data-panel-toggle]");
  if (panelToggle) {
    if (panelToggle.dataset.panelToggle === "plot-audit") {
      setPlotPanelPreference("automatedEvidenceCollapsed", !state.plotPanels.automatedEvidenceCollapsed);
    } else if (panelToggle.dataset.panelToggle === "polygon-audit") {
      setPlotPanelPreference("polygonAuditCollapsed", !state.plotPanels.polygonAuditCollapsed);
    }
    return;
  }
  const polygonSelect = event.target.closest("[data-polygon-audit-select]");
  if (polygonSelect) {
    state.polygonAudit.selectedId = polygonSelect.dataset.polygonAuditSelect;
    renderPolygonAuditPanel();
    return;
  }
  const polygonAnalyze = event.target.closest("[data-polygon-audit-analyze]");
  if (polygonAnalyze) {
    void runPolygonAudit(polygonAnalyze.dataset.polygonAuditAnalyze);
    return;
  }
  const polygonRemove = event.target.closest("[data-polygon-audit-remove]");
  if (polygonRemove) {
    const id = polygonRemove.dataset.polygonAuditRemove;
    state.polygonAudit.items.delete(id);
    if (state.polygonAudit.selectedId === id) {
      state.polygonAudit.selectedId = polygonAuditItems()[0]?.id ?? null;
      state.polygonAudit.editing = null;
    }
    state.polygonAudit.statusKey = "prod.polygonAudit.removed";
    state.polygonAudit.statusMessage = "";
    renderPolygonAuditPanel();
    return;
  }
  if (event.target.closest("[data-polygon-audit-edit]")) {
    if (state.polygonAudit.selectedId) startPolygonEdit(state.polygonAudit.selectedId);
    return;
  }
  if (event.target.closest("[data-polygon-geo-save]")) { savePolygonEdit(); return; }
  if (event.target.closest("[data-polygon-geo-reset]")) { resetPolygonEdit(); return; }
  if (event.target.closest("[data-polygon-geo-cancel]")) { cancelPolygonEdit(); return; }
  const satelliteLoad = event.target.closest("[data-satellite-load]");
  const satelliteImage = event.target.closest("[data-satellite-image]");
  if (satelliteLoad || satelliteImage) {
    void loadSatelliteResult(satelliteImage?.dataset.satelliteImage ?? satelliteLoad.dataset.satelliteLoad,
      Boolean(satelliteImage));
    return;
  }
  const dialogClose = event.target.closest("[data-dialog-close]");
  if (dialogClose) {
    dialogClose.closest("dialog")?.close();
    return;
  }
  const accountAction = event.target.closest("[data-account-action]")?.dataset.accountAction;
  if (accountAction) {
    closeAccountMenu();
    if (accountAction === "profile") openProfile();
    else logout();
    return;
  }
  const plotEdit = event.target.closest("[data-plot-edit]");
  if (plotEdit) {
    startEdit(plotEdit.dataset.plotEdit);
    return;
  }
  if (event.target.closest("[data-geo-save]")) { void saveEdit(); return; }
  if (event.target.closest("[data-geo-reset]")) { resetEdit(); return; }
  if (event.target.closest("[data-geo-cancel]")) { cancelEdit(); return; }
  const backgroundRetry = event.target.closest("[data-bg-retry]");
  if (backgroundRetry) {
    state.backgrounds.delete(backgroundRetry.dataset.bgRetry);
    redrawPlots();
    return;
  }
  const versionDownload = event.target.closest("[data-geojson-version]");
  if (versionDownload) {
    downloadVersion(versionDownload.dataset.plotId, Number(versionDownload.dataset.geojsonVersion));
    return;
  }
  const correctionClose = event.target.closest("[data-correction-close]");
  if (correctionClose) {
    const { requestId, plotId, status } = correctionClose.dataset;
    closeCorrection(requestId, status, plotId);
    return;
  }
  const correctionPlot = event.target.closest("[data-correction-plot]");
  if (correctionPlot) {
    openCorrectionForm("plot", correctionPlot.dataset.correctionPlot);
    return;
  }
  const plotRisk = event.target.closest("[data-plot-risk]");
  if (plotRisk) {
    const plot = state.plots.find((item) => item.id === plotRisk.dataset.plotRisk);
    if (plot) showToast(`${t("prod.plot.deforestationRisk")}: ${deforestationRiskExplanation(plot)}`, 5600);
    return;
  }
  const plotTab = event.target.closest("[data-plot-tab]");
  if (plotTab) {
    if (plotTab.closest("#plot-tabs")) selectPlotTab(plotTab.dataset.plotTab);
    else openPlotTab(plotTab.dataset.plotTab);
    return;
  }
  const partnersButton = event.target.closest("[data-partners]");
  if (partnersButton) {
    openShipmentPartners(partnersButton.dataset.partners);
    return;
  }
  const generateCharge = event.target.closest("[data-charge-generate]");
  if (generateCharge) {
    void generateChargesFromShipment(generateCharge.dataset.chargeGenerate);
    return;
  }
  const assignCharge = event.target.closest("[data-charge-assign]");
  if (assignCharge) {
    void openChargeAssignment(assignCharge.dataset.chargeAssign);
    return;
  }
  const saveCharge = event.target.closest("[data-charge-assignment-save]");
  if (saveCharge) {
    void saveChargeAssignment(saveCharge);
    return;
  }
  const startSession = event.target.closest("[data-charge-session-start]");
  if (startSession) {
    void startChargeSession(startSession.dataset.chargeSessionStart, startSession);
    return;
  }
  const endSession = event.target.closest("[data-charge-session-end]");
  if (endSession) {
    void endChargeSession(endSession.dataset.chargeSessionEnd, endSession);
    return;
  }
  if (event.target.id === "charge-warning-confirm") {
    const pending = state.chargeGeneration;
    if (!pending) return;
    const button = event.target;
    const status = $("#charge-warning-status");
    button.disabled = true;
    if (status) status.textContent = "";
    void createChargesFromShipment(pending.shipmentId, true)
      .then(() => {
        state.chargeGeneration = null;
        closeChargeWarningDialog();
      })
      .catch((error) => {
        if (status) status.textContent = describeError(error, "charge.generateFailed");
      })
      .finally(() => { button.disabled = false; });
    return;
  }
  if (event.target.id === "charge-notification-ok") {
    const newest = state.chargeNotifications.reduce((max, charge) => {
      const current = Date.parse(charge.assignmentNotifiedAt || charge.updatedAt || "");
      if (Number.isNaN(current)) return max;
      return current > max ? current : max;
    }, 0);
    if (newest > 0) writeChargeNotificationSince(new Date(newest).toISOString());
    state.chargeNotifications = [];
    closeChargeNotificationDialog();
    void refreshWorkspace();
    return;
  }
  const row = event.target.closest("[data-detail]");
  if (row) {
    openDetail(row.dataset.detail, row.dataset.id);
    return;
  }
  const target = event.target.closest("[data-goto]");
  if (target) {
    event.preventDefault();
    goTo(target.dataset.goto, target.dataset.scroll);
    return;
  }
  // Closing on the backdrop only: clicks on the dialog padding stay inside the dialog.
  if (event.target instanceof HTMLDialogElement) {
    const box = event.target.getBoundingClientRect();
    const outside = event.clientX < box.left || event.clientX > box.right
      || event.clientY < box.top || event.clientY > box.bottom;
    if (outside) event.target.close();
  }
});

document.addEventListener("pointerdown", beginDrag);
document.addEventListener("pointermove", moveDrag);
document.addEventListener("pointerup", endDrag);
document.addEventListener("pointercancel", endDrag);
document.addEventListener("pointerdown", recordDeviceActivity, { passive: true });
document.addEventListener("keydown", recordDeviceActivity);
document.addEventListener("touchstart", recordDeviceActivity, { passive: true });
document.addEventListener("wheel", recordDeviceActivity, { passive: true });
document.addEventListener("input", recordDeviceActivity);
document.addEventListener("change", recordDeviceActivity);
document.addEventListener("visibilitychange", checkDeviceSession);
window.addEventListener("focus", checkDeviceSession);
document.addEventListener("input", (event) => {
  if (event.target.id === "geo-note" && state.edit) state.edit.note = event.target.value;
});

document.addEventListener("keydown", (event) => {
  if (nudgePolygonVertex(event)) return;
  if (nudgeVertex(event)) return;
  const tabs = event.target.closest?.("#plot-tabs");
  if (tabs && ["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
    event.preventDefault();
    const ids = $$("[data-plot-tab]", tabs).map((tab) => tab.dataset.plotTab);
    const current = Math.max(0, ids.indexOf(state.plotTab));
    const next = event.key === "Home" ? 0
      : event.key === "End" ? ids.length - 1
        : (current + (event.key === "ArrowRight" ? 1 : -1) + ids.length) % ids.length;
    selectPlotTab(ids[next]);
    $("#plot-tabs .plot-tab.active")?.focus();
    return;
  }
  if (event.key !== "Enter" && event.key !== " ") return;
  const plotRow = event.target.closest?.("tr[data-plot-tab], g[data-plot-tab]");
  if (plotRow) {
    event.preventDefault();
    openPlotTab(plotRow.dataset.plotTab);
    return;
  }
  const partnersButton = event.target.closest?.("[data-partners]");
  if (partnersButton) {
    event.preventDefault();
    openShipmentPartners(partnersButton.dataset.partners);
    return;
  }
  const row = event.target.closest?.("tr[data-detail], li[data-detail]");
  if (!row) return;
  event.preventDefault();
  openDetail(row.dataset.detail, row.dataset.id);
});

$("#org-label").addEventListener("click", openOrganization);
$("#charge-warning-dialog")?.addEventListener("close", () => {
  state.chargeGeneration = null;
  const status = $("#charge-warning-status");
  if (status) status.textContent = "";
});
$("#charge-notification-dialog")?.addEventListener("close", () => {
  state.chargeNotifications = [];
  const status = $("#charge-notification-status");
  if (status) status.textContent = "";
});

layoutToggle.addEventListener("click", () =>
  setLayout(document.documentElement.dataset.layout === "command" ? "classic" : "command"));

$$(".nav-link, .brand").forEach((link) => {
  link.addEventListener("click", (event) => {
    if (link.classList.contains("brand")) {
      event.preventDefault();
      goTo("overview");
      return;
    }
    if (link.dataset.goto) {
      event.preventDefault();
      goTo(link.dataset.goto, link.dataset.scroll);
      return;
    }
    if (link.dataset.view) {
      event.preventDefault();
      goTo(link.dataset.view);
    }
  });
});

$$(".nav-folder-toggle").forEach((toggle) => {
  toggle.addEventListener("click", () => {
    const folder = toggle.closest("[data-nav-folder]");
    if (!folder || folder.hidden) return;
    const expanded = toggle.getAttribute("aria-expanded") !== "true";
    setNavFolderExpanded(folder, expanded);
  });
});

$$("[data-language]").forEach((button) =>
  button.addEventListener("click", () => setLanguage(button.dataset.language)));
$("#profile-toggle-plot-audit")?.addEventListener("change", (event) =>
  setPlotPanelPreference("automatedEvidenceVisible", Boolean(event.target.checked)));
$("#profile-toggle-polygon-audit")?.addEventListener("change", (event) =>
  setPlotPanelPreference("polygonAuditVisible", Boolean(event.target.checked)));

window.addEventListener("hashchange", () => showView(location.hash.slice(1) || "overview"));

$("#tracehub-login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const loginForm = event.currentTarget;
  const form = new FormData(loginForm);
  const slug = String(form.get("organizationSlug") ?? "").trim();
  setAuthMessage(t("prod.login.authenticating"));
  try {
    const response = await fetch(buildApiUrl("/api/v1/auth/login"), {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        ...deviceHeaders(),
      },
      body: JSON.stringify({
        email: form.get("email"),
        password: form.get("password"),
        ...(slug ? { organizationSlug: slug } : {}),
      }),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || !body?.data) throw new Error(body?.error?.message ?? t("prod.login.failed"));
    clearDeviceAuth(sessionStorage);
    saveSession(body.data);
    loginForm.reset();
    await loadWorkspace();
  } catch (error) {
    clearDeviceAuth(sessionStorage);
    setAuthMessage(error.message);
  }
});

setupNavFolders();
setLayout(localStorage.getItem("sctracker.layout") ?? "command");
setLanguage(state.language);
initEditionSwitch("prod");
if (!passwordRecovery.isResetting()) loadWorkspace();
