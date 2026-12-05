import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { IMAGE_LIMITS } from "../../src/images/limits.ts";
import {
  entryBlock,
  interpolate,
  rawEnv,
  readAppFile,
  sectionKeys,
  serviceBlock,
  serviceList,
} from "./compose-text.ts";

// Tunnel mode: `-f compose.yaml -f compose.tunnel.yaml`. Nothing is published
// on the host; cloudflared dials out to Cloudflare and hands requests to
// caddy, which is the only thing in front of web.

const APP_DIR = fileURLToPath(new URL("../../", import.meta.url));
const GUARD = join(APP_DIR, "scripts/assert-no-published-ports.sh");
const base = readAppFile("compose.yaml");
const overlay = readAppFile("compose.tunnel.yaml");
const caddyfile = readAppFile("Caddyfile");

function block(name: string): string {
  const text = serviceBlock(overlay, name);
  if (text === undefined) throw new Error(`overlay service ${name} not found`);
  return text;
}

// Exact value of a scalar key of a service block (`    key: value`).
function scalar(text: string, key: string): string | undefined {
  const line = text
    .split("\n")
    .find((candidate) => candidate.startsWith(`    ${key}:`));
  return line?.slice(`    ${key}:`.length).trim();
}

// ---------------------------------------------------------------- ports

test("the overlay resets the published ports of every base service that publishes any", () => {
  const publishing = sectionKeys(base, "services").filter((name) =>
    /^ {4}ports:/m.test(serviceBlock(base, name) ?? ""),
  );
  assert.ok(publishing.includes("web"), "the base stack publishes web");
  for (const name of publishing) {
    assert.equal(scalar(block(name), "ports"), "!reset []", name);
  }
});

test("no overlay service publishes a port or joins the host network", () => {
  for (const name of sectionKeys(overlay, "services")) {
    const text = block(name);
    const ports = scalar(text, "ports");
    assert.ok(ports === undefined || ports === "!reset []", name);
    assert.equal(scalar(text, "network_mode"), undefined, name);
  }
});

// ----------------------------------------------------------- cloudflared

const TOKEN_REF = /^\$\{CLOUDFLARE_TUNNEL_TOKEN:\?[^}]+\}$/;

test("cloudflared is the official image pinned by exact tag and digest", () => {
  assert.match(
    scalar(block("cloudflared"), "image") ?? "",
    /^cloudflare\/cloudflared:\d{4}\.\d+\.\d+@sha256:[0-9a-f]{64}$/,
  );
});

test("cloudflared runs a remotely managed tunnel from a required token", () => {
  const text = block("cloudflared");
  const command = scalar(text, "command") ?? "";
  const args = JSON.parse(command) as string[];
  assert.equal(args[0], "tunnel");
  assert.equal(args.at(-1), "run");
  assert.ok(args.includes("--no-autoupdate"));
  // Remotely managed: no config file, no credentials file, no volumes.
  assert.ok(!args.some((arg) => /config|cred|origincert/.test(arg)));
  assert.equal(serviceList(text, "volumes").length, 0);
  assert.match(rawEnv(text).TUNNEL_TOKEN ?? "", TOKEN_REF);
});

test("a missing or empty tunnel token fails rendering naming the variable", () => {
  const ref = rawEnv(block("cloudflared")).TUNNEL_TOKEN ?? "";
  assert.throws(
    () => interpolate(ref, {}),
    /required: CLOUDFLARE_TUNNEL_TOKEN/,
  );
  assert.throws(
    () => interpolate(ref, { CLOUDFLARE_TUNNEL_TOKEN: "" }),
    /required: CLOUDFLARE_TUNNEL_TOKEN/,
  );
  assert.equal(interpolate(ref, { CLOUDFLARE_TUNNEL_TOKEN: "t" }), "t");
});

