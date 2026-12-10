import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

// Deterministic: every external command (git, curl, docker, df, jq) is a fake
// and the deploy script never touches a real Docker daemon or network.
// Compose runs under `env -i`, so fakes read their state from a baked path.

const appRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const deploy = join(appRoot, "scripts/deploy/deploy.sh");
const canary = "TOKEN-CANARY-NEVER-PRINT";
const githubCanary = "GITHUB-CANARY-NEVER-PRINT";
const sha = "abcdef1234567890abcdef1234567890abcdef12";
const image = "hachisky-web:sha-abcdef123456";
const previous = "hachisky-web:sha-000000000001";
const operatorBuilder = "operator-builder";

interface Options {
  tables?: number;
  migrations?: number;
  migrationPending?: boolean;
  previousImage?: string;
  images?: Array<[string, string]>;
  ci?: "success" | "failure" | "missing";
  diskKb?: number;
  publicFail?: boolean;
  buildFail?: boolean;
  buildxMissing?: boolean;
  githubToken?: string;
}

// Each fixture lives in its own mkdtemp root, removed after the run.
const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function fixture(options: Options = {}) {
  const root = mkdtempSync(join(tmpdir(), "hachisky-deploy-"));
  roots.push(root);
  const repo = join(root, "repo");
  const web = join(repo, "apps/web");
  const bin = join(root, "bin");
  const state = join(root, "state");
  const log = join(state, "calls.log");
  mkdirSync(join(web, "scripts/deploy"), { recursive: true });
  mkdirSync(bin);
  mkdirSync(state);
  const put = (name: string, value: string) =>
    writeFileSync(join(state, name), value);
  put("calls.log", "");
  put("sha", sha);
  put("tables", String(options.tables ?? 0));
  put("migrations", String(options.migrations ?? 0));
  put("disk-kb", String(options.diskKb ?? 16777216));
  put("previous-image", options.previousImage ?? "");
  put(
    "images",
    (options.images ?? []).map((row) => row.join(" ")).join("\n") + "\n",
  );
  if (options.migrationPending) put("migration-pending", "1");
  if (options.publicFail) put("public-fail", "1");
  if (options.buildFail) put("build-fail", "1");
  if (options.buildxMissing) put("buildx-missing", "1");
  // A builder the operator already had; the deploy must never remove it.
  put("builders", `${operatorBuilder}\n`);
  const runs =
    options.ci === "missing"
      ? []
      : [
          {
            name: "Verify on Node 26 (Docker)",
            status: "completed",
            conclusion: options.ci ?? "success",
            app: { slug: "github-actions" },
          },
        ];
  put("checks.json", JSON.stringify({ check_runs: runs }));

  writeFileSync(join(web, "compose.yaml"), "name: hachisky\nservices: {}\n");
  writeFileSync(join(web, "compose.tunnel.yaml"), "services: {}\n");
  writeFileSync(join(web, "Dockerfile"), "FROM scratch\n");
  writeFileSync(
    join(web, "scripts/deploy/preflight.sh"),
    `#!/bin/sh\nprintf 'preflight\\n' >>'${log}'\n`,
  );
  writeFileSync(
    join(web, "scripts/assert-no-published-ports.sh"),
    `#!/bin/sh\nprintf 'port-guard %s\\n' "$*" >>'${log}'\n`,
  );
  chmodSync(join(web, "scripts/deploy/preflight.sh"), 0o755);
  chmodSync(join(web, "scripts/assert-no-published-ports.sh"), 0o755);

  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh
printf 'git %s\\n' "$*" >>'${log}'
case "$*" in
  "symbolic-ref --quiet --short HEAD") printf 'main\\n' ;;
  "status --porcelain") ;;
  "fetch --quiet origin main") ;;
  "rev-parse refs/remotes/origin/main"|"rev-parse HEAD") printf '${sha}\\n' ;;
  "merge --ff-only --quiet ${sha}") ;;
  *) printf 'unexpected git: %s\\n' "$*" >&2; exit 2 ;;
