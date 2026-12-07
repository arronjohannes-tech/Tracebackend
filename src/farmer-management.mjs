const COLUMNS = [
  ["code", "Code"],
  ["name", "Farmers Name"],
  ["sex", "Sex"],
  ["kebele", "kebele"],
  ["totalLandHoldingSize", "Total Land Holding Size"],
  ["coffeeFarmUnitSize", "Coffee Farm Unit Size"],
  ["geometryType", "Geometry Type"],
  ["latitude", "Latitude"],
  ["longitude", "Longitude"],
  ["altitude", "Altitude"],
];
const TEXT_KEYS = new Set(["name", "sex", "kebele", "geometryType"]);
const NUMBER_KEYS = ["totalLandHoldingSize", "coffeeFarmUnitSize", "latitude", "longitude", "altitude"];
const IMPORT_EDITABLE_KEYS = ["code", "name", "sex", "kebele", ...NUMBER_KEYS];
const NO_KEBELE = "__none__";
const MAX_IMPORT_ROWS = 2000;
const HEADER_ALIASES = {
  code: "code", name: "name", farmersname: "name", farmername: "name", farmer: "name", sex: "sex", gender: "sex",
  kebele: "kebele", totallandholdingsize: "totalLandHoldingSize", totalland: "totalLandHoldingSize",
  coffeefarmunitsize: "coffeeFarmUnitSize", coffeesize: "coffeeFarmUnitSize",
  geometrytype: "geometryType", latitude: "latitude", lat: "latitude", longitude: "longitude",
  lon: "longitude", lng: "longitude", altitude: "altitude",
};

export const farmerKebeleNone = NO_KEBELE;

export function filterFarmers(farmers, { search = "", kebele = "" } = {}) {
  const needle = search.trim().toLowerCase();
  return farmers.filter((farmer) => {
    if (kebele === NO_KEBELE && farmer.kebele) return false;
    if (kebele && kebele !== NO_KEBELE && farmer.kebele !== kebele) return false;
    if (!needle) return true;
    return [farmer.name, farmer.kebele, String(farmer.code)].some((value) => value.toLowerCase().includes(needle));
  });
}

export function sortFarmers(farmers, key = "code", direction = "asc") {
  const factor = direction === "desc" ? -1 : 1;
  return [...farmers].sort((a, b) => {
    const left = a[key];
    const right = b[key];
    if (left === null || left === undefined || left === "") return right === null || right === undefined || right === "" ? 0 : 1;
    if (right === null || right === undefined || right === "") return -1;
    const order = typeof left === "number" && typeof right === "number"
      ? left - right
      : String(left).localeCompare(String(right), undefined, { numeric: true, sensitivity: "base" });
    return order * factor || (a.code - b.code);
  });
}

export function paginate(items, page, pageSize) {
  const pages = Math.max(1, Math.ceil(items.length / pageSize));
  const current = Math.min(Math.max(1, page), pages);
  return { page: current, pages, items: items.slice((current - 1) * pageSize, current * pageSize) };
}

