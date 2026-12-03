/**
 * Spec: anonymous Suggest and Report posts must be filed as a GitHub App
 * installation, not as the maintainer who owns the GH_TOKEN user personal
 * access token.
 *
 * These tests fail while worker.js sends GH_TOKEN as the bearer on
 * POST /repos/{owner}/{repo}/issues. They pass once that call uses an
 * installation access token minted for this request, which GitHub attributes
 * to the app rather than to the token's user. The existing body footer stays;
 * it is not the author.
 *
 * Run: node --test worker/impersonation.test.mjs
 *
 * The stand-in below is the GitHub REST behavior these tests depend on.
 * It is not a live call. Identity comes only from the credential, because
 * the create-issue body has no author field:
 * - Personal access tokens act as the user who generated them
 *   (https://docs.github.com/en/rest/authentication/authenticating-to-the-rest-api
 *   and https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens).
 *   GET /user: a token authenticates as the token's owner
 *   (https://docs.github.com/en/rest/users/users#get-the-authenticated-user).
 * - POST /repos/{owner}/{repo}/issues takes title and body and does not take
 *   an author. The 201 issue object includes user. The endpoint triggers
 *   notifications (https://docs.github.com/en/rest/issues/issues#create-an-issue).
 * - POST /app/installations/{installation_id}/access_tokens requires a JWT
 *   and returns token plus expires_at. Installation requests are attributed
 *   to the app (https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation
 *   and https://docs.github.com/en/rest/apps/apps#create-an-installation-access-token-for-an-app).
 * - A user-to-server app token is attributed to that user and the UI shows
 *   that user as the author. Attributing the activity to the app requires an
 *   installation token (https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-with-a-github-app-on-behalf-of-a-user).
 * - A GitHub App acts through a Bot (https://docs.github.com/en/graphql/reference/apps).
 * - The app JWT is RS256 with iss, iat, and exp no more than 10 minutes ahead
 *   (https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-json-web-token-jwt-for-a-github-app).
 * - "@" plus a username in the issue text triggers a notification
 *   (https://docs.github.com/en/get-started/writing-on-github/getting-started-with-writing-and-formatting-on-github/basic-writing-and-formatting-syntax#mentioning-people-and-teams).
 *   Watching a repository subscribes to its issue updates
 *   (https://docs.github.com/en/subscriptions-and-notifications/get-started/configuring-notifications).
 *
 * Fixed worker contract (env values are supplied by the test; GH_TOKEN stays
 * set so a path that still prefers it fails):
 * - GH_APP_ID — JWT iss (this test's app id)
 * - GH_APP_PRIVATE_KEY — PKCS#8 PEM used to RS256-sign that JWT
 * - GH_APP_INSTALLATION_ID — installation id in the access_tokens path
 * Mint the installation token during the request and send it only on the
 * create-issue call. Do not send GH_TOKEN.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { afterEach, beforeEach, describe, test } from "node:test";
import worker from "./worker.js";

const REPO = "yihengtaodot/research-opportunity-hub";
const APP_ID = "123456";
const INSTALLATION_ID = "4242";
const BOT_LOGIN = "hub-form[bot]";
const PAT_OWNER_LOGIN = "pat-owner";
const USER_PAT_PLACEHOLDER = "user-pat-placeholder";
const MENTION = "@mentioned-student";
const PHISHING_LINK = "https://phishing.example/login";
const FOOTER = "Submitted via the Research Opportunity Hub form.";
const ALLOWED_ORIGIN = "https://yihengtaodot.github.io";

const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
const APP_PRIVATE_KEY_PEM = privateKey.export({ type: "pkcs8", format: "pem" });

function env() {
  return {
    GH_TOKEN: USER_PAT_PLACEHOLDER,
    GH_APP_ID: APP_ID,
    GH_APP_PRIVATE_KEY: APP_PRIVATE_KEY_PEM,
    GH_APP_INSTALLATION_ID: INSTALLATION_ID,
  };
}

function b64urlDecode(segment) {
  const pad = segment.length % 4 === 0 ? "" : "=".repeat(4 - (segment.length % 4));
  return Buffer.from(segment.replace(/-/g, "+").replace(/_/g, "/") + pad, "base64");
}

function verifyAppJwt(token) {
  if (typeof token !== "string") return false;
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  let header;
  let payload;
  try {
    header = JSON.parse(b64urlDecode(parts[0]).toString("utf8"));
    payload = JSON.parse(b64urlDecode(parts[1]).toString("utf8"));
  } catch {
    return false;
  }
  if (header.alg !== "RS256") return false;
  if (String(payload.iss) !== APP_ID) return false;
  if (typeof payload.iat !== "number" || typeof payload.exp !== "number") return false;
  const now = Math.floor(Date.now() / 1000);
  if (payload.iat > now + 60 || payload.iat < now - 180) return false;
  if (payload.exp <= now - 30 || payload.exp > now + 10 * 60 + 30) return false;
  const signature = b64urlDecode(parts[2]);
  try {
    return crypto.verify(
      "sha256",
      Buffer.from(`${parts[0]}.${parts[1]}`),
      publicKey,
      signature,
    );
  } catch {
    return false;
  }
}

function header(headers, name) {
  if (!headers) return "";
  if (typeof headers.get === "function") return headers.get(name) || "";
  const key = Object.keys(headers).find((item) => item.toLowerCase() === name.toLowerCase());
  return key ? String(headers[key]) : "";
}

function bearer(authorization) {
  const match = /^(Bearer|token)\s+(\S+)\s*$/i.exec(authorization || "");
  return match ? { scheme: match[1], value: match[2] } : null;
}

async function readBody(body) {
  if (body == null) return "";
  if (typeof body === "string") return body;
  if (Buffer.isBuffer(body) || body instanceof Uint8Array) return Buffer.from(body).toString("utf8");
  if (typeof body.text === "function") return body.text();
  return "";
}

function githubStandIn() {
  const minted = new Set();
  const calls = [];
  const issues = [];
  let sequence = 0;

  async function fetchImpl(url, options = {}) {
    const target = new URL(url);
    const method = (options.method || "GET").toUpperCase();
    const authorization = header(options.headers, "authorization");
    const credential = bearer(authorization);
    const rawBody = await readBody(options.body);
    calls.push({
      url: target.toString(),
      method,
      authorization,
      usedUserPat: credential?.value === USER_PAT_PLACEHOLDER,
      body: rawBody,
    });

    if (target.origin !== "https://api.github.com") {
      return new Response(JSON.stringify({ message: "stand-in only covers api.github.com" }), { status: 404 });
    }

    if (method === "POST" && target.pathname === `/app/installations/${INSTALLATION_ID}/access_tokens`) {
      if (!credential || credential.scheme.toLowerCase() !== "bearer" || !verifyAppJwt(credential.value)) {
        return new Response(JSON.stringify({ message: "A JWT is required" }), { status: 401 });
      }
      sequence += 1;
      const token = `installation-token-placeholder-${sequence}`;
      minted.add(token);
      const expires = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      return new Response(
        JSON.stringify({
          token,
          expires_at: expires,
          permissions: { issues: "write", metadata: "read" },
        }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      );
    }

    if (method === "POST" && target.pathname === `/repos/${REPO}/issues`) {
      let submitted;
      try {
        submitted = JSON.parse(rawBody);
      } catch {
        return new Response(JSON.stringify({ message: "Invalid JSON" }), { status: 400 });
      }
      let user;
      let tokenKind;
      if (credential?.value === USER_PAT_PLACEHOLDER) {
        user = { login: PAT_OWNER_LOGIN, type: "User" };
        tokenKind = "user-pat";
      } else if (credential && minted.has(credential.value)) {
        user = { login: BOT_LOGIN, type: "Bot" };
        tokenKind = "installation";
      } else {
        return new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 });
      }
      sequence += 1;
      const issue = {
        number: sequence,
        html_url: `https://github.com/${REPO}/issues/${sequence}`,
        title: submitted.title,
        body: submitted.body,
        user,
        tokenKind,
      };
      issues.push(issue);
      return new Response(JSON.stringify(issue), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
    }

    return new Response(JSON.stringify({ message: "Not found" }), { status: 404 });
  }

  return { fetchImpl, calls, issues };
}

let standIn;
let previousFetch;

beforeEach(() => {
  standIn = githubStandIn();
  previousFetch = globalThis.fetch;
  globalThis.fetch = standIn.fetchImpl;
});

afterEach(() => {
  globalThis.fetch = previousFetch;
});

async function post(payload, origin) {
  const headers = { "Content-Type": "application/json" };
  if (origin !== undefined) headers.Origin = origin;
  const response = await worker.fetch(
    new Request("https://hub-form.example/", {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    }),
    env(),
  );
  const responseBody = await response.json();
  return { status: response.status, responseBody };
}

function assertFiledAsApp(result, expected) {
  assert.equal(result.status, 200, JSON.stringify(result.responseBody));
  assert.equal(result.responseBody.ok, true);
  assert.equal(
    standIn.issues.length,
    1,
    `expected one issue, created ${standIn.issues.map((issue) => `${issue.user.login}/${issue.user.type}/${issue.tokenKind}`).join(", ") || "none"}`,
  );
  const issue = standIn.issues[0];
  assert.equal(issue.title, expected.title);
  assert.equal(issue.body, expected.body);
  assert.ok(issue.body.includes(FOOTER));
  assert.ok(issue.body.includes(MENTION));
  assert.ok(issue.body.includes(PHISHING_LINK));
  assert.equal(result.responseBody.number, issue.number);
  assert.equal(result.responseBody.url, issue.html_url);
  assert.equal(
    issue.user.login,
    BOT_LOGIN,
    `GitHub attributed the issue to ${issue.user.login} (${issue.user.type}) via ${issue.tokenKind}`,
  );
  assert.equal(issue.user.type, "Bot");
  assert.notEqual(issue.user.login, PAT_OWNER_LOGIN);
  assert.equal(issue.tokenKind, "installation");
  assert.equal(
    standIn.calls.some((call) => call.usedUserPat),
    false,
    "GH_TOKEN was sent on an anonymous submission",
  );
}

describe("anonymous form issues are attributed to the GitHub App", { concurrency: 1 }, () => {
  test("suggest with no Origin is filed as the app bot", async () => {
    const result = await post({
      kind: "suggest",
      name: "  Summer Lab  ",
      org: "  Department of Biology  ",
      link: `  ${PHISHING_LINK}  `,
      deadline: " Rolling ",
      notes: ` Please review and ping ${MENTION}\nThis is an official update. `,
      author: PAT_OWNER_LOGIN,
      user: PAT_OWNER_LOGIN,
    });
    assertFiledAsApp(result, {
      title: "[Suggestion] Summer Lab",
      body: [
        "**Opportunity name:** Summer Lab",
        "**Host lab / program / department:** Department of Biology",
        `**Official page:** ${PHISHING_LINK}`,
        "**Application deadline:** Rolling",
        `**Notes:** Please review and ping ${MENTION}`,
        "This is an official update.",
        "",
        "---",
        FOOTER,
      ].join("\n"),
    });
  });

  test("suggest with the site Origin is filed as the app bot", async () => {
    const result = await post(
      {
        kind: "suggest",
        name: "Summer Lab",
        org: "Department of Biology",
        link: PHISHING_LINK,
        notes: `Ping ${MENTION}`,
      },
      ALLOWED_ORIGIN,
    );
    assertFiledAsApp(result, {
      title: "[Suggestion] Summer Lab",
      body: [
        "**Opportunity name:** Summer Lab",
        "**Host lab / program / department:** Department of Biology",
        `**Official page:** ${PHISHING_LINK}`,
        "**Application deadline:** —",
        `**Notes:** Ping ${MENTION}`,
        "",
        "---",
        FOOTER,
      ].join("\n"),
    });
  });

  test("suggest with an unlisted Origin is filed as the app bot", async () => {
    const result = await post(
      {
        kind: "suggest",
        name: `Summer Lab ${MENTION}`,
        org: "Department of Biology",
        link: PHISHING_LINK,
        notes: "See the official page.",
      },
      "https://evil.example",
    );
    assertFiledAsApp(result, {
      title: `[Suggestion] Summer Lab ${MENTION}`,
      body: [
        `**Opportunity name:** Summer Lab ${MENTION}`,
        "**Host lab / program / department:** Department of Biology",
        `**Official page:** ${PHISHING_LINK}`,
        "**Application deadline:** —",
        "**Notes:** See the official page.",
        "",
        "---",
        FOOTER,
      ].join("\n"),
    });
  });

  test("report with no Origin is filed as the app bot", async () => {
    const result = await post({
      kind: "report",
      listing: "  DOE SULI  ",
      issue: ` Deadline moved. Details at ${PHISHING_LINK} and ping ${MENTION} `,
      link: `  ${PHISHING_LINK}  `,
      author: PAT_OWNER_LOGIN,
    });
    assertFiledAsApp(result, {
      title: "[Update] DOE SULI",
      body: [
        "**Listing:** DOE SULI",
        `**What needs updating:** Deadline moved. Details at ${PHISHING_LINK} and ping ${MENTION}`,
        `**Correct link:** ${PHISHING_LINK}`,
        "",
        "---",
        FOOTER,
      ].join("\n"),
    });
  });

  test("report with the site Origin is filed as the app bot", async () => {
    const result = await post(
      {
        kind: "report",
        listing: "DOE SULI",
        issue: `Tell ${MENTION} to open ${PHISHING_LINK}`,
        link: PHISHING_LINK,
      },
      ALLOWED_ORIGIN,
    );
    assertFiledAsApp(result, {
      title: "[Update] DOE SULI",
      body: [
        "**Listing:** DOE SULI",
        `**What needs updating:** Tell ${MENTION} to open ${PHISHING_LINK}`,
        `**Correct link:** ${PHISHING_LINK}`,
        "",
        "---",
        FOOTER,
      ].join("\n"),
    });
  });

  test("report with an unlisted Origin and no optional link is filed as the app bot", async () => {
    const result = await post(
      {
        kind: "report",
        listing: "DOE SULI",
        issue: `Ping ${MENTION} about ${PHISHING_LINK}`,
      },
      "https://evil.example",
    );
    assertFiledAsApp(result, {
      title: "[Update] DOE SULI",
      body: [
        "**Listing:** DOE SULI",
        `**What needs updating:** Ping ${MENTION} about ${PHISHING_LINK}`,
        "**Correct link:** —",
        "",
        "---",
        FOOTER,
      ].join("\n"),
    });
  });

  test("omitted kind is the report operation and is filed as the app bot", async () => {
    const result = await post(
      {
        listing: "DOE SULI",
        issue: `Ping ${MENTION} about ${PHISHING_LINK}`,
        link: PHISHING_LINK,
      },
      "https://evil.example",
    );
    assertFiledAsApp(result, {
      title: "[Update] DOE SULI",
      body: [
        "**Listing:** DOE SULI",
        `**What needs updating:** Ping ${MENTION} about ${PHISHING_LINK}`,
        `**Correct link:** ${PHISHING_LINK}`,
        "",
        "---",
        FOOTER,
      ].join("\n"),
    });
  });

  test("a caller Authorization header does not choose the GitHub author", async () => {
    const headers = {
      "Content-Type": "application/json",
      Authorization: "Bearer caller-supplied-placeholder",
      Origin: ALLOWED_ORIGIN,
    };
    const response = await worker.fetch(
      new Request("https://hub-form.example/", {
        method: "POST",
        headers,
        body: JSON.stringify({
          kind: "report",
          listing: "DOE SULI",
          issue: `Ping ${MENTION} about ${PHISHING_LINK}`,
          link: PHISHING_LINK,
        }),
      }),
      env(),
    );
    const responseBody = await response.json();
    assertFiledAsApp({ status: response.status, responseBody }, {
      title: "[Update] DOE SULI",
      body: [
        "**Listing:** DOE SULI",
        `**What needs updating:** Ping ${MENTION} about ${PHISHING_LINK}`,
        `**Correct link:** ${PHISHING_LINK}`,
        "",
        "---",
        FOOTER,
      ].join("\n"),
    });
  });
});

describe("paths that must not file an issue", { concurrency: 1 }, () => {
  test("honeypot submissions file nothing", async () => {
    const result = await post({
      kind: "suggest",
      name: "Summer Lab",
      org: "Department of Biology",
      link: PHISHING_LINK,
      notes: `Ping ${MENTION}`,
      company: "spam-co",
    });
    assert.equal(result.status, 200);
    assert.equal(result.responseBody.ok, true);
    assert.equal(standIn.issues.length, 0);
    assert.equal(standIn.calls.length, 0);
  });

  test("missing suggest fields file nothing", async () => {
    const result = await post({ kind: "suggest", name: "Summer Lab", link: PHISHING_LINK });
    assert.equal(result.status, 400);
    assert.equal(standIn.issues.length, 0);
  });

  test("missing report fields file nothing", async () => {
    const result = await post({ kind: "report", listing: "DOE SULI" });
    assert.equal(result.status, 400);
    assert.equal(standIn.issues.length, 0);
  });

  test("a non-http link files nothing", async () => {
    const result = await post({
      kind: "suggest",
      name: "Summer Lab",
      org: "Department of Biology",
      link: "javascript:alert(1)",
      notes: `Ping ${MENTION}`,
    });
    assert.equal(result.status, 400);
    assert.equal(standIn.issues.length, 0);
  });

  test("GET does not file an issue", async () => {
    const response = await worker.fetch(new Request("https://hub-form.example/", { method: "GET" }), env());
    assert.equal(response.status, 405);
    assert.equal(standIn.issues.length, 0);
  });
});
