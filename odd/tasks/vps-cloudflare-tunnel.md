# VPS production behind Cloudflare Tunnel
Run HachiSky production on the owner's VPS, reachable only through Cloudflare Tunnel, with no published host ports.
Reference pattern: github.com/sebasttiant/webilasesorias (Engram 7842).

## Specs
- S1: «puedo levantar en mi vposde produccion paa probar ya que notengo vps de pruebas y valdiar graficamente com oesta y podemso ponerle algo como la web de ilasesorias que levanta el tunnel correcto»
- S2: «lo que quier es mejorarlo de tal manera que pueda levantar y sin exponer puerto y poner el tunnel de clouldflra y acceder a mi dominio faicl si exponer nada nada como la web de ilasesorias»
- S3: «de cloudflare sin exponer ningun puerto»
- S4: «lo que vamos a levantar no es pruebas es produccio ne mi vps y vamos mejroar sobre ese»
- S5: Owner decisions: subdomain of ilasesorias.com; start with an empty database; Caddy between tunnel and app; no Cloudflare Access (HachiSky login only).
- S6: «y borra lo que no necesites me estas colapsando la maquina»
- S7: «continua sin colapsar ya depure»

## Tasks
- T1 (S2, S4, S5): Make the public auth origin and environment configurable for an HTTPS tunnel hostname while keeping the local default; tests through public behavior. Route: worker. Commit: `02ccf79`; independent verification passed (S2, S4, S5).
- T2 (S2, S3, S5): Tunnel-mode Compose: no published host ports, pinned and hardened Caddy and cloudflared on an internal network, guard that refuses any published port; tests. Route: worker. Commit: `b09bb8d`; worker verification passed (899 tests, 0 failures) and parent structural checks passed (35/35). Independent verifier unavailable due quota.
- T3a (S1, S4, S5): Safe environment setup and read-only VPS preflight: mode 600, required-key and HTTPS-origin validation, clean exact-main check, capacity check, merged Compose render, zero-port guard and volume-conflict refusal. Route: parent after two workers exhausted quota without edits. Commit: `80cc4bd`; PR #24.
- T3b (S1, S4, S5-S7): Deploy workflow: fast-forward pull, green-CI check, build on VPS, backup before migrations, smoke checks, bounded image/build retention and rollback; empty-database first run. It fails before heavy work when disk headroom is unsafe, uses an ephemeral workflow-owned Buildx builder, cleans only artifacts owned by the workflow, and never uses global prune or deletes volumes. Route: delegated writer because the context backstop fired. Commit: `2e94098`; issue #25; PR #26 stacked on PR #24; independent verification passed for S1, S4, S5, S6 and S7.
- T4 (S1, S4): Owner runs VPS preparation, Cloudflare hostname and token, setup and deploy; agent verifies public health and visual state without reading secrets. Route: owner plus parent verification. Pending.

## Log
- L1: «puedo levantar en mi vposde produccion paa probar ya que notengo vps de pruebas y valdiar graficamente com oesta y podemso ponerle algo como la web de ilasesorias que levanta el tunnel correcto»
- L2: «lo que quier es mejorarlo de tal manera que pueda levantar y sin exponer puerto y poner el tunnel de clouldflra y acceder a mi dominio faicl si exponer nada nada como la web de ilasesorias»
- L3: «lo que vamos a levantar no es pruebas es produccio ne mi vps y vamos mejroar sobre ese»
- L4: «de cloudflare sin exponer ningun puerto»
- L5: Decisions: «Subdominio de ilasesorias.com», «Empezar con base vacía», «Sí, con Caddy (recomendado)», «No, solo el login de HachiSky» (after Cloudflare Access was explained).
- L6: Initial gap: apps/web/compose.yaml hardcoded BETTER_AUTH_URL=http://127.0.0.1:${HACHISKY_WEB_PORT:-3100} and published 127.0.0.1:3100:3000; Better Auth trusted only BETTER_AUTH_URL, so an HTTPS tunnel hostname would fail with INVALID_ORIGIN. T1-T2 now resolve these gaps through configurable production origin and a zero-port tunnel overlay. The agent cannot read production .env files; the owner runs secret-bearing steps.
- L7: Work-unit boundary: T1 commit `02ccf79`; T2 commit `b09bb8d`. The combined branch exceeds the preferred 400 authored-line review slice because T2 adds security configuration, a fail-closed port guard, docs, and 23 tunnel tests. The owner selected stacked PRs to main and explicitly accepted `size:exception` for the cohesive T2 slice.
- L8: Delivery chain started: issue #19 / PR #21 (T1 → main), issue #20 / PR #22 (T2 → PR #21), PR #24 (T3a → main). T3b follows as the next slice. Two T3 workers exhausted quota without editing; parent implementation continued from the unchanged worktree.
- L9: «y borra lo que no necesites me estas colapsando la maquina»
- L10: «continua sin colapsar ya depure». Local check before continuing: root filesystem has 18 GiB free at 92% used; Docker reports 6.226 GB build cache but only 967.4 MB reclaimable. No broad cleanup or heavy build is authorized; T3b work proceeds with focused tests and bounded workflow-owned cleanup.
- L11: T3b verification: 63/63 focused infrastructure tests passed; shell syntax passed; independent verifier returned PASS for S1, S4, S5, S6 and S7 after correcting the cloudflared log probe, bounding build cache with an ephemeral owned builder, clarifying refusal effects, and checking the real receipt shape. No Docker build, pull, Compose start, prune or production deployment ran locally. Owner selected one cohesive stacked PR with `size:exception` for the 1,193-line review unit. Issue #25 approved; behavior commit `2e94098`; PR #26 opened against `feat/vps-preflight` / PR #24.