function csvCell(value, key) {
  if (value === null || value === undefined) return "";
  let text = String(value);
  // Neutralize spreadsheet formulas in free-text columns.
  if (TEXT_KEYS.has(key) && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function farmersToCsv(farmers) {
  const lines = [COLUMNS.map(([, header]) => header).join(",")];
  for (const farmer of farmers) lines.push(COLUMNS.map(([key]) => csvCell(farmer[key], key)).join(","));
  return `\uFEFF${lines.join("\r\n")}\r\n`;
}

export function farmersToJson(farmers) {
  return JSON.stringify(farmers.map((farmer) => Object.fromEntries(
    COLUMNS.map(([key, header]) => [header, farmer[key] === "" ? null : farmer[key]]))), null, 2);
}

export function parseCsv(text) {
  const source = text.replace(/^\uFEFF/, "");
  const delimiter = (source.split(/\r?\n/, 1)[0].match(/;/g) ?? []).length
    > (source.split(/\r?\n/, 1)[0].match(/,/g) ?? []).length ? ";" : ",";
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (quoted) {
      if (char === '"' && source[index + 1] === '"') { cell += '"'; index += 1; }
      else if (char === '"') quoted = false;
      else cell += char;
    } else if (char === '"') quoted = true;
    else if (char === delimiter) { row.push(cell); cell = ""; }
    else if (char === "\n" || char === "\r") {
      if (char === "\r" && source[index + 1] === "\n") index += 1;
      row.push(cell); cell = "";
      if (row.some((value) => value.trim() !== "")) rows.push(row);
      row = [];
    } else cell += char;
  }
  row.push(cell);
  if (row.some((value) => value.trim() !== "")) rows.push(row);
  return rows;
}

function toNumber(value) {
  if (value === null || value === undefined || String(value).trim() === "") return null;
  const number = Number(String(value).trim().replace(",", "."));
  return Number.isFinite(number) ? number : Number.NaN;
}

function normalizeRecord(raw, mapKey) {
  const record = {};
  for (const [header, value] of Object.entries(raw)) {
    const key = mapKey(header);
    if (key) record[key] = value;
  }
  const farmer = {
    code: toNumber(record.code),
    name: String(record.name ?? "").trim(),
    sex: String(record.sex ?? "").trim(),
    kebele: String(record.kebele ?? "").trim(),
    geometryType: String(record.geometryType ?? "").trim() || "point",
  };
  for (const key of NUMBER_KEYS) farmer[key] = toNumber(record[key]);
  return farmer;
}

function validFarmer(farmer) {
  if (!farmer.name || !Number.isInteger(farmer.code) || farmer.code < 1) return false;
  if (NUMBER_KEYS.some((key) => Number.isNaN(farmer[key]))) return false;
  if (farmer.latitude !== null && Math.abs(farmer.latitude) > 90) return false;
  if (farmer.longitude !== null && Math.abs(farmer.longitude) > 180) return false;
  return true;
}

const headerKey = (header) => HEADER_ALIASES[String(header).toLowerCase().replace(/[^a-z0-9]/g, "")] ?? null;

export function parseFarmerImport(text, fileName = "") {
  let records;
  if (/\.json$/i.test(fileName) || text.trimStart().startsWith("[")) {
    const data = JSON.parse(text);
    if (!Array.isArray(data)) throw new SyntaxError("Expected a JSON array.");
    records = data.map((item) => (item && typeof item === "object" ? item : {}));
  } else {
    const [header = [], ...body] = parseCsv(text);
    records = body.map((cells) => Object.fromEntries(header.map((name, index) => [name, cells[index] ?? ""])));
  }
  const farmers = [];
  const invalidRows = [];
  records.forEach((record, index) => {
    const farmer = normalizeRecord(record, headerKey);
    if (validFarmer(farmer)) farmers.push(farmer);
    else invalidRows.push(index + 1);
  });
  const codes = new Set();
  const unique = farmers.filter((farmer) => !codes.has(farmer.code) && codes.add(farmer.code));
  return { farmers: unique, invalidRows, total: records.length, tooMany: unique.length > MAX_IMPORT_ROWS };
}

export function initFarmerManagement({
  api, t, escapeHtml: esc, canRead, canWrite, canDelete, showToast, describeError, onUnauthorized,
}) {
  const $ = (selector) => document.querySelector(selector);
  const view = { search: "", kebele: "", sortKey: "code", sortDirection: "asc", page: 1, pageSize: 50 };
  let farmers = [];
  let selected = new Set();
  let editingId = null;
  let pendingDelete = [];
  let importDraft = [];

  const formatSize = (value) => (value === null ? "—" : Number(value).toLocaleString(document.documentElement.lang || "de", { maximumFractionDigits: 4 }));
  const formatCoordinate = (value) => (value === null ? "—" : value.toFixed(6));
  const riskLabel = (risk) => t(`prod.risk.${risk ?? "unavailable_no_evidence"}`);
  const riskTone = (risk) => ({
    high: "danger",
    medium: "warning",
    low: "success",
    unclassified_no_gps: "neutral",
    unavailable_no_evidence: "neutral",
  }[risk] || "neutral");
  const farmerRiskExplanation = (farmer) => String(farmer?.deforestationRiskReason || t("prod.farmer.riskFallback"));
  const farmerRiskBadge = (farmer) => {
    const risk = farmer?.deforestationRisk ?? "unavailable_no_evidence";
    return `<button type="button" class="risk-badge ${riskTone(risk)}" data-farmer-risk="${esc(farmer.id)}"
      aria-label="${esc(t("prod.risk.showExplain"))}">${esc(riskLabel(risk))}</button>`;
  };

  function filtered() {
    return sortFarmers(filterFarmers(farmers, view), view.sortKey, view.sortDirection);
  }

  function renderKebeleOptions() {
    const kebeles = [...new Set(farmers.map((farmer) => farmer.kebele).filter(Boolean))]
      .sort((a, b) => a.localeCompare(b));
    const select = $("#farmer-kebele-filter");
    if (view.kebele && view.kebele !== NO_KEBELE && !kebeles.includes(view.kebele)) view.kebele = "";
    select.innerHTML = [
      `<option value="">${esc(t("prod.farmer.allKebeles"))}</option>`,
      ...kebeles.map((kebele) => `<option value="${esc(kebele)}">${esc(kebele)}</option>`),
      `<option value="${NO_KEBELE}">${esc(t("prod.farmer.noKebele"))}</option>`,
    ].join("");
    select.value = view.kebele;
    $("#farmer-kebele-options").innerHTML = kebeles.map((kebele) => `<option value="${esc(kebele)}"></option>`).join("");
  }

  function render() {
    if (!canRead("farmers")) return;
    const writable = canWrite();
    const deletable = canDelete();
    const rows = filtered();
    const paged = paginate(rows, view.page, view.pageSize);
    view.page = paged.page;
    selected = new Set([...selected].filter((id) => farmers.some((farmer) => farmer.id === id)));
    renderKebeleOptions();
    $("#new-farmer-button").hidden = !writable;
    $("#farmer-import-button").hidden = !writable;
    $("#farmer-delete-selected").hidden = !deletable;
    $("#farmers-body").innerHTML = paged.items.length
      ? paged.items.map((farmer) => `
        <tr data-farmer-id="${esc(farmer.id)}">
          <td class="farmer-check" data-label=""><input type="checkbox" data-farmer-select="${esc(farmer.id)}"
            aria-label="${esc(t("prod.farmer.selectRow"))}"${selected.has(farmer.id) ? " checked" : ""}></td>
          <td data-label="${esc(t("prod.farmer.code"))}">${farmer.code}</td>
          <td data-label="${esc(t("prod.farmer.name"))}"><strong>${esc(farmer.name)}</strong></td>
          <td data-label="${esc(t("prod.farmer.sex"))}">${esc(farmer.sex || "—")}</td>
          <td data-label="${esc(t("prod.farmer.kebele"))}">${esc(farmer.kebele || "—")}</td>
          <td data-label="${esc(t("prod.farmer.totalLand"))}">${formatSize(farmer.totalLandHoldingSize)}</td>
          <td data-label="${esc(t("prod.farmer.coffeeSize"))}">${formatSize(farmer.coffeeFarmUnitSize)}</td>
          <td data-label="${esc(t("prod.farmer.latitude"))}">${formatCoordinate(farmer.latitude)}</td>
          <td data-label="${esc(t("prod.farmer.longitude"))}">${formatCoordinate(farmer.longitude)}</td>
          <td data-label="${esc(t("prod.farmer.deforestationRisk"))}">${farmerRiskBadge(farmer)}</td>
          <td class="row-actions" data-label="">
            ${writable ? `<button type="button" class="secondary-button" data-farmer-edit="${esc(farmer.id)}">${esc(t("prod.common.edit"))}</button>` : ""}
            ${deletable ? `<button type="button" class="danger-button" data-farmer-delete="${esc(farmer.id)}">${esc(t("prod.common.delete"))}</button>` : ""}
          </td>
        </tr>`).join("")
      : `<tr><td colspan="11"><div class="live-empty">${esc(t(farmers.length ? "prod.farmer.noMatch" : "prod.farmer.empty"))}</div></td></tr>`;
    document.querySelectorAll("[data-farmer-sort]").forEach((button) => {
      const active = button.dataset.farmerSort === view.sortKey;
      button.closest("th").setAttribute("aria-sort", active ? (view.sortDirection === "asc" ? "ascending" : "descending") : "none");
      button.classList.toggle("active", active);
    });
    const pageIds = paged.items.map((farmer) => farmer.id);
    const selectAll = $("#farmer-select-all");
    selectAll.checked = pageIds.length > 0 && pageIds.every((id) => selected.has(id));
    selectAll.disabled = pageIds.length === 0 || !deletable;
    $("#farmer-bulk").hidden = !deletable || selected.size === 0;
    $("#farmer-selected-count").textContent = t("prod.farmer.selected", { n: selected.size });
    $("#farmer-count").textContent = t("prod.farmer.count", { n: rows.length, m: farmers.length });
    $("#farmer-page-label").textContent = t("prod.farmer.page", { n: paged.page, m: paged.pages });
    $("#farmer-prev").disabled = paged.page <= 1;
    $("#farmer-next").disabled = paged.page >= paged.pages;
    $("#farmer-search").value = view.search;
    $("#farmer-page-size").value = String(view.pageSize);
  }

  async function load() {
    farmers = canRead("farmers") ? await api("/api/v1/farmers") : [];
    render();
  }

  function clear() {
    farmers = [];
    selected = new Set();
    editingId = null;
    pendingDelete = [];
    importDraft = [];
    Object.assign(view, { search: "", kebele: "", sortKey: "code", sortDirection: "asc", page: 1 });
  }

  function openForm(farmer = null) {
    editingId = farmer?.id ?? null;
    const form = $("#farmer-form");
    form.reset();
    $("#farmer-dialog-title").textContent = t(farmer ? "prod.farmer.editTitle" : "prod.farmer.createTitle");
    if (farmer) {
      for (const [key] of COLUMNS) {
        if (form.elements[key]) form.elements[key].value = farmer[key] ?? "";
      }
    }
    $("#farmer-form-status").textContent = "";
    document.querySelectorAll("dialog[open]").forEach((dialog) => dialog.close());
    $("#farmer-dialog").showModal();
  }

  const fieldNumber = (data, name) => {
    const raw = String(data.get(name) ?? "").trim();
    return raw === "" ? null : Number(raw);
  };

  async function submitForm(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const payload = {
      name: String(data.get("name")).trim(),
      sex: String(data.get("sex")).trim(),
      kebele: String(data.get("kebele")).trim(),
      totalLandHoldingSize: fieldNumber(data, "totalLandHoldingSize"),
      coffeeFarmUnitSize: fieldNumber(data, "coffeeFarmUnitSize"),
      geometryType: String(data.get("geometryType")).trim() || "point",
      latitude: fieldNumber(data, "latitude"),
      longitude: fieldNumber(data, "longitude"),
      altitude: fieldNumber(data, "altitude"),
    };
    const code = fieldNumber(data, "code");
    if (code !== null) payload.code = code;
    const status = $("#farmer-form-status");
    const submit = form.querySelector('[type="submit"]');
    const editing = editingId;
    submit.disabled = true;
    status.textContent = t("prod.farmer.saving");
    try {
      await api(editing ? `/api/v1/farmers/${editing}` : "/api/v1/farmers", {
        method: editing ? "PATCH" : "POST", body: payload,
      });
      $("#farmer-dialog").close();
      await load();
      showToast(t(editing ? "prod.farmer.saved" : "prod.farmer.created"));
    } catch (error) {
      if (error.status === 401) return onUnauthorized();
      status.textContent = describeError(error, "prod.farmer.saveFailed");
    } finally {
      submit.disabled = false;
    }
  }

  function confirmDelete(ids) {
    pendingDelete = ids;
    const single = ids.length === 1 ? farmers.find((farmer) => farmer.id === ids[0]) : null;
    $("#farmer-confirm-text").textContent = single
      ? t("prod.farmer.deleteText", { name: single.name, code: single.code })
      : t("prod.farmer.deleteManyText", { n: ids.length });
    $("#farmer-confirm-status").textContent = "";
    document.querySelectorAll("dialog[open]").forEach((dialog) => dialog.close());
    $("#farmer-confirm-dialog").showModal();
  }

  function parseDraftRow(row, rowNumber) {
    const rawCode = String(row.code ?? "").trim();
    const code = rawCode === "" ? Number.NaN : Number(rawCode);
    if (!Number.isInteger(code) || code < 1) return { error: t("prod.farmer.importInvalid", { n: rowNumber }) };
    const draft = {
      code,
      name: String(row.name ?? "").trim(),
      sex: String(row.sex ?? "").trim(),
      kebele: String(row.kebele ?? "").trim(),
      geometryType: String(row.geometryType ?? "point").trim() || "point",
    };
    if (!draft.name) return { error: t("prod.farmer.importInvalid", { n: rowNumber }) };
    for (const key of NUMBER_KEYS) {
      const value = String(row[key] ?? "").trim();
      if (!value) draft[key] = null;
      else {
        const numeric = Number(value.replace(",", "."));
        if (!Number.isFinite(numeric)) return { error: t("prod.farmer.importInvalid", { n: rowNumber }) };
        draft[key] = numeric;
      }
    }
    if (draft.latitude !== null && Math.abs(draft.latitude) > 90) return { error: t("prod.farmer.invalidCoordinates") };
    if (draft.longitude !== null && Math.abs(draft.longitude) > 180) return { error: t("prod.farmer.invalidCoordinates") };
    return { farmer: draft };
  }

  function updateImportStatus(message = "", tone = "muted") {
    const status = $("#farmer-import-status");
    status.dataset.tone = tone;
    status.textContent = message;
  }

  function closeImportDialog() {
    importDraft = [];
    $("#farmer-import-dialog").close();
    $("#farmer-import-body").replaceChildren();
    updateImportStatus("");
  }

  function renderImportDraft() {
    const tbody = $("#farmer-import-body");
    tbody.innerHTML = importDraft.length
      ? importDraft.map((row, index) => `
        <tr data-import-index="${index}">
          <td>${index + 1}</td>
          <td><input data-import-field="code" inputmode="numeric" value="${esc(row.code)}"></td>
          <td><input data-import-field="name" value="${esc(row.name)}"></td>
          <td><input data-import-field="sex" value="${esc(row.sex)}"></td>
          <td><input data-import-field="kebele" value="${esc(row.kebele)}"></td>
          <td><input data-import-field="totalLandHoldingSize" inputmode="decimal" value="${esc(row.totalLandHoldingSize ?? "")}"></td>
          <td><input data-import-field="coffeeFarmUnitSize" inputmode="decimal" value="${esc(row.coffeeFarmUnitSize ?? "")}"></td>
          <td><input data-import-field="latitude" inputmode="decimal" value="${esc(row.latitude ?? "")}"></td>
          <td><input data-import-field="longitude" inputmode="decimal" value="${esc(row.longitude ?? "")}"></td>
          <td><input data-import-field="altitude" inputmode="decimal" value="${esc(row.altitude ?? "")}"></td>
        </tr>`).join("")
      : `<tr><td colspan="10"><div class="live-empty">${esc(t("prod.farmer.importEmpty"))}</div></td></tr>`;
  }

  function openImportDialog(parsed) {
    importDraft = parsed.farmers.map((farmer) => ({
      ...farmer,
      geometryType: farmer.geometryType || "point",
    }));
    renderImportDraft();
    if (parsed.invalidRows.length) {
      updateImportStatus(t("prod.farmer.importReviewInvalidRows", { n: parsed.invalidRows[0] }), "warning");
    } else updateImportStatus(t("prod.farmer.importReviewReady", { n: importDraft.length }));
    document.querySelectorAll("dialog[open]").forEach((dialog) => dialog.close());
    $("#farmer-import-dialog").showModal();
  }

  async function saveImportDraft(event) {
    const button = event.currentTarget;
    const farmersToImport = [];
    const seenCodes = new Set();
    for (let index = 0; index < importDraft.length; index += 1) {
      const parsed = parseDraftRow(importDraft[index], index + 1);
      if (!parsed.farmer) {
        updateImportStatus(parsed.error, "danger");
        return;
      }
      if (seenCodes.has(parsed.farmer.code)) {
        updateImportStatus(t("prod.farmer.importInvalid", { n: index + 1 }), "danger");
        return;
      }
      seenCodes.add(parsed.farmer.code);
      farmersToImport.push(parsed.farmer);
    }
    if (!farmersToImport.length) {
      updateImportStatus(t("prod.farmer.importEmpty"), "danger");
      return;
    }
    button.disabled = true;
    updateImportStatus(t("prod.farmer.saving"));
    try {
      const result = await api("/api/v1/farmers/import", { method: "POST", body: { farmers: farmersToImport } });
      closeImportDialog();
      await load();
      showToast(t("prod.farmer.importDone", result), 6000);
    } catch (error) {
      if (error.status === 401) return onUnauthorized();
      updateImportStatus(describeError(error, "prod.farmer.importFailed"), "danger");
    } finally {
      button.disabled = false;
    }
  }

  async function runDelete(event) {
    const button = event.currentTarget;
    const status = $("#farmer-confirm-status");
    button.disabled = true;
    status.textContent = "";
    try {
      const result = await api("/api/v1/farmers/delete", { method: "POST", body: { ids: pendingDelete } });
      $("#farmer-confirm-dialog").close();
      selected.clear();
      await load();
      showToast(t("prod.farmer.deleted", { n: result.deleted }));
    } catch (error) {
      if (error.status === 401) return onUnauthorized();
      status.textContent = describeError(error, "prod.farmer.deleteFailed");
    } finally {
      button.disabled = false;
    }
  }

  async function importFile(file) {
    try {
      const parsed = parseFarmerImport(await file.text(), file.name);
      if (parsed.total === 0 || (parsed.farmers.length === 0 && parsed.invalidRows.length === 0)) {
        showToast(t("prod.farmer.importEmpty"));
        return;
      }
      if (parsed.tooMany) {
        showToast(t("prod.farmer.importTooMany"), 6000);
        return;
      }
      if (!parsed.farmers.length) {
        showToast(t("prod.farmer.importInvalid", { n: parsed.invalidRows[0] }), 6000);
        return;
      }
      openImportDialog(parsed);
    } catch (error) {
      if (error.status === 401) return onUnauthorized();
      showToast(error instanceof SyntaxError ? t("prod.farmer.importFailed") : describeError(error, "prod.farmer.importFailed"), 6000);
    }
  }

  function download(content, type, extension) {
    const url = URL.createObjectURL(new Blob([content], { type }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `farmers.${extension}`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const reset = () => { Object.assign(view, { search: "", kebele: "", page: 1 }); render(); };

  $("#farmer-form").addEventListener("submit", submitForm);
  $("#farmer-confirm-delete").addEventListener("click", runDelete);
  $("#new-farmer-button").addEventListener("click", () => openForm());
  $("#farmer-import-button").addEventListener("click", () => $("#farmer-import-file").click());
  $("#farmer-import-file").addEventListener("change", (event) => {
    const [file] = event.target.files;
    event.target.value = "";
    if (file) void importFile(file);
  });
  $("#farmer-import-body").addEventListener("input", (event) => {
    const input = event.target.closest("[data-import-field]");
    if (!input) return;
    const rowIndex = Number(input.closest("tr")?.dataset.importIndex);
    const key = input.dataset.importField;
    if (!Number.isInteger(rowIndex) || !IMPORT_EDITABLE_KEYS.includes(key)) return;
    importDraft[rowIndex][key] = input.value;
  });
  $("#farmer-import-save").addEventListener("click", (event) => void saveImportDraft(event));
  $("#farmer-import-cancel").addEventListener("click", closeImportDialog);
  $("#farmer-import-dialog").addEventListener("close", () => {
    $("#farmer-import-body").replaceChildren();
    importDraft = [];
    updateImportStatus("");
  });
  $("#farmer-export-csv").addEventListener("click", () =>
    download(farmersToCsv(filtered()), "text/csv;charset=utf-8", "csv"));
  $("#farmer-export-json").addEventListener("click", () =>
    download(farmersToJson(filtered()), "application/json", "json"));
  $("#farmer-search").addEventListener("input", (event) => { view.search = event.target.value; view.page = 1; render(); });
  $("#farmer-kebele-filter").addEventListener("change", (event) => { view.kebele = event.target.value; view.page = 1; render(); });
  $("#farmer-page-size").addEventListener("change", (event) => { view.pageSize = Number(event.target.value); view.page = 1; render(); });
  $("#farmer-reset").addEventListener("click", reset);
  $("#farmer-prev").addEventListener("click", () => { view.page -= 1; render(); });
  $("#farmer-next").addEventListener("click", () => { view.page += 1; render(); });
  $("#farmer-delete-selected").addEventListener("click", () => selected.size && confirmDelete([...selected]));
  $("#farmer-select-all").addEventListener("change", (event) => {
    const pageItems = paginate(filtered(), view.page, view.pageSize).items;
    for (const farmer of pageItems) {
      if (event.target.checked) selected.add(farmer.id);
      else selected.delete(farmer.id);
    }
    render();
  });
  $("#farmers").addEventListener("click", (event) => {
    const sort = event.target.closest("[data-farmer-sort]")?.dataset.farmerSort;
    if (sort) {
      view.sortDirection = view.sortKey === sort && view.sortDirection === "asc" ? "desc" : "asc";
      view.sortKey = sort;
      render();
      return;
    }
    const editId = event.target.closest("[data-farmer-edit]")?.dataset.farmerEdit;
    if (editId) openForm(farmers.find((farmer) => farmer.id === editId));
    const deleteId = event.target.closest("[data-farmer-delete]")?.dataset.farmerDelete;
    if (deleteId) confirmDelete([deleteId]);
  });
  $("#farmers-body").addEventListener("change", (event) => {
    const id = event.target.dataset?.farmerSelect;
    if (!id) return;
    if (event.target.checked) selected.add(id);
    else selected.delete(id);
    render();
  });
  $("#farmers-body").addEventListener("click", (event) => {
    const button = event.target.closest("[data-farmer-risk]");
    if (!button) return;
    const farmer = farmers.find((item) => item.id === button.dataset.farmerRisk);
    if (farmer) showToast(`${t("prod.farmer.deforestationRisk")}: ${farmerRiskExplanation(farmer)}`, 5600);
  });

  return { load, render, clear };
}