test("cloudflared is hardened: read-only, no capabilities, no new privileges, non-root", () => {
  const text = block("cloudflared");
  assert.equal(scalar(text, "read_only"), "true");
  assert.deepEqual(serviceList(text, "cap_drop"), ["ALL"]);
  assert.deepEqual(serviceList(text, "security_opt"), ["no-new-privileges"]);
  assert.match(text, /- "?no-new-privileges:true"?/);
  const user = scalar(text, "user")?.replace(/"/g, "") ?? "";
  assert.match(user, /^[1-9]\d*:[1-9]\d*$/, "explicit non-root uid:gid");
  assert.equal(scalar(text, "restart"), "unless-stopped");
});

test("cloudflared has a shell-free readiness check and rotated logs", () => {
  const text = block("cloudflared");
  assert.match(text, /test: \["CMD", "cloudflared", "tunnel", .*"ready"\]/);
  assert.doesNotMatch(text, /CMD-SHELL/, "the distroless image has no shell");
  assert.match(text, /driver: json-file/);
  assert.match(text, /max-size:/);
});

// ------------------------------------------------------------- networks

test("cloudflared reaches only caddy and the internet, never web or db", () => {
  const cloudflared = serviceList(block("cloudflared"), "networks");
  const caddy = serviceList(block("caddy"), "networks");
  assert.ok(cloudflared.includes("edge"));
  assert.ok(caddy.includes("edge"));
  assert.ok(caddy.includes("app-net"), "caddy reaches web on app-net");
  for (const network of ["app-net", "test-net"]) {
    assert.ok(!cloudflared.includes(network), network);
  }
  // db and web keep their base networks: the overlay never adds them to the
  // edge, and db is not touched at all.
  assert.equal(serviceBlock(overlay, "db"), undefined);
  const web = serviceBlock(overlay, "web") ?? "";
  assert.ok(!serviceList(web, "networks").includes("edge"));
});

test("the edge network is internal; only cloudflared has an egress network", () => {
  const edge = entryBlock(overlay, "networks", "edge") ?? "";
  assert.match(edge, /internal: true/);
  const egress = serviceList(block("cloudflared"), "networks").filter(
    (network) => network !== "edge",
  );
  assert.equal(egress.length, 1, "cloudflared dials out on one network");
  for (const name of sectionKeys(overlay, "services")) {
    if (name === "cloudflared") continue;
    assert.ok(
      !serviceList(block(name), "networks").includes(egress[0] ?? ""),
      `${name} must not share the tunnel egress network`,
    );
  }
});

// ---------------------------------------------------------------- caddy

const CADDY_PORT = /^:(\d+) \{$/m.exec(caddyfile)?.[1];

test("caddy is the official image pinned by exact tag and digest, Caddyfile read-only", () => {
  const text = block("caddy");
  assert.match(
    scalar(text, "image") ?? "",
    /^caddy:\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/,
  );
  assert.match(text, /- \.\/Caddyfile:\/etc\/caddy\/Caddyfile:ro/);
  assert.equal(scalar(text, "read_only"), "true");
  assert.deepEqual(serviceList(text, "cap_drop"), ["ALL"]);
  assert.match(text, /no-new-privileges:true/);
  assert.equal(scalar(text, "restart"), "unless-stopped");
});

test("caddy serves plain HTTP on an unprivileged internal port and checks /api/health", () => {
  assert.ok(CADDY_PORT, "Caddyfile listens on :<port>");
  assert.ok(Number(CADDY_PORT) >= 1024);
  assert.match(caddyfile, /auto_https off/);
  assert.match(caddyfile, /admin off/);
  assert.match(
    block("caddy"),
    new RegExp(`127\\.0\\.0\\.1:${CADDY_PORT}/api/health`),
  );
});

test("caddy and the app services require the public https origin in tunnel mode", () => {
  for (const name of ["caddy", "web", "init-admin", "bootstrap-admin"]) {
    const env = rawEnv(block(name));
    const ref = env.HACHISKY_PUBLIC_ORIGIN ?? env.BETTER_AUTH_URL ?? "";
    assert.throws(
      () => interpolate(ref, {}),
      /required: HACHISKY_PUBLIC_ORIGIN/,
      name,
    );
  }
  for (const name of ["migrate", "web", "init-admin", "bootstrap-admin"]) {
    const ref = rawEnv(block(name)).APP_ENV ?? "";
    assert.equal(interpolate(ref, {}), "production", name);
  }
});

test("caddy proxies to web with the public host, https scheme and one trusted client IP", () => {
  assert.match(caddyfile, /reverse_proxy web:3000/);
  assert.match(caddyfile, /header_up Host \{hachisky_public_host\}/);
  assert.match(caddyfile, /header_up X-Forwarded-Proto https/);
  // Overwrite, never append: the app keys rate limits and audit on the
  // leftmost X-Forwarded-For entry, and a list is not trusted at all.
  assert.match(caddyfile, /header_up X-Forwarded-For \{client_ip\}/);
  assert.doesNotMatch(caddyfile, /header_up \+X-Forwarded-For/);
  // {client_ip} is Cf-Connecting-Ip only when the peer is a private-range
  // proxy (cloudflared on the internal edge network).
  assert.match(caddyfile, /trusted_proxies static private_ranges/);
  assert.match(caddyfile, /client_ip_headers Cf-Connecting-Ip/);
});

test("caddy sends the security headers and strips server banners", () => {
  for (const header of [
    /Strict-Transport-Security "max-age=\d+/,
    /X-Content-Type-Options "?nosniff/,
    /X-Frame-Options "?DENY/,
    /Content-Security-Policy "frame-ancestors 'none'"/,
    /Referrer-Policy "?strict-origin-when-cross-origin/,
    /-X-Powered-By/,
    /-Server/,
  ]) {
    assert.match(caddyfile, header);
  }
});

test("the proxy body limit admits the largest upload the app accepts, and little more", () => {
  const match = /max_size (\d+)(KB|MB|KiB|MiB)/.exec(caddyfile);
  if (match === null) throw new Error("request_body max_size is not set");
  const units: Record<string, number> = {
    KB: 1000,
    MB: 1000 ** 2,
    KiB: 1024,
    MiB: 1024 ** 2,
  };
  const limit = Number(match[1]) * (units[match[2] ?? ""] ?? Number.NaN);
  // The largest app body: an image plus the multipart envelope (see
  // src/reports/image-upload.ts, MAX_UPLOAD_BYTES).
  const largest = IMAGE_LIMITS.maxInputBytes + 8 * 1024;
  assert.ok(limit >= largest, `${limit} < ${largest}`);
  assert.ok(limit <= 4 * 1024 ** 2, "a coarse backstop, not a new limit");
});

// ---------------------------------------------------------------- guard

// A fake `docker` first on PATH that prints a rendered config, or fails like
// compose does when a required variable is missing.
const fakeDirs: string[] = [];
after(() => {
  for (const dir of fakeDirs) rmSync(dir, { recursive: true, force: true });
});

function fakeDocker(rendered: string | null): string {
  const dir = mkdtempSync(join(tmpdir(), "hachisky-guard-"));
  fakeDirs.push(dir);
  const output = join(dir, "rendered.json");
  writeFileSync(output, rendered ?? "");
  const script =
    rendered === null
      ? `#!/bin/sh\necho 'required variable CLOUDFLARE_TUNNEL_TOKEN is missing a value: set it' >&2\nexit 15\n`
      : `#!/bin/sh\ncat '${output}'\n`;
  writeFileSync(join(dir, "docker"), script);
  chmodSync(join(dir, "docker"), 0o755);
  return dir;
}

function runGuard(rendered: string | null) {
  const dir = fakeDocker(rendered);
  return spawnSync("sh", [GUARD, "-f", "x.yaml"], {
    encoding: "utf8",
    env: { PATH: `${dir}:${process.env.PATH ?? ""}`, NODE_ENV: "test" },
  });
}

const CANARY = "canary-token-value-never-printed";

// The same shape `docker compose config --format json` prints (2-space
// indents, one key per line).
function rendered(services: Record<string, object>): string {
  return JSON.stringify({ name: "p", services }, null, 2);
}

const tunnelLike = rendered({
  caddy: { image: "caddy", networks: { edge: null } },
  cloudflared: {
    environment: { TUNNEL_TOKEN: CANARY },
    networks: { edge: null },
  },
  web: { environment: { PGPASSWORD: CANARY, ports: "3000" }, expose: ["3000"] },
});

const baseLike = rendered({
  db: { environment: { POSTGRES_PASSWORD: CANARY } },
  web: {
    ports: [{ host_ip: "127.0.0.1", published: "3100", target: 3000 }],
  },
});

test("the guard passes a config that publishes nothing, without printing values", () => {
  const result = runGuard(tunnelLike);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(CANARY));
});

test("the guard fails naming each service that publishes a port, without printing values", () => {
  const result = runGuard(baseLike);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /web/);
  assert.doesNotMatch(result.stderr, /\bdb\b/);
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(CANARY));
  assert.doesNotMatch(result.stdout + result.stderr, /3100/);
});

