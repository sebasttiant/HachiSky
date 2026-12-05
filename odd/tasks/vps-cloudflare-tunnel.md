# VPS production behind Cloudflare Tunnel
Run HachiSky production on the owner's VPS, reachable only through Cloudflare Tunnel, with no published host ports.
Reference pattern: github.com/sebasttiant/webilasesorias (Engram 7842).

## Specs
- S1: «puedo levantar en mi vposde produccion paa probar ya que notengo vps de pruebas y valdiar graficamente com oesta y podemso ponerle algo como la web de ilasesorias que levanta el tunnel correcto»
- S2: «lo que quier es mejorarlo de tal manera que pueda levantar y sin exponer puerto y poner el tunnel de clouldflra y acceder a mi dominio faicl si exponer nada nada como la web de ilasesorias»
- S3: «de cloudflare sin exponer ningun puerto»
- S4: «lo que vamos a levantar no es pruebas es produccio ne mi vps y vamos mejroar sobre ese»
- S5: Owner decisions: subdomain of ilasesorias.com; start with an empty database; Caddy between tunnel and app; no Cloudflare Access (HachiSky login only).

## Tasks
- T1 (S2, S4, S5): Make the public auth origin and environment configurable for an HTTPS tunnel hostname while keeping the local default; tests through public behavior. Route: worker. Commit: `02ccf79`; independent verification passed (S2, S4, S5).
- T2 (S2, S3, S5): Tunnel-mode Compose: no published host ports, pinned and hardened Caddy and cloudflared on an internal network, guard that refuses any published port; tests. Route: worker. Commit: pending.
- T3 (S1, S4, S5): VPS setup and deploy scripts plus docs: env template by key names only, mode 600 check, fast-forward pull, green-CI check, build on VPS, backup before migrations, smoke checks, image retention and rollback; empty-database first run. Route: worker. Commit: pending.
- T4 (S1, S4): Owner runs VPS preparation, Cloudflare hostname and token, setup and deploy; agent verifies public health and visual state without reading secrets. Route: owner plus parent verification. Pending.

## Log
- L1: «puedo levantar en mi vposde produccion paa probar ya que notengo vps de pruebas y valdiar graficamente com oesta y podemso ponerle algo como la web de ilasesorias que levanta el tunnel correcto»
- L2: «lo que quier es mejorarlo de tal manera que pueda levantar y sin exponer puerto y poner el tunnel de clouldflra y acceder a mi dominio faicl si exponer nada nada como la web de ilasesorias»
- L3: «lo que vamos a levantar no es pruebas es produccio ne mi vps y vamos mejroar sobre ese»
- L4: «de cloudflare sin exponer ningun puerto»
- L5: Decisions: «Subdominio de ilasesorias.com», «Empezar con base vacía», «Sí, con Caddy (recomendado)», «No, solo el login de HachiSky» (after Cloudflare Access was explained).
- L6: Current gap: apps/web/compose.yaml hardcodes BETTER_AUTH_URL=http://127.0.0.1:${HACHISKY_WEB_PORT:-3100} and publishes 127.0.0.1:3100:3000; Better Auth trusts only BETTER_AUTH_URL, so an HTTPS tunnel hostname would fail with INVALID_ORIGIN. The agent cannot read production .env files; the owner runs secret-bearing steps.
