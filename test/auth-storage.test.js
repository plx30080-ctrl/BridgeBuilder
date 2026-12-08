// Offline tests for team-passcode sign-in and the storage proxy.
const test = require("node:test");
const assert = require("node:assert/strict");

process.env.TEAM_PASSCODE = "correct horse battery staple";
process.env.AUTH_SECRET = "test-secret-0123456789";
process.env.AUTH_FAILURE_DELAY_MS = "0";
process.env.STORAGE_SAS = "sv=2024-11-04&sig=SECRET";
process.env.STORAGE_ACCOUNT = "testaccount";

const auth = require("../shared/auth");
const login = require("../login");
const storage = require("../storage");
const analyze = require("../analyze");

async function invoke(fn, body, headers = {}) {
  const context = { log: Object.assign(() => {}, { error: () => {} }), executionContext: { functionName: "test" } };
  await fn(context, { method: "POST", body, headers });
  return { status: context.res.status, body: context.res.body ? JSON.parse(context.res.body) : undefined };
}

const bearer = (token) => ({ authorization: `Bearer ${token}` });
const signedIn = () => bearer(auth.createSession().token);

test("login: right passcode returns a session that unlocks the API", async () => {
  auth.resetFailuresForTests();
  const res = await invoke(login, { passcode: "correct horse battery staple" });
  assert.equal(res.status, 200);
  assert.ok(res.body.token);
  assert.ok(res.body.expiresAt > Date.now() + 11 * 3600e3);
  assert.doesNotThrow(() => auth.verifySession(`Bearer ${res.body.token}`));
});

test("login: wrong or missing passcode is rejected", async () => {
  auth.resetFailuresForTests();
  for (const passcode of ["nope", "", undefined, 12345]) {
    const res = await invoke(login, { passcode });
    assert.equal(res.status, 401);
    assert.equal(res.body.token, undefined);
  }
});

test("login: locks out an IP after 10 wrong attempts", async () => {
  auth.resetFailuresForTests();
  const headers = { "x-forwarded-for": "203.0.113.7:51234" };
  for (let i = 0; i < 10; i++) assert.equal((await invoke(login, { passcode: "nope" }, headers)).status, 401);
  assert.equal((await invoke(login, { passcode: "correct horse battery staple" }, headers)).status, 429);
  // A different IP is unaffected.
  assert.equal((await invoke(login, { passcode: "correct horse battery staple" }, { "x-forwarded-for": "198.51.100.1" })).status, 200);
  auth.resetFailuresForTests();
});

test("protected endpoints reject missing, forged, tampered and expired sessions", async () => {
  const good = auth.createSession().token;
  const [payload, sig] = good.split(".");
  const forgedPayload = Buffer.from(JSON.stringify({ exp: Date.now() + 1e12 })).toString("base64url");
  const expired = auth.createSession(Date.now() - 13 * 3600e3).token;

  for (const headers of [{}, bearer("garbage"), bearer(`${forgedPayload}.${sig}`), bearer(`${payload}.x${sig.slice(1)}`), bearer(expired), { authorization: good }]) {
    for (const fn of [analyze, storage]) {
      const res = await invoke(fn, { action: "query", table: "Results" }, headers);
      assert.equal(res.status, 401, JSON.stringify(headers));
    }
  }
});

test("changing the passcode signs everyone out", async () => {
  const token = auth.createSession().token;
  const saved = process.env.TEAM_PASSCODE;
  process.env.TEAM_PASSCODE = "a brand new team passcode";
  try {
    assert.throws(() => auth.verifySession(`Bearer ${token}`), { status: 401 });
  } finally {
    process.env.TEAM_PASSCODE = saved;
  }
});

test("sign-in fails closed when settings are missing or the passcode is short", async () => {
  const saved = process.env.TEAM_PASSCODE;
  try {
    delete process.env.TEAM_PASSCODE;
    let res = await invoke(login, { passcode: "anything" });
    assert.equal(res.status, 500);
    assert.match(res.body.error, /TEAM_PASSCODE/);

    process.env.TEAM_PASSCODE = "short";
    res = await invoke(login, { passcode: "short" });
    assert.equal(res.status, 500);
    assert.match(res.body.error, /at least 12/);
  } finally {
    process.env.TEAM_PASSCODE = saved;
  }
});

