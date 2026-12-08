// Live smoke test: runs every function against the real Claude API with a
// sample candidate. Costs a few cents per run.
//
//   ANTHROPIC_API_KEY=sk-ant-... npm run smoke
//
// Or point it at the deployed app instead of local code (signs in first):
//   BASE_URL=https://<your-app>.azurewebsites.net/api TEAM_PASSCODE='...' npm run smoke
const JD = `Warehouse Forklift Operator. Requirements: 2+ years operating sit-down and stand-up forklifts, OSHA forklift certification, experience with RF scanners and cycle counts. Able to lift 50 lbs. 2nd shift.`;
const RESUME = `Jane Doe
Joliet, IL | jane.doe@example.com

EXPERIENCE
Forklift Operator, Acme Distribution, Mar 2021 - Present
- Operate sit-down and reach trucks loading 30+ trailers per shift
- Run daily cycle counts with RF scanner; 99.6% inventory accuracy
Material Handler, BlueLine Logistics, Jun 2019 - Feb 2021
- Picked and packed orders, trained 5 new hires

CERTIFICATIONS
OSHA Powered Industrial Truck certification (2021)`;

const CASES = [
  ["analyze", { jobDescription: JD, resumeText: RESUME, candidateName: "Jane Doe" }, (r) => r.category && Number.isInteger(r.fitScore)],
  ["enhance", { jobDescription: JD, resumeText: RESUME, candidateName: "Jane Doe", interviewNotes: "Led safety huddles; zero incidents in 3 years." }, (r) => r.enhancedResume?.length > 100],
  ["generate", { candidateName: "Jane Doe", contactInfo: { email: "jane.doe@example.com" }, workHistory: [{ title: "Forklift Operator", company: "Acme Distribution", startDate: "2021", endDate: "Present", responsibilities: "Loaded trailers, cycle counts" }], jobDescription: JD }, (r) => r.generatedResume?.length > 100],
  ["email", { candidateName: "Jane Doe", role: JD, resumeText: RESUME }, (r) => r.subject && r.body],
  ["interview", { mode: "generateQuestions", resumeText: RESUME, jobDescription: JD }, (r) => r.categories?.length === 5],
  ["interview", { mode: "generateFollowUps", originalQuestion: "Tell me about your cycle counts.", recruiterNotes: "Says she did them daily, accuracy was good." }, (r) => r.followUps?.length >= 1],
  ["interview", { mode: "wrapUp", questionsAndNotes: [{ category: "Work History", question: "Describe your role at Acme.", notes: "Strong, specific answers about reach trucks." }] }, (r) => ["ADVANCE", "HOLD", "DECLINE"].includes(r.hiringRecommendation)],
];

let authorization;

async function callLocal(name, body) {
  if (!authorization) {
    // Local run: sign sessions with throwaway settings unless real ones are set.
    process.env.TEAM_PASSCODE ||= "local smoke test passcode";
    process.env.AUTH_SECRET ||= require("crypto").randomBytes(32).toString("base64url");
    authorization = `Bearer ${require("../shared/auth").createSession().token}`;
  }
  const fn = require(`../${name}`);
  const context = { log: Object.assign(console.log, { error: console.error }), executionContext: { functionName: name } };
  await fn(context, { method: "POST", body, headers: { authorization } });
  return { status: context.res.status, json: JSON.parse(context.res.body) };
}

async function callRemote(name, body) {
  const base = process.env.BASE_URL.replace(/\/$/, "");
  if (!authorization) {
    const res = await fetch(`${base}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ passcode: process.env.TEAM_PASSCODE || "" }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(`sign-in failed (${res.status}): ${data.error}`);
    authorization = `Bearer ${data.token}`;
  }
  const res = await fetch(`${base}/${name}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: authorization },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

(async () => {
  const call = process.env.BASE_URL ? callRemote : callLocal;
  let failed = 0;
  for (const [name, body, check] of CASES) {
    const label = body.mode ? `${name}:${body.mode}` : name;
    const started = Date.now();
    try {
      const { status, json } = await call(name, body);
      const ok = status === 200 && check(json);
      if (!ok) failed++;
      console.log(`${ok ? "PASS" : "FAIL"}  ${label.padEnd(28)} ${status}  ${((Date.now() - started) / 1000).toFixed(1)}s`);
      if (!ok || process.env.VERBOSE) console.log(JSON.stringify(json, null, 2));
    } catch (err) {
      failed++;
      console.log(`FAIL  ${label.padEnd(28)} ${err.message}`);
    }
  }
  process.exit(failed ? 1 : 0);
})();
