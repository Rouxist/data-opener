"use strict";

const byId = (id) => document.getElementById(id);
const apiHeader = { "X-Data-Opener": "1" };
const pageSize = 200;
const formatter = new Intl.NumberFormat();
const tabs = [...document.querySelectorAll("[data-tab]")];
const filterRows = byId("filter-rows");
const datasets = new Map();

let source;
let view;
let filterRowNumber = 0;
let busy = false;
let canSwitchDatasets = false;
let cancelOperation = null;
let savedTabs = [];
let sessionRequest = 0;
let sessionWrite = Promise.resolve("");
let reselectTab;

async function api(path, method = "GET", data) {
  const headers = { ...apiHeader };
  if (data !== undefined) headers["Content-Type"] = "application/json";
  const body = data === undefined ? undefined : JSON.stringify(data);
  const response = await fetch("/api/" + path, {
    method, headers, body,
    keepalive: path === "session" && method === "PUT" && body.length < 16000,
  });
  if (response.status === 204) return;
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `Request failed (${response.status}).`);
  return payload;
}

function showError(message = "") {
  byId("error").textContent = message;
  byId("error").hidden = !message;
}

function updateControls() {
  for (const control of document.querySelectorAll("main button:not(#cancel), main input, main select")) {
    const navigation = control.parentElement.id === "dataset-tabs" || control.parentElement.id === "tabs";
    control.disabled = busy && !(canSwitchDatasets && navigation);
  }
  if (busy || !view) return;
  byId("previous").disabled = view.offset === 0;
  byId("next").disabled = !view.preview?.has_more;
}

function operation(label = "", cancel = null, allowSwitching = false) {
  busy = Boolean(label);
  canSwitchDatasets = allowSwitching;
  cancelOperation = cancel;
  byId("operation").hidden = !busy;
  byId("operation-label").textContent = label;
  byId("progress").removeAttribute("value");
  byId("cancel").hidden = !cancel;
  byId("cancel").disabled = false;
  updateControls();
}

function progress(value) {
  byId("progress").max = 100;
  if (value === undefined) byId("progress").removeAttribute("value");
  else byId("progress").value = value;
}

byId("cancel").addEventListener("click", async () => {
  byId("cancel").disabled = true;
  byId("operation-label").textContent = "Cancelling…";
  try {
    await cancelOperation?.();
  } catch (error) {
    byId("cancel").disabled = false;
    showError(error.message);
  }
});

function chooseTab(name) {
  view.tab = name;
  for (const button of tabs) {
    const selected = button.dataset.tab === name;
    byId(button.dataset.tab).hidden = !selected;
    if (selected) button.setAttribute("aria-current", "true");
    else button.removeAttribute("aria-current");
  }
}

for (const button of tabs) button.addEventListener("click", () => {
  if (view.tab === button.dataset.tab) return;
  chooseTab(button.dataset.tab);
  saveViewSettings(source);
});

function upload(file, xhr) {
  return new Promise((resolve, reject) => {
    xhr.open("PUT", "/api/upload?name=" + encodeURIComponent(file.name));
    for (const [key, value] of Object.entries(apiHeader)) xhr.setRequestHeader(key, value);
    xhr.responseType = "json";
    xhr.upload.addEventListener("progress", (event) => {
      if (event.lengthComputable) progress(100 * event.loaded / event.total);
    });
    xhr.upload.addEventListener("load", () => {
      operation("Reading file schema…");
    });
    xhr.addEventListener("load", () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve(xhr.response);
      else reject(new Error(xhr.response?.error || `Could not open the file (${xhr.status}).`));
    });
    xhr.addEventListener("error", () => reject(new Error("Could not reach the local viewer.")));
    xhr.addEventListener("abort", () => resolve(null));
    xhr.send(file);
  });
}

function formattedSize(bytes) {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024;
    unit += 1;
  }
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(bytes) + " " + units[unit];
}

function renderFileMeta() {
  const metadata = [
    formattedSize(source.size),
    `${formatter.format(source.columns.length)} ${source.columns.length === 1 ? "column" : "columns"}`,
    view.totalRowLabel,
  ];
  byId("file-meta").textContent = metadata.filter(Boolean).join(" · ");
}

