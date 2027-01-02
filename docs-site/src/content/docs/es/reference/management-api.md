---
title: "API de administración"
description: "Autenticación, errores y endpoints del plano de administración de opencodex."
---

El Management API es el plano de control de opencodex. El panel de control en `http://localhost:10100` es un cliente de él; los proveedores, modelos, combos, cuentas, configuraciones, diagnósticos y comandos del ciclo de vida de `ocx` sin cabeza también son clientes. El API solo está disponible mientras el proxy se está ejecutando.

Utilice el [Panel de control web](/es/guides/web-dashboard/) para un cliente interactivo, o esta referencia al construir la automatización. Los valores persistentes siguen en última instancia [Configuración](/es/reference/configuration/).

<a id="authentication-model"></a>

## Modelo de autenticación

El Management API tiene su propia credencial de administración, independientemente de las claves del plano de datos API. En el inicio, opencodex lo resuelve en este orden:

1. `OPENCODEX_ADMIN_AUTH_TOKEN`, cuando se establece.
2. Un token `ocx_admin_*` generado en un archivo secreto endurecido.

El token respaldado por archivos se acepta solo después de que se hayan endurecido sus permisos de directorio y archivo o ACL. Si eso no se puede garantizar, la autenticación de administración falla y el API devuelve 503 hasta que se suministra un token de entorno o se repara el estado del archivo.

Envíe el token de administración en cualquier forma:

```http
X-OpenCodex-API-Key: <admin-token>
```

```http
Authorization: Bearer <admin-token>
```

:::caution
El administrador token debe diferir de cada credencial del plano de datos. Startup rechaza una gestión Credencial que entra en conflicto con una clave de admisión proxy. No ponga el administrador token en Codex, Claude Code, u otro cliente modelo; autoriza mutaciones en el plano de control.
:::

<a id="loopback-dashboard-sessions"></a>

### Sesiones de panel de Loopback

En un enlace de loopback, el cuadro de mandos puede recibir una credencial `ocx_session_*` de corta duración. Cada sesión dura cinco minutos y está vinculada al origen exacto del panel de control. Las solicitudes seguras deben coincidir con ese origen. Los métodos inseguros también requieren el navegador `Origin` y el token CSRF de la sesión.

Cuando se requiere autenticación de plano de datos, que incluye enlaces remotos, la secuencia de arranque de bucle de retorno no acuña una sesión. Un panel de control remoto obtiene una sesión de 12 horas solo a través de una identidad Tailscale de confianza (`remoteGui.allowedTailscaleUsers` en la entrada de administración Tailscale) o una concesión de emparejamiento de un solo uso; cada solicitud autorizada la extiende. De lo contrario, un operador remoto se autentica con el token de administración sin procesar y el panel de control lo solicita nuevamente después de una recarga porque la sesión solo vive en la memoria de la página. Véase [Hub remoto](/es/guides/remote-hub/).

<a id="common-errors"></a>

## Errores comunes

Todas las filas de punto final por debajo heredan estos errores de límite. La columna "Errores notables" muestra resultados adicionales específicos de la ruta en lugar de repetir esta tabla.

| Situación | Tipo o código | Descripción |
| --- | --- | --- |
| 401 | `opencodex admin token required` | La sesión de token de administrador o GUI no se encuentra, no es válida, ha caducado, no coincide con el origen o falta evidencia de CSRF |
| 403 | `cross-origin request blocked` | El origen de la solicitud está fuera de la lista de permisos de administración |
| 403 | `code: "remember_requires_direct_origin"` | Solo `POST /api/session/remember`: esta dirección no puede guardar un dispositivo recordado. Un proxy TLS independiente necesita `dashboardTrustedProxy`; la solicitud debe proceder de sus `proxyAddresses` y coincidir con el host, esquema y `Origin` de su `origin`. Inicia sesión sin Recordar. Si falla la comprobación de origen, `error` es `cross-origin request blocked`; si pasa esa comprobación pero la ruta rechaza la dirección o falta Origin coincidente, es `Remember requires a direct HTTPS dashboard (or loopback) and matching Origin`. Identifica el caso por `code`. |
| 404 | `not_found` | Ninguna ruta de administración coincide con el método y la ruta |
| 413 | `request body too large` | Un cuerpo POST, PUT o PATCH excede el límite de administración de 2 MiB |
| 503 | `management API unavailable` | La inicialización o endurecimiento de credenciales de administrador no está disponible |
| 503 | `oauth_mutation_busy` | Otra mutación de la credencial OAuth sostiene al escritor; la respuesta incluye `Retry-After: 1` |
| 503 | `catalog_busy` | La recolección de catálogos ya está a su capacidad; la respuesta incluye `Retry-After: 1` |

<a id="health-during-local-credential-updates"></a>

### Salud durante una actualización local de credenciales

Si una actualización asíncrona de perfil nativo espera que otro proceso libere el bloqueo de publicación de credenciales, `/healthz` puede seguir respondiendo. Se mantiene el plazo de diez segundos para adquirir el bloqueo y no se escribe hasta obtenerlo.

### Uso por aplicación, dispositivo y cuenta

Los intentos y filas del pool Anthropic OAuth incluyen `accountTag`: `p` seguido de seis dígitos hexadecimales minúsculos. `anthropic-p2e22d0` lleva `p2e22d0`. Identifica la cuenta que sirvió cada intento, incluida una sustitución por failover, sin correo, ID de cuenta ni credenciales, y sin cambiar `accountLogLabel` ni los resúmenes por cuenta. Filas antiguas, valores inválidos o proveedores sin sufijo omiten el campo.

`GET /api/usage` permite combinar `client` y `device`. Los clientes son `all`, `codex`, `claude_code`, `claude_desktop`, `grok`, `opencode`, `aside`, `hermes`, `antigravity`, `agy`, `t3code`, `goat`, `openviking-vlm`, `openviking-planner`, `vikingbot`, `other` y `unknown`; los dispositivos son `all`, `no-key`, `key` y `unconfigured`. `key` exige exactamente un `apiKeyId` sensible a mayúsculas. Requieren `surface=all` u omitir surface y no se combinan con proyecciones JEV o de fallos. Opciones repetidas o inválidas devuelven 400. La respuesta confirma `sourceFilter` y `legacyUnclassifiedRequests`. Registros sin app permanecen sin clasificar: la opción Codex incluye los antiguos de su superficie sin inventarles una aplicación. `no-key` incluye registros antiguos y admitidos por entorno; no prueba un dispositivo físico.

`unconfigured` requiere sesión de dashboard y selecciona filas de admisión configurada cuyo ID ya no está en la lista actual, sin probar eliminación ni dispositivo y sin incluir filas sin metadatos de admisión. `/api/usage/source-facets` requiere esa sesión y devuelve conteos para una ventana capturada de 30 días, confirmación de filtros y estado de lectura incompleta. El conteo de apps respeta el dispositivo elegido y viceversa; las claves individuales se limitan a las configuradas. Su `legacyUnclassifiedRequests` siempre es el subconjunto Codex del dispositivo elegido. Este endpoint y los informes de uso usan `no-store`.

IDs no seleccionables exactamente, incluidos los rodeados por espacios, permanecen en la instantánea configurada y cuentan en `unavailableConfiguredKeys`, sin recortarse ni clasificarse como no configurados. Una sesión que caduca durante un escaneo autorizado produce 401; una credencial sin alcance dashboard produce 403. Se rechazan instantáneas con más de 1.024 claves, IDs de más de 256 caracteres o más de 65.536 caracteres de IDs en total, sin truncar.

Para indicar que el lector admite Hermes Agent y OpenViking en el desglose por aplicación, usa
`Accept: application/json; ocx-apps=hermes|openviking-vlm|openviking-planner|vikingbot`. El informe omite el campo opcional `apps`
si incluye alguna aplicación que no figura en la lista anunciada por el lector ni en la lista original.

Las etiquetas son clasificaciones aproximadas de encabezados, no autenticación; no se guardan encabezados crudos para esta atribución. Se reconocen firmas documentadas de Codex, Claude, OpenCode, Hermes Agent y los originadores OpenViking, pero Grok, Aside y otras apps Chat no identificadas siguen como unknown. `/v1/usage` acepta client y confirma el alcance de su clave sin exponer el ID. El relay Remote Link solo admite los nuevos filtros para su propia clave autenticada. Los límites de instantáneas filtradas describen filas coincidentes. El Child exige que Home confirme el alcance y rechaza una respuesta sin confirmar; HEAD filtrado por Child devuelve 405 porque carece del cuerpo necesario. Las consultas sin las nuevas dimensiones conservan su comportamiento.

Los escaneos fríos ceden entre registros para que continúen las comprobaciones de salud; cada registro se procesa atómicamente. Los filtros por proveedor, modelo, apiKeyId, origen y ventana personalizada usan el índice derivado `~/.opencodex/usage-filter-index.sqlite`: guarda offsets de filas completas y sus campos. La primera consulta con índice ausente o inválido ingiere el ledger completo; después solo los bytes nuevos. Los totales son los mismos que leyendo `usage.jsonl`, que sigue siendo la única autoridad y nunca se trunca ni reescribe. Un ledger reemplazado, truncado o reescrito reconstruye el índice. El proxy en ejecución también mantiene el índice al día por sí mismo, poco después de arrancar y cada cinco minutos. Reconstruye un índice que una actualización dejó con un formato anterior, pone al día un índice con más de 16 MiB de retraso respecto al ledger y crea un índice ausente en un hub o en un Home con Remote Links cuando el ledger supera 16 MiB. Las lecturas de uso que se retransmiten para un Child de Remote Link esperan ese trabajo en lugar de recorrer el ledger completo una vez por cada Child.

El índice es privado y reconstruible. No se sobrescribe un archivo ajeno que ocupe su ruta. Sin permisos, espacio o acceso al índice, o si está dañado, se vuelve a leer el ledger directamente con iguales totales. Un Child pasivo solo usa un índice ya actualizado, sin crearlo ni modificarlo. `client=all&device=all` sin otro filtro todavía debe leer todas las filas de la ventana: el índice reduce trabajo repetido para filtros selectivos, no el costo de un informe completo.

<a id="endpoint-matrix"></a>

## Matriz de punto final

<a id="agent-and-client-settings"></a>

### Configuración de agente y cliente

| Método y ruta | Finalidad | Errores notables |
| --- | --- | --- |
| `GET, PUT /api/v2` | Leer o cambiar la configuración nativa del modo v2 y el subproceso de múltiples agentes | 400 ajustes no válidos; 502 Fallo de transición o persistencia |
| `GET, PUT /api/injection-model` | Leer o configurar el modelo de subagente inyectado, los ajustes de esfuerzo, prompt y orientación | 400 modelo, esfuerzo o cuerpo no válidos |
| `POST /api/injection-model/suggest` | Dimensionar una carga de trabajo delegada descrita y proponer un modelo de delegación y esfuerzo sin escribir | 400 trabajos o modelos no válidos; 409 sin modelo de tamaño |
| `GET, PUT /api/effort-caps` | Leer o establecer límites globales y de esfuerzo de razonamiento de subagentes | 400 valor de escalera no válido |
| `GET, PUT /api/subagent-models` | Leer u ordenar los modelos anunciados a los sub-agentes | 400 lista inválida |
| `GET, PUT /api/subagent-model-fallback` | Leer o establecer la cadena de reserva ordenada y el intervalo de sondeo | 400 lista inválida o intervalo de sondeo |
| `GET /api/grok` | Leer el estado de configuración administrada Grok y los modelos candidatos | Error de lectura de 400 estados |
| `PUT /api/grok/selection` | Persisten los modelos Grok excluidos | 400 selección no válida o sobredimensionada |
| `POST /api/grok/apply` | Aplicar configuración persistente Grok a través de la sincronización administrada | 409 `grok_apply_busy`; 400/500 aplican fracaso |
| `GET /api/grok/reset-coupons?accountId=...` | Leer los tokens de restablecimiento de facturación Grok restantes y las ventanas de validez para la cuenta xAI activa o especificada. `sessionCanSpend` indica si la sesión que hizo esta lectura también puede canjear | 400 falta la cuenta; 401 no autenticado; 502 error de gRPC-Web en el servidor ascendente |
| `POST /api/grok/reset-coupons/consume` | Canjee un cupón de reinicio elegible. Cuerpo `{ accountId?, tokenId?, operationId? }`. Opcional `operationId` (UUIDv4) hace que la redención sea idempotente: repetir el mismo ID reproduce el resultado duradero sin doble redención. Requiere una sesión activa del panel. | 403 `session_required`; 400 inválido JSON /UUID; 401 no autenticado; 409 `operation_id_owned_by_another_account` / `coupon_unavailable` / `operation_token_mismatch` / `operation_state_changed` / `attempt_in_progress` / `attempt_unresolved`; 502 error ascendente; 503 capacidad del libro mayor / `ledger_unavailable`; 500 `attempt_mark_failed` |
| `GET /api/anthropic/reset-grants?accountId=...` | Lea las concesiones de restablecimiento de límite de uso Claude de una cuenta Anthropic OAuth: elegibilidad, restablece izquierda de cada concesión, ventana de validez y las ventanas que se borra, además de cualquier intento no confirmado todavía reintentable. `sessionCanSpend` indica si la sesión que hizo esta lectura también puede usar uno | 400 sin cuenta de juego; 401 Re-autenticación necesaria; 502 aguas arriba no disponible |
| `POST /api/anthropic/reset-grants/consume` | Gasta una subvención de reinicio. Cuerpo `{ accountId, grantId, operationId }`; `operationId` es un UUIDv4 enviado aguas arriba como el ID de solicitud, por lo que repetirlo vuelve a intentar la misma reivindicación. Requiere una sesión de panel. Un `reset` establecido levanta el tiempo de reutilización local de la cuenta solo cuando es un rechazo de cuota registrado antes de que la reclamación se publicara por primera vez y las ventanas que la subvención informó cubren cada ventana que la negativa nombró (ambas ventanas cuando no nombró ninguna). Una denegación registrada mientras la reclamación estaba en vuelo, una denegación de derecho o una ventana descubierta permanece, incluso en una repetición del mismo ID. La cuota en caché se elimina y el uso se vuelve a leer con una nueva solicitud, por lo que el grupo puede seleccionar la cuenta antes de la fecha límite anterior. Las exclusiones de familias modelo permanecen hasta que esa relectura prueba que una familia ya no es rechazada. | 400 cuerpos inválidos; 401 Re-autenticación necesaria; 403 `session_required`; 409 `grant_not_usable`, `in_flight`, `unresolved_prior_operation`, `unknown_outcome_expired`, `operation_identity_mismatch`; 500 `journal_write_failed`; 502 `unknown_outcome`; 503 diario ocupado, no disponible, o lleno |
| `GET, PUT /api/claude-desktop` | Lee o guarda el perfil enrutado/nativo y la visibilidad de modelos de Claude Desktop. PUT requiere un `profile` válido, incluso al configurar o borrar `visibility` (omitirlo conserva el valor; `null` lo borra). Un cuerpo que solo incluya visibilidad devuelve 400. | 400 perfil ausente o no válido, asignación no válida o no disponible, visibilidad no válida o que oculte todos los modelos disponibles; 409 cambio del perfil o de la visibilidad enviada durante el descubrimiento/guardado |
| `POST /api/claude-desktop/apply` | Escribe el perfil guardado en la configuración administrada de Claude Desktop | 400/500 fracaso de escritura |
| `GET /api/codex/desktop-compatibility/authorization` | Devuelve HTTP 200 con `{ ok: true, supported, authorized, rememberedSession }`; la ausencia de alcance Desktop se informa como `authorized: false` | Solo errores comunes del límite de administración; la falta de alcance Desktop no es un 403 específico de la ruta |
| `POST /api/codex/desktop-compatibility/authorization` | Consume `{ grant }` de `ocx gui pair --desktop` para la sesión local independiente existente durante un máximo de cinco minutos; devuelve HTTP 200 con `{ ok: true, authorized: true }` | 400 `invalid_json` o `invalid_request`; 403 `desktop_authorization_required` si se rechaza el intercambio, incluidos códigos de emparejamiento ordinarios o remotos y sesiones recordadas del panel |
| `GET, POST /api/codex/desktop-compatibility/certificate` | Inspeccione o prepare explícitamente el certificado de compatibilidad Windows | 403 `desktop_authorization_required` para POST; 409 estado rancio, ocupado o incompleto |
| `GET, POST /api/codex/desktop-compatibility/runtime` | Inspeccionar o iniciar, detener, iniciar o ejecutar una prueba de compatibilidad nativa limitada | 403 `desktop_authorization_required` para POST; 409 compilación sin soporte, certificado no confiable o estado incompleto |
| `GET, POST /api/codex/desktop-compatibility/settings` | Leer o guardar la preferencia de observación del siguiente inicio con su revisión actual | 403 `desktop_authorization_required` para POST; 409 Configuración obsoleta, inválida o no confirmada |
| `GET /api/claude-desktop/status` | Compara el perfil guardado con el aplicado, consulta el estado de Desktop y devuelve `appliedModels: { name: string; label: string }[] \| null`. Es la lista estática del perfil seleccionado en disco; no verifica el proceso de Desktop. `null` indica que no hay un perfil de pasarela aplicado o una lista estática legible, incluido el modo de solo descubrimiento; no significa que la lista esté vacía. | 400 fallo al leer el estado |
| `GET, PUT /api/claude-code` | Leer o actualizar la configuración de la puerta de enlace Claude Code, el modo de autenticación, el mapa de modelos, el contexto, el agente y el sidecar | 400 campo o forma no válidos |

`tokenId`, cuando se suministra, debe ser una cadena no vacía; los valores no válidos devuelven `400 invalid_token_id` antes de que se lean las credenciales o se abra el libro mayor. Dentro de la ventana de retención de 30 días, un reintento con el mismo `operationId` que omite `accountId` usa la cuenta registrada, incluso si la cuenta activa cambió. Un reintento ejecutable de `open` que omite `tokenId` usa su token registrado. Una cuenta o un token distintos y explícitos se siguen rechazando. Un fallo definitivo despeja en el panel una retención pendiente especulativa que coincida, lo que permite un nuevo intento confirmado explícitamente; los resultados realmente desconocidos siguen retenidos.

Un intento es reclamado de manera duradera antes de la redención. Solo una respuesta de canje confirmada puede registrar `redeemed`; un cupón que falta en la lista restante no prueba que esta operación haya tenido éxito. Después de un tiempo de espera o de un acuerdo perdido, los reintentos inspeccionan la disponibilidad sin volver a canjear y devuelven `attempt_unresolved`; un intento reciente devuelve `attempt_in_progress`. Una negativa de inspección tardía establece solo una operación `open`. En la misma transacción, un ganador de terminal definitivo que coincida con la identidad se reproduce con HTTP 200 y su código original; un ganador no resuelto o con identidad no coincidente devuelve `operation_state_changed`, preservando la guía de recuperación del mismo ID. Un libro mayor ilegible o bloqueado devuelve `ledger_unavailable` sin enviar una redención.

Una vez que quien llama suministra un `operationId`, toda respuesta que no pueda demostrar que la operación ha quedado resuelta lleva ese `operationId` en el nivel superior y mantiene a quien llama aferrado a él: `attempt_unresolved`, `attempt_in_progress`, `attempt_reconcile_failed`, `operation_state_changed`, `operation_token_mismatch`, `attempt_mark_failed`, `ledger_unavailable` y `capacity` del libro mayor (el libro mayor completo no puede reservar el ID, así que una solicitud anterior que lo retiene todavía podría abrirlo más tarde). Esto incluye los rechazos anteriores a la apertura del libro mayor: un `tokenId` mal formado, una cuenta desconocida o una consulta de cuenta fallida bajo un ID suministrado devuelven 409 `attempt_in_progress` con ese ID, porque otra solicitud puede estar reteniendo ya esa operación. Un rechazo de autenticación definitivo se registra de forma atómica como una operación `failed` vinculada al cupón solicitado, de modo que un reintento la reproduce; una operación existente para un cupón distinto nunca se reproduce. Una lista de reinicios restantes fallida resuelve una operación no reclamada como `fetch_resets_failed`. Una respuesta de canje solo cuenta como confirmada cuando su tramado gRPC-Web está completo y cada `grpc-status` que lleva tiene el mismo valor válido; estados en conflicto o bytes posteriores al tráiler devuelven 502 `attempt_unresolved` y dejan la operación en `attempted`.

Un canje no confirmado devuelve HTTP 502 con `error.code: "attempt_unresolved"` y el `operationId` efectivo. Conserve ese ID; un ID de reemplazo iniciaría una operación distinta. Los registros heredados `open` de la versión 1 y los registros `redeem_failed` no confirmados se ponen en cuarentena como inciertos; nunca autorizan otra redención.

El panel de control en **Prestadores xAI Grok** enumera los cupones restantes y sus ventanas de validez de la insignia de boleto de cada cuenta. Envía un `operationId` acuñado por el cliente. Después de una entrega incierta o una respuesta de resultado desconocido, el panel retiene ese intento para la sesión de pestaña del navegador, incluso en el cuadro de diálogo cerrar / volver a abrir, navegación de página y recarga. La retención se escribe antes de que la solicitud se envíe y se borre solo mediante una respuesta definitiva para el mismo `operationId`. Disponibilidad actualiza el problema GET solamente y nunca autorizar otro consumir POST. `ocx account grok-reset-coupons` permite consultar el inventario con un token de administrador; los cupones solo se canjean en el panel.

