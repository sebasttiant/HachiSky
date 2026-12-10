import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const appRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const setup = join(appRoot, "scripts/deploy/setup-env.sh");
const preflight = join(appRoot, "scripts/deploy/preflight.sh");
const canary = "CANARY-MUST-NEVER-APPEAR";
const origin = "https://hachisky.ilasesorias.com";

// Every temporary root is removed after the run so tests leave nothing behind.
const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});
function tempRoot(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

// Compact so the fake jq can check it with grep. Compose renders under
// `env -i`, so the fake docker reads it from a baked path.
function renderedConfig(web: Record<string, string> = {}) {
  return JSON.stringify({
    name: "hachisky",
    volumes: { pgdata: { name: "hachisky_pgdata" } },
    services: {
      db: { environment: { POSTGRES_PASSWORD: "rendered" } },
      web: {
        environment: {
          BETTER_AUTH_URL: origin,
          APP_ENV: "production",
          BETTER_AUTH_SECRET: "rendered",
          ...web,
        },
      },
    },
  });
}

function run(
  command: string,
  args: string[],
  env: Record<string, string | undefined> = {},
) {
  return spawnSync(command, args, {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

function fakeSetupPath(root: string) {
  const bin = join(root, "setup-bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "openssl"), "#!/bin/sh\nprintf '%064d\\n' 1\n");
  chmodSync(join(bin, "openssl"), 0o755);
  return `${bin}:${process.env.PATH}`;
}

function fixture() {
  const root = tempRoot("hachisky-preflight-");
  const config = join(root, "config.json");
  writeFileSync(config, `${renderedConfig()}\n`);
  const repo = join(root, "repo");
  const web = join(repo, "apps/web");
  const bin = join(root, "bin");
  mkdirSync(join(web, "scripts"), { recursive: true });
  mkdirSync(bin);
  writeFileSync(join(web, "compose.yaml"), "name: hachisky\nservices: {}\n");
  writeFileSync(join(web, "compose.tunnel.yaml"), "services: {}\n");
  writeFileSync(
    join(web, "scripts/assert-no-published-ports.sh"),
    "#!/bin/sh\nexit 0\n",
  );
  chmodSync(join(web, "scripts/assert-no-published-ports.sh"), 0o755);
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh
case "$*" in
  *"rev-parse --show-toplevel"*) printf '%s\\n' "$FAKE_REPO" ;;
  *"symbolic-ref --quiet --short HEAD"*) [ "\${FAKE_DETACHED:-0}" = 1 ] && exit 1; printf '%s\\n' "\${FAKE_BRANCH:-main}" ;;
  *"status --porcelain"*) [ "\${FAKE_DIRTY:-0}" = 1 ] && printf ' M changed\\n' ;;
  *"fetch --quiet origin main"*) [ "\${FAKE_FETCH_FAIL:-0}" != 1 ] || exit 128 ;;
  *"rev-parse refs/remotes/origin/main"*) printf '%s\\n' "\${FAKE_REMOTE_SHA:-abc}" ;;
  *"rev-parse HEAD"*) printf '%s\\n' "\${FAKE_HEAD_SHA:-abc}" ;;
  *) printf 'unexpected git: %s\\n' "$*" >&2; exit 2 ;;