function renderDatasetTabs() {
  const buttons = [];
  for (const dataset of datasets.values()) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = dataset.name;
    button.title = dataset.name;
    if (dataset === source) button.setAttribute("aria-current", "true");
    button.addEventListener("click", () => {
      if (dataset === source) {
        if (!busy && !view.preview) loadPreview(dataset);
        return;
      }
      showError();
      showDataset(dataset);
      byId("dataset-tabs").querySelector('[aria-current="true"]').focus();
      if (!busy && !view.preview) loadPreview(dataset);
    });
    buttons.push(button);
  }
  byId("dataset-tabs").replaceChildren(...buttons);
  byId("dataset-bar").hidden = buttons.length === 0;
}

async function refreshSavedTabs() {
  const request = ++sessionRequest;
  byId("saved-tabs").hidden = true;
  if (!datasets.size) {
    try {
      const { tabs } = await api("session");
      if (request !== sessionRequest || datasets.size) return;
      savedTabs = tabs;
    } catch {
      if (request !== sessionRequest) return;
      savedTabs = [];
    }
  }
  const entries = datasets.size ? savedTabs.filter(({ path }) => !path) : savedTabs;
  const rows = entries.map((entry) => {
    const { name, path } = entry;
    const row = document.createElement("li");
    const title = document.createElement("strong");
    title.textContent = name;
    row.append(title);
    if (path) {
      const location = document.createElement("p");
      location.className = "muted";
      location.textContent = path;
      row.append(location);
    } else {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = "Choose again";
      button.setAttribute("aria-label", `Choose again: ${name}`);
      button.disabled = busy;
      button.addEventListener("click", () => {
        reselectTab = entry;
        byId("file-input").click();
      });
      row.append(button);
    }
    return row;
  });
  byId("saved-tabs-list").replaceChildren(...rows);
  byId("restore-tabs").hidden = !entries.some(({ path }) => path);
  byId("saved-tabs").hidden = rows.length === 0;
}

function saveTabSession() {
  const settings = Object.fromEntries([...datasets].map(([id, { view }]) => [id, {
    row_count: view.rowCount, offset: view.offset, view: view.tab, filters: view.filters,
  }]));
  const snapshot = { datasets: [...datasets.keys()], settings };
  sessionWrite = sessionWrite.then(() => api("session", "PUT", snapshot))
    .then(() => "", () => "Could not save the open tabs and query settings.");
  return sessionWrite;
}

async function saveViewSettings(dataset) {
  if (!dataset.tab_sessions) return;
  const error = await saveTabSession();
  if (error) showError(error);
}

function addDataset(opened, settings = {}) {
  const savedFilters = settings.filters ?? [];
  const filters = savedFilters.map(({ name, type, operator, value }) => ({
    column: opened.columns.findIndex((column) => column.name === name && column.type === type),
    operator, value,
  }));
  const schemaChanged = filters.some(({ column }) => column === -1);
  const restoredFilters = schemaChanged ? [] : filters;
  const rowCount = settings.row_count ?? 20;
  opened.view = {
    tab: settings.view ?? "preview", drafts: restoredFilters, filters: restoredFilters, columnSearch: "",
    rowCount, offset: schemaChanged ? 0 : (settings.offset ?? 0),
    preview: null, info: null, describe: null, matchCount: "", totalRowLabel: "",
    restoreNotice: schemaChanged ? "Saved filters could not be restored because a filter column changed." : "",
  };
  datasets.set(opened.id, opened);
}

