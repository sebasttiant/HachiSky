import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const compose = readFileSync(
  new URL("../../compose.yaml", import.meta.url),
  "utf8",
);

test("every pg_isready healthcheck probes TCP on 127.0.0.1", () => {
  const probes = compose.split("\n").filter((l) => l.includes("pg_isready"));
  assert.ok(probes.length >= 2, "expected db and db-test healthchecks");
  for (const probe of probes) {
    assert.match(
      probe,
      /pg_isready -h 127\.0\.0\.1 /,
      `healthcheck must use TCP, not the Unix socket: ${probe.trim()}`,
    );
  }
});

// Text of one top-level service block (compose.yaml uses 2-space indents).
function serviceBlock(name: string): string {
  const lines = compose.split("\n");
  const start = lines.indexOf(`  ${name}:`);
  assert.ok(start >= 0, `service ${name} not found`);
  const end = lines.findIndex(
    (line, index) => index > start && /^ {2}[a-z][a-z-]*:\s*$/.test(line),
  );
  return lines.slice(start, end === -1 ? undefined : end).join("\n");
}

// Minimal model of compose variable interpolation, enough for this file:
// `${VAR}`, `${VAR:-default}`, `${VAR-default}`, `${VAR:?message}` and
// `${VAR?message}`, with nested `${...}` inside a default. Like compose, `:-`
// falls back when the variable is unset or empty, `-` only when unset.
function interpolate(text: string, vars: Record<string, string>): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const start = text.indexOf("${", i);
    if (start === -1) return out + text.slice(i);
    const end = closingBrace(text, start + 2);
    out += text.slice(i, start) + resolve(text.slice(start + 2, end), vars);
    i = end + 1;
  }
  return out;
}

// Index of the `}` that closes the `${` opened just before `from`.
function closingBrace(text: string, from: number): number {
  let depth = 1;
  for (let j = from; j < text.length; j++) {
    if (text.startsWith("${", j)) depth++;
    else if (text[j] === "}" && --depth === 0) return j;
  }
  throw new Error(`unterminated interpolation in: ${text}`);
}

// Value of one `${...}` body, e.g. `NAME:-default`.
function resolve(inner: string, vars: Record<string, string>): string {
  const match = /^([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-?])(.*))?$/.exec(inner);
  if (!match) throw new Error(`unsupported interpolation: ${inner}`);
  const name = match[1] ?? "";
  const op = match[2] ?? "";
  const value = vars[name];
  const missing = value === undefined || (op.startsWith(":") && value === "");
  if (!missing) return value;
  if (op.endsWith("?")) throw new Error(`required: ${name}`);
  return op.endsWith("-") ? interpolate(match[3] ?? "", vars) : "";
}

