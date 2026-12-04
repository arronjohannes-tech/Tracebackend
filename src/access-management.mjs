const organizationRoles = ["org_admin", "manager", "reviewer", "field_agent", "auditor"];

export function assignableUserRoles(actor) {
  return actor?.role === "system_admin" ? ["system_admin", ...organizationRoles] : [...organizationRoles];
}

export function isProtectedSystemUser(user) {
  return user?.role === "system_admin" || user?.roles?.includes("system_admin") === true;
}

export function selectUserRoles(selected, changedRole, checked) {
  if (!checked) return selected.filter((role) => role !== changedRole);
  if (changedRole === "system_admin") return ["system_admin"];
  return [...new Set([...selected.filter((role) => role !== "system_admin"), changedRole])];
}

export function initAccessManagement({ api, t, labelFor, escapeHtml: esc, canRead, canEdit, currentUser, refresh, reauthenticate }) {
  const sections = [
    "overview",
    "suppliers",
    "farmers",
    "plots",
    "shipments",
    "risk",
    "dds",
    "guide",
    "partner-groups",
    "product-groups",
    "users",
    "roles",
    "user-groups",
    "user-business",
  ];
  let users = [];
  let matrix = null;
  let editing = null;
  const sectionTitleKey = {
    overview: "prod.access.section.overview",
    suppliers: "prod.access.section.suppliers",
    farmers: "prod.access.section.farmers",
    plots: "prod.access.section.plots",
    shipments: "prod.access.section.shipments",
    risk: "prod.access.section.risk",
    dds: "prod.access.section.dds",
    guide: "prod.access.section.guide",
    users: "prod.access.section.users",
    roles: "prod.access.section.roles",
    "partner-groups": "prod.access.section.partnerGroups",
    "product-groups": "prod.access.section.productGroups",
    "user-groups": "prod.access.section.userGroups",
    "user-business": "prod.access.section.userBusiness",
  };
  const title = (section) => t(sectionTitleKey[section] ?? `prod.access.section.${section}`);
  const orgNav = document.querySelector("#org-nav-dynamic") || document.querySelector("aside nav");
  if (!document.querySelector("#org-usermanagement-nav")) {
    orgNav.insertAdjacentHTML("beforeend", `
      <div class="nav-subfolder nav-folder" data-nav-folder id="org-usermanagement-nav">
        <button class="nav-group-title nav-subfolder-toggle nav-folder-toggle" type="button" aria-expanded="false">
          <span data-i18n="prod.access.section.userManagement"></span>
          <span class="nav-folder-caret" aria-hidden="true">▸</span>
        </button>
        <div class="nav-folder-content" hidden>
          <div class="nav-subfolder nav-folder" data-nav-folder>
            <button class="nav-group-title nav-subfolder-toggle nav-folder-toggle" type="button" aria-expanded="false">
              <span data-i18n="prod.access.section.userTechnical"></span>
              <span class="nav-folder-caret" aria-hidden="true">▸</span>
            </button>
            <div class="nav-folder-content" hidden>
              <a class="nav-link" href="#users" data-view="users"><span>05</span><span data-i18n="prod.access.section.users"></span></a>
              <a class="nav-link" href="#roles" data-view="roles"><span>06</span><span data-i18n="prod.access.section.roles"></span></a>
            </div>
          </div>
          <div class="nav-subfolder nav-folder" data-nav-folder>
            <button class="nav-group-title nav-subfolder-toggle nav-folder-toggle" type="button" aria-expanded="false">
              <span data-i18n="prod.access.section.userBusiness"></span>
              <span class="nav-folder-caret" aria-hidden="true">▸</span>
            </button>
            <div class="nav-folder-content" hidden>
              <a class="nav-link" href="#user-business" data-view="user-business"><span>07</span><span data-i18n="prod.access.section.userBusiness"></span></a>
              <a class="nav-link" href="#user-groups" data-view="user-groups"><span>08</span><span data-i18n="prod.access.section.userGroups"></span></a>
            </div>
          </div>
        </div>
      </div>`);
  }
  const suppliersLink = document.querySelector('[data-view="suppliers"]');
  const masterDataContent = suppliersLink?.closest(".nav-folder-content");
  if (masterDataContent && !masterDataContent.querySelector("#masterdata-groups-nav")) {
    masterDataContent.insertAdjacentHTML("beforeend", `
      <div class="nav-subfolder nav-folder" data-nav-folder id="masterdata-groups-nav">
        <button class="nav-group-title nav-subfolder-toggle nav-folder-toggle" type="button" aria-expanded="false">
          <span data-i18n="prod.access.section.groupManagement"></span>
          <span class="nav-folder-caret" aria-hidden="true">▸</span>
        </button>
        <div class="nav-folder-content" hidden>
          <a class="nav-link" href="#partner-groups" data-view="partner-groups">
            <span>09</span><span data-i18n="prod.access.section.partnerGroups"></span>
          </a>
          <a class="nav-link" href="#product-groups" data-view="product-groups">
            <span>10</span><span data-i18n="prod.access.section.productGroups"></span>
          </a>
        </div>
      </div>`);
  }
  document.querySelector("main").insertAdjacentHTML("beforeend", `
    <section class="view" id="partner-groups" data-title-key="prod.access.section.partnerGroups">
      <div class="panel">
        <div class="panel-heading">
          <h2 data-i18n="prod.access.section.partnerGroups"></h2>
        </div>
        <p data-i18n="prod.access.groupingInfo"></p>
        <form class="access-form group-form" data-group-kind="partner">
          <label><span data-i18n="prod.access.groupId"></span><input name="groupId" maxlength="120" required></label>
          <label><span data-i18n="prod.access.groupMode"></span>
            <select name="mode">
              <option value="equivalent" data-i18n="prod.access.groupModeEquivalent"></option>
              <option value="different" data-i18n="prod.access.groupModeDifferent"></option>
            </select>
          </label>
          <div class="group-entry-actions">
            <button type="button" class="secondary-button" data-group-add-entry data-group-kind="partner" data-i18n="prod.access.groupAddEntry"></button>
          </div>
          <div data-group-entries data-group-kind="partner"></div>
          <p data-group-form-status="partner" role="status" aria-live="polite"></p>
          <div class="dialog-actions">
            <button type="button" class="secondary-button" data-group-reset="partner" data-i18n="prod.common.cancel"></button>
            <button type="submit" class="primary-button" data-group-save="partner" data-i18n="prod.common.save"></button>
          </div>
        </form>
        <div class="access-filters">
          <label><span data-i18n="prod.access.search"></span><input type="search" data-group-filter="partner"></label>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th data-i18n="prod.access.groupId"></th>
                <th data-i18n="prod.access.groupMode"></th>
                <th data-i18n="prod.common.updated"></th>
                <th data-i18n="prod.access.actions"></th>
              </tr>
            </thead>
            <tbody data-group-table="partner"></tbody>
          </table>
        </div>
      </div>
    </section>
    <section class="view" id="product-groups" data-title-key="prod.access.section.productGroups">
      <div class="panel">
        <div class="panel-heading">
          <h2 data-i18n="prod.access.section.productGroups"></h2>
        </div>
        <p data-i18n="prod.access.groupingInfo"></p>
        <form class="access-form group-form" data-group-kind="product">
          <label><span data-i18n="prod.access.groupId"></span><input name="groupId" maxlength="120" required></label>
          <label><span data-i18n="prod.access.groupMode"></span>
            <select name="mode">
              <option value="equivalent" data-i18n="prod.access.groupModeEquivalent"></option>
              <option value="different" data-i18n="prod.access.groupModeDifferent"></option>
            </select>
          </label>
          <div class="group-entry-actions">
            <button type="button" class="secondary-button" data-group-add-entry data-group-kind="product" data-i18n="prod.access.groupAddEntry"></button>
          </div>
          <div data-group-entries data-group-kind="product"></div>
          <p data-group-form-status="product" role="status" aria-live="polite"></p>
          <div class="dialog-actions">
            <button type="button" class="secondary-button" data-group-reset="product" data-i18n="prod.common.cancel"></button>
            <button type="submit" class="primary-button" data-group-save="product" data-i18n="prod.common.save"></button>
          </div>
        </form>
        <div class="access-filters">
          <label><span data-i18n="prod.access.search"></span><input type="search" data-group-filter="product"></label>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th data-i18n="prod.access.groupId"></th>
                <th data-i18n="prod.access.groupMode"></th>
                <th data-i18n="prod.common.updated"></th>
                <th data-i18n="prod.access.actions"></th>
              </tr>
            </thead>
            <tbody data-group-table="product"></tbody>
          </table>
        </div>
      </div>
    </section>
    <section class="view" id="users" data-title-key="prod.access.section.users">
      <div class="panel"><div class="panel-heading"><h2 data-i18n="prod.access.section.users"></h2>
        <button type="button" class="primary-button" id="user-create" data-i18n="prod.access.create"></button></div>
        <div class="access-filters"><label><span data-i18n="prod.access.search"></span><input id="user-search" type="search"></label>
          <label><span data-i18n="prod.common.status"></span><select id="user-filter"><option value="" data-i18n="prod.access.all"></option>
          <option value="active" data-i18n="prod.access.active"></option><option value="inactive" data-i18n="prod.access.inactive"></option></select></label></div>
        <p data-i18n="prod.registration.visibility"></p>
        <p id="users-status" role="status" aria-live="polite"></p>
        <div class="table-wrap"><table><thead><tr><th data-i18n="prod.profile.name"></th><th data-i18n="prod.profile.email"></th>
          <th data-i18n="prod.access.assignedRoles"></th><th data-i18n="prod.common.status"></th><th data-i18n="prod.access.actions"></th></tr></thead>
          <tbody id="users-body"></tbody></table></div></div>
    </section>
    <section class="view" id="roles" data-title-key="prod.access.section.roles">
      <div class="panel"><h2 data-i18n="prod.access.section.roles"></h2><p data-i18n="prod.access.policy"></p>
        <form id="role-permissions-form"><div id="role-matrix" class="table-wrap"></div>
          <p id="roles-status" role="status" aria-live="polite"></p>
          <button type="submit" class="primary-button" data-i18n="prod.common.save"></button></form></div>
    </section>
    <section class="view" id="user-groups" data-title-key="prod.access.section.userGroups">
      <div class="panel">
        <div class="panel-heading">
          <h2 data-i18n="prod.access.section.userGroups"></h2>
        </div>
        <p data-i18n="prod.access.groupingInfo"></p>
        <form class="access-form group-form" data-group-kind="user">
          <label><span data-i18n="prod.access.groupId"></span><input name="groupId" maxlength="120" required></label>
          <label><span data-i18n="prod.access.groupMode"></span>
            <select name="mode">
              <option value="equivalent" data-i18n="prod.access.groupModeEquivalent"></option>
              <option value="different" data-i18n="prod.access.groupModeDifferent"></option>
            </select>
          </label>
          <div class="group-entry-actions">
            <button type="button" class="secondary-button" data-group-add-entry data-group-kind="user" data-i18n="prod.access.groupAddEntry"></button>
          </div>
          <div data-group-entries data-group-kind="user"></div>
          <p data-group-form-status="user" role="status" aria-live="polite"></p>
          <div class="dialog-actions">
            <button type="button" class="secondary-button" data-group-reset="user" data-i18n="prod.common.cancel"></button>
            <button type="submit" class="primary-button" data-group-save="user" data-i18n="prod.common.save"></button>
          </div>
        </form>
        <div class="access-filters">
          <label><span data-i18n="prod.access.search"></span><input type="search" data-group-filter="user"></label>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th data-i18n="prod.access.groupId"></th>
                <th data-i18n="prod.access.groupMode"></th>
                <th data-i18n="prod.common.updated"></th>
                <th data-i18n="prod.access.actions"></th>
              </tr>
            </thead>
            <tbody data-group-table="user"></tbody>
          </table>
        </div>
      </div>
    </section>
    <section class="view" id="user-business" data-title-key="prod.access.section.userBusiness">
      <div class="panel">
        <div class="panel-heading"><h2 data-i18n="prod.access.section.userBusiness"></h2></div>
        <p data-i18n="prod.access.userBusinessInfo"></p>
        <div class="table-wrap"><table><thead><tr>
          <th data-i18n="prod.profile.name"></th>
          <th data-i18n="prod.profile.email"></th>
          <th data-i18n="prod.access.assignedRoles"></th>
          <th data-i18n="prod.common.status"></th>
        </tr></thead><tbody id="user-business-body"></tbody></table></div>
      </div>
    </section>
    <dialog id="managed-user-dialog"><form id="managed-user-form" class="access-form">
      <h2 id="managed-user-title"></h2><p id="managed-user-id"></p>
      <label><span data-i18n="prod.profile.name"></span><input name="displayName" required maxlength="120"></label>
      <label><span data-i18n="prod.login.email"></span><input name="email" type="email" required></label>
      <label><span data-i18n="prod.access.password"></span><input name="password" type="password" autocomplete="new-password" minlength="12" maxlength="1024"></label>
      <fieldset id="managed-user-roles"><legend data-i18n="prod.access.assignedRoles"></legend></fieldset>
      <label><input name="active" type="checkbox"><span data-i18n="prod.access.active"></span></label>
      <p id="managed-user-status" role="status" aria-live="polite"></p>
      <div class="dialog-actions"><button type="button" class="secondary-button" data-dialog-close data-i18n="prod.common.close"></button>
        <button type="submit" class="primary-button" data-i18n="prod.common.save"></button></div>
    </form></dialog>`);
  const $ = (selector) => document.querySelector(selector);
  const status = (id, message) => { $(id).textContent = message; };
  const errorMessage = (error) => error?.message || t("prod.common.loadFailed");
  const groupKinds = ["partner", "product", "user"];
  const groupSections = { partner: "partner-groups", product: "product-groups", user: "user-groups" };
  const groupState = Object.fromEntries(groupKinds.map((kind) => [kind, {
    groups: [],
    options: [],
    roleOptions: [],
    filter: "",
    editing: null,
    draft: { groupId: "", mode: "equivalent", entries: [{ sequenceId: 1, memberKeys: [], organizationRoles: [] }] },
  }]));
  const mapGroupForDraft = (group) => ({
    groupId: group.groupId,
    mode: group.mode,
    entries: (group.entries ?? []).map((entry, index) => ({
      sequenceId: Number(entry.sequenceId ?? (index + 1)),
      memberKeys: [...(entry.memberKeys ?? [])],
      organizationRoles: [...(entry.organizationRoles ?? [])],
    })),
  });
  const createGroupDraft = (mode = "equivalent") => ({
    groupId: "",
    mode,
    entries: [{ sequenceId: 1, memberKeys: [], organizationRoles: [] }],
  });
  const normalizeDraftForMode = (draft) => {
    if (draft.mode === "equivalent") {
      draft.entries = [draft.entries[0] ?? { sequenceId: 1, memberKeys: [], organizationRoles: [] }];
      draft.entries[0].sequenceId = 1;
      draft.entries[0].organizationRoles = [];
      return;
    }
    if (!draft.entries.length) draft.entries = [{ sequenceId: 1, memberKeys: [], organizationRoles: [] }];
    draft.entries = draft.entries.map((entry, index) => ({
      sequenceId: Number(entry.sequenceId ?? (index + 1)),
      memberKeys: [...(entry.memberKeys ?? [])],
      organizationRoles: [...(entry.organizationRoles ?? [])],
    }));
  };
  const groupModeLabel = (mode) => t(mode === "different" ? "prod.access.groupModeDifferent" : "prod.access.groupModeEquivalent");
  const formatGroupUpdatedAt = (value) => {
    if (!value) return "—";
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? "—" : parsed.toLocaleString();
  };
  function renderGroupForm(kind) {
    const state = groupState[kind];
    if (!state) return;
    normalizeDraftForMode(state.draft);
    const form = $(`.group-form[data-group-kind="${kind}"]`);
    const entriesHost = document.querySelector(`[data-group-entries="${kind}"]`);
    if (!form || !entriesHost) return;
    form.elements.groupId.value = state.draft.groupId;
    form.elements.mode.value = state.draft.mode;
    const readonlyGroupId = Boolean(state.editing);
    form.elements.groupId.readOnly = readonlyGroupId;
    const editable = canEdit(groupSections[kind]);
    form.querySelector('[data-group-save]')?.toggleAttribute("disabled", !editable);
    form.querySelector('[data-group-add-entry]')?.toggleAttribute("disabled", !editable);
    form.querySelector('[data-group-reset]')?.toggleAttribute("disabled", !editable);
    entriesHost.innerHTML = state.draft.entries.map((entry, index) => {
      const optionRows = state.options.map((option) => {
        const detailText = Object.values(option.details ?? {}).filter(Boolean).join(" · ");
        const text = detailText ? `${option.label} — ${detailText}` : option.label;
        const selected = entry.memberKeys.includes(option.key) ? "selected" : "";
        return `<option value="${esc(option.key)}" ${selected}>${esc(text)}</option>`;
      }).join("");
      const roleSelection = state.draft.mode === "different"
        ? `<fieldset><legend>${esc(t("prod.access.groupRoles"))}</legend>${state.roleOptions.map((role) => `
            <label class="access-check">
              <input type="checkbox" data-group-role data-kind="${kind}" data-entry-index="${index}" value="${esc(role)}"
                ${entry.organizationRoles.includes(role) ? "checked" : ""} ${editable ? "" : "disabled"}>
              ${esc(labelFor("prod.role", role))}
            </label>`).join("")}</fieldset>`
        : "";
      return `<div class="group-entry" data-kind="${kind}" data-entry-index="${index}">
        <h3>${esc(t("prod.access.groupEntry"))} ${index + 1}</h3>
        <label><span>${esc(t("prod.access.groupSequence"))}</span>
          <input type="number" min="1" data-group-sequence data-kind="${kind}" data-entry-index="${index}" value="${entry.sequenceId}"
            ${state.draft.mode === "equivalent" || !editable ? "disabled" : ""}>
        </label>
        <label><span>${esc(t("prod.access.groupMembers"))}</span>
          <select multiple size="8" data-group-members data-kind="${kind}" data-entry-index="${index}" ${editable ? "" : "disabled"}>${optionRows}</select>
        </label>
        ${roleSelection}
        ${state.draft.entries.length > 1 ? `<button type="button" class="danger-button" data-group-remove-entry data-kind="${kind}" data-entry-index="${index}" ${editable ? "" : "disabled"}>${esc(t("prod.common.delete"))}</button>` : ""}
      </div>`;
    }).join("");
  }
  function renderGroupTable(kind) {
    const state = groupState[kind];
    const table = document.querySelector(`[data-group-table="${kind}"]`);
    if (!state || !table) return;
    const filter = state.filter.trim().toLowerCase();
    const groups = state.groups.filter((group) => !filter
      || group.groupId.toLowerCase().includes(filter)
      || group.mode.toLowerCase().includes(filter));
    if (!groups.length) {
      table.innerHTML = `<tr><td colspan="4">${esc(t("prod.common.empty"))}</td></tr>`;
      return;
    }
    table.innerHTML = groups.map((group) => `<tr>
      <td>${esc(group.groupId)}</td>
      <td>${esc(groupModeLabel(group.mode))}</td>
      <td>${esc(formatGroupUpdatedAt(group.updatedAt))}</td>
      <td>
        <button type="button" class="secondary-button" data-group-edit="${esc(group.groupId)}" data-kind="${kind}" ${canEdit(groupSections[kind]) ? "" : "disabled"}>${esc(t("prod.access.details"))}</button>
        <button type="button" class="danger-button" data-group-delete="${esc(group.groupId)}" data-kind="${kind}" ${canEdit(groupSections[kind]) ? "" : "disabled"}>${esc(t("prod.common.delete"))}</button>
      </td>
    </tr>`).join("");
  }
  function resetGroupForm(kind) {
    const state = groupState[kind];
    if (!state) return;
    state.editing = null;
    state.draft = createGroupDraft();
    status(`[data-group-form-status="${kind}"]`, "");
    renderGroupForm(kind);
  }
  async function loadGroup(kind) {
    const state = groupState[kind];
    if (!state) return;
    if (!canRead(groupSections[kind])) {
      state.groups = [];
      state.options = [];
      state.roleOptions = [];
      state.filter = "";
      state.editing = null;
      state.draft = createGroupDraft();
      return;
    }
    const result = await api(`/api/v1/admin/${kind}-groups`);
    state.groups = result.groups ?? [];
    state.options = result.options ?? [];
    state.roleOptions = result.roleOptions ?? [];
    if (state.editing && !state.groups.some((group) => group.groupId === state.editing)) {
      state.editing = null;
      state.draft = createGroupDraft();
    }
  }
  async function saveGroup(kind) {
    if (!canEdit(groupSections[kind])) return;
    const state = groupState[kind];
    const form = document.querySelector(`.group-form[data-group-kind="${kind}"]`);
    if (!state || !form) return;
    const groupId = String(form.elements.groupId.value || "").trim();
    state.draft.groupId = groupId;
    state.draft.mode = String(form.elements.mode.value || "equivalent");
    normalizeDraftForMode(state.draft);
    const exists = state.groups.some((group) => group.groupId === groupId);
    if (!groupId) {
      status(`[data-group-form-status="${kind}"]`, t("prod.access.groupIdRequired"));
      return;
    }
    if (!state.editing && exists) {
      status(`[data-group-form-status="${kind}"]`, t("prod.access.groupIdDuplicate"));
      return;
    }
    if (!state.draft.entries.length || state.draft.entries.some((entry) => !entry.memberKeys.length)) {
      status(`[data-group-form-status="${kind}"]`, t("prod.access.groupMembersRequired"));
      return;
    }
    if (state.draft.mode === "different") {
      const duplicateSequence = new Set();
      for (const entry of state.draft.entries) {
        if (!entry.organizationRoles.length) {
          status(`[data-group-form-status="${kind}"]`, t("prod.access.groupRolesRequired"));
          return;
        }
        if (duplicateSequence.has(entry.sequenceId)) {
          status(`[data-group-form-status="${kind}"]`, t("prod.access.groupSequenceDuplicate"));
          return;
        }
        duplicateSequence.add(entry.sequenceId);
      }
    }
    const submit = form.querySelector('[data-group-save]');
    submit.disabled = true;
    try {
      const body = {
        groupId,
        mode: state.draft.mode,
        entries: state.draft.entries.map((entry, index) => ({
          sequenceId: state.draft.mode === "equivalent" ? 1 : Number(entry.sequenceId || (index + 1)),
          memberKeys: [...entry.memberKeys],
          organizationRoles: state.draft.mode === "different" ? [...entry.organizationRoles] : [],
        })),
      };
      if (state.editing) {
        await api(`/api/v1/admin/${kind}-groups/${encodeURIComponent(state.editing)}`, { method: "PATCH", body });
      } else {
        await api(`/api/v1/admin/${kind}-groups`, { method: "POST", body });
      }
      await loadGroup(kind);
      resetGroupForm(kind);
      renderGroupTable(kind);
      status(`[data-group-form-status="${kind}"]`, t("prod.access.saved"));
    } catch (error) {
      status(`[data-group-form-status="${kind}"]`, errorMessage(error));
    } finally {
      submit.disabled = false;
    }
  }
  function editGroup(kind, groupId) {
    const state = groupState[kind];
    if (!state) return;
    const group = state.groups.find((candidate) => candidate.groupId === groupId);
    if (!group) return;
    state.editing = group.groupId;
    state.draft = mapGroupForDraft(group);
    renderGroupForm(kind);
    status(`[data-group-form-status="${kind}"]`, "");
  }
  async function deleteGroup(kind, groupId) {
    if (!canEdit(groupSections[kind])) return;
    if (!confirm(t("prod.access.deleteConfirm", { name: groupId }))) return;
    try {
      await api(`/api/v1/admin/${kind}-groups/${encodeURIComponent(groupId)}`, { method: "DELETE" });
      await loadGroup(kind);
      if (groupState[kind].editing === groupId) resetGroupForm(kind);
      renderGroupTable(kind);
      status(`[data-group-form-status="${kind}"]`, t("prod.access.saved"));
    } catch (error) {
      status(`[data-group-form-status="${kind}"]`, errorMessage(error));
    }
  }
  for (const kind of groupKinds) {
    document.querySelector(`.group-form[data-group-kind="${kind}"]`)?.addEventListener("submit", (event) => {
      event.preventDefault();
      saveGroup(kind);
    });
    document.querySelector(`.group-form[data-group-kind="${kind}"] [name="mode"]`)?.addEventListener("change", (event) => {
      const state = groupState[kind];
      state.draft.mode = String(event.target.value || "equivalent");
      normalizeDraftForMode(state.draft);
      renderGroupForm(kind);
    });
    document.querySelector(`[data-group-add-entry][data-group-kind="${kind}"]`)?.addEventListener("click", () => {
      if (!canEdit(groupSections[kind])) return;
      const state = groupState[kind];
      state.draft.mode = String(document.querySelector(`.group-form[data-group-kind="${kind}"] [name="mode"]`)?.value || "different");
      if (state.draft.mode === "equivalent") return;
      state.draft.entries.push({ sequenceId: state.draft.entries.length + 1, memberKeys: [], organizationRoles: [] });
      renderGroupForm(kind);
    });
    document.querySelector(`[data-group-reset="${kind}"]`)?.addEventListener("click", () => resetGroupForm(kind));
    document.querySelector(`[data-group-filter="${kind}"]`)?.addEventListener("input", (event) => {
      groupState[kind].filter = String(event.target.value || "");
      renderGroupTable(kind);
    });
    document.querySelector(`[data-group-entries="${kind}"]`)?.addEventListener("change", (event) => {
      const target = event.target;
      const state = groupState[kind];
      const index = Number(target.dataset.entryIndex);
      const entry = state.draft.entries[index];
      if (!entry) return;
      if (target.matches("[data-group-sequence]")) {
        entry.sequenceId = Math.max(1, Number(target.value || (index + 1)));
      } else if (target.matches("[data-group-members]")) {
        entry.memberKeys = [...target.selectedOptions].map((option) => option.value);
      } else if (target.matches("[data-group-role]")) {
        const selected = new Set(entry.organizationRoles);
        if (target.checked) selected.add(target.value);
        else selected.delete(target.value);
        entry.organizationRoles = [...selected];
      }
    });
    document.querySelector(`[data-group-entries="${kind}"]`)?.addEventListener("click", (event) => {
      const removeButton = event.target.closest("[data-group-remove-entry]");
      if (!removeButton || !canEdit(groupSections[kind])) return;
      const index = Number(removeButton.dataset.entryIndex);
      const state = groupState[kind];
      state.draft.entries.splice(index, 1);
      normalizeDraftForMode(state.draft);
      renderGroupForm(kind);
    });
    document.querySelector(`[data-group-table="${kind}"]`)?.addEventListener("click", (event) => {
      const editButton = event.target.closest("[data-group-edit]");
      if (editButton) { editGroup(kind, editButton.dataset.groupEdit); return; }
      const deleteButton = event.target.closest("[data-group-delete]");
      if (deleteButton) deleteGroup(kind, deleteButton.dataset.groupDelete);
    });
  }
  function renderUserBusiness() {
    const body = $("#user-business-body");
    if (!body) return;
    body.innerHTML = users.length
      ? users.map((user) => `<tr>
          <td>${esc(user.displayName)}</td>
          <td>${esc(user.email)}</td>
          <td>${(user.roles ?? [user.role]).map((role) => esc(labelFor("prod.role", role))).join(", ")}</td>
          <td>${esc(t(user.active ? "prod.access.active" : "prod.access.inactive"))}</td>
        </tr>`).join("")
      : `<tr><td colspan="4">${esc(t("prod.common.empty"))}</td></tr>`;
  }
  function renderUsers() {
    const search = $("#user-search").value.toLowerCase();
    const filter = $("#user-filter").value;
    $("#user-create").hidden = !canEdit("users");
    const visible = users.filter((user) =>
      `${user.displayName} ${user.email}`.toLowerCase().includes(search)
      && (!filter || user.active === (filter === "active")));
    $("#users-body").innerHTML = visible.length ? visible.map((user) => `<tr>
      <td>${esc(user.displayName)}</td><td>${esc(user.email)}</td>
      <td>${(user.roles ?? [user.role]).map((role) => esc(labelFor("prod.role", role))).join(", ")}</td>
      <td>${esc(t(user.active ? "prod.access.active" : "prod.access.inactive"))}</td>
      <td><button type="button" class="secondary-button" data-user-edit="${esc(user.id)}">${esc(t("prod.access.details"))}</button>
        ${canEdit("users") && !isProtectedSystemUser(user) && user.id !== currentUser()?.id ? `
          <button type="button" class="secondary-button" data-user-toggle="${esc(user.id)}">${esc(t(user.active ? "prod.access.deactivate" : "prod.access.activate"))}</button>
          <button type="button" class="danger-button" data-user-delete="${esc(user.id)}">${esc(t("prod.common.delete"))}</button>` : ""}</td></tr>`).join("")
      : `<tr><td colspan="5">${esc(t("prod.common.empty"))}</td></tr>`;
  }
  function renderRoles() {
    if (!matrix) return;
    $("#role-matrix").innerHTML = `<table><thead><tr><th>${esc(t("prod.profile.role"))}</th>
      ${sections.map((section) => `<th>${esc(title(section))}</th>`).join("")}</tr></thead><tbody>
      ${matrix.roles.map((role) => `<tr><th>${esc(labelFor("prod.role", role))}</th>${sections.map((section) => {
        const row = matrix.permissions.find((entry) => entry.role === role && entry.section === section)
          ?? { role, section, read: false, write: false, locked: role === "system_admin" || ["users", "roles"].includes(section) };
        const disabled = row.locked || !canEdit("roles");
        return `<td>${["read", "write"].map((action) => `<label class="access-check">
          <input type="checkbox" data-role="${role}" data-section="${section}" data-permission="${action}"
            ${row[action] ? "checked" : ""} ${disabled ? "disabled" : ""}
            aria-label="${esc(`${labelFor("prod.role", role)}: ${title(section)} - ${t(`prod.access.${action}`)}`)}">
          ${esc(t(`prod.access.${action}`))}</label>`).join("")}</td>`;
      }).join("")}</tr>`).join("")}</tbody></table>`;
    $("#role-permissions-form button[type=submit]").hidden = !canEdit("roles");
  }
  function openUser(user = null) {
    editing = user;
    const form = $("#managed-user-form");
    form.reset();
    $("#managed-user-title").textContent = t(user ? "prod.access.details" : "prod.access.create");
    $("#managed-user-id").textContent = user ? `ID: ${user.id}` : "";
    form.elements.displayName.value = user?.displayName ?? "";
    form.elements.email.value = user?.email ?? "";
    form.elements.password.required = !user;
    form.elements.active.checked = user?.active ?? true;
    const roleNames = assignableUserRoles(currentUser());
    if (isProtectedSystemUser(user) && !roleNames.includes("system_admin")) roleNames.unshift("system_admin");
    $("#managed-user-roles").innerHTML = `<legend>${esc(t("prod.access.assignedRoles"))}</legend>${roleNames.map((role) =>
      `<label class="access-check"><input type="checkbox" name="roles" value="${role}"
      ${(user?.roles ?? [user?.role]).includes(role) ? "checked" : ""}>${esc(labelFor("prod.role", role))}</label>`).join("")}`;
    const writable = canEdit("users") && !isProtectedSystemUser(user);
    for (const control of form.querySelectorAll("input")) control.disabled = !writable;
    if (user?.id === currentUser()?.id) {
      form.elements.active.disabled = true;
      for (const input of form.querySelectorAll('[name="roles"]')) input.disabled = true;
    }
    form.querySelector('[type="submit"]').hidden = !writable;
    status("#managed-user-status", isProtectedSystemUser(user) ? t("prod.access.systemProtected")
      : currentUser()?.role === "system_admin" ? t("prod.access.systemExclusive") : "");
    $("#managed-user-dialog").showModal();
  }
  $("#user-search").addEventListener("input", renderUsers);
  $("#user-filter").addEventListener("change", renderUsers);
  $("#user-create").addEventListener("click", () => { if (canEdit("users")) openUser(); });
  $("#managed-user-roles").addEventListener("change", (event) => {
    const input = event.target.closest('[name="roles"]');
    if (!input || input.disabled || !canEdit("users") || isProtectedSystemUser(editing)) return;
    const controls = [...$("#managed-user-roles").querySelectorAll('[name="roles"]')];
    const selected = selectUserRoles(controls.filter((control) => control.checked).map((control) => control.value),
      input.value, input.checked);
    for (const control of controls) control.checked = selected.includes(control.value);
  });
  $("#users-body").addEventListener("click", async (event) => {
    const button = event.target.closest("button");
    if (!button) return;
    const id = button.dataset.userEdit ?? button.dataset.userToggle ?? button.dataset.userDelete;
    const user = users.find((item) => item.id === id);
    if (!user) return;
    if (button.dataset.userEdit) { openUser(user); return; }
    if (!canEdit("users") || isProtectedSystemUser(user)) return;
    if (button.dataset.userDelete && !confirm(t("prod.access.deleteConfirm", { name: user.displayName }))) return;
    button.disabled = true;
    try {
      await api(`/api/v1/admin/users/${encodeURIComponent(id)}`, button.dataset.userDelete
        ? { method: "DELETE" } : { method: "PATCH", body: { active: !user.active } });
      await refresh();
      status("#users-status", t("prod.access.saved"));
    } catch (error) { status("#users-status", errorMessage(error)); }
    finally { button.disabled = false; }
  });
  $("#managed-user-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!canEdit("users") || isProtectedSystemUser(editing)) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const selected = data.getAll("roles");
    const ownAccount = editing?.id === currentUser()?.id;
    if (!ownAccount && !selected.length) { status("#managed-user-status", t("prod.access.roleRequired")); return; }
    const body = { email: String(data.get("email")), displayName: String(data.get("displayName")),
      ...(ownAccount ? {} : { roles: selected, active: data.has("active") }),
      ...(data.get("password") ? { password: String(data.get("password")) } : {}) };
    const needsLogin = ownAccount && (body.email.toLowerCase() !== editing.email || Boolean(body.password));
    const submit = form.querySelector('[type="submit"]');
    submit.disabled = true;
    try {
      await api(`/api/v1/admin/users${editing ? `/${encodeURIComponent(editing.id)}` : ""}`, {
        method: editing ? "PATCH" : "POST", body,
      });
      form.reset();
      $("#managed-user-dialog").close();
      if (needsLogin) { reauthenticate(); return; }
      await refresh();
      status("#users-status", t("prod.access.saved"));
    } catch (error) { status("#managed-user-status", errorMessage(error)); }
    finally { submit.disabled = false; }
  });
  $("#role-matrix").addEventListener("change", (event) => {
    const input = event.target.closest("[data-permission]");
    if (!input || !canEdit("roles")) return;
    const row = matrix.permissions.find((entry) => entry.role === input.dataset.role && entry.section === input.dataset.section);
    if (!row || row.locked) return;
    row[input.dataset.permission] = input.checked;
    if (input.dataset.permission === "write" && input.checked) row.read = true;
    if (input.dataset.permission === "read" && !input.checked) row.write = false;
    renderRoles();
  });
  $("#role-permissions-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!canEdit("roles") || !matrix) return;
    const submit = event.currentTarget.querySelector('[type="submit"]');
    submit.disabled = true;
    try {
      await api("/api/v1/admin/roles", { method: "PUT", body: { permissions: matrix.permissions
        .filter((entry) => entry.role !== "system_admin")
        .map(({ role, section, read, write }) => ({ role, section, read, write })) } });
      await refresh();
      status("#roles-status", t("prod.access.saved"));
    } catch (error) { status("#roles-status", errorMessage(error)); }
    finally { submit.disabled = false; }
  });
  return {
    async load() {
      users = [];
      matrix = null;
      await Promise.all([
        ...groupKinds.map((kind) => loadGroup(kind)),
        (canRead("users") || canRead("user-business")) ? api("/api/v1/admin/users").then((result) => { users = result; }) : Promise.resolve(),
        canRead("roles") ? api("/api/v1/admin/roles").then((result) => { matrix = result; }) : Promise.resolve(),
      ]);
    },
    render() {
      for (const kind of groupKinds) {
        renderGroupForm(kind);
        renderGroupTable(kind);
      }
      renderUsers();
      renderRoles();
      renderUserBusiness();
    },
    clear() {
      users = [];
      matrix = null;
      for (const kind of groupKinds) {
        groupState[kind].groups = [];
        groupState[kind].options = [];
        groupState[kind].roleOptions = [];
        groupState[kind].filter = "";
        groupState[kind].editing = null;
        groupState[kind].draft = createGroupDraft();
        document.querySelector(`[data-group-table="${kind}"]`)?.replaceChildren();
        document.querySelector(`[data-group-entries="${kind}"]`)?.replaceChildren();
      }
      $("#users-body").replaceChildren();
      $("#role-matrix").replaceChildren();
      $("#user-business-body")?.replaceChildren();
    },
  };
}
