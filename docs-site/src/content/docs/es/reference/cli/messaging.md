---
title: "Mensajería de Codex"
description: "Envía mensajes correlacionados a sesiones de Codex cargadas localmente o mediante pares SSH registrados expresamente."
---

`ocx message sessions` y `ocx message send` son funciones opcionales para sesiones existentes de Codex. No inician un proxy ni un app-server, no reanudan hilos ni instalan skills. Admiten sockets Unix en Linux y macOS; la mensajería local en Windows falla explícitamente. El daemon de Codex existente debe admitir el método experimental `thread/queue/add`. No requieren fijar una versión de la CLI ni seleccionar `CODEX_CLI_PATH`.

El [servidor MCP de colas](#mcp-queue-host) descrito a continuación es independiente: puede dirigirse a UUID de hilos almacenados sin un socket de control. No cambia la restricción de sesiones cargadas de los comandos anteriores.

<a id="mcp-queue-host"></a>

## Servidor MCP de colas

Ejecuta `ocx message mcp` cuando quieras que un cliente MCP, como la CLI de Claude Code o la pestaña Code de Claude Desktop, descubra hilos almacenados de Codex y les envíe texto a la cola. Este servidor se comunica mediante stdio, no abre ningún listener de red ni se registra automáticamente en clientes. Configura el cliente MCP con una CLI de Codex explícita y un directorio personal existente:

```json
{
  "mcpServers": {
    "opencodex-queue": {
      "command": "ocx",
      "args": [
        "message", "mcp",
        "--codex", "/absolute/path/to/codex",
        "--codex-home", "/absolute/path/to/.codex"
      ]
    }
  }
}
```

Sustituye ambas rutas por las rutas locales reales y usa una ruta absoluta para `ocx` si el cliente no hereda PATH. Esta primera versión admite macOS y Linux; Windows se rechaza explícitamente.

Consulta la [configuración de los clientes y la prueba de ida y vuelta](#send-from-claude-code-and-check-the-reply). El archivo de proyecto `.mcp.json` se aplica a las sesiones de Code.

- `codex_threads` enumera como máximo 50 hilos almacenados y no archivados. Para obtener otra página, pasa `nextCursor` como `cursor`. Devuelve identificadores y nombres, sin historial, vista previa ni directorios de trabajo. `liveStateVerified: false` significa que no demuestra que el hilo esté abierto en la aplicación ni listo para procesar un mensaje.
- `codex_queue_message` acepta un UUID exacto `threadId` y un `message`. Envía solo mensajes autorizados por el usuario. El texto junto con la etiqueta fija de par tiene un límite de 16 KiB; se rechazan el texto vacío y NUL. No se adivinan nombres ni se cambia el modelo. Tampoco se conceden permisos ni se generan respuestas automáticas.

Cada llamada a una herramienta de cola/metadatos o de lectura de respuestas guardadas inicia por stdio un app-server de corta duración de la CLI de Codex seleccionada explícitamente. Usa `thread/list` o el mismo método experimental `thread/queue/add` que `codex queue`, sin incluir el texto en los argumentos del proceso. No solicita iniciar un daemon, iniciar sesión, reanudar un hilo, empezar un turno ni redirigir un turno activo. El inicio normal de OpenCodex no ejecuta estos auxiliares. La CLI nativa puede mantener su propio estado en el directorio elegido; esta función no crea un almacén de OpenCodex.

`queued` significa que una respuesta de cola correlacionada confirmó el almacenamiento, **no el procesamiento**. Un rechazo explícito produce `not_sent`; una desconexión, un tiempo de espera agotado o un recibo inválido después de escribir en la cola produce `unknown`. Nunca repitas un envío incierto. Un hilo no cargado puede seguir esperando, y un objetivo o turno activo puede retrasar el consumo. El servidor no activa un hilo no cargado. Las herramientas de cola predeterminadas no leen la respuesta; la lectura explícita se describe abajo. Verifica esos comportamientos con la combinación instalada de aplicación y CLI antes de depender de la entrega.

Cada servidor permite como máximo cuatro llamadas simultáneas a auxiliares. Cada operación dispone de 20 segundos, incluida la validación del ejecutable, con un plazo RPC de 12 segundos y un límite de salida de 1 MiB. La limpieza pasa a SIGKILL después de 600 ms. La desconexión o cancelación detiene los auxiliares de esa invocación y espera su terminación; nunca detiene al destinatario. El ejecutable seleccionado en macOS pasa por la comprobación existente de confianza de ejecución del paquete. El acceso MCP y el directorio elegido establecen un límite de confianza del usuario local, no una autorización por proyecto o hilo. El texto entrante de un par es contexto, nunca prueba de aprobación del usuario ni de autoridad delegada.

Esta ruta de colas almacenadas es distinta de `sessions` y `send`: estos siguen exigiendo un descubrimiento completo de sesiones cargadas mediante el socket de control existente y nunca inician un auxiliar de la CLI nativa. Los pares remotos, el transporte de bandejas de Claude, los traspasos persistentes, la entrega automática de respuestas, la redirección de turnos y la configuración automática de clientes quedan fuera de este servidor.


<a id="opt-in-stored-turn-replies"></a>

## Lectura explícita de respuestas guardadas

Añade `--allow-reply-read` a los argumentos del host MCP para exponer `codex_read_reply` y `codex_wait_reply`. Sin la opción conserva las dos herramientas previas y el descubrimiento de solo metadatos. Permite expresamente que el texto de la conversación llegue al cliente MCP: el acceso de usuario local al directorio no es autorización por proyecto o hilo. Un `clientMessageId` es correlación, no credencial ni consentimiento.

```sh
ocx message mcp --codex /absolute/path/to/codex --codex-home /absolute/path/to/.codex --allow-reply-read
```

Usa `codex_read_reply` con `threadId` exacto y `clientMessageId` del recibo de cola. Busca como máximo una página de 50 elementos por llamada; si encuentra la entrada, identifica el turno y devuelve una página de textos de agente `final_answer`. Omite cuerpos del usuario, razonamiento, comandos, citas y resultados de herramientas. Presupuesto total de 20 segundos para hasta tres helpers secuenciales más limpieza propia; cada helper conserva 12 segundos RPC y 1 MiB de salida. Hasta 16 KiB de texto por página, UTF-8 válido y `truncated` por elemento. `nextCursor` continúa elementos, no bytes omitidos.

- `observed`: entrada encontrada; `replies` puede estar vacío. Siempre `same_turn_not_exclusive`: son textos del mismo turno, no una respuesta certificada exclusiva a esa entrada. Puede haber texto anterior a otra entrada del turno compartido. `turnStatus` procede de los últimos 50 resúmenes o es `unverified`; completar un turno no completa un objetivo.
- `not_observed`: no aparece en esta página; no demuestra falta de entrega, borrado ni ausencia de respuesta. `reachedHistoryEnd` describe posición, no entrega/procesamiento. Continúa `nextCursor` no nulo para buscar antes.
- `ambiguous`: varias entradas coincidentes; no devuelve texto.
- `available: false`: acceso desactivado, entrada/cursor inválido, historial mal formado, método nativo ausente, cancelación o fallo de lectura. No expone diagnóstico nativo ni representa fallo como éxito vacío.

Pasa `nextCursor` como `cursor` para continuar. Tras coincidir, `refreshCursor` vuelve al inicio del turno para recoger elementos finalizados después; revisita todas las páginas y actualiza por ID para evitar duplicados. No hay bandeja persistente ni sondeo en segundo plano. Un cursor nulo solo termina esa instantánea, no la salida futura. Los cursores son posiciones acotadas del cliente, asociadas a ambos IDs, no permisos firmados. La continuación vuelve a verificar entrada, turno y correlación; posiciones obsoletas o fuera de ámbito fallan sin reiniciar todo el historial. Solo usa `thread/items/list`, `thread/items/read`, `thread/turns/list`: no reanuda, dirige, inicia turnos ni modifica colas. Se observó con Codex CLI 0.166.0; versiones antiguas pueden no admitirlo, sin fallback ilimitado. No demuestra receptor activo, objetivo completo ni registro en Claude Desktop, y no añade entrega automática o transporte inverso de Claude.

<a id="bounded-reply-waiting"></a>

### Espera acotada de respuestas

`codex_wait_reply` acepta los mismos IDs/cursor y `waitMs`, entero de 1 a 20.000, por defecto 20.000. Realiza hasta tres instantáneas separadas por dos segundos, incluyendo helpers y pausas en el plazo y reutilizando validación y límites. Hasta nueve helpers secuenciales; la antigüedad se mide desde el inicio de la última instantánea correcta, incluidos metadatos y limpieza. Comparte las cuatro plazas del host y ocupa una hasta terminar, más la limpieza. Cuatro esperas pueden dejar envíos y consultas ocupados; las adicionales se rechazan sin cola. Usa menos si necesitas capacidad de envío.

Solo lee datos guardados; no despierta un hilo descargado. Para continuar trabajo, el usuario abre o reanuda la conversación en Codex nativo. Enviar y esperar son llamadas distintas. Un texto apto devuelve `waitOutcome: reply_observed` inmediatamente aunque ya existiera; no es suscripción ni propiedad exclusiva. Una coincidencia ambigua devuelve `ambiguous`; una siguiente página sin texto apto devuelve `needs_pagination`, sin recorrer todo el historial.

En otro caso actualiza turno o repite posición hasta el límite, devolviendo `wait_exhausted` con la última observación válida. `attempts` cuenta intentos y `lastObservationAgeMs` su antigüedad. Solo cuenta una instantánea cuyas lecturas terminaron antes del plazo; la limpieza posterior no la invalida, pero datos leídos tarde caducan. Sin observación válida, ante error o cancelación, el resultado no está disponible; nunca es espera correcta vacía. Un `turnStatus` guardado puede diferir del servidor activo y no termina la espera. El cliente administra paginación e IDs; cancelar limpia pausas y helpers. No hay vigilancia en segundo plano, entrega automática ni creación o reanudación de sesiones.


<a id="send-from-claude-code-and-check-the-reply"></a>

### Enviar desde Claude Code y comprobar la respuesta

Primero comprueba que `ocx help message mcp` muestra las opciones del servidor MCP en tu
instalación de OpenCodex. Usa un ejecutable local explícito de Codex y un directorio personal
de Codex existente, como en la configuración del servidor anterior. Registra el servidor para un
espacio de trabajo local:

- **CLI de Claude Code:** ejecuta esto desde ese espacio de trabajo. `--scope local` guarda el
  registro en tu propia configuración de Claude Code para ese espacio de trabajo.

  ```bash
  claude mcp add --scope local --transport stdio opencodex-queue -- \
    /absolute/path/to/ocx message mcp \
    --codex /absolute/path/to/codex --codex-home /absolute/path/to/.codex \
    --allow-reply-read
  ```

- **Pestaña Code de Claude Desktop:** añade el servidor del ejemplo JSON anterior al
  `.mcp.json` del espacio de trabajo, usa la ruta absoluta de `ocx` como `command` y
  añade `--allow-reply-read` a `args`. Selecciona ese espacio de trabajo local en la
  pestaña Code, inicia una sesión de Code y aprueba el servidor del proyecto si se solicita.
  Esta entrada de `.mcp.json` se aplica a las sesiones de Code. La superficie de chat de
  Desktop usa [una configuración de Desktop independiente](https://code.claude.com/docs/en/desktop#mcp-servers-from-the-claude-desktop-chat-app).

Activa `--allow-reply-read` solo si quieres compartir con el cliente el texto de las
respuestas guardadas de Codex. Para una prueba de ida y vuelta:

1. Abre una conversación de prueba en tu cliente nativo de Codex y déjala inactiva.
   En Claude Code, comprueba que `opencodex-queue` está conectado con `/mcp` en la
   CLI o en **Connectors** en la pestaña Code.
2. Pide a Claude que llame a `codex_threads` para encontrar el UUID exacto de la
   conversación y después a `codex_queue_message` una sola vez con un mensaje de prueba como
   «Responde exactamente `OCX_MCP_OK`». Aprueba cada llamada de herramienta de esta prueba si
   se solicita. El recibo `queued` contiene `clientMessageId`; no confirma que Codex haya
   procesado el mensaje. Si el envío es `unknown`, no lo envíes de nuevo.
3. Pide a Claude que llame a `codex_wait_reply` con el mismo `threadId` y
   `clientMessageId`. `reply_observed` con la respuesta de prueba esperada confirma la ida
   y vuelta. Si la espera vence, vuelve a comprobar el mismo recibo o revisa la conversación de
   Codex. Un tiempo de espera agotado no justifica otro envío.

<a id="list-local-claude-code-sessions"></a>

## Listar sesiones locales de Claude Code

En macOS o Linux, indica la ruta absoluta a un ejecutable de confianza de
Claude Code. Debe admitir [`claude agents --json`](https://code.claude.com/docs/en/agent-view#list-sessions-as-json).

```bash
ocx message claude-sessions --claude /absolute/path/to/claude --json
```

El resultado `ocx-claude-sessions/1` incluye el UUID de cada sesión (`id`),
su tipo (`kind`, con valor `interactive` o `background`) y el estado de
actividad que informa Claude Code (`busy`, `waiting` o `idle`). Se omiten
las filas cuyo identificador de sesión o PID sea nulo o esté ausente. Si
ambos campos están presentes, un UUID de sesión abreviado o inválido, o
un PID inválido, provoca un fallo en toda la consulta. Si se define
`CLAUDE_CONFIG_DIR`, esta variable selecciona la configuración local de
Claude. El resultado omite los nombres, las rutas, los PID y el historial.
El comando ejecuta la CLI de Claude una vez con un plazo de cinco segundos,
un límite de salida de 256 KiB y un máximo de 256 filas. Respeta
`CLAUDE_CODE_DISABLE_AGENT_VIEW` y desactiva el tráfico no esencial de la CLI
de Claude durante la consulta. Claude Code puede inicializar su propia
configuración en el primer uso. Si la consulta falla, el comando devuelve
un error sin datos sensibles y sin resultados parciales.

La lista solo refleja las sesiones locales observadas. El comando no
comprueba si pueden recibir mensajes, no envía mensajes y no usa los pares
SSH registrados.

<a id="discover-and-send"></a>

## Descubrir y enviar

```bash
ocx message sessions --json
printf '%s\n' 'Please review the current change and send your findings back.' |
  ocx message send --name 'reviewer' --stdin --json
```

El descubrimiento devuelve únicamente los identificadores de los hilos cargados, sus nombres y sus estados de ejecución, sin historial, vistas previas ni directorios de trabajo. `--thread` exige un UUID exacto y `--name`, un único nombre exacto de sesión cargada. Los destinos inexistentes, duplicados, incompletos o no cargados producen un error. No se usan coincidencias aproximadas ni se recurre a sesiones almacenadas.

El socket de control existente se localiza dentro del `CODEX_HOME` efectivo, con la misma política de selección del directorio que los demás comandos de integración de Codex. Antes de conectar, se comprueba que la ruta resuelta sea un socket y pertenezca a tu uid. Cada directorio padre hasta la raíz debe pertenecer a tu uid o a root y no permitir escritura al grupo ni a otros usuarios, salvo directorios con sticky bit propiedad de root, como `/tmp`. Se admiten directorios personales enlazados si sus rutas resueltas superan las comprobaciones. Una ruta no confiable produce `untrusted_socket` sin revelar la ruta resuelta.

El descubrimiento, la comprobación final de que el destino sigue cargado y el envío a la cola usan una misma conexión a ese socket. No se ejecuta un auxiliar de la CLI nativa ni se instala, repara o reconecta nada. Un daemon sin soporte de cola local devuelve `unsupported_queue`.

Solo se acepta texto UTF-8 por stdin: como máximo 16 KiB, no vacío y sin NUL. Un único plazo de 30 segundos cubre la lectura, el descubrimiento, la revalidación y el envío. Cada RPC tiene un máximo de 10 segundos y la envolvente completa, de 32 KiB. El texto viaja por la conexión RPC Unix y nunca se incluye en los argumentos de procesos auxiliares.

<a id="sender-and-replies"></a>

## Remitente y respuestas

El wrapper genera un UUID para el mensaje y adjunta el identificador y el nombre del remitente a partir de un `CODEX_THREAD_ID` cargado y los metadatos del daemon. Este contexto **no autentica la autoridad del par** y nunca constituye aprobación del usuario ni permite elevar privilegios. Si el remitente declarado es inválido o no está cargado, la operación falla. Si falta el contexto, queda como desconocido y no se inventa una ruta de respuesta. Los mensajes de pares se encolan como texto, no como aprobaciones de permisos ni cambios de configuración. El entorno del agente receptor aplica sus permisos; las instrucciones de la envolvente no establecen una barrera técnica de autorización ni garantizan el comportamiento del modelo.

El tipo predeterminado es `request`. Contesta usando el `replyCommand` generado en el sobre, o correlaciona explícitamente una respuesta:

```bash
printf '%s\n' 'Review findings: ...' |
  ocx message send --thread <sender-thread-uuid> --kind response \
    --in-reply-to <request-message-uuid> --stdin --json
```

`response` requiere `--in-reply-to`; los demás tipos lo rechazan. Usa `--kind notification` para informar sin pedir respuesta. Las respuestas y notificaciones no solicitan acuses de recibo. La respuesta final normal de un agente no se envía a su par; nunca deben inventarse rutas que falten. No se modifican los prompts globales ni se crean bucles de confirmación.

<a id="receipts-and-exit-codes"></a>

## Recibos y códigos de salida

`--json` emite un recibo versionado (`ocx-message/1`) que contiene el mensaje UUID, tipo, correlación de respuesta, metadatos de remitente/objetivo y estado de envío. Nunca incluye el texto del cuerpo o la salida del demonio en bruto. Fallos de entrada/configuración antes de que exista un recibo, use `ocx-message-error/1` con `not_sent`; los fallos de detección usan el mismo esquema de error sin un estado de envío. El uso no válido sale con 64 en stderr antes de E/S.

| Situación | Salir | Descripción |
| --- | --- | --- |
| `not_sent` | 1 | Validación/descubrimiento/revalidación falló, no se escribió ningún marco de cola o el demonio lo rechazó explícitamente. |
| `queued` | 0 | Una respuesta de demonio correlacionada reconoció la presentación, **no procesamiento** por el destinatario. |
| `unknown` | 3 | El mensaje puede haberse enviado a la cola, pero se perdió el acuse de recibo, estaba malformado, no correspondía a la solicitud o se canceló la operación. **No vuelvas a enviar el mensaje.** |

El UUID de mensaje de aplicación es también el `clientUserMessageId` de la petición de cola. El ID de envío del daemon está separado; ninguno de los dos demuestra el procesamiento del destinatario. La cola no es la dirección y puede esperar a que un giro ocupado para terminar. OpenCodex no realiza ninguna repetición automática, sondeo de seguimiento, persistencia o monitoreo de entrega. La comprobación final del objetivo cargado y la presentación de la cola no son atómicas: si el objetivo se descarga después, un rechazo explícito es `not_sent` con `queue_rejected`; una respuesta perdida o inválida es `unknown`. OpenCodex no lo reanuda ni vuelve a intentarlo.

<a id="explicit-remote-peers"></a>

## Pares remotos explícitos

La mensajería remota es independiente de Remote Link y del inicio normal del proxy. No redirige proveedores, no comparte sus credenciales ni inicia un daemon nativo. Ambos nodos necesitan una CLI OpenCodex compatible y un daemon existente que admita colas. Linux cuenta con pruebas aisladas de interoperabilidad. macOS requiere una validación propia. El transporte remoto en Windows no está soportado.

En cada nodo, habilite explícitamente la mensajería. En el nodo receptor, mantenga el propietario en primer plano en ejecución:

```bash
ocx message enable --port 39176 --json
ocx message serve --json
```

En el nodo de inicio, use su destino/alias OpenSSH existente. Verifique la huella digital ofrecida contra una fuente confiable antes de confirmarla:

```bash
ocx message hosts probe --ssh worker --json
ocx message hosts add worker --ssh worker --fingerprint 'SHA256:<confirmed-key>' --json
ocx message hosts list --json
ocx message serve --host worker --json
```

Los registros de sondeo privados mantienen su formato prefijado por alias incluso cuando su configuración SSH normal habilita `HashKnownHosts`; su archivo known_hosts normal no cambia. Cada intento de inscripción utiliza su propio archivo de rascado de clave fija calificado para la transacción, eliminado después de que su ayudante SSH se resuelva, incluidos los fallos, sin depender del bloqueo del propietario de otra mutación. Si la limpieza no se puede confirmar, el comando informa de un resultado de almacenamiento desconocido, no de éxito. El diario de recuperación está separado.

`hosts add worker` autoriza mensajes salientes desde este nodo iniciador hacia el `worker` registrado; **no concede acceso entrante arbitrario a las sesiones locales del iniciador**. El intercambio de control SSH autoriza esa dirección de salida en el receptor mediante tu sesión SSH existente. El recibo de inscripción y `hosts list` muestran la política de entrada local de cada nodo. En el iniciador, la política predeterminada es `responses-only`: el par solo puede ver y responder a las sesiones locales originales que esperan una respuesta correlacionada a una solicitud enviada por este nodo. La respuesta debe coincidir con el UUID de solicitud, la inscripción y el destino local original; no puede dirigirse a otra sesión ni convertirse en una solicitud o notificación no solicitada.

Para conceder un acceso más amplio en cualquiera de los nodos, ejecute explícitamente en ese nodo:

```bash
ocx message hosts allow-inbound <peer-alias-or-machine-uuid> --json
# Withdraw the broad grant without removing enrollment:
ocx message hosts deny-inbound <peer-alias-or-machine-uuid> --json
```

`allow-inbound` concede expresamente el acceso más amplio: permite los tres tipos de mensaje en **cualquier sesión local cargada de Codex** y expone a ese par los metadatos de su directorio. No es un permiso limitado a respuestas. Los cambios de consentimiento se aplican a las conexiones existentes antes de posteriores lecturas o envíos. Los registros antiguos sin una política local de entrada usan `responses-only` de forma predeterminada. Cada proceso propietario en primer plano admite como máximo 256 solicitudes de respuesta pendientes; las rutas caducan a las 24 horas o al retirar o reiniciar el proceso propietario. Si no hay contexto del remitente, no hay ruta de respuesta. Una respuesta encolada o incierta consume su ruta; un rechazo nativo confirmado no. Si la ruta se pierde o caduca, el operador y el remitente deben reconciliar el estado de forma explícita, sin repetición automática.

Cada `serve` es propiedad de primer plano: manténgalo en funcionamiento y use un terminal separado para la mensajería. A lo sumo se pueden suministrar cuatro selecciones de `--host` distintas. Nada instala un servicio o inicia un propietario automáticamente. SSH utiliza claves de host ancladas confirmadas y sus claves/agente configurados; las solicitudes de contraseña están deshabilitadas. La envoltura posee rutas de retorno y de avance solo de bucle, por lo que el nodo receptor puede enviar respuestas correlacionadas sin un inicio de sesión SSH al iniciador, sujeto a la política anterior.

```bash
ocx message status --json
ocx message sessions --host worker --json
printf '%s\n' 'Please review and reply using the supplied route.' |
  ocx message send --host worker --name reviewer --stdin --json
```

`--host` selecciona un alias inscrito exacto o UUID de máquina. Los comandos de respuesta incluyen el UUID de máquina de origen validado y el UUID de subproceso; la identidad de origen se resuelve en el demonio de origen, no se adivina desde un directorio remoto. Sin el contexto del remitente, no hay un comando de respuesta inventado. Los comandos locales sin `--host` conservan su ruta sin estado/sin SSH/sin oyente. El receptor valida la envolvente canónica completa contra el UUID de máquina y mensaje nativo autenticado, incluyendo el host/comando de respuesta y la guía de pares estándar. Un par no puede etiquetar el envoltorio como otro equipo u omitir su advertencia de no mensaje de usuario. Los nombres de sesión y los identificadores de subproceso siguen siendo reclamos descriptivos de esa máquina, no autenticación por sesión.

Las capacidades direccionales emitidas por el receptor se guardan en el estado privado de mensajería bajo `OPENCODEX_HOME` o el directorio de configuración predeterminado de OpenCodex. Nunca aparecen en la salida habitual de comandos, argumentos auxiliares, URL ni sobres de mensajes. Las pruebas mutuas autentican la conexión WebSocket real antes de aceptar tramas nativas o el cuerpo del mensaje. Una comprobación de salud por separado no demuestra la identidad del par. Este es un protocolo de pasarela de OpenCodex: `codex queue --remote` por sí solo no implementa su autenticación. La pasarela usa el mismo contrato nativo experimental `thread/queue/add` y no modifica `--ws-auth` de Codex, su configuración ni sus listeners nativos con token bearer. Solo expone metadatos de hilos cargados y colas de texto, no el control general del app-server.

El estado distingue la configuración habilitada, un propietario en ejecución y rutas iniciadas/alquiladas. Los arrendamientos de devolución caducan después de 25 segundos sin actualizar; no son recibos de entrega o procesamiento. La pérdida de una ruta o el cambio de configuración del propietario requiere un reinicio explícito del propietario. La recuperación del transporte nunca reenvía un mensaje incierto.

```bash
ocx message hosts remove worker --json
ocx message disable --json
```

La eliminación revoca la admisión local primero; una limpieza remota no confirmada termina con código de salida 3 y también requiere la eliminación de ese par. Cada eliminación saliente utiliza un archivo temporal independiente para la clave fijada; un fallo en la preparación de ese archivo aún informa la eliminación local y la limpieza remota no confirmada. La limpieza de ese archivo temporal se intenta tanto si la operación tiene éxito como si falla. La guía de limpieza generada utiliza `hosts remove <machine-uuid> --transaction <enrollment-uuid> --json`; el guardia de transacciones rechaza un recibo antiguo en lugar de eliminar una inscripción más reciente. La eliminación ordinaria sin este protector opcional sigue eliminando el par seleccionado actualmente. Deshabilitar retira la generación actual del propietario; el despacho rechaza el nuevo trabajo inmediatamente, y el propietario en primer plano nota una configuración cambiada dentro de su intervalo de mantenimiento de diez segundos. El remitente vuelve a verificar la autoridad local inmediatamente antes del envío; la revocación tras el envío no puede retirar un mensaje en tránsito o un trabajo nativo ya aceptado. Una respuesta de inscripción perdida retiene una transacción privada: repita exactamente el mismo comando add para reconciliar, en lugar de inscribirse con otro nombre dentro de la misma generación habilitada. Deshabilitar/rehabilitar o cambios de puerto invalidan esa generación de recuperación. Las transacciones completadas o revocadas no pueden restaurar un par eliminado ni borrar el registro de recuperación de otra inscripción. Si el diario local guardado contiene JSON mal formado, registros con una estructura inválida o valores de campo inválidos, `hosts add`, `hosts list`, `status` y `hosts abandon` se rechazan con `invalid_enrollment_journal`. Sus bytes se conservan para la recuperación explícita del operador; OpenCodex no lo repara, reemplaza o elimina automáticamente. `hosts add` no envía ninguna solicitud de control de inscripción en este caso, aunque puede ejecutarse su sonda de clave de anfitrión preliminar. El almacenamiento inseguro o un bloqueo de mutación ocupado conserva su clasificación de error separada. Si un diario válido ya no se puede conciliar, inspeccione `ocx message hosts list --json` o `ocx message status --json` para `pendingEnrollment` (alias, UUID de transacción y si su generación es obsoleta), luego abandone explícitamente ese diario local exacto:

```bash
ocx message hosts abandon --transaction <pending-transaction-uuid> --json
```

Abandonar la transacción también funciona cuando la función está desactivada. Conserva los pares existentes, no reintenta la inscripción y termina con código de salida 3 porque la limpieza remota no está confirmada. Si queda una inscripción huérfana, sigue las instrucciones de limpieza en el nodo remoto. Los diarios obsoletos no se borran silenciosamente. Un receptor lleno devuelve `peer_capacity` sin inscribir al par: libera un espacio y repite la misma transacción o abandónala explícitamente. Las respuestas de control perdidas o mal formadas mantienen el resultado incierto. Se aceptan directorios de configuración existentes, confiables y con permisos 0755 sin ejecutar chmod; el subdirectorio de mensajería sigue siendo privado. Un reinicio inmediato del proceso propietario puede reemplazar una concesión de retorno obsoleta cuando el nuevo endpoint se autentica y el anterior deja de hacerlo dentro de una comprobación de un segundo. Un endpoint anterior que todavía se autentica conserva su concesión hasta que venza; una falta temporal de acceso puede permitir el relevo, pero no la repetición. La pérdida inesperada del túnel retira visiblemente al propietario en primer plano; eliminar un par de forma deliberada deja funcionando las rutas no relacionadas. Los bloqueos de modificación que quedan tras un fallo impiden continuar y requieren recuperación del operador; el envoltorio nunca supone que un bloqueo antiguo fue abandonado. La publicación del estado y del diario de recuperación sincroniza el archivo y su directorio antes del trabajo remoto dependiente; eliminar el diario también sincroniza el directorio. `remote_storage_unknown` (código de salida 3) significa que no se pudo confirmar la persistencia del cambio de almacenamiento ante un fallo. En macOS, un rechazo de ACL o un fallo del sondeo después de reemplazar el archivo también produce este código: el estado nuevo ya es visible, pero su privacidad mediante ACL y su persistencia ante un fallo siguen sin confirmarse. Inspecciona el estado y los permisos antes de realizar una recuperación explícita; no reintentes ni reviertas automáticamente. Un diario que se puede leer de forma segura, pero contiene JSON o un esquema mal formado, no impide eliminar pares y se conserva para la recuperación del operador. El almacenamiento inseguro o la imposibilidad de invalidar un diario coincidente siguen impidiendo la eliminación.

El propietario en primer plano comparte límites finitos de conexiones, solicitudes, procesos auxiliares y memoria entre todos los pares, y rechaza la sobrecarga sin una cola ilimitada. Los pares inscritos juntos pueden mantener doce conexiones autenticadas; otras cuatro quedan reservadas para el control, las comprobaciones salientes y la renovación del propietario. Se permiten como máximo ocho procesos de túnel y dos auxiliares transitorios de control o inspección: diez en total. La preparación de todo el lote de pares elegido tiene un límite de 30 segundos. Si SSH informa de que se perdió un puerto de reenvío seleccionado, se cierra el par administrado y se eligen puertos nuevos, con un máximo de tres intentos dentro del mismo plazo. Deben completarse la confirmación del reenvío SSH, las comprobaciones de loopback y la preparación autenticada del par. Otros fallos de preparación detienen el proceso de inmediato; las rutas publicadas no se reconectan automáticamente.

Antes de confirmar el inicio se renueva por última vez la autorización temporal. Los lotes de renovación final y periódica tienen plazos de cinco segundos, incluidos en el plazo de preparación cuando corresponda; el mantenimiento periódico se ejecuta cada diez segundos. Cancelar detiene solo los procesos y listeners SSH administrados: conserva los daemons de Codex, los hilos y los proxies ajenos. La limpieza también espera las rutas de túnel retiradas. La terminación de los procesos hijos directos y el EOF natural de sus tuberías deben confirmarse dentro de tres segundos; si no, la limpieza sigue incompleta y se mantiene la reserva de recursos del auxiliar. Cancelar tuberías retenidas no demuestra que sus descendientes hayan terminado. No se rastrean descendientes separados o que cierren las tuberías heredadas.

La captura de stdout del auxiliar se limita a 64 KiB; stderr se descarta sin mostrarlo ni guardarlo. Si se supera el límite, el auxiliar se detiene y se drena la salida descartada hasta su EOF natural. Una limpieza completa informa del error de salida original; una incompleta mantiene `cleanup_incomplete` y la reserva de recursos del auxiliar. Los procesos con el mismo uid pueden leer el estado privado de inscripción: la autenticación de la máquina no establece una identidad infalsificable para cada agente. El tráfico nativo que evite esta pasarela queda fuera de su control.

Malla, controles de panel/caché, aislamiento, mensajería Claude, habilidades administradas y notificaciones inactivas permanecen fuera de esta contribución.


## Reanudación explícita en un servidor existente

**La ejecución está actualmente bloqueada a la espera de compatibilidad nativa con reanudación condicional atómica.**
Esta herramienta pendiente no puede reanudar de forma segura una conversación no cargada con la API revisada de Codex 0.166.0. Realiza una comprobación preliminar acotada y devuelve un rechazo; no ejecuta trabajo en cola. Las herramientas existentes de cola y de lectura de respuestas guardadas siguen disponibles por separado.

Para exponer la herramienta de comprobación preliminar, configura los tres argumentos:

```sh
ocx message mcp --codex /absolute/path/to/codex --codex-home /absolute/path/to/.codex --allow-reply-read --allow-resume --resume-socket /absolute/path/to/existing.sock --resume-permissions :read-only
```

El socket debe ser un App Server Unix local, existente y de confianza, que informe del mismo directorio canónico de Codex. No se instala ni se inicia ningún servidor. Un UUID de hilo exacto se normaliza antes de la búsqueda que solo usa metadatos. Los objetivos observados cargados e inactivos/activos devuelven `already_loaded`; los objetivos no saludables se rechazan. Para un objetivo no cargado, se rechazan la política administrada, las API no compatibles, los metadatos inválidos o un perfil ausente/no permitido/no observado. El perfil lo configura el host, nunca los argumentos de la herramienta ni los mensajes en cola. La comprobación lee una página acotada del catálogo, con un máximo de 50 perfiles, en el directorio de trabajo de destino.

Incluso cuando estas comprobaciones pasan, el resultado es `not_resumed` con `resume_atomicity_unsupported`. No se envía `thread/resume`. Otro cliente podría cargar la conversación y desuscribirse entre la lectura de metadatos y la reanudación; el servidor nativo revisado puede reemplazar esa entrada inactiva de la caché usando los permisos suministrados. Un bloqueo del lado del cliente o una segunda lectura no eliminan esta ventana. La ejecución requiere una condición nativa de «solo no cargado» aplicada de forma atómica antes de cambiar un hilo activo; no existe una API de reanudación condicional compatible en la versión revisada. No eludas este rechazo, no deduzcas seguridad de una cadena de versión ni trates un acuse de recibo como una forma de deshacer trabajo ya iniciado.

`executionVerified` siempre es false. La herramienta no inicia ninguna conversación ni turno, no cambia ningún permiso y no responde a ninguna solicitud de aprobación. Cada llamada comparte un presupuesto de 20 segundos y el límite de cuatro operaciones del host; las llamadas superpuestas para un mismo UUID se rechazan. La desconexión cierra solo la conexión del puente. Los endpoints de red/SSH y Windows quedan fuera del alcance de esta herramienta.


## Entregar una tarea a un hilo cargado

`--allow-handoff` permite que otro agente, como Antigravity, entregue una tarea a un hilo exacto de Codex que tu App Server local de Codex ya tiene abierto, en el espacio de trabajo al que pertenece ese hilo. Nunca reanuda un hilo no cargado ni inicia uno nuevo o el más reciente. Para un hilo no cargado, la respuesta es `not_resumed` con `not_loaded_no_turn_started`; abre primero la conversación en Codex y vuelve a intentarlo.

Añade `--allow-handoff` junto con `--handoff-socket`, el socket de control del App Server que ya está en ejecución para el mismo directorio de Codex (por ejemplo, `/absolute/path/to/.codex/app-server-control/app-server-control.sock`). Añade `--allow-reply-read` para que el agente pueda esperar la respuesta. Para registrar el host en Antigravity, agrégalo a `~/.gemini/config/mcp_config.json` (o al `.agents/mcp_config.json` de un proyecto):

```json
{
  "mcpServers": {
    "opencodex-codex-handoff": {
      "command": "/absolute/path/to/ocx",
      "args": [
        "message", "mcp",
        "--codex", "/absolute/path/to/codex",
        "--codex-home", "/absolute/path/to/.codex",
        "--allow-reply-read",
        "--allow-handoff",
        "--handoff-socket", "/absolute/path/to/.codex/app-server-control/app-server-control.sock"
      ]
    }
  }
}
```

`codex_handoff_task` recibe `threadId` (un UUID exacto), `workspace` (el directorio absoluto al que pertenece el hilo) y `task` (como máximo 16 KiB con su etiqueta fija). OpenCodex comprueba, en este orden:

1. El socket es un App Server Unix local, existente y de confianza, que informa del mismo directorio canónico de Codex. No se inicia ningún servidor.
2. El hilo exacto existe y está sano. Un hilo ausente o no saludable se rechaza.
3. El directorio de trabajo guardado del hilo y `workspace` son el mismo directorio tras resolver los enlaces. Cualquier otro directorio, o uno que no se pueda leer, se rechaza con `handoff_workspace_mismatch`.
4. El servidor tiene el hilo cargado (`idle` o `active`). Si no, el resultado es `not_resumed`, sin iniciar ningún turno y sin poner nada en cola.
5. La tarea se pone en cola una sola vez con un `clientMessageId` nuevo, igual que con `codex_queue_message`.

`queued` significa almacenamiento, **no procesamiento ni finalización**. Llama a `codex_wait_reply` con el mismo `threadId` y `clientMessageId` para leer el texto final guardado. Un rechazo explícito es `not_sent`; una respuesta perdida o inválida después de escribir en la cola es `unknown`, que conserva el `clientMessageId`. Nunca repitas una entrega incierta. El hilo puede descargarse entre la comprobación y la escritura en la cola; en ese caso, la tarea permanece en cola hasta que la conversación vuelva a ejecutarse. La tarea lleva una etiqueta fija que la marca como entrada de un par, no como aprobación del usuario. Las entregas superpuestas a un mismo hilo se rechazan con `handoff_busy`. La herramienta no usa `thread/resume`, `turn/start`, cambios de modelo ni cambios de permisos, y comparte el presupuesto de 20 segundos y el límite de cuatro operaciones del host.
