---
title: Delegación de tareas de Antigravity
description: Delegación local opcional de tareas desde Codex hacia la CLI oficial de Antigravity (`agy acp --sandbox`) mediante MCP o `ocx agy-task`.
---

OpenCodex puede delegar tareas completas de ingeniería local desde Codex hacia la Antigravity CLI oficial sin modificar (`agy acp --sandbox`). Antigravity se ejecuta como un agente independiente dentro de un espacio de trabajo o worktree autorizado usando su propio razonamiento, herramientas, inicio de sesión y motor de permisos, y devuelve un resumen estructurado junto con cambios de git observados de forma independiente para que Codex los revise.

Este flujo es **independiente del proveedor de enrutamiento de modelos `antigravity-acp`**. El ajuste `restrictToLocalInteractive` de `antigravity-acp` no lo afecta.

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

Codex invoca `delegate_antigravity_task` con `{ task, workspace, sessionId?, closeSession?, constraints?, acceptanceCriteria?, model?, reasoningEffort?, timeoutMs?, mode? }`. Si se conserva la sesión, pasa el `sessionId` devuelto a `delegate_antigravity_task` para continuar. Usa `closeSession: true` para solicitar el cierre al terminar, salvo si hay otro turno activo. OpenCodex valida la solicitud, inicia `agy acp --sandbox` en ese espacio de trabajo canónico y devuelve:

- `status`: `completed`, `partial`, `failed`, `cancelled`, `timed_out`, `permission_refused`, `unavailable`, `login_required`, `quota_exhausted`, `invalid_request` o `busy`
- `changedFiles` y `observed`: cambios relativos al espacio de trabajo capturados antes y después desde `HEAD`, blobs en el índice y resúmenes SHA-256 de archivos en el árbol (`attribution: "workspace_delta_not_process_isolated"`, `verificationExecutedByOpenCodex: false`)
- `completion`: separa `protocolCompleted`, `permissionRefused`, `partialExecution`, `agentReportedOutcome` e `independentlyVerified: false`
- `agentReported`: resumen redactado, archivos reportados y afirmaciones de verificación de Antigravity
- `diagnostics`: código de estado sanitizado, mensaje, versión de la CLI, `executionMode` e indicador de truncamiento

## Límites de espacio de trabajo, permisos y cancelación