Los restablecimientos de uso de Claude funcionan de la misma manera en **Providers > Anthropic > Accounts**. Cada cuenta iniciada muestra una insignia con los restablecimientos restantes y el diálogo consume uno tras una segunda confirmación. Las concesiones difieren en vencimiento y en los límites que restablecen: el diálogo preselecciona la concesión utilizable que vence antes, muestra deshabilitadas las concesiones que no se pueden usar en ese momento, junto con el motivo y confirma la concesión elegida, su vencimiento y sus límites antes de enviar el `grantId`. El servidor vuelve a comprobarla y rechaza una concesión inutilizable con `409 grant_not_usable`. El restablecimiento rellena los límites cubiertos por esa concesión (normalmente los de 5 horas y semanales), sin cambiar el día de reinicio semanal. Si una reclamación no responde, el diálogo conserva su `operationId` y ofrece reintentar con el mismo ID durante diez minutos, como hace el cliente Claude Code; hasta entonces se rechaza una nueva operación en esa cuenta para cualquier concesión. El consumo solo está disponible en el dashboard: el token de administración por sí solo recibe `403 session_required`. Los tres diálogos de restablecimiento leen primero `sessionCanSpend`, de modo que un inicio de sesión que no puede usarlos ve el botón desactivado y el motivo. Cuando `sessionCanSpend` es false, las tres lecturas devuelven también `sessionPairing: { state, origin }`: `here` (empareja en esta página), `open` (abre primero el dashboard en `origin`), `not-local` (la conexión no llega desde loopback, incluye cabeceras de proxy inverso o viene de una dirección de `dashboardTrustedProxy`) o `unavailable` (ninguna dirección de este proxy se puede emparejar).

Para ver los conceptos detrás de la lista de modelos y el comportamiento cifrado de la tarea del trabajador, consulte [Superficie del subagente](/es/guides/sub-agent-surface/).

<a id="client-integration-rollback-journal"></a>

### Diario de reversión de la integración del cliente

| Método y ruta | Finalidad | Errores notables |
| --- | --- | --- |
| `GET /api/client-integrations/journal?client=...` | Lista de operaciones de reversión, opcionalmente para un cliente. Cada fila incluye el indicador `deletable` calculado por servidor. | 400 clientes no válidos |
| `DELETE /api/client-integrations/journal?opId=...` | Retire una operación de reversión anterior y elimine su instantánea cuando sea posible. El éxito regresa `snapshotRemoved`; `false` significa que se retuvo la limpieza para el reintento de mantenimiento. | Faltan 400 `opId`; 404 operación faltante o ya retirada; 409 nueva operación para ese cliente |

La eliminación agrega una lápida en lugar de reescribir el diario. La operación más reciente para cada cliente está protegida en el lado del servidor, por lo que el punto de deshacer actual permanece disponible. Para Aside, la protección es por perfil, y las filas del diario incluyen `profileId`.

<a id="aside-profile-controls"></a>

### Aside controles de perfil

Utilice estas rutas dedicadas con un proxy compatible. `{profileId}` es un ID de cuenta entero no negativo registrado devuelto por la lista de perfiles; no es una ruta del navegador.

| Método y ruta | Finalidad | Errores notables |
| --- | --- | --- |
| `GET /api/client-integrations/aside/profiles` | Lista `profiles[]`, deseado `enabledCount` / `allEnabled`, actual `appliedCount`, y `total` | HTTP 200 puede contener un agregado vacío e inseguro con un `error` cuando el descubrimiento no está disponible |
| `PUT /api/client-integrations/aside/profiles` | Establezca el estado deseado de cada perfil registrado y aplíquelo; cuerpo `{ "enabled": true }`, con `overwriteConflict` opcional al habilitar | 400 cuerpos inválidos; 409 operación ocupada; 500 preferencia-salvar fracaso; 207 denegaciones por perfil |
| `GET /api/client-integrations/aside/profiles/{profileId}` | Lea el perfil deseado `enabled` y el estado de integración real | 400 ID no válido; 404 perfil no registrado |
| `PUT /api/client-integrations/aside/profiles/{profileId}` | Cambiar un perfil con el mismo cuerpo que el PUT a granel, dejando las preferencias de los hermanos sin cambios | 400 cuerpo/ID no válido; 404 perfil desconocido; 409 ocupado o rechazo; 500 fallos de escritura/guardar |
| `GET /api/client-integrations/aside/profiles/journal` | Historial de listas en todos los perfiles registrados de Aside | Las filas incluyen `profileId`, disponibilidad de instantáneas, `undoable` y `deletable` |
| `GET /api/client-integrations/aside/profiles/{profileId}/journal` | Enumerar el historial de un perfil, incluidas las operaciones heredadas coincidentes | 400 ID no válido; 404 perfil desconocido |
| `DELETE /api/client-integrations/aside/profiles/journal?opId=...` | Retirar una operación anterior, resolviendo su perfil de la historia | 400 falta el id; 404 falta la operación; 409 la operación es la más reciente de su perfil |
| `DELETE /api/client-integrations/aside/profiles/{profileId}/journal?opId=...` | Retirar una operación anterior que pertenezca al perfil seleccionado | Los mismos errores de eliminación; una operación no puede apuntar a un perfil diferente |
| `POST /api/client-integrations/aside/profiles/{profileId}/restore` | Deshacer una operación usando `{ "opId": "..." }`; opcional `confirmDrift: true` permite reemplazar ediciones posteriores | 404 Falta la operación/perfil; 409 ocupado, desajuste o confirmación de deriva requerida; 410 instantánea expirada; 500 fallos de escritura/guardar |
| `POST /api/client-integrations/aside/sync` | Actualizar perfiles habilitados a través del propietario de la mutación del servidor; cuerpo `{}` | 400 selector de cuerpo/perfil no vacío; 409 ocupados; 207 denegaciones por perfil |

<a id="previewing-an-integration-change"></a>

## Vista previa de un cambio de integración

Una vista previa informa lo que un cambio haría sin hacerlo. Estas rutas no escriben nada: sin instantáneas, sin registro de propiedad, sin fila de diario, sin bloqueo y sin mantenimiento o recuperación.

| Ruta | Finalidad | Respuestas notables |
| --- | --- | --- |
| `POST /api/client-integrations/preview` | Plan `apply`, `overwrite` o `disable` para un cliente; cuerpo `{ "clientId": "...", "operation": "..." }` | 400 cliente no válido u operación; 400 `invalid_aside_profile_path`; 409 `integration_preview_unavailable` |
| `POST /api/client-integrations/restore/preview` | Planificar un deshacer; cuerpo `{ "opId": "...", "confirmDrift": false }` | 404 operación desconocida; 400 `invalid_aside_profile_path`; 409 `integration_preview_unavailable` |
| `POST /api/client-integrations/aside/profiles/{profileId}/preview` | Planifique un cambio en el perfil de Aside, incluyendo `restore` con un `opId` | 400 cuerpo inválido o solicitud no especificada; 404 perfil u operación desconocidos, 409 `integration_preview_unavailable` |

Un plan lleva `version`, `clientId`, `operation`, `state`, `foreignEdit`, una lista `changes` de `kind` y `path` pares, un `fingerprint`, `canApply`, `willChange` opaco y un `refusalReason` y `profileId` opcionales. Las rutas son rutas de esquema gestionadas o los marcadores fijos `$snapshot`, `$ownership` y `$journal`; una posición elegida en entorno de ejecución aparece como `*`. No se devuelve ningún valor de configuración, ubicación del archivo o identidad del miembro seleccionado.

`canApply: true` con `willChange: false` significa que la operación tiene éxito y no cambia nada en el documento del cliente administrado, como aplicar lo que ya se aplica.

Un cambio de perfil de Aside aún guarda una cosa en ese caso. Confirmar que registra la preferencia de sincronización deseada para ese perfil antes de que se toque cualquier documento de cliente, deshabilitando así un perfil cuyo bloque administrado ya está ausente almacena la preferencia y deja el documento y su historial intactos.

`integration_preview_unavailable` significa que actualmente no se conserva ninguna lista de modelos utilizables. Un proxy recién iniciado es una forma de estar en ese estado; una lista retirada porque la configuración o la caché del proveedor movida es otra. La lectura `GET /api/client-integrations` establece uno cuando el descubrimiento tiene éxito y la configuración puede ser identificada, por lo que es el remedio habitual en lugar de una garantía.

<a id="confirming-a-previewed-change"></a>

## Confirmar un cambio previsualizado

Las rutas de mutación aceptan `operation` y `planFingerprint` junto con su cuerpo existente. Envíe ambos o ninguno: se rechaza una solicitud que lleve uno, al igual que una cuya `operation` no esté de acuerdo con el cambio solicitado. Aparte de las vinculaciones se aplican a un solo perfil, porque una huella dactilar no puede describir varios archivos que cambian independientemente.

El servidor vuelve a planificar antes de escribir nada y devuelve `409 integration_preview_stale` con un `plan` recién calculado cuando la confirmación ya no describe lo que sucedería. Decidir de nuevo en contra del nuevo plan; la solicitud no se vuelve a intentar automáticamente.

Una huella digital es un cheque optimista, nunca una autorización. La autenticación de la administración y cada regla de propiedad aún deciden si un cambio puede ocurrir.

Bulk PUT devuelve `{ ok, clientId, changed, state, message, results }`; cada resultado identifica su `profileId` e informa el resultado del escritor. La sincronización devuelve `{ ok, clientId, results }`, con resultados de actualización por perfil. Ambos devuelven HTTP 200 cuando todos los intentos devueltos tienen éxito y HTTP 207 con `ok: false` cuando cualquier intento se niega. HTTP 207 es un sobre de resultado parcial, incluso cuando todos los intentos de perfil se niegan: inspeccione cada resultado en lugar de tratar una respuesta 2xx como un éxito completo. Un no-op exitoso puede tener `changed: false`; la sincronización no intenta desactivar los perfiles. El perfil único escribe y restaura el retorno HTTP 200 en caso de éxito o el estado de error correspondiente en caso de rechazo.

Los cambios explícitos guardan las preferencias deseadas antes de escribir archivos. Un fallo de guardado de preferencias deja los archivos de perfil sin cambios. Un rechazo de archivo posterior preserva la intención guardada y escribe con éxito; inspeccione el perfil afectado antes de volver a intentarlo. Los rechazos pueden incluir `snapshotPath` y `residual: true` cuando la recuperación no terminó. Restaurar también reconcilia el estado deseado del perfil de destino, por lo que la siguiente sincronización no invierte Deshacer. Devolución `snapshotRemoved`; `false` significa que la limpieza de instantáneas aún necesita mantenimiento.

