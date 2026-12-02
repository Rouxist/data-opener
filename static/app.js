"use strict";

const byId = (id) => document.getElementById(id);
const apiHeader = { "X-Data-Opener": "1" };
const pageSize = 200;
const formatter = new Intl.NumberFormat();
const tabs = [...document.querySelectorAll("[data-tab]")];
const filterRows = byId("filter-rows");

let source;
let infoResult = null;
let filters = [];
let filterRowNumber = 0;
let rowCount = 20;
let offset = 0;
let hasMore = false;
let busy = false;
let cancelOperation = null;

async function api(path, method = "GET", data) {
  const headers = { ...apiHeader };
  if (data !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch("/api/" + path, {
    method, headers, body: data === undefined ? undefined : JSON.stringify(data),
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
    control.disabled = busy;
  }
  if (busy) return;
  byId("previous").disabled = offset === 0;
  byId("next").disabled = !hasMore;
}

function operation(label = "", cancel = null) {
  busy = Boolean(label);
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
  for (const button of tabs) {
    const selected = button.dataset.tab === name;
    byId(button.dataset.tab).hidden = !selected;
    if (selected) button.setAttribute("aria-current", "true");
    else button.removeAttribute("aria-current");
  }
}

for (const button of tabs) button.addEventListener("click", () => chooseTab(button.dataset.tab));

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

async function openFile(file, path) {
  if (busy) return;
  showError();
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
    source = opened;
    filters = [];
    offset = 0;
    rowCount = 20;
    hasMore = false;
    byId("row-count").value = rowCount;
    byId("filename").textContent = source.name;
    byId("file-meta").textContent = `${formattedSize(source.size)} · ${formatter.format(source.columns.length)} columns`;
    resetFilterRows();
    byId("column-search").value = "";
    byId("filter-scope").hidden = true;
    byId("preview-table").replaceChildren();
    byId("pagination").hidden = true;
    resetStats();
    chooseTab("preview");
    byId("welcome").hidden = true;
    byId("viewer").hidden = false;
    byId("filename").focus();
  } catch (error) {
    showError(error.message);
    return;
  } finally {
    operation();
  }
  await preview();
}

byId("choose-file").addEventListener("click", () => byId("file-input").click());
byId("file-input").addEventListener("change", (event) => {
  const file = event.target.files[0];
  event.target.value = "";
  if (file) openFile(file);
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
    await api("dataset/" + source.id, "DELETE");
    source = undefined;
    byId("viewer").hidden = true;
    byId("welcome").hidden = false;
  } catch (error) {
    showError(error.message);
  } finally {
    operation();
    if (!source) byId("choose-file").focus();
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
  const term = byId("column-search").value.toLowerCase();
  const rows = source.columns
    .map(({ name, type }, index) => [name, type, infoResult ? displayCount(infoResult.non_null[index]) : "—"])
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

function resetStats() {
  infoResult = null;
  byId("count-label").textContent = "Count rows and non-null values on demand.";
  renderInfo();
  byId("describe-table").replaceChildren();
}

async function query(action, label, { filters: requestedFilters = filters, ...options } = {}) {
  if (busy) return null;
  showError();
  operation(label);
  try {
    // Older servers accept a single condition and reject an array explicitly.
    const filter = requestedFilters.length > 1 ? requestedFilters : (requestedFilters[0] ?? null);
    const { id } = await api("jobs", "POST", { dataset: source.id, action, filter, ...options });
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
    showError(requestedFilters.length > 1 && error.message === "Provide a valid filter."
      ? "Restart Data Opener to apply multiple filters."
      : error.message);
    return null;
  } finally {
    operation();
  }
}

async function preview(start = offset, count = rowCount, nextFilters = filters) {
  const result = await query("preview", "Reading preview…", { offset: start, count, filters: nextFilters });
  if (!result) {
    byId("row-count").value = rowCount;
    return false;
  }
  if (filters !== nextFilters) {
    filters = nextFilters;
    byId("filter-scope").hidden = filters.length === 0;
    byId("filter-summary").textContent = filters.map(({ column, operator, value }) => {
      const symbol = { ">=": "≥", "<=": "≤", "!=": "≠" }[operator] ?? operator;
      return `${source.columns[column].name} ${symbol} ${JSON.stringify(value)}`;
    }).join(" AND ");
    byId("matched-count").textContent = "";
    resetStats();
  }
  rowCount = count;
  byId("row-count").value = count;
  offset = start;
  hasMore = result.has_more;
  renderTable(byId("preview-table"), ["Row", ...source.columns.map(({ name }) => name)],
    result.rows.map((row, index) => [formatter.format(start + index + 1), ...row]),
    { empty: "No rows to display.", data: true });
  byId("pagination").hidden = result.rows.length === 0 && offset === 0;
  byId("row-range").textContent = result.rows.length
    ? `Rows ${formatter.format(start + 1)}–${formatter.format(start + result.rows.length)}`
    : "No more rows";
  updateControls();
  return true;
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
byId("previous").addEventListener("click", () => preview(Math.max(0, offset - pageSize)));
byId("next").addEventListener("click", () => preview(offset + pageSize));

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

function addFilterRow() {
  const row = byId("filter-template").content.firstElementChild.cloneNode(true);
  const column = row.querySelector("[name=column]");
  column.replaceChildren(new Option("Choose a column", ""),
    ...source.columns.map(({ name }, index) => new Option(name, index)));
  filterRowNumber += 1;
  for (const field of row.querySelectorAll(".field")) {
    const control = field.querySelector("select, input");
    control.id = `filter-${control.name}-${filterRowNumber}`;
    field.querySelector("label").htmlFor = control.id;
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

function resetFilterRows() {
  filterRows.replaceChildren();
  filterRowNumber = 0;
  addFilterRow();
}

byId("add-filter").addEventListener("click", () => addFilterRow().focus());
byId("filter-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const active = [...filterRows.children].map((row) => ({
    column: Number(row.querySelector("[name=column]").value),
    operator: row.querySelector("[name=operator]").value,
    value: row.querySelector("[name=value]").value,
  }));
  if (!await preview(0, rowCount, active)) return;
  chooseTab("preview");
  byId("matched-count").textContent = "Counting matches…";
  const result = await query("info", "Counting matching rows…", { count_only: true });
  byId("matched-count").textContent = result ? matchingRows(result.row_count) : "Match count unavailable";
});
byId("clear-filter").addEventListener("click", async () => {
  if (!filters.length || await preview(0, rowCount, [])) {
    resetFilterRows();
    chooseTab("preview");
  }
});
const displayCount = (count) => formatter.format(BigInt(count));
const matchingRows = (count) => `${displayCount(count)} matching ${count === "1" ? "row" : "rows"}`;
byId("run-info").addEventListener("click", async () => {
  const result = await query("info", "Counting rows and non-null values…");
  if (!result) return;
  infoResult = result;
  const label = filters.length ? matchingRows(result.row_count) : displayCount(result.row_count) + " rows";
  byId("count-label").textContent = label;
  if (filters.length) byId("matched-count").textContent = label;
  renderInfo();
});
byId("run-describe").addEventListener("click", async () => {
  const result = await query("describe", "Calculating summary statistics…");
  if (!result) return;
  renderTable(byId("describe-table"), ["Column", "Count", "Mean", "Std dev", "Min", "25%", "50%", "75%", "Max"],
    result.summary.map(({ name, values }) => [name, ...values.map((value) => value ?? "—")]),
    { empty: "This dataset has no numeric columns." });
});
