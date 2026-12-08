const { httpHandler, RequestError } = require("../shared/http");

// Saved jobs and history, kept in Azure Table Storage. The browser used to
// talk to storage directly with a SAS token embedded in the page; now only
// this function holds the token.
//
// App settings:
//   STORAGE_SAS      SAS token for the Table service (no leading "?")
//   STORAGE_ACCOUNT  optional, defaults to resumereviewstorageeb
//
// POST { action: "query",  table, partitionKey?, rowKey? } -> { entities }
// POST { action: "insert", table, entity }                  -> { ok: true }
// POST { action: "delete", table, partitionKey, rowKey }    -> { ok: true }

const TABLES = new Set(["SavedJobs", "Results", "EnhanceHistory", "GenerateHistory", "InterviewHistory"]);
const MAX_PAGES = 20; // 1,000 rows per page
const MAX_ENTITY_BYTES = 900_000; // Table Storage limit is 1 MiB per entity

class StorageError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function storageConfig() {
  const sas = (process.env.STORAGE_SAS || "").replace(/^\?/, "");
  if (!sas) {
    throw new StorageError(500, "Storage isn't set up on the server. Add the STORAGE_SAS setting to the Function App.");
  }
  const account = process.env.STORAGE_ACCOUNT || "resumereviewstorageeb";
  return { base: `https://${account}.table.core.windows.net`, sas };
}

/** OData string literal: single quotes are escaped by doubling them. */
const odataString = (value) => `'${String(value).replace(/'/g, "''")}'`;

const keyPath = (pk, rk) =>
  `(PartitionKey=${encodeURIComponent(odataString(pk))},RowKey=${encodeURIComponent(odataString(rk))})`;

async function storageFetch(path, query, options = {}) {
  const { base, sas } = storageConfig();
  const url = `${base}/${path}?${sas}${query ? "&" + query : ""}`;
  let res;
  try {
    res = await fetch(url, {
      ...options,
      headers: { Accept: "application/json;odata=nometadata", ...options.headers },
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new StorageError(503, "Could not reach storage. Please try again.");
  }
  return res;
}

async function failure(res, what) {
  const detail = await res.text().catch(() => "");
  if (res.status === 403) {
    return new StorageError(500, "Storage rejected the server's credentials. Check that the STORAGE_SAS setting is current and not expired.");
  }
  const err = new StorageError(res.status >= 500 ? 503 : 500, `Storage ${what} failed (${res.status}).`);
  err.detail = detail.slice(0, 500);
  return err;
}

const createdTables = new Set();
async function ensureTable(table) {
  if (createdTables.has(table)) return;
  const res = await storageFetch("Tables", "", {
    method: "POST",
    headers: { "Content-Type": "application/json", Prefer: "return-no-content" },
    body: JSON.stringify({ TableName: table }),
  });
  if (!res.ok && res.status !== 409) throw await failure(res, "table setup");
  createdTables.add(table);
}

async function query(table, { partitionKey, rowKey }) {
  const filters = [];
  if (partitionKey != null) filters.push(`PartitionKey eq ${odataString(partitionKey)}`);
  if (rowKey != null) filters.push(`RowKey eq ${odataString(rowKey)}`);
  const filter = filters.length ? `$filter=${encodeURIComponent(filters.join(" and "))}` : "";

  const entities = [];
  let continuation = "";
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await storageFetch(table, [filter, continuation].filter(Boolean).join("&"));
    if (res.status === 404) return { entities: [] }; // table not created yet
    if (!res.ok) throw await failure(res, "query");

    const data = await res.json();
    entities.push(...(data.value || []));

    const nextPk = res.headers.get("x-ms-continuation-NextPartitionKey");
    const nextRk = res.headers.get("x-ms-continuation-NextRowKey");
    if (!nextPk) break;
    continuation = `NextPartitionKey=${encodeURIComponent(nextPk)}` + (nextRk ? `&NextRowKey=${encodeURIComponent(nextRk)}` : "");
  }
  return { entities };
}

async function insert(table, entity) {
  if (!entity || typeof entity !== "object" || Array.isArray(entity)) {
    throw new RequestError("entity must be an object");
  }
  if (typeof entity.PartitionKey !== "string" || typeof entity.RowKey !== "string") {
    throw new RequestError("entity needs string PartitionKey and RowKey values");
  }
  const body = JSON.stringify(entity);
  if (Buffer.byteLength(body) > MAX_ENTITY_BYTES) {
    throw new RequestError("This item is too large to save.");
  }

  const send = () =>
    storageFetch(table, "", {
      method: "POST",
      headers: { "Content-Type": "application/json", Prefer: "return-no-content" },
      body,
    });

  let res = await send();
  if (res.status === 404) {
    await ensureTable(table);
    res = await send();
  }
  if (!res.ok) throw await failure(res, "save");
  return { ok: true };
}

async function remove(table, { partitionKey, rowKey }) {
  if (typeof partitionKey !== "string" || typeof rowKey !== "string") {
    throw new RequestError("partitionKey and rowKey are required");
  }
  const res = await storageFetch(`${table}${keyPath(partitionKey, rowKey)}`, "", {
    method: "DELETE",
    headers: { "If-Match": "*" },
  });
  if (!res.ok && res.status !== 404) throw await failure(res, "delete");
  return { ok: true };
}

module.exports = httpHandler(async (body, context) => {
  const { action, table } = body;
  if (!TABLES.has(table)) throw new RequestError("Unknown table");

  try {
    if (action === "query") return await query(table, body);
    if (action === "insert") return await insert(table, body.entity);
    if (action === "delete") return await remove(table, body);
  } catch (err) {
    if (err.detail) context.log.error(`[storage] ${action} ${table}:`, err.detail);
    throw err;
  }
  throw new RequestError("Invalid action. Expected: query, insert, or delete");
});
