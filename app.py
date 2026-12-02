import argparse
import json
import math
import re
import shutil
import sqlite3
from contextlib import closing, contextmanager
from decimal import Decimal, InvalidOperation
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Lock, Thread
from uuid import uuid4

import duckdb
from flask import Flask, abort, jsonify, request


app = Flask(__name__, static_folder="static")
app.config["TRUSTED_HOSTS"] = ["127.0.0.1", "localhost"]
PAGE_SIZE = 200
session_path = Path(__file__).resolve().parent / ".data-opener" / "history.sqlite3"
FORMATS = {".csv": "read_csv", ".parquet": "read_parquet"}
FILTER_OPERATORS = {"=", ">", "<", ">=", "<=", "!="}
NUMERIC = {
    "TINYINT", "SMALLINT", "INTEGER", "BIGINT", "HUGEINT", "UTINYINT",
    "USMALLINT", "UINTEGER", "UBIGINT", "UHUGEINT", "FLOAT", "DOUBLE",
}
workspace = TemporaryDirectory(prefix="data-opener-")
lock = Lock()
datasets = {}
jobs = {}


def identifier(name):
    return '"' + name.replace('"', '""') + '"'


@contextmanager
def connection():
    with TemporaryDirectory(dir=workspace.name, prefix="query-") as scratch:
        with duckdb.connect(config={
            "threads": "2",
            "memory_limit": "512MB",
            "temp_directory": scratch,
            "preserve_insertion_order": "true",
            "autoinstall_known_extensions": "false",
            "autoload_known_extensions": "false",
        }) as conn:
            yield conn


def relation(conn, path, predicate="", parameters=()):
    reader = FORMATS[path.suffix.lower()]
    return conn.sql(f"SELECT * FROM {reader}(?){predicate}", params=[str(path), *parameters])


def checked_path(raw_path):
    requested = Path(raw_path).expanduser()
    if not requested.is_absolute():
        raise ValueError("Enter an absolute path, such as ~/Downloads/data.csv.")
    if requested.suffix.lower() not in FORMATS:
        raise ValueError("Choose a CSV or Parquet file.")
    path = requested.resolve(strict=True)
    if not path.is_file():
        raise ValueError("Choose a regular file.")
    if path.suffix.lower() != requested.suffix.lower():
        raise ValueError("The linked file and its target must have the same file extension.")
    if any(char in str(path) for char in "*?["):
        raise ValueError("For paths containing *, ? or [, use the file picker.")
    return path


def json_cell(value):
    if isinstance(value, float) and not math.isfinite(value):
        return str(value)
    if type(value) is int and abs(value) > 2**53 - 1:
        return str(value)
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    if isinstance(value, (dict, list, tuple)):
        return json.dumps(value, default=str, ensure_ascii=False)
    return str(value)


def selected_rows(conn, source, options):
    filters = options.get("filters", options.get("filter"))
    if isinstance(filters, dict):
        filters = [filters]
    conditions, parameters = [], []
    for active in filters or []:
        condition, values = filter_predicate(conn, source["columns"], active)
        conditions.append(f"({condition})")
        parameters.extend(values)
    predicate = " WHERE " + " AND ".join(conditions) if conditions else ""
    return relation(conn, source["path"], predicate, parameters)


