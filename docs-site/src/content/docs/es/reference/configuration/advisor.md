---
title: "Advisor"
description: "Consulta independiente a un modelo experto, con políticas manuales, previas a la tarea o adaptativas basadas en evidencia."
---

El asesor es un modelo experto independiente que revisa la tarea del modelo principal y devuelve recomendaciones. OpenCodex controla toda la consulta: el proxy incorpora una herramienta sintética `advisor` al turno, la ejecuta mediante el enrutamiento habitual y entrega las recomendaciones al modelo principal para que continúe. Este no delega, no crea subagentes ni maneja credenciales del proveedor para consultar al asesor.

Es distinto de los [subagentes](/es/reference/configuration/agents/), que el modelo principal inicia mediante las herramientas de colaboración de Codex. Para agentes enrutados, el asesor es un sidecar del proxy que el cliente no ve como herramienta; también puede asesorar a un modelo que nunca cree subagentes.

<a id="question-only-mode"></a>

<a id="external-clients-and-full-context"></a>

## Clientes externos y contexto completo

`ocx advisor mcp` admite `initialize` con MCP `2024-10-07`, `2024-11-05`, `2025-03-26`, `2025-06-18` y `2025-11-25`, y `server/discover` con MCP `2026-07-28`. El descubrimiento y el listado de herramientas no inician ninguna consulta.
La aplicación cliente decide si reutiliza un proceso entre chats. La compatibilidad con el protocolo por sí sola no garantiza la reutilización ni un proceso independiente para cada proyecto o cuenta.
Al cerrarse, el proceso deja de esperar las respuestas a las llamadas MCP y da hasta un segundo para entregar los últimos mensajes.
Si se agota ese plazo, el comando devuelve el código 1 o conserva el código de error anterior.
Sigue leyendo la salida hasta que se cierre el proceso. Si recibiste un `consultationId`, consulta el estado con ese mismo identificador.
Si se perdió la respuesta antes de recibirlo, ni la CLI ni MCP pueden recuperarlo a partir del identificador de la tarea o la actividad.
No vuelvas a enviar la pregunta automáticamente. El proveedor puede completar la consulta original después del cierre y una nueva solicitud puede volver a consumir parte del presupuesto.

`autoMountMcp` está desactivado por defecto. Actívalo con `ocx advisor set --auto-mount-mcp on` para seguir rutas compatibles, o elige clientes con `--mcp-clients <ids>`. `auto` borra la lista explícita y `none` no selecciona clientes. Los clientes externos pueden usar `consult_advisor` mediante `ocx advisor mcp`, o `ocx advisor consult --question "..."` y consultar el resultado con `ocx advisor consult --consultation-id <id>`. Se exige consentimiento vigente.

El servidor MCP independiente resuelve un `OPENCODEX_HOME` relativo a partir de su directorio de inicio. Si la preparación de Advisor agota el tiempo antes de enviar una pregunta nueva, la herramienta indica que no se envió ninguna solicitud y puedes reintentarlo. Para una consulta existente, repite la consulta del resultado con el mismo ID de consulta.

`context` comparte contexto limitado. `question-only` envía solo la pregunta y pausa las consultas automáticas. Para adjuntar una transcripción local que coincida, el operador debe usar el modo `full` e indicar `--task-id` en la CLI, o bien `sessionId`, `taskId` o una ruta permitida en `transcriptPath` en la API de administración. En MCP, los ID solo sirven para aplicar el límite de consultas adaptativas. En MCP, incluye el material pertinente en `question` en el modo `question-only` y en `context` en los modos `context` y `full`. El texto de la transcripción y los resultados de las herramientas pueden enviarse al proveedor del asesor si se encuentra la transcripción.

`timeoutMs` mide inactividad y los datos recibidos reinician el temporizador. El límite total es `max(4 × timeoutMs, 600000 ms)`; el valor predeterminado es 600000 ms y el máximo configurable es 1800000 ms.

### Codex nativo