byId("restore-tabs").addEventListener("click", async () => {
  if (busy || datasets.size) return;
  showError();
  operation("Restoring saved tabs…");
  const unavailable = [];
  const needsSelection = savedTabs.filter(({ path }) => !path).map(({ name }) => name);
  let saveError = "";
  try {
    for (const { name, path, settings } of savedTabs) {
      if (!path) continue;
      try {
        addDataset(await api("open", "POST", { path }), settings);
      } catch {
        unavailable.push(name);
      }
    }
    if (datasets.size) {
      showDataset(datasets.values().next().value);
      saveError = await saveTabSession();
    }
  } finally {
    operation();
  }
  if (source) {
    byId("filename").focus();
    await loadPreview(source);
  }
  const messages = [
    unavailable.length && `Could not reopen ${unavailable.join(", ")}.`,
    needsSelection.length && `Use + Open file, then Choose again for ${needsSelection.join(", ")}.`,
    saveError,
  ].filter(Boolean);
  if (messages.length) showError([byId("error").textContent, ...messages].filter(Boolean).join(" "));
});

function showDataset(dataset) {
  if (view) {
    view.drafts = readFilterRows();
    view.columnSearch = byId("column-search").value;
  }
  source = dataset;
  view = dataset?.view;
  byId("welcome").hidden = Boolean(view);
  byId("viewer").hidden = !view;
  if (view) {
    byId("row-count").value = view.rowCount;
    byId("filename").textContent = source.name;
    renderFileMeta();
    resetFilterRows(view.drafts);
    byId("column-search").value = view.columnSearch;
    renderFilterScope();
    renderPreview();
    renderInfo();
    renderDescribe();
    chooseTab(view.tab);
  } else {
    refreshSavedTabs();
  }
  renderDatasetTabs();
  updateControls();
}

byId("open-another").addEventListener("click", () => {
  const first = datasets.values().next().value;
  if (first && !first.multiple_datasets) {
    showError("Restart Data Opener to open multiple files.");
    return;
  }
  showError();
  showDataset(undefined);
  byId("path").value = "";
  byId("path").focus();
});

async function openFile(file, path, savedTab) {
  if (busy) return;
  showError();
  let saveError = "";
  try {
    let opened;
    if (file) {
      const xhr = new XMLHttpRequest();
      operation("Reading " + file.name + "…", () => xhr.abort());
      opened = await upload(file, xhr);
    } else {
      operation("Reading file schema…");
      opened = await api("open", "POST", { path });
    }
    if (!opened) return;
    addDataset(opened, savedTab?.settings);
    if (savedTab) savedTabs = savedTabs.filter((entry) => entry !== savedTab);
    showDataset(opened);
    if (opened.tab_sessions) saveError = await saveTabSession();
  } catch (error) {
    showError(error.message);
    return;
  } finally {
    operation();
  }
  byId("filename").focus();
  await loadPreview(source);
  if (saveError) showError([byId("error").textContent, saveError].filter(Boolean).join(" "));
}

byId("choose-file").addEventListener("click", () => {
  reselectTab = undefined;
  byId("file-input").click();
});
byId("file-input").addEventListener("change", (event) => {
  const file = event.target.files[0];
  const savedTab = reselectTab;
  reselectTab = undefined;
  event.target.value = "";
  if (file && savedTab && file.name !== savedTab.name) {
    showError(`Choose ${savedTab.name} to restore its saved settings.`);
    return;
  }
  if (file) openFile(file, null, savedTab);
});
byId("path-form").addEventListener("submit", (event) => {
  event.preventDefault();
  openFile(null, byId("path").value);
});

const dropZone = byId("drop-zone");
for (const name of ["dragenter", "dragover"]) {
  dropZone.addEventListener(name, (event) => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    if (!busy) dropZone.classList.add("dragging");
  });
}
dropZone.addEventListener("dragleave", (event) => {
  if (!dropZone.contains(event.relatedTarget)) dropZone.classList.remove("dragging");
});
dropZone.addEventListener("drop", (event) => {
  event.preventDefault();
  dropZone.classList.remove("dragging");
  const file = event.dataTransfer.files[0];
  if (file) openFile(file);
});
window.addEventListener("dragover", (event) => {
  if (event.dataTransfer.types.includes("Files")) event.preventDefault();
});
window.addEventListener("drop", (event) => {
  if (event.dataTransfer.types.includes("Files")) event.preventDefault();
});

