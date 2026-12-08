const { toHttpError } = require("./claude");
const { verifySession } = require("./auth");

/**
 * Wraps an Azure Functions HTTP handler with the plumbing every BridgeBuilder
 * endpoint shares: CORS headers, preflight, POST-only, the team-passcode
 * session check, JSON responses, and translating thrown errors into a JSON
 * `{ error }` body the frontend can show.
 *
 * The inner handler receives (body, context, req) and returns the JSON result.
 * Throw a `RequestError` for a bad request (400).
 *
 * Every endpoint requires a signed-in session unless `{ requireSession: false }`
 * is passed (only the sign-in endpoint does this).
 */
function httpHandler(handler, { requireSession = true } = {}) {
  return async function (context, req) {
    const allowedOrigin = process.env.ALLOWED_ORIGIN || "*";
    const headers = {
      "Access-Control-Allow-Origin": allowedOrigin,
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    };
    if (allowedOrigin !== "*") headers.Vary = "Origin";

    const send = (status, payload) => {
      context.res = {
        status,
        headers,
        body: payload === undefined ? "" : JSON.stringify(payload),
      };
    };

    if (req.method === "OPTIONS") return send(204);
    if (req.method !== "POST") return send(405, { error: "Method not allowed" });

    try {
      if (requireSession) verifySession(req.headers?.authorization);
      const result = await handler(req.body || {}, context, req);
      send(200, result);
    } catch (err) {
      const { status, message } = toHttpError(err);
      if (status >= 500) {
        context.log.error(`[${context.executionContext?.functionName || "fn"}]`, err);
      }
      send(status, { error: message });
    }
  };
}

class RequestError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
  }
}

module.exports = { httpHandler, RequestError };