// --- storage -----------------------------------------------------------------
function mockFetch(handler) {
  const calls = [];
  global.fetch = async (url, options = {}) => {
    calls.push({ url, ...options });
    const r = await handler(url, options, calls.length);
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      headers: new Headers(r.headers || {}),
      json: async () => r.json,
      text: async () => JSON.stringify(r.json || ""),
    };
  };
  return calls;
}

test("storage query: builds an escaped filter and follows pagination", async () => {
  const calls = mockFetch((url, opts, n) =>
    n === 1
      ? { status: 200, json: { value: [{ RowKey: "1" }] }, headers: { "x-ms-continuation-NextPartitionKey": "jobs", "x-ms-continuation-NextRowKey": "2" } }
      : { status: 200, json: { value: [{ RowKey: "2" }] } }
  );
  const res = await invoke(storage, { action: "query", table: "SavedJobs", partitionKey: "jobs", rowKey: "o'neil" }, signedIn());

  assert.equal(res.status, 200);
  assert.deepEqual(res.body.entities.map((e) => e.RowKey), ["1", "2"]);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].url.startsWith("https://testaccount.table.core.windows.net/SavedJobs?sv=2024-11-04&sig=SECRET"));
  assert.ok(decodeURIComponent(calls[0].url).includes("$filter=PartitionKey eq 'jobs' and RowKey eq 'o''neil'"));
  assert.ok(calls[1].url.includes("NextPartitionKey=jobs&NextRowKey=2"));
  assert.ok(!JSON.stringify(res.body).includes("SECRET"), "the token never reaches the browser");
});

test("storage insert: creates the table on first use", async () => {
  const calls = mockFetch((url, opts, n) => ({ status: n === 1 ? 404 : 204 }));
  const entity = { PartitionKey: "jobs", RowKey: "123", Title: "Forklift" };
  const res = await invoke(storage, { action: "insert", table: "SavedJobs", entity }, signedIn());

  assert.equal(res.status, 200);
  assert.deepEqual(calls.map((c) => c.url.split("?")[0].split("/").pop()), ["SavedJobs", "Tables", "SavedJobs"]);
  assert.deepEqual(JSON.parse(calls[2].body), entity);
});

test("storage delete: escapes keys and treats 404 as success", async () => {
  const calls = mockFetch(() => ({ status: 404 }));
  const res = await invoke(storage, { action: "delete", table: "Results", partitionKey: "results", rowKey: "a'b" }, signedIn());
  assert.equal(res.status, 200);
  assert.equal(calls[0].method, "DELETE");
  assert.ok(decodeURIComponent(calls[0].url).includes("Results(PartitionKey='results',RowKey='a''b')"));
});

test("storage rejects unknown tables, actions and bad entities", async () => {
  const calls = mockFetch(() => ({ status: 200, json: {} }));
  for (const body of [
    { action: "query", table: "Tables" },
    { action: "query", table: "Secrets" },
    { action: "drop", table: "Results" },
    { action: "insert", table: "Results", entity: { RowKey: "1" } },
    { action: "delete", table: "Results", partitionKey: "results" },
  ]) {
    assert.equal((await invoke(storage, body, signedIn())).status, 400, JSON.stringify(body));
  }
  assert.equal(calls.length, 0);
});

test("storage: expired SAS gives an actionable error, missing SAS fails closed", async () => {
  mockFetch(() => ({ status: 403 }));
  let res = await invoke(storage, { action: "query", table: "Results" }, signedIn());
  assert.equal(res.status, 500);
  assert.match(res.body.error, /STORAGE_SAS/);

  const saved = process.env.STORAGE_SAS;
  delete process.env.STORAGE_SAS;
  try {
    res = await invoke(storage, { action: "query", table: "Results" }, signedIn());
    assert.equal(res.status, 500);
    assert.match(res.body.error, /STORAGE_SAS/);
  } finally {
    process.env.STORAGE_SAS = saved;
  }
});