def filter_predicate(conn, columns, active):
    index, value = active.get("column"), active.get("value")
    operator = active.get("operator", "=")
    if type(index) is not int or not 0 <= index < len(columns):
        raise ValueError("Choose a column to filter.")
    if not isinstance(value, str):
        raise ValueError("Enter a filter value.")
    if not isinstance(operator, str) or operator not in FILTER_OPERATORS:
        raise ValueError("Choose a valid comparison operator.")
    column = columns[index]
    name = identifier(column["name"])
    if column["type"] == "VARCHAR":
        return f"{name} {operator} ?", [value]
    # DuckDB supplies the type through its own schema, never through the request.
    kind = column["type"]
    if kind.split("(")[0] not in NUMERIC | {
        "DECIMAL", "BOOLEAN", "DATE", "TIME", "TIME WITH TIME ZONE",
        "TIMESTAMP", "TIMESTAMP_NS", "TIMESTAMP_MS", "TIMESTAMP_S",
        "TIMESTAMP WITH TIME ZONE", "UUID", "INTERVAL",
    }:
        raise ValueError(f"Filtering is unavailable for {kind} columns.")
    if kind in NUMERIC - {"FLOAT", "DOUBLE"} and not re.fullmatch(r"[+-]?[0-9]+", value.strip()):
        raise ValueError(f"Enter a whole number for this {kind} column.")
    try:
        parsed = conn.execute(f"SELECT CAST(? AS {kind})", [value]).fetchone()[0]
        threshold = Decimal(value.strip()) if kind.startswith("DECIMAL") else parsed
    except (duckdb.ConversionException, InvalidOperation):
        raise ValueError(f"Enter a value that can be read as {kind}.") from None
    if kind in {"FLOAT", "DOUBLE"}:
        if math.isnan(parsed):
            return "false", []
        return f"{name} {operator} CAST(? AS {kind}) AND NOT isnan({name})", [value]
    if kind.startswith("DECIMAL") and parsed != threshold:
        # A threshold between two representable decimals can include the
        # rounded boundary only on the side that contains it.
        if operator == "=":
            return "false", []
        if operator == "!=":
            return f"{name} IS NOT NULL", []
        if parsed < threshold:
            operator = "<=" if operator.startswith("<") else ">"
        else:
            operator = "<" if operator.startswith("<") else ">="
    return f"{name} {operator} CAST(? AS {kind})", [value]


def non_null_expression(column):
    name = identifier(column["name"])
    if column["type"] in {"FLOAT", "DOUBLE"}:
        return f"CASE WHEN NOT isnan({name}) THEN {name} END"
    return name


def run_query(conn, source, options):
    rows = selected_rows(conn, source, options)
    action = options["action"]
    if action == "preview":
        start, count = options["offset"], options["count"]
        limit = min(count - start, PAGE_SIZE)
        lookahead = int(start + limit < count)
        result = rows.limit(limit + lookahead, offset=start).fetchall()
        return {"rows": [[json_cell(cell) for cell in row] for row in result[:limit]],
                "has_more": len(result) > limit}

    columns = source["columns"]
    if action == "info":
        if options.get("count_only") is True:
            return {"row_count": str(rows.aggregate("count(*)").fetchone()[0])}
        counts = rows.aggregate(", ".join(
            ["count(*)"] + [f"count({non_null_expression(col)})" for col in columns],
        )).fetchone()
        return {"row_count": str(counts[0]), "non_null": [str(n) for n in counts[1:]]}

    numeric = [col for col in columns if col["type"].split("(")[0] in NUMERIC | {"DECIMAL"}]
    if not numeric:
        return {"summary": []}
    expressions = []
    for column in numeric:
        # Ignore floating NaNs, as pandas does. Casting the quantile input to
        # DOUBLE allows interpolated quartiles for fixed-scale decimals.
        value = non_null_expression(column)
        expressions.extend([
            f"count({value})", f"avg({value})",
            f"CASE WHEN bool_and(isfinite(CAST({value} AS DOUBLE))) THEN "
            f"stddev_samp(CASE WHEN isfinite(CAST({value} AS DOUBLE)) THEN {value} END) END",
            f"min({value})", f"quantile_cont(CAST({value} AS DOUBLE), 0.25)",
            f"quantile_cont(CAST({value} AS DOUBLE), 0.50)",
            f"quantile_cont(CAST({value} AS DOUBLE), 0.75)", f"max({value})",
        ])
    result = rows.aggregate(", ".join(expressions)).fetchone()
    return {"summary": [
        {"name": column["name"], "values": [json_cell(value) for value in result[i * 8:i * 8 + 8]]}
        for i, column in enumerate(numeric)
    ]}


@app.before_request
def protect_local_api():
    # A custom header makes cross-origin browser requests require a CORS
    # preflight. This server grants no cross-origin access.
    if request.path.startswith("/api/") and request.headers.get("X-Data-Opener") != "1":
        abort(403)


@app.errorhandler(ValueError)
@app.errorhandler(OSError)
@app.errorhandler(duckdb.Error)
def file_error(error):
    return jsonify(error=str(error)), 400


@app.get("/")
def index():
    return app.send_static_file("index.html")