esac
`,
  );
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/sh
printf 'curl %s\\n' "$*" >>'${log}'
case "$*" in
  *api.github.com*)
    config=; prev=
    for a in "$@"; do [ "$prev" = --config ] && config=$a; prev=$a; done
    if [ -n "$config" ] && grep -q 'Authorization: Bearer' "$config"; then printf 'auth\\n' >'${state}/github-auth'; fi
    cat '${state}/checks.json' ;;
  *--dump-header*) printf 'HTTP/2 200\\nstrict-transport-security: max-age=31536000\\nx-content-type-options: nosniff\\n\\n' ;;
  */api/health*) [ ! -f '${state}/public-fail' ] || exit 22; printf '{"status":"ok","database":"ok"}\\n' ;;
  *) exit 2 ;;
esac
`,
  );
  writeFileSync(
    join(bin, "df"),
    `#!/bin/sh\nprintf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\nfake 0 0 %s 0%% /\\n' "$(cat '${state}/disk-kb')"\n`,
  );
  // Minimal jq: the CI test image has no jq. Evaluates only the filters the
  // deploy script uses. For -n it evaluates the script's own receipt object
  // filter (variables substituted), so tests see the real nested shape.
  writeFileSync(
    join(bin, "jq"),
    `#!/usr/bin/env node
const args = process.argv.slice(2); const named = {}; let filter = ""; let nullInput = false;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "-n") nullInput = true;
  else if (a === "-e") continue;
  else if (a === "--arg") { named[args[i + 1]] = args[i + 2]; i += 2; }
  else if (a === "--argjson") { named[args[i + 1]] = JSON.parse(args[i + 2]); i += 2; }
  else filter = a;
}
if (nullInput) {
  let js = filter.replace('($removed | split(" ") | map(select(length > 0)))', JSON.stringify(String(named.removed || "").split(" ").filter(Boolean)));
  js = js.replace(/\\$([A-Za-z_][A-Za-z0-9_]*)/g, (_, n) => { if (!(n in named)) throw new Error("unbound $" + n); return JSON.stringify(named[n]); });
  process.stdout.write(JSON.stringify(Function('"use strict"; return (' + js + ");")()) + "\\n");
  process.exit(0);
}
const input = JSON.parse(require("fs").readFileSync(0, "utf8"));
let ok;
if (filter.includes("check_runs")) ok = input.check_runs.some((r) => r.name === named.name && r.status === "completed" && r.conclusion === "success" && r.app && r.app.slug === "github-actions");
else if (filter.includes('.status == "ok"')) ok = input.status === "ok" && input.database === "ok";
else process.exit(3);
process.exit(ok ? 0 : 1);
`,
  );
  writeFileSync(
    join(bin, "docker"),
    `#!/usr/bin/env node
const fs = require("fs"); const path = require("path");
const S = ${JSON.stringify(state)}; const st = (p) => path.join(S, p);
const read = (p, d = "") => { try { return fs.readFileSync(st(p), "utf8"); } catch { return d; } };
const opt = (p) => fs.existsSync(st(p));
const args = process.argv.slice(2); const line = args.join(" ");
const tag = process.env.HACHISKY_WEB_IMAGE ? " [" + process.env.HACHISKY_WEB_IMAGE + "]" : "";
fs.appendFileSync(st("calls.log"), "docker" + tag + " " + line + "\\n");
const out = (s) => process.stdout.write(s);
const stdin = () => { try { return fs.readFileSync(0, "utf8"); } catch { return ""; } };
const images = () => read("images").split("\\n").filter(Boolean).map((l) => l.split(" "));
const has = (r) => images().some(([x]) => x === r);
const bad = () => { process.stderr.write("unexpected docker call: " + line + "\\n"); process.exit(2); };
if (args[0] === "info") { out(S + "\\n"); process.exit(0); }
if (args[0] === "buildx") {
  const builders = () => read("builders").split("\\n").filter(Boolean);
  const save = (list) => fs.writeFileSync(st("builders"), list.map((b) => b + "\\n").join(""));
  if (args[1] === "version" && args.length === 2) process.exit(opt("buildx-missing") ? 1 : 0);
  if (args[1] === "inspect" && args.length === 3) process.exit(builders().includes(args[2]) ? 0 : 1);
  if (args[1] === "create" && args.length === 6 && args[2] === "--name" && args[4] === "--driver" && args[5] === "docker-container") {
    if (builders().includes(args[3])) process.exit(1);
    save([...builders(), args[3]]); process.exit(0);
  }
  if (args[1] === "build") {
    const b = args[args.indexOf("--builder") + 1];
    if (!builders().includes(b) || b === ${JSON.stringify(operatorBuilder)} || !args.includes("--load")) bad();
    if (opt("build-fail")) process.exit(1);
    fs.appendFileSync(st("images"), args[args.indexOf("-t") + 1] + " 2026-12-10T12:00:00Z\\n");
    process.exit(0);
  }
  if (args[1] === "rm" && args.length === 3) {
    if (!builders().includes(args[2])) process.exit(1);
    save(builders().filter((b) => b !== args[2])); process.exit(0);
  }
}
if (args[0] === "inspect") { out(read("previous-image") + "\\n"); process.exit(0); }
if (args[0] === "image" && args[1] === "inspect") {
  const fi = args.indexOf("--format"); const fmt = fi >= 0 ? args[fi + 1] : "";
  const ref = args.slice(2).filter((a, i, all) => a !== "--format" && all[i - 1] !== "--format")[0];
  if (!has(ref)) process.exit(1);
  if (fmt.includes(".Created")) out(images().find(([x]) => x === ref)[1] + "\\n");
  else if (fmt.includes("revision")) out(read("sha") + "\\n");
  else if (fmt.includes(".Id")) out("sha256:fake-" + ref + "\\n");
  else out("[]\\n");
  process.exit(0);
}
if (args[0] === "image" && args[1] === "ls") {
  if (!args.includes("-q")) out(images().map(([r]) => r).join("\\n") + "\\n");
  process.exit(0);
}
if (args[0] === "image" && args[1] === "rm" && args.length === 3) {
  fs.writeFileSync(st("images"), images().filter(([x]) => x !== args[2]).map((r) => r.join(" ")).join("\\n") + "\\n");
  process.exit(0);
}
if (args[0] === "compose") {
  const sub = args.slice(args.lastIndexOf("-f") + 2); const s = sub.join(" ");
  if (s === "ps -q web") { if (read("previous-image")) out("cid-previous\\n"); process.exit(0); }
  if (["up -d --wait db", "stop web caddy cloudflared", "run --rm --no-deps init-admin", "up -d --wait --no-deps web caddy cloudflared"].includes(s)) process.exit(0);
  if (s === "run --rm --no-deps migrate") {
    if (opt("migration-pending") && !opt("migrated")) { fs.writeFileSync(st("migrations"), String(Number(read("migrations", "0")) + 1)); fs.writeFileSync(st("migrated"), "1"); }
    process.exit(0);
  }
  if (s.startsWith("exec -T caddy wget")) { out('{"status":"ok","database":"ok"}\\n'); process.exit(0); }
  if (s === "exec -T db pg_restore --list") { stdin(); process.exit(0); }
  if (s.startsWith("exec -T db sh -ec")) {
    if (sub[5].includes("pg_dump")) { out("fake-dump"); process.exit(0); }
    const sql = stdin();
    if (sql.includes("__drizzle_migrations")) out(read("migrations", "0") + "\\n");
    else if (sql.includes("pg_tables")) out(read("tables", "0") + "\\n");
    else if (sql.includes("pg_database_size")) out("1048576\\n");
    else bad();
    process.exit(0);
  }
}
bad();
`,
  );
  for (const file of ["git", "curl", "df", "jq", "docker"])
    chmodSync(join(bin, file), 0o755);

  const envFile = join(root, "production.env");
  writeFileSync(
    envFile,
    `POSTGRES_PASSWORD=db-secret\nBETTER_AUTH_SECRET=auth-secret\nHACHISKY_PUBLIC_ORIGIN=https://hachisky.ilasesorias.com\nHACHISKY_APP_ENV=production\nCLOUDFLARE_TUNNEL_TOKEN=${canary}\nDEPLOY_GITHUB_TOKEN=${options.githubToken ?? ""}\n`,
    { mode: 0o600 },
  );
  return {
    root,
    web,
    state,
    log,
    envFile,
    backupDir: join(root, "backups"),
    receiptDir: join(root, "receipts"),
    run(extraArgs: string[] = []) {
      const result = spawnSync(
        deploy,
        [
          "--env-file",
          envFile,
          "--repo-root",
          repo,
          "--backup-dir",
          join(root, "backups"),
          "--receipt-dir",
          join(root, "receipts"),
          ...extraArgs,
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            HACHISKY_SECRETS_UID: String(process.getuid?.() ?? 1000),
          },
        },
      );
      const output = `${result.stdout}\n${result.stderr}`;
      assert.doesNotMatch(output, new RegExp(canary));
      assert.doesNotMatch(output, new RegExp(githubCanary));
      return { ...result, output, calls: readFileSync(log, "utf8") };
    },
  };
}

