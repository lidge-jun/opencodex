---
title: "Rutas de protocolo"
description: "Cómo llegan las solicitudes de Responses, Chat Completions o Messages a un proveedor, cómo inspeccionar su ruta y qué opciones la modifican."
---

opencodex sirve a tres API de cliente: **Responses** (`/v1/responses`), **Chat Completions** (`/v1/chat/completions`) y **Messages** (`/v1/messages`). Cada proveedor recibe un cable ascendente, decidido por su adaptador. Cuando el cliente API y el cable ascendente difieren, la solicitud se convierte en el camino de entrada y la respuesta se convierte en el camino de regreso. Esta página explica cómo se nombra esa ruta, cómo verla antes y después de una solicitud y qué ajustes la cambian.

Los ajustes de esta página están desactivados de forma predeterminada excepto `antigravityDirect`, que está activado, y los dos interruptores de Messages administrado en una instancia Anthropic reconocida cuyo pool de cuentas esté habilitado. `antigravityDirect` habilita la ruta directa de Antigravity cuando corresponde, y una instancia agrupada deriva `managedMessagesNative` y `managedMessagesNativeOAuth` salvo que su `anthropicAccountPool.nativeMessages` sea `false`. Cualquier otro interruptor requiere activación explícita, y un `false` explícito en el despliegue desactiva cualquiera de los dos valores predeterminados del pool.

<a id="delivery-modes"></a>

## Modos de entrega

Una ruta es una lista de saltos desde el cliente API al cable ascendente. Los saltos son los tres nombres de API, `ir` (petición neutral respecto del adaptador y forma de evento de opencodex) y `responses-internal` (Responses JSON o SSE producido sólo como un puente interno, nunca visto por un cliente).

| Modo | Descripción | Ruta de solicitud de ejemplo |
| --- | --- | --- |
| `native` | Mismo API en ambos extremos; el cuerpo del cliente es lo que recibe el proveedor | `chat > chat` |
| `translated` | Convertido una vez, a través del códec del cable de destino o el IR | `chat > responses`, `responses > ir > messages` |
| `legacy-bridge` | Convertido a través de la forma interna Responses primero | `chat > responses-internal > ir > messages` |
| `blocked` | Rechazado antes de que nada fuera enviado | Ninguno |

`native` describe cómo viaja una solicitud. No es un veredicto de compatibilidad: una ruta nativa todavía puede cumplir con un proveedor que rechaza un campo, y los resultados verificados de Compatibility Lab son una cosa separada.

Con todas las opciones desactivadas, una ruta elegible con un único proveedor sigue estas rutas:

| Cliente API → aguas arriba | Ruta |
| --- | --- |
| Responses → Responses | Nativo |
| Responses → Chat o Messages | Traducido a través de IR |
| Chat → Chat | nativo (JSON cuando el cliente envía `stream: false`) |
| Chat → Responses, Messages → Responses | traducido a través del codec Responses |
| Chat → Messages, Messages → Chat | Puente legado |
| Messages → Messages | nativo solo cuando el llamante reenvía su propia credencial Anthropic; el puente heredado para una clave opencodex administra |

Los combos, las políticas de enrutamiento y el esfuerzo sintético o las filas de modelos rápidos toman el puente heredado de Chat y Messages a menos que un interruptor a continuación indique lo contrario.

<a id="feature-effects"></a>

## Efectos de función

Algunas características de solicitud no pueden sobrevivir a cada conversión. Por ejemplo, los campos de Chat `n`, `logprobs`, `logit_bias`, `seed`, `audio` y `prediction` no tienen lugar en un cuerpo Responses, y el campo Messages `top_k` se deja caer en el camino hacia Responses. opencodex registra cada efecto como `passthrough`, `translated`, `degraded` o `unsupported` (mostrado como *Caído* en el tablero de instrumentos). Estos se declaran desde el código de los convertidores; no son resultados medidos.

<a id="preview-a-path"></a>

## Previsualizar una ruta

Una vista previa se calcula solo a partir de su configuración. No envía nada a ningún proveedor, no avanza la rotación combinada y no se registra.

- Panel de control: **API** página, **Solicitar vista previa de ruta**.
- CLI:

  ```bash
  ocx api explain --model combo/main --inbound chat --feature request.seed
  ocx api explain --model claude-sonnet-4-5 --inbound messages --json
  ```

