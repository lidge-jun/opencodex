---
title: Delegación de tareas de Antigravity
description: Delegación local opcional de tareas desde Codex hacia la CLI oficial de Antigravity (`agy acp --sandbox`) mediante MCP o `ocx agy-task`.
---

OpenCodex puede delegar tareas completas de ingeniería local desde Codex hacia la Antigravity CLI oficial sin modificar (`agy acp --sandbox`). Antigravity se ejecuta como un agente independiente dentro de un espacio de trabajo o worktree autorizado usando su propio razonamiento, herramientas, inicio de sesión y motor de permisos, y devuelve un resumen estructurado junto con cambios de git observados de forma independiente para que Codex los revise.

Este flujo es **independiente del proveedor de enrutamiento de modelos `antigravity-acp`**. El proveedor tiene sus propias restricciones (`agy_acp_interactive_only` y `agy_acp_local_only`), incluido el rechazo de la compactación automática reconocida.

Codex llama explícitamente a la herramienta MCP. Esta integración no intercepta ni reemplaza la herramienta nativa de subagentes de Codex. Antigravity ejecuta la tarea dentro de su propia sesión. Los [términos de Google](https://antigravity.google/terms/) y las [preguntas frecuentes](https://antigravity.google/docs/faq/) permiten llamar al entorno de ejecución sin modificar como herramienta o subagente mediante interfaces compatibles. No se garantiza ningún resultado de aplicación de las políticas de cuenta.

## Enrutar la compactación automática por separado

Para enviar solicitudes reconocidas de compactación automática de Codex a un proveedor OpenAI configurado y autenticado por separado, usa la opción existente `compactionRouting` en el `config.json` de OpenCodex. Sustituye el modelo del ejemplo por uno que admita tu proveedor `openai`.

```json
{
  "compactionRouting": {
    "model": "openai/gpt-6.2-sol",
    "triggers": ["auto"]
  }
}
```

La opción requiere un proveedor OpenAI funcional y cuota disponible. La compactación envía contexto de la conversación al proveedor seleccionado y no cambia el enrutamiento de las tareas normales. Consulta [compaction routing](/reference/configuration/server/#compaction-routing) para conocer los límites de detección y del endpoint nativo.

## Requisitos previos y política

- **Versión de Antigravity CLI:** `agy` **1.5.3 o posterior** (se recomienda `1.5.28` o superior), con sesión iniciada localmente mediante `agy acp --login` o `agy`.
- **Términos y documentación de Google:** Consulta el resumen de política en [Antigravity CLI (ACP, local)](/es/guides/api-key-catalog/#antigravity-cli-acp-local) y la documentación oficial de [ACP](https://antigravity.google/docs/cli/acp/), [Modo headless](https://antigravity.google/docs/cli/headless/), [Sandbox de CLI](https://antigravity.google/docs/cli-sandbox/) y [Permisos del agente](https://antigravity.google/docs/agent-permissions/).
- **Opcional y controlado por la persona usuaria:** La delegación está desactivada de forma predeterminada (`config.agyDelegation.enabled` es `false`). `ocx agy-task enable`, `ocx agy-task disable` y `ocx agy-task config` rechazan ejecuciones iniciadas por agentes o CI (`agent_consent_required`) para que los agentes no puedan autorizar nuevos directorios ni cambiar rutas binarias en tu nombre.

## Habilitar y autorizar espacios de trabajo

Ejecuta `ocx agy-task enable` en tu propia terminal para activar la función y autorizar uno o más directorios de trabajo:

```bash
ocx agy-task enable --workspace /path/to/your/worktree
ocx agy-task status
```

En Windows, puedes especificar una ruta personalizada de `agy.exe` durante la configuración (o definir `OPENCODEX_AGY_BIN` con una ruta absoluta a `.exe`):

```powershell
ocx agy-task enable --workspace D:\Worktrees\my-repo --agy-bin "C:\Users\you\AppData\Local\agy\bin\agy.exe"
```

## Conectar Codex mediante MCP por stdio

Añade el servidor MCP local por stdio en tu archivo `config.toml` de Codex:

```toml
[mcp_servers.opencodex_agy_task]
command = "ocx"
args = ["agy-task", "mcp"]
```

En un chat de Codex, pide a Codex que delegue una tarea acotada:

> "Usa `delegate_antigravity_task` en `/path/to/your/worktree` para corregir el error del parser y ejecutar sus pruebas unitarias, y luego revisa los archivos cambiados y la evidencia de pruebas."

Codex invoca `delegate_antigravity_task` con `{ task, workspace, constraints?, acceptanceCriteria?, model?, reasoningEffort?, timeoutMs?, mode? }`. OpenCodex valida la solicitud, inicia `agy acp --sandbox` en ese espacio de trabajo canónico y devuelve:

- `status`: `completed`, `partial`, `failed`, `cancelled`, `timed_out`, `permission_refused`, `unavailable`, `login_required`, `quota_exhausted`, `invalid_request` o `busy`
- `changedFiles` y `observed`: cambios relativos al espacio de trabajo capturados antes y después desde `HEAD`, blobs en el índice y resúmenes SHA-256 de archivos en el árbol (`attribution: "workspace_delta_not_process_isolated"`, `verificationExecutedByOpenCodex: false`)
- `completion`: separa `protocolCompleted`, `permissionRefused`, `partialExecution`, `agentReportedOutcome` e `independentlyVerified: false`
- `agentReported`: resumen redactado, archivos reportados y afirmaciones de verificación de Antigravity
- `diagnostics`: código de estado sanitizado, mensaje, versión de la CLI, `executionMode` e indicador de truncamiento

## Límites de espacio de trabajo, permisos y cancelación

- **Selección del espacio de trabajo.** Añade el directorio del proyecto que quieras usar. Elige un directorio separado de `OPENCODEX_HOME` de modo que ninguno contenga al otro. OpenCodex ignora las entradas que se solapan en las listas existentes. Resuelve enlaces simbólicos y uniones de Windows, vuelve a comprobar el espacio antes de iniciar la tarea, rechaza las raíces del sistema de archivos y bloquea las tareas simultáneas en espacios superpuestos (`workspace_busy`).
- **Modos nativos de ejecución ACP y permisos:** OpenCodex nunca pasa `--dangerously-skip-permissions` y siempre rechaza solicitudes interactivas `session/request_permission` con `cancelled`. `executionMode` usa `"default"` de forma predeterminada. Una persona operadora puede autorizar el modo nativo `accept-edits` o `auto` de ACP (`ocx agy-task enable --workspace ... --mode auto`); los parámetros `mode` por tarea pueden reducir privilegios (por ejemplo a `plan` o `default`), pero nunca superar el límite configurado. Cualquier ejecución con rechazo de permisos devuelve `permission_refused` o `partial`, nunca `completed`.
- **Tiempo límite y cancelación:** Las tareas están limitadas por `defaultTimeoutMs` (predeterminado `300000` ms, máximo `1800000` ms) durante la ejecución ACP (el inicio comprueba el plazo entre operaciones, por lo que pasos previos al lanzamiento como la validación del binario o la captura de Git pueden excederlo) y por `maxConcurrentTasks` (predeterminado `2`, máximo `4`). La captura previa de Git, la captura/comparación posterior de Git y la limpieza obligatoria pueden extender la duración total más allá de `defaultTimeoutMs`. Las cancelaciones o expiraciones intentan enviar `session/cancel` cuando hay un prompt activo (las cancelaciones previas terminan sin enviar `session/cancel`) e intentan limpiar el árbol de procesos hijo, pero un resultado `cancelled` o `timed_out` no garantiza que todos los procesos descendientes se hayan detenido. Si la limpieza no se confirma (`cleanupUnconfirmed: true`, incluido en Windows cuando el proceso principal `agy` finaliza antes de confirmar la terminación del árbol de procesos), el espacio de trabajo permanece bloqueado hasta que una persona compruebe que no quedan procesos activos y ejecute `ocx agy-task enable` (o `ocx agy-task disable` seguido de `ocx agy-task enable` si se mantiene habilitada la delegación). Estos comandos limpian todos los bloqueos `unconfirmed_cleanup` registrados y los bloqueos `child_launched` de procesos propietarios ya finalizados, conservando las tareas activas en ejecución (pausa el lanzamiento de nuevas tareas y espera a que finalicen todas las tareas activas antes de verificar los espacios de trabajo afectados y restablecer los bloqueos). Si un host MCP no pudo persistir una limpieza no confirmada, reintentar a través de ese host mientras el almacenamiento de bloqueos sigue sin estar disponible devuelve `delegation_lock_unavailable`, y reintentar una vez recuperado publica el bloqueo de forma duradera y devuelve `workspace_busy`: restaura el almacenamiento de bloqueos, verifica el espacio de trabajo, ejecuta `ocx agy-task enable` (o `ocx agy-task disable` seguido de `ocx agy-task enable`) para restablecer los bloqueos y vuelve a intentarlo (o detén ese proceso MCP y restablece). Por separado, si la limpieza se confirmó pero falló la liberación del bloqueo compartido (`lockReleaseFailed: true`), la entrada compartida puede permanecer como `child_launched`: en un host MCP, otra operación en ese mismo proceso propietario reconcilia y limpia la liberación pendiente cuando el almacenamiento se recupere; para ejecuciones puntuales por CLI `ocx agy-task run` (o tras detener el proceso MCP), verifica el espacio de trabajo y ejecuta `ocx agy-task enable` (o `ocx agy-task disable`).
- **Invocación directa por CLI:** También puedes ejecutar una tarea directamente desde una terminal:

```bash
ocx agy-task run --workspace /path/to/your/worktree --task "Fix the parser bug and run bun test" --json
```