function receipts(dir: string) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name: string) => name.endsWith(".json"))
    .map((name: string) => JSON.parse(readFileSync(join(dir, name), "utf8")));
}

function assertOrdered(calls: string, steps: string[]) {
  let from = 0;
  for (const step of steps) {
    const at = calls.indexOf(step, from);
    assert.ok(at >= 0, `missing or out of order: ${step}\n${calls}`);
    from = at + step.length;
  }
}

// The one builder this run created: created, used for the build, and removed.
// The operator's pre-existing builder is never touched.
function assertOwnedBuilder(f: ReturnType<typeof fixture>, calls: string) {
  const created = [
    ...calls.matchAll(
      /^docker buildx create --name (\S+) --driver docker-container$/gm,
    ),
  ].map((m) => m[1]);
  assert.equal(created.length, 1, calls);
  const name = created[0] ?? "";
  assert.match(name, /^hachisky-deploy-abcdef123456-\d+-\d+-\d+$/);
  assert.match(
    calls,
    new RegExp(`^docker buildx build --builder ${name} --load `, "m"),
  );
  const removed = [...calls.matchAll(/^docker buildx rm (\S+)$/gm)].map(
    (m) => m[1],
  );
  assert.deepEqual(removed, [name]);
  assert.equal(
    readFileSync(join(f.state, "builders"), "utf8"),
    `${operatorBuilder}\n`,
  );
  return name;
}