test("the guard refuses host networking", () => {
  const result = runGuard(
    rendered({ cloudflared: { network_mode: "host" }, web: {} }),
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /cloudflared/);
});

test("the guard fails closed when rendering fails or the output is not a config", () => {
  const failed = runGuard(null);
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /CLOUDFLARE_TUNNEL_TOKEN/);
  for (const garbage of ["", "not json", '{"name": "p"}']) {
    const result = runGuard(garbage);
    assert.notEqual(result.status, 0, JSON.stringify(garbage));
  }
});

// ------------------------------------------------- real compose (host only)

// The test container has no docker CLI; these run where docker does and are
// reported as skipped otherwise. Every render uses a clean environment, no
// env file and throwaway values.
const hasDocker =
  spawnSync("docker", ["compose", "version"], { encoding: "utf8" }).status ===
  0;
const SKIP = hasDocker ? false : "docker compose is not available here";

const DUMMY = {
  POSTGRES_PASSWORD: "render-only",
  CLOUDFLARE_TUNNEL_TOKEN: CANARY,
  HACHISKY_PUBLIC_ORIGIN: "https://hachisky.example.test",
};
const TUNNEL_FILES = ["-f", "compose.yaml", "-f", "compose.tunnel.yaml"];
const BASE_FILES = ["-f", "compose.yaml"];