- **Selección del espacio de trabajo.** Añade el directorio del proyecto que quieras usar. Elige un directorio separado de `OPENCODEX_HOME` de modo que ninguno contenga al otro. OpenCodex ignora las entradas que se solapan en las listas existentes. Resuelve enlaces simbólicos y uniones de Windows, vuelve a comprobar el espacio antes de iniciar la tarea y rechaza las raíces del sistema de archivos. El bloqueo compartido abarca tareas simultáneas en espacios superpuestos (`workspace_busy`), incluso entre procesos que comparten la configuración. Una sesión ACP conservada mantiene bloqueado su espacio de trabajo mientras el proceso hijo está inactivo, aunque no cuenta para el límite de concurrencia.
- **Modos nativos de ejecución ACP y permisos:** OpenCodex nunca pasa `--dangerously-skip-permissions` y siempre rechaza solicitudes interactivas `session/request_permission` con `cancelled`. `executionMode` usa `"default"` de forma predeterminada. Una persona operadora puede autorizar el modo nativo `accept-edits` o `auto` de ACP (`ocx agy-task enable --workspace ... --mode auto`); los parámetros `mode` por tarea pueden reducir privilegios (por ejemplo a `plan` o `default`), pero nunca superar el límite configurado. Cualquier ejecución con rechazo de permisos devuelve `permission_refused` o `partial`, nunca `completed`.
- **Tiempo límite y cancelación:** Las tareas están limitadas por `defaultTimeoutMs` (predeterminado `300000` ms, máximo `1800000` ms) durante la ejecución ACP (el inicio comprueba el plazo entre operaciones, por lo que pasos previos al lanzamiento como la validación del binario o la captura de Git pueden excederlo) y por `maxConcurrentTasks` (predeterminado `2`, máximo `4`). La captura previa de Git, la captura/comparación posterior de Git y la limpieza obligatoria pueden extender la duración total más allá de `defaultTimeoutMs`. Las cancelaciones o expiraciones intentan enviar `session/cancel` cuando hay un prompt activo (las cancelaciones previas terminan sin enviar `session/cancel`) e intentan limpiar el árbol de procesos hijo, pero un resultado `cancelled` o `timed_out` no garantiza que todos los procesos descendientes se hayan detenido. Si la limpieza no se confirma (`cleanupUnconfirmed: true`, incluido en Windows cuando el proceso principal `agy` finaliza antes de confirmar la terminación del árbol de procesos), el espacio de trabajo permanece bloqueado hasta que una persona compruebe que no quedan procesos activos y ejecute `ocx agy-task enable` (o `ocx agy-task disable` seguido de `ocx agy-task enable` si se mantiene habilitada la delegación). Estos comandos limpian todos los bloqueos `unconfirmed_cleanup` registrados y los bloqueos `child_launched` de procesos propietarios ya finalizados, conservando las tareas activas en ejecución (pausa el lanzamiento de nuevas tareas y espera a que finalicen todas las tareas activas antes de verificar los espacios de trabajo afectados y restablecer los bloqueos). Si un host MCP no pudo persistir una limpieza no confirmada, reintentar a través de ese host mientras el almacenamiento de bloqueos sigue sin estar disponible devuelve `delegation_lock_unavailable`, y reintentar una vez recuperado publica el bloqueo de forma duradera y devuelve `workspace_busy`: restaura el almacenamiento de bloqueos, verifica el espacio de trabajo, ejecuta `ocx agy-task enable` (o `ocx agy-task disable` seguido de `ocx agy-task enable`) para restablecer los bloqueos y vuelve a intentarlo (o detén ese proceso MCP y restablece). Por separado, si la limpieza se confirmó pero falló la liberación del bloqueo compartido (`lockReleaseFailed: true`), la entrada compartida puede permanecer como `child_launched`: en un host MCP, otra operación en ese mismo proceso propietario reconcilia y limpia la liberación pendiente cuando el almacenamiento se recupere; para ejecuciones puntuales por CLI `ocx agy-task run` (o tras detener el proceso MCP), verifica el espacio de trabajo y ejecuta `ocx agy-task enable` (o `ocx agy-task disable`).
- **Invocación directa por CLI:** También puedes ejecutar una tarea directamente desde una terminal:

```bash
ocx agy-task run --workspace /path/to/your/worktree --task "Fix the parser bug and run bun test" --json
```

Para usar un combo de delegación guardado, añade `--combo <id>`. El combo selecciona su propio modelo y nivel de esfuerzo, así que no combines `--combo` con `--model` ni con `--effort`.

## Uso de Antigravity con Codex y los Combos

La sección 6(b) de los términos de servicio de Antigravity permite usar su entorno de ejecución sin modificar como herramienta o subagente. Prohíbe reutilizarlo como proxy de modelos para el bucle de un agente externo o como servicio de inferencia.