esac
`,
  );
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/sh
case "$*" in
  "compose version --short") printf '%s\\n' "\${FAKE_COMPOSE_VERSION:-v2.24.4}" ;;
  "info --format {{.DockerRootDir}}") [ "\${FAKE_DOCKER_INFO_FAIL:-0}" != 1 ] || exit 1; printf '%s\\n' "$FAKE_DOCKER_ROOT" ;;
  *"compose"*"config --format json"*) cat '${config}' ;;
  "volume inspect hachisky_pgdata") [ -n "\${FAKE_VOLUME_PROJECT:-}" ] || exit 1 ;;
  "volume inspect hachisky_pgdata --format "*) printf '%s\\n' "$FAKE_VOLUME_PROJECT" ;;
  *"ps -a --filter volume=hachisky_pgdata"*) [ "\${FAKE_VOLUME_CONFLICT:-0}" != 1 ] || printf 'other|conflicting-container\\n'; exit 0 ;;
  *) printf 'unexpected docker: %s\\n' "$*" >&2; exit 2 ;;
esac
`,
  );
  writeFileSync(join(bin, "curl"), "#!/bin/sh\nexit 0\n");
  writeFileSync(
    join(bin, "df"),
    "#!/bin/sh\nprintf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\nfake 16777216 0 16777216 0%% /\\n'\n",
  );
  writeFileSync(
    join(bin, "free"),
    "#!/bin/sh\nprintf 'Mem: 4294967296 0 0 0 0 0\\n'\n",
  );
  writeFileSync(
    join(bin, "jq"),
    `#!/bin/sh
case "$*" in
  *"BETTER_AUTH_URL == $origin"*)
    origin=; file=; prev=
    for a in "$@"; do [ "$prev" = origin ] && origin=$a; prev=$a; file=$a; done
    grep -q "\\"BETTER_AUTH_URL\\":\\"$origin\\"" "$file" &&
      grep -q '"APP_ENV":"production"' "$file" &&
      grep -q '"BETTER_AUTH_SECRET":"[^"]' "$file" &&
      grep -q '"POSTGRES_PASSWORD":"[^"]' "$file" ;;
  *".volumes.pgdata.name"*) printf 'hachisky_pgdata\\n' ;;
  *".name"*) printf 'hachisky\\n' ;;
  *) exit 2 ;;
esac
`,
  );
  for (const file of ["git", "docker", "curl", "df", "free", "jq"]) {
    chmodSync(join(bin, file), 0o755);
  }
  const envFile = join(root, "production.env");
  writeFileSync(
    envFile,
    `POSTGRES_PASSWORD=${canary}\nBETTER_AUTH_SECRET=auth-secret\nHACHISKY_PUBLIC_ORIGIN=https://hachisky.ilasesorias.com\nHACHISKY_APP_ENV=production\nCLOUDFLARE_TUNNEL_TOKEN=tunnel-token\nDEPLOY_GITHUB_TOKEN=\n`,
    { mode: 0o600 },
  );
  return { root, repo, web, bin, envFile, config };
}

function runPreflight(
  changes: Record<string, string | undefined> = {},
  mutate?: (envFile: string, config: string) => void,
) {
  const f = fixture();
  mutate?.(f.envFile, f.config);
  const result = run(
    preflight,
    ["--env-file", f.envFile, "--repo-root", f.repo],
    {
      PATH: `${f.bin}:${process.env.PATH}`,
      FAKE_REPO: f.repo,
      FAKE_DOCKER_ROOT: f.root,
      ...changes,
    },
  );
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, new RegExp(canary));
  return result;
}

test("setup creates a 0600 environment without printing generated secrets", () => {
  const root = tempRoot("hachisky-setup-");
  const output = join(root, "production.env");
  const result = run(
    setup,
    ["--output", output, "--origin", "https://hachisky.ilasesorias.com"],
    { PATH: fakeSetupPath(root) },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    (readFileSync(output, "utf8").match(/^POSTGRES_PASSWORD=(.+)$/m)?.[1] ?? "")
      .length,
    64,
  );
  assert.equal(
    (
      readFileSync(output, "utf8").match(/^BETTER_AUTH_SECRET=(.+)$/m)?.[1] ??
      ""
    ).length,
    64,
  );
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, /[a-f0-9]{64}/);
  assert.match(readFileSync(output, "utf8"), /^CLOUDFLARE_TUNNEL_TOKEN=$/m);
  assert.equal(run("stat", ["-c", "%a", output]).stdout.trim(), "600");
});