La vista previa enumera cada ruta candidata con su ruta de solicitud, modo de entrega, efectos de características y si la política `reject` (abajo) la rechazaría. `ocx api protocols --json` enumera los nombres de las características que acepta. Una solicitud Messages que reenvía la propia credencial Anthropic del llamante se muestra con `caller-credential-required` en lugar de suponerse, porque una vista previa no tiene llamante.

<a id="trace-a-request"></a>

## Rastrear una solicitud

Cada solicitud que llegó a un proveedor, o fue rechazada antes de enviar, registra la ruta que realmente tomó en su fila de registro: el modo final y las rutas, las razones, los efectos de las características y una ruta por intento físico. En el panel de control, **Logs** muestra una insignia de ruta, un filtro **Ruta de protocolo** y una sección **Ruta de protocolo** en el detalle de la solicitud. Las filas más antiguas no tienen datos de trayectoria y lo dicen; nada se adivina.

<a id="unrepresentable-features"></a>

## Características irrepresentables

`protocols.unrepresentable` decide lo que sucede cuando una solicitud lleva una característica que su trayectoria caería:

- `legacy` (predeterminado): la solicitud se envía como antes, y la pérdida solo aparece en los efectos de la característica de seguimiento.
- `reject`: la solicitud se rechaza con HTTP 400 antes de que se envíe nada, nombrando solo las claves de características. Chat respuestas `invalid_request_error` con código `unsupported_feature`; Messages respuestas `invalid_request_error`. El trazo es `blocked`.

Bajo `reject`, una ruta directa se juzga en el ingreso una vez que su proveedor y el protocolo están determinados. Los combos y las políticas no se juzgan en el ingreso; con `nativeChatCombos` encendido, un combo de Chat juzga a cada candidato y omite uno que no puede llevar la solicitud.

<a id="forced-tool-choice-on-claude-models"></a>

## Elección forzada de herramienta en modelos Claude

Claude Opus 5.5 y posteriores, Sonnet 5.5 y posteriores, y Fable 5.1 y posteriores responden HTTP 400 cuando una solicitud fuerza una herramienta. Esto incluye una herramienta con nombre, `any` en Messages, `"required"` y las herramientas permitidas en modo obligatorio. Esta sección trata de las herramientas que ejecuta el cliente. Una herramienta alojada forzada, como la búsqueda web, se trata como antes. OpenCodex rechaza esa solicitud antes de enviar nada, con HTTP 400 `invalid_request_error` en el formato propio del cliente. El mensaje nombra el modelo y este ajuste. El rechazo no afecta a la salud, la espera ni el gasto del proveedor. En un combo o una política de enrutamiento se sigue probando un miembro que pueda cumplir la elección, y la solicitud solo se rechaza cuando ninguno puede.

`protocols.forcedToolChoice` cambia este comportamiento:

| Valor | Efecto |
| --- | --- |
| sin definir | Rechaza, salvo para OpenCode 1.x, que recibe `auto`. |
| `refuse` | Rechaza para todos los clientes, incluido OpenCode 1.x. |
| `auto` | Envía `auto` en su lugar para todos los clientes. Si se nombró una herramienta, es la única que se ofrece, pero el modelo puede responder sin llamarla. |

Al continuar un hilo de Messages, Anthropic puede conservar definiciones de herramientas de turnos anteriores.
Si OpenCodex necesita sustituir una elección por nombre por `auto`, devuelve HTTP 400 con `thread_unsupported_request`
antes de enviar la solicitud. Al crear un hilo, devuelve ese error solo si la conversión eliminaría una
herramienta o un cambio de herramientas en los mensajes que podría necesitarse en turnos posteriores.
Vuelve a enviar la conversación completa y las definiciones de las herramientas
sin `thread` para que OpenCodex pueda ofrecer solo la herramienta elegida.
Si el cliente no puede reintentar tras un 400, envía la solicitud completa sin `thread` desde el primer intento.

OpenCode 1.x fuerza una herramienta para la salida estructurada y no reintenta tras un 400, por lo que las herramientas basadas en él conservan el comportamiento anterior. OpenCode 2.x reintenta por sí mismo. La excepción se reconoce por un User-Agent que empieza por `opencode/1`, y esa cabecera no decide nada más.

Otros clientes que fuerzan una herramienta y no reintentan reciben ahora el 400. Envía `auto` y pide la herramienta en el prompt, o recupera el comportamiento anterior:

