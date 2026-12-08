const { httpHandler } = require("../shared/http");
const { signIn } = require("../shared/auth");

// POST { passcode } -> { token, expiresAt }
module.exports = httpHandler((body, context, req) => signIn(body.passcode, req), { requireSession: false });
