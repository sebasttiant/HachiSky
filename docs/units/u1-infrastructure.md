# Unidad 1 — Infraestructura

Entrega la base técnica de la aplicación web de HachiSky: proyecto Next.js,
PostgreSQL con migraciones, verificación de salud y flujo de desarrollo y
prueba con Docker. No entrega pantallas de negocio ni autenticación.

## Implementado (U1)

### Stack

| Componente | Versión |
| --- | --- |
| Next.js | 16.5.0 |
| React / React DOM | 19.3.1 |
| TypeScript | 7.0.2 |
| Node.js | 26.14.0 (imagen `node:26.14.0-trixie-slim`, fijada por digest) |
| pnpm | 12.26.0 (instalado explícitamente; Node 26 no incluye Corepack) |
| Biome | 2.6.10 |
| Better Auth / CLI | 1.7.29 |
| drizzle-orm | 0.45.4 |
| drizzle-kit | 0.31.11 |
| pg | 8.23.1 |
| sharp | 0.35.6 |
| zod | 4.6.7 |
| PostgreSQL | 18.7 (imagen `postgres:18.7-trixie`, fijada por digest) |

Base del sistema operativo: Debian 13 (trixie). Solo `amd64` está validado.

### Infraestructura Docker

- Proyecto Compose `hachisky` (`apps/web/compose.yaml`).
- Servicio `db`: PostgreSQL con volumen nombrado `pgdata`, sin puerto
  publicado, en la red `app-net`.
- Servicio `migrate`: contenedor de un solo uso que ejecuta
  `src/db/migrate.ts` y termina al finalizar.
- Servicio `web`: publica `127.0.0.1:${HACHISKY_WEB_PORT:-3100}:3000`, con
  healthcheck contra `/api/health`. El puerto `3000` se evita por estar en
  uso por otro proyecto local.
- Origen público y entorno opcionales: `HACHISKY_PUBLIC_ORIGIN` alimenta
  `BETTER_AUTH_URL` (`web`, `init-admin`, `bootstrap-admin`; por defecto
  `http://127.0.0.1:${HACHISKY_WEB_PORT:-3100}`) y `HACHISKY_APP_ENV`
  alimenta `APP_ENV` (`migrate`, `web`, `init-admin`, `bootstrap-admin`; por
  defecto `development`). Sin definir o vacías, la configuración renderizada
  no cambia. `HACHISKY_APP_ENV=production` exige un origen `https`; si no, el
  preflight de `web` sale con código 1 nombrando `BETTER_AUTH_URL`, nunca su
  valor. El perfil `test` mantiene siempre `APP_ENV=test`.
- Perfil `test`: `db-test` (PostgreSQL desechable en `tmpfs`, credenciales
  propias, `cluster_name=hachisky-test`) y `test`, ambos únicamente en la red
  interna `test-net`, sin acceso a las credenciales reales.
- Modo túnel para producción en VPS: `compose.tunnel.yaml` sobre la base
  elimina todo puerto publicado y añade `caddy` y `cloudflared` (imágenes
  oficiales fijadas por etiqueta y digest, endurecidas) en la red interna
  `edge`; exige `HACHISKY_PUBLIC_ORIGIN` y `CLOUDFLARE_TUNNEL_TOKEN`.
  `scripts/assert-no-published-ports.sh` rechaza cualquier puerto publicado.
  Ver `apps/web/README.md`, «Tunnel mode».

### Guarda de pruebas

`src/db/test-guard.ts` exige `APP_ENV=test` y compara la identidad completa
del destino contra `hachisky_test` / usuario `hachisky_test` / cluster
`hachisky-test` / host `db-test`. Un simple sufijo `_test` en el nombre de la
base no es suficiente: se comparan los cuatro campos para evitar que una
configuración incorrecta apunte una prueba a una base real.

### Migraciones

- `drizzle/0000_baseline.sql` crea `app_instance` (fila única, `id = 1`, con
  `installed_at`) y la inserta de forma idempotente.
- El migrador (`src/db/migrate.ts`) registra únicamente
  `migrations before=N after=M`. Los errores se registran como
  `Migration failed (code=<SQLSTATE>)`, o `code=unknown` si no hay un código
  de 5 caracteres alfanuméricos disponible; nunca se registra el mensaje de
  error crudo.

### Verificación de salud

`GET /api/health`:

- `200 {"status":"ok","database":"ok","migrations":N}` cuando todo está bien.
- `503` con `database: "unavailable"` si la base no responde.
- `503` con `migrations: "unavailable"` si falla la consulta de conteo.
- `503` con `migrations: "pending"` si el conteo es cero.

Ninguna respuesta expone texto de error. Limitación: un conteo mayor o igual
a 1 no prueba que **todas** las migraciones esperadas estén aplicadas (no se
compara contra el journal local).

### Gestión de dependencias

- `apps/web/pnpm-workspace.yaml` aprueba explícitamente scripts de instalación
  solo para `esbuild` (`allowBuilds: { esbuild: true }`), decisión del
  propietario del 2026-09-27.