byId("close-file").addEventListener("click", async () => {
  showError();
  operation("Closing file…");
  try {
    await sessionWrite;
    await api("dataset/" + source.id, "DELETE");
    const ordered = [...datasets.values()];
    const index = ordered.indexOf(source);
    datasets.delete(source.id);
    const saveError = source.tab_sessions ? await saveTabSession() : "";
    showDataset(ordered[index + 1] ?? ordered[index - 1]);
    if (saveError) showError(saveError);
  } catch (error) {
    showError(error.message);
  } finally {
    operation();
    byId(source ? "filename" : "path").focus();
  }
});

window.addEventListener("pagehide", (event) => {
  if (event.persisted) return;
  for (const id of datasets.keys()) {
    fetch("/api/dataset/" + id, { method: "DELETE", headers: apiHeader, keepalive: true }).catch(() => {});
  }
});

function renderTable(container, headings, rows, { empty, data = false } = {}) {
  if (!rows.length && empty) {
    const message = document.createElement("p");
    message.className = "empty";
    message.textContent = empty;
    container.replaceChildren(message);
    return;
  }
  const scroll = document.createElement("div");
  scroll.className = "table-scroll";
  scroll.tabIndex = 0;
  scroll.setAttribute("role", "region");
  scroll.setAttribute("aria-label", container.closest("section").getAttribute("aria-label") + " table");
  const table = document.createElement("table");
  if (data) table.className = "data-table";
  const header = table.createTHead().insertRow();
  for (const name of headings) {
    const cell = document.createElement("th");
    cell.scope = "col";
    cell.textContent = name;
    header.append(cell);
  }
  const body = table.createTBody();
  for (const row of rows) {
    const tr = body.insertRow();
    for (const value of row) {
      const cell = tr.insertCell();
      const content = document.createElement("span");
      content.textContent = value === null ? "NULL" : String(value);
      if (value === null) content.className = "null";
      if (data && typeof value === "string") content.title = value;
      cell.append(content);
    }
  }
  scroll.append(table);
  container.replaceChildren(scroll);
}

function renderInfo() {
  const result = view.info;
  byId("count-label").textContent = result
    ? (view.filters.length ? matchingRows(result.row_count) : displayCount(result.row_count) + " rows")
    : "Count rows and non-null values on demand.";
  const term = byId("column-search").value.toLowerCase();
  const rows = source.columns
    .map(({ name, type }, index) => [name, type, result ? displayCount(result.non_null[index]) : "—"])
    .filter(([name]) => name.toLowerCase().includes(term));
  renderTable(byId("info-table"), ["Column", "Type", "Non-null"], rows,
    { empty: "No matching columns." });
}
byId("column-search").addEventListener("input", renderInfo);
byId("copy-columns").addEventListener("click", async () => {
  try {
    const names = JSON.stringify(source.columns.map(({ name }) => name));
    await navigator.clipboard.writeText(names);
    byId("notice").textContent = "Column names copied.";
    const button = byId("copy-columns");
    button.textContent = "Copied";
    setTimeout(() => { button.textContent = "Copy as Python list"; }, 1200);
  } catch {
    showError("Could not copy to the clipboard.");
  }
});

function renderDescribe() {
  if (!view.describe) {
    byId("describe-table").replaceChildren();
    return;
  }
  renderTable(byId("describe-table"), ["Column", "Count", "Mean", "Std dev", "Min", "25%", "50%", "75%", "Max"],
    view.describe.summary.map(({ name, values }) => [name, ...values.map((value) => value ?? "—")]),
    { empty: "This dataset has no numeric columns." });
}

