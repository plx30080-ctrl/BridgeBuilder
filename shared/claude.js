const Anthropic = require("@anthropic-ai/sdk");

// Override with the ANTHROPIC_MODEL app setting if you ever need to.
const MODEL = process.env.ANTHROPIC_MODEL || "claude-opus-5-5";

// Azure caps an HTTP-triggered function at 230s. One 100s attempt plus one
// retry (the SDK retries 429/5xx/connection errors itself) stays under that.
const REQUEST_TIMEOUT_MS = 100_000;
const MAX_RETRIES = 1;

let client;
function getClient() {
  if (!client) {
    client = new Anthropic({ timeout: REQUEST_TIMEOUT_MS, maxRetries: MAX_RETRIES });
  }
  return client;
}

/** For tests: swap in a fake client. */
function setClient(fake) {
  client = fake;
}

/** An error with an HTTP status and a message that is safe to show users. */
class AIError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * Builds a strict JSON schema for an object: every property required and no
 * extra keys, which is what structured outputs expects.
 */
function objectSchema(properties) {
  return {
    type: "object",
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  };
}

const str = (description) => ({ type: "string", description });
const strList = (description) => ({ type: "array", items: { type: "string" }, description });
const oneOf = (values, description) => ({ type: "string", enum: values, description });

/**
 * Sends one request to Claude and returns the parsed JSON object.
 * Structured outputs guarantee the reply matches `schema`, so there is no
 * free-text JSON to repair.
 *
 * effort: "low" for short, simple writing; "medium" for judgment calls.
 */
async function generateJson({ system, user, schema, effort = "medium", maxTokens = 16000 }) {
  if (!process.env.ANTHROPIC_API_KEY) {
    throw new AIError(500, "The ANTHROPIC_API_KEY setting is missing on the server. Add it in the Function App's configuration.");
  }

  const response = await getClient().beta.messages.create({
    model: MODEL,
    max_tokens: maxTokens,
    // If Claude declines a request, retry it on Anthropic's recommended fallback model.
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    system,
    messages: [{ role: "user", content: user }],
    output_config: {
      effort,
      format: { type: "json_schema", schema },
    },
  });

  if (response.stop_reason === "refusal") {
    throw new AIError(422, "The AI declined to process this request. Try rewording or removing unusual content from the input.");
  }
  if (response.stop_reason === "max_tokens") {
    throw new AIError(502, "The AI response was cut off before it finished. Please try again.");
  }

  const text = response.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");

  try {
    return JSON.parse(text);
  } catch {
    throw new AIError(502, "The AI returned a response that could not be read. Please try again.");
  }
}

/** Maps any thrown error to { status, message } for the HTTP response. */
function toHttpError(err) {
  if (err instanceof Anthropic.APIError) {
    if (err instanceof Anthropic.RateLimitError) {
      return { status: 429, message: "The AI service is busy right now (rate limit). Please wait a moment and try again." };
    }
    if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
      return { status: 500, message: "The server's Anthropic API key is invalid or lacks access. Check the ANTHROPIC_API_KEY setting." };
    }
    if (err instanceof Anthropic.NotFoundError) {
      return { status: 500, message: `The AI model "${MODEL}" is not available to this API key.` };
    }
    if (err instanceof Anthropic.APIConnectionTimeoutError) {
      return { status: 504, message: "The AI took too long to respond. Please try again." };
    }
    if (err instanceof Anthropic.APIConnectionError) {
      return { status: 503, message: "Could not reach the AI service. Please try again." };
    }
    if (err.status === 402) {
      return { status: 500, message: "The Anthropic account has a billing problem. Check the Claude Console." };
    }
    if (err.status === 413) {
      return { status: 413, message: "The input is too large. Try a shorter resume or job description." };
    }
    if (err.status >= 500) {
      return { status: 503, message: "The AI service is temporarily unavailable. Please try again." };
    }
    return { status: 500, message: `AI request failed: ${err.message}` };
  }
  if (typeof err?.status === "number") {
    return { status: err.status, message: err.message };
  }
  return { status: 500, message: "Internal server error. Please try again." };
}

module.exports = { generateJson, toHttpError, objectSchema, str, strList, oneOf, AIError, setClient, MODEL };
