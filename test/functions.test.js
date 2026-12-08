// Offline tests: every function runs against a fake Claude client, so these
// need no API key and cost nothing. Run with `npm test`.
const test = require("node:test");
const assert = require("node:assert/strict");
const Anthropic = require("@anthropic-ai/sdk");
const claude = require("../shared/claude");

process.env.ANTHROPIC_API_KEY = "test-key";
process.env.TEAM_PASSCODE = "correct horse battery staple";
process.env.AUTH_SECRET = "test-secret-0123456789";
process.env.AUTH_FAILURE_DELAY_MS = "0";

const { createSession } = require("../shared/auth");

const analyze = require("../analyze");
const enhance = require("../enhance");
const generate = require("../generate");
const email = require("../email");
const interview = require("../interview");

/** Fake client: records each request and replies with `reply(params)`. */
function fakeClient(reply) {
  const calls = [];
  claude.setClient({
    beta: {
      messages: {
        create: async (params) => {
          calls.push(params);
          const out = await reply(params);
          if (out instanceof Error) throw out;
          return {
            stop_reason: out.stop_reason || "end_turn",
            content: [{ type: "text", text: JSON.stringify(out.json ?? {}) }],
          };
        },
      },
    },
  });
  return calls;
}

async function invoke(fn, body, method = "POST", headers = { authorization: `Bearer ${createSession().token}` }) {
  const context = { log: Object.assign(() => {}, { error: () => {} }), executionContext: { functionName: "test" } };
  await fn(context, { method, body, headers });
  const res = context.res;
  return { status: res.status, headers: res.headers, body: res.body ? JSON.parse(res.body) : undefined };
}

/** Structured outputs require every object to list all keys and forbid extras. */
function assertStrictSchema(schema, path = "schema") {
  if (schema.type === "object") {
    assert.equal(schema.additionalProperties, false, `${path} must set additionalProperties: false`);
    assert.deepEqual([...schema.required].sort(), Object.keys(schema.properties).sort(), `${path} must require every property`);
    for (const [key, sub] of Object.entries(schema.properties)) assertStrictSchema(sub, `${path}.${key}`);
  }
  if (schema.type === "array") assertStrictSchema(schema.items, `${path}[]`);
}

const JD = "Forklift operator, 2+ years, OSHA certified.";
const RESUME = "Jane Doe\nForklift Operator, Acme Warehouse, 2020-2024\nOSHA forklift certified.";

test("analyze: sends a well-formed Claude request and returns the result", async () => {
  const calls = fakeClient(() => ({
    json: { category: "VIABLE", confidence: "HIGH", summary: "s", strengths: ["a"], concerns: [], followUpItems: [], reasoning: "r", fitScore: 140 },
  }));
  const res = await invoke(analyze, { jobDescription: JD, resumeText: RESUME, candidateName: "Jane" });

  assert.equal(res.status, 200);
  assert.equal(res.body.category, "VIABLE");
  assert.equal(res.body.fitScore, 100, "fitScore is clamped to 0-100");

  const p = calls[0];
  assert.equal(p.model, "claude-opus-5-5");
  assert.equal(p.temperature, undefined, "temperature is rejected by current models");
  assert.equal(p.output_config.format.type, "json_schema");
  assert.equal(p.output_config.effort, "medium");
  assert.equal(p.fallbacks, "default");
  assert.ok(p.messages[0].content.includes(RESUME));
  assertStrictSchema(p.output_config.format.schema);
});

test("every endpoint answers CORS preflight and rejects GET", async () => {
  for (const fn of [analyze, enhance, generate, email, interview, require("../login"), require("../storage")]) {
    assert.equal((await invoke(fn, {}, "OPTIONS")).status, 204);
    const res = await invoke(fn, {}, "GET");
    assert.equal(res.status, 405);
    assert.ok(res.headers["Access-Control-Allow-Origin"]);
  }
});