async function query(action, label, { dataset = source, filters: requestedFilters = dataset.view.filters, ...options } = {}) {
  if (busy) return null;
  showError();
  operation(datasets.size > 1 ? `${dataset.name} · ${label}` : label, null, true);
  try {
    // Older servers accept a single condition and reject an array explicitly.
    const filter = requestedFilters.length > 1 ? requestedFilters : (requestedFilters[0] ?? null);
    const { id } = await api("jobs", "POST", { dataset: dataset.id, action, filter, ...options });
    cancelOperation = () => api("jobs/" + id, "DELETE");
    byId("cancel").hidden = false;
    while (true) {
      const state = await api("jobs/" + id);
      if (state.state === "done") return state.result;
      if (state.state === "cancelled") {
        byId("notice").textContent = "Operation cancelled.";
        return null;
      }
      if (state.state === "error") throw new Error(state.error);
      progress(state.progress);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  } catch (error) {
    const message = requestedFilters.length > 1 && error.message === "Provide a valid filter."
      ? "Restart Data Opener to apply multiple filters."
      : error.message;
    showError(dataset === source ? message : `${dataset.name} · ${message}`);
    return null;
  } finally {
    operation();
  }
}

function renderFilterScope() {
  byId("restore-notice").textContent = view.restoreNotice;
  byId("restore-notice").hidden = !view.restoreNotice;
  byId("filter-scope").hidden = view.filters.length === 0;
  byId("filter-summary").textContent = view.filters.map(({ column, operator, value }) => {
    const symbol = { ">=": "≥", "<=": "≤", "!=": "≠" }[operator] ?? operator;
    return `${source.columns[column].name} ${symbol} ${JSON.stringify(value)}`;
  }).join(" AND ");
  byId("matched-count").textContent = view.matchCount;
}

function renderPreview() {
  const { preview: result, offset: start } = view;
  if (!result) {
    renderTable(byId("preview-table"), [], [], { empty: "Use Show rows to load the preview." });
    byId("pagination").hidden = true;
    return;
  }
  renderTable(byId("preview-table"), ["Row", ...source.columns.map(({ name }) => name)],
    result.rows.map((row, index) => [formatter.format(start + index + 1), ...row]),
    { empty: "No rows to display.", data: true });
  byId("pagination").hidden = result.rows.length === 0 && start === 0;
  byId("row-range").textContent = result.rows.length
    ? `Rows ${formatter.format(start + 1)}–${formatter.format(start + result.rows.length)}`
    : "No more rows";
}

async function preview(start = view.offset, count = view.rowCount, nextFilters = view.filters, dataset = source) {
  const target = dataset.view;
  const result = await query("preview", "Reading preview…", { dataset, offset: start, count, filters: nextFilters });
  if (!result) {
    if (dataset === source) byId("row-count").value = target.rowCount;
    return false;
  }
  const filtersChanged = target.filters !== nextFilters;
  const pageChanged = target.rowCount !== count || target.offset !== start;
  if (filtersChanged) {
    target.filters = nextFilters;
    target.matchCount = "";
    target.info = null;
    target.describe = null;
    target.restoreNotice = "";
  }
  target.rowCount = count;
  target.offset = start;
  target.preview = result;
  if (dataset === source) {
    byId("row-count").value = count;
    if (filtersChanged) {
      renderFilterScope();
      renderInfo();
      renderDescribe();
    }
    renderPreview();
    updateControls();
  }
  if (pageChanged && !filtersChanged) saveViewSettings(dataset);
  if (!target.totalRowLabel) await countTotalRows(dataset);
  return true;
}

async function countTotalRows(dataset) {
  const target = dataset.view;
  target.totalRowLabel = "Counting rows…";
  if (dataset === source) renderFileMeta();
  const result = await query("info", "Counting total rows…", { dataset, filters: [], count_only: true });
  target.totalRowLabel = result ? totalRows(result.row_count) : "Row count unavailable";
  if (dataset === source) renderFileMeta();
}

async function countMatches(dataset) {
  const target = dataset.view;
  target.matchCount = "Counting matches…";
  if (dataset === source) renderFilterScope();
  const result = await query("info", "Counting matching rows…", { dataset, count_only: true });
  target.matchCount = result ? matchingRows(result.row_count) : "Match count unavailable";
  if (dataset === source) renderFilterScope();
}

async function loadPreview(dataset) {
  const target = dataset.view;
  if (!await preview(target.offset, target.rowCount, target.filters, dataset)) return;
  if (target.offset && !target.preview.rows.length) {
    if (!await preview(0, target.rowCount, target.filters, dataset)) return;
  }
  if (target.filters.length && !target.matchCount) await countMatches(dataset);
}

byId("row-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const count = Number(byId("row-count").value);
  if (Number.isSafeInteger(count) && count > 0) preview(0, count);
  else showError("Enter a positive whole number of rows.");
});
for (const button of document.querySelectorAll("[data-rows]")) {
  button.addEventListener("click", () => preview(0, Number(button.dataset.rows)));
}
byId("previous").addEventListener("click", () => preview(Math.max(0, view.offset - pageSize)));
byId("next").addEventListener("click", () => preview(view.offset + pageSize));

