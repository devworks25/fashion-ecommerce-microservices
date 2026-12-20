// Signs in to Okta in your browser and prints an access token.
//   node --env-file=../fashion-ecommerce-api/.env token/get-token.mjs admin
//   node --env-file=../fashion-ecommerce-api/.env token/get-token.mjs customer
// Needs OKTA_ISSUER and OKTA_CLIENT_ID. Stop the local API first, as this also uses port 8000.
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";

const SCOPES = {
  customer: "openid profile email fashion.customer",
  admin: "openid profile email fashion.customer fashion.admin",
};
const REDIRECT_URI = "http://localhost:8000/api/v1/auth/callback";

const { OKTA_ISSUER, OKTA_CLIENT_ID } = process.env;
const role = process.argv[2] ?? "customer";
if (!OKTA_ISSUER || !OKTA_CLIENT_ID) throw new Error("Set OKTA_ISSUER and OKTA_CLIENT_ID.");
if (!SCOPES[role]) throw new Error("Use: get-token.mjs admin  or  get-token.mjs customer");

const random = () => randomBytes(32).toString("base64url");

// Waits for Okta to send the browser back with a one time code.
function waitForCode(state, onReady) {
  return new Promise((resolve, reject) => {
    const server = createServer((request, response) => {
      const url = new URL(request.url, REDIRECT_URI);
      if (url.pathname !== new URL(REDIRECT_URI).pathname || url.searchParams.get("state") !== state) {
        response.writeHead(404).end();
        return;
      }
      response.end("Done. You can close this tab and go back to the terminal.");
      server.close();
      server.closeAllConnections();
      const code = url.searchParams.get("code");
      if (code) resolve(code);
      else reject(new Error(url.searchParams.get("error_description") ?? "Login failed."));
    });
    server.on("error", reject);
    server.listen(8000, "localhost", onReady);
  });
}

async function getToken(scope) {
  const verifier = random();
  const state = random();
  const query = new URLSearchParams({
    client_id: OKTA_CLIENT_ID,
    response_type: "code",
    redirect_uri: REDIRECT_URI,
    scope,
    state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    prompt: "login", // always ask, so you can choose which user signs in
  });

  const code = await waitForCode(state, () => {
    console.error(`Open this link and sign in:\n\n${OKTA_ISSUER}/v1/authorize?${query}\n`);
  });

  const response = await fetch(`${OKTA_ISSUER}/v1/token`, {
    method: "POST",
    headers: { accept: "application/json" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: OKTA_CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      code,
      code_verifier: verifier,
    }),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error_description ?? "Okta refused the code.");
  return data.access_token;
}

const token = await getToken(SCOPES[role]);
const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
console.error(`Scopes: ${claims.scp?.join(" ")}\nGroups: ${claims.groups?.join(", ") ?? "none"}\n`);
console.log(token);