test("every endpoint returns 400 for missing input without calling Claude", async () => {
  const calls = fakeClient(() => ({ json: {} }));
  for (const fn of [analyze, enhance, generate, email, interview]) {
    const res = await invoke(fn, {});
    assert.equal(res.status, 400);
    assert.ok(res.body.error);
  }
  assert.equal(calls.length, 0);
});

test("enhance, generate, email: pass results through with strict schemas", async () => {
  const cases = [
    [enhance, { jobDescription: JD, resumeText: RESUME, interviewNotes: "Led a team of 4" }, { enhancedResume: "x", summary: "s", changes: [], keyAlignments: [] }],
    [generate, { candidateName: "Jane", workHistory: [{ title: "Operator", company: "Acme" }], contactInfo: { email: "j@x.com" } }, { generatedResume: "x", summary: "s" }],
    [email, { candidateName: "Jane", role: "Forklift operator" }, { subject: "s", body: "b" }],
  ];
  for (const [fn, input, output] of cases) {
    const calls = fakeClient(() => ({ json: output }));
    const res = await invoke(fn, input);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, output);
    assertStrictSchema(calls[0].output_config.format.schema);
  }
});

test("interview generateQuestions: fixed category order and unique IDs", async () => {
  fakeClient(() => ({
    json: {
      categories: [
        { category: "Skills Correlation", questions: ["q1", "q2"] },
        { category: "Work History", questions: ["q3"] },
        { category: "Employment Gaps", questions: [] },
      ],
    },
  }));
  const res = await invoke(interview, { mode: "generateQuestions", resumeText: RESUME, jobDescription: JD });

  assert.equal(res.status, 200);
  const cats = res.body.categories;
  assert.equal(cats.length, 5);
  assert.equal(cats[0].category, "Work History");
  assert.equal(cats[0].questions[0].question, "q3");
  const ids = cats.flatMap((c) => c.questions.map((q) => q.id));
  assert.equal(new Set(ids).size, ids.length, "question IDs are unique");
});

test("interview generateFollowUps and wrapUp", async () => {
  fakeClient(() => ({ json: { followUps: ["a", "b"] } }));
  let res = await invoke(interview, { mode: "generateFollowUps", originalQuestion: "Why?", recruiterNotes: "Because." });
  assert.deepEqual(res.body, { followUps: ["a", "b"] });

  const wrap = { fitAssessment: "f", keyStrengths: [], keyRisks: [], hiringRecommendation: "HOLD", recommendationRationale: "r", overallNotes: "o" };
  fakeClient(() => ({ json: wrap }));
  res = await invoke(interview, { mode: "wrapUp", questionsAndNotes: [{ category: "Work History", question: "q", notes: "n" }] });
  assert.deepEqual(res.body, wrap);
});

test("errors map to clear HTTP responses", async () => {
  const headers = new Headers();
  const cases = [
    [new Anthropic.RateLimitError(429, {}, "rate limited", headers), 429],
    [new Anthropic.AuthenticationError(401, {}, "bad key", headers), 500],
    [new Anthropic.InternalServerError(529, {}, "overloaded", headers), 503],
    [new Anthropic.APIConnectionTimeoutError(), 504],
  ];
  for (const [err, status] of cases) {
    fakeClient(() => err);
    const res = await invoke(email, { candidateName: "Jane" });
    assert.equal(res.status, status, err.constructor.name);
    assert.ok(res.body.error.length > 0);
  }

  fakeClient(() => ({ stop_reason: "refusal" }));
  assert.equal((await invoke(email, { candidateName: "Jane" })).status, 422);

  fakeClient(() => ({ stop_reason: "max_tokens" }));
  assert.equal((await invoke(email, { candidateName: "Jane" })).status, 502);
});

test("missing ANTHROPIC_API_KEY gives an actionable message", async () => {
  const saved = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  try {
    const res = await invoke(email, { candidateName: "Jane" });
    assert.equal(res.status, 500);
    assert.match(res.body.error, /ANTHROPIC_API_KEY/);
  } finally {
    process.env.ANTHROPIC_API_KEY = saved;
  }
});