```bash
ocx api policy --forced-tool-choice auto      # default returns to the behavior without a setting
```

Cuando `auto` sustituye una elección forzada, la ruta de protocolo de la solicitud en **Logs** da la razón: `forced-tool-choice-auto-by-setting` o `forced-tool-choice-auto-for-opencode-1`. Un rechazo muestra `forced-tool-choice`. Las solicitudes que hace el propio OpenCodex, como la compactación y la búsqueda web, no se ven afectadas.

<a id="rollout-switches"></a>

## Interruptores de despliegue

Estos interruptores preparan los nuevos caminos. Cada uno está desactivado de forma predeterminada excepto `antigravityDirect` y, en una instancia Anthropic reconocida con su pool de cuentas habilitado, los dos interruptores de Messages administrado. Una instancia agrupada habilita `managedMessagesNative` y `managedMessagesNativeOAuth` salvo que `anthropicAccountPool.nativeMessages` sea `false`; un `false` explícito en el despliegue sigue desactivando cualquiera de ellos. Un interruptor desactivado no cambia nada.

| Interruptor | Cuando esté |
| --- | --- |
| `nativeChatCombos` | Un candidato de chat elegible dentro de un combo se envía de forma nativa desde su propia copia del cuerpo del cliente; los otros candidatos mantienen el puente. |
| `managedMessagesNative` | Una solicitud Messages cuya ruta es un proveedor de Anthropic autenticado por clave directa se envía como Messages en lugar de a través del puente. Las rutas que necesitan un comportamiento de solo puente (un esfuerzo anclado, elisión de habilidades bloqueadas, el sidecar de búsqueda web, preprocesamiento de visión, filas sintéticas) permanecen en el puente. |
| `managedMessagesNativeOAuth` | Amplía Messages nativo a las instancias de OAuth de Anthropic configuradas en `api.anthropic.com`, incluidos los pools de cuentas almacenadas y los hijos elegibles del failover. Solo es efectivo junto con `managedMessagesNative`. |
| `directEncoders` | Para un flujo ascendente no Responses, la respuesta a un cliente Chat o Messages se codifica directamente a partir de los eventos del adaptador en lugar de a través del flujo interno Responses. El lado de la solicitud no cambia. |
| `antigravityDirect` | **Activado por defecto**; establecerlo en `false` para apagarlo. Una solicitud de Chat o Messages cuya ruta es un proveedor Google Antigravity salta el cuerpo interno Responses en ambas direcciones: la conversación se decodifica desde el cuerpo del cliente directamente en lo que compila el adaptador Google, y la respuesta se codifica directamente como con `directEncoders`. El camino lee `chat -> ir -> other` o `messages -> ir -> other`. Las configuraciones de solicitud (modelo, esfuerzo, límites, elección de herramientas) aún pasan por las políticas habituales, por lo que la rotación de la cuenta, las reglas de esfuerzo y el uso no cambian. Combos, políticas, una herramienta de búsqueda web alojada, imágenes para un modelo marcado solo texto, un modelo que la intercepción de llamada de sombra podría reescribir y texto que el proxy reescribe (un catálogo de habilidades, un enlace de imagen generada) permanecen en el puente y la fila de registro nombra la razón. En una solicitud Chat, la conversación decodificada cuenta contra el presupuesto compartido de traducción. Si la representación intermedia retenida lo supera, se rechaza con HTTP 413 y `translation_buffer_limit` antes de enviar nada al proveedor. |
| `shadowPlan` | Al final de cada Chat o solicitud Messages, el plan que una vista previa habría predicho se compara con la ruta que tomó la solicitud; un desacuerdo agrega `planMismatch: true` al registro de ruta de la fila de registro. No se envía ninguna segunda solicitud. |

