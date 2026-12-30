---
title: "Despliegue de Remote Hub"
description: "Despliega un Hub opencodex de un puerto en Linux, macOS o Docker, con listener local auxiliar, token de datos, ocx hub invite, administración por loopback, Tailscale Serve y OAuth remoto."
---

Para enlaces de máquinas SSH, véase [Enlace remoto](/es/guides/remote-link/).

Un Hub de opencodex conserva las credenciales de proveedores y los datos de uso en un equipo, mientras los clientes autenticados acceden a su plano de datos de forma remota. La administración del navegador es independiente: un listener opcional escucha solo en `127.0.0.1`, sirve el dashboard y `/api/*`, y debe situarse detrás de Tailscale Serve u otro frontend HTTPS del operador.

El plano de datos utiliza **un solo puerto**. Los equipos remotos se conectan a `hostname:port` con una clave propia para cada cliente; los procesos del propio Hub usan `127.0.0.1:<the same port>` sin credenciales mediante el listener auxiliar de loopback. Sigue [la receta de configuración](#linux-systemd-or-macos-launchd) y después entrega al otro equipo el comando generado por [`ocx hub invite`](#inviting-another-machine).

La entrada de gestión nunca sirve `/v1/*`, `/healthz` o `/readyz`. Cuando se habilita explícitamente, el espacio de trabajo remoto admite solo su agente WebSocket autenticado por portador emparejado y su intercambio de emparejamiento único; véase [Espacio de trabajo remoto](/es/guides/remote-workspace/). No publique su puerto directamente, no agregue una regla de firewall en la nube para él y no use Tailscale Funnel. Funnel es una superficie de Internet pública y está fuera de este modelo de despliegue.

Con la entrada de administración habilitada, el comando del panel local abre `http://127.0.0.1:<management port>` para que la dirección coincida con el oyente solo IPv4 sin resolver `localhost`.

Las configuraciones del cliente exportadas o aplicadas a través de ese panel de control siguen apuntando al oyente de inferencia, no al puerto de administración. Los clientes locales usan el puerto complementario de bucle de retorno configurado (o el puerto del oyente público real cuando el compañero no tiene un puerto explícito).

<a id="trust-and-consent-boundaries"></a>

## Límites de confianza y consentimiento

- El proveedor y las credenciales OAuth permanecen en el concentrador. Nunca los copie en un cliente, capa de imagen, definición de servicio, paquete de soporte, captura de pantalla o línea de comandos.
- El token de admisión de datos se entrega a través del archivo `service-api-token` o `OCX_API_TOKEN_FILE`. No es una credencial de gestión.
- El resumen de memoria usa el proveedor nativo `openai`. El servicio elige el modelo. Si la clave excluye este proveedor o limita los modelos permitidos, la solicitud recibe HTTP 403.
- El `allowedModels` de un cliente configurado debe incluir tanto el ejecutor como cualquier modelo de Asesor facturado por separado utilizado por el Anthropic Messages nativo administrado. Se aceptan los ID de modelo desnudo y los `provider/model` nombres configurados del concentrador. Un destino de Asesor no permitido o sin nombre devuelve HTTP 403 antes del envío del proveedor; las claves solo de proveedor y sin restricciones conservan su alcance existente.
- GitHub Copilot Auto vuelve a comprobar el modelo concreto seleccionado durante la negociación y la renovación. Un modelo fuera del alcance permitido del cliente finaliza la solicitud con `model_not_allowed_for_key` (HTTP 403 antes de la transmisión, o un error de terminal en un flujo ya iniciado). La rotación de credenciales o un objetivo alternativo no pueden anular ese rechazo.
- Un token de administración sin sesión permite las tareas administrativas ordinarias, pero no crear una sesión de navegador ni autorizar acciones que requieren consentimiento, como dar una estrella al repositorio. Esas acciones exigen una `gui-session` emitida por el servidor, un origen de navegador coincidente y un token CSRF.
- `Tailscale-User-Login` se confía solo en la entrada de administración por separado. Se ignora el mismo encabezado en el oyente público. `remoteGui.allowedTailscaleUsers` controla la emisión de la sesión; no crea un nuevo principal de propósito general.

<a id="roles-and-direct-data-flow"></a>

## Roles y flujo directo de datos

`standalone` mantiene los datos y la administración en un equipo. Un `hub` conserva las credenciales de proveedores, el catálogo y los registros de uso. Un `client` solo almacena metadatos de conexión y una clave de datos propia. El tráfico Codex y Claude va directamente del cliente al listener de datos del Hub; no pasa por un túnel del dashboard ni por el relé local de administración.

Conecta usando exactamente una fuente de autorización temporal. Se lee desde stdin y no se escribe en la configuración ni en el archivo de token. En el ejemplo, el origen de datos usa HTTPS en 8443 y el de administración usa HTTPS en 443:

```bash
# Bash only: if using zsh, run bash first in this terminal.
# Bash: enter the one-time code without echoing it or putting it in shell history.
read -r -s -p 'Pairing code: ' pairing_code; printf '\n'
printf '%s\n' "$pairing_code" | ocx connect https://hub-name.tailnet-name.ts.net:8443 \
  --management-url https://hub-name.tailnet-name.ts.net \
  --pairing-code-stdin
unset pairing_code
ocx connect status
ocx sync
```

Al detener el Hub, se conserva el catálogo del servidor para los clientes que se sincronicen tras el reinicio. Si Codex local sigue usando ese archivo mediante `model_catalog_json`, al detener el Hub se restauran las entradas nativas. Antes y después de actualizar, compara los identificadores de modelos enrutados en las respuestas autenticadas de `GET /v1/catalog`. Una respuesta correcta de `/v1/models` por sí sola no verifica el catálogo que descargan los clientes.

Los diagnósticos de preparación legibles por humanos muestran caracteres de control en valores de catálogo como escapes hexadecimales visibles, tanto cuando se conecta por primera vez como cuando `ocx sync` rechaza un catálogo de concentrador actualizado. El estado estructurado JSON conserva el valor de diagnóstico original.

No tienes que armar esa línea a mano. `ocx hub invite`, se ejecuta en el concentrador, acuña el código e imprime el comando exacto, incluidos ambos orígenes, para la máquina que se está uniendo. Véase [Invitar a otra máquina](#inviting-another-machine).

El Hub emite una clave propia para cada cliente. Este la escribe en el archivo existente `service-api-token`, accesible solo por su propietario, nunca en `config.json`. Mientras está conectado, el uso se consulta en el Hub y se filtra por el identificador estable `apiKeyId` del cliente. Al desconectarse se consulta el almacén local; no se replica el uso entre ambos almacenes.

`ocx service uninstall` elimina el servicio local, pero conserva una clave existente si el cliente está conectado, si sus metadatos son inválidos o no coinciden, o si un marcador de conexión pendiente corresponde a la clave actual. Un marcador válido de una clave anterior no conserva otra clave de servicio ajena a esa conexión. Si el marcador es inseguro, está mal formado o no puede leerse, no se puede verificar la limpieza del token: el comando advierte en lugar de afirmar que conservó la clave. Usa `ocx disconnect` para eliminar la clave y el estado locales de un cliente conectado.

Si un cliente guardó una URL de concentrador remota `http://` antes de la regla de transporte seguro, sus operaciones de concentrador ahora devuelven `insecure_http_refused`. Ejecute el `ocx disconnect` localmente, luego vuelva a conectar al Hub con el `https://` (o use el bucle de retroceso HTTP cuando ambos lados estén en la misma máquina).

Rotar un cliente conectado con una nueva autoridad transitoria:

```bash
# Bash only: if using zsh, run bash first in this terminal.
# Bash: choose one authority source.
read -r -s -p 'Pairing code: ' pairing_code; printf '\n'
printf '%s\n' "$pairing_code" | ocx connect rotate --pairing-code-stdin
unset pairing_code

# Alternatively, only over HTTPS, use the management admin token:
read -r -s -p 'Admin token: ' admin_token; printf '\n'
printf '%s\n' "$admin_token" | ocx connect rotate --admin-token-stdin
unset admin_token
```

La rotación mantiene las claves de datos antiguas y nuevas válidas durante un máximo de diez minutos bajo el mismo `apiKeyId`. El cliente realiza una copia de seguridad del token antiguo como `service-api-token.prev`, instala atómicamente y sondea la nueva clave, luego confirma. Si una respuesta de confirmación es incierta, vuelva a ejecutar el comando rotar con autoridad transitoria; la recuperación prueba ambos archivos antes de confirmar o restaurar. Nunca elimine ninguno de los archivos cuando se informe de recuperación de que ambos candidatos fueron rechazados.

`ocx disconnect` es una operación local y funciona aunque el Hub no esté disponible. Restaura el estado local, pero no revoca la clave en el Hub. Después de desconectar, revócala desde **Enrutamiento → Claves API** en el Hub. `ocx connect revoke --admin-token-stdin` solo está disponible mientras sigas conectado y usa el `apiKeyId` guardado; no admite sustituir ese identificador. Cerrar o caducar la sesión del navegador es independiente de rotar, revocar o desconectar la clave de datos.

<a id="what-a-connected-client-shows"></a>

### Lo que muestra un cliente conectado

`ocx connect` y `ocx connect status` comprueban la disponibilidad del catálogo contra el primer entorno de ejecución local válido de Codex en orden de selección. Los candidatos preferidos fallidos pueden retroceder, pero las alternativas de menor prioridad no se prueban después de que se selecciona un entorno de ejecución válido. Esta comprobación deja la selección de entorno de ejecución guardada sin cambios. General `ocx status` todavía descubre alternativas para el diagnóstico en entorno de ejecución.

Un Codex anterior a 0.138.0 no puede leer un catálogo con un nivel de razonamiento que no conoce. Si ningún otro Codex instalado puede leer el catálogo del concentrador, `ocx connect` y `ocx sync` quitan de la copia de esta máquina solo los niveles que no puede usar. Lo mismo ocurre con el nivel `persistent` antes de Codex 0.177.0. Un modelo sin ningún nivel utilizable se omite. Actualiza Codex y ejecuta `ocx sync` para recuperar la lista completa. Si OpenCodex no puede averiguar qué Codex está instalado, quita solo los niveles que OpenCodex aún no conoce, porque un Codex anterior no cargaría el catálogo. `ocx doctor` muestra qué Codex se ha encontrado.

Un modelo cuya lista de niveles falta o está dañada también se omite, porque ningún Codex puede leerla. Corrige o elimina ese modelo en el concentrador y ejecuta después `ocx sync`. OpenCodex avisa una vez de lo que ha cambiado.

Si no quedara ningún modelo, se rechaza el catálogo del concentrador, se conserva el anterior y el error indica qué hacer. Si ocurre en el primer `ocx connect`, la máquina aún no está conectada, así que ejecuta `ocx connect` de nuevo tras la corrección.

Un cliente no almacena credenciales de proveedor y ningún catálogo propio, por lo que su tienda de configuración y credenciales locales están vacías por diseño, y leerlas como la verdad produce una respuesta segura y errónea sobre lo que el concentrador puede servir. En un cliente conectado `ocx status` por lo tanto conduce con `State from hub <origin>` y fuentes las líneas de OAuth - inicios de sesión, proveedores y modelos delegables desde el concentrador sobre el plano de datos, etiquetando las líneas que realmente describen esta máquina `(local)`: el proxy, el servicio, el binario Codex y la shim, y los puertos locales. `ocx status --json` lleva la misma respuesta que `runtimeRole` más un bloque `remoteHub` cuyo `stateSource` es `hub`, `cache` o `unavailable`, nunca el propio estado del cliente. Un concentrador más antiguo que no sirve `/v1/hub-state` informa `unavailable` con una instrucción para actualizar el concentrador en lugar de volver silenciosamente al estado de inicio de sesión local, y `ocx config show` en un cliente imprime una nota `_remoteHub` que indica las credenciales y la disponibilidad del modelo en vivo en el concentrador. Esta lectura del concentrador utiliza solo la clave de datos del cliente. Los secretos de los proveedores permanecen en el concentrador.

`ocx status` realiza una solicitud de estado de concentrador en vivo solo cuando la conexión guardada aún coincide con la instantánea de estado y el archivo de token de datos coincide con esa conexión. Si falla la comprobación, se salta la solicitud y muestra el estado del concentrador en caché coincidente, o `unavailable` si no existe caché coincidente.

<a id="management-reads-from-a-connected-client"></a>

### Lecturas de administración desde un cliente conectado

`ocx account list` se autentica ante el servicio del cliente con el token de administración
local. Durante el registro con un código de emparejamiento o un token de administración, el
concentrador emite una credencial de lectura independiente. El cliente solo guarda esa
credencial en `hub-management-session.json`, con modo `0600` en POSIX o acceso exclusivo del
propietario en Windows. Cada lectura también demuestra la posesión de la clave de datos
registrada vigente. El concentrador comprueba el método, la ruta y la consulta exactos antes de
servir datos guardados o en caché. Si faltan datos en caché, la lectura no inicia consultas ni
actualizaciones en los proveedores.

| Método | Ruta local | Parámetros permitidos |
| --- | --- | --- |
| GET, HEAD | `/api/codex-auth/accounts` | — |
| GET, HEAD | `/api/codex-auth/active` | — |
| GET, HEAD | `/api/oauth/providers` | — |
| GET, HEAD | `/api/oauth/accounts` | `provider` (obligatorio) |
| GET, HEAD | `/api/providers/keys` | `name` (obligatorio, identificadores por posición y estado) |
| GET, HEAD | `/api/provider-quotas` | — |
| GET, HEAD | `/api/quota-pool` | `refresh` (se acepta y se ignora) |
| GET, HEAD | `/api/usage` | `range`, `surface`, `provider`, `model`, `since`, `until` |

La lista de claves muestra la posición y el estado activo o pausado de cada fila. Los
identificadores persistentes, las etiquetas y la gestión de claves se consultan directamente en
el concentrador. El grupo de cuotas sirve el contrato en caché `ocx.quota-pool/1` que usa GOAT.

Con la credencial guardada, el informe de uso se limita a la clave registrada y omite el desglose por cuenta.
`ocx usage` en un cliente conectado sigue usando su informe en el plano de datos.
El reenvío del panel aplica la misma tabla y comprueba la sesión local y las cabeceras `Host`
y `Origin`. Usa la sesión del usuario en el concentrador, con el emparejamiento en
`/api/machine/hub-relay/opencodex-session`. El cierre de sesión del panel usa
`POST /api/machine/hub-relay/api/session/logout` con las sesiones del usuario en el cliente y
el concentrador y sus respectivos tokens CSRF. La credencial de lectura no permite cerrar sesión.
Abre el panel del concentrador para realizar otros cambios y operaciones administrativas.
`ocx stop` actúa sobre el proceso local.

Las lecturas autenticadas renuevan la vigencia de cinco minutos de inactividad. Mientras
el servicio del cliente está en ejecución, hace una lectura pasiva cada minuto para renovarla.
La rotación sustituye la credencial e invalida en el concentrador la
generación anterior de la clave. Si el concentrador está disponible, `ocx disconnect` revoca
la credencial de reenvío allí y elimina el archivo local. Si no se puede confirmar la
revocación, la desconexión local se completa y el concentrador deja caducar la credencial
cinco minutos después de la última lectura autenticada. La clave de datos registrada se
revoca por separado, como se indica arriba.

`ocx connect status` informa del archivo local. Si la credencial caduca por inactividad o
el concentrador se reinicia, las lecturas con la credencial guardada devuelven `401`.
Usa un código nuevo con `ocx connect rotate --pairing-code-stdin` para obtener otra
credencial. El origen del navegador del cliente debe estar en `corsAllowOrigins` del
concentrador para el emparejamiento.

<a id="linux-systemd-or-macos-launchd"></a>

## Linux con systemd o macOS con launchd

Vincule el oyente de datos a la dirección de Tailscale del concentrador, habilite el compañero de bucle de retorno para que los propios procesos del concentrador lleguen a ese mismo puerto sin una credencial y publique la administración por separado. Los valores siguientes son ejemplos:

:::danger[Usa un servidor dedicado para un solo usuario]
El listener auxiliar de loopback no exige autenticación. Cualquier proceso o usuario del sistema en ese equipo puede usar las credenciales y cuotas del Hub, y agotar la capacidad compartida de turnos de los clientes remotos autenticados. No lo habilites en un servidor compartido o con varios tenants. En ese caso, conserva `unauthenticatedLoopbackListener` desactivado y no ejecutes las integraciones locales del Hub.

Escuchar en `127.0.0.1` hace que el kernel rechace conexiones remotas, pero no impide que una página visitada provoque conexiones desde tu navegador a `127.0.0.1`. Por eso el listener aplica las mismas comprobaciones de `Host` y `Origin` que un listener ordinario de loopback.
:::

:::caution[Crea los objetos `hub` y `remoteGui` solo cuando no existan]
`ocx config set hub '{…}'` y `ocx config set remoteGui '{…}'` sustituyen el objeto completo, así que en
una instalación existente descartan en silencio los ajustes que ya estaban allí. Compruébalo antes:
`ocx config get hub` y `ocx config get remoteGui` responden `config path not found` cuando el objeto no
existe y lo muestran cuando existe. Solo entonces es seguro ejecutar la línea de siembra `'{}'` de abajo;
si el objeto existe, omítela y usa la forma anidada `hub.<field>`, que a su vez falla con
`config parent path not found: hub` cuando falta de verdad un padre. Establecer un campo anidado de tipo
matriz u objeto, como `hub.managementIngress` o `remoteGui.allowedTailscaleUsers`, también sustituye ese
campo en lugar de fusionarse con él, así que lee el valor actual antes de sobrescribirlo.
:::

```bash
ocx config set runtimeRole hub
ocx config set hostname 100.64.0.10
ocx config set corsAllowOrigins '["http://localhost:10100"]'

# A fresh standalone config has no `hub` or `remoteGui` object, and `ocx config set` does not
# create a missing parent: a nested set fails with `config parent path not found: hub`. Setting
# `runtimeRole` does not create it either. Create each object first, then set its fields.
ocx config set hub '{}'
ocx config set remoteGui '{}'
ocx config set hub.managementPublicOrigin '"https://hub-name.tailnet-name.ts.net"'
ocx config set hub.dataPublicOrigin '"https://hub-name.tailnet-name.ts.net:8443"'
ocx config set hub.managementIngress '{"enabled":true,"port":10101}'
ocx config set remoteGui.allowedTailscaleUsers '["operator@example.com"]'

# One port. Remote machines dial 100.64.0.10:10100 with their own key; the hub's own local
# processes dial 127.0.0.1:10100 with no credential, on that same port.
ocx config set unauthenticatedLoopbackListener '{"enabled":true}'

# No token to export: install provisions the hub's own data-plane token. See below.
ocx service install
ocx service status
ocx status                # the "Hub:" block summarizes every line above
```

En una configuración genuinamente vacía, puede establecer cada objeto en una llamada en su lugar:

```bash
ocx config set hub '{"managementPublicOrigin":"https://hub-name.tailnet-name.ts.net","dataPublicOrigin":"https://hub-name.tailnet-name.ts.net:8443","managementIngress":{"enabled":true,"port":10101}}'
ocx config set remoteGui '{"allowedTailscaleUsers":["operator@example.com"]}'
```

Utiliza esa forma solo cuando el objeto no exista todavía, según decida la comprobación `ocx config get` de arriba. Establecer el objeto entero **sustituye** el objeto en lugar de fusionarse con él, así que ejecutarlo contra una configuración que ya tenía `hub.managementIngress` descarta la entrada en silencio. Cuando estés adaptando una configuración existente, establece un campo a la vez: el padre ya está allí, por lo que la forma anidada funciona y no toca nada más. Establecer un campo anidado de tipo matriz u objeto también sustituye ese campo.

Dos detalles que deciden si se acepta una línea. El valor se analiza primero como JSON y vuelve a la cadena sin procesar, por lo que una URL se escribe como `'"https://…"'`: objetos, matrices, booleanos y números deben ser válidos JSON. Y `hub` y `remoteGui` son estrictos, por lo que una clave mal escrita se rechaza en el momento de la escritura como `schema_invalid: hub.<field>` en lugar de convertirse en una configuración que nunca tiene efecto. `managementPublicOrigin` y `dataPublicOrigin` deben ser cada uno un origen desnudo sin ruta, consulta o fragmento.

<a id="the-data-plane-token-provisions-itself"></a>

### Aprovisionamiento automático del token de datos

No hace falta ejecutar `export OPENCODEX_API_AUTH_TOKEN=…` antes de `ocx service install`. Cuando el servicio escucha fuera de loopback, el instalador resuelve el token de admisión de datos con esta precedencia y lo guarda en `service-api-token`, accesible solo por su propietario y con modo `0600`:

1. **`OPENCODEX_API_AUTH_TOKEN`**, si está exportado en la terminal que ejecuta la instalación. Así se conserva el valor elegido por el operador.
2. **El archivo existente `service-api-token`.** Reutilizarlo hace que `ocx service install`, `ocx service repair` y los reinicios sean idempotentes: generar otro valor invalidaría las claves por cliente ya intercambiadas con el anterior. El archivo se vuelve a comprobar antes de reutilizarlo; no se confía en él sin validarlo. Véase la comprobación de colisiones con el token de administración más abajo.
3. **Un token nuevo de 32 bytes aleatorios codificados en hexadecimal.** Esta opción elimina la necesidad de crear el token manualmente.

El comando imprime la **ruta**, nunca el valor. Tanto el plist de launchd como la unidad de usuario de systemd leen ese archivo protegido al iniciar el proceso; ninguno contiene el token literal. No pegues su valor en `ocx config show`, en la salida de la unidad o del plist, en capturas ni en paquetes de soporte. `ocx start` en primer plano también lee ese archivo: puede escuchar fuera de loopback sin que exportes el token.

Se rechaza cualquier token de datos que **coincida con el de administración**, tanto en la variable como en el archivo. El mensaje indica cómo corregir cada origen. Si la colisión está en `OPENCODEX_API_AUTH_TOKEN`, ejecuta `unset OPENCODEX_API_AUTH_TOKEN` y vuelve a iniciar. Si está en el archivo reutilizado `service-api-token`, elimina ese archivo y después ejecuta `ocx service repair`; quitar una variable no corrige el archivo. Ambas comprobaciones se ejecutan antes de omitir los requisitos de admisión por tratarse de loopback, de modo que también protegen una instalación local. El wrapper de arranque exporta el archivo como `OPENCODEX_API_AUTH_TOKEN` independientemente del hostname; una colisión impediría iniciar la API de administración.

Los dos planos usan credenciales diferentes. El token de datos admite llamadas a `/v1/*` y no permite administrar el proxy. Como el servicio aprovisiona su propio token, no hace falta exportar ninguno de los dos. Una vez que existe el archivo, `ocx service repair` no vuelve a exigir la variable de entorno.

`ocx status` muestra el estado del token sin revelar su valor: `present (file)`, `unsafe (file)` si los permisos no son exclusivos del propietario, `admin-collision (file)` si coincide con el token de administración, o `missing`. En caso de colisión también explica la consecuencia y la corrección. Este estado describe siempre el **archivo**, porque el wrapper sobrescribe el entorno antes de ejecutar el proceso. Una línea aparte indica si la terminal tiene `OPENCODEX_API_AUTH_TOKEN` establecido, que es el valor que usaría un `ocx start` en primer plano desde esa terminal.

<a id="one-port-and-the-ported-alternative"></a>

### Un puerto y la alternativa con puerto separado

`unauthenticatedLoopbackListener: {"enabled": true}` con **no** `port` es la forma *compañero*: un segundo zócalo en `127.0.0.1:<proxy port>` - el mismo número de puerto que el oyente público utiliza en la dirección tailnet. Esa es la dirección que ya escribe cada integración local, por lo que no se debe enseñar nada en el concentrador a un nuevo puerto, y un puerto mantiene toda la superficie de datos remota.

El formulario complementario se acepta solo cuando `hostname` es una dirección específica no loopback, no comodín. En `127.0.0.1`, `localhost`, `0.0.0.0` o `::` el oyente público ya tiene esa dirección de bucle, por lo que opencodex rechaza el par en el momento de la escritura y nuevamente en el inicio, nombrando la colisión, en lugar de dejar que el segundo enlace falle. En esos enlaces no necesitas al oyente en absoluto: un enlace de bucle de retorno ya admite llamadas locales.

La forma más antigua *ported* todavía funciona y es la alternativa cuando desea que las dos superficies en puertos separados:

```bash
ocx config set unauthenticatedLoopbackListener '{"enabled":true,"port":10104}'
```

La forma portada es la misma superficie no autenticada: la advertencia de host dedicado anterior también se aplica a este comando.

Con un `port` definido, las integraciones locales siguen al oyente y escriben `http://127.0.0.1:10104` en su lugar. El puerto debe ser distinto del puerto del proxy y nunca lo asigna el sistema operativo: un puerto efímero cambiaría entre reinicios mientras los servidores de aplicaciones ya en marcha conservarían el `base_url` anterior.

**Reinicie el proxy tras cambiar este campo.** Los sockets se enlazan una sola vez al arrancar y los archivos de cliente local se escriben con el valor resuelto, así que un hub en ejecución conserva su respuesta antigua. En un hub con puerto, esa es la diferencia entre que `ocx claude` llegue al oyente o reciba un `404` de él. En un servicio en segundo plano el verbo es `ocx service restart`, que siempre reinicia; consulte [operaciones del servicio en macOS](#macos-service-operations). `ocx restart` es otro verbo: reinicia el proceso del proxy que usted mismo inició, no el servicio que supervisa el gestor.

<a id="the-hubs-own-local-clients"></a>

### Los propios clientes locales del hub

Un concentrador solía ser la única máquina que no podía usarse a sí misma: `ocx claude`, Claude Desktop, Cursor, la inyección `system-env` y el asistente de visión enrutado, todos marcan `http://127.0.0.1:<port>`, que no existe cuando el oyente está vinculado a una dirección de red Tailscale. Con el oyente de loopback habilitado, trabajan en el concentrador:

```bash
ocx sync          # the hub now writes its own Codex/Grok blocks
ocx claude        # Claude Code wired to the hub's own loopback address
```

El oyente solo lleva cables de inferencia: `POST /v1/responses` y su actualización WebSocket, `POST /v1/responses/compact`, `POST /v1/messages`, `POST /v1/chat/completions`, `POST /v1/alpha/search`, `GET /v1/models` y la superficie de voz en tiempo real. `POST /v1/messages/count_tokens` se admite deliberadamente **no**, por lo que Claude Code vuelve a la estimación de token local: una pérdida cosmética, no un lanzamiento roto. `/api/*`, `/healthz`, `/readyz` y el tablero de instrumentos todos devuelven `404` allí: lecturas de administración local como la llamada de descubrimiento de `ocx claude` van a la superficie de administración autenticada con una credencial de administración, nunca a un socket no autenticado. Es por eso que la entrada de la gerencia y este oyente siguen siendo dos cosas diferentes.

Con el oyente **desactivado**, un concentrador deliberadamente no reescribe sus propias configuraciones de cliente, y cada salto nombra la puerta que lo detuvo:

```text
This machine is a hub; it does not rewrite its own Codex/Grok/Claude configs unless
unauthenticatedLoopbackListener is enabled.
```

Esa frase significa la puerta del concentrador, no su conmutador `clientIntegrations`. `ocx ensure` deja un bloque gestionado existente Grok en su lugar cuando está cerrado en lugar de despojarlo, y `ocx restore back` informa de la puerta en lugar de culpar a un escritor competidor.

<a id="acceptance-on-the-data-plane"></a>

### Aceptación en el plano de datos

Demostrar vivacidad y disposición en el oyente de datos públicos:

```bash
curl --fail --silent http://100.64.0.10:10100/healthz
curl --fail --silent http://100.64.0.10:10100/readyz
```

Un `200` de `/healthz` solo demuestra que el proceso está vivo. La aceptación de implementación también requiere `/readyz`, una autenticación `GET /v1/catalog` y una respuesta real enrutada.

<a id="tailscale-serve"></a>

## Tailscale Serve

Primero prueba que el socket de administración es solo loopback, luego publícalo a través de Serve:

```bash
ss -ltnp | grep 10101        # Linux: expected 127.0.0.1:10101 only
lsof -nP -iTCP:10101 -sTCP:LISTEN  # macOS: expected 127.0.0.1 only

tailscale serve --bg --https=443 http://127.0.0.1:10101
tailscale serve status
```

Establecer `hub.managementPublicOrigin` al origen exacto HTTPS mostrado por Serve. Agregue el inicio de sesión de Tailscale exacto del operador a `remoteGui.allowedTailscaleUsers`; una lista vacía significa que ninguna identidad remota puede acuñar una sesión. Verifique ambas direcciones:

```bash
# Negative: the loopback-only port must not be reachable through the node's tailnet address.
curl --fail --connect-timeout 3 http://100.64.0.10:10101/ && echo "unexpected exposure"

# Transport only: an identity-required dashboard may reject curl; verify it in an allowed user's browser.
curl --fail --silent --show-error https://hub-name.tailnet-name.ts.net/ >/dev/null
```

La prueba de navegador positiva debe usar una sesión Tailscale con inicio de sesión real; un `curl` desnudo puede no llevar los encabezados de identidad necesarios para la emisión automática de la sesión. El emparejamiento sigue siendo la alternativa cuando el frontend HTTPS no puede proporcionar una identidad de Tailscale confiable.

<a id="giving-the-data-listener-tls"></a>

### Proteger con TLS el listener de datos

El mapa Serve de arriba publica solo la entrada **gestión**. Ese ingreso nunca sirve `/v1/*`, `/healthz` o `/readyz`, por lo que por sí solo no le da a un cliente remoto un plano de datos utilizable. opencodex también termina no TLS de su propio: el oyente es llano HTTP y HTTPS es siempre un frontend poseído por el operador.

Servir puede ser ese frontend para el plano de datos también, en un segundo puerto HTTPS. En macOS necesita un salto extra, porque Tailscale Serve proxies solo a `127.0.0.1` - no puede apuntar al oyente que enlaza a la propia dirección tailnet del nodo, y la compilación de App Store del cliente macOS rechaza un destino remoto por completo. Ejecutar un reenviador de bucle en el concentrador y apuntar Servir en eso:

```bash
# Any loopback TCP forwarder works; socat is one. Pick a port the hub is not already using:
# with the loopback companion enabled, 127.0.0.1:10100 belongs to opencodex itself.
socat TCP-LISTEN:10110,bind=127.0.0.1,fork,reuseaddr TCP:100.64.0.10:10100 &

tailscale serve --bg --https=8443 http://127.0.0.1:10110
tailscale serve status   # expect both mappings: 443 -> 10101, 8443 -> 10110
```

**No apuntes Serve al listener auxiliar de loopback.** Existe un socket real en `127.0.0.1:10100`, pero el mapeo fallaría después de crearse: el auxiliar aplica la admisión de loopback y exige un `Host` local, mientras Serve reenvía `Host: hub-name.tailnet-name.ts.net`. El auxiliar sirve a los procesos del propio Hub, que sí envían un `Host` local. El reenviador debe llegar al listener vinculado a la dirección de Tailscale, cuya autenticación y manejo de `Host` son los adecuados para el frontend TLS.

Servir acepta un conjunto limitado de puertos HTTPS; confirmar que el mapeo fue creado con `tailscale serve status` en lugar de asumir que el puerto estaba permitido.

Dar al promotor la misma vida útil que el hub. Un trabajo de shell en segundo plano muere en el reinicio mientras que el El servicio vuelve a aparecer, lo que deja un concentrador que se ejecuta e inalcanzable sobre TLS; ejecútelo desde `launchd` o `systemd` junto `ocx service install`.

Luego conéctese con los dos orígenes establecidos por separado. El URL posicional es el origen **datos** - es donde `/readyz` y `/v1/catalog` son buscados - y `--management-url` es el origen del tablero de instrumentos utilizado para el emparejamiento y la emisión de claves. No tienen que compartir un puerto:

```bash
# Bash only: if using zsh, run bash first in this terminal.
# Bash: enter the one-time code without echoing it or putting it in shell history.
read -r -s -p 'Pairing code: ' pairing_code; printf '\n'
printf '%s\n' "$pairing_code" | ocx connect https://hub-name.tailnet-name.ts.net:8443 \
  --management-url https://hub-name.tailnet-name.ts.net \
  --pairing-code-stdin
unset pairing_code
```

Registre esos dos orígenes en el centro como `hub.dataPublicOrigin` y `hub.managementPublicOrigin`, y `ocx hub invite` los imprimirá para usted en lugar de pedirle que los recuerde.

Cuando se omite `--management-url`, se toma de la respuesta `/readyz`, que informa `hub.managementPublicOrigin`. Establecerlo explícitamente es más claro cuando los dos orígenes difieren.

**No evites el reenviador vinculando el listener de datos a `127.0.0.1`.** OpenCodex interpreta ese enlace como una instalación puramente local: deja de exigir la credencial de datos y exige que el `Host` también sea local. El frontend TLS reenvía `Host: hub-name.tailnet-name.ts.net`; por eso `/v1/catalog` responde `403 origin_rejected`, aunque `/readyz`, que no aplica esa comprobación, devuelva `200`. Puede parecer que el despliegue está sano sin poder servir un modelo. La ruta de solicitudes no lee `X-Forwarded-Host`, así que el frontend no puede corregirlo con esa cabecera. Mantén el listener en la dirección de Tailscale, donde se exige la credencial de datos y no se aplica esa comprobación de `Host`.

Esa trampa es sobre el **enlace**, y sigue siendo cierto. Obtener un conector `127.0.0.1` en un concentrador para los propios procesos del concentrador es un problema diferente, y [`unauthenticatedLoopbackListener`](#one-port-and-the-ported-alternative) es la respuesta sancionada: el enlace público permanece en la dirección de la red Tailscale con la admisión activada, y un segundo conector sirve a las personas que llaman locales. No es un objetivo TLS, por la razón dada anteriormente.

La vinculación `0.0.0.0` también funciona y elimina la necesidad de un promotor, ya que el oyente es entonces accesible en loopback también. Publica el puerto de datos en cada interfaz, por lo que lo prefiere solo dondel host no tiene otra red que le importe, y tenga en cuenta que la forma complementaria de `unauthenticatedLoopbackListener` se rechaza en un enlace comodín, porque el oyente público ya tiene `127.0.0.1:<port>` allí.

Vuelva a ejecutar las comprobaciones de aceptación contra el origen de datos HTTPS una vez que Serve esté activo: `/readyz`, un `GET /v1/catalog` autenticado y una respuesta enrutada real.

<a id="operator-owned-tsnet-certificate-proxy"></a>

### Proxy de certificado ts.net propiedad del operador

Si opera su propio proxy TLS, obtenga un certificado solo para el FQDN completo de ts.net:

```bash
tailscale cert hub-name.tailnet-name.ts.net
```

Protege la clave privada, renueva el certificado mediante el mecanismo admitido por Tailscale y reenvía únicamente a `127.0.0.1:10101`. Un proxy TLS genérico no aporta una identidad Tailscale confiable. No inventes cabeceras `Tailscale-User-*`; utiliza el emparejamiento de un solo uso vinculado al origen.

<a id="inviting-another-machine"></a>

## Invitar a otra máquina

Ejecute esto en el concentrador en lugar de escribir una línea `ocx connect` a mano:

```bash
ocx hub invite
```

Crea un código de emparejamiento de un solo uso y de corta duración e imprime el comando para ejecutarlo en la otra máquina. Para mantener el código fuera del historial del shell, léelo sin mostrarlo y pásalo por stdin:

```bash
# Bash only: if using zsh, run bash first in this terminal.
# Bash, on the other machine:
read -r -s -p 'Pairing code: ' pairing_code; printf '\n'
printf '%s\n' "$pairing_code" | ocx connect https://hub-name.tailnet-name.ts.net:8443 --management-url https://hub-name.tailnet-name.ts.net --pairing-code-stdin
unset pairing_code
```

El origen de los datos proviene de `--data-url`, luego `hub.dataPublicOrigin`, luego la dirección de enlace. Ese último recurso solo funciona cuando el enlace **es** una dirección que otra máquina puede marcar: en un enlace de loopback o comodín se resolvería con `http://localhost:<port>`, que le dice a la otra máquina que se marque a sí misma y gasta el código de un solo uso por nada, por lo que `invite` se niega e imprime la línea `ocx config set hub.dataPublicOrigin` (más el formulario `--data-url` por invitación). Un `--data-url` o `hub.dataPublicOrigin` explícito nunca se cuestiona en segundo lugar: un origen de datos de bucle de retorno es legítimo sobre un túnel SSH.

El origen de gestión es `hub.managementPublicOrigin`, y en `invite` el indicador `--management-url` es un **confirmación, no una anulación**: la concesión está vinculada al origen configurado y el intercambio se compara con él, por lo que se rechaza un valor que difiere con ambos orígenes nombrados en lugar de imprimir un código que el concentrador rechazaría.

Cada invitación exitosa también imprime el **origen del navegador vinculado** en stderr. Una concesión está vinculada a un origen, y un remoto `ocx connect` presenta `Origin: http://localhost:<its own configured port>`, por lo que si el origen vinculado no es el predeterminado `http://localhost:10100`, la otra máquina ya tiene que estar funcionando en ese puerto antes de que ejecute la línea, de lo contrario el concentrador rechaza el intercambio y el código se gasta. La nota dice qué puerto, y ofrece admitir el origen predeterminado en su lugar.

`invite` rechaza *antes* acuñando cualquier cosa cuando la configuración no puede funcionar: un `runtimeRole` que no es `hub`, un `hub.managementPublicOrigin` faltante, un origen de gestión sin bucle de retorno de texto plano, un `--data-url` mal formado, un origen de datos que sería el propio bucle de retorno de esta máquina, o ningún proxy certificado en ejecución. Una condición previa merece su propio párrafo.

**`corsAllowOrigins` tiene que nombrar el origen del navegador local de la máquina de unión.** `ocx connect` envía `Origin: http://localhost:<its own proxy port>` cuando intercambia la concesión, y las concesiones están vinculadas al origen, por lo que solo el propio `hub.managementPublicOrigin` o una entrada de bucle de `corsAllowOrigins` pueden coincidir. Sin ninguno presente, `invite` sale con un código distinto de cero, no acuña nada y nombra el comando exacto:

```bash
ocx config set corsAllowOrigins '["http://localhost:10100"]'
```

Usa el puerto en el que escucha el proxy de la máquina que **se conecta**; `10100` es el predeterminado. El bloque anterior ya lo establece. Asignar `corsAllowOrigins` reemplaza toda la lista. Si el Hub ya tiene entradas, ejecuta el comando completo que imprime `ocx hub invite`: conserva las existentes y añade el nuevo origen. `ocx config get corsAllowOrigins` muestra el valor actual.

`ocx hub invite --json` emite `{ code, expiresAt, dataUrl, managementUrl, command }` con `expiresAt` como ISO 8601. El código es un secreto: de un solo uso, cinco minutos de vida útil, tasa limitada en el concentrador, y no debe ser persistente, registrado o pegado en un problema. `--clients codex,claude` elige qué cliente configura el comando impreso apuntará al concentrador.

`invite` es una conveniencia sobre el flujo de emparejamiento existente, no un segundo mecanismo. Conduce la misma ruta local certificada que usa `ocx gui pair`, por lo que no necesita un token de administración y no tiene que exportarse a su shell. Todo en [Roles y flujo directo de datos](#roles-and-direct-data-flow) sobre rotación, revocación y desconexión se aplica sin cambios a una máquina que se unió de esta manera.

<a id="macos-service-operations"></a>

## Operaciones de servicio macOS

`ocx service install` y `ocx service repair` se pueden volver a ejecutar en un hub activo. La reparación genera primero el plist y lo compara con el guardado. Si ambos son idénticos, el archivo de token no ha cambiado y `launchctl print` confirma que el job está cargado desde ese plist, se restablecen los permisos `0600`, se actualiza el estado de instalación y se muestra `service is already loaded from the current plist; nothing to do.`. En ese caso no se modifica launchd. Las versiones anteriores descargaban incondicionalmente un job sano, convirtiendo un comando de diagnóstico en una interrupción del servicio.

**`ocx service restart` siempre solicita un reinicio.** Ya no es un alias de `repair`. Ejecuta la misma actualización y, si no hubo que recargar nada porque el job está sano y sin cambios, lo reinicia con `launchctl kickstart -k`. Después vuelve a consultar `launchctl print` para confirmar que el job sigue cargado y muestra:

```bash
ocx service restart
# ℹ️  service restarted (launchctl kickstart -k gui/501/com.opencodex.proxy).
```

Usa ese comando después de cambiar `unauthenticatedLoopbackListener`, `hostname` o `port`. El reinicio con kickstart no descarga previamente el job, por lo que evita la ventana sin registro que provocaba la reparación incondicional antigua.

`ocx service`, sin subcomando, sigue eligiendo `repair`, no `restart`: actualiza la instalación de forma idempotente y no solicita reiniciar un hub sano. Usa `ocx service repair` para corregir un job cargado desde un plist anterior o que ya no está cargado. Si está sano, no lo reiniciará.

También siguen funcionando `launchctl kickstart -k gui/$(id -u)/com.opencodex.proxy` y la secuencia `ocx service stop` seguida de `ocx service start`. El mensaje de error ofrece el primero como alternativa, pero la vía recomendada es `ocx service restart`.

En Linux y Windows no existía esta diferencia: `ocx service restart` usa respectivamente `systemctl --user restart` y la detención seguida del inicio de la tarea programada, según lo solicitado.

`ocx service status` distingue cuatro launchd estados, y el último es el que la gente malinterpretó:

| Resumen | Descripción |
| --- | --- |
| `installed and loaded` | Un dominio responde y ejecuta el comando definido en el plist actual. Estado normal. |
| `installed and loaded from an OLDER plist` | El job se ejecuta con una definición anterior. `ocx service repair` la actualiza. |
| `installed, not loaded` | Todos los dominios respondieron que el job está ausente. La reparación vuelve a registrarlo. |
| `installed; launchd state could not be verified` | No se pudo consultar `launchctl`, por ejemplo por falta de acceso al dominio `gui/<uid>`. Esto **no demuestra** que el hub esté caído: no se recomienda reparar por ese motivo ni se marca como muerto un proxy que sigue activo. |

Antes, una consulta que no se podía ejecutar se presentaba como «no cargado». Eso podía llevar a reparar un servicio sano y hacer que el actualizador iniciara otro proxy en el puerto que ya utilizaba el servicio.

<a id="headless-oauth"></a>

## OAuth sin navegador

Deshabilitar el inicio del navegador en el concentrador:

```bash
ocx config set oauthOpenBrowser false
```

1. Desde el panel de control remoto autenticado o el cliente de administración, inicie `POST /api/oauth/login` para el proveedor. El concentrador devuelve la URL de autorización y las instrucciones sin abrir un navegador.
2. Abra la URL en la máquina del operador y autorice allí.
3. Si la devolución de llamada no puede llegar al concentrador, pegue la URL o el código de redirección final en el panel de control/ CLI. Envía `POST /api/oauth/login/code` con `{provider,input}`.
4. Sondear el punto final de estado existente hasta que se complete y, a continuación, realizar una solicitud de modelo enrutado.

Para las cuentas del grupo de ChatGPT/Codex, un concentrador puede exigir en su lugar el flujo con código de dispositivo, de modo que nunca se inicie un inicio de sesión con devolución de llamada a localhost:

```bash
ocx config set codexAuthMethod device-only
```

Un concentrador en ejecución mantiene el método de inicio de sesión con el que arrancó, así que reinícielo (`ocx restart`, o reinicie el pod) para aplicar el cambio; `ocx config set` lo indica. Al añadir o volver a autenticar una cuenta del grupo desde el panel de control, o con `ocx account login openai [--id <account-id> --reauth]`, se muestran una URL de verificación y un código corto para introducir en cualquier otro dispositivo. Con `--json`, añada `--no-wait`: el inicio de sesión devuelve al momento `url` y `deviceCode`, y una espera en JSON se rechaza (y su flujo se cancela) porque no mostraría ninguno de los dos hasta el final; `--code` se rechaza del mismo modo. Quite el ajuste con `ocx config unset codexAuthMethod` y vuelva a reiniciar.

Nunca ponga el código OAuth en argv de shell, registros, texto de emisión, capturas de pantalla o evidencia de implementación. La ruta de código manual mantiene sus comprobaciones de entrada existentes de proveedor desconocido, flujo no activo, código no válido y 4096 bytes.

## Docker Compose

opencodex no publica una imagen de contenedor oficial. El repositorio mantiene un código fuente-construido [`Dockerfile`](https://github.com/lidge-jun/opencodex/blob/dev/Dockerfile), [`compose.yaml`](https://github.com/lidge-jun/opencodex/blob/dev/compose.yaml), y un estrecho `.dockerignore`. La compilación fija el índice de imagen multiplataforma Bun 1.5.0 por compendio, ejecuta el proxy como el usuario no raíz `bun`, mantiene el sistema de archivos raíz de solo lectura, elimina las capacidades Linux y publica solo el oyente de datos en el `127.0.0.1:10100` del host de forma predeterminada. El proceso en primer plano utiliza `OCX_SERVICE=1`, por lo que detener o recrear el contenedor conserva el estado Codex enrutado en lugar de restaurar una configuración de escritorio nativa. Docker proporciona supervisión; no hay ningún administrador de servicios del sistema operativo instalado en la imagen. Use Compose para reiniciar/recrear el contenedor; esto no extiende el soporte a todas las rutas de reinicio del panel.

La imagen siembra una configuración `hub` de primera ejecución que une el oyente de contenedor a `0.0.0.0`. Antes del primer inicio normal, transmita un token de plano de datos recién generado al ayudante de arranque. El ayudante acepta como máximo una línea de 4096 bytes, nunca imprime el token, se niega a reemplazar un token existente y lo persiste como el propietario canónico `service-api-token` en el volumen `ocx-state`.

El despliegue persiste dos hogares separados: `ocx-state` en `/home/bun/.opencodex` para la configuración OpenCodex, las credenciales del proveedor y el uso, y `codex-state` en `/home/bun/.codex` para el estado Codex y `opencodex-catalog.json`. La imagen y Compose establecen explícitamente `CODEX_HOME=/home/bun/.codex`, por lo que esta ruta del catálogo sigue siendo escribible con `read_only: true` y sobrevive a la recreación de contenedores. La imagen crea ambos directorios para el usuario no raíz `bun` con el modo `0700`; la propiedad del volumen existente y los permisos no se migran automáticamente.

No combine `CODEX_HOME` y `OPENCODEX_HOME`: ambos productos utilizan un nombre de archivo `auth.json` con diferentes formatos. Este cambio de empaque agrega persistencia, no un generador de catálogo. Materialice o importe un catálogo válido en `/home/bun/.codex/opencodex-catalog.json` antes de la verificación de aceptación del catálogo a continuación; sin uno, `catalog_not_found` sigue siendo la respuesta esperada.

La actualización conserva el volumen `ocx-state` existente y agrega `codex-state`; no se migran archivos automáticamente. Si una solución anterior colocó un catálogo directamente debajo de `/home/bun/.opencodex`, respalde y copie deliberadamente solo el catálogo a la nueva casa Codex, preservando el acceso solo para el propietario. No copie el `auth.json` de ninguno de los productos sobre el otro. Las implementaciones con un `CODEX_HOME` personalizado deben conservar su entorno explícito y la asignación de volumen grabable hasta que se complete la migración. Al anular `CODEX_HOME`, monte ese directorio exacto y persista el catálogo predeterminado en `${CODEX_HOME}/opencodex-catalog.json`. Si `model_catalog_json` selecciona explícitamente otro archivo, esa ruta de acceso resuelta también debe persistir.

Los volúmenes con nombre anteriores conservan los directorios predeterminados de configuración de opencodex y de estado de Codex. Si eliges otras rutas para el catálogo o para SQLite, debes darles persistencia por separado; esos volúmenes no conservan automáticamente las rutas no predeterminadas.

Cuando se ejecute sin Compose, proporcione explícitamente ambos montajes con nombre. Solo las declaraciones Dockerfile `VOLUME` crean volúmenes anónimos que un `docker run` posterior no reutiliza automáticamente. Estas opciones de montaje utilizan nombres de ejemplo independientes; para reutilizar los datos de Compose, sustituya los nombres de volumen predefinidos para el proyecto:

```sh
--mount type=volume,src=ocx-state,dst=/home/bun/.opencodex \
--mount type=volume,src=codex-state,dst=/home/bun/.codex
```

El host necesita Git y Docker Compose para un clon local, o solo Docker Compose para un contexto Git remoto. No se necesita Bun en el host ni una etapa de preparación manual. La etapa de manifiesto de solo compilación deriva el inventario canónico de la instantánea Git seleccionada, escribe el `src/generated/compatibility-version.json` sin seguimiento y verifica cada SHA-256 registrado contra el contexto de compilación de solo lectura antes de que las instrucciones de origen `COPY` puedan desreferenciar un enlace simbólico. Los archivos de entorno de ejecución copiados se verifican nuevamente dentro de la imagen. Los metadatos de Git se admiten solo para ese montaje de enlace; no `COPY` coloca `.git` en una capa de imagen, y el ejecutable de Git permanece confinado a la etapa de manifiesto.

"Git metadata" aquí significa dos archivos. El inventario canónico proviene de `git ls-files`, que lee el índice y nunca abre un objeto o una referencia, por lo que el contexto de compilación admite solo `.git/index` y `.git/HEAD`, aproximadamente 1 MB, en lugar del almacén de objetos completo del repositorio. La etapa de manifiesto los copia en un directorio Git de cero que posee y suministra los directorios vacíos `objects/` y `refs/` que requiere la verificación del repositorio de Git. Un contexto sin un manifiesto ni un índice Git falla la compilación con un mensaje que nombra ambas entradas compatibles; nunca vuelve a un marcador de posición.

Un manifiesto generado por el host existente sigue siendo compatible: la compilación lo verifica y lo usa en lugar de reemplazarlo silenciosamente. Los archivos que faltan o no coinciden, los archivos de origen adicionales ausentes del manifiesto y los enlaces simbólicos (incluidos los directorios principales) fallan la compilación. El inventario requiere `package.json`, `bun.lock` y `scripts/model-metadata.source.json`; el propio manifiesto generado es el único archivo fuente exento del inventario. No lo cometas ni lo edites a mano.

```bash
git clone https://github.com/lidge-jun/opencodex.git
cd opencodex
docker compose build
openssl rand -hex 32 | docker compose run --rm -T hub bun run docker/bootstrap-token.ts
docker compose up -d
```

Para un contexto Git remoto, establezca el argumento integrado BuildKit que conserva los metadatos de Git. Por ejemplo, reemplace el bloque de compilación del servicio con:

```yaml
services:
  hub:
    pull_policy: build
    build:
      context: https://github.com/lidge-jun/opencodex.git#dev
      dockerfile: Dockerfile
      target: runtime
      args:
        BUILDKIT_CONTEXT_KEEP_GIT_DIR: "1"
```

Establezca un puerto host alternativo sin cambiar el oyente `10100` fijo del contenedor:

```bash
OPENCODEX_PORT=10190 docker compose up -d
```

El acceso remoto es una opción explícita. Configure `OPENCODEX_BIND_ADDRESS` en la LAN o la IP de Tailscale del host, o use `0.0.0.0` para publicar en las interfaces de host **todos**:

```bash
OPENCODEX_PORT=10190 OPENCODEX_BIND_ADDRESS=0.0.0.0 docker compose up -d
```

Utiliza un firewall y un frontend TLS /tailnet autenticado antes de exponer el puerto. La anulación de enlace cambia solo la publicación del host; el oyente del contenedor sigue siendo `0.0.0.0:10100`. Cada una de estas variables se aplica solo al comando que la lleva, así que mantén ambas anulaciones en cada invocación posterior de Compose que recree el concentrador —o persístelas en el entorno de Compose— para que el servicio recreado no vuelva al puerto predeterminado. Para actualizar una implementación existente, copia primero los dos volúmenes y sigue [Actualizar el contenedor y volver atrás](#upgrade-and-roll-back-the-container); no repita la inicialización de token de una sola vez.

Configure los proveedores con el panel de control a través de un frontend de administración propiedad del operador o con comandos CLI de un solo disparo que comparten el volumen de estado. Los siguientes comandos distinguen la inicialización de una instalación nueva de las actualizaciones posteriores de campos. Sustituye los orígenes y la identidad del ejemplo antes de habilitarlos:

**Solo para un volumen nuevo:** la configuración inicial declara runtimeRole=hub, pero no contiene los objetos `hub` ni `remoteGui`. El bootstrap del token tampoco los crea. Las escrituras completas siguientes **reemplazan** esos objetos: no las ejecutes en un volumen configurado, porque podrían borrar `hub.managementIngress` u otros ajustes guardados. Sustituye los dos orígenes y la identidad del ejemplo; el origen CORS usa el puerto del proxy local del equipo que se conectará.

```bash
docker compose run --rm hub bun run src/cli/index.ts config set hub '{"managementPublicOrigin":"https://hub-name.tailnet-name.ts.net","dataPublicOrigin":"https://hub-name.tailnet-name.ts.net:8443","managementIngress":{"enabled":true,"port":10101}}'
docker compose run --rm hub bun run src/cli/index.ts config set remoteGui '{"allowedTailscaleUsers":["operator@example.com"]}'
docker compose run --rm hub bun run src/cli/index.ts config set corsAllowOrigins '["http://localhost:10100"]'
docker compose restart hub
```

En un volumen ya configurado, inspecciona primero los objetos guardados y actualiza únicamente los campos que quieras cambiar. Las escrituras anidadas conservan los campos hermanos; la lista de usuarios permitidos reemplaza esa lista, así que incluye todas las identidades que deban conservarse. Si falta un objeto, usa el inicializador solo para ese objeto ausente. Si ya existe una lista CORS, conserva sus entradas y añade el origen del equipo que se conectará como explica [Invitar a otra máquina](#inviting-another-machine).

```bash
docker compose run --rm hub bun run src/cli/index.ts config set hub.managementPublicOrigin '"https://hub-name.tailnet-name.ts.net"'
docker compose run --rm hub bun run src/cli/index.ts config set hub.managementIngress '{"enabled":true,"port":10101}'
docker compose run --rm hub bun run src/cli/index.ts config set remoteGui.allowedTailscaleUsers '["operator@example.com"]'
docker compose restart hub
```

El oyente del contenedor se une a `0.0.0.0`, por lo que ya es accesible en la propia dirección de bucle del contenedor y la forma complementaria de `unauthenticatedLoopbackListener` no se aplica allí, se rechaza en un enlace comodín. El bootstrap del token descrito antes es el contenedor equivalente al propio paso de aprovisionamiento del servicio, y también se ejecuta una vez.

No incluyas tokens en `ARG`, `ENV`, `COPY`, el YAML de Compose, el historial de imágenes ni los argumentos de comandos. No montes el socket de Docker, los directorios personales del host o de Codex, el agente SSH ni los archivos de claves de proveedores. La entrada de administración vinculada a `127.0.0.1:10101` dentro del contenedor solo es accesible mediante un frontend TLS o de tailnet situado en el mismo espacio de nombres de red; nunca publiques `10101` como atajo de acceso.

Cuando el contenedor esté sano, comprueba por separado si está listo para atender solicitudes:

```bash
docker compose exec hub bun -e \
  "const r=await fetch('http://127.0.0.1:10100/readyz');console.log(r.status,await r.text());if(!r.ok)process.exit(1)"

docker compose exec hub bun -e \
  "const t=(await Bun.file('/home/bun/.opencodex/service-api-token').text()).trim();const r=await fetch('http://127.0.0.1:10100/v1/catalog',{headers:{'x-opencodex-api-key':t}});console.log(r.status);if(!r.ok)process.exit(1)"
```

A continuación, realiza una solicitud enrutada autenticada real con un modelo configurado. Si falta el secreto o no puede leerse, un Hub que escucha fuera de loopback no debe considerarse listo. Que el proceso esté activo no basta para demostrar que puede atender solicitudes.

`docker compose down --volumes` elimina los volúmenes, incluida la configuración, las credenciales OAuth, el historial de uso, el token del plano de datos y el estado persistente de Codex. Usa `docker compose down` sin `--volumes` para conservar esos datos.

CI multiplataforma construye la imagen de origen y comprueba el inicio, la admisión de tokens de plano de datos y la recreación de contenedores utilizando un proyecto de Compose aislado con credenciales desechables. Verifica que tanto los volúmenes con nombre como un catálogo sintético sobrevivan al reemplazo. Esta comprobación no valida una cuenta de proveedor real, devolución de llamada OAuth, migración de montaje personalizada o cada arquitectura de CPU; realice la comprobación de respuesta enrutada autenticada anterior para su implementación.

<a id="upgrade-and-roll-back-the-container"></a>

### Actualizar el contenedor y volver atrás

**Antes de cada actualización**, detén el hub, conserva la imagen actual con una segunda etiqueta y copia los dos volúmenes en un archivo:

```bash
test ! -e ocx-before-upgrade.tar && test ! -d ocx-before-upgrade.sha256 &&
docker compose stop hub &&
docker image tag opencodex:local opencodex:before-upgrade &&
docker image tag opencodex:local opencodex:upgraded &&
(umask 077 && part=$(mktemp -d ./ocx-backup.XXXXXX) && trap 'rm -rf "$part"' EXIT &&
  docker compose run --rm --no-deps -T hub \
    tar -C /home/bun -cf - .opencodex .codex > "$part/tar" &&
  tar -tf "$part/tar" > /dev/null &&
  sha256sum < "$part/tar" > "$part/sha256" &&
  mv -f "$part/sha256" ocx-before-upgrade.sha256 &&
  mv -f "$part/tar" ocx-before-upgrade.tar) && echo "backup complete"
```

Continúa solo después de ver `backup complete`. Si `ocx-before-upgrade.tar` ya existe, el comando no hace nada, así que mueve antes los dos archivos de una actualización anterior. El archivo `.tar` contiene tus inicios de sesión, las claves de API y el token del plano de datos. Mantenlo privado y elimínalo cuando ya no lo necesites. El archivo `.sha256` guarda su suma de comprobación, que se comprueba antes de que la copia sustituya nada. Si tu sistema no tiene `sha256sum`, usa `shasum -a 256` en su lugar en los dos comandos.

Después actualiza el código fuente e inicia la imagen nueva:

```bash
docker compose build &&
docker image tag opencodex:local opencodex:upgraded &&
docker compose up -d --wait hub
```

`--wait` solo termina bien si pasa el healthcheck, es decir, si `/healthz` respondió con el estado `ok`. Haz también las comprobaciones de disponibilidad y de catálogo anteriores.

En su primer inicio, la imagen nueva guarda una copia del estado en `backups/`, dentro de `ocx-state`, antes de que el servidor abra nada. La copia incluye `config.json`, el manifiesto de estado y los registros de enlace entre equipos. `config.json` puede contener claves de API de proveedores y su copia conserva los mismos permisos privados. Nunca se copian `auth.json`, `codex-accounts.json` ni los archivos de tokens. Si la copia no se puede escribir y volver a leer, el servidor no se inicia y tu estado queda como estaba. Reiniciar la misma imagen no crea otra copia. Un comando propio que sustituya al comando predeterminado del contenedor omite este paso.

:::caution[Un reinicio no es una reversión]
`restart: unless-stopped` vuelve a iniciar la misma imagen con los mismos volúmenes. Por muchas veces que falle el contenedor, Docker no vuelve a una imagen ni a un estado anteriores. El healthcheck solo informa del fallo. Para volver atrás, ejecuta el comando de reversión siguiente.
:::

**Vuelve a la imagen y al estado anteriores** con un solo comando. Usa la imagen nueva para restaurar lo que la anterior no puede leer y después inicia la anterior. Se detiene en el primer paso que falle y puedes ejecutarlo de nuevo desde el principio:

```bash
upgraded=$(docker image inspect --format '{{.Id}}' opencodex:upgraded) &&
previous=$(docker image inspect --format '{{.Id}}' opencodex:before-upgrade) &&
docker compose stop hub &&
docker image tag opencodex:upgraded opencodex:local &&
{ test "$upgraded" = "$previous" ||
  docker compose run --rm --no-deps -T hub bun docker/state.ts restore; } &&
docker image tag opencodex:before-upgrade opencodex:local &&
docker compose up -d --no-build --wait hub
```

No se restaura nada si la imagen anterior puede leerlo todo o si la imagen nueva no llegó a construirse o a iniciarse. En caso contrario, solo salen de la copia los ajustes que no puede leer. Se conservan los inicios de sesión, las claves de API y el historial de uso actuales, y cada archivo reemplazado queda en `backups/update-…/live/`.

**Para retroceder más de una actualización** necesitas la imagen de ese momento. Cada comando de copia de seguridad mueve la etiqueta `opencodex:before-upgrade` a la imagen actual, así que antes de cada actualización da también a la imagen una etiqueta propia, por ejemplo `docker image tag opencodex:local opencodex:before-2027-01-15`. Lista las copias con la imagen nueva, que es la que tiene ese comando:

```bash
(current=$(docker image inspect --format '{{.Id}}' opencodex:local) &&
  trap 'docker image tag "$current" opencodex:local' EXIT &&
  docker image tag opencodex:upgraded opencodex:local &&
  docker compose run --rm --no-deps -T hub bun docker/state.ts list)
```

En el comando de reversión, añade el nombre de la copia después de `restore` y usa tu propia etiqueta en lugar de `opencodex:before-upgrade`. Una copia antigua se elimina en algún momento después de que su imagen también haya podido leer el estado de una copia posterior. Si la que necesitas ya no aparece, solo la copia de seguridad de los volúmenes de esa actualización permite volver a su imagen, como se describe al final de esta sección.

| Estado del volumen | Resultado con la imagen anterior |
| --- | --- |
| Escrito por la imagen nueva en formatos que la anterior lee | Se inicia y conserva los campos que no conoce. |
| Un archivo incluido en la copia tiene un formato más nuevo | Debe iniciarse después de la restauración. Una imagen con esta comprobación se niega a iniciarse antes. Una más antigua no comprueba nada, así que usa siempre el comando anterior. |
| Otro archivo, como el de inicios de sesión, tiene un formato más nuevo | La restauración se niega y no cambia nada. Más abajo se explica qué hacer entonces. |

Una imagen también rechaza un estado que solo puede leer una imagen posterior. En ese caso termina antes de iniciar el servidor y deja todos los archivos como están.

**Si la restauración se niega**, lee primero su mensaje. Si una restauración no terminó, no inicies todavía ninguna imagen. Termina la restauración de la copia que indica el mensaje y ejecuta después otra vez el comando para volver atrás:

```bash
docker compose run --rm --no-deps -T hub bun docker/state.ts restore update-ID
```

Si el mensaje dice que una imagen no puede leer el estado actual, ninguna copia cubre el formato más nuevo. La imagen anterior no debe iniciarse con este estado. Sigue usando la imagen nueva, que sí puede leerlo:

```bash
docker image tag opencodex:upgraded opencodex:local &&
docker compose up -d --no-build --wait hub
```

Como último recurso, puedes sustituir los dos volúmenes por la copia hecha antes de actualizar.

:::danger[Vuelven los inicios de sesión y los registros de uso antiguos]
Todo lo escrito después de la copia desaparece de los volúmenes. Un proveedor puede rechazar un inicio de sesión renovado desde entonces, y tendrás que iniciar sesión de nuevo. Los presupuestos y los créditos de reinicio usados desde entonces vuelven a contar como no usados y se pueden gastar dos veces.
:::

Guarda primero los volúmenes actuales y continúa solo después de ver `current state saved`:

```bash
test ! -e ocx-rejected.tar &&
docker compose stop hub &&
(umask 077 && part=$(mktemp -d ./ocx-backup.XXXXXX) && trap 'rm -rf "$part"' EXIT &&
  docker compose run --rm --no-deps -T hub \
    tar -C /home/bun -cf - .opencodex .codex > "$part/tar" &&
  tar -tf "$part/tar" > /dev/null &&
  mv -f "$part/tar" ocx-rejected.tar) && echo "current state saved"
```

Después sustitúyelos. Las dos primeras líneas comparan la copia con su suma de comprobación. Si fallan, no se sustituye nada y no debes usar esta copia. Si falla un paso posterior, ejecuta este comando otra vez:

```bash
test -s ocx-before-upgrade.sha256 &&
sha256sum < ocx-before-upgrade.tar | cmp - ocx-before-upgrade.sha256 &&
docker compose stop hub &&
docker image tag opencodex:before-upgrade opencodex:local &&
docker compose run --rm --no-deps -T hub sh -c \
  'find /home/bun/.opencodex /home/bun/.codex -mindepth 1 -delete && tar -C /home/bun -xpf -' \
  < ocx-before-upgrade.tar &&
docker compose up -d --no-build --wait hub
```

Tres detalles valen para todos estos comandos:

- Con `pull_policy: build`, como en el ejemplo de Git remoto, cambia antes a `pull_policy: never`. Si no, Compose vuelve a construir la versión nueva y no inicia la imagen etiquetada.
- Las etiquetas son nombres locales. `docker image inspect --format '{{.Id}}' opencodex:before-upgrade` muestra la imagen exacta, y puedes usar ese ID en lugar de la etiqueta.
- Los comandos tar usan las rutas predeterminadas. Si cambiaste `CODEX_HOME`, copia y restaura también esa ruta.

Si el contenedor informa después `Proxy ownership is unverified`, sigue [los pasos de la guía en inglés](/guides/remote-hub/#restarts-after-an-unclean-exit).

<a id="rollback"></a>

## Reversión

Inspeccione las asignaciones de servicio existentes antes de cambiarlas. `tailscale serve reset` elimina todas las asignaciones en el nodo; use un comando de eliminación compatible más estrecho cuando existan asignaciones no relacionadas.

```bash
tailscale serve status
tailscale serve reset
ocx config set hub.managementIngress '{"enabled":false}'
ocx service restart
```

Para una reversión de contenedor, conserve tanto los volúmenes de estado con nombre como sus asignaciones. Una imagen anterior todavía puede usar `CODEX_HOME=/home/bun/.codex` cuando ese directorio permanece montado; no vuelva a un archivo de composición anterior que elimine el montaje Codex. No fusione las casas ni vuelva a ejecutar el token bootstrap. Para una reversión del servicio, detenga el servicio de la sucursal y repare la versión anterior contra el mismo `OPENCODEX_HOME`. Deshabilitar la entrada de administración o Servir no requiere cambiar el oyente de datos.

<a id="troubleshooting"></a>

## Solución de problemas

- **Hub abajo:** `ocx connect status` todavía muestra la conexión guardada. `ocx disconnect` puede restaurar el estado local sin conexión; no puede revocar la clave remota.
- **Catálogo Stale:** `ocx sync` mantiene un último catálogo válido solo para fallos transitorios del concentrador. Las fallas de autenticación, esquema, tamaño y protocolo son errores difíciles y nunca vuelven a los proveedores locales.
- **Token giratorio o recuperación `.prev`:** vuelve a ejecutar `ocx connect rotate` con un código de emparejamiento o token de administración. No edite ni elimine ninguno de los candidatos de token antes de que finalice la sonda de recuperación.
- **Desajuste de protocolo:** actualizar el lado más antiguo nombrado por el mensaje `hub-too-new` o `hub-too-old`. La negociación falla antes de que el token, el catálogo, el diario o el estado del cliente escriban.
- **Código de emparejamiento perdido o quemado:** ejecutar `ocx hub invite` de nuevo. Las concesiones son de un solo uso y los fallos repetidos son de velocidad limitada sin revelar si existe un código.
- **`ocx hub invite` dice `No loopback browser origin is admitted for pairing`:** el concentrador no admite el origen del navegador de bucle de retroceso, por lo que una concesión vinculada al origen nunca podría igualar. Nada fue acuñado. Ejecuta el comando completo `ocx config set corsAllowOrigins` que imprime el error: conserva los orígenes existentes y añade el del puerto del proxy de la máquina que se conecta. Véase [Invitar a otra máquina](#inviting-another-machine).
- **`ocx hub invite` dice que el origen de los datos anunciados sería el propio bucle de retorno de esta máquina:** el bind es solo loopback o un comodín y `hub.dataPublicOrigin` no está definido, por lo que no hay dirección para anunciar y nada adivina una red Tailscale o LAN. Nada fue acuñado. Establecer `hub.dataPublicOrigin`, o pase `--data-url` para esta invitación solamente.
- **El intercambio del equipo que se conecta se rechaza y consume el código:** la autorización estaba vinculada a otro origen. Revisa la línea `Bound browser origin:` de la invitación: indica el puerto que debe usar el otro equipo o propone admitir `http://localhost:10100` en el Hub.
- **`ocx hub invite` rechaza un `--management-url`:** en un concentrador ese indicador confirma `hub.managementPublicOrigin` en lugar de anularlo, porque la concesión está vinculada al valor configurado. Cambie la configuración o suelte la bandera.
- **`ocx claude` en el concentrador se inicia de forma nativa Codex / Claude, o el concentrador se niega a escribir sus propias configuraciones de cliente:** `unauthenticatedLoopbackListener` está desactivado. El mensaje de omisión nombra la puerta. Habilite el oyente y reinicie el proxy (`ocx service restart` en una instalación de servicio).
- **`ocx claude` en el concentrador obtiene `404` del oyente:** el proxy sigue siendo el proceso que comenzó antes de que existieran los cables del oyente, o antes de que el puerto cambiara. Reinicie con `ocx service restart` - ver [macOS operaciones de servicio](#macos-service-operations).
- **`ocx service repair` muestra `nothing to do` sin reiniciar el proceso (macOS):** es lo esperado. Reparar un job sano no cambia nada deliberadamente. Para reiniciarlo, usa `ocx service restart`: reinicia el job cargado y muestra `service restarted (launchctl kickstart -k …)`. Solo si falla, usa como alternativa manual `launchctl kickstart -k gui/$(id -u)/com.opencodex.proxy`, tal como indica el error.
- **`ocx service install` rechaza `OPENCODEX_API_AUTH_TOKEN`:** ese valor es un token de administrador de administración. `unset OPENCODEX_API_AUTH_TOKEN` y reejecutar; el servicio proporciona su propio token de plano de datos. Véase [El propio token del plano de datos](#the-data-plane-token-provisions-itself).
- **El Hub rechaza el arranque y `ocx status` muestra `admin-collision (file)`:** `service-api-token` contiene el token de administración, por lo que OpenCodex mantiene cerrada su API de administración. Elimina ese archivo y ejecuta `ocx service repair` para aprovisionar un token de datos. Eliminar la variable de entorno no corrige una colisión cuyo origen es el archivo.
- El emparejamiento de **Plain HTTP se negó:** sobre HTTP no loopback se rechaza completamente, y no hay ninguna bandera que opte por salirse de él. Ponga el origen de la administración detrás de HTTPS o pare sobre loopback. Los tokens de administrador nunca se envían por encima de HTTP.
- **`403 origin_rejected` de `/v1/catalog` mientras que `/readyz` devuelve `200`:** el listener de datos está vinculado a loopback detrás de un frontend TLS. Véase [Dar al oyente de datos TLS](#giving-the-data-listener-tls).
- **Finalizó la sesión remota:** Iniciar sesión o emparejar de nuevo. El cierre de sesión y la expiración invalidan solo la sesión del navegador, no una clave de datos del cliente.
- **Revocación excepcional después de la desconexión:** usa la página **Enrutamiento → Claves API** del panel de control central. Es el único camino de revocación posterior a la desconexión.

<a id="usage-from-a-connected-client"></a>

### Uso desde un cliente conectado

`ocx usage` lee el concentrador conectado con la clave de datos registrada de este cliente. La salida humana identifica la fuente del concentrador y el alcance de la clave del cliente; `--json` devuelve los mismos datos de alcance. Los filtros de rango, superficie, proveedor / modelo y los límites personalizados `--since` / `--until` permanecen disponibles. Los desgloses de cuentas y los registros de otros clientes no se comparten. Un concentrador antiguo o no disponible produce un error explícito en lugar de sustituir el uso local; actualice el concentrador si no admite esta lectura.

El endpoint de datos de solo lectura es `GET /v1/usage`. Usa `x-opencodex-api-key` con una clave de cliente configurada; se rechazan las claves globales del entorno y las de administración. Acepta `range`, `surface`, `provider`, `model`, `since` y `until`. Rechaza opciones desconocidas o repetidas e identificadores de clave elegidos por quien hace la solicitud. Las filas demasiado grandes que se omiten conservan el aviso explícito de historial incompleto.

Usa `GET /v1/usage/windows` en el listener de datos del concentrador para consultar la cuota de suscripción en caché de una sola cuenta del proveedor. Envía una clave de cliente configurada en `x-opencodex-api-key` o `Authorization: Bearer`. Asigna a la clave un solo proveedor permitido y deja vacía su lista de modelos permitidos. La ruta devuelve `401` para otras credenciales, incluidos el token compartido de la instancia y los tokens de administración. Una clave válida recibe `404 usage_windows_not_a_hub` en instalaciones autónomas o de cliente.

Si un proveedor llega a la selección de cuentas y tiene varias cuentas registradas, el concentrador devuelve `403 usage_windows_account_scope_required`. Los proveedores deshabilitados y las cuentas sin una lectura verificada para la credencial OAuth actual devuelven una lista `windows` vacía. Las lecturas de cuota de Kiro caducan a los diez minutos. Después de reiniciar, una lectura en caché cuya pertenencia a la credencial no se haya verificado permanece oculta hasta que haya una lectura verificada. Cada fila indica el porcentaje consumido, el estado del límite de esa ventana y la hora de reinicio en milisegundos Unix. El uso adicional mensual de Anthropic se omite porque el proveedor no informa de su hora de reinicio.

El proveedor OpenAI puede mostrar la única cuenta registrada en el grupo de ChatGPT. Sus etiquetas son `ChatGPT Weekly`, `ChatGPT Monthly` y, para la ventana corta, `ChatGPT 5-hour` si la observación correspondiente indica 18 000 segundos o `ChatGPT Short window` si la duración es distinta o desconocida. Remote Link permite `/v1/usage` y excluye `/v1/usage/windows`.

Las credenciales de uso del cliente se envían solo por HTTPS o loopback HTTP. Tanto la solicitud como la respuesta deshabilitan el almacenamiento en caché.

<a id="pairing-this-browser-with-a-hub"></a>

### Emparejar este navegador con un hub

La inscripción de la máquina y la autenticación del navegador son independientes. El panel de emparejamiento nombra el concentrador y muestra un comando `ocx gui pair --origin` para el origen exacto abierto actualmente en su navegador. Ejecute ese comando en el concentrador o envíelo al operador del concentrador y solicite un código de emparejamiento único. Pegue ese código en el panel; una clave de datos API o un token de administración no es un código de emparejamiento.

Mientras la autenticación del navegador está pendiente, el panel de control no recomienda reiniciar un cliente conectado saludable. Completar el emparejamiento actualiza los datos del panel de control de inmediato, incluido un error de autenticación previamente almacenado en caché. La expiración de la sesión vuelve al emparejamiento; la denegación de permiso mantiene su propia guía de configuración de acceso. Otras actualizaciones fallidas pueden mostrar los últimos datos recibidos con un aviso de datos obsoletos y una acción de reintento.

Si se ha intercambiado el código pero la validación de Remote Link no está disponible temporalmente, mantenga la página abierta y use **Reintentar validación**. Esto comprueba la sesión pendiente del navegador sin gastar otro código de emparejamiento. Las respuestas a los desafíos de Cloudflare también mantienen la sesión pendiente para reintentar. Emparejar solicitudes de intercambio y validación cada vez después de 10 segundos, incluida la lectura del cuerpo de la respuesta, para que el formulario vuelva a ser utilizable. Un tiempo de espera de validación mantiene la sesión instalada pendiente para **Reintentar validación**; una respuesta de intercambio que llega después de su tiempo de espera no puede instalar credenciales. Si el concentrador rechaza definitivamente la sesión con HTTP 401 o 403, el panel de control restaura la sesión del navegador anterior solo mientras el traspaso aún posee el estado de sesión actual y no se ha reemplazado por un inicio de sesión, cierre de sesión o cambio de destino más reciente; solicite al operador del concentrador un código nuevo para este origen del navegador. Un intercambio de emparejamiento captura la revisión actual de la sesión y el objetivo antes de enviar el código; las respuestas retrasadas no pueden reemplazar una sesión después de que cambie la revisión. El arranque automático de descubrimiento y la recuperación de fondo siguen la misma regla, incluyendo cambiar los objetivos de ida y vuelta; ninguno anula el cierre de sesión. El cierre de sesión pendiente y completado suprime la recuperación automática hasta que cambie un nuevo inicio de sesión explícito o un nuevo objetivo. Un tiempo de espera de recuperación informa de una sesión no disponible solo si su solicitud sigue siendo actual, no cancelada y sin credenciales; los resultados de arranque tardío se descartan.

Si un oyente auxiliar no puede enlazar, los nombres de inicio `unauthenticatedLoopbackListener` o `hub.managementIngress` y la dirección real. Corregir ese oyente o liberar su dirección; cambiar solo el puerto proxy público no repara un puerto auxiliar fijo. Los bloques de escucha mal formados editados a mano advierten y permanecen desactivados mientras se conservan las configuraciones no relacionadas.

<a id="return-a-hub-to-standalone"></a>

## Devolver un Hub al modo independiente

Ejecuta `ocx hub disable [--json]` en el concentrador para eliminar `hub`, `unauthenticatedLoopbackListener`, `runtimeRole` y `hostname` juntos en una escritura validada. La configuración del proveedor, el puerto y las claves API guardadas se conservan. Se rechaza una configuración de cliente o independiente sin cambios.

Las claves no llevan un origen de inscripción verificado y los nombres son editables. Para revocar las claves de cliente, primero inspeccione los ID con `ocx access key list --json` y, a continuación, seleccione explícitamente cada ID:

```sh
ocx hub disable --revoke-clients --client-key <client-key-id> --json
```

Repita `--client-key` para varios clientes. Con las claves guardadas presentes, `--revoke-clients` sin ID seleccionados se niega antes de cambiar la configuración. Las identificaciones desconocidas también se niegan. Solo se eliminan las teclas seleccionadas y sus rotaciones pendientes; la salida contiene metadatos seguros en lugar de secretos. El comando imprime el paso de reinicio para el supervisor detectado; no reinicia el proxy. Revisión `tailscale serve status` y otros frontends externos para asignaciones a puertos hub antiguos. La configuración y revocación persistentes se aplican al proxy en ejecución después del reinicio; Los registros de enlace remoto y los túneles permanecen sin cambios.

<a id="remember-and-service-recovery"></a>

### Recordar el dispositivo y recuperar el servicio

**Recordar este dispositivo** funciona en `hub.managementPublicOrigin` porque el listener de administración es la entrada de confianza del Hub. Una instancia independiente detrás de un proxy que termina TLS necesita `dashboardTrustedProxy`; un Hub ignora ese ajuste. Consulta [Recordar detrás de un proxy inverso](/es/guides/web-dashboard/#remember-behind-a-reverse-proxy).

`invite` lee el origen del archivo, pero el Hub en ejecución valida contra su configuración de inicio. Después de cambiar `hub.managementPublicOrigin` o `corsAllowOrigins`, reinicia antes de invitar. `ocx config set` recuerda el reinicio para esas claves y `hub.managementIngress`.

En macOS, `launchctl bootout` regresa antes de terminar el proceso y `launchctl print` puede indicar que el trabajo ya no existe mientras aquel drena. Un reinicio inmediato podría producir `Bootstrap failed: 5`. La recuperación espera entre un número acotado de intentos: tras `launchctl bootout gui/$(id -u)/com.opencodex.proxy`, una llamada a `ocx service restart` o `ocx service repair` recupera el trabajo. Si el cierre nunca termina, devuelve el diagnóstico en lugar de esperar indefinidamente.

<a id="restarts-after-an-unclean-exit"></a>

### Reinicios después de un cierre inesperado

El contenedor ejecuta el proxy como PID 1. Una caída, OOM o fallo del nodo puede dejar `ocx.pid` y `runtime-port.json` con ese PID. El siguiente inicio solo recupera automáticamente un registro de una ejecución anterior del mismo contenedor cuando la versión registró su entorno: un reinicio dentro del mismo pod sin reiniciar el nodo, o el mismo contenedor Docker/Podman reiniciado —incluido `docker restart`, una política de reinicio o un reinicio del host— con un identificador aleatorio de capa escribible, como Docker `overlay2` y Podman. El almacén de imágenes containerd de Docker numera las capas, por lo que ese caso se rechaza.

Los demás casos fallan con `Proxy ownership is unverified; startup refused`: un pod de reemplazo, un contenedor Compose recreado, el regreso de un pod tras reiniciar el nodo, otro nodo o un registro de una versión anterior. Confirma primero que ningún proceso siga sirviendo ese directorio y después aparta una sola vez los dos archivos de propiedad para reiniciar. Mantén un único escritor por volumen: un `Deployment` compartido debe usar `strategy: Recreate` o `maxSurge: 0`. No compartas estado entre procesos en un mismo espacio de red, sidecars, distribuciones WSL, clones de una instantánea de VM ni equipos con el mismo nombre. En Compose, `volume-nocopy` evita que Docker rellene un volumen vacío con el estado incluido en la imagen.

- Si `ocx hub invite` informa `Minting a pairing code failed (origin-refused)`, reinicia con el comando que imprime el error y vuelve a invitar: el origen permitido en memoria puede preceder a un cambio reciente. `(rate-limited)` indica el límite de ocho códigos por minuto o de códigos sin usar; espera a que se usen o caduquen a los cinco minutos. `(rejected)` es otro rechazo.