test("setup refuses overwrite unless --force is explicit", () => {
  const root = tempRoot("hachisky-setup-");
  const output = join(root, "production.env");
  writeFileSync(output, "keep\n");
  const env = { PATH: fakeSetupPath(root) };
  assert.equal(
    run(
      setup,
      ["--output", output, "--origin", "https://hachisky.ilasesorias.com"],
      env,
    ).status,
    1,
  );
  assert.equal(readFileSync(output, "utf8"), "keep\n");
  assert.equal(
    run(
      setup,
      [
        "--force",
        "--output",
        output,
        "--origin",
        "https://hachisky.ilasesorias.com",
      ],
      env,
    ).status,
    0,
  );
});

test("production.env is excluded from Git and Docker build contexts", () => {
  assert.match(
    readFileSync(join(appRoot, ".gitignore"), "utf8"),
    /^production[.]env$/m,
  );
  assert.match(
    readFileSync(join(appRoot, ".dockerignore"), "utf8"),
    /^production[.]env$/m,
  );
});

test("preflight accepts the hardened production contract without starting services", () => {
  const result = runPreflight();
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /No services were started/);
});

for (const [name, env, expected] of [
  ["dirty tree", { FAKE_DIRTY: "1" }, "clean"],
  ["detached head", { FAKE_DETACHED: "1" }, "detached"],
  ["non-main branch", { FAKE_BRANCH: "feature" }, "main"],
  ["SHA mismatch", { FAKE_REMOTE_SHA: "other" }, "origin/main"],
  ["old compose", { FAKE_COMPOSE_VERSION: "v2.23.9" }, "2.24.4"],
  ["volume conflict", { FAKE_VOLUME_CONFLICT: "1" }, "outside"],
] as const) {
  test(`preflight rejects ${name}`, () => {
    const result = runPreflight(env);
    assert.equal(result.status, 1);
    assert.match(result.stderr, new RegExp(expected));
  });
}

test("preflight rejects permissive env permissions", () => {
  const result = runPreflight({}, (path) => chmodSync(path, 0o644));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /mode must be 600/);
});

test("preflight rejects missing keys and unsafe public origins", () => {
  const missing = runPreflight({}, (path) =>
    writeFileSync(path, "POSTGRES_PASSWORD=x\n", { mode: 0o600 }),
  );
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /BETTER_AUTH_SECRET/);
  const http = runPreflight({}, (path) => {
    const current = readFileSync(path, "utf8").replace(
      "https://hachisky.ilasesorias.com",
      "http://hachisky.ilasesorias.com",
    );
    writeFileSync(path, current, { mode: 0o600 });
  });
  assert.equal(http.status, 1);
  assert.match(http.stderr, /https subdomain/);
});

test("preflight refreshes origin/main and fails closed when it cannot", () => {
  const result = runPreflight({ FAKE_FETCH_FAIL: "1" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /cannot refresh origin\/main/);
});

test("preflight measures disk on the Docker data directory and fails without it", () => {
  const unknown = runPreflight({ FAKE_DOCKER_INFO_FAIL: "1" });
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /cannot determine Docker data directory/);
  const missing = runPreflight({
    FAKE_DOCKER_ROOT: "/nonexistent/hachisky-docker",
  });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Docker data directory is unavailable/);
});

test("preflight rejects a rendered environment that does not match the env file", () => {
  const variants: Array<Record<string, string>> = [
    { BETTER_AUTH_URL: "https://other.ilasesorias.com" },
    { APP_ENV: "development" },
    { BETTER_AUTH_SECRET: "" },
  ];
  for (const web of variants) {
    const result = runPreflight({}, (_env, config) =>
      writeFileSync(config, `${renderedConfig(web)}\n`),
    );
    assert.equal(result.status, 1, JSON.stringify(web));
    assert.match(
      result.stderr,
      /rendered production environment is inconsistent/,
    );
  }
});

test("preflight accepts an owned pgdata volume and rejects a foreign one", () => {
  const owned = runPreflight({ FAKE_VOLUME_PROJECT: "hachisky" });
  assert.equal(owned.status, 0, owned.stderr);
  const foreign = runPreflight({ FAKE_VOLUME_PROJECT: "other" });
  assert.equal(foreign.status, 1);
  assert.match(foreign.stderr, /not owned by the hachisky Compose project/);
});