test("first deployment: green CI gates the fast-forward, then the ordered empty-database flow", () => {
  const f = fixture({ migrationPending: true });
  const r = f.run();
  assert.equal(r.status, 0, r.output);
  assertOrdered(r.calls, [
    "git fetch --quiet origin main",
    "check-runs?filter=latest&per_page=100",
    `git merge --ff-only --quiet ${sha}`,
    "preflight",
    "docker info",
    "docker buildx version",
    "docker buildx inspect hachisky-deploy-abcdef123456-",
    "docker buildx create --name hachisky-deploy-abcdef123456-",
    `--load --target runtime --label org.opencontainers.image.revision=${sha}`,
    "docker buildx rm hachisky-deploy-abcdef123456-",
    "up -d --wait db",
    "stop web caddy cloudflared",
    "run --rm --no-deps migrate",
    "run --rm --no-deps init-admin",
    "up -d --wait --no-deps web caddy cloudflared",
    "exec -T caddy wget",
    "https://hachisky.ilasesorias.com/api/health",
    "port-guard",
  ]);
  assert.match(r.stdout, /First-run database detected/);
  assert.match(r.stdout, /Migrations applied: 0 -> 1/);
  assert.match(r.stdout, /Deployment succeeded/);
  assert.doesNotMatch(r.calls, /pg_dump/);
  assert.equal(existsSync(f.backupDir), false);
  assertOwnedBuilder(f, r.calls);
  // Tunnel registration is proven by `up --wait` + the cloudflared healthcheck.
  assert.doesNotMatch(r.calls, / logs /);
  const [receipt, ...rest] = receipts(f.receiptDir);
  assert.equal(rest.length, 0);
  assert.equal(receipt.status, "success");
  assert.equal(receipt.first_run, true);
  assert.equal(receipt.image, image);
  assert.equal(receipt.sha, sha);
  assert.equal(receipt.built, true);
  assert.equal(receipt.rollback, "none");
  assert.deepEqual(receipt.migrations, { before: "0", after: "1" });
  assert.deepEqual(receipt.removed_images, []);
  assert.equal("migration_before" in receipt, false);
  assert.equal("removed" in receipt, false);
});

test("an existing database is dumped and verified with serving stopped before migrations", () => {
  const f = fixture({ tables: 4, migrations: 3 });
  const r = f.run();
  assert.equal(r.status, 0, r.output);
  assertOrdered(r.calls, [
    "stop web caddy cloudflared",
    "pg_dump",
    "exec -T db pg_restore --list",
    "run --rm --no-deps migrate",
  ]);
  assert.match(r.stdout, /Verified database backup/);
  const files = readdirSync(f.backupDir);
  assert.equal(files.length, 1, "no partial dump is left behind");
  assert.match(files[0], /^\d{8}T\d{6}Z-pre-abcdef123456\.dump$/);
  assert.equal(statSync(join(f.backupDir, files[0])).mode & 0o777, 0o600);
  const [receipt] = receipts(f.receiptDir);
  assert.equal(receipt.first_run, false);
  assert.equal(receipt.backup, join(f.backupDir, files[0]));
});