Cámbialos con el CLI o editando `protocols` en `config.json` ([referencia](/es/reference/configuration/server/#protocol-paths-protocols)):

```bash
ocx api policy                                   # show the current policy; changes nothing
ocx api policy --rollout shadowPlan=on           # change one switch
ocx api policy --unrepresentable reject
```

`ocx api policy` escribe solo cuando pasa una bandera de configuración, y solo cuando la ejecuta.

<a id="shadow-plan"></a>

### Plano de sombra

`shadowPlan` es el primer paso seguro: no cambia ninguna solicitud. Comprueba si la vista previa está de acuerdo con la realidad para el tráfico que realmente envías. La comparación utiliza la ruta en la que se estableció la solicitud (para un combo, el objetivo que respondió), y compara el modo de entrega, el cable ascendente y la ruta de la solicitud. La ruta de respuesta no se compara, porque `directEncoders` lo cambia y la vista previa no modela ese cambio. No se comparan una solicitud de Messages enviada por el llamante y un rechazo de compatibilidad de Claude. Responses solicitudes no se comparan.

`planMismatch` aparece en el `protocolTrace` de una fila devuelta por `GET /api/logs`. El panel de control aún no lo muestra.

<a id="what-has-not-moved-yet"></a>

## Lo que aún no se ha movido

Estos caminos todavía utilizan el puente interno Responses o no están cubiertos:

- El chat y las solicitudes Messages todavía se decodifican en un cuerpo con forma de Responses antes de la IR, incluso en una ruta traducida. La excepción es una solicitud de Chat o Messages a una única ruta Google Antigravity, a menos que `antigravityDirect` se establezca en `false`.
- Los candidatos de la política de enrutamiento, combos alcanzados a través de una fila de esfuerzo, combos candidatos mientras `nativeChatCombos` está desactivado y Messages combos.
- Direct (`directEncoders`) cubre solo una ruta concreta, no Responses en la entrega de transmisión. Los hijos combinados y de políticas, la compactación enrutada, los adaptadores de ejecución-giro (Cursor, Devin, los CLI de agentes de codificación, CodeBuddy) y los giros laterales mantienen el puente.
- Un candidato combinado nativo de Chat que falla en la banda antes de cualquier salida no pasa al siguiente candidato; uno puenteado lo haría.
- Los sidecares de búsqueda, visión y generación de imágenes web solo funcionan en la tubería Responses.
- `previous_response_id`, `store`, `background`, y características de la suspensión de compactación Responses.
- Los adaptadores cuyo cable no es ninguna de las tres API (Gemini, Kiro, Cursor y otros) se traducen a través del IR sin reivindicaciones de características.
- Los flujos nativos administrados de Messages devuelven el selector solicitado en `message_start.message.model`
  cuando encuentran la trama dentro de la ventana de análisis. El evento completo se entrega en cuanto termina
  su línea en blanco, incluso cuando el proveedor usa un retorno de carro sin salto de línea.
- Las solicitudes Messages nativas administradas dirigidas a Anthropic de primera parte conservan una identidad observada y coherente de Claude Code CLI: su agente de usuario, UUID de sesión y encabezados SDK permitidos, incluso al renovar el token o seleccionar una cuenta. El conjunto obligatorio incluye un `User-Agent` reconocido, `X-App: cli` o `X-App: cli-bg`, un `X-Claude-Code-Session-Id` con formato UUID, `X-Stainless-Lang: js` y `X-Stainless-Runtime: node`. Solo se conservan los campos SDK opcionales de la lista de identidad permitida; los encabezados configurados por el operador tienen prioridad. OpenCodex sigue controlando dónde coloca las credenciales y mantiene la lista de betas permitidas. Si la identidad falta o es inválida, usa los encabezados de compatibilidad existentes. Los hosts compatibles y las solicitudes Responses generadas conservan su comportamiento. Los encabezados por sí solos no autorizan una solicitud ni demuestran soporte oficial. También se reconoce el punto de entrada `sdk-ts` del agente SDK de TypeScript si aporta los mismos encabezados de identidad obligatorios; en solicitudes a Anthropic de primera parte se conservan sus betas nativas permitidas.
  Las sesiones hijas de los proyectos de Claude en la nube conservan su identidad observada y las betas nativas permitidas cuando envían el punto de entrada exacto `local_projects` en el agente de usuario junto con los mismos encabezados obligatorios. Estas solicitudes siguen las reglas de enrutamiento de entrada existentes.
- No está previsto admitir Chat nativo sobre OAuth. Messages nativo sobre Anthropic OAuth incluye las cuentas agrupadas bajo las mismas reglas de elegibilidad nativa y de vinculación de credenciales.
- La ruta Messages nativa administrada solo reenvía valores de `anthropic-beta` de la lista permitida y únicamente a `api.anthropic.com`. Elimina los campos de nivel superior que quedan fuera de su lista de permisos sin producir efectos de esas funciones, y no aplica `claudeCode.stabilizePromptCache`. Un cliente Claude Code reconocido conserva `context-management-2025-06-27` junto con el campo `context_management`. En solicitudes con clave API u OAuth a Anthropic de primera parte, cualquier cliente Messages nativo puede enviar `thinking-binding-controls-2026-08-01` con `thinking.block_binding` si el pensamiento es adaptativo o está habilitado. Si falta la beta o el destino no la admite, el proxy elimina ese campo anidado y conserva el resto de los ajustes de pensamiento. Los endpoints de proveedores en la nube y los compatibles de terceros no heredan el soporte beta de Anthropic de primera parte. Un `output_config` en un mensaje individual solo se envía con `per-turn-control-2026-07-01` o `mid-conversation-output-config-2026-07-01`. Si no se reenvía ninguna de las dos, el proxy elimina ese campo y el mensaje usa el `output_config` de nivel superior de la solicitud. La comprobación usa el encabezado final, incluidas las betas configuradas por el operador; la beta por sí sola es válida para los [diagnósticos de transformación del pensamiento](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking). Los nombres de las betas descartadas aparecen una sola vez en el registro del proxy como `anthropic-beta-dropped=<names>`.


Las sesiones Anthropic nativas observadas conservan la identidad tanto en primer plano como con `claude --bg`, `X-App: cli-bg`. Las rutas de política, las de esfuerzo de combos y los combos Chat sin `nativeChatCombos` conservan el puente. Messages puede usar hijos Anthropic oficiales o compatibles con clave dentro de un failover estricto sin esfuerzo predeterminado: conserva el sobre original, sistema, mensajes, herramientas y puntos de caché con sus reglas nativas y ámbitos de clave. Un error reintentable anterior a la salida permite alternativa; cualquier bloque de contenido o herramienta compromete el destino e impide reproducirlo. Sin retención explícita, puntos sin TTL siguen sin TTL. Conservar prefijos no demuestra aciertos de caché.

La identidad Claude reconocida conserva `dangerous-tool-use-2026-09-03` y `safeguards` para que el servidor revise llamadas, devolviendo el veredicto sin cambios. Con OAuth conserva nombres propios de herramientas sin prefijo `custom_`; reconocer encabezados copiables no demuestra identidad humana. Una beta `anthropic-beta` del operador puede enviar safeguards en otros clientes, pero sus nombres siguen prefijados y la revisión no puede emparejarlos. Messages nativo OAuth incluye cuentas agrupadas bajo las mismas reglas de elegibilidad y credenciales; Chat nativo OAuth no está previsto.

Un encabezado `anthropic-beta` del operador que añade `dangerous-tool-use-2026-09-03` también envía safeguards para clientes no reconocidos, pero sus nombres de herramienta conservan el prefijo y la revisión del servidor no puede asociarlos. Copiar encabezados de identidad tampoco autentica al cliente ni demuestra soporte oficial.

- Las demás rutas no envían `dangerous-tool-use-2026-09-03` ni `safeguards`: las rutas traducidas (OpenAI, Gemini y otros proveedores que no son Anthropic), las rutas nativas a un host compatible con Anthropic y las solicitudes gestionadas de primera parte de un cliente que OpenCodex no reconoce como Claude Code. No puede llegar ningún veredicto, así que Claude Desktop informa `no_verdict` con el motivo `server_no_result`. OpenCodex nunca inventa un veredicto: registra `auto-mode-review-unavailable` en la traza de protocolo de la solicitud, añade `x-opencodex-auto-mode-review: unavailable` a la respuesta y escribe una línea `auto-mode-review=unavailable` por carril. Cuando OpenCodex conserva la solicitud Messages original para un combo, el aviso depende de la ruta que entrega la respuesta. Los intentos descartados no lo activan. Si se sustituye el nivel de esfuerzo, OpenCodex emite el aviso antes de elegir proveedor, incluso si responde una ruta de Anthropic de primera parte. Para la revisión del servidor, selecciona una ruta directa de Anthropic de primera parte sin modificar el nivel de esfuerzo. Como alternativa, define `inferenceGatewayAutoModeServerChecks` como `false` en el perfil de gateway de Claude Desktop y reinicia Claude Desktop para que Claude Code use su comprobación integrada ([requisitos del gateway](https://claude.com/docs/third-party/claude-desktop/gateway#gateway-requirements-for-auto-mode-checks)).