// The interpolated `environment:` map of one service.
function serviceEnv(
  name: string,
  vars: Record<string, string> = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  const lines = serviceBlock(name).split("\n");
  const start = lines.indexOf("    environment:");
  assert.ok(start >= 0, `service ${name} has no environment`);
  for (const line of lines.slice(start + 1)) {
    if (/^\s*#/.test(line)) continue;
    const entry = /^ {6}([A-Z0-9_]+): (.*)$/.exec(line);
    if (!entry) break;
    const [, key = "", raw = ""] = entry;
    env[key] = interpolate(raw.replace(/^"(.*)"$/, "$1"), vars);
  }
  return env;
}

const AUTH_SERVICES = ["web", "init-admin", "bootstrap-admin"] as const;
const APP_SERVICES = ["migrate", ...AUTH_SERVICES] as const;
const REQUIRED = { POSTGRES_PASSWORD: "render-only" };
const PUBLIC = "https://hachisky.example.test";

test("unset public origin and app env keep the local defaults", () => {
  for (const service of AUTH_SERVICES) {
    assert.equal(
      serviceEnv(service, REQUIRED).BETTER_AUTH_URL,
      "http://127.0.0.1:3100",
      service,
    );
  }
  for (const service of APP_SERVICES) {
    assert.equal(serviceEnv(service, REQUIRED).APP_ENV, "development", service);
  }
});

test("empty public origin and app env also keep the local defaults", () => {
  const vars = {
    ...REQUIRED,
    HACHISKY_PUBLIC_ORIGIN: "",
    HACHISKY_APP_ENV: "",
  };
  for (const service of AUTH_SERVICES) {
    const env = serviceEnv(service, vars);
    assert.equal(env.BETTER_AUTH_URL, "http://127.0.0.1:3100", service);
    assert.equal(env.APP_ENV, "development", service);
  }
});

test("the local default origin still follows HACHISKY_WEB_PORT", () => {
  for (const service of AUTH_SERVICES) {
    const vars = { ...REQUIRED, HACHISKY_WEB_PORT: "4100" };
    assert.equal(
      serviceEnv(service, vars).BETTER_AUTH_URL,
      "http://127.0.0.1:4100",
      service,
    );
  }
});

test("HACHISKY_PUBLIC_ORIGIN and HACHISKY_APP_ENV set the origin and environment of every app service", () => {
  const vars = {
    ...REQUIRED,
    HACHISKY_PUBLIC_ORIGIN: PUBLIC,
    HACHISKY_APP_ENV: "production",
    HACHISKY_WEB_PORT: "4100",
  };
  for (const service of AUTH_SERVICES) {
    assert.equal(serviceEnv(service, vars).BETTER_AUTH_URL, PUBLIC, service);
  }
  for (const service of APP_SERVICES) {
    assert.equal(serviceEnv(service, vars).APP_ENV, "production", service);
  }
});

test("the test profile keeps APP_ENV=test and never receives the public origin", () => {
  const env = serviceEnv("test", {
    HACHISKY_PUBLIC_ORIGIN: PUBLIC,
    HACHISKY_APP_ENV: "production",
  });
  assert.equal(env.APP_ENV, "test");
  assert.equal(env.BETTER_AUTH_URL, undefined);
});

test("web receives the browser origin and the auth secret without breaking other profiles", () => {
  const web = serviceBlock("web");
  assert.equal(
    serviceEnv("web", REQUIRED).BETTER_AUTH_URL,
    "http://127.0.0.1:3100",
  );
  // `:-`, never `:?`: compose interpolates every service, so a required
  // variable would break `--profile test` and `up db` without a secret.
  assert.match(web, /BETTER_AUTH_SECRET: \$\{BETTER_AUTH_SECRET:-\}/);
  assert.doesNotMatch(compose, /BETTER_AUTH_SECRET:\?/);
});

test("web validates the auth environment before starting the server", () => {
  const web = serviceBlock("web");
  assert.match(
    web,
    /command: \["sh", "-c", "node src\/auth\/check-auth-env-cli\.ts && exec pnpm start"\]/,
  );
});

test("init-admin is a one-shot step after migrate with a private secrets bind mount", () => {
  const init = serviceBlock("init-admin");
  assert.doesNotMatch(init, /profiles:/, "runs on every `up`, not a profile");
  assert.match(init, /image: \$\{HACHISKY_WEB_IMAGE:-hachisky-web:local\}/);
  assert.match(
    init,
    /(command|entrypoint): \["node", "src\/auth\/default-admin-cli\.ts"\]/,
  );
  assert.match(init, /restart: "no"/);
  assert.match(init, /migrate:\n\s+condition: service_completed_successfully/);
  assert.match(init, /- \.\/secrets:\/run\/hachisky-secrets:Z/);
  assert.match(init, /HACHISKY_SECRETS_DIR: \/run\/hachisky-secrets/);
  assert.match(init, /BETTER_AUTH_SECRET: \$\{BETTER_AUTH_SECRET:-\}/);
});

test("init-admin never receives a password through env or command", () => {
  const init = serviceBlock("init-admin");
  for (const line of init.split("\n")) {
    // Comments are not configuration; the database password is not the
    // admin password.
    if (/^\s*#/.test(line) || /PGPASSWORD|BETTER_AUTH_SECRET/.test(line)) {
      continue;
    }
    assert.doesNotMatch(line, /password/i, `unexpected: ${line.trim()}`);
  }
  assert.doesNotMatch(init, /stdin_open/);
});

test("web starts only after init-admin completed successfully", () => {
  const web = serviceBlock("web");
  assert.match(
    web,
    /init-admin:\n\s+condition: service_completed_successfully/,
  );
  // The manual stdin bootstrap stays available under the ops profile.
  assert.match(serviceBlock("bootstrap-admin"), /profiles: \["ops"\]/);
});

test("the secrets directory is never committed nor sent to the image", () => {
  const read = (file: string) =>
    readFileSync(new URL(`../../${file}`, import.meta.url), "utf8")
      .split("\n")
      .map((line) => line.trim());
  assert.ok(read(".gitignore").includes("secrets/"));
  assert.ok(read(".dockerignore").includes("secrets"));
});