test("CI that is not green for the exact commit refuses before the checkout or Docker changes", () => {
  for (const ci of ["failure", "missing"] as const) {
    const f = fixture({ ci });
    const r = f.run();
    assert.equal(r.status, 1, r.output);
    assert.match(
      r.stderr,
      /required CI "Verify on Node 26 \(Docker\)" is not successful/,
    );
    assert.doesNotMatch(r.calls, /git merge|preflight|^docker /m);
    assert.equal(receipts(f.receiptDir).length, 0);
  }
});

test("unsafe disk headroom fails before any build or service change", () => {
  const f = fixture({ diskKb: 4 * 1048576 });
  const r = f.run();
  assert.equal(r.status, 1, r.output);
  assert.match(
    r.stderr,
    /unsafe disk headroom: 4 GiB free for Docker, 8 GiB required; no image, service, volume or database was changed \(checkout is at abcdef123456\)/,
  );
  assert.doesNotMatch(r.calls, /buildx|docker.* compose /);
  assert.equal(receipts(f.receiptDir).length, 0);
});

test("missing Buildx fails before any builder, image or service change", () => {
  const f = fixture({ buildxMissing: true });
  const r = f.run();
  assert.equal(r.status, 1, r.output);
  assert.match(
    r.stderr,
    /docker buildx is required; no image, service, volume or database was changed/,
  );
  assert.doesNotMatch(r.calls, /buildx (create|build|rm)|docker.* compose /);
  assert.equal(receipts(f.receiptDir).length, 0);
});

test("a migration-count change followed by a failure stops serving and forbids automatic rollback", () => {
  const f = fixture({
    tables: 2,
    migrations: 1,
    migrationPending: true,
    previousImage: previous,
    images: [[previous, "2026-12-01T00:00:00Z"]],
    publicFail: true,
  });
  const r = f.run();
  assert.notEqual(r.status, 0);
  assert.match(
    r.stderr,
    /migrations changed; serving is stopped and automatic rollback is forbidden/,
  );
  assert.doesNotMatch(r.calls, new RegExp(`\\[${previous}\\]`));
  const composeCalls = r.calls
    .trim()
    .split("\n")
    .filter((line: string) => line.includes(" compose "));
  assert.match(composeCalls.at(-1) ?? "", /stop web caddy cloudflared/);
  const [receipt] = receipts(f.receiptDir);
  assert.equal(receipt.status, "failed");
  assert.equal(receipt.rollback, "forbidden");
  assert.match(receipt.backup, /-pre-abcdef123456\.dump$/);
});

test("a failure without a migration change restores the previous image", () => {
  const f = fixture({
    tables: 2,
    migrations: 5,
    previousImage: previous,
    images: [[previous, "2026-12-01T00:00:00Z"]],
    publicFail: true,
  });
  const r = f.run();
  assert.notEqual(r.status, 0);
  assert.match(
    r.stderr,
    /restored previous image hachisky-web:sha-000000000001/,
  );
  assert.match(
    r.calls,
    new RegExp(
      `docker \\[${previous}\\] compose .* up -d --wait --no-deps web caddy cloudflared`,
    ),
  );
  const [receipt] = receipts(f.receiptDir);
  assert.equal(receipt.rollback, "restored");
  assert.equal(receipt.previous_image, previous);
});

test("a build failure leaves the running version untouched", () => {
  const f = fixture({
    previousImage: previous,
    images: [[previous, "2026-12-01T00:00:00Z"]],
    buildFail: true,
  });
  const r = f.run();
  assert.notEqual(r.status, 0);
  assert.match(
    r.stderr,
    /failed before serving changed; the running version was left untouched/,
  );
  assert.doesNotMatch(r.calls, /compose .* (stop|up|run) /);
  assertOwnedBuilder(f, r.calls);
  const [receipt] = receipts(f.receiptDir);
  assert.equal(receipt.rollback, "not-needed");
  assert.equal(receipt.built, false);
});

