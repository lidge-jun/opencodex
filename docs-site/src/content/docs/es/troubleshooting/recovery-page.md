---
title: Página de recuperación independiente (/recovery)
description: Cómo usar la página autónoma /recovery cuando falta el paquete del panel, config.json está dañado u OpenCodex se ejecuta en modo seguro.
---

OpenCodex ofrece una página de recuperación autónoma en `/recovery` en el oyente HTTP local del proxy (por defecto `http://127.0.0.1:10100/recovery`).

La página usa CSS en línea y JavaScript mínimo en línea, no realiza solicitudes externas y no depende de `gui/dist`, React, `config.json` ni `ocx.db`. Sigue disponible cuando se elimina la compilación del panel, cuando `config.json` está truncado o dañado, o cuando el proxy se ejecuta en modo seguro (`OCX_SAFE_MODE=1`).

## Idioma y comportamiento sin JavaScript

- La página selecciona su idioma directamente a partir de la cabecera `Accept-Language` del navegador entre los 12 idiomas compatibles (`en`, `de`, `fr`, `ko`, `zh`, `zh-TW`, `ru`, `ja`, `tr`, `vi`, `pt`, `es`), con inglés como respaldo y sin leer `config.json`.
- Cada respuesta establece un `nonce` criptográfico único por solicitud en `Content-Security-Policy` (`default-src 'none'`, `script-src 'nonce-...'`, `style-src 'nonce-...'`, `frame-ancestors 'none'`), junto con `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff` y `Cache-Control: no-store`.
- Si JavaScript está desactivado, la versión, el indicador de modo seguro y los comandos CLI de recuperación siguen visibles en HTML estático.

## Seguridad y flujo de autenticación en loopback

La superficie `/recovery` aplica una separación estricta entre el diagnóstico de solo lectura y las acciones interactivas de recuperación:

- **Acceso no autenticado o remoto/reenviado:** Muestra únicamente la versión de OpenCodex, el estado del modo seguro y los comandos CLI de recuperación (`ocx status`, `ocx doctor`, `ocx service repair`, `ocx restart`, `ocx integration client history`, `ocx integration client restore --op <op-id>`). No expone secretos, rutas del sistema de archivos ni controles de modificación.
- **Requisito de loopback en la misma máquina:** El desbloqueo, la vista previa y las acciones de recuperación exigen una conexión directa por loopback (`127.0.0.1` o `::1`), ausencia de cabeceras de proxy inverso (`X-Forwarded-*`, `Forwarded`, `Tailscale-User-Login`, etc.), coincidencia exacta de `Host`, `Origin` y `X-OpenCodex-GUI-Origin` en loopback y un token CSRF de sesión válido. Las comprobaciones previas de origen cruzado (`OPTIONS /recovery*`) y las sesiones `remembered-admin` se rechazan.

Al abrir `http://127.0.0.1:<port>/recovery` en un navegador local, dispone de dos vías de desbloqueo en la misma máquina:

1. **Desbloquear sesión local (enlace loopback independiente):** En una configuración loopback predeterminada (`hostname: "127.0.0.1"` en modo `standalone`), **Desbloquear sesión local** solicita una sesión GUI de corta duración en `GET /opencodex-session`, la valida con CSRF frente a `POST /recovery/preview` y habilita todos los controles interactivos (vista previa de reversión, restauración de integraciones de clientes y reinicio en modo normal).
2. **Desbloquear con token de administración (`POST /recovery/unlock`):** En cualquier conexión loopback de la misma máquina —incluidos enlaces comodín (`0.0.0.0`) o `hub`—, introducir el token de administración local lo intercambia en `POST /recovery/unlock` por una sesión aislada `ocx_recovery_*` de 5 minutos limitada estrictamente a `/recovery/preview` y `/recovery/action`. Este token de solo recuperación nunca entra en la tabla de sesiones general de `/api/*` ni concede acceso a rutas de consentimiento de `/api/*`.

## Acciones de recuperación disponibles

Tras desbloquear en loopback, las acciones interactivas requieren marcar la casilla de confirmación explícita:

- **Vista previa del alcance de reversión (`POST /recovery/preview`):** Muestra los almacenes de estado elegibles para reversión y los almacenes de credenciales excluidos.
- **Restauración de integraciones de clientes (solo con sesión GUI local en loopback):** Carga instantáneas revertibles desde `GET /api/client-integrations/journal`, previsualiza la restauración con `POST /api/client-integrations/restore/preview` y la aplica mediante `POST /api/client-integrations/restore`. Cuando se desbloquea con el token de administración (ámbito `recovery-only`), los controles de restauración de integraciones se omiten; utilice una sesión local de navegador en loopback o ejecute `ocx integration client history` y `ocx integration client restore --op <op-id>` en una terminal.
- **Reinicio en modo normal (`POST /recovery/action`):** Limpia `OCX_SAFE_MODE` y drena las solicitudes activas antes de reiniciar el proxy en modo normal mediante el mismo punto de reinicio usado por `POST /api/system/restart`.

## Exclusiones de credenciales

La reversión **nunca** revierte credenciales ni archivos de inicio de sesión. Los siguientes archivos quedan explícitamente excluidos y se gestionan por separado:

- `auth.json`
- `codex-accounts.json`
- `admin-api-token`
- `service-api-token`
- `dashboard-sessions.json`
- `child/link-key`

Las acciones interactivas de restauración y reinicio en `/recovery` exigen la confirmación explícita de que las credenciales y los archivos de inicio de sesión no se revierten.