Para registrar la herramienta, habilita el asesor, elige un modelo experto y concede el [consentimiento vigente para compartir contexto](#external-clients-and-full-context). En el equipo donde se ejecuta el proxy, abre **Asesor → Conexiones de clientes (MCP y recordatorios anti-olvido)**, selecciona **Codex** expresamente y guarda los cambios.

**Registrado** confirma que existe la entrada del servidor. Comprueba en Codex que el servidor esté habilitado y ofrezca `consult_advisor`, también si configuraste la entrada por tu cuenta. Cuando la herramienta esté disponible, Codex podrá usarla en un chat nativo de Responses y conservar su modelo de trabajo. Codex decide cuándo usar la herramienta y aplica sus propios permisos. Si bloquea una llamada, la consulta no llega al experto. El registro por sí solo no envía solicitudes al modelo ni activa la consulta previa del proxy en los turnos nativos.

El proceso auxiliar gestionado por OpenCodex se inicia en el directorio activo de Codex para todos los proyectos, incluso cuando `config.toml` es un enlace a un archivo en otro lugar. Para actualizar una entrada anterior gestionada por OpenCodex, espera a que terminen las consultas en curso. Desmarca **Codex** y guarda los cambios para quitar la entrada gestionada. Vuelve a marcar **Codex** y guarda los cambios para crearla de nuevo. El botón de guardar solo se activa cuando cambias algún ajuste.

**Antes de volver a una versión anterior de OpenCodex**, espera a que terminen las consultas, desmarca **Codex** y guarda los cambios mientras aún usas una versión compatible con el registro de Codex. Resuelve los errores de sincronización MCP. Revisa `config.toml` en todos los directorios de Codex que hayas usado, incluidas las ubicaciones anteriores de `CODEX_HOME`, y confirma que ya no esté el bloque gestionado de `opencodex-advisor`. Las versiones anteriores sin esta función no pueden verificar ni eliminar el bloque TOML.

Si ya volviste a una versión anterior, instala de nuevo una versión compatible y repite la limpieza. Para la recuperación manual, elimina únicamente un bloque completo y sin cambios que puedas confirmar que creó OpenCodex, incluidos los marcadores de apertura y cierre `# ocx-managed:advisor-codex-mcp:v1`. Conserva las entradas del operador, los bloques modificados y todo lo que no puedas verificar.

Para comprobar la conexión, pide a Codex una segunda opinión sobre una decisión concreta. Con la política adaptativa, cada nueva consulta debe incluir un `taskId` o `sessionId` estable. Si faltan ambos, la API devuelve `advisor_budget_identity_required` antes de contactar con el experto. Para consultar el estado, se usa `consultationId`. Las consultas completadas aparecen en la actividad del asesor.

MCP usa `taskId` y `sessionId` solo para contabilizar las consultas. Ninguno de los dos identificadores carga una transcripción local. Comparte solo la información que el experto esté autorizado a recibir.

- En el modo `question-only`, escribe una pregunta breve con los antecedentes esenciales en `question`. El experto solo recibe ese campo, sujeto al límite de longitud de la pregunta. El campo `context` se ignora.
- En los modos `context` y `full`, escribe la pregunta en `question` y los antecedentes pertinentes en `context`. Cada modo limita la longitud de los mensajes y de la transcripción. Por ejemplo, la herramienta admite hasta 400 000 caracteres de contexto, pero el modo `context` omite la parte central de las transcripciones de más de 48 000 caracteres.

Si prefieres gestionar la entrada, usa `codex mcp add opencodex-advisor -- ocx advisor mcp` cuando ambos comandos estén en la ruta del cliente. Para inspeccionarla, usa `codex mcp get opencodex-advisor`. Una entrada existente puede estar deshabilitada o apuntar a otro comando. OpenCodex conserva las entradas del operador tanto al seleccionar como al desmarcar la conexión gestionada. Si hay un conflicto, OpenCodex guarda los ajustes del asesor, informa por separado del error de sincronización MCP y deja intacto `config.toml`. Para pasar a la gestión de OpenCodex, elimina la entrada del operador con `codex mcp remove opencodex-advisor` y vuelve a intentar la sincronización MCP con **Codex** seleccionado.

Si el proxy usa un directorio propio que Codex no hereda, añade `--env "OPENCODEX_HOME=<absolute-proxy-home>"` antes de `--` en el comando de registro. Sustituye el marcador por la ruta absoluta del directorio de OpenCodex que usa el proxy en ejecución para que el proceso MCP pueda encontrarlo.

Si la configuración define `mcp_servers` como tabla en línea, conviértela a la sintaxis estándar de tabla `[mcp_servers]` antes de añadir un servidor gestionado. Conserva las entradas de los servidores existentes al convertirla.

## Modo de solo pregunta

Para reducir entradas repetidas, selecciona **Enviar solo la pregunta del agente** en Advisor o ejecuta:

```sh
ocx advisor set --context-mode question-only
```

Esta opción envía únicamente una instrucción fija y la pregunta, hasta 2.000 caracteres conservados más el aviso de truncamiento. No adjunta tarea, historial, resultados o catálogo de herramientas, identidad del agente ni evidencias de reparación. La pregunta debe contener el contexto esencial. Una pregunta vacía se rechaza sin consultar al proveedor. Suspende consultas automáticas preventivas y de reparación adaptativa; conserva llamadas manuales, consentimiento y límites. El modo predeterminado `context` mantiene el contexto descrito más abajo; vuelve con `--context-mode context`.

<a id="configuration"></a>

## Configuración

En **Advisor**, bajo **Subagentes** en la barra lateral del dashboard, elige el modelo experto desde el catálogo. Se guarda el identificador exacto: nativo, de proveedor, de cuenta concreta, personalizado o de combo. Los modelos deshabilitados o pendientes de su selección inicial no se ofrecen como nuevas opciones. Si una selección guardada desaparece del catálogo, permanece visible con una advertencia hasta que la cambies o la borres. Un error al cargar el catálogo conserva la selección y permite reintentar. Elige un modelo que pueda devolver recomendaciones de texto: aparecer en el catálogo no garantiza compatibilidad con esta consulta. La CLI y la API siguen aceptando las cadenas de modelo admitidas por el router.

```json
{
  "advisor": {
    "enabled": true,
    "model": "gpt-6-astra",
    "effort": "max",
    "policy": "preflight",
    "contextSharingConsent": "v1"
  }
}
```

| Campo | Tipo | Predeterminado | Significado |
| --- | --- | --- | --- |
| `enabled?` | `boolean` | `false` | Interruptor principal. Deshabilitado no añade comportamiento del asesor a las solicitudes. Habilitarlo no registra consentimiento. |
| `model?` | `string` | — | Modelo experto. Admite un modelo nativo sin prefijo (`gpt-6-astra`), un `provider/model` explícito (`anthropic/claude-sonnet-4-6`, `xai/grok-...`) o un modelo nativo de una cuenta concreta. El asesor y el modelo principal pueden usar proveedores distintos. |
| `fallbackModel?` | `string` | — | Modelo experto secundario, con el mismo formato que `model`. Solo se usa cuando `model` es el mismo modelo que el principal. Consulta [Mismo modelo que el principal](#same-model-workers). |
| `effort?` | `string` | `"max"` | Esfuerzo de razonamiento de la consulta (`low` a `ultra`). |
| `policy?` | `"manual" \| "preflight" \| "adaptive"` | `"manual"` | Cuándo se consulta al asesor. |
| `contextMode?` | `"context" \| "full" \| "question-only"` | `"context"` | Intercambio de contexto. `question-only` exige una pregunta explícita del agente y suspende consultas automáticas. |
| `maxConsultationsPerTask?` | `integer` | `3` | Límite de intentos por tarea adaptativa, de 1 a 3, incluidas las consultas manuales. |
| `timeoutMs?` | `number` | `600000` | Plazo de la consulta mediante loopback. |
| `contextSharingConsent?` | `"v1"` | Ausente | Consentimiento del operador para enviar el contexto al proveedor del asesor. Solo `"v1"` es vigente. Un valor ausente, obsoleto o diferente impide enviar el contexto. |

Puedes administrarlo en **Advisor** —la casilla para compartir contexto empieza desmarcada— o con `ocx advisor status`, `ocx advisor on --ack-context-sharing`, `ocx advisor consent`, `ocx advisor consent --revoke`, `ocx advisor off` y `ocx advisor set --model <model> --effort <effort> --policy <manual|preflight|adaptive>`. Si falta consentimiento, `ocx advisor on` sin `--ack-context-sharing` muestra la explicación y se detiene sin habilitar el intercambio entre proveedores. `ocx advisor set` no concede consentimiento.

<a id="same-model-workers"></a>

## Mismo modelo que el principal

En la página **Advisor**, elige otro modelo concreto en **Modelo alternativo** para los
agentes que pasan por el proxy y usan el modelo principal de Advisor. Guarda los cambios.
Si dejas este campo vacío, se omite esa consulta.
La conexión automática de MCP es independiente. Las consultas por MCP y con
`ocx advisor consult` también usan el modelo alternativo cuando el modelo que declara el agente
es el modelo principal de Advisor.

Un asesor que es el mismo modelo que el principal no aporta una segunda opinión independiente, así que OpenCodex no consulta al modelo principal sobre su propio trabajo. Cuando `model` es el modelo principal enrutado, OpenCodex consulta `fallbackModel` en su lugar. Si no hay `fallbackModel`, o también es el modelo principal, el asesor se omite en esa solicitud: el modelo principal no recibe la herramienta `advisor`, ni consultas automáticas, ni el aviso del asesor. En la ruta traducida, el proxy también registra una sola línea `[advisor] skipped same-model`.

```sh
ocx advisor set --model anthropic/claude-opus-5-5 --fallback-model gpt-6-astra
ocx advisor set --fallback-model ""   # clear the fallback
```

Una referencia corresponde al modelo principal cuando el enrutador la resuelve al mismo proveedor y modelo, incluidos los alias. Los selectores de combo y de política siguen siendo elegibles aunque su nombre coincida con el identificador del modelo principal. Solo cuando el enrutador no puede resolver el selector se compara, sin distinguir mayúsculas, el identificador del modelo principal o su forma `provider/model`.

`ocx advisor consult` y la herramienta MCP `consult_advisor` solo conocen al agente por el nombre de modelo que declara (`--worker-model` o `workerModel`) o por una transcripción adjunta. OpenCodex compara el identificador del modelo sin el proveedor. Si coincide con el de `model`, responde `fallbackModel`. Sin un modelo alternativo distinto responde `model`, y el resultado indica que no es una opinión independiente.

Los turnos de Chat nativo y de Messages con clave de API usan la ruta traducida cuando hay un modelo alternativo utilizable, para que el modelo principal pueda consultarlo. Un fallo del alternativo pausa solo ese modelo efectivo; no impide que otro modelo principal consulte al asesor primario.

<a id="policies"></a>

## Políticas

- **`manual`**: solo se consulta cuando el modelo principal llama explícitamente a la herramienta sintética `advisor`. El proxy intercepta la llamada; el cliente no la ve y no se ejecuta como herramienta local.
- **`preflight`**: OpenCodex intenta además una consulta automática por tarea. Después de la primera señal de orientación —una llamada a herramienta del asistente o un resultado de herramienta posterior al último mensaje del usuario—, consulta al asesor antes del siguiente turno del modelo principal. No requiere que este llame a la herramienta. El disparador es una aproximación determinista, no una detección semántica de que el modelo esté atascado. Si la consulta falla, la tarea continúa y el fallo no se trata como una recomendación válida. El tipo de fallo determina cuándo se puede volver a consultar.
- **`adaptive`**: añade consultas tras una reparación fallida al intento inicial de `preflight`. Debe observar una validación que termine con error, una edición de archivo posterior que tenga éxito y una nueva ejecución del **mismo comando en el mismo directorio de trabajo** que vuelva a fallar. Una validación exitosa borra el estado de fallo. Una comprobación iniciada antes de la edición no cuenta como reintento posterior. Los intentos iniciales y los de reparación tienen registros de deduplicación separados. Solo los clientes con identidad de conversación estable reciben consultas adaptativas automáticas.

<a id="advisor-with-code-mode"></a>

### Asesor con Code Mode

Llama directamente a la herramienta Advisor, no mediante `exec` de Code Mode. Tras dos intentos
de buscar Advisor dentro de Code Mode, el proxy deja de repetir el recordatorio de enrutamiento
hasta el siguiente mensaje del usuario. Esto no retira la herramienta Advisor ni cambia el
presupuesto de consultas.

<a id="adaptive-budget-and-evidence"></a>

### Presupuesto y evidencia adaptativa

```sh
ocx advisor set --policy adaptive --max-consultations 2
ocx advisor activity --json
```

El presupuesto cuenta **intentos** manuales y automáticos a través de distintas solicitudes y cambios del modelo principal. El servidor reserva cada intento antes de enviarlo, en el archivo privado `advisor-budget.sqlite` de `OPENCODEX_HOME`; reiniciar el proxy no restablece ese presupuesto. Un resumen criptográfico de la identidad de conversación y del último límite de tarea del usuario identifica la tarea. Las reservas caducan 24 horas después del primer intento: es una aproximación acotada de la duración de una tarea, no un presupuesto monetario diario ni una sesión permanente. Solo se guardan resúmenes, recuentos y vencimientos. Hay capacidad para 512 tareas activas; si el presupuesto está lleno, bloqueado o no disponible, se omite la consulta y el modelo principal continúa. Una consulta enviada que falla o pierde la conexión conserva su reserva porque pudo generar consumo. Revocar el consentimiento antes del envío no consume el presupuesto. Sin una identidad estable se conserva el acceso manual limitado a cada solicitud, pero no se realizan consultas adaptativas automáticas. Las políticas `manual` y `preflight` conservan su deduplicación anterior por tarea.

El recolector reconoce llamadas de shell emparejadas con un código de salida numérico explícito: `exec_command`, `shell_command`, `shell`, `Bash` y sondeos finales de `write_stdin`. Admite comandos habituales de Bun/npm/pnpm/yarn para test, typecheck, lint, check y build, además de `pytest`, `python -m pytest`, `tsc`, `eslint`, `cargo test/check/clippy/build` y `go test/vet`. Reconoce ediciones exitosas mediante `apply_patch`, `Write`, `Edit`, `write_file` o `edit_file`. También reconoce llamadas individuales a helpers de Code Mode con argumentos JSON literales; las claves pueden ir sin comillas. No usa como disparadores JavaScript arbitrario, lotes, tuberías o sustituciones de shell, ediciones mediante shell, salidas ambiguas ni texto de error sin evidencia estructurada. Examina como máximo los últimos 512 mensajes desde la última tarea del usuario. Antes de la transcripción general, el contexto de reparación incluye la validación, extractos limitados del primer fallo y de su repetición, y referencias a los mensajes originales.

<a id="consent"></a>

## Consentimiento

No se envía el contexto hasta que el operador registra el consentimiento `v1` para compartirlo. Una divulgación futura de mayor alcance podría exigir `v2` en vez de reutilizar el consentimiento anterior. El entorno de ejecución comprueba esta condición: un valor ausente u obsoleto impide ejecutar el asesor (`advisor_context_sharing_consent_required`) sin hacer fallar la solicitud de programación. Ningún modelo ni texto de la tarea puede otorgar ese consentimiento.

<a id="what-the-advisor-sees"></a>

## Qué ve el asesor

Una consulta puede enviar:

- La última tarea del usuario.
- Texto del usuario, del asistente y del desarrollador visible en la conversación analizada.
- Llamadas a herramientas y sus argumentos.
- Resultados de herramientas.
- El catálogo de herramientas del modelo principal y sus descripciones.
- La identidad del modelo principal y el modelo del asesor configurado.
- Una pregunta específica opcional cuando el modelo principal llama a `advisor()`.

El proveedor del asesor puede ser distinto del proveedor del modelo principal.

Las consultas respetan el ámbito de modelos capturado para la clave API del solicitante, su consentimiento para combos de pago y los límites de fallback del dispositivo. También respetan los límites del host definidos por la clave de admisión del propio Advisor: `OPENCODEX_API_AUTH_TOKEN` o el archivo de token del servicio, cuando estén configurados y este proxy los acepte; en caso contrario, la primera clave API configurada. Solo en ese último caso importa el orden: la primera clave debe poder acceder al modelo del asesor, o todas las consultas quedarán no disponibles. Si se configura un token de entorno o de servicio, ese token controla la consulta. Las mismas reglas se aplican a los combos, los modelos de decisión anidados y los reintentos. Si no se pueden cumplir, el modelo principal continúa sin asesoramiento.

Por ejemplo, una clave `laptop` con `allowMeteredComboTargets: false` no puede generar gasto en objetivos medidos de combos mediante Advisor; `fallback.devices.laptop.provider: false` también impide sus saltos de fallback entre proveedores. Un solicitante de loopback sin clave sigue necesitando `allowMeteredTargets: true` en el combo. Si ambas claves tienen `allowMeteredComboTargets: true` y el combo tiene `allowMeteredTargets: true`, Advisor puede usar sus objetivos medidos, incluso desde el listener de loopback de un enlace público. El servidor captura la política del solicitante al autenticar la solicitud, antes de esperar capacidad o leer el cuerpo; las ediciones posteriores de claves o fallback no pueden ampliar los permisos de esa consulta. Esto también abarca los auxiliares de visión enrutada, las solicitudes de compactación y sus modelos de decisión, y cada reintento candidato dentro de un turno WebSocket. Cada turno WebSocket nuevo captura su propia política.

OpenCodex no añade a ese prompt claves API de proveedores, encabezados de autorización, tokens OAuth, secretos internos de configuración, variables del entorno del proceso ni razonamiento interno oculto. Tampoco descifra ni reenvía razonamiento cifrado privado del proveedor. **No se eliminan secretos del contenido de la tarea.** Una clave pegada en ella, un secreto en un archivo leído por una herramienta o un token impreso en su salida puede enviarse. OpenCodex no realiza prevención general de fuga de datos (DLP).

<a id="authority"></a>

## Autoridad

Una consulta manual devuelve un resultado para la llamada `advisor` realizada por el modelo principal. Es un objeto JSON: `advice` contiene el texto del asesor y `status` lo establece el entorno de ejecución.

La consulta manual exige que el `tool_choice` de la solicitud permita `advisor`, tanto en solicitudes traducidas de Responses y Messages como en la búsqueda web. Una selección explícita o lista de herramientas permitidas debe apuntar a la función `advisor` en la raíz. El espacio de nombres reservado `functions` también se trata como raíz. Si el cliente no declara `advisor` en la raíz, el sidecar puede proporcionar la herramienta cuando se cumplen sus condiciones. Si existe una declaración de función coincidente, la selección con `functions` usa la herramienta del cliente. Forzar la búsqueda web alojada o seleccionar una herramienta personalizada o alojada del mismo nombre no autoriza la consulta manual. Una llamada prohibida se rechaza antes de la consulta, del reenvío al modelo principal o de la divulgación de su ID y sus argumentos.
La selección original también rige las herramientas del cliente llamadas `advisor` en cualquier espacio de nombres. Una búsqueda alojada forzada excluye esas herramientas y las consultas manuales del proxy.

Si una solicitud traducida de Messages selecciona explícitamente el `advisor` alojado por Anthropic, OpenCodex reenvía la declaración y la selección en las rutas compatibles. Un límite de gasto en tokens aplicable al destino o un encabezado de credenciales configurado por el operador, como `api-key`, descarta el destino antes de procesar las imágenes o enviar la solicitud al modelo. Un combo o perfil de enrutamiento puede probar otros candidatos compatibles. Si la selección es ambigua o ningún candidato puede atenderla, OpenCodex devuelve HTTP 400 antes de iniciar la transmisión. La selección explícita omite las consultas del proxy durante ese turno.

Antes del envío al modelo, OpenCodex verifica que las reescrituras de los plugins conserven la credencial admitida sin añadir otro encabezado de credenciales. Si la comprobación falla, el destino queda descartado para una selección explícita del Advisor alojado. Un envío al modelo principal rechazado por esta comprobación no consume un cupo del presupuesto de envíos del flujo de trabajo, incluso en un reintento por finalización vacía.

Si un límite de gasto o una comprobación de credenciales fallida excluyen al Advisor alojado opcional, su declaración, historial y encabezado beta se omiten durante todo el turno traducido, incluso cuando un candidato alternativo usa otra credencial.
Los límites por identidad se aplican a la clave de API enviada a un gateway compatible con Anthropic, incluso con `authMode: "local"`.

La consulta automática mantiene la instrucción fija de transporte en un mensaje de desarrollador y coloca el consejo JSON citado en un **mensaje consultivo de rol usuario** separado. El texto generado por el asesor nunca entra en mensajes de desarrollador o sistema, incluso cuando OpenAI Chat traduce las instrucciones de desarrollador al rol sistema. Anthropic puede transportar ese mensaje consultivo sin inventar una llamada a herramienta. El escape JSON impide alterar la estructura o falsificar campos; no garantiza aislamiento frente a inyección de instrucciones. Un protocolo dedicado a resultados de consulta podría distinguir mejor las recomendaciones del texto normal del usuario.

Cada solicitud admite como máximo tres consultas, incluidos los intentos automáticos, y cuatro continuaciones del modelo principal controladas por el asesor. Al agotar las consultas se retira la herramienta `advisor`. Una llamada repetida recibe un último resultado de límite emparejado; si se vuelve a llamar, un error 502 `advisor_continuation_limit` termina la solicitud sin otra llamada oculta al modelo principal. Este límite se comparte con los reintentos por finalización vacía.

Los turnos de búsqueda web basados en `fetch` admiten la misma consulta manual cuando el `tool_choice` efectivo permite la herramienta sintética `advisor`. El bucle solo expone e intercepta `advisor` dentro de ese alcance; una selección `allowed_tools` limitada a `web_search` excluye las consultas manuales al Asesor. Las llamadas permitidas a `web_search` y `advisor` se procesan en el orden del modelo. Sus iteraciones tienen presupuestos independientes y una llamada real a una herramienta del cliente devuelve el control al cliente. Los turnos run-turn y los sidecars de imagen o video conservan sus limitaciones. Si el modelo emite una llamada `advisor` excluida, el turno falla con `undeclared_tool_call` antes de que llegue al cliente. Una herramienta normal del cliente llamada `advisor` solo está disponible mientras la iteración actual la declare y permita; una recuperación con herramientas desactivadas no puede reutilizar una declaración anterior.

La supresión de consultas no depende de textos del asesor: la deduplicación automática usa el registro del servidor. Un mensaje de desarrollador, aunque copie el texto de transporte, no suprime la consulta `preflight`.

<a id="cost-and-accounting"></a>

## Costos y registro de actividad

Cada consulta es una llamada real adicional al modelo. Se registra bajo el **modelo asesor**, separada de los tokens del modelo principal. Cada una genera una línea `[advisor]` con disparador, duración, estado y consumo, de modo que puede comprobarse en los registros.

**Actividad reciente del asesor** y `GET /api/advisor/activity` muestran los últimos 100 registros de metadatos de este proceso, conservados hasta 24 horas. El dashboard los actualiza cada cinco segundos mientras están visibles. Incluyen disparador, estado, modelos principal y experto, duración, tokens de entrada y salida informados, esfuerzo solicitado y esfuerzo convertido por el adaptador. Un rechazo por presupuesto aparece como bloqueado. No contienen texto de tareas, comandos, recomendaciones, identificadores de hilos ni cuerpos de error del proveedor. Se borran al reiniciar el proxy.

El esfuerzo convertido describe lo que serializó el adaptador; no garantiza el razonamiento interno del proveedor. Un esfuerzo o consumo no informado queda como desconocido, no como consumo cero ni compatibilidad confirmada. No se infiere una puntuación de adopción de recomendaciones ni un costo monetario exacto.

<a id="failure-behavior"></a>

## Comportamiento ante fallos

Ante un límite de uso o un rechazo de acceso o de modelo, OpenCodex suspende las consultas automáticas y la herramienta Advisor para la misma tarea y configuración durante al menos una hora. Si `Retry-After` indica más tiempo, espera ese plazo. El trabajador continúa sin avisos automáticos repetidos. Una llamada de herramienta ya solicitada recibe un resultado breve. Sin identidad estable la pausa dura solo la solicitud. Cambiar la configuración permite volver a consultar; las consultas explícitas por CLI o MCP siguen disponibles. Otros fallos, como un tiempo de espera agotado, conservan el aviso de indisponibilidad. Una consulta cancelada, deshabilitada, sin modelo o sin consentimiento vigente no añade avisos automáticos. Sin consentimiento, una llamada manual devuelve el requisito de consentimiento sin enviar contexto. El modelo principal se mantiene.

Si falla una consulta externa y hay una ventana de reintento, la API devuelve `backoffStartedAt` (hora Unix en milisegundos) y `backoffMs` (duración en milisegundos). El mensaje de MCP indica hasta qué hora UTC deben evitarse los reintentos automáticos o, si la fecha queda fuera de rango, cuánto esperar. Consultar el resultado con el mismo ID mantiene la ventana y no consume otro intento. Con la política adaptativa, una consulta nueva cuenta como otro intento.

Puedes consultar el resultado en el mismo proxy durante los 30 minutos posteriores a la finalización de la consulta. El proxy elimina las entradas caducadas al procesar otra consulta o una solicitud de resultados. Cuando caduca el ID o se reinicia el proxy, la solicitud de resultados devuelve `404` sin enviar otra pregunta.

<a id="limitations"></a>

## Limitaciones

- Los turnos nativos OpenAI passthrough —modelos del pool ChatGPT— no reciben la herramienta sintética. El asesor cubre proveedores enrutados mediante traducción. La consulta `preflight` se aplica a los adaptadores de ejecución de turnos; la herramienta no.
- Las solicitudes traducidas de `/v1/messages` (por ejemplo, Claude Code enrutado a un proveedor traducido) pueden usar la herramienta sintética si `tool_choice` lo permite y ejecutar la consulta preflight según la política configurada. La selección explícita del Asesor alojado omite ambas opciones según las reglas de [Autoridad](#authority). Se aplican las mismas reglas de `policy` y consentimiento para compartir contexto, y los ajustes se leen de la configuración vigente. Por ello, revocar el consentimiento bloquea las consultas de solicitudes ya en curso que aún no se hayan enviado. No cancela una consulta ya enviada ni retira el contexto que ya salió del proxy.
- No hay detección semántica de bloqueo, revisión de finalización, escalada de niveles, varios asesores ni votación. La consulta adaptativa exige la evidencia estructurada de validación, edición y reintento descrita arriba.
- El registro de deduplicación `preflight` pertenece al proceso. Tras reiniciar el proxy, una tarea en curso puede recibir un intento adicional.