test("an existing image for the commit is reused instead of rebuilt", () => {
  const f = fixture({
    tables: 1,
    migrations: 1,
    images: [[image, "2026-12-09T00:00:00Z"]],
  });
  const r = f.run();
  assert.equal(r.status, 0, r.output);
  assert.match(r.stdout, /Reusing existing image/);
  assert.doesNotMatch(r.calls, /buildx (create|build|rm)/);
});

test("retention keeps the newest commit images, the rollback image, and bounded backups and receipts", () => {
  const old = (n: number) => `hachisky-web:sha-00000000000${n}`;
  const f = fixture({
    tables: 1,
    migrations: 1,
    previousImage: old(1),
    images: [
      [old(1), "2026-11-01T00:00:00Z"],
      [old(2), "2026-11-02T00:00:00Z"],
      [old(3), "2026-11-03T00:00:00Z"],
      [old(4), "2026-11-04T00:00:00Z"],
      ["hachisky-web:local", "2026-11-05T00:00:00Z"],
    ],
  });
  mkdirSync(f.backupDir, { mode: 0o700 });
  mkdirSync(f.receiptDir, { mode: 0o700 });
  for (const day of ["01", "02", "03"]) {
    writeFileSync(
      join(f.backupDir, `202612${day}T000000Z-pre-111111111111.dump`),
      "old",
    );
    writeFileSync(
      join(f.receiptDir, `202612${day}T000000Z-111111111111-success.json`),
      "{}",
    );
  }
  writeFileSync(join(f.backupDir, "unrelated.sql"), "keep");
  const r = f.run([
    "--keep-images",
    "2",
    "--keep-backups",
    "2",
    "--keep-receipts",
    "2",
  ]);
  assert.equal(r.status, 0, r.output);
  const removed = [...r.calls.matchAll(/^docker image rm (\S+)$/gm)].map(
    (m) => m[1],
  );
  assert.deepEqual(removed.sort(), [old(2), old(3)]);
  assert.match(
    r.stdout,
    /removed: hachisky-web:sha-00000000000[23] hachisky-web:sha-00000000000[23]\./,
  );
  const receipt = receipts(f.receiptDir).find(
    (entry: { sha?: string }) => entry.sha === sha,
  );
  assert.deepEqual([...(receipt?.removed_images ?? [])].sort(), [
    old(2),
    old(3),
  ]);
  const backups = readdirSync(f.backupDir).sort();
  assert.equal(backups.length, 3);
  assert.ok(backups.includes("unrelated.sql"));
  assert.ok(backups.includes("20261203T000000Z-pre-111111111111.dump"));
  assert.ok(
    backups.some((name: string) => name.endsWith("-pre-abcdef123456.dump")),
  );
  const kept = readdirSync(f.receiptDir).filter((name: string) =>
    name.endsWith(".json"),
  );
  assert.equal(kept.length, 2);
  assert.ok(
    kept.some((name: string) => name.endsWith("-abcdef123456-success.json")),
  );
});

test("the GitHub token reaches only the GitHub API and never the public origin", () => {
  const f = fixture({ githubToken: githubCanary });
  const r = f.run();
  assert.equal(r.status, 0, r.output);
  assert.equal(existsSync(join(f.state, "github-auth")), true);
  for (const line of r.calls
    .split("\n")
    .filter((l: string) => l.includes("ilasesorias.com"))) {
    assert.doesNotMatch(line, /--config/);
  }
  assert.doesNotMatch(r.calls, new RegExp(githubCanary));
});

test("the workflow never prunes globally, removes volumes, or forces image removal", () => {
  const source = readFileSync(deploy, "utf8")
    .split("\n")
    .filter((line: string) => !line.trimStart().startsWith("#"))
    .join("\n");
  for (const forbidden of [
    /\bprune\b/,
    /down\s+-v/,
    /volume\s+rm/,
    /\brmi\b/,
    /image rm (-f|--force)/,
    /git (reset|clean|checkout)/,
    /\blogs\b/,
    /--keep-state/,
  ]) {
    assert.doesNotMatch(source, forbidden);
  }
  // The only builder ever removed is the one this run created.
  const builderRemovals = [...source.matchAll(/buildx rm (\S+)/g)].map(
    (m) => m[1],
  );
  assert.ok(builderRemovals.length > 0);
  for (const target of builderRemovals)
    assert.match(target ?? "", /^"?\$builder[";]?$/);
});