- **Destinos de `config.combos`**. Puedes añadir modelos `antigravity-acp` a un Combo con cualquiera de las estrategias `failover`, `round-robin`, `random`, `least-used`, `reset-window` o `jev`. No es necesario dar prioridad a GPT. Cuando la estrategia elige Antigravity, OpenCodex delega la tarea mediante `agy acp --sandbox` y `AgyDelegationSessionPool`. Esta ruta nunca usa el proxy de modelos por turno de `src/adapters/agy-acp/adapter.ts`. No puedes usar `antigravity-acp` como `decisionModel`, como destino de un Combo de Mistral Vibe, con los selectores desatendidos `memoryModels` y `shadowCallIntercept` ni para ejecutar la compactación automática.
- **Subagentes de Codex**. Puedes elegir `antigravity-acp/<model>` o un `combo/<id>` que incluya AGY. Tanto la selección directa como la de respaldo usan `agy acp --sandbox` y las mismas comprobaciones de sesión y espacio de trabajo. Si `agyDelegation.enabled` vale `false`, las solicitudes directas devuelven `403 agy_acp_interactive_only` incluso con la opción antigua `OCX_AGY_ACP_DELEGATION=1`. Las tareas cifradas sin instrucciones legibles devuelven `400 agy_encrypted_task_unreadable`.
- **Cambio por agotamiento de cuota**. El cambio puede producirse antes de emitir una respuesta, tras confirmar un lote de herramientas de Responses o al continuar una sesión de AGY existente. Cada llamada debe tener un único resultado satisfactorio que le corresponda. Si falta un resultado, está duplicado, sigue en curso o indica un fallo, el cambio se detiene para evitar repetir el trabajo. Las continuaciones de herramientas de Chat no permiten confirmar este punto. Tras usar herramientas, Antigravity recibe un resumen del trabajo terminado, los resultados confirmados y el objetivo pendiente. Sigue necesitando autorización para el espacio de trabajo.
- **Compactación automática**. Con `triggers: ["auto"]`, Antigravity queda excluido incluso con `OCX_AGY_ACP_DELEGATION=1`, también como opción de recuperación de un Combo. Si la solicitud corresponde a `agy-acp`, a un Combo que incluye AGY o a una ruta que ha pasado a AGY, solo se permite `openai/gpt-6-luna`. Si `openai/gpt-6-luna` no está configurado, está deshabilitado, ha agotado su cuota o devuelve un error, la compactación se detiene con `auto_compaction_manual_required`. Ejecuta `/compact` manualmente. La opción `compactionRouting` para rutas sin AGY conserva el comportamiento de los modelos GPT, `combo/<id>`, los alias y los identificadores sin prefijo de Combos compuestos solo por GPT. La orden manual `/compact` sigue disponible.
- **Combos de tareas independientes**. En `config.taskDelegationCombos` se prueban por orden los destinos GPT disponibles. El servidor MCP consulta `/api/quota-pool` en el proxy local y los datos de cuota en caché, y respeta las cuentas fijadas. Si se confirma que el trabajo no ha comenzado, un error del proveedor o el agotamiento de la cuota permiten probar el siguiente destino GPT. Con `fallbackOnGptError: false`, si hubo un error del proveedor y ningún GPT tuvo éxito, no se recurre a JEV ni a AGY. Los errores locales, las cancelaciones y los tiempos de espera agotados siempre detienen la tarea.
- **Permisos de GPT**. En los modos `plan` y `default`, o si omites el modo, `codex exec` usa un entorno de solo lectura. Esto restringe las escrituras, pero no garantiza que la respuesta se limite a un plan. Las solicitudes autorizadas con `accept-edits` o `auto` usan `workspace-write`.
- **Delegación a AGY**. Cuando se agotan los destinos GPT disponibles o los fallos permitidos descartan el último destino, JEV toma una sola decisión. Los modelos Orchestrator no ofrecen un selector de esfuerzo. GPT, JEV y AGY comparten el plazo de `timeoutMs`, de 5000 a 1 800 000 milisegundos. Para continuar, usa el servidor MCP persistente: ejecuta `delegate_task_combo` y pasa el `sessionId` devuelto en la siguiente llamada a esa misma herramienta. Un identificador desconocido devuelve `session_not_found`. La CLI de ejecución única rechaza `--session` con el código de salida 64.
- **Restauración de la configuración de Codex**. OpenCodex elimina la definición del servidor MCP que añadió si sigue intacta. Si cambiaste el comando, los argumentos o los ajustes, la definición se conserva.
- **Retención y cierre de sesiones**. Cada entrada de `config.taskDelegationCombos` permite ajustar `sessionIdleTtlMs` entre 10 segundos y una hora (15 minutos por defecto). Este ajuste no se aplica a `config.combos`. El proceso hijo inactivo mantiene el bloqueo del espacio de trabajo. Otra tarea del mismo grupo que use un espacio solapado puede provocar el cierre del proceso antes de que venza el plazo. Al vencer el plazo, OpenCodex termina el proceso hijo y conserva el registro de la sesión para poder reanudarla en una solicitud posterior. Por defecto, el grupo conserva hasta cuatro sesiones. Si necesita espacio, puede eliminar una sesión inactiva y su registro. En ese caso, intentar reanudarla devuelve `session_not_found`. Al reemplazar o cerrar explícitamente la sesión, elimina el registro. Mientras termina el proceso hijo, los espacios de trabajo que se solapan siguen bloqueados. Si OpenCodex no puede confirmar el cierre del árbol de procesos, el bloqueo se mantiene hasta que un operador lo verifique. Los rechazos de autenticación o permisos detienen los reintentos. Los límites de frecuencia y los fallos repetidos activan un periodo de espera.