Los alias heredados `GET, PUT /api/client-integrations/aside` siguen disponibles. Los clientes nuevos deben usar las rutas dedicadas anteriores para que un proxy antiguo no pueda ignorar un selector de perfil. Consulte [Aparte de controles de perfil](/es/guides/integrations/#aside-profile-controls) para ver las órdenes CLI y la secuencia de actualización, reinicio y reintento del proxy.

<a id="remote-workspace"></a>

### Espacio de trabajo remoto

Requiere el modo Hub y `OCX_REMOTE_WORKSPACE_ENABLED=1` en el proceso Hub. El estado de deshabilitado es legible; las mutaciones se niegan sin inicializar los servicios del espacio de trabajo.

| Método y ruta | Finalidad | Errores notables |
| --- | --- | --- |
| `GET /api/remote-workspace` | Lea equipos emparejados, capacidades actuales, tiempos de ejecución de Hub e instantáneas de sesión | Estado desactivado cuando el rol de Hub o el opt-in explícito están ausentes |
| `POST /api/remote-workspace/pairing` | Crear un código de inscripción de un solo uso de diez minutos | Sesión de GUI emparejada por el operador solamente; 429 capacidad de emparejamiento |
| `GET /api/remote-workspace/runtimes` | Leer Codex, Claude Code, y la disponibilidad de Pi en el Hub | — |
| `GET, POST /api/remote-workspace/sessions` | Listar sesiones o iniciar una vinculada a un dispositivo, root, tiempo de ejecución y modo de acceso | POST requiere una sesión de GUI emparejada por el operador; 409 objetivo fuera de línea/no disponible/no válido |
| `POST /api/remote-workspace/sessions/{id}/prompt` | Continuar la sesión del modelo vinculado | Sesión de GUI emparejada por el operador solamente; 409 turno activo, ejecutor sin conexión o falla de reanudación |
| `DELETE /api/remote-workspace/sessions/{id}` | Detener el tiempo de ejecución del modelo y la sesión de Ejecutor encriptado | Sesión de GUI emparejada por el operador solamente; 404 sesión desconocida |
| `DELETE /api/remote-workspace/devices/{id}` | Revocar una computadora y detener sus sesiones | Sesión de GUI emparejada por el operador solamente; 404 - Artículo no encontrado |

La inscripción del ejecutor intercambia un código de un solo uso en `POST /remote-workspace/pair` y luego abre `/remote-workspace/agent` como un WebSocket saliente autenticado por el portador. Esos dos puntos finales de máquina no son la autoridad de gestión general API. El portador tiene alcance de dispositivo, y cada sesión de trabajo agrega un apretón de manos E2EE firmado. Diez códigos de emparejamiento fallidos de un retorno de pares observado en el núcleo `429` con `Retry-After` para el resto de la ventana fija de diez minutos. Los clientes de Tailscale Serve comparten el bucket de pares de loopback del oyente de administración; el encabezado de identidad no se usa para la regulación porque un proceso local directo podría forjarlo. Consulte [Espacio de trabajo remoto](/es/guides/remote-workspace/) para conocer los límites de confianza y flujo del usuario final.

Las instantáneas de sesión incluyen `resumable`. Se vuelve cierto sólo después de que el entorno de ejecución del agente de codificación seleccionado tenga un historial duradero; en particular, una nueva sesión Claude Code permanece falsa hasta que se complete su primer aviso.

### Combos

| Método y ruta | Finalidad | Errores notables |
| --- | --- | --- |
| `GET /api/combos` | Lista de combos normalizados y sus ID de modelo público | El trabajo del catálogo puede devolver `catalog_busy` |
| `PUT /api/combos` | Crea, sustituye o renombra un combo. | 400 si el identificador, destino, configuración o cambio de nombre son inválidos, o hay una colisión ordinaria; un 400 de validación también identifica el primer campo superior inválido en `field`, por ejemplo `targets` o `decisionProvider`. 409 si hay colisión con el espacio de nombres de una cuenta Codex. |
| `POST /api/combo-suggestions/save` | Guarda pares de proveedor y modelo sugeridos con `{ id, mode, targets }` y modo `"create"` o `"append"` | 400 solicitud inválida; 403 si falta una sesión de panel válida; 409 si el consentimiento, las exclusiones, la disponibilidad o el estado del combo impiden guardar. La creación requiere `allowMeteredTargets: true` en la solicitud y lo guarda en el combo. La ampliación rechaza ese campo y exige el consentimiento guardado en el combo. Todos los destinos sugeridos se guardan con `metered: true` porque incluso los canales de suscripción pueden cobrar créditos o uso adicional. Al añadir sugerencias, el servidor aplica el nivel de mayor coste entre la configuración activa y la guardada. Trata los destinos existentes marcados explícitamente como medidos como destinos de pago por uso y conserva el orden relativo de los destinos existentes. |
| `DELETE /api/combos?id=...` | Eliminar un combo y borrar su estado de selección/enfriamiento | 400 id ausente; 404 combo desconocido |

Cada combo de GET incluye una cadena `revision`. Envíala como `ifRevision` opcional en el nivel superior de PUT para proteger una edición o cambio de nombre; si el origen cambió o fue eliminado, o si el destino del cambio de nombre ya existe, responde HTTP 409 con el código `combo_revision_conflict` sin guardar. Una respuesta PUT correcta incluye la nueva `revision` en `combo`. Si se omite `ifRevision`, el guardado sigue siendo incondicional. Envía en su lugar `ifAbsent: true` para crear un combo solo si no existe ninguno con ese `id`; si ya existe, responde el mismo 409 sin guardar. `ifAbsent` no se puede combinar con `ifRevision` ni con `renameFrom`.

Las tres operaciones de sugerencias (`GET /api/combo-suggestions`, `PUT /api/combo-suggestions` y `POST /api/combo-suggestions/save`) requieren una sesión de panel iniciada mediante el acceso local, una identidad de Tailscale verificada o el emparejamiento. Las credenciales de administrador y las sesiones recordadas reciben un 403.

Consulte [Combos](/es/guides/combos/) para conocer las estrategias de destino, los tiempos de reutilización, los alias y los fallos de enrutamiento.

<a id="codex-prompt-layers"></a>

### Capas de aviso Codex

| Método y ruta | Finalidad | Errores notables |
| --- | --- | --- |
| `GET /api/codex-prompt` | Lea la instantánea de la capa de solicitud: capas, variantes base, selección y estado de deriva | — |
| `GET /api/codex-prompt/text` | Sondear el texto visible por el modelo mediante `codex debug prompt-input`; un único presupuesto por cliente incluye metadatos, espera compartida y ejecución; los metadatos síncronos se comprueban al regresar por si venció el plazo | Un sondeo no disponible degrada a un estado en el cuerpo, no a un error HTTP; el timeout conserva las instrucciones base leídas localmente; una cancelación externa anterior sigue cancelada |
| `PUT /api/codex-prompt/toggle` | Habilitar o deshabilitar una capa conmutable | 400 cuerpo inválido o capa desconocida; 409 `stale_revision`, `layer_not_toggleable` |
| `PUT /api/codex-prompt/custom` | Reemplazar el conjunto de capas personalizadas | 400 cuerpo inválido, `invalid_characters`, `body_too_large` cuando una capa UTF-8 normalizada excede 65.536 bytes, `composed_too_large` sobre 131.072 bytes; 409 `stale_revision` |
| `PUT /api/codex-prompt/base/select` | Seleccione el indicador de base predeterminado o una variante almacenada | 400 cuerpo no válido, `unknown_layer` para una identificación que no coincide con ninguna variante almacenada; 409 `stale_revision`, `developer_instructions_not_owned` cuando la base actual es externa |
| `PUT /api/codex-prompt/base` | Crear (`id` omitido o `id: null`), editar o eliminar (`delete: true`) una variante base. Un `id` suministrado es solo de edición y debe hacer referencia a una variante almacenada. `body` se normaliza (pestañas expandidas, CR/CRLF doblado a LF) antes de medirse o almacenarse | 400 cuerpo inválido, `unknown_layer` para el id `default` o un id que no coincide con ninguna variante almacenada, `body_too_large` cuando el cuerpo UTF-8 normalizado excede 65.536 bytes; 409 `stale_revision` |
| `POST /api/codex-prompt/adopt` | Importar `developer_instructions` desde `config.toml` como capa personalizada | 400 cuerpo inválido, `invalid_characters`, `body_too_large`, `composed_too_large`; 409 `config_unreadable`, `nothing_to_adopt`, `adopt_unsupported_form`, `stale_revision` |
| `POST /api/codex-prompt/repair` | La deriva de reparación entre `config.toml` y la proyección propia | 400 cuerpos inválidos; 409 `config_unreadable`, `nothing_to_repair`, `repair_unsupported`, `stale_revision` |

Vea [Codex capas de solicitud](/es/guides/codex-prompt/) para el modelo de capa y las claves que escribe cada capa.

<a id="configuration-startup-sync-and-updates"></a>

### Configuración, inicio, sincronización y actualizaciones

| Método y ruta | Finalidad | Errores notables |
| --- | --- | --- |
| `GET /api/config` | Devolver el DTO de configuración redactado y seguro para la administración | — |
| `PUT /api/config` | Deshabilitado protector de reemplazo de configuración completa | 405; use endpoints enfocados en su lugar |
| `GET, PUT /api/settings` | Lea la configuración de tiempo de ejecución/arranque o actualice el inicio automático, el modo de transmisión, el presupuesto de memoria propiedad de la aplicación y `codexAccountPickerEnabled`. Consulta [Vigencia de la versión de la CLI](#cli-version-freshness). | 400 actualización no válida, no objeto o vacía |
| `GET, PUT /api/native-reasoning-retention` | Leer resuelto booleanos modelo/cuenta razonamiento-retención; PUT parcial conserva campos omitidos, JSON `null` restaura valores predeterminados. Véase [Retención de razonamiento nativo](/es/reference/configuration/server/#native-reasoning-retention). | 400 campo desconocido, tipo no válido o cuerpo no-objeto/no-nulo |
| `GET, PUT /api/workflow-budget/settings` | Leer los límites efectivos por tarea, sus valores predeterminados y rangos permitidos; un PUT parcial conserva los campos omitidos y JSON `null` restaura los predeterminados. Consulta [Límites del flujo de trabajo](/es/reference/configuration/server/#workflow-limits). | 400 campo desconocido, valor no entero o fuera de rango, o cuerpo que no sea objeto ni null |
| `GET /api/startup-health` | Leer servicio en caché/salud de inicio de shim | — |
| `POST /api/startup-action` | Instalar o reparar el servicio o la cuña Codex | 400 acciones inválidas; Fracaso de 500 acciones |
| `GET, POST /api/windows-tray` | Leer el estado de la bandeja Windows o instalar/iniciar/detener/desinstalar | 400 plataforma/acción no soportada; 500 fallo de operación |
| `GET /api/diagnostics/project-config` | Leer las advertencias de configuración del proyecto en caché | — |
| `POST /api/sync` | Sincronice el catálogo de modelos actual en Codex | 500 sincronización fallida |
| `GET /api/update/check` | Compruebe de forma asíncrona el canal de paquetes `latest` o `preview` y actualice la caché del paquete en caso de éxito | 400 etiqueta inválida |
| `POST /api/update/run` | Comprobar de forma asíncrona una versión nueva e iniciar su actualización, opcionalmente seguida de reinicio | 400 cuerpo inválido; 409 `update_restart_unsupervised` si el proxy se ejecuta dentro de una unidad systemd distinta del servicio de usuario de OpenCodex, o el proceso de actualización no puede salir de su cgroup (con o sin reinicio, porque la actualización detiene primero el proxy); otros estados de conflicto o error del trabajo |
| `GET /api/update/status` | Consultar periódicamente un trabajo de actualización por su id | 404 trabajo desconocido |
| `GET, PUT /api/sidecar-settings` | Lea o actualice la configuración del modelo/backend del sidecar de la visión y la búsqueda web | 400 forma inválida, backend o límite |
| `GET, PUT /api/shadow-call-settings` | Leer o actualizar la interceptación de llamadas de sombra, incluidos `sourceModels` y el mapa proveedor → modelo auxiliar `followConversation` (`null` lo borra); GET también devuelve el inventario `sourceModelOptions` del entorno | 400 forma o valor inválido, incluidos prefijos vacíos, duplicados, con espacios o proveedor, más de 32 prefijos o más de 128 caracteres por prefijo; los fallos de lista llevan `code: shadow_call_source_invalid` y los conflictos de destino `code: shadow_call_target_invalid`, y una entrada `followConversation` inválida `code: shadow_call_follow_invalid` |

<a id="cli-version-freshness"></a>

### Vigencia de la versión de la CLI

Mientras no cambie la CLI seleccionada, `GET /api/settings` reutiliza una versión conocida
durante cinco minutos. Para una versión desconocida, el intervalo es de 15 segundos. La primera
lectura activa posterior a cualquiera de esos intervalos inicia una actualización asíncrona y
todavía puede devolver el valor anterior. Las lecturas pasivas no inician ninguna comprobación.
Cambiar la selección o actualizar correctamente la CLI desde el panel invalida la versión en caché.
Si reemplazas el ejecutable externamente en la misma ruta, es posible que la versión nueva
solo aparezca cuando termine la siguiente actualización de la caché.

Cuando abrir Codex Desktop sin iniciar sesión o usar la compactación del lado del cliente afectaría
a conversaciones paginadas de OpenAI ya existentes, OpenCodex comprueba por separado la CLI
seleccionada. Su versión debe tener menos de 15 segundos de antigüedad, contados desde la
comprobación de esa misma CLI. El tiempo dedicado a comprobar otras instalaciones cuenta para ese
límite. Una versión en caché en la página de configuración no puede ampliarlo.

<a id="desktop-settings-saved-but-not-applied"></a>

### Ajustes de Desktop guardados pero no aplicados

Un `PUT /api/settings` correcto puede guardar una preferencia antes de que Codex la aplique.
Comprueba `codexDesktopSwitches.apply` en la respuesta. Los interruptores de nivel superior
muestran las preferencias guardadas.

- `history_version_unverified` significa que OpenCodex no pudo confirmar la versión de la CLI
  seleccionada durante toda la escritura. También puede ocurrir si una conversación pasa a ser
  paginada mientras se aplica la compactación del lado del cliente. La configuración y el historial
  existentes se conservan.
- `write_lock_busy` significa que otro proceso de escritura bloqueó el cambio. Espera a que termine.
- `native_config_pending` significa que el proveedor activo o su ajuste de inicio de sesión no
  coincide con la preferencia guardada. Esto incluye desactivar el último interruptor si el
  enrutamiento nativo sigue activo. Es seguro mantener una tabla de proveedor inactiva que se
  conserva para las conversaciones existentes.

Mientras el cambio está pendiente, `effective` y `authSource.presentsCodexAccount` son `null`.
Cuando desaparezca el bloqueo, vuelve a enviar el mismo valor (incluido `false`) o ejecuta `ocx sync`.
El reintento sigue comprobando la compatibilidad de las conversaciones. Una versión cuya
incompatibilidad se haya confirmado puede hacer que se rechace el cambio. Guardar un ajuste no
relacionado no reintenta aplicar el interruptor.

<a id="logs-usage-and-storage"></a>

### Registros, uso y almacenamiento

En `GET /api/request-history` y `ocx logs history --json`, compare `index.indexedOffset` con `index.sourceSize` para comprobar cuántos bytes de la instantánea del registro procesó el índice. Una última línea sin terminar deja el desplazamiento por debajo del tamaño de la instantánea. Valores iguales significan que el índice llegó al final de la instantánea. Aun así, es posible que se hayan omitido filas no válidas.

Los registros de solicitud retienen `servedModel` cuando el flujo ascendente identifica el modelo que respondió, y `wireModel` cuando el modelo enviado flujo ascendente difiere del modelo orientado al cliente. El panel de control muestra `wire → served` cuando esas identidades difieren; su descripción conserva ambos valores. La evidencia del modelo ascendente faltante permanece ausente en lugar de inferirse del modelo solicitado.

Cuando una pasarela nombra el endpoint que respondió, los registros de solicitud también retienen `inferenceProvider` en la fila y en cada intento. OpenRouter lo informa en el campo `provider` de cada respuesta de chat (por ejemplo `ModelRun`), así que es el único lugar que muestra qué proveedor de inferencia sirvió una solicitud que OpenRouter enrutó por sí mismo. El valor se limita a 64 caracteres, sin caracteres de control ni patrones de credenciales. La captura cubre por ahora el adaptador OpenAI Chat detrás de `/v1/responses`, que incluye Codex. Las solicitudes que entran por los manejadores nativos `/v1/chat/completions` o `/v1/messages` no registran `inferenceProvider`, así que un distintivo ausente allí no indica que OpenRouter omitiera el campo. Una respuesta que no nombra proveedor deja el campo ausente. La tabla de solicitudes del panel lo muestra como una insignia traducida «vía &lt;proveedor&gt;» junto al modelo, el detalle de la solicitud lo presenta como el valor **Proveedor de inferencia**, y `ocx logs` imprime `via=<provider>`.

Las filas de solicitudes fallidas pueden incluir diagnósticos `upstreamErrorType`, `upstreamErrorCode` y `upstreamRequestId`. En la ruta Codex aguas arriba WebSocket, un error desnudo seguido de EOF retiene los códigos de límite de velocidad, sobrecarga o rechazo de cliente reconocidos en el terminal fallido sintetizado. Los registros de solicitudes registran estos como 429 para `rate_limit_exceeded` / `rate_limit_error`, 503 para `server_is_overloaded` / `overloaded_error`, y 400/401/403/404 para `invalid_request_error` / `authentication_error` / `permission_error` / `not_found_error`. Un tipo reconocido sin un código usa el mismo estado. En la ruta de transmisión, un código explícito desconocido registra el estado 5xx de la envoltura Codex WebSocket como un entero de nivel superior `status` o `status_code` (uno de los dos, no ambos); de lo contrario, y para los llamantes JSON almacenados en memoria intermedia, sigue siendo un fallo genérico 502. El terminal de cliente mantiene `upstream_server_error` para códigos desconocidos de cualquier manera. El estado de error desnudo es provisional: un terminal genuino completado, fallido o incompleto lo reemplaza antes de la grabación de salud de la cuenta. La prioridad de rechazo no cambia. Este mapeo de diagnóstico no agrega reproducción o reintento automático.

`GET /api/logs` acepta un opaco opcional `cursor` de su respuesta anterior. La envoltura conserva `logs`, `total`, `generatedAt` y `timeZone`, y añade `cursor`, `reset` y `active`. `active` es una lista acotada, leída al consultar, de instantáneas de progreso de solicitudes Claude Messages traducidas en curso (preferencia de flujo, modo de entrega, contadores de texto en cola, contadores de generación aguas arriba y marcas de tiempo; sin texto de mensajes, cabeceras ni credenciales). `requestId` filtra tanto las filas completadas como las instantáneas activas. Las consultas acotadas por otro selector de fila (`provider`, `model`, `account`, `conversation`, `status` o `protocolMode`) omiten las entradas de `active` en lugar de ampliarse más allá de su filtro. Sin un cursor devuelve la ventana filtrada completa. Con un cursor válido devuelve solo las filas registradas desde entonces. Añádelas y conserva las `limit` filas más recientes, porque las filas nuevas pueden expulsar a las más antiguas de la ventana. `reset: true` reemplaza la ventana del cliente después de ediciones, desalojos por memoria, cambios de precio, cambios de consulta, un reinicio o filas nuevas que hayan sustituido toda la ventana. Sin `limit`, cualquier fila que salga de la ventana la reinicia. Los cursores no válidos devuelven HTTP 400 con `error.code: "invalid_cursor"`. La autenticación no ha cambiado. El panel de control vuelve a las instantáneas completas de los servidores más antiguos. Cada sondeo sigue calculando la huella de todas las filas de la ventana actual, por lo que el trabajo del servidor queda limitado por su tamaño.

Las respuestas de los registros y del historial omiten `usage.providerCredits` en las solicitudes y los intentos con una lectura de créditos inválida o incompleta. Una lectura de cero se devuelve como `0`.

Cuando está disponible, `displayMetrics.cost.estimate` puede incluir un objeto opcional `billing`
que describe la base del cálculo.

- `{ "source": "provider-credits", "providerCredits": <number>, "creditPriceUsd": <number> }` indica
  que el total es `providerCredits x creditPriceUsd`. Los campos de costo por tokens son valores
  de relleno y se omiten al mostrar el desglose. Una lectura de cero conserva un costo de cero.
  Si faltan la lectura y la salida cuando se aplica el precio por crédito, el costo no está disponible.
- `{ "source": "mixed" }` indica que un Combo combina formas de cobro o precios por crédito
  diferentes. El total suma los intentos y cada intento conserva su propio desglose.

Una estimación con `reportedCost: true` usa el importe en USD declarado por el proveedor para
la solicitud o para uno o más intentos de un Combo. Cada intento con un importe declarado omite
`price`. Las explicaciones sobre las tarifas por token y el detalle de caché corresponden a los
intentos calculados con tarifas por token. Cuando no hay `billing`, los clientes pueden mostrar
el desglose del costo de entrada, salida, lectura de caché y escritura de caché.

Una fila que conserva una lectura de créditos válida puede usar la tarifa actual. Si hay salida
y falta la lectura, se puede usar la estimación por tokens. En una estimación por créditos,
`tokens` es `null` si no se pudo normalizar el desglose.

Cuando faltan la lectura y la salida, o no se puede calcular un importe representable a partir
de los créditos y el precio, se devuelve
`{ "kind": "unavailable", "reason": "credit_cost_unrepresentable" }`. El total de un Combo usa
ese motivo si lo presenta un intento apto para el cálculo. En los demás casos de intentos
sin precio, el total del Combo devuelve `combo_attempt_unavailable`. Una fila o un intento
calculado por tokens devuelve `invalid_usage` si su recuento supera el límite de tarificación.
Consulta
[Créditos por solicitud de Kiro](/es/guides/kiro-request-credits/#límites-y-valores-no-representables).

Los valores `/api/logs` `displayMetrics.decodeTokPerSecond` exitosos llevan `timingBasis: "generation-window" | "legacy-post-visible-output"` junto con `kind`, `value` y `estimated: true`; los valores de intento identifican su propia ventana. Los resultados no disponibles mantienen su `reason` existente y sin base de tiempo. El campo se deriva solo en el tiempo de lectura: el JSONL almacenado, el `tokPerSecond` de extremo a extremo, los DTO de historial de solicitudes y el rendimiento agregado no cambian. Los DTO más antiguos pueden omitir el campo; los clientes deben tratar la base de tiempo como desconocida en ese caso. El panel de control nombra estos métodos **Ventana de generación** y **Después de la salida visible**, con **Tiempo desconocido** para una base faltante o desconocida. Los detalles de la solicitud muestran **Velocidad de salida durante la generación (est.)**, **Velocidad de salida después de la primera salida visible (est.)** o **Tasa de salida (est.; método de temporización desconocido)** y una explicación visible del método de temporización cuando hay una tasa disponible.

| Método y ruta | Finalidad | Errores notables |
| --- | --- | --- |
| `GET /api/logs` | Registros de solicitud en memoria filtrados por consulta | — |
| `GET, PUT /api/debug` | Leer indicadores de depuración y la vista de traza de un solo turno; activar o restablecer capturas (`debug`, `usage`, `injection`, `claude`, `cursorClientToolTrace`) | 400 actualización no válida, `targetTool` no permitido o vacía |
| `GET /api/debug/logs` | Leer entradas de registro de proveedor/debug limitadas | — |
| `GET /api/debug/usage-logs` | Leer entradas de depuración de uso limitadas | — |
| `GET /api/debug/injection-logs` | Leer las entradas de depuración de inyección de guía limitadas | — |
| `GET /api/claude/inbound-debug` | Leer el estado y las entradas de depuración entrantes Claude | — |
| `GET /api/usage` | Escanee el libro mayor de uso en agregados compactos de filas legibles, luego pliegue gradualmente los apéndices verificados; resuma por ventana personalizada preestablecida o inclusiva y superficie del cliente, con un desglose de `accounts` Codex codificado por etiquetas de registro no PII estables. | 400 límites personalizados no válidos; 500 `{ "error": "read_failed" }` si el almacenamiento no se puede leer |
| `GET /api/usage/devices` | Enumera los IDs de claves configuradas que se pueden elegir como origen de uso, para una sesión de dashboard autorizada, cada uno con su etiqueta (el alias de Remote Link o, sin enlace, el nombre configurado de la clave), `linked` y `configured` | 403 sin la sesión requerida; 503 si no se puede leer el almacén de enlaces |
| `GET /api/usage/source-facets` | Cuenta opciones recientes de aplicación y dispositivo para una sesión autorizada | 400 filtros inválidos; 403 sin la sesión requerida; 503 si el escaneo o inventario no está disponible |
| `GET /api/usage?jev=1` | El proyecto persistía las decisiones JEV y su objetivo físico envía. Opcional `comboId` selecciona un Combo; `range` acepta `7d`, `30d` o `all` (por defecto `30d`). | 400 inválido `comboId`; 500 `{ "error": "read_failed" }` si el libro mayor no se puede leer |
| `GET /api/usage/timeline` | Uso por modelo/cuenta; acepta `hours`, `bucketMinutes`, `metric`, `aggregation`, `grouping`, `models` separados por comas y filtros `hiddenProvider` repetidos | 400 consultas o límites no válidos |
| `GET /api/metrics` | Devuelve métricas de texto de Prometheus locales para solicitudes y cuota Kiro en caché. Kiro cuentas utilizan etiquetas de resumen opacas limitadas; los identificadores de cuentas y credenciales en bruto nunca se exportan. | 404 cuando `metricsExport.enabled` no era cierto al inicio; se requiere autenticación de administración ordinaria y las credenciales del plano de datos no otorgan acceso |
| `GET /api/storage` | Escanear el uso de almacenamiento Codex por cubo | Devuelve una carga útil de `error: "scan_failed"` en caso de error de escaneo |
| `POST /api/storage/cleanup/preview` | Vista previa de la limpieza de la sesión archivada y devuelve un resumen vinculante | 400 `invalid_json` o `invalid_percent` |
| `POST /api/storage/cleanup` | Cuarentena o eliminar permanentemente el conjunto archivado previamente | 400 entradas no válidas; 409 estado viciado/ocupado/referenciado; 500 sistema de archivos/error de base de datos |
| `GET /api/storage/trash` | Lista de entradas de limpieza en cuarentena | 500 `trash_list_failed` |
| `POST /api/storage/trash/restore` | Restaurar una entrada en cuarentena | 400 identificación inválida; Error 404: Faltan los archivos 409 conflicto ocupado/destino; 500 falla de restauración |
| `GET /api/storage/trash/restore/test-stream` | Gancho de corriente de restauración de solo prueba | 404 `not_available` cuando los ganchos de prueba están apagados |
| `GET, PUT /api/storage/cleanup-policy` | Leer o actualizar la política de limpieza programada y el estado del trabajo | 400 Política inválida |
| `POST /api/storage/cleanup-policy/run` | Iniciar una ejecución manual de política de limpieza | 409 `already_running`; 500 `cleanup_failed` |
| `GET /api/storage/cleanup-policy/test-stream` | Solo prueba de la política de flujo de gancho | 404 `not_found` cuando no está disponible |

`PUT /api/debug` acepta `cursorClientToolTrace` como booleano (`true` para armar, `false` para desarmar
y borrar entradas) o como objeto `{ "arm": true, "targetTool": "..." }` (donde `targetTool`
acepta `1..128` caracteres `[A-Za-z0-9_.:/-]`). El objetivo nombra una herramienta declarada por el cliente
(por ejemplo `read`, `functions.read` o `mcp__fs.read`) o el nombre de cable de Cursor con el que se anuncia
(por ejemplo `ocx_client_read`); la forma de cable solo se aplica cuando ninguna herramienta declarada tiene
exactamente ese nombre. `{ "reset": "cursorClientToolTrace" }` desarma y borra solo esta traza. El restablecimiento global `reset: true` también elimina los ajustes
temporales de `debug`, `usage`, `injection` y `claude`. Una vez armada, la traza retiene metadatos por paso (`seq`, `at`, `stepOrdinal`,
`hasTargetTool`), clasificaciones de etapa (`declared`, `cursorWire`, `cursorReturn`, `relay`,
`nestedToolAvailability`, `reasonCode`, `autoDisarmed`) y marcas de `observedFrames` (`structuredTool`,
`assistantText`, `upstreamError`) para un turno vinculado de Cursor y sus continuaciones coincidentes
de `toolResult`, desarmándose automáticamente cuando un paso no retransmite una llamada de herramienta
del cliente. La vista conserva como máximo las ocho entradas más recientes; las anteriores se descartan.
El plazo de cinco minutos comienza al armar la traza. Cada paso completado que mantiene abierto
el turno reinicia el plazo, incluido el paso inicial. Si un paso termina al vencer el plazo o después,
no se registra ni se renueva la captura, aunque nadie consulte `GET /api/debug`.
`GET /api/debug` devuelve `cursorClientToolTrace`
con independencia de la depuración del proveedor, y las entradas nunca se copian en `/api/debug/logs`.
La traza se comparte en todo el proceso. Quienes tengan acceso autorizado a estos puntos de
administración, incluidos los administradores remotos, pueden leerla o controlarla según sus permisos.

Los identificadores del modelo de línea de tiempo se dividen en la primera barra, por lo que se admiten los identificadores nativos anidados, como `github-models/openai/gpt-4.1`. Las exclusiones del proveedor se aplican antes de que el exceso de series se pliegue en `other`; el objeto aditivo `appliedFilters` se hace eco de los filtros de modelo/proveedor normalizados. La cubeta final incluye el intervalo parcial actual. Los ajustes complementarios no se aplican implícitamente a las llamadas generales API.

`GET /api/metrics` devuelve `Content-Type: text/plain;version=0.0.4`. Los contadores e histogramas se reinician cuando se reinicia el proceso; `opencodex_metrics_process_start_time_seconds` identifica ese límite. Los cubos del histograma son acumulativos y terminan con `le="+Inf"`, igual a la cuenta de la familia.

| Familia métrica | Etiquetas | Descripción |
| --- | --- | --- |
| `opencodex_logical_requests_total` | `protocol`, `result` | Una observación por solicitud lógica finalizada. |
| `opencodex_physical_sends_total` | `protocol` | El flujo ascendente real envía sumas de intentos finalizados. |
| `opencodex_recoveries_total` | `protocol`, `recovery` | Diferentes tipos de recuperación observados por intento, proyectados a una clase cerrada. |
| `opencodex_request_failures_total` | `protocol`, `cause` | Solicitudes finalizadas que no entregaron respuesta, por la causa que derivó la grabadora. Solo contra; ningún histograma lleva una causa. |
| `opencodex_request_duration_seconds` | `protocol`, `result` | Histograma de duración de cubo fijo para solicitudes finalizadas. |
| `opencodex_ttft_seconds` | `protocol`, `result` | Histograma TTFT de cubo fijo para solicitudes con primera salida observada. |
| `opencodex_ttft_missing_total` | `protocol`, `result` | Conteo complementario para solicitudes sin TTFT observado. |
| `opencodex_metrics_process_start_time_seconds` | Ninguno | Límite de reinicio local del proceso. |
| `opencodex_kiro_quota_{used_credits,limit_credits,used_percent,seconds_to_reset}` | `account` (opaco `o` más seis dígitos hexadecimales; como máximo 32 cuentas reales distintas) | Lecturas de plan Kiro en caché coincidentes con identidad. Las lecturas faltantes, rancias, de fecha futura o pasadas por reajuste no emiten muestras; el raspado nunca escudriña aguas arriba. |

La etiqueta `recovery` toma una de un conjunto fijo de clases: `transient`, `connection`, `credential`, `rate_limit`, `quota`, `policy`, `ciphertext`, `payload`, `empty_completion`, `effort_downgrade`, `fast_downgrade` y `other`. El conjunto de recuperación está cerrado; Kiro Los indicadores de cuotas usan solo la etiqueta de resumen de cuenta opaca descrita anteriormente, nunca un identificador de cuenta en bruto. `fast_downgrade` registra un rechazo rápido Anthropic reparado a velocidad estándar; es distinto de la clase `effort_downgrade` de esfuerzo de razonamiento. `rate_limit`, `quota`, `policy` y `ciphertext` están separados porque la respuesta del operador difiere: esperar el límite, pasar a otra cuenta, cambiar el mensaje o dejar caer el estado cifrado obsoleto. Una mancha de razonamiento opaca rechazada cuenta como `ciphertext` en lugar de `payload`.

Si una fila escaneada excede el límite de tamaño del analizador existente, `GET /api/usage` y `GET /api/keys` mantienen los agregados de la fila legible y agregan `usageIncomplete: true` con `usageIncompleteReason: "oversized_rows"` al nivel de respuesta. Este diagnóstico sobrevive a las respuestas almacenadas en caché y añade incrementales, incluidos los resultados vacíos o no coincidentes; una reconstrucción lo vuelve a calcular. Ningún proveedor, modelo o identificador de clave API se acorta para hacer un ajuste de fila. Una bandera ausente no es prueba de que todos los registros del libro mayor fueran válidos. Esto está separado de `historyTruncated`, `entriesTruncated` y cobertura de medición de token.

La proyección JEV informa de recuentos y puertas de decisión, aplicados frente a elecciones abiertas por error, latencia/confianza de decisión, tokens de decisión informados con TypeSafe, recuentos de envío de destino físico, totales de token/caché de modelo disponibles, selecciones de esfuerzo de razonamiento y solicitudes enviadas a un objetivo que no sea la elección inicial de JEV. `attempts` se suman de cada intento persistente `sendCount`; una fila de envío cero no es una reserva. Un objeto de uso reportado se cuenta una vez incluso cuando se vuelve a intentar, por lo que el recuento de intentos medidos puede ser menor que el recuento de envíos físicos. La cardinalidad del modelo está limitada; una fila explícita de desbordamiento agrega identidades adicionales sin dejar caer los totales de resumen.

Las estadísticas JEV utilizan el mismo libro mayor de solo apéndice `usage.jsonl` y escáner cooperativo como uso ordinario. Las lecturas en frío escanean el libro mayor actual, las encuestas sin cambios no leen ningún archivo y el crecimiento verificado dobla solo el sufijo adjunto. Las solicitudes idénticas simultáneas comparten una exploración. El registro JEV persistente está cerrado y libre de contenido: ID combinado, proveedor/modelo/esfuerzo seleccionado, puerta de decisión, latencia, confianza/probabilidad opcional y uso de decisión numérica opcional. Nunca almacena mensajes, encabezados, credenciales, argumentos de herramientas o respuestas TypeSafe sin procesar. Las filas sobredimensionadas conservan el mismo diagnóstico positivo `usageIncomplete` que el punto final de uso ordinario.

En los turnos enrutados de imagen y búsqueda web, `sendCount` incluye los reintentos del adaptador ante el proveedor.
Si el reemplazo se detiene antes de enviarse al proveedor, no suma ningún envío.

Los nuevos intentos xAI en `usage.jsonl` incluyen un tiempo de solicitud `credentialSource`: `grok-oauth` para el transporte de llaves resuelto Grok CLI OAuth, o `xai-api-key` para el transporte público xAI API. Esta etiqueta fija no contiene credenciales ni identificador de cuenta. Pertenece a cada elemento en `attempts`, por lo que el total de tokens agregados de un combo no debe atribuirse a su proveedor final. Los destinos personalizados y las filas históricas omiten el campo; los consumidores no deben inferir el uso de la suscripción desde la configuración actual, el nombre del modelo o la clave entrante API. El registro informa el uso, no los montos de la factura de suscripción.

Los intentos de clave API también registran `accountLogLabel` como `k` seguido de 32 dígitos hexadecimales en minúsculas. La etiqueta es los primeros 128 bits de SHA-256 sobre
`JSON.stringify(["ocx-key-account-v1", providerName, entryId ?? null, reference])`. La referencia es el valor de clave configurado que se captura para la solicitud física, antes de la resolución del entorno o del llavero. Las claves sin procesar, las referencias y los identificadores de grupo no se escriben en el campo de etiqueta. Un consumidor puede derivar la misma etiqueta de su configuración local sin resolver secretos. Cambiar una clave o referencia literal cambia la etiqueta; sustituir el secreto detrás de una referencia sin cambios mantiene la misma cuenta lógica. Los registros sin etiquetar más antiguos no se pueden atribuir de forma fiable.

La selección de claves se registra después de reconstruir las solicitudes en cola para la selección actual.
Cuando un reintento cambia de clave, `attempts` conserva un registro separado para la clave anterior.
Si ya se envió un intento al proveedor, la recuperación de credenciales registra un intento separado
cuando el proxy envía el reemplazo, aunque ambos intentos tengan la misma etiqueta de cuenta. Si el
control local del ritmo rechaza el reintento,
la solicitud puede terminar con estado 429 mientras que su único intento ante el proveedor conserva el estado
401. La misma regla de envío se aplica a los miembros de un combo, a los adaptadores runTurn y a la
compactación nativa de Responses.
Cada envío al modelo en estos turnos usa el presupuesto compartido de la solicitud, incluidos los
reintentos y las rondas posteriores de herramientas. Si se rechaza un envío al alcanzar el límite,
`sendCount` no aumenta. En la búsqueda web alojada directa, el presupuesto
predeterminado cubre las rondas acotadas del modelo, incluido el reintento de respuesta forzada y los
reintentos habilitados de recuperación, por límite de frecuencia o por reinicio de la conexión.
En los turnos directos de imagen y vídeo alojados, el presupuesto predeterminado cubre las rondas configuradas, los reintentos por 429 en el mismo destino y los intentos de envío acotados del transporte. Los límites explícitos de envíos siguen vigentes.

Cada intento conserva el uso que el proxy registra para ese envío. El reintento de Responses con OAuth de xAI
descarta el cuerpo de la respuesta 401, por lo que el uso de ese cuerpo queda sin registrar. Si el proveedor
no informa totales, el intento de reemplazo puede incluir una estimación basada en la solicitud reconstruida.
`usageStatus` distingue el uso informado, estimado y sin informar. El proxy observa los resultados finales
de los adaptadores enrutados antes de que los bucles de imagen y búsqueda o los controles de continuación
combinen su uso. Al sumar por proveedor y cuenta, usa los intentos individuales para evitar contar de nuevo
el total del combo. Estos registros recogen el uso. Los porcentajes de cuota son observaciones independientes
del proveedor.

`GET /api/usage` lee `~/.opencodex/usage.jsonl` desde el principio hasta la instantánea del libro mayor actual en un arranque en frío. Procesa fragmentos fijos de 1 MiB y conserva el estado agregado compacto en lugar de cada fila de solicitud normalizada. Las actualizaciones posteriores validan el límite de línea anterior y solo doblan filas completas recién añadidas. Las llamadas simultáneas comparten la misma actualización. Los predicados de rango y superficie se aplican al agregado de la fila legible, por lo que la ventana de bytes de lectura anterior y la tapa de la fila analizada no pueden omitir un prefijo de archivo anterior de los totales de 7 días, 30 días o todos los historiales. `managementUsageMaxReadBytes` sigue siendo aceptado para la compatibilidad con lectores heredados limitados, pero cambiarlo ya no expande o reduce el historial resumido por este punto final.

Pase `since` y `until` para seleccionar un intervalo personalizado inclusivo. Cada uno acepta la época Unix de enteros **milisegundos**, o una fecha ISO completa con una zona horaria explícita. Se rechazan las fechas no válidas, los valores negativos o fuera de rango, los límites invertidos y un único límite. Los límites personalizados anulan `range`; la respuesta mantiene el campo preestablecido `range` para compatibilidad y agrega `customWindow: true`, el `since` exacto y `until`. `generatedAt` sigue siendo el momento en que se produjo el informe.

Las ventanas personalizadas filtran las entradas del libro mayor individuales antes de la agregación diaria, incluidos los primeros y últimos días parciales. Conservan los filtros `surface`, `provider`, `model` y `apiKeyId` y nunca reutilizan o sobrescriben los resúmenes preestablecidos sin filtrar. El gráfico diario permanece limitado a 366 días calendario locales; los totales cubren el intervalo completo solicitado. Los campos de ventana instantánea describen el libro mayor escaneado antes del filtro de tiempo, para que puedan extenderse más allá de los límites solicitados.

La página Uso acepta entradas locales de fecha/hora. Su minuto final seleccionado incluye todo el minuto hasta `:59.999`. Elegir un ajuste preestablecido o borrar la ventana personalizada restaura el comportamiento del ajuste preestablecido. Esto agrega una selección exacta del rango y estimaciones de costos existentes; no agrega depósitos de gráficos por hora ni informes fuera de línea.

El libro mayor en entorno de ejecución es solo para anexar. Reemplazarlo o truncarlo, o cambiar los precios locales o las entradas de zona horaria, desencadena una reconstrucción completa. El proxy guarda los totales sin filtrar en `~/.opencodex/usage-totals-cache.json`, de modo que el primer informe tras un reinicio lee solo las filas añadidas desde que se guardaron. Ese archivo es privado para tu usuario y se puede eliminar en cualquier momento. Si editas manualmente una fila anterior en su lugar, reemplaza el archivo del libro mayor, o detén el proxy y elimina `usage-totals-cache.json`, antes de confiar en el nuevo total. Un reinicio por sí solo no basta: las actualizaciones incrementales verifican el límite del apéndice, no todos los bytes agregados previamente.

La respuesta todavía incluye `historyTruncated`, `truncatedPrefixBytes`, `entriesTruncated` y `entriesDropped` para que los clientes más antiguos puedan consumir la misma forma de cable. Un escaneo de libro entero exitoso reporta `false`, `0`, `false` y `0`, respectivamente. Estos son campos de compatibilidad heredados, no una señal de que el punto final lee solo una cola de tamaño configurado.

Para `GET /api/usage?range=30d&surface=codex`, `accounts` contiene una fila por cada etiqueta de grupo Codex observada. Cada fila reporta `accountLogLabel`, totales de tokens, `usageCoverageRatio` y un `estimatedCostUsd` opcional basado en el precio de visualización actualmente configurado. Las superposiciones del usuario activo `modelCosts` tienen prioridad sobre el catálogo verificado incluido y las reservas de precios, y el uso histórico se vuelve a estimar a partir del precio activo cuando se lee el resumen. Esta es una estimación equivalente a la API, no un cargo por suscripción. Las nuevas solicitudes del grupo principal usan la etiqueta reservada `main`; las filas `openai` desnudas heredadas permanecen en un cubo ambiguo en lugar de reasignarse de la configuración actual.

Los precios de los modelos manuales también se pueden editar desde **Modelos → Precio**. Una insignia de precio manual sobrevive a las recargas de catálogo. Los precios se almacenan en `providers.<name>.modelCosts` y sobreviven a la sincronización del catálogo. Tasas de usuario explícitas de todo cero significan una estimación conocida de cero; **Restablecer a automático** elimina la anulación y restaura el catálogo habitual. Estos siguen siendo estimaciones de pantalla, no facturas.

`GET /api/providers/{provider}/model-costs` devuelve `{ provider, modelCosts }`, con entradas de cuatro velocidades desinfectadas y su directiva opcional `promptLengthPricing`, tecleada por el ID exacto del modelo ascendente. `PUT` en la misma ruta acepta `{ modelId, cost }`, donde `cost` contiene `{ input, output, cacheRead, cacheWrite }` y opcionalmente `promptLengthPricing`, o es `null` para reiniciar. Las cuatro tarifas deben ser números finitos de 0 a 1,000,000, en USD por tokens de 1M. Los campos desconocidos y las tasas malformadas son rechazadas. Una escritura conserva las anulaciones de otros modelos y devuelve `{ ok: true, provider, modelId, cost }`; reset devuelve `cost: null`.

### Precios automáticos

Un modelo sin precio manual se valora, por orden, con un precio oficial verificado, la lista pública de models.dev o la de OpenRouter. Las listas se actualizan a diario al consultar el panel; un modelo sin precio puede activar una descarga en segundo plano. Si el modelo sigue sin precio tras la descarga, se puede reintentar a las seis horas. Una fuente que falla se puede reintentar a los 60 segundos. Ninguna solicitud espera a estas descargas automáticas en segundo plano; solo `POST /api/pricing/refresh` espera a que terminen ambas descargas. Las listas se guardan en `price-catalog-cache.json` en el directorio de OpenCodex, de modo que la última instantánea sigue disponible sin conexión. Los precios de las listas públicas son estimaciones y no afectan a los límites de coste ni al orden de las rutas. El precio manual siempre tiene prioridad y nunca se multiplica.

Cada fila de `GET /api/models` que no es un combo lleva `price` cuando se conoce un precio y lo omite cuando no: `{ source, input, output, cacheRead, cacheWrite }` en USD por 1M de tokens, donde `source` es `manual`, `official`, `models-dev` u `openrouter`. Un precio de lista pública también lleva `fetchedAt` (hora ISO). `multiplier` aparece cuando se aplicó el multiplicador de relé del proveedor, y `apiEquivalent: true` cuando el proveedor factura mediante una suscripción, de modo que la cifra es lo que costarían los mismos tokens en la API.

`POST /api/pricing/refresh` fuerza una actualización inmediata de ambas listas públicas, espera a que terminen ambas descargas, borra los tiempos de espera de reintento de los modelos que no se pudieron valorar y devuelve `{ ok: true, sources: { "models-dev": status, "openrouter": status } }`. Un `status` de fuente es `{ ok: true, fetchedAt, count }` o `{ ok: false, error }`, donde `error` es un código corto como `fetch_failed`, `bad_json`, `empty` o `http_503`, nunca un cuerpo de respuesta.

`PUT /api/providers/{provider}/price-multiplier` acepta `{ multiplier }`, un número finito mayor que 0 y como máximo 1000, o `null` para quitarlo, y devuelve `{ ok: true, provider, multiplier }`. El multiplicador modela un relé que cobra un recargo o un descuento sobre el precio de lista del proveedor original. Escala los precios oficiales, de models.dev y de OpenRouter de ese proveedor y nunca un precio manual. `GET /api/providers/{provider}/model-costs` también devuelve `priceMultiplier` cuando hay uno configurado. Un multiplicador no configurado está ausente de `config.json`; un valor almacenado no válido se ignora al cargar con una advertencia.

Los resultados de coste de `/api/logs` y `/api/usage` añaden los motivos `online_price_catalog`, `relay_price_multiplier` y `subscription_api_equivalent` a `estimateReasons` cuando corresponden.

El cuadro de diálogo **Precio del modelo** ofrece **Automático**, **Tarifa fija** y **Umbral personalizado** precios de duración rápida. Automático (también el valor predeterminado cuando la directiva está ausente) conserva las reglas de contexto de catálogo con las tasas base guardadas. Flat desactiva los ajustes de contexto. Custom selecciona cuatro tarifas alternativas absolutas utilizando un número entero seguro positivo `thresholdTokens` y `comparison` (`"gt"` para `>`, `"gte"` para `≥`). Todos los tokens de prompt cuentan, incluidas las lecturas y escrituras en caché; la salida no. Las tarifas seleccionadas se aplican a toda la solicitud, incluida la salida, no solo a los tokens en exceso. Custom reemplaza la regla de contexto del catálogo tanto por debajo como por encima de su umbral. Las tarifas personalizadas son tarifas de velocidad estándar: se aplica un ajuste rápido / prioritario aplicable una vez después de la selección de la tarifa y sigue la relación de prioridad del catálogo para ese modelo. Solo un modelo cuya relación de catálogo es `lower-bound` informa `priorityLowerBound: true`; un modelo sin regla de catálogo aplica cualquier multiplicador de prioridad una vez. `{ "mode": "automatic" }` se acepta en la escritura y se almacena como una política ausente, por lo que los recibos GET y PUT nunca lo contienen. **Restablecer a automático** elimina toda la anulación, incluidas las tasas base y la política. Ver el [ejemplo de configuración](../configuration/providers/#prompt-length-pricing).

```bash
ocx models price ollama/custom-model --json
ocx models set-price ollama/custom-model --input 0.50 --output 1.50
ocx models set-price ollama/custom-model --input 0 --output 0
ocx models set-price ollama/custom-model --auto
```

Omitió CLI tasas de lectura en caché/escritura en caché predeterminadas a cero. Use `--cache-read` y `--cache-write` para establecerlos explícitamente. Un nombre de proveedor sigue siendo una identidad de configuración exacta; las etiquetas de visualización de cuentas no son nombres de proveedor editables.

Las filas en `models`, `providers` y `days[].models` también llevan `cacheHitRate`: la parte de tokens de entrada servidos de la memoria caché del proveedor, sujetada a `[0, 1]`. Es `null` - nunca `0` - cuando el proveedor informó que no hay telemetría de caché o la fila no tiene tokens de entrada, porque "no hay datos de caché" y "una tasa de éxito genuina del 0%" son hechos diferentes y un gráfico que los hace similares es engañoso.

:::caution
Los puntos finales de limpieza de almacenamiento pueden mover o eliminar permanentemente los datos de sesión archivados. Siempre vista previa primero y presentar el resumen devuelto. Prefiera la cuarentena cuando sea necesaria la recuperación.
:::

Los manifiestos de recuperación de limpieza se publican atómicamente, conservando el registro completo anterior si un reemplazo falla antes de la publicación. Esto no revierte una purga permanente: la restauración aún puede fallar cuando una sesión grabada no tiene ningún archivo de implementación sobreviviente.

<a id="models-and-catalog"></a>

### Modelos y catálogo

| Método y ruta | Finalidad | Errores notables |
| --- | --- | --- |
| `GET /api/catalog` | Devuelve el documento de catálogo Codex instalado. Los clientes remotos deberían preferir el plano de datos `GET /v1/catalog`, que aún requiere una credencial de plano de datos ordinaria pero no un token de administración. | 404, catálogo no encontrado |
| `GET /api/models` | Devolver el tablero de instrumentos/ filas del modelo CLI | `catalog_busy` cuando la recolección está saturada |
| `GET /api/client-config?client=...` | Cree una configuración de cliente de solo lectura para cualquier integración de archivos compatible | 400 clientes no admitidos; 503 catálogo no disponible |
| `PUT /api/disabled-models` | Reemplazar la lista de modelos compartidos deshabilitados. Un array `models` vacío la borra | 400 JSON inválido, o `models` no es un array de identificadores de modelo |
| `PUT /api/model-visibility` | Cambiar atómicamente la visibilidad a nivel de proveedor o modelo | 400 proveedor, alcance, objetivo o entidad no válidos; 409 `initial_model_selection_pending` (refresque la lista de modelos y vuelva a intentarlo) |
| `GET, POST /api/custom-models` | Listar modelos personalizados o agregar uno | 400 campos no válidos; Falta el proveedor 404; 409 modelo duplicado |
| `PUT, DELETE /api/custom-models/{id}` | Editar o eliminar un modelo personalizado | 400 identificación/campos no válidos; Error: 404 Artículo no encontrado 409 modelo duplicado |
| `GET, PUT /api/selected-models` | Leer listas de proveedores y disponibilidad, o reemplazar una lista de proveedores. Un array `models` vacío la borra | 400 proveedores/cuerpo ausentes, o `models` no es un array de identificadores de modelo; 404 proveedor desconocido; PUNTO 409 `initial_model_selection_pending` |
| `GET, PUT /api/model-presets` | Leer resúmenes preestablecidos o elegir el modo preestablecido/todo/personalizado | 400 modo no válido o preajuste no compatible; 404 proveedor desconocido; PUNTO 409 `initial_model_selection_pending` |
| `PUT /api/model-settings` | Editar los ejes de capacidad de un modelo enrutado en su lugar | 400 proveedores que faltan / modelId, proveedores desconocidos o nativos / combo, campo mal formado, campo desconocido, ID de modelo no exacto o un esfuerzo predeterminado no válido para la escalera resultante; 500 cuando no se pudo guardar la configuración (la configuración en vivo no se modificó) |
| `GET, PUT /api/provider-persistent` | Consultar o cambiar [OpenCodex Persistent](/es/guides/codex-app-models/#opencodex-persistent) en un modelo | 400 `invalid_request`, o `unavailable` con un `reason`; 403 `runtime_role_client`; 404 `unknown_model`; 409 `changed` o `config_not_loaded` |

`GET /api/provider-persistent?provider=...&model=...` devuelve el estado, los niveles de esfuerzo con el motivo por el que alguno no está disponible, el destino que se autorizaría y una `revision` opaca. `limits` contiene `maxContinuations`, `budgetSeconds` y `maxRequests`, cada uno como `{ value, default, min, max }`. `destination.headers` indica si el proveedor tiene cabeceras personalizadas, sin mostrar sus nombres ni sus valores. `custom: true` aparece si `config.json` contiene otros límites para este modelo. Al cambiar un ajuste se conservan y al desactivar el modo se eliminan. `review: false` aparece si un ajuste escrito a mano omite `completionReview`. Al desactivar el modo y volver a activarlo, se añade. El nivel `default` no envía ningún esfuerzo y es la única opción de un modelo sin niveles conocidos. `declareLevels: true` indica que declarar `reasoningEfforts` con `PUT /api/model-settings` añadiría opciones. `auth: "none"` corresponde a un servidor sin clave. Un modelo cuya conexión o cuyo ID no admite el modo responde 404. Un modelo admitido que un ajuste bloquea responde 200 con `blocked`, por ejemplo `"no_tools"` si su capacidad `toolCalling` es `false`. Un límite de esfuerzo o un nivel fijado por sí solos no activan `blocked`. Cada nivel que excluyen lleva el motivo en `unavailable`. Si la fila de ese modelo en `GET /api/models` incluye `persistentMode.ineligible`, ese campo indica el motivo del 404, con el valor `connection` o `model`. `PUT` acepta `{ provider, model, enabled, effort, limits, revision }`, con `effort` y el campo opcional `limits` solo al activar. Un límite omitido no cambia y `null` recupera su valor predeterminado. Un valor fuera de su intervalo responde 400. Al desactivar el modo se restablecen todos. El servidor guarda como destino autorizado la dirección, con la ruta de solicitud personalizada si la hay, la autenticación y las cabeceras actuales del proveedor. Si estas o el ajuste guardado cambiaron después de la lectura, responde 409 `changed` y no guarda nada. `config_not_loaded` indica que `config.json` se editó y el proxy en ejecución aún no ha cargado el cambio. Si se guarda un cambio, la respuesta incluye `catalogRefresh`.

`PUT /api/model-settings` toma `{ provider, modelId }` más cualquiera de `contextWindow`, `inputModalities`, `responsesCustomTools`, `reasoningEfforts` y `defaultReasoningEffort`. Escribe los mapas por modelo a nivel de proveedor que ya lee el entorno de ejecución (`modelContextWindows`, `modelCapabilities.<modelId>.inputModalities`, `modelCapabilities.<modelId>.responsesCustomTools`, `modelReasoningEfforts`, `modelDefaultReasoningEfforts`), por lo que una fila editada mantiene su procedencia de descubrimiento en lugar de ser reemplazada por un modelo personalizado. `inputModalities` acepta `text`, `image` y `audio`; `reasoningEfforts` debe ser un subconjunto de los esfuerzos que conoce el entorno de ejecución. Los campos de solicitud desconocidos se rechazan por nombre. `modelId` debe ser exacto, sin espacios en blanco circundantes, caracteres de control, longitud excesiva o un nombre de propiedad de objeto reservado. `contextWindow` debe ser `null` o un entero seguro positivo.

Cada campo es opcional, y `null` **borra** la declaración en lugar de escribir un valor predeterminado, que devuelve el hecho al registro, el catálogo y el proveedor. Una matriz `inputModalities` vacía también se borra, mientras que una matriz `reasoningEfforts` vacía se almacena como una anulación explícita de "este modelo no tiene peldaños de razonamiento". El borrado `inputModalities` también elimina la entrada `modelInputModalities` heredada exacta para ese modelo, por lo que una restauración no puede dejar una declaración anterior en vigor; las claves familiares compartidas con otros modelos permanecen. Se elimina un mapa por modelo vaciado en lugar de dejarlo como `{}`. Una solicitud que no cambia nada responde `changed: false` con el estado almacenado. El recibo también reporta `saved` (si esta solicitud publicó la configuración), `hasOverrides` (si permanece almacenado algún eje editable) y `catalogRefresh` (`committed`, `skipped` o `failed`). Estos campos distinguen una opción prohibida con declaraciones almacenadas de un modelo sin nada que restaurar. Una solicitud cambiada persiste atómicamente; un fallo de guardado no publicado deja la configuración viva sin cambios. Después de la publicación, el servidor elimina el resultado `/models` almacenado en caché del proveedor e informa el resultado del catálogo. Una escritura publicada seguida de un error de contabilidad devuelve `saved: true` con una actualización omitida. El conjunto hornea pistas resueltas en las filas que almacena en caché, y un golpe de caché solo puede bajar una ventana configurada, por lo que una anulación elevada o desactivada devolvería la respuesta anterior para todo el TTL. Solo los proveedores encaminados son direccionables: `openai` es el carril de paso nativo y `combo` es una fila sintética, por lo que tampoco lo es un proveedor cuyos mapas por modelo provienen de estos hechos. Mostrar nombre no es parte de esta ruta; use `PUT /api/providers/{provider}/model-display-names`.

`GET /api/models` informa el `contextWindowDeclared` almacenado exacto por separado del `contextWindow` efectivo. El editor de Modelos comienza desde la declaración y muestra la ventana efectiva como una pista heredada cuando no existe ninguna declaración.

Las filas enrutadas también llevan `capabilitySources`, una etiqueta por eje (`contextWindow`, `inputModalities`, `reasoningEfforts`): `manual` (una declaración del operador), `probed` (una declaración escrita por la sonda de capacidades), `reported` (descubrimiento, el registro o metadatos del proveedor), `inferred` (una ventana de contexto que el catálogo estimó con `inferContextWindow`) o `unknown`. Cuando el mismo ID de modelo se conoce en otro lugar, `inferredCapabilities` lleva la estimación de cada eje como `{ value, basis: { source, provider, modelId } }`, donde `source` es `registry` (un proveedor integrado del fabricante original), `vendor` (metadatos incluidos del fabricante), `provider` (la declaración de otro proveedor configurado) o `aggregator` (metadatos incluidos de un agregador), en ese orden de autoridad. Los ID coinciden sin distinguir mayúsculas, sin un prefijo `vendor/`, con punto o guion indistintamente y sin un sufijo `[...]`; dos fuentes de la misma autoridad que discrepan no dan estimación. Estas estimaciones son datos de visualización: nunca enrutan una solicitud y nunca entran por sí solas en el catálogo de Codex. Para usar una, guárdela como declaración (la ruta de ajustes del modelo, `modelCapabilities` o `modelReasoningEfforts`) o, para la ventana de contexto, active `inferContextWindow`. Si se desconoce un resultado de guardado, o se ha realizado el guardado correctamente, pero la lista de modelos no se ha recargado, el cuadro de diálogo deshabilita las escrituras adicionales y ofrece una recarga de solo lectura. Después de una recarga exitosa, vuelva a abrir la fila para inspeccionar los valores almacenados. Un `catalogRefresh` que falló, o se omitió con `retryable: true`, deja el guardar en su lugar y muestra una advertencia para ejecutar Sync; un salto no reintentable significa que no se administró el catálogo Codex y es un guardar limpio.

Un modelo manual reemplaza la fila del panel Modelos con el mismo proveedor e ID de modelo. Para OpenAI, la fila manual mantiene `openai/<model>` y admite los mismos controles de visibilidad que otros modelos enrutados; al eliminarlo, se restaura la fila del panel de control nativa. Las filas nativas con calificación de cuenta explícita permanecen separadas. Esto no cambia el nombre de las rutas nativas ni cambia los derechos de cuenta. Los objetivos de visibilidad no nativos OpenAI deben coincidir con un modelo manual configurado.

Las solicitudes PUT válidas a `/api/selected-models` y `/api/model-presets` devuelven HTTP 409 con el código `initial_model_selection_pending` hasta que esté disponible una lista de modelos inicial confiable. Actualizar el descubrimiento del modelo (por ejemplo, `GET /api/models`) y volver a intentarlo después de que tenga éxito.

La visibilidad/selección exitosa escribe a `/api/disabled-models`, `/api/model-visibility`, `/api/selected-models` y `/api/model-presets` para informar los resultados de seguimiento en `catalogRefresh` y `clientIntegrations` cuando se ejecuta esa ruta de actualización. HTTP 200 y `ok: true` confirman la selección guardar; no garantizan todos los catálogos de clientes actualizados. Inspeccione `clientIntegrations[]` para `ok: false`, `client`, opcional Aparte `profileId`, y el rechazo `reason`; los detalles de recuperación también pueden incluir `refusalReason`, `snapshotPath` y `residual`. La página Modelos mantiene la selección guardada y muestra una advertencia de actualización del cliente por separado. Inspeccione las integraciones y resuelva el problema notificado antes de volver a intentar `ocx sync`. Los campos de resultado que faltan de un servidor antiguo no establecen una recuperación exitosa.

<a id="oauth-accounts-provider-keys-and-data-plane-keys"></a>

### Cuentas OAuth, claves de proveedor y claves de plano de datos

OAuth filas de cuenta siempre incluyen `plan`: una etiqueta de suscripción validada o `null` cuando se desconoce. Anthropic niveles de perfil informan etiquetas como `max_20x`, `max_5x` o `pro`; Antigravity prefiere el nivel pagado (por ejemplo `g1-pro-tier`) sobre el nivel actual. Las etiquetas se leen al iniciar sesión/importar o actualizar, nunca se infieren de los porcentajes de cuota.

| Método y ruta | Finalidad | Errores notables |
| --- | --- | --- |
| `GET /api/oauth/providers` | Enumerar proveedores con flujos de inicio de sesión públicos OAuth | — |
| `GET /api/key-providers` | Lista de proveedores configurados mediante inicio de sesión con clave API | — |
| `POST /api/oauth/login` | Inicie un inicio de sesión o flujo de adición de cuenta OAuth. `mode: "code"` inicia un inicio de sesión de visualización de código (solo Anthropic) y devuelve `mode`, `flowId`, `expiresAt`; xAI con `device: true` devuelve `flowId` | 400 proveedor desconocido/inválido, `mode` inválido, `code_mode_unsupported`; 403 `antigravity_risk_not_acknowledged` para `google-antigravity` sin `acknowledgeAntigravityRisk: true` (también lo exige `POST /api/oauth/accounts/import`); `oauth_mutation_busy` |
| `POST /api/oauth/login/code` | Envía una URL de devolución de llamada manual o un código de autorización. Para un flujo de visualización de código (con `flowId`) devuelve el resultado de intercambio de token `{ok, account}` / `{ok:false, error}` | 400 proveedor/código no válido, `state_mismatch`, `invalid_or_expired_code`, `provider_unreachable`, `oauth_authentication_failed`, `malformed_input`; 409 `no_pending_login`; `oauth_mutation_busy` |
| `POST /api/oauth/login/cancel` | Cancelar un flujo público en curso OAuth o descartar su fallo establecido; un `flowId` opcional nombra un flujo (se rechaza un flujo de otro proveedor) | 400 proveedor desconocido |
| `GET /api/oauth/status` | Sondea el flujo OAuth de un proveedor; para xAI, `flowId` selecciona el intento de dispositivo y su omisión conserva el sondeo del proveedor. Un flujo fallido devuelve un `error` público fijo y un `errorCode` legible por máquina del mismo vocabulario que la respuesta al pegar código, incluido `oauth_authentication_failed` para una denegación de xAI o una redirección rechazada y `provider_unreachable` para un fallo de servidor xAI | 400 proveedor desconocido |
| `POST /api/oauth/logout` | Eliminar la credencial de proveedor seleccionada | 400 proveedor desconocido; `oauth_mutation_busy` |
| `GET /api/oauth/accounts` | Lista las cuentas enmascaradas. Las filas de Anthropic y OAuth genéricas incluyen `paused`. Las cuentas pausadas automáticamente pueden incluir `pauseDetails` (motivo y marca de tiempo) y el campo `pauseEvidence` al mismo nivel, con `statusCode` y un `message` opcional de hasta 300 caracteres con los datos sensibles ocultos. Una respuesta directa de Cloud Code Assist que confirme una suspensión puede incluir en `pauseEvidence` una `appealUrl` de Google validada y un `appealText` opcional en texto plano. Al reanudar se borran ambos campos. Las filas de Kiro incluyen `autoSelectable` y un `skipReason` de un conjunto cerrado cuando se excluyen de la selección automática; una única cuenta activa todavía puede enviar solicitudes. La consulta de cuota sigue siendo opcional. | 400 proveedor no válido |
| `GET /api/oauth/accounts/diagnostics?provider=<id>` | Diagnóstico por cuenta de un inicio de sesión OAuth: `active`, `paused`, `needsReauth`, `eligible`, `eligibleModels` (modelos conocidos que la cuenta puede servir ahora; `null` si no se conoce ninguna lista de modelos), `lastRefresh` (`{ at, ok, reason?, status? }` de la última renovación de token en este proceso, o `null`), `cooldownUntil`, `inFlight` y, para Kiro con `maxConcurrentPerAccount`, `atCapacity`. Con una lista de modelos conocida, `eligible` significa que al menos un modelo es elegible. Las filas solo llevan el identificador de la cuenta, nunca un correo, una etiqueta ni una credencial. Solo lectura. | 400 proveedor no válido |
| `DELETE /api/oauth/accounts` | Eliminar una cuenta | 400 proveedor/identificador no válido; 404 falta la cuenta; `oauth_mutation_busy` |
| `PUT /api/oauth/accounts/active` | Selecciona la cuenta OAuth activa | 400 proveedor/cuenta inválidos; 404 cuenta ausente; 409 cuenta pausada; `oauth_mutation_busy`; 503 `affinity_reset_not_persisted` en Anthropic con `selectionCommitted: true`, `retryable: true`: el cambio se guardó; repite la misma solicitud aunque ya esté activa |
| `PUT /api/oauth/accounts/pause` | Pausa o reanuda una cuenta Anthropic o genérica OAuth. Cuerpo `{ provider, accountId, paused }`; pausar la activa selecciona la siguiente utilizable cuando existe. Es durable e independiente del pool; reanudar conserva salud y credenciales | 400 proveedor o cuerpo inválidos; 404 cuenta ausente; `oauth_mutation_busy`; 503 `affinity_reset_not_persisted` en Anthropic con `pauseCommitted: true`, `retryable: true`: conserva cuenta y pausa, añade `retryAffinityReset: true` y reintenta confirmar el reset incluso después de reiniciar |
| `GET /api/pool/settings?provider=<id>`, `PUT /api/pool/settings` | Consulte la política de un proveedor. PUT recibe `provider` y los campos que se van a modificar en el cuerpo JSON, por ejemplo `{"provider":"openai","upstreamFailoverThreshold":3}`. En Codex, `upstreamFailoverThreshold` admite 0–20 (3 de forma predeterminada, 0 lo desactiva). Consulte `supported` para los demás campos. PUT puede devolver 409 si otro proceso elimina el proveedor o cambia el tipo de grupo antes de guardar, o si no se puede confirmar el guardado en Anthropic. Recargue la configuración y compruebe con GET el proveedor, el tipo de grupo y los valores actuales antes de ajustar y reenviar la solicitud. | 400, 409 |
| `POST /api/oauth/accounts/clear-cooldown` | Borrar el enfriamiento de ejecución de una cuenta OAuth | 400 proveedor/cuenta no válido |
| `PUT /api/oauth/accounts/alias` | Establecer o borrar un alias de cuenta OAuth | 400 proveedor/cuenta/alias no válido |
| `GET, POST, DELETE /api/providers/keys` | Enumerar las claves de proveedor enmascaradas, agregar/activar una o eliminar una | 400 entrada no válida; 404 falta el proveedor o la clave |
| `PUT /api/providers/keys/active` | Seleccione la clave activa de un proveedor | 400 entrada no válida; 404 falta el proveedor o la clave |
| `PUT /api/providers/keys/alias` | Establecer o borrar un alias de clave de proveedor | 400 entrada no válida; 404 falta el proveedor o la clave |
| `PUT /api/providers/keys/pause` | Pausa o reanuda una clave API. Cuerpo `{ name, id, paused }`; al pausar la activa elige la siguiente utilizable del anillo. Éxito incluye `activeAccountId` —o null— y `activeAccountChanged` | 400 entrada inválida; 404 proveedor o clave ausente |
| `GET, POST, PATCH, DELETE /api/keys` | Listar, crear, editar o eliminar claves de admisión de plano de datos. `POST` y `PATCH` aceptan los campos de política `allowedProviders`, `allowedModels`, `allowMeteredComboTargets`, `disabled`, `expiresAt` y `budgets`; un campo no enviado no cambia y `null` lo borra. `expiresAt` es un instante ISO 8601 con `Z` o un desfase; una fecha sola se rechaza. `GET` añade el `status` de cada clave (`active`, `disabled` o `expired`), el estado de cada presupuesto y un `budgetHistory` a nivel de conjunto de datos; consulta [Presupuestos de claves de plano de datos](#data-plane-key-budgets). | 400 cuerpo, id o campo de política no válido; 404 falta la clave |
| `PUT /api/oauth/accounts/affinity-reset` | Confirma el reset de afinidad de sesión de todo el proveedor sin exigir cuentas. Cuerpo `{ provider }`; éxito incluye `affinityResetConfirmed: true`. CLI: `ocx account reset-affinity anthropic --json`; admite `anthropic2` | 400 cuerpo/proveedor inválidos; 503 `affinity_reset_not_persisted`, `retryable: true` |

`POST /api/oauth/login/cancel` también puede descartar el intento de inicio de sesión fallido establecido seleccionado. Deja intactas las credenciales almacenadas y los resultados de inicio de sesión exitosos; el estado luego informa el flujo restante o inactivo. La cancelación de un intento en curso aún registra su resultado cancelado. Para xAI, un `flowId` desconocido, completado correctamente o de otro proveedor devuelve `{ok:true,cancelled:false}` sin afectar a otro intento; un ID que no sea una cadena o supere 128 caracteres devuelve 404. Si se omite, se selecciona el intento más reciente.

Para Anthropic, `routes` es una matriz ordenada de `{name, match, accounts, fallback?}` reglas en `/api/pool/settings`. Las respuestas de GET y PUT incluyen `routes` (`null` cuando están ausentes); los DTO unificados exponen `routes: null` para otros tipos. Se rechaza un `routes` suministrado de otro tipo. La omisión preserva las reglas, `[]` no coincide con nada, y `null` las limpia. Los valores `accounts` se almacenan ID; los ID eliminados siguen siendo válidos en una regla, por lo que volver a agregar una cuenta puede restaurar el enrutamiento. Las respuestas de gestión conservan nombres configurados válidos; los registros de solicitudes identifican una coincidencia solo como `route:#<n>` (posición de lista basada en 1). Si una regla almacenada editada a mano no es válida, `GET /api/pool/settings?provider=anthropic` (o `provider=anthropic2`) devuelve `routes: null` y un diagnóstico `routesError` en lugar de presentar esa regla como válida; el valor almacenado permanece disponible para corrección. Reglas válidas o ausentes omiten `routesError`.

Las respuestas de la lista de credenciales se enmascaran deliberadamente. Los tokens de acceso OAuth y las claves completas del proveedor API no se devuelven a los clientes del panel de control.

<a id="data-plane-key-budgets"></a>

#### Presupuestos de claves de plano de datos

Cada elemento de `budgets` en un cuerpo de `POST` o `PATCH /api/keys` es `{ metric, limit, period, provider?, model?, id? }`. `metric` es `usd`, `tokens` o `requests`. `limit` es un número positivo, entero para `tokens` y `requests`. `period` es `day`, `week` (ISO, desde el lunes), `month` o `total`, en UTC. `provider` limita el presupuesto a un proveedor, y `model` a un id de modelo simple o a un par `provider/model`. Un presupuesto enviado sin `id` recibe uno. Una clave tiene como máximo 32 presupuestos con ids únicos. La lista reemplaza los presupuestos de la clave, y `[]` o `null` los elimina todos. Un presupuesto no válido rechaza la solicitud completa con 400 y no cambia nada.

En `GET /api/keys`, y en la clave que devuelven `POST` y `PATCH`, cada presupuesto repite esos campos y añade su estado: `used` en la unidad del propio presupuesto, `unpricedRequests` (solicitudes con uso pero sin precio conocido, contadas como $0), `periodStart` y `resetsAt` (instantes ISO, `null` para un presupuesto `total`), y `exhausted`. `unavailable` indica que el uso todavía no se puede contar, así que `used` no es una medida: `importing` mientras se importa el consumo anterior, o mientras se vuelven a leer de `usage.jsonl` las solicitudes cuya escritura de presupuesto falló antes de un reinicio, `storage` cuando no se puede leer el almacenamiento de presupuestos o el estado de presupuestos guardado a su lado, `unrecovered` cuando una de esas solicitudes falta en `usage.jsonl`. Hasta entonces el presupuesto rechaza lo que cubre con un `code: key_budget_usage_unavailable` temporal, nunca como agotado, de modo que quien tiene la clave espera y reintenta en lugar de pedir un límite mayor. Un presupuesto se comprueba al admitir una solicitud y no se reserva nada, así que las solicitudes que ya están en curso cuando se agota terminan igualmente y pueden llevar `used` por encima de `limit`. `ambiguous` es consumo anterior, en la unidad del presupuesto, registrado como `openai-<name>` antes de que las solicitudes guardaran el proveedor al que se enrutaron, cuando `<name>` es un espacio de nombres de cuenta de Codex configurado. Puede pertenecer a ese espacio de nombres de `openai` o a un proveedor con ese nombre, así que se muestra aparte y no se cuenta en `used` ni se aplica, salvo que el presupuesto cubra ambos. `PATCH` ignora estos campos de estado, así que un cliente puede reenviar los `budgets` que leyó cambiando solo la entrada editada. `PATCH` con `acceptMissingBudgetUsage: true`, solo o junto a otros campos, acepta que el uso `unrecovered` de la clave quede sin contar y vuelve a abrir sus presupuestos.

La respuesta de la lista lleva `budgetHistory` una vez que existe el almacenamiento de presupuestos, lo que ocurre la primera vez que se lee una clave con presupuestos. `importing` significa que el consumo registrado en `usage.jsonl` antes de ese momento todavía se está sumando, y cada presupuesto indica `unavailable: "importing"` hasta que termine. `complete` significa que la importación terminó. `incomplete` significa que la importación no pudo leer todo ese historial: el libro de uso cambió durante la importación, una de sus filas no se pudo leer o la importación falló. También significa que una solicitud cuya escritura de presupuesto falló antes de un reinicio no estaba en `usage.jsonl` cuando se volvió a leer. Puede faltar consumo anterior en `used`.

<a id="protocol-paths"></a>

### Rutas de protocolo

| Método y ruta | Finalidad | Errores notables |
| --- | --- | --- |
| `GET /api/protocols` | Devuelve la versión del contrato de protocolo, qué API se sirven (incluido `geminiSurface` en el nivel superior), la configuración del protocolo, la revisión de directiva actual y las características de la solicitud que entiende una vista previa | — |
| `GET /api/protocols?provider=<name>` | El mismo cuerpo más `provider`: `{ name, adapter, adapterSource, authMode, upstream, modelOverrides: [{ model, adapter, source }] }` — el cable que recibe el proveedor y quién lo decidió (`hard-pin`, `operator`, `registry`, `provider-default`), con hasta 64 modelos en un cable diferente (`modelOverridesTruncated: true` más allá de eso). Ninguna credencial o base URL | 400 caracteres vacíos, repetidos, más de 200 caracteres o caracteres de control; 404 ningún proveedor con ese nombre |
| `POST /api/protocols/plan` | Vista previa de la ruta que tomaría una solicitud: `{ "model": "...", "inbound": "responses" \| "chat" \| "messages", "features": [...] }` devuelve la ruta de solicitud y respuesta de cada candidato de ruta, el modo de entrega, la fidelidad, los efectos de características y las razones | 400 inválido JSON, campo desconocido, modelo de más de 200 caracteres, desconocido entrante, o más de 24 / características desconocidas |
| `PATCH /api/protocols/settings` | Cambiar la configuración del protocolo: `{ "messagesEnabled"?: boolean, "geminiEnabled"?: boolean, "unrepresentable"?: "legacy" \| "reject", "forcedToolChoice"?: "default" \| "refuse" \| "auto", "rollout"?: { ...boolean switches } }`. Devuelve el mismo cuerpo que `GET /api/protocols`. Cierre Messages también establece `claudeCode.enabled` a `false` en el mismo salvo; al abrirlo escribe solamente `apiSurfaces.messages.enabled` | 400 inválido JSON, cuerpo vacío, campo desconocido, tipo incorrecto, o `rollout.managedMessagesNativeOAuth` sin `rollout.managedMessagesNative`; 409 configuración ocupada; 500 guardar falló (nada cambia) |

Una vista previa se calcula a partir de la configuración sola. No envía nada a ningún proveedor, no cuesta nada, no avanza la rotación combinada y no se registra. La página API en el panel muestra la misma vista previa en **Solicitar vista previa de ruta**. Un modo de entrega de `native` describe cómo se desplaza la solicitud; no es una verificación de compatibilidad.

El formulario `?provider=` respalda la sección **Protocolo del proveedor** de la configuración de un proveedor. Informa el formato opencodex enviado a ese proveedor; no abre ni cierra ningún cliente API. Para cambiar el adaptador para todo el proveedor, guarde la configuración del proveedor como de costumbre (`PATCH /api/providers`).

`PATCH /api/protocols/settings` es el único escritor aquí y respalda la palanca Messages en la página API. El CLI conduce estas rutas con `ocx api protocols`, `ocx api explain` y `ocx api policy`. Los interruptores de despliegue están por etapas y desactivados por defecto ([Rutas de protocolo](/es/guides/protocol-paths/#rollout-switches)); consulte [API superficies](/es/reference/configuration/server/#api-surfaces-apisurfaces) para ver cómo interactúa la configuración Messages con `claudeCode.enabled` a través de actualizaciones y degradaciones.

<a id="home-identity-and-the-served-by-header"></a>

### Identidad del Home y encabezado served-by

`GET /healthz` incluye `instanceId`, el identificador opaco del Home de esta instalación: `home_` seguido de 32 caracteres hexadecimales, generado al azar una sola vez por instalación. Coincide con `producer.homeId` de `GET /api/quota-pool`, se conserva entre reinicios y nunca es un nombre de equipo ni se deriva de él. Cada respuesta a `GET /v1/models` incluye ese mismo valor en el encabezado `x-opencodex-served-by`, para identificar el Home que respondió sin leer registros. Un Remote Link Child retransmite el encabezado del Home sin cambios; Codex en un cliente en modo Hub consulta directamente la respuesta del Hub. Así, el encabezado identifica el Home que sirvió la lista de modelos desde cualquier dispositivo. `GET /readyz` anuncia `served-by-header` en `features` cuando la compilación lo admite.

Justo después del primer arranque, antes de que exista el archivo de identidad, o cuando ese archivo no se pueda leer, se omiten tanto `instanceId` como el encabezado; nunca se envía un valor vacío. Borrar `quota-pool-identity.json` del directorio de OpenCodex cambia el identificador y todas las referencias de cuentas del pool de cuotas en el siguiente arranque. Un proxy en ejecución sigue informando el identificador que ya leyó.

<a id="providers"></a>

### Proveedores

| Método y ruta | Finalidad | Errores notables |
| --- | --- | --- |
| `GET /api/providers` | Listar la configuración del proveedor redactado y el estado de descubrimiento | — |
| `POST /api/providers` | Agregar o reemplazar un proveedor validado y, opcionalmente, hacerlo predeterminado | 400 destino o configuración no válido/peligroso; 409 Colisión de espacio de nombres |
| `PATCH /api/providers?name=...` | Actualizar los campos de proveedor permitidos (incluidos un bloque `headers` combinado y entradas `modelOpenRouterRouting` combinadas), estado habilitado/por defecto o modo de cuenta OpenAI | 400 campo no válido o transición; 404 proveedor desconocido |
| `GET /api/providers/openrouter-endpoints?name=...&model=...` | Listar los endpoints de OpenRouter que sirven un modelo (etiqueta, proveedor, cuantización, USD por millón de tokens de entrada/lectura de caché/salida, contexto, disponibilidad) para un proveedor OpenRouter canónico. Solo lectura; no envía credenciales | 400 `not_openrouter` o `invalid_model`; 404 proveedor desconocido o `model_not_found`; 502/504 fallo del upstream |
| `DELETE /api/providers?name=...` | Eliminar un proveedor, reasignar el valor predeterminado cuando sea posible | 404 proveedor desconocido; 409 `last_provider`; 409 `provider_has_dependent_combos` |
| `POST /api/providers/test?name=...` | Realizar una sonda de conectividad/descubrimiento de proveedor en vivo limitada | 404 proveedor desconocido; las fallas normalmente se devuelven como evidencia `ok: false` |
| `POST /api/providers/probe-capabilities` | Comprobar si un modelo acepta una entrada de imagen y qué esfuerzos de razonamiento acepta, y opcionalmente guardar los resultados concluyentes como declaraciones etiquetadas (ver [Sonda de capacidades](#capability-probe)) | 400 solicitud no válida; 404 proveedor desconocido; 409 ya hay una sonda en curso para ese proveedor |
| `GET /api/provider-quotas` | Leer los informes de cuotas de proveedores; `refresh=1` fuerzas refrescan | — |
| `GET /api/quota-pool` | Consultar el pool pasivo de cuotas `ocx.quota-pool/1`, con ventanas por cuenta y agrupadas y referencias opacas de cuentas. Solo usa datos en caché: nunca realiza sondeos ni actualiza las cuotas, e ignora `refresh`. Las ventanas agrupadas son una estimación ponderada por plan de las lecturas de los últimos 30 minutos de las cuentas enrutables, más una ventana `availability` cuando ninguna cuenta puede trabajar. También está disponible desde un Child de Remote Link o un cliente de Hub en `/api/machine/hub-relay/api/quota-pool` | — |
| `GET /api/quota-resets` | Listar los restablecimientos de la ventana de cuota detectados recientemente y si la detección está habilitada; `limit=<n>` limita el conteo | 400 inválido `limit` |
| `GET /api/fallback` | Consultar el estado `ocx.fallback/1`: ajustes globales efectivos, excepciones por proveedor y ruta, dispositivos con permiso de fallback local y los últimos 20 fallbacks ejecutados o rechazados. También se puede consultar desde un Remote Link Child mediante `/api/machine/hub-relay/api/fallback` (se omiten los alias de enlaces) | — |
| `PUT /api/fallback` | Establecer o eliminar ajustes: una escritura `{ scope: "global"\|"provider"\|"route"\|"device", key?, setting: "model"\|"provider"\|"localFallback", value: true\|false\|null }`, o `{ writes: [ … ] }` con hasta 8 escrituras aplicadas en una sola modificación de configuración; `localFallback` es por dispositivo; la clave de dispositivo puede ser un alias de enlace. Devuelve el estado nuevo | 400 cuerpo inválido; 404 `unknown_device` (no se escribe nada); 409 `config_unavailable` |
| `GET, PUT /api/provider-context-caps` | Leer o actualizar los límites de contexto globales, de todos los proveedores o de un solo proveedor | 400 solicitud inválida; 404 proveedor desconocido |
| `GET /api/provider-presets` | Devolver preajustes de proveedor de GUI derivados del registro en tiempo de ejecución | — |

Las respuestas de consulta de proveedores incluyen el booleano opcional `inferContextWindow` cuando está configurado. PATCH solo acepta un booleano o `null` para quitar este ajuste; omitirlo conserva el valor anterior. Un POST con el mismo nombre también conserva el ajuste omitido, incluido un `false` guardado; un booleano enviado explícitamente tiene prioridad. Consulta [Ventanas de contexto en proveedores personalizados](/es/reference/configuration/providers/#context-windows-on-custom-providers): esta opción solo se aplica a proveedores personalizados y está desactivada de forma predeterminada.

El PATCH de proveedores también acepta `openRouterRouting` (un objeto, o `null` para borrarlo) y `modelOpenRouterRouting`, que se combina por modelo: una entrada reemplaza la regla de ese modelo, una entrada `null` la elimina y `null` para todo el mapa elimina todas las reglas por modelo. La fila combinada debe seguir siendo un proveedor OpenRouter canónico con `openai-chat`, de modo que un PATCH que añade enrutamiento a una fila guardada con `openai-responses` envía `"adapter": "openai-chat"` en el mismo cuerpo. Las etiquetas de endpoint como `sail-research/fp4` o `deepinfra/fp8/flex` eligen un endpoint de un proveedor; `GET /api/providers/openrouter-endpoints` las lista para un modelo con sus precios por millón de tokens. Consulta [Enrutamiento del proveedor OpenRouter](/es/reference/configuration/providers/#openrouter-provider-routing) para la forma de la preferencia.

<a id="capability-probe"></a>

#### Sonda de capacidades

`POST /api/providers/probe-capabilities` envía unas pocas solicitudes en vivo muy pequeñas a un modelo de un proveedor configurado. Reutiliza el diagnóstico explícito de finalización (solo los protocolos `openai-chat` y `openai-responses`; un protocolo efectivo `anthropic` responde `unsupported_adapter`, mientras que los modelos servidos mediante relays `openai-chat` u `openai-responses` sí pueden superar esta puerta y las comprobaciones previas de deshabilitado/OAuth/autenticación reenviada pueden rechazar antes; límite de salida de 32 tokens, plazo de 20 segundos por solicitud, sin reintentos) y solo cambia el cuerpo de la solicitud. Primero se envía un prompt simple como referencia; una sonda añade una imagen PNG de 1x1 junto al prompt, y una sonda por esfuerzo de razonamiento añade `reasoning_effort` (Chat) o `reasoning.effort` (Responses).

Cuerpo de la solicitud:

```json
{ "name": "my-provider", "model": "vendor/model", "checks": ["image", "reasoning"],
  "efforts": ["low", "medium", "high"], "confirmMetered": true, "apply": false }
```

- `checks` incluye ambas comprobaciones por defecto. `efforts` solo es válido con la comprobación `reasoning`, acepta nombres de esfuerzo declarados (`none`, `minimal`, `low` … `ultra`, como máximo 6) y por defecto usa la escala configurada del modelo. Una escala configurada con más de 6 esfuerzos descarta primero `none` y `minimal` y luego conserva los 6 primeros; una escala vacía, o la ausencia de escala, usa `low`, `medium`, `high`. Con `apply: true`, la escala escrita contiene solo los esfuerzos sondeados que fueron aceptados, así que un esfuerzo que el valor por defecto dejó fuera se elimina de la escala guardada.
- Un proveedor que se autentica con una clave de API y apunta a un destino no local es **medido**. Sin `confirmMetered: true` no se envía nada y la respuesta es `{ "applicable": true, "sent": false, "requiresConfirmation": true, "metered": true, "plannedRequests": n }`.
- Los proveedores OAuth, con autenticación reenviada, deshabilitados o con adaptador no compatible responden `{ "applicable": false, "reason": ..., "sent": false }` sin enviar nada.

Cuando se ejecuta la sonda, la respuesta es `{ applicable: true, sent: true, metered, provider, model, baseline, image?, reasoning?, applied? }` (`sent: true` indica que el controlador de la sonda superó las comprobaciones de aplicabilidad y confirmación, no que una solicitud saliente haya llegado necesariamente al proveedor: la falta o el cambio de credenciales, o un destino rechazado, detienen el envío antes de despacharlo):

- `baseline.status` informa del prompt simple. Si no es `accepted`, no se envía ninguna variante y todas las comprobaciones son `inconclusive`, de modo que un 400 ajeno (un modelo desconocido, por ejemplo) nunca se interpreta como «este modelo rechaza imágenes». Una referencia que termina sin texto sigue contando como aceptada. `plannedRequests` cuenta la referencia.

- `image.status` es `accepted` (la solicitud terminó con un delta de texto), `rejected` (HTTP 400 o 422) o `inconclusive` (tiempo agotado, red, 401/403/429/5xx, un flujo incompleto o una solicitud completada sin delta de texto, que devuelve `no_content`); `image.error` lleva solo `{ code, status? }`.
- `reasoning` enumera los esfuerzos en `accepted`, `rejected` e `inconclusive`. Una sonda de razonamiento que termina sin texto sigue contando como aceptada: la solicitud fue admitida y el pequeño límite de salida puede gastarse por completo en razonamiento.
- Las sondas se ejecutan de una en una. Un 401, 403 o 429 (o una credencial ausente o cambiada) detiene la ejecución, y los esfuerzos restantes se informan como no concluyentes.
- «Aceptado» significa que el servicio ascendente no rechazó el campo; una pasarela que ignora `reasoning_effort` en silencio parece aceptar todos los esfuerzos. Los cuerpos de respuesta y de error del servicio ascendente nunca se devuelven ni se registran.

Con `apply: true`, se guardan los resultados concluyentes. Se intenta actualizar el catálogo de Codex, pero no se garantiza; ejecuta Sync si el catálogo sigue desactualizado. Una imagen aceptada añade `image` a `modelCapabilities[model].inputModalities`; una rechazada la elimina. Las demás modalidades declaradas y los demás ejes no cambian. Si no hay declaración, se parte de `text`; también se conserva `text` si eliminar `image` dejaría la lista vacía. La escala de razonamiento se escribe en `modelReasoningEfforts[model]` (los esfuerzos aceptados en el orden de la escala) solo cuando todos los esfuerzos sondeados fueron concluyentes. Si el esfuerzo predeterminado no está entre los aceptados, se elimina `modelDefaultReasoningEfforts[model]` sin indicarlo en `applied`. Si se envía un alias y se omiten los esfuerzos, se usa la escala del modelo nativo; los resultados se guardan bajo el ID nativo y `model` en la respuesta se mantiene tal como se envió. Si la comprobación de autoridad del controlador detecta que el destino del proveedor, su modo de autenticación o el destino del alias del modelo cambiaron mientras se ejecutaba la sonda (antes de una variante posterior o antes de escribir resultados concluyentes), no se escribe nada y la respuesta es 409 con los resultados; si la sonda termina sin resultados concluyentes que escribir y no se detectó ningún cambio antes, puede devolver 200 con `applied` vacío. `applied` informa de lo que se escribió. Cada eje escrito se etiqueta en `modelCapabilityProbes`; una edición manual de ese eje mediante `PATCH /api/providers` (`modelCapabilities`) o `PUT /api/model-settings` elimina la etiqueta, al igual que un guardado que cambia la declaración etiquetada o el destino del proveedor. Un guardado del formulario del proveedor con el mismo destino conserva una escala de razonamiento escrita por la sonda y su etiqueta.

Cuando el punto final de cuota-resumen de Antigravity no tiene una respuesta utilizable, los informes de cuota también pueden incluir ventanas de uso de Cloud Code Assist por modelo cuando la respuesta de descubrimiento de modelo los proporciona. Estas mediciones son de diagnóstico; una ventana de modelo ausente no establece que el modelo no está disponible.

Con `quota=1`, una fila de cuenta de Anthropic o Antigravity cuya consulta no haya obtenido cuota incluye `quotaUnavailable: true` y, si se conoce la causa, un código fijo `quotaFailure`: `account_unavailable` (vuelve a iniciar sesión), `access_denied`, `rate_limited`, `timeout`, `transport_error`, `upstream_error` o `response_unusable` (reintenta más tarde), entre otros. El código nunca contiene texto del proveedor y un fallo de cuota nunca cambia el `health` de la fila.

La respuesta de límite de contexto del proveedor incluye `caps` (límites activos) y `values` (últimos valores seleccionados, retenidos mientras están desactivados). Habilitar un proveedor sin `value` restaura su selección, o utiliza el `contextCapValue` global en la primera habilitación. Esto también se aplica a OpenAI: el interruptor no selecciona un modo especial 922k. Una tapa activa limita cada ventana nativa; los modelos con una ventana de contexto largo compatible pueden expandirse solo hasta su propio techo compatible. La actualización del valor global con `{ "value": 600000, "setAll": true }` cambios solo permitió límites de proveedores; los proveedores deshabilitados mantienen sus selecciones recordadas cuando se habilitan más tarde. Por el contrario, `{ "setAll": true }` sin `value` permite a cada proveedor configurado el valor global actual, reemplazando sus selecciones recordadas. Desactivar una tapa no activa su valor recordado ni borra la selección.


`provider_has_dependent_combos` es una barrera de seguridad: eliminar o editar los combos dependientes antes de eliminar a su proveedor.

<a id="sidebar-and-consent-bound-actions"></a>

### Acciones de barra lateral y vinculadas al consentimiento

| Método y ruta | Finalidad | Errores notables |
| --- | --- | --- |
| `GET /api/github/star` | Leer el estado de la estrella del repositorio a través de la sesión `gh` del usuario | Códigos de resultados fijos específicos del estado |
| `POST /api/github/star` | Protagoniza el repositorio solo desde una acción humana autenticada | 403 `agent_consent_required` para personas que llaman por agentes sin evidencia de sesión en el panel de control |
| `GET /api/update/badge` | Lee la insignia del paquete almacenado en caché sin una búsqueda del registro; la caché faltante, de canal incorrecto o de 40 horas de edad devuelve `unknown: true`. `surface=desktop&session=<id>` solo lee esa sesión de aplicación de escritorio. | 400 superficie no válida; la sesión de escritorio faltante o caducada devuelve `unknown: true` |
| `POST /api/update/desktop-snapshot` | El shell de escritorio publica su estado de visualización actualizador de Tauri a través del cliente proxy vinculado | 403 si está presente una cabecera `Origin` o el principal no es el `admin-token` sin procesar; 400 campos no válidos; 413 sobre 1 KiB |

La instantánea del escritorio es un estado de visualización temporal, no una solicitud de instalación. El proxy almacena un máximo de 32 sesiones en memoria y expira un segundo 180 después de su último latido. Un navegador normal sin surface-desktop continúa leyendo la insignia del paquete.

El proxy comprueba la instalación de un paquete elegible después del inicio cuando falta su caché o tiene más de 20 horas, y comprueba la frescura cada hora. Configure `OCX_DISABLE_UPDATE_CHECK=1` para deshabilitar las comprobaciones automáticas. Las solicitudes explícitas de verificación y ejecución aún funcionan.

:::caution
La autenticación de administración prueba el acceso al proxy; no prueba el consentimiento para gastar el proxy. identidad del usuario. Un agente no debe recorrer `agent_consent_required`. El usuario debe elegir si se debe estrellar el repositorio.
:::

<a id="system-lifecycle"></a>

### Ciclo de vida del sistema

`POST /api/system/restart` mantiene el drenaje de 60 segundos por defecto, incluyendo solicitudes sin cuerpo o `{}`. Una persona que llama autenticada puede enviar explícitamente un cuerpo JSON tal como `{"drainGraceMs":2000}` para elegir una gracia de solicitud activa/drenaje con alcance más corta. El valor debe ser un entero de 1 a 60000 milisegundos. Los cuerpos o valores inválidos devuelven 400 antes de iniciar un drenaje; el límite de cuerpo de gestión estándar todavía se aplica. La capacidad de reinicio local de destino conserva la gracia predeterminada; la configuración de esta opción de cuerpo requiere una sesión de administración o token de administración (de lo contrario, 403). La respuesta `drainTimeoutMs` reporta la gracia aceptada. Las llamadas repetidas conservan la gracia del primer reinicio aceptado y no cambian su fecha límite.

La gracia se mide a partir de la aceptación, incluyendo el retraso de la respuesta. El organismo de control de limpieza permanece 60 segundos y la preparación para el reemplazo conserva su presupuesto separado de 70 segundos. Una gracia corta puede interrumpir un giro que ya se ha ejecutado aguas arriba. Verifique su resultado antes de volver a enviarlo; OpenCodex no agrega repetición automática de trabajo ambiguo, y un reemplazo saludable no prueba que el reenvío sea seguro. El tablero de instrumentos, CLI, la bandeja y los reinicios automáticos continúan usando el valor predeterminado de 60 segundos.

Durante un drenaje de reinicio, las nuevas solicitudes de plano de datos reciben HTTP 503 con JSON `error.type: "server_error"`, `error.code: "server_restarting"`, y el mensaje "OpenCodex se está reiniciando; reintente esta solicitud". Responses retiene `Retry-After: 5` y la política CORS del oyente receptor. Este código permite que cada versión Codex vuelva a intentar el 503 sin informar la capacidad del modelo; los errores de sobrecarga del proveedor conservan su asignación separada.

| Método y ruta | Finalidad | Errores notables |
| --- | --- | --- |
| `GET /api/system/runtime` | Devuelve un resumen estrictamente de solo lectura del entorno de ejecución (`schema: "ocx.system-runtime/1"`, `schemaVersion: 1`, `Cache-Control: no-store`), admitido con autenticación de administración o una capacidad de lectura local vinculada. Agrega la identidad del motor activo (`engine`, `version`, `buildSha`, `startedAt` derivado del tiempo de actividad, `protocol`, `runtimeRole`), la selección de motor y bloqueos, el estado de `homeLease`, el estado pasivo del núcleo WASM y los metadatos de su manifiesto (sin compilar ni sondear WASM), los conteos de procesos hijos administrados y Remote Link, las versiones de formato del manifiesto de estado y el estado de actualización y reversión. Los valores desconocidos o no observados se informan como `null` o `"unknown"`, y los fallos por subsistema se aíslan por sección (HTTP 200 con `partial: true`, sin filtrar mensajes de error). Los clientes no locales, las solicitudes con cabeceras de reenvío de proxy inverso, las sesiones `tailscale-identity` y las solicitudes sin capacidad local detrás de un `dashboardTrustedProxy` de bucle local reciben un resumen estrictamente reducido de `scope: "remote"` (sin tablas de versiones de almacenamiento, detalles de `homeLease`, resúmenes del manifiesto, conteos por tipo de proceso, detalles del instalador ni la cadena cruda del motor solicitado). Nunca se devuelven rutas de archivos, correos de cuentas, tokens, claves API ni identificadores de enlaces. | — |
| `GET /api/system/memory` | Devuelve métricas de proceso escalar, montón, flujo, estado de respuesta, vigilancia y turno activo. `requestContainers` informa del [límite compartido para solicitudes muy grandes](/es/reference/inbound-body-admission/#varias-solicitudes-muy-grandes-a-la-vez). Los diagnósticos del estado de respuesta incluyen el estado de desbordamiento-escritura, fallas consecutivas, clase de falla segura de privacidad fija y últimas marcas de tiempo de falla / éxito. `spillLastWriteFailureOrigin` es `retry_returned_timeout`, `timeout_memo_refusal`, o nulo; acumulativo `spillAclRetryReturnedTimeouts` y `spillAclTimeoutMemoRefusals` cuentan publicaciones fallidas; acumulativo `spillCapacityRefusals` y `spillHeadroomEvictions` cuentan continuaciones rechazadas en el techo del derrame y continuaciones desalojadas para hacer espacio para una más nueva. Véase [Windows diagnósticos de derrames](/es/troubleshooting/windows-memory/) para la semántica local de procesos. Los errores crudos y los caminos nunca son devueltos. | — |
| `POST /api/system/restart` | Iniciar un reinicio del proceso consciente de drenaje sin quitar la inyección del cliente; opcional JSON `drainGraceMs` acorta explícitamente la gracia predeterminada de 60s | Devuelve 202; las llamadas repetidas informan de la gracia existente; 400 cuerpo inválido o gracia |
| `POST /api/stop` | Detenga el servicio, restaure el Codex nativo, elimine la inyección administrada Grok y drene el proxy | 409 conflicto de propiedad del servicio; 409 `respawnable_service` cuando un contenedor Windows Task Scheduler podría reenviar el proxy y el llamante no es `ocx stop` (no se cambia nada); 409 `self_unload_service` cuando este proxy se está ejecutando como el servicio instalado launchd / systemd, porque detener el administrador desde dentro terminaría el proceso antes de que se restaure el Codex nativo - ejecute `ocx stop` en su lugar (no se cambia nada); 409 cuando el administrador instalado se niega a detenerse; 409 `service_state_unknown` cuando no se puede leer el estado del Programador de tareas (no se cambia nada; reparar la consulta y volver a intentarlo), o cuando la parada verificada del servicio en Windows no termina dentro del límite de la ruta (6 s; 4 s para un envoltorio restante de una tarea eliminada). En Windows, una solicitud de `ocx stop` cuyo recibo registra que la CLI ya realizó la parada verificada no la repite |
| `GET /api/system/codex-app-server` | Informe si los servidores de aplicaciones Codex en ejecución son anteriores al catálogo actual del modelo | — |
| `POST /api/system/codex-restart` | Actualiza el catálogo y después reinicia los app-servers de Codex. Si Codex Desktop está abierto, intenta reiniciarlo para recargar el selector; los campos de `desktopApp` informan si se rechazó el reinicio, quedaron procesos activos o falló el relanzamiento. Aunque Desktop haya iniciado después de la fecha del catálogo, `desktopApp.pickerState: "unknown"` indica que no se puede confirmar qué enlace `model_catalog_json` cargó: una sincronización anterior pudo cambiar el enlace de un catálogo ya existente. Si Desktop no es más reciente que el catálogo, o esta solicitud cambió su enlace, el estado es `stale`. Si está cerrado, devuelve `desktopApp.reason: "no_targets"`; `pickerState` puede ser `not_running` o `stale` si esta solicitud cambió el enlace. Si el proxy se ejecuta dentro de Codex App, se rechaza el reinicio de Desktop en lugar de delegarlo. | Devuelve 200 con `code: partially_stopped` si algún proceso sigue activo. |

<a id="codex-authentication-delegation"></a>

### Delegación de autenticación Codex

`GET /api/settings` reporta el efectivo `codexAccountPickerEnabled` booleano. Un `PUT` que contiene ese booleano estricto inicializa los selectores de cuenta seguros para la privacidad al habilitar un mapa vacío, conserva las etiquetas de selector existentes al deshabilitar o volver a habilitar, persiste primero y luego solicita una convergencia de catálogo limitada solo cuando cambia la visibilidad efectiva del selector. La respuesta exitosa incluye `catalogRefreshPending`: `false` significa que la confirmación del catálogo se completó (o no se necesitó actualización), mientras que `true` significa que se guardó la configuración, pero `POST /api/sync` se debe usar para volver a intentar la actualización del catálogo. La persistencia o el fallo de asignación de selector devuelve la configuración en memoria y no ejecuta la convergencia.

El despachador de administración raíz delega cada solicitud `/api/codex-auth/*` al administrador de cuentas Codex. Sus rutas son:

| Método y ruta | Finalidad | Errores notables |
| --- | --- | --- |
| `GET, DELETE /api/codex-auth/accounts` | Listar/actualizar o eliminar cuentas Codex. DELETE → `catalogRefreshPending` | 400 (DELETE) |
| `PUT /api/codex-auth/accounts/alias` | Establecer o borrar un alias de cuenta | 400 cuenta/alias inválidas |
| `PUT /api/codex-auth/accounts/pause` | Pausa o reanuda manualmente una cuenta y sus entradas principales/de grupo coincidentes existentes; devuelve `affectedAccountIds` | 400 cuenta/estado no válido; 404 Cuenta perdida 503 identidad principal ocupada o ilegible |
| `PUT /api/codex-auth/accounts/pause-exhausted` | Pausa las cuentas cuya cuota se ha agotado | Los fallos de bloqueo de mutación se convierten en 503 |
| `PUT /api/codex-auth/accounts/credits` | Permitir o dejar de gastar ChatGPT créditos después del límite de uso. Cuerpo `{ id, creditsAfterLimit }` para una cuenta, incluyendo `__main__`: true agrega el id a `creditCodexAccountIds`, false lo elimina. Cuerpo `{ all }` para el conmutador global: listas verdaderas `__main__` y cada cuenta de grupo, false borra la lista. Se aplica a la siguiente selección. | 400 ID no válido o valor no booleano; 404 falta la cuenta |
| `PUT /api/settings` con `codexQuotaAutoRefresh: { id, window, enabled }` | Habilitar o deshabilitar la activación automática de ventana de 5 horas o semanal para una cuenta | 400 id/ventana/estado no válidos; 404 Cuenta perdida 409 Ventana no disponible |
| `POST /api/codex-auth/accounts/clear-cooldown` | Borrar el tiempo de reutilización en tiempo de ejecución para una cuenta o todas las cuentas | 400 ID no válido |
| `GET, PUT /api/codex-auth/active` | Leer o seleccionar la cuenta activa | 400 cuenta inválida o faltante; 409 conflicto pausado/fila de legado o `account_selection_unavailable` |
| `PUT /api/codex-auth/auto-switch` | Establezca el umbral de cuota global con `{ threshold }`, o una anulación de cuenta con `{ id, threshold }`; `null` restaura la herencia global, y `__main__` selecciona el inicio de sesión del escritorio | 400 identificación inválida/umbral; 404 falta la cuenta |
| `GET /api/codex-auth/preserve-signed-in` | Lea la política, actual `affectedAccountIds`, `identityKnown`, `nextAccountId`, `nextUsesSignedInQuota` (próxima opción real, incluso cuando está desactivado), `pinnedAccountId`, `bindings`, `priorityFailbackEnabled` y `fallbackConsumesSignedInQuota` | 503 perfil nativo ocupado/ilegible |
| `PUT /api/codex-auth/preserve-signed-in` | Estricto `{ enabled: boolean, applyToBound?: boolean }`; explícito `applyToBound: true` requiere habilitado, libera fijaciones afectadas/pin para la próxima solicitud; informes `releasedPin` | 400 cuerpos inválidos; 503 perfil nativo ocupado/ilegible |
| `GET /api/codex-auth/low-quota-events?limit=20` | Lea solo los últimos eventos de registro/aviso y pausa-guardar de 0-100 cuotas bajas de este servidor (por defecto 20); incluye el ID de cuenta y el estado (`logged` para la alerta de solo registro predeterminada o un host sin un notificador compatible); `delivered` cuando el notificador del sistema operativo aceptado aceptó la notificación; `failed` cuando falló o se agotó el tiempo; `cancelled` cuando su episodio terminó primero; `succeeded` para una reserva de pausa completada) | 400 límite no válido; se requiere autenticación de administración |
| `GET /api/codex-auth/reset-credits` | Consulta los créditos de una cuenta. Añade `confirmAccount=1` para solicitar un `accountReceipt` opaco correspondiente a ese inventario. `sessionCanSpend` indica si la sesión que hizo esta lectura también puede consumir un crédito. | 400 si falta el ID de cuenta; se propagan los errores del servicio de origen; 500 si falla la consulta |
| `POST /api/codex-auth/reset-credits/consume` | Consume un crédito de reinicio elegible; el servidor elige cuál. Opcional `operationId` (UUIDv4) hace que la redención sea idempotente: el mismo id reproduce un resultado duradero en lugar de gastar un segundo crédito. Requiere una sesión activa del panel. | 403 `session_required`; 400 identificación de cuenta faltante o inválida `operationId`; 409 `identity_mismatch` cuando el id pertenece a otra cuenta; 409 `target_mismatch` o `target_conflict` (ver abajo); paso de estado ascendente; 503 `server_busy`, `capacity`, o `unavailable`; 500 consumen fracaso |
| `POST /api/codex-auth/reset-credits/consume-selected` | Consume el crédito indicado por el `creditId` obligatorio, con el `operationId` UUIDv4 obligatorio para los reintentos. Requiere una sesión activa del panel. | 403 `session_required`; 400 identificación de cuenta faltante, `creditId` u `operationId` ausente o inválido; 409 `target_mismatch` o `target_conflict` (ver abajo); un servidor anterior a esta ruta responde 404 y no gasta nada; otros fallos como en `/consume` |
| `POST /api/codex-auth/reset-credits/consume-confirmed` | Confirma la cuenta consultada. Envía `{ accountId, accountReceipt }` para que el servidor elija el crédito o añade tanto `creditId` como `operationId` para canjear el crédito seleccionado. Requiere una sesión activa del panel. | 403 `session_required`; 409 `account_changed` si el servidor ya no puede confirmar la cuenta; los demás fallos son los indicados arriba |
| `POST /api/codex-auth/login` | Iniciar inicio de sesión o reautenticación Codex | 400 solicitudes no válidas; estados de inicio de sesión conflictivos/ocupados |
| `POST /api/codex-auth/login/code` | Envíe un código manual para un flujo de inicio de sesión Codex | 400 flujo/código no válido |
| `POST /api/codex-auth/login/cancel` | Cancele solo el inicio de sesión pendiente Codex identificado por `{ "flowId": "..." }` | 400 ID de flujo faltante, desconocido o no pendiente |
| `GET /api/codex-auth/login-status` | Sondear un flujo o estado de inicio de sesión de la cuenta. Un flujo de cuenta nueva completado incluye `catalogRefreshPending: true` solo cuando se necesita recuperación. | Informe de flujos desconocidos `expired`; no hay informes de flujo activo `idle` |

`PUT /api/codex-auth/active` requiere `{ "accountId": "<id>" }` o un `{ "accountId": null }` explícito para borrar la selección. La reselección de la cuenta actual es una selección explícita incluso si otro proceso cambió la cuenta guardada. El servidor conserva la configuración guardada no relacionada y rechaza los objetivos eliminados o pausados desde que se cargó el panel de control. Una configuración guardada no disponible o no válida deja sin cambios la selección en vivo y la afinidad anteriores; vuelve a cargar los ajustes antes de volver a intentarlo. Una respuesta exitosa describe la selección comprometida. Las reglas de cuota y conmutación por error existentes aún pueden liberar un pin; `pinDrained` reporta una razón de drenaje actualmente conocida.

Para el consumo de crédito de reposición, se suministra un `operationId` diferente mientras que la misma cuenta física tiene una operación inconclusa que se une a esa operación como un alias. Su reintento utiliza el ID de solicitud de flujo ascendente original y registra el resultado bajo esa misma identidad, por lo que las solicitudes posteriores con el ID original o un alias conocido reproducen el resultado almacenado sin otra solicitud de consumo. Una identificación nunca antes vista proporcionada después de la liquidación inicia un nuevo canje explícito; los clientes que reintententan una acción existente deben mantener su identificación.

Si cambias de servidor en el panel antes de confirmar, vuelve a abrir el selector de créditos en el servidor deseado y revisa la cuenta y el crédito. Si el relé no puede verificar el servidor, actualiza el relé o abre el panel directamente en el servidor deseado.

El panel comprueba que el comprobante del inventario corresponde a la cuenta mostrada y lo envía al mismo servidor al confirmar. Si falta la identidad o no coincide, el canje queda bloqueado. Si la cuenta cambia después de abrir el selector, el panel actualiza la lista de cuentas al recibir `account_changed`. Vuelve a abrir el selector para revisar el inventario de esa cuenta. Los servidores antiguos pueden necesitar una actualización. El comprobante solo se usa en la conexión de administración.

Si una solicitud anterior sigue pendiente y el panel no puede verificar su servidor o cuenta original, [consulta el resultado registrado](#consultar-un-canje-anterior).

`creditId` y `operationId` son independientes: `creditId` elige qué crédito se gasta,
`operationId` identifica los reintentos, y ninguno sustituye al otro. Envía un crédito elegido
a `/consume-confirmed` con el comprobante de cuenta o a `/consume-selected` si usas la API de selección anterior. Un servidor anterior a esas rutas ignora `creditId` en
`/consume` y gasta un crédito elegido por él. Los clientes no deben reintentar un 404 de
`/consume-selected` en `/consume`.

Un `operationId` queda ligado al destino con el que se envió por primera vez: un `creditId` elegido o
la elección del servidor en `/consume`. Reutilizarlo para otro crédito, o para un consumo genérico,
devuelve 409 `target_mismatch`. Mientras una operación anterior de la misma cuenta siga sin resolver,
un `operationId` nuevo para otro destino devuelve 409 `target_conflict` en lugar de unirse como alias.
Una solicitud a `/consume` sin `operationId` también devuelve 409 `target_conflict` mientras haya sin resolver
una operación de crédito elegido en esa cuenta, porque no tiene ningún ID con el que recuperar el intento anterior.
En todos estos casos no se gasta nada y ni el resultado registrado ni el ID de la operación anterior responden
a la nueva solicitud. Para terminar el intento anterior, reinténtalo con su `operationId` original en su
ruta y destino originales; no cambies a un consumo genérico.

Antes de volver a una versión sin selección de crédito, comprueba en el servidor original el resultado de los canjes pendientes. Las versiones anteriores no consultan el registro para los canjes genéricos.

El diálogo **Reset Credits** del panel ordena los créditos por vencimiento, primero el más próximo, con
los créditos sin vencimiento al final, y preselecciona el primero apto. Si el inventario verificado no incluye IDs de crédito, el diálogo confirma un crédito elegido por el servidor mediante `/consume-confirmed`.
Un token de administrador permite consultar los créditos con `ocx account reset-credits main --json`, pero no autoriza ninguna de las tres operaciones POST de canje.
Conserva el mismo UUIDv4 y el mismo ID de crédito al reintentar un resultado incierto.

Los créditos de reinicio de Codex, las concesiones de reinicio de Claude y los cupones de reinicio de Grok
muestran su vencimiento de la misma forma en el panel. Una cuenta atrás en vivo indica el tiempo restante
con un máximo de dos unidades y cuenta los segundos en el último minuto. Una vez vencido, la línea
muestra la fecha en la que caducó.

Después de un manual confirmado `reset`, OpenCodex comprueba el uso nuevo para esa misma cuenta y puede conciliar su tiempo de reutilización derivado del reinicio compartido preexistente elegible de inmediato. Las cuentas en pausa, las cuentas que requieren reautenticación y los tiempos de reutilización que ya son propiedad de una sonda en vuelo permanecen excluidas de esta recuperación; se conservan sus tiempos de reutilización. El uso comenzó antes del restablecimiento, el uso incompleto o agotado, una cuenta cambiada y un fallo de cuota más reciente no califican. Las respuestas de uso de cuenta principal más antiguas no pueden reemplazar una observación publicada más reciente. Si el uso necesita actualización de credenciales, la recuperación requiere el linaje confirmado de esa actualización; una credencial reemplazada externamente no califica simplemente porque pertenece a la misma cuenta. Se conservan `Retry-After` explícitos, los tiempos de reutilización de reserva, los ajustes de pausa, los pines y la cuenta seleccionada. `already_redeemed` y la repetición duradera no prueban un nuevo restablecimiento y no obtienen este comportamiento de recuperación.

Una actualización de uso fallido o ocupado después de un `reset` o `already_redeemed` confirmado no convierte el consumo completado en un error: la respuesta sigue siendo HTTP 200 con su consumo `code`, omitiendo `remaining` cuando no se obtuvo un recuento fresco. Esta respuesta confirma el resultado de consumo, no que la cuenta ahora esté enrutable. Actualizar el uso para comprobar la disponibilidad; no consuma otro crédito para reintentar una actualización de uso fallido.

Si se guarda una nueva fila de configuración de cuenta pero la configuración de credenciales no puede finalizar, OAuth `login-status` informa `status: "error"` con `code: "codex_credential_persistence_failed"`, `accountId`, `needsReauth: true` y `catalogRefreshPending: true` opcional; los detalles del error de almacenamiento no están expuestos. La fila de la cuenta permanece guardada: vuelva a autenticarla o eliminarla antes de volver a intentar la creación de la cuenta.

Tiempos de espera de bloqueo de escritura de configuración o actualización de credenciales bajo esta declaración de familia delegada HTTP 503 con código `CONFIG_MUTATION_LOCK_UNAVAILABLE`. Los clientes deben volver a intentarlo en breve en lugar de tratar esa respuesta como un fracaso permanente de la cuenta.

Creación y eliminación de credenciales/configuración de confirmación de cuenta antes de la convergencia del catálogo. Un intento de catálogo fallido o diferido nunca hace retroceder la mutación de la cuenta duradera y nunca refleja los detalles internos del proveedor, la cuenta, la ruta o la credencial; los clientes reciben solo el booleano de finalización. La eliminación de una cuenta conserva su enlace selector para rutas exactas fallan cerrado mientras la cuenta está ausente y el mismo selector se restaura si se agrega esa cuenta id nuevo.

#### Consultar un canje anterior

El cuadro de recuperación muestra el `operationId` y el `creditId` guardados. Mantén abierta esa pestaña. En la máquina que recibió la solicitud original, identifica el directorio `OPENCODEX_HOME` de ese proceso (por defecto, `.opencodex` en el directorio personal del usuario del servicio). Abre el registro existente con la CLI de SQLite en modo de solo lectura, sustituyendo la ruta del ejemplo por la ruta absoluta real:

```sh
sqlite3 -readonly "/path/to/config-mutation.sqlite"
```

En la consola de SQLite, sustituye `OPERATION_UUID` por el `operationId` que muestra el panel. La consulta funciona con el UUID original y con sus alias registrados. Solo requiere el ID de operación.

```sql
SELECT coalesce((
  SELECT terminal_code FROM reset_credit_manual_operation_ids
  WHERE operation_id = 'OPERATION_UUID'
), 'unknown') AS outcome;
```

`reset` indica que se completó el restablecimiento. `already_redeemed` indica que el crédito ya se había canjeado. `nothing_to_reset` y `no_credit` indican que el intento se detuvo. Una vez conocido el resultado definitivo, abre el panel del servidor original en una pestaña nueva y revisa la cuenta y los créditos actuales antes de iniciar otro canje.

Si obtienes `unknown`, falta la base de datos o la tabla, se produce un error de lectura o no puedes identificar el servidor original, el resultado sigue siendo incierto. Conserva la solicitud pendiente y evita enviar otro canje. Una variación en el saldo de créditos no permite saber qué ocurrió con esta operación.

<a id="desktop-authorization"></a>

## Autorización de Desktop

Las mutaciones de compatibilidad de Desktop requieren una concesión de un solo uso destinada a Desktop además de una sesión local actual del panel. En el equipo del proxy ejecuta `ocx gui pair --desktop --origin <dashboard-origin>` con el origen loopback exacto del panel y envía allí el código. Un código ordinario de `ocx gui pair` o una sesión ya emparejada no proporciona alcance Desktop. Una sesión loopback actual emitida automáticamente puede recibir este alcance tras un intercambio válido; no necesita convertirse en una sesión emparejada por el operador.

`POST /api/codex/desktop-compatibility/authorization` acepta exactamente `{ "grant": "<code>" }` y, si tiene éxito, devuelve HTTP 200 con `{ "ok": true, "authorized": true }`. Añade alcance a la sesión existente del navegador sin emitir ni reemplazar sus credenciales. Un JSON o cuerpo mal formado devuelve 400; un intercambio rechazado devuelve 403 `desktop_authorization_required`. La concesión debe estar sin usar, vigente, destinada a Desktop y vinculada a este origen local independiente. Los tokens de administración sin procesar, las sesiones de administrador recordadas y los contextos Hub y de cliente conectado no pueden intercambiarla. En el equipo del proxy, una ventana privada separada del navegador en el mismo origen local apto puede obtener una nueva sesión loopback y canjear una nueva concesión.

El panel llama después a `GET /api/codex/desktop-compatibility/authorization`. Tras la admisión común de administración, esta lectura devuelve HTTP 200 con `{ "ok": true, "supported": boolean, "authorized": boolean, "rememberedSession": boolean }`, incluso cuando falta el alcance Desktop (`authorized: false`) o el contexto no está admitido (`supported: false`, `authorized: false`). Las credenciales de administración ausentes o caducadas aún pueden fallar en el límite común de autenticación; GET no lo omite ni devuelve el error específico de ruta `desktop_authorization_required`.

El alcance Desktop dura como máximo cinco minutos y no más que la sesión actual. No se renueva automáticamente, no establece un emparejamiento general ni cambia los permisos de Remote Link o divulgación de claves de datos. El panel verifica el alcance, actualiza el estado del certificado y del entorno de ejecución y la revisión de configuración de inicio, y requiere una nueva acción y consentimiento. La autorización nunca repite una mutación anterior. Los POST de certificado, entorno de ejecución y configuración vuelven a comprobar el alcance y devuelven 403 `desktop_authorization_required` si no está disponible.

<a id="windows-compatibility-certificate-setup"></a>

## Configuración del certificado de compatibilidad Windows

`GET /api/codex/desktop-compatibility/certificate` devuelve el estado del certificado público: soporte, estado, huella digital, caducidad, aviso de renovación, observación de confianza y cualquier operación activa. La respuesta también informa `mutationAuthorized` para la sesión y entrada actuales; es una orientación de solo lectura y cada mutación comprueba de nuevo la autorización. Nunca genera una clave, descifra material privado o registra la confianza del sistema operativo. La confianza del certificado por sí sola no significa que se esté ejecutando un relé de compatibilidad o que se haya verificado la clave privada en este proceso.

POST acepta `action: "prepare" | "trust" | "remove-trust" | "renew"` y `confirmed: true`. Las acciones de confianza también requieren la mayúscula exacta SHA-256 `fingerprint` devuelta por estado. Estas mutaciones requieren una sesión GUI actual con [autorización de Desktop](#desktop-authorization) desde una entrada loopback independiente confiable. Un token de administración o una sesión sin alcance Desktop recibe 403 `desktop_authorization_required`. Ninguna sesión puede hacer mutaciones antes de completar esta autorización adicional: una sesión loopback emitida automáticamente puede intercambiar la concesión, pero se rechaza aquí hasta consumirla, de modo que el consentimiento lo aporta la concesión y no el modo de emisión de la sesión. El intercambio rechaza una sesión recordada del panel antes de leer el cuerpo, ya que esa cookie acredita el token de administración duradero, no la presencia del operador en el equipo. Estas acciones están destinadas a una confirmación local, no a la inscripción desatendida de certificados.

Prepare almacena una autoridad restringida de 30 días con una clave privada protegida por DPAPI del usuario actual Windows. Las preparaciones posteriores lo reutilizan. Las acciones de confianza nunca crean un estado faltante ni reemplazan silenciosamente una raíz caducada. La eliminación se niega mientras Codex se está ejecutando o no se puede establecer la propiedad del proceso. La cancelación o la finalización incierta del comando del sistema operativo se comprueba contra el almacén de certificados real. El estado desconocido sigue siendo un error en lugar de autorizar un reintento automático. Las respuestas no contienen PEM, claves privadas, datos de cuenta o salida de subproceso.

La renovación requiere la huella digital actual y una aplicación Codex ausente. Verifica la eliminación de la confianza del certificado anterior antes de publicar un reemplazo cifrado validado. La eliminación rechazada o incierta conserva la identidad antigua. El reemplazo está preparado pero no es de confianza; regístrelo con una confirmación separada de `trust` utilizando su nueva huella digital. Un intento obsoleto no puede reemplazar la nueva identidad de nuevo. No se conserva ninguna cadena de copia de seguridad de certificado.

Esta configuración API no habilita un relé, cambia el inicio de sesión, altera el uso, reinicia Codex o instala un vigilante. La protección de CurrentUser no aísla los secretos de otros procesos que se ejecutan como el mismo usuario del sistema operativo.

<a id="experimental-windows-compatibility-runtime"></a>

## Experimental entorno de ejecución de compatibilidad Windows

`GET /api/codex/desktop-compatibility/runtime` es una lectura de estado inerte. POST requiere una sesión GUI local actual con [autorización de Desktop](#desktop-authorization) —la sesión se rechaza hasta consumir una concesión destinada a Desktop— y `{ action, confirmed: true }`, donde la acción es `start`, `stop`, `observe`, `launch` o `apply`. Solo `apply` requiere adicionalmente `accountWideConsent: true`. El punto final es experimental. El panel de control lo expone bajo **Codex Set → Compatibilidad con equipos de escritorio**; el conmutador **Reanudar la observación cuando se inicia OpenCodex** guarda la preferencia opcional `desktopCompatibility.startOnProxyStart`. El modo cliente administrado OpenCodex no ofrece estos controles locales ni los envía al concentrador compartido.

Abre el panel en su origen loopback configurado y completa el [intercambio de concesión de Desktop](#desktop-authorization) con el comando del panel `ocx gui pair --desktop --origin "<dashboard-origin>"`. El código es una concesión para Desktop: añade alcance Desktop a la sesión actual del navegador durante un máximo de cinco minutos y no crea una sesión de emparejamiento general. Los controles permanecen desactivados hasta verificar ese alcance; ni la concesión ni su intercambio cambian la confianza del certificado, el estado del entorno ni la preferencia de inicio automático.

Start requiere un certificado de confianza ya preparado, un inicio de sesión basado en archivos nativos recién verificados ChatGPT y un paquete oficial de Codex de Microsoft Store para el usuario actual de Windows. Windows debe verificar el contenido firmado del paquete y confirmar que el archivo instalado `ChatGPT.exe` tiene una firma Authenticode válida de OpenAI. Si falla la comprobación o no está disponible, Start devuelve `build_unverified`. El servicio comienza en el modo Observar. HTTP / HTTPS y los proxys de salida SOCKS5 autenticados usan la misma selección explícita para HTTP, verificación de identidad y sockets actualizados. NO_PROXY es honrado; los fracasos nunca vuelven a intentarlo directamente. Una configuración no válida o no compatible devuelve `egress_proxy_invalid`. Start nunca registra un certificado o cambia el inicio de sesión. Launch rechaza una aplicación que ya está en ejecución. Antes de activar el paquete, comprueba su nombre completo verificado y el SHA-256 del ejecutable. Antes de confirmar el inicio, comprueba la imagen del proceso y el argumento de conexión. El inicio administrado usa un proceso asíncrono para que PAC y el relé sigan respondiendo durante la comprobación completa. Detener cancela ese proceso y espera su cierre antes de permitir otro inicio. Si la activación se rechaza o su resultado es indeterminado, OpenCodeX revoca la prueba para toda la cuenta e inicia la limpieza del servicio y de sus conexiones. El cierre se confirma solo cuando la limpieza termina correctamente. Esto también se aplica a un reinicio administrado de Codex y a una activación que falla después de que una actualización de la prueba cambiara la compilación verificada. Launch informa éxito solo para la revisión de compilación con la que empezó; una solicitud que verificó otra revisión recibe `build_unverified`. OpenCodeX deja intacto cualquier proceso cuyo PID devuelva la activación. Comprueba `runtime.phase`: si falla la limpieza, HTTP 409 incluye `cleanup-required`; vuelve a intentar Detener y confirma `off` antes de iniciar otra vez. Tras una limpieza correcta se puede iniciar directamente. Guarda los borradores, cierra cualquier ventana de Codex que siga abierta, inicia la observación y selecciona **Abrir Codex** para restablecer la conexión administrada. Después espera un nuevo agotamiento apto y confirma otra solicitud de Aplicar.

Los puertos PAC y CONNECT persisten después de la primera vinculación exitosa y se reutilizan en el reinicio. `connection_unavailable` significa fallo de enlace; `connection_invalid` o `connection_changed` significa que la identidad de punto final almacenada no podría aceptarse. Estos fallos nunca giran silenciosamente los puertos ni sobrescriben el registro de conexión existente. Reiniciar vuelve a Observar, no a Aplicar. `native_routing_unverified` significa que el enrutamiento raíz/perfil nativo no se puede emparejar con el oyente OpenCodex vinculado a este proceso. El estado de entorno de ejecución puede exponer `contextFailure` para esta condición o `build_unverified`. Estos estados desactivan la corrección de respuesta sin reclamar una reparación de la aplicación.

Una respuesta de estado también puede llevar `buildAssessment`, los metadatos públicos de la última comprobación de compilación completada: `assessedVersion` (la línea base que conserva la evidencia de aceptación nativa), `observedVersion`, `verified` y `completedAt`. Registra una observación pasada, no una lectura de instalación en vivo: un entorno de ejecución detenido, una actualización de la aplicación o una verificación pendiente o interrumpida pueden dejarla más antigua que el paquete instalado, y solo una verificación completa la reemplaza. `observedVersion` es nulo a menos que el descubrimiento coincida con la familia de paquetes evaluados y el punto de entrada; una compilación identificada mantiene su propia versión, y `verified` indica si el paquete superó su prueba oficial en `completedAt`, nunca lo que se instale más tarde. El campo está ausente hasta que el servicio crea su sonda durante el inicio. Es `null` solo cuando existe una sonda y no hay ninguna evaluación completada. Si existe una evaluación anterior, se conserva mientras la nueva sonda está pendiente y hasta que termina otra comprobación; leer el estado nunca inicia una comprobación.

Aplicar requiere una instantánea de agotamiento elegible observada recientemente y dura como máximo tres minutos en la capa de respuesta. Cambia dos banderas de puerta de cuenta-UI, no porcentajes de uso, créditos, restricciones de gasto o límites de servidor. La respuesta de uso no identifica el modelo seleccionado: esta prueba no puede prometer un efecto limitado a modelos externos. Una activación aceptada o una respuesta producida no prueba que la aplicación haya aceptado la nueva instantánea o habilitado su compositor. Un registro de uso original disponible o protegido devuelve el controlador a Observar e invalida las correcciones pendientes. El agotamiento posterior requiere otra solicitud de aplicación explícita. El enrutamiento raíz/proveedor/retroceso modificado invalida el contexto de observación del entorno de ejecución hasta que se detiene/inicia; revertir esa configuración no la reactiva.

Observar desactiva la corrección y actualiza solo los flujos de uso validados. Stop cierra los oyentes y las conexiones de este entorno de ejecución; el PAC incluye `DIRECT` de reserva. El certificado permanece instalado para su reutilización. Detenga el entorno de ejecución y cierre Codex antes de eliminar la confianza o renovar el certificado. Informes de limpieza fallidos `cleanup-required`; no afirma que el entorno de ejecución esté apagado. El inicio de sesión del sistema operativo, la configuración del proxy del sistema y los archivos de aplicación no se modifican con estos comandos de entorno de ejecución.

El punto final de configuración independiente devuelve `{ startOnProxyStart, routedProviderUnlock, revision }`. POST requiere `{ startOnProxyStart: boolean, revision, confirmed: true }`, con un `routedProviderUnlock: boolean` opcional que se deja sin cambios cuando se omite, de una sesión GUI actual con [autorización de Desktop](#desktop-authorization) en una entrada loopback independiente confiable; una sesión sin alcance Desktop recibe 403 `desktop_authorization_required`. Una revisión obsoleta rechaza la escritura; una actualización válida conserva los campos de configuración no relacionados y verifica el resultado persistente. Esta preferencia afecta el siguiente inicio proxy, nunca el estado actual en entorno de ejecución, el inicio de la aplicación o una prueba de Aplicar. Una respuesta incierta debe ser seguida por GET, no un intento automático de POST. La configuración no válida o faltante se conserva en lugar de recrearse.

<a id="choosing-a-client"></a>

## Elegir un cliente

Para la administración ordinaria, el [Panel de control web](/es/guides/web-dashboard/) ofrece el flujo de trabajo guiado más seguro. Para hosts sin cabeza y automatización, use los comandos correspondientes `ocx`: llaman a esto mismo en vivo API y devuelven un resultado distinto de cero cuando el proxy es inalcanzable o la operación falla. Direct HTTP es más útil para integraciones que necesitan los contratos de punto final exactos anteriores.

<a id="remote-sessions-and-data-key-rotation"></a>

## Sesiones remotas y rotación de datos

`POST /api/keys/rotate {id}` inicia una superposición de diez minutos y devuelve el nuevo secreto de datos una vez. `POST /api/keys/rotate/commit {id,rotationId}` lo compromete; `DELETE /api/keys/rotate {id,rotationId}` lo aborta. Todos requieren autenticación de administración; las claves de datos no pueden llamarlos. `POST /api/session/logout` requiere el `gui-session` actual, que coincida con Origin y CSRF. Un token de administración recibe 403 y nunca puede acuñar o intercambiar en una sesión de consentimiento.

<a id="anthropic-account-usage-threshold"></a>

## Umbral de uso de la cuenta Anthropic

`PUT /api/oauth/accounts/auto-switch`

Anthropic OAuth solamente; `{ provider: "anthropic", accountId, threshold }` acepta el número entero 0-100 o nulo para heredar. El umbral faltante no es válido. La anulación almacenada sobrevive al reinicio y se elimina con la cuenta.

Los DTO de la lista de cuentas incluyen `autoSwitchThresholdOverride` (entero/nulo), `autoSwitchThreshold` (por defecto del grupo) y `effectiveAutoSwitchThreshold`. 0 deshabilita solo la conmutación basada en el uso; nunca deshabilita la pausa o la recuperación 429.

HTTP: 400 inválido/no soportado; 404 Cuenta perdida `oauth_mutation_busy` en la contención de bloqueo.

<a id="anthropic-account-selection-order"></a>

## Orden de selección de cuentas de Anthropic

`PUT /api/oauth/accounts/priority`

Solo OAuth de Anthropic; `{ provider: "anthropic", accountId, priority }` acepta un entero de -100 a 100 (un valor más alto se usa antes) o null para volver al valor predeterminado 0. Es el mismo contrato de valores que `PUT /api/codex-auth/accounts/priority`. La respuesta es `{ ok, provider, accountId, priority }` con el valor almacenado. El orden sobrevive al reinicio y se elimina con la cuenta.

Los DTO de la lista de cuentas incluyen el `priority` normalizado. Una sesión nueva o una recuperación usa el nivel de orden más alto que aún tenga una cuenta por debajo de su umbral de uso; la estrategia del grupo elige dentro de ese nivel. Las sesiones ya vinculadas a una cuenta, una selección manual, una ruta de modelo estricta y un grupo desactivado no se ven afectados.

HTTP: 400 no válido o no compatible; 404 cuenta inexistente.

<a id="forced-claude-code-subagent-model"></a>

### Modelo de subagente forzado Claude Code

La página Subagentes ofrece **Forzar un modelo para todos los subagentes**, una opción **desactivada de forma predeterminada**. Selecciona un identificador disponible en la lista, como `combo/tev-auto`, y después activa la opción. Primero se ofrece la lista de modelos; las entradas guardadas que ya no estén disponibles no se pueden usar como destino forzado.

`ocx agent subagents force combo/tev-auto` conjuntos `claudeCode.subagentModelForce`; `ocx agent subagents force -` lo aclara. `ocx agent status` informa de la configuración. `GET /api/subagent-models` devuelve `force`, `forceAvailable` y `forceStatus`; `PUT` acepta `{ "force": "combo/tev-auto" }` o `{ "force": null }` sin cambiar la lista. Omitir `force` lo deja sin cambios. Los objetivos inválidos o no expuestos son rechazados en la escritura; los objetivos obsoletos son reportados y omitidos en el lanzamiento.

Esto tiene efecto en el **siguiente inicio enrutado de `ocx claude`**, inyectando `CLAUDE_CODE_SUBAGENT_MODEL` como un alias proxy explícito (con `[1m]` solo para una ventana autorizada de un millón de tokens; los objetivos nativos Claude usan un alias nativo reversible) y `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1`. Cada variable no vacía exportada por el shell gana independientemente. Los lanzamientos nativos no inyectan ninguna variable; el plano `claude` no se ve afectado. No hay archivos de plugin o `settings.json` se modifican por esta configuración.

Claude Code **2.1.257 o más reciente** es necesario para la fuerza. Los argumentos de modelo de complemento y agentes incorporados (incluyendo Explorar/Planear) y por llamada se anulan. Las bifurcaciones y las habilidades de subagente con `model: inherit` mantienen el modelo de conversación principal. El bucle principal y los sidecars de pequeño-rápido no se ven afectados. Los archivos de la lista existentes permanecen disponibles.

El panel de control advierte sobre versiones antiguas o desconocidas de CLI, objetivos no disponibles y cualquiera de las variables ya presentes en `settings.json` → `env` (que anula env de lanzamiento). La detección es de solo lectura y local en el servidor: no puede inspeccionar otro shell de lanzamiento, otra máquina o la configuración local del proyecto. Un resultado desconocido no es prueba de apoyo a la fuerza.

### Herramientas por modelo y recuperación de afinidad

`responsesCustomTools` admite booleano o null para heredar del proveedor. El dashboard no tiene un control para este eje: Restaurar borra contexto, modalidades y razonamiento, pero lo conserva. Bórralo con `responsesCustomTools: null` o `ocx models set <provider/model> --reset`, que restablece todos los ejes. En false, la compactación Responses nativa también rebaja el historial de herramientas custom; si no puede representarlo de forma segura, devuelve HTTP 400 con `invalid_request_error` antes de enviar al proveedor.

El dashboard conserva la advertencia de reset de afinidad no confirmado aunque desaparezca la cuenta guardada. Si la carga falla o la cuenta sigue pausada o bloqueada por reautenticación, conserva el reintento con su resultado. Una lista cargada que confirma ausencia permite usar el endpoint de reset de proveedor y solo borra la advertencia tras confirmar éxito. Elimina todos los vínculos, incluidos los creados tras el primer fallo, sin seleccionar ni reanudar cuentas y con lista vacía. Una eliminación con reset pendiente envía `retryAffinityReset=true`; un fallo devuelve 503 con `affinity_reset_not_persisted`, `deletionCommitted: true` y `retryable: true`: la cuenta ya se eliminó; reintenta el reset, no la eliminación. Una eliminación normal conserva afinidad de cuentas supervivientes. La limpieza solo se admite en instancias Anthropic OAuth registradas y mantiene las comprobaciones de autenticación y origen.

### Cuentas de Claude Code

Estas rutas gestionan el grupo de cuentas del proveedor `claude-cli`. Consulta [Varias cuentas de Claude](/es/guides/api-key-catalog/#varias-cuentas-de-claude) para ver cómo funciona el grupo. Solo responden a solicitudes hechas en el equipo que ejecuta OpenCodex. Las demás reciben 403 `local_only`. Las direcciones de correo de las respuestas aparecen enmascaradas salvo que `privacy.maskEmails` sea `false`.

| Método y ruta | Propósito | Errores destacados |
| --- | --- | --- |
| `GET /api/claude-cli/accounts` | Lista los perfiles con su identidad, última cuota registrada y enfriamientos, además de la cuenta seleccionada y los ajustes del grupo | — |
| `POST /api/claude-cli/accounts` | Ejecuta una `action`: `add` (`name` y `label` opcionales; responde 201 con `created` y `loginCommand`), `select`, `delete`, `refresh-quota` o `settings` | 400 `invalid_request`; 404 `unknown_profile`; 409 `profile_exists`, `profile_in_use`, `profile_pinned`, `keychain_cleanup_failed` |
| `DELETE /api/claude-cli/accounts?name=...` | Elimina un perfil con nombre y su inicio de sesión. El perfil `default` no se puede eliminar | 400 `invalid_request`; 409 `profile_in_use`, `profile_pinned`, `keychain_cleanup_failed` |
| `PUT /api/claude-cli/accounts/settings` | Cambia `strategy`, `delegationMode`, `autoQuotaProbe` o `profileLabels` (un mapa de nombre de perfil a etiqueta, o `null` para borrarla) | 400 `invalid_strategy`, `invalid_delegation_mode`, `invalid_auto_quota_probe`, `invalid_profile_labels`, `invalid_profile_name`; 409 `profile_in_use` |
| `POST /api/claude-cli/accounts/refresh-quota` | Lee la identidad y la cuota de un `name`, o de todos los perfiles si no se indica. No envía ninguna solicitud a un modelo | 404 `unknown_profile` |

### Cuota observada de Claude CLI

Para el adaptador `claude-cli`, el informe es la última observación de suscripción guardada, `observed: true`, solo de la cuenta con sesión en Claude Code; no es un sondeo activo. `refresh=1` relee la identidad local y esa instantánea sin iniciar la CLI ni contactar Anthropic, aunque otros proveedores pueden hacer sus sondeos habituales. La fila aparece cuando una comprobación de uso registra ventanas de cuota. Salir o cambiar cuenta la borra al instante con refresh y en hasta un minuto con caché normal. Una nueva observación, incluso sin ventanas, reemplaza la anterior en la siguiente lectura. Las lecturas pasivas usan lo ya registrado, sin resolver credenciales ni sondear. `GET /api/quota-pool` no relee la sesión: puede conservar la cuenta anterior hasta otra lectura de dashboard o un turno Claude; tras reiniciar no muestra fila hasta esa lectura.

Un listener público enlazado a un alias de loopback IPv4 (por ejemplo, `127.0.0.2`) acepta un token de administrador para la gestión local de Link cuando el par TCP también está en `127.0.0.0/8`. Las cabeceras de reenvío reconocidas y los pares proxy configurados descalifican esta vía de alias. Un relé en el mismo host que no aporta ninguno de los dos es indistinguible de un cliente local. Los listeners de alias siguen exigiendo credenciales del plano de datos, y el emparejamiento de escritorio y las sesiones de la GUI mantienen sus reglas actuales.