- Overrides acotados reemplazan `esbuild@0.18.20` por `0.25.12` y
  `source-map-js@1.2.1` por `1.2.2`, cerrando sus advisories sin ampliar el
  rango de otras dependencias. `drizzle-kit check` y las pruebas de migración
  validan el override de esbuild.
- Las excepciones de antigüedad enumeran únicamente Biome 2.6.6 y sus binarios
  por plataforma; versiones futuras continúan sujetas a la política de pnpm.
- Instalación reproducible con `--frozen-lockfile`; `pnpm audit` reporta cero
  vulnerabilidades conocidas para el lockfile actualizado.

## Evidencia de verificación

### Spike previo (2026-09-27)

Validación de compatibilidad TypeScript 7.0.2 + Next.js 16.3.6 en Docker:
typecheck, lint y build en 0; un error deliberado (`TS2322`) provocó salida
con código 1 y el mensaje `error TS2322` esperado en el archivo intencional.
Las capas de instalación provinieron de la caché de Docker (la política de
antigüedad de versión de pnpm no se ejerció en esa corrida); la generación de
PDF no se repitió en esa validación.

### Corrida de U1

- Typecheck, lint, test y build: 0 fallos.
- Migrador: `before=0 after=1` en la primera ejecución, `before=1 after=1` en
  una repetición.
- `/api/health`: 200 con `migrations: 1`.
- El contenedor de pruebas no puede resolver el host `db` (aislamiento de red
  confirmado).
- `.env` ausente en las imágenes construidas; la contraseña no aparece en los
  registros.
- Identidad de persistencia idéntica antes y después de un ciclo
  `down`/`up`.

### Correcciones de U1 (tras revisión independiente)

Una revisión independiente (Pi) identificó tres problemas: el endpoint de
salud ocultaba fallas en la consulta de migraciones, el migrador registraba
mensajes de error crudos, y el script de verificación de persistencia
ignoraba un puerto definido únicamente en `.env`. Correcciones aplicadas con
TDD:

- RED genuino observado: `ERR_MODULE_NOT_FOUND` para `health.ts` y ausencia
  del export `describeMigrationError`; 12 pruebas en verde y 2 en rojo.
- GREEN: 22/22 pruebas en verde tras la corrección.
- Chequeos completos (typecheck, lint, test, build): 0 fallos.
- Persistencia verificada en el puerto por defecto (3100), con una variable
  de shell (3101) y con el puerto definido únicamente en un archivo de
  entorno temporal (3102, sin tocar el `.env` real), restaurando cada vez el
  estado saludable en 3100.

**Nota sobre TDD estricto**: no se demostró RED antes de la implementación
inicial del código de U1 (fue implementación directa); sí se demostró
correctamente el ciclo RED-GREEN para las tres correcciones posteriores.

### Lint

4 advertencias intencionales de `!important` en la regla de movimiento
reducido de `globals.css`.

## Planificado (fuera de alcance de U1)

- **Autenticación y permisos** (Unidad 2). No hay control de acceso todavía.
- **Facturación**: nombre del módulo que administrará **cuentas de cobro**
  (no facturación electrónica, sin pretensión de cumplimiento DIAN).
  Ninguna pantalla ni lógica de este módulo existe en U1.
- Módulos Inicio, Clientes, Trabajo e Informes: sin implementar.
- Respaldo y restauración de base de datos.
- Worker de PDF y almacenamiento privado. El proxy (Caddy tras Cloudflare
  Tunnel) existe como overlay; faltan los scripts de despliegue.
- Identidad visual (logo, colores, tipografía): unidad separada, no
  integrada.

## Próximos pasos

1. Respaldo en GitHub de U1: commits y push realizados el 2026-09-27 en
   `feat/u1-infrastructure` tras escaneos con Gitleaks v8.28.0 (archivos, dos
   veces; contenido preparado por commit; historial `21e6268..HEAD` de 6
   commits), todos «no leaks found» con informes JSON vacíos. Evidencia local no
   publicada en `.verification/publish-scan/20260927T145805/`; limitación: los
   códigos de salida numéricos no se guardaron en archivo. PR #2 hacia `main`
   abierto, merge pendiente de decisión.
   GitHub respalda código y documentación, no la base de datos, `.env` ni
   otros archivos locales excluidos; su respaldo es una tarea separada.
2. Registro histórico: Unidad 2 comenzó con Better Auth 1.7.6. La aplicación
   actual usa Better Auth 1.7.29 con autenticación y permisos implementados y
   verificados; consultar la referencia técnica de `apps/web`.
3. Unidad 3: cliente → jornada → actividades persistidas.
4. Unidades posteriores: Informes, Facturación (cuentas de cobro), tablero.

## Referencias

- Arquitectura y topología: [../architecture.md](../architecture.md).
- Operación local paso a paso: [../local-operation.md](../local-operation.md).
- Referencia técnica de la aplicación (en inglés): [../../apps/web/README.md](../../apps/web/README.md).
- Decisiones de producto y continuidad: [../../RESUMEN.md](../../RESUMEN.md).
