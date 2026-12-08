# BridgeBuilder

AI-powered recruiting toolkit for Employbridge, powered by **Claude** (Anthropic). The frontend is a single page on GitHub Pages. A small set of Azure Functions holds every credential (Anthropic API key, storage access), makes the AI calls, and reads and writes saved data. Everyone signs in with a shared **team passcode**.

| Feature | What it does | Endpoint |
|---|---|---|
| Review Candidates | Screens resumes against a job description: Viable / Review / Reject, fit score, strengths, concerns | `/api/analyze` |
| Enhance Resume | Strengthens a resume for a specific role, using interview notes, without inventing experience | `/api/enhance` |
| Build Resume | Writes a resume from scratch from work history and contact info | `/api/generate` |
| Interview | Generates role-specific questions, follow-ups from recruiter notes, and a wrap-up fit summary | `/api/interview` |
| Candidate Email | Drafts a recruiter email presenting a candidate to a client | `/api/email` |
| *(sign-in)* | Exchanges the team passcode for a 12-hour session | `/api/login` |
| *(storage)* | Saved jobs and history in Azure Table Storage | `/api/storage` |

---

## Architecture

```
Recruiter's browser
      │
      ▼
GitHub Pages (index.html)          sign-in screen, then every call carries a session token
      │  POST /api/<feature>
      ▼
Azure Function App ── login/  ─ checks the team passcode (shared/auth.js)
      │               storage/ ─────────────► Azure Table Storage (saved jobs, history)
      │               analyze/ enhance/ generate/ interview/ email/
      │  @anthropic-ai/sdk  (shared/claude.js)
      ▼
Claude API (claude-opus-5-5)
```

The page holds no secrets. Every endpoint except `/api/login` rejects requests without a valid session.

All AI calls go through [`shared/claude.js`](shared/claude.js), which:
- uses **Claude Opus 5.5** (override with the `ANTHROPIC_MODEL` setting)
- uses **structured outputs**, so every reply is valid JSON matching a fixed schema
- retries rate limits and transient errors automatically
- falls back to another Claude model server-side if a request is declined
- turns errors into clear messages the page shows to the recruiter

---

## Setup

