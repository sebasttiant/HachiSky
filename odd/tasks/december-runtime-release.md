# December runtime release
Refresh the active application before delivery; preserve historical spikes and production data.

## Specs
- S1: «y recuerda valida todas la versiones de el servidor de node y frameworks y demas recuerda tenemos que subir todo lo ultimo seguro y bien hecho»
- S2: «si todo pasa haz el merger a produccion y sube todo»

## Tasks
- T1 (S1): Refresh active Node, pnpm and direct application pins and lockfile, runtime checks and current documentation. Route: worker; commit pending.
- T2 (S1): Verify frozen install, audit, Docker gates, tests and production build in isolation. Route: independent verification; pending.
- T3 (S2): Publish through approved issue and PR, wait for successful exact-head CI and then merge. Verify main CI. Route: parent; pending.
- T4 (S2): Deploy verified main to existing local Compose production after checking volume identity, backups and rollback; verify runtime, health and preserved data. Route: parent; pending.

## Log
- L1: «y recuerda valida todas la versiones de el servidor de node y frameworks y demas recuerda tenemos que subir todo lo ultimo seguro y bien hecho»
- L2: Preflight found Node 26.13.0 predates a security release; do not deploy the prior candidate. Registry comparison identified 26.14.0 LTS, pnpm 12.26.0, Next 16.5.0 and several patch updates. Versions require independent confirmation and testing. No production operation authorized before gates pass.