function compose(files: string[], vars: Record<string, string>) {
  return spawnSync(
    "docker",
    [
      "compose",
      "--env-file",
      "/dev/null",
      "-p",
      `hachisky-t2-render-${process.pid}`,
      "--project-directory",
      APP_DIR,
      ...files,
      "--profile",
      "*",
      "config",
      "--format",
      "json",
    ],
    {
      cwd: APP_DIR,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        NODE_ENV: "test",
        ...vars,
      },
    },
  );
}

type Rendered = {
  services: Record<
    string,
    {
      ports?: { host_ip?: string; published?: string; target?: number }[];
      networks?: Record<string, unknown>;
    }
  >;
};

test("rendered tunnel config publishes no port and keeps cloudflared off app-net", {
  skip: SKIP,
}, () => {
  const result = compose(TUNNEL_FILES, DUMMY);
  assert.equal(result.status, 0, result.stderr);
  const config = JSON.parse(result.stdout) as Rendered;
  for (const [name, service] of Object.entries(config.services)) {
    assert.equal(service.ports?.length ?? 0, 0, name);
  }
  const cloudflared = Object.keys(config.services.cloudflared?.networks ?? {});
  assert.ok(cloudflared.includes("edge"));
  assert.ok(!cloudflared.includes("app-net"));
  assert.ok(!Object.keys(config.services.db?.networks ?? {}).includes("edge"));
  assert.ok(
    Object.keys(config.services.caddy?.networks ?? {}).includes("app-net"),
  );
});

test("rendering the tunnel config without the token fails naming it", {
  skip: SKIP,
}, () => {
  const { CLOUDFLARE_TUNNEL_TOKEN: _, ...rest } = DUMMY;
  const result = compose(TUNNEL_FILES, rest);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /CLOUDFLARE_TUNNEL_TOKEN/);
});

test("without the overlay the base config still publishes web on 127.0.0.1", {
  skip: SKIP,
}, () => {
  const result = compose(BASE_FILES, { POSTGRES_PASSWORD: "render-only" });
  assert.equal(result.status, 0, result.stderr);
  const config = JSON.parse(result.stdout) as Rendered;
  assert.deepEqual(
    config.services.web?.ports?.map((p) => [p.host_ip, p.published, p.target]),
    [["127.0.0.1", "3100", 3000]],
  );
  assert.equal(config.services.cloudflared, undefined);
  assert.equal(config.services.caddy, undefined);
});

function realGuard(files: string[], vars: Record<string, string>) {
  return spawnSync(
    "sh",
    [
      GUARD,
      "--env-file",
      "/dev/null",
      "-p",
      `hachisky-t2-guard-${process.pid}`,
      ...files,
    ],
    {
      cwd: APP_DIR,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        NODE_ENV: "test",
        ...vars,
      },
    },
  );
}

test("the guard passes the real tunnel config and fails the real base config", {
  skip: SKIP,
}, () => {
  const tunnel = realGuard(TUNNEL_FILES, DUMMY);
  assert.equal(tunnel.status, 0, tunnel.stderr);
  const baseRun = realGuard(BASE_FILES, DUMMY);
  assert.equal(baseRun.status, 1);
  assert.match(baseRun.stderr, /\bweb\b/);
  for (const output of [tunnel, baseRun]) {
    assert.doesNotMatch(output.stdout + output.stderr, new RegExp(CANARY));
  }
});