def discard(source):
    if source and source["temporary"]:
        source["path"].unlink(missing_ok=True)


def tab_settings(source, settings):
    if not isinstance(settings, dict):
        raise ValueError("Provide valid tab settings.")
    row_count = settings.get("row_count", 20)
    offset = settings.get("offset", 0)
    view = settings.get("view", "preview")
    filters = settings.get("filters", [])
    if (type(offset) is not int or type(row_count) is not int
            or not 0 <= offset < row_count < 2**53 or offset % PAGE_SIZE
            or view not in ("preview", "info", "describe") or not isinstance(filters, list)):
        raise ValueError("Provide valid tab settings.")
    saved_filters = []
    for active in filters:
        if not isinstance(active, dict):
            raise ValueError("Provide valid saved filters.")
        index = active.get("column")
        operator = active.get("operator")
        value = active.get("value")
        if (type(index) is not int or not 0 <= index < len(source["columns"])
                or not isinstance(operator, str) or operator not in FILTER_OPERATORS
                or not isinstance(value, str)):
            raise ValueError("Provide valid saved filters.")
        column = source["columns"][index]
        saved_filters.append({"name": column["name"], "type": column["type"], "operator": operator, "value": value})
    return {"row_count": row_count, "offset": offset, "view": view, "filters": saved_filters}


@app.route("/api/session", methods=["GET", "PUT"])
def tab_session():
    tabs = []
    if request.method == "PUT":
        payload = request.get_json()
        ids = payload.get("datasets") if isinstance(payload, dict) else None
        if not isinstance(ids, list) or not all(isinstance(item, str) for item in ids):
            raise ValueError("Provide a list of open dataset IDs.")
        settings = payload.get("settings", {})
        if not isinstance(settings, dict):
            raise ValueError("Provide valid tab settings.")
        with lock:
            for dataset_id in ids:
                source = datasets.get(dataset_id)
                if source is None:
                    return jsonify(error="An open tab has expired."), 409
                path = None if source["temporary"] else str(source["path"])
                tab = {"name": source["name"], "path": path}
                if dataset_id in settings:
                    tab["settings"] = tab_settings(source, settings[dataset_id])
                tabs.append(tab)
    try:
        if request.method == "PUT":
            session_path.parent.mkdir(mode=0o700, exist_ok=True)
            with closing(sqlite3.connect(session_path)) as db, db:
                db.execute("PRAGMA secure_delete = ON")
                db.execute("BEGIN IMMEDIATE")
                db.execute("CREATE TABLE IF NOT EXISTS tab_session (id INTEGER PRIMARY KEY, tabs TEXT NOT NULL)")
                db.execute("DROP TABLE IF EXISTS recent_files")
                db.execute("INSERT OR REPLACE INTO tab_session VALUES (1, ?)", (json.dumps(tabs),))
        elif session_path.is_file():
            with closing(sqlite3.connect(session_path)) as db:
                exists = db.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tab_session'").fetchone()
                if exists:
                    saved = db.execute("SELECT tabs FROM tab_session WHERE id = 1").fetchone()
                    if saved:
                        tabs = json.loads(saved[0])
    except (OSError, sqlite3.Error):
        app.logger.exception("Could not access the saved tab session")
        return jsonify(error="Could not access the saved tabs."), 500
    response = jsonify(tabs=tabs)
    response.cache_control.no_store = True
    return response


@app.post("/api/open")
def open_file():
    payload = request.get_json()
    if not isinstance(payload, dict):
        raise ValueError("Provide a file path or file name.")
    raw_path = payload.get("path")
    if not isinstance(raw_path, str) or not raw_path.strip():
        raise ValueError("Enter a file path.")
    path = checked_path(raw_path)
    return install_dataset(path, path.name, temporary=False)


@app.put("/api/upload")
def upload_file():
    name = Path(request.args.get("name", "")).name
    suffix = Path(name).suffix.lower()
    if suffix not in FORMATS:
        raise ValueError("Choose a CSV or Parquet file.")
    path = Path(workspace.name) / (uuid4().hex + suffix)
    try:
        with path.open("xb") as target:
            shutil.copyfileobj(request.stream, target, length=1024 * 1024)
        if not path.stat().st_size:
            raise ValueError("This file is empty.")
        return install_dataset(path, name, temporary=True)
    except BaseException:
        path.unlink(missing_ok=True)
        raise