function updateFilterRows() {
  const multiple = filterRows.childElementCount > 1;
  byId("filter-match").hidden = !multiple;
  [...filterRows.children].forEach((row, index) => {
    row.setAttribute("aria-label", `Filter ${index + 1}`);
    const remove = row.querySelector(".remove-filter");
    remove.hidden = !multiple;
    remove.setAttribute("aria-label", `Remove filter ${index + 1}`);
  });
}

function addFilterRow(draft) {
  const row = byId("filter-template").content.firstElementChild.cloneNode(true);
  const column = row.querySelector("[name=column]");
  column.replaceChildren(new Option("Choose a column", ""),
    ...source.columns.map(({ name }, index) => new Option(name, index)));
  filterRowNumber += 1;
  for (const field of row.querySelectorAll(".field")) {
    const control = field.querySelector("select, input");
    control.id = `filter-${control.name}-${filterRowNumber}`;
    field.querySelector("label").htmlFor = control.id;
    if (draft) control.value = draft[control.name];
  }
  row.querySelector(".remove-filter").addEventListener("click", () => {
    const next = row.nextElementSibling ?? row.previousElementSibling;
    row.remove();
    updateFilterRows();
    next.querySelector("[name=column]").focus();
  });
  filterRows.append(row);
  updateFilterRows();
  return column;
}

function resetFilterRows(drafts = []) {
  filterRows.replaceChildren();
  filterRowNumber = 0;
  for (const draft of drafts) addFilterRow(draft);
  if (!drafts.length) addFilterRow();
}

function readFilterRows() {
  return [...filterRows.children].map((row) => ({
    column: row.querySelector("[name=column]").value,
    operator: row.querySelector("[name=operator]").value,
    value: row.querySelector("[name=value]").value,
  }));
}

byId("add-filter").addEventListener("click", () => addFilterRow().focus());
byId("filter-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const dataset = source;
  const target = view;
  const active = readFilterRows().map((draft) => ({ ...draft, column: Number(draft.column) }));
  if (!await preview(0, target.rowCount, active)) return;
  target.tab = "preview";
  if (dataset === source) chooseTab("preview");
  saveViewSettings(dataset);
  await countMatches(dataset);
});
byId("clear-filter").addEventListener("click", async () => {
  const dataset = source;
  const target = view;
  if (!target.filters.length || await preview(0, target.rowCount, [])) {
    target.drafts = [];
    target.tab = "preview";
    if (target === view) {
      resetFilterRows();
      chooseTab("preview");
    }
    saveViewSettings(dataset);
  }
});
const displayCount = (count) => formatter.format(BigInt(count));
const totalRows = (count) => `${displayCount(count)} ${count === "1" ? "row" : "rows"}`;
const matchingRows = (count) => `${displayCount(count)} matching ${count === "1" ? "row" : "rows"}`;
byId("run-info").addEventListener("click", async () => {
  const target = view;
  const result = await query("info", "Counting rows and non-null values…");
  if (!result) return;
  target.info = result;
  if (target.filters.length) target.matchCount = matchingRows(result.row_count);
  else target.totalRowLabel = totalRows(result.row_count);
  if (target === view) {
    renderFileMeta();
    renderFilterScope();
    renderInfo();
  }
});
byId("run-describe").addEventListener("click", async () => {
  const target = view;
  const result = await query("describe", "Calculating summary statistics…");
  if (!result) return;
  target.describe = result;
  if (target === view) renderDescribe();
});

refreshSavedTabs();