### 1. Get an Anthropic API key
1. Sign in to the [Claude Console](https://platform.claude.com).
2. Go to **API Keys** and create a key for BridgeBuilder.
3. Recommended: under **Limits**, set a monthly spend limit for the workspace.

### 2. Create a storage access token for the server
The old token in the page was signed with one of the account's two keys. Rotating a key kills every token signed with it, so rotate one key, sign the new token with it, deploy, then rotate the other.

1. In the Azure Portal, open the storage account `resumereviewstorageeb`.
2. Before rotating anything, check the Function App's `AzureWebJobsStorage` setting. If it points at `resumereviewstorageeb` (`AccountName=resumereviewstorageeb`), rotating keys will also break the Function App itself until you paste in the new connection string.
3. **Security + networking > Access keys**: click **Rotate key** next to **key2**.
4. **Security + networking > Shared access signature**: allowed services **Table** only; resource types **Container** and **Object**; permissions **Read, Write, Delete, List, Add, Create, Update**; **change the End date to about a year out** (the default is only 8 hours; set a reminder to renew it); HTTPS only; signing key **key2**.
5. Click **Generate SAS and connection string** and copy the **SAS token**.
6. After the deploy in step 4 below, come back and click **Rotate key** next to **key1**. Only then is the old token dead for certain.

### 3. Configure the Azure Function App
In the Azure Portal, open the Function App, then **Settings > Environment variables**, and add:

| Setting | Value |
|---|---|
| `ANTHROPIC_API_KEY` | Your Anthropic API key |
| `TEAM_PASSCODE` | The passcode the team signs in with. At least 12 characters; a few random words works well |
| `AUTH_SECRET` | A long random string. Generate one with `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"` |
| `STORAGE_SAS` | The SAS token from step 2 |
| `ALLOWED_ORIGIN` | Your GitHub Pages origin: `https://plx30080-ctrl.github.io` |
| `ANTHROPIC_MODEL` | *(optional)* Defaults to `claude-opus-5-5` |
| `SESSION_HOURS` | *(optional)* How long a sign-in lasts. Defaults to `12` |
| `STORAGE_ACCOUNT` | *(optional)* Defaults to `resumereviewstorageeb` |

The old `AZURE_OPENAI_ENDPOINT`, `AZURE_OPENAI_KEY` and `AZURE_OPENAI_DEPLOYMENT` settings are no longer used and can be deleted.

Under **Settings > Configuration > General settings**, the Node.js version should be **20 or later**.

### 4. Deploy
Pushing to `main` runs [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml), which installs dependencies, runs the tests, and deploys the Function App. It needs these repository secrets: `AZURE_FUNCTIONAPP_PUBLISH_PROFILE`, `AZURE_CREDENTIALS`, `AZURE_RESOURCE_GROUP`.

GitHub Pages serves `index.html` from the root of `main`.

---

## Development

```bash
npm install
npm test                                   # offline tests, no API key needed
ANTHROPIC_API_KEY=sk-ant-... npm run smoke # calls the real Claude API (a few cents)
BASE_URL=https://<app>.azurewebsites.net/api TEAM_PASSCODE='...' npm run smoke   # test the deployed app
```

To run the functions locally, install [Azure Functions Core Tools](https://learn.microsoft.com/azure/azure-functions/functions-run-local), add `ANTHROPIC_API_KEY` to `local.settings.json`, and run `npm start`.

### Project layout
```
analyze/  enhance/  generate/  interview/  email/   one folder per HTTP function
login/  storage/                                     sign-in and saved data
shared/claude.js    Claude client, structured outputs, error mapping
shared/auth.js      team passcode check, signed sessions, failed-attempt limit
shared/http.js      CORS, session check, JSON responses
test/               offline tests (fake Claude client)
scripts/            live smoke test
index.html          the whole frontend
```

---

## Using the Tool

Open the page and enter the team passcode. You stay signed in for 12 hours, then the page asks again (work in progress is kept). **Sign out** is at the bottom of the sidebar.

### Managing the passcode
- **Someone leaves the team, or the passcode leaks:** change `TEAM_PASSCODE` in the Function App settings. Everyone is signed out at once, and the new passcode works right away.
- **Sign everyone out without changing the passcode:** change `AUTH_SECRET`.
- Ten wrong attempts from one address locks that address out for 15 minutes.

### Review Candidates
1. Paste the job description (or load a saved job) and any position notes.
2. Upload one resume, or switch to **Batch** to upload several.
3. Click **Analyze**. Each candidate gets **Viable**, **Review** or **Reject**, a fit score (0-100) and a confidence level. Click a result to see strengths, concerns, follow-up items and the reasoning.

Resumes can be `.txt`, `.pdf` or `.docx`. Plain text gives the most reliable extraction.

---

## Costs

- **Claude Opus 5.5**: $4 per million input tokens, $20 per million output tokens. A resume analysis is typically a few cents. Watch actual spend in the Claude Console under **Usage**.
- To cut cost, set `ANTHROPIC_MODEL` to `claude-sonnet-5-5` ($2 / $10 per million tokens).
- **Azure Functions (Consumption plan)** and **GitHub Pages**: free at this usage.

---

## Security Notes

- All credentials (Anthropic API key, storage SAS, passcode, signing secret) live only in the Function App settings. None appear in the page or the repo.
- Every endpoint except sign-in requires a session. Sessions are signed with a key derived from `TEAM_PASSCODE` and `AUTH_SECRET`, expire after `SESSION_HOURS`, and can't be forged without both settings.
- The passcode is shared, so the system can't tell team members apart. It can't show who viewed which candidate, and removing one person means changing the passcode for everyone.
- The failed-attempt limit is per server instance, so it slows guessing rather than stopping it outright. A long passcode is the real protection.
- Older commits of `index.html` contain a storage token. Rotating the storage keys (Setup step 2) is what makes that token useless. Do it before or at the same time as this deploy.
- Keep a spend limit on the Anthropic workspace as a backstop.