def install_dataset(path, name, temporary):
    with connection() as conn:
        rows = relation(conn, path)
        columns = [{"name": label, "type": str(kind)} for label, kind in zip(rows.columns, rows.types)]
    size = path.stat().st_size
    dataset_id = uuid4().hex
    with lock:
        datasets[dataset_id] = {"name": name, "path": path, "temporary": temporary, "columns": columns, "job": None}
    return jsonify(id=dataset_id, name=name, size=size, columns=columns, multiple_datasets=True, tab_sessions=True)


@app.delete("/api/dataset/<dataset_id>")
def close_file(dataset_id):
    with lock:
        source = datasets.get(dataset_id)
        if source is None:
            return "", 204
        task = jobs.get(source["job"])
        if task and task["state"] == "running":
            task["discard_source"] = True
            cancel_job(task)
        else:
            discard(source)
        datasets.pop(dataset_id)
        jobs.pop(source["job"], None)
    return "", 204


def cancel_job(task):
    task["cancelled"] = True
    if task["conn"] is not None:
        task["conn"].interrupt()


def work(task, source, options):
    try:
        with connection() as conn:
            with lock:
                task["conn"] = conn
                cancelled = task["cancelled"]
            try:
                result = None if cancelled else run_query(conn, source, options)
            finally:
                with lock:
                    task["conn"] = None
        outcome = {"state": "done", "result": result}
    except (ValueError, OSError, duckdb.Error) as error:
        outcome = {"state": "error", "error": str(error)}
    except Exception:
        app.logger.exception("Query failed")
        outcome = {"state": "error", "error": "The operation could not be completed."}
    with lock:
        task.update({"state": "cancelled"} if task["cancelled"] else outcome)
        if task.get("discard_source"):
            try:
                discard(source)
            except OSError:
                app.logger.exception("Could not remove the temporary dataset")


@app.post("/api/jobs")
def start_job():
    options = request.get_json()
    if not isinstance(options, dict) or options.get("action") not in ("preview", "info", "describe"):
        raise ValueError("Choose a valid operation.")
    if options.get("filter") is not None and not isinstance(options["filter"], (dict, list)):
        raise ValueError("Provide a valid filter.")
    filters = options.get("filters", options.get("filter"))
    if "filters" in options or isinstance(filters, list):
        if not isinstance(filters, list) or not all(isinstance(item, dict) for item in filters):
            raise ValueError("Provide a list of valid filters.")
    if options["action"] == "preview":
        offset, count = options.get("offset"), options.get("count")
        if type(offset) is not int or type(count) is not int or not 0 <= offset < count < 2**53:
            raise ValueError("Choose a valid preview page.")
    with lock:
        dataset_id = options.get("dataset")
        source = datasets.get(dataset_id) if isinstance(dataset_id, str) else None
        if source is None:
            return jsonify(error="This file is closed. Open it again."), 409
        previous = jobs.get(source["job"])
        if previous and previous["state"] == "running":
            return jsonify(error="An operation is already running."), 409
        job_id = uuid4().hex
        task = {"state": "running", "conn": None, "cancelled": False}
        Thread(target=work, args=(task, source, options)).start()
        jobs.pop(source["job"], None)
        jobs[job_id] = task
        source["job"] = job_id
        return jsonify(id=job_id), 202


@app.route("/api/jobs/<job_id>", methods=["GET", "DELETE"])
def get_job(job_id):
    with lock:
        job = jobs.get(job_id)
        if job is None:
            return jsonify(error="This operation has expired."), 404
        if request.method == "DELETE":
            if job["state"] == "running":
                cancel_job(job)
            return "", 204
        response = {key: job[key] for key in ("state", "result", "error") if key in job}
        if job["conn"] is not None and not job["cancelled"]:
            progress = job["conn"].query_progress()
            if 0 <= progress <= 100:
                response["progress"] = progress
        return jsonify(response)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Open a local CSV or Parquet file in your browser.")
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()
    app.run(host="127.0.0.1", port=args.port, threaded=True)
