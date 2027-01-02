---
title: "Dashboard web"
description: "Dashboard de opencodex para gestionar el proxy, proveedores, modelos, delegación, cuentas, uso y registros."
---

opencodex incluye un dashboard web local, una aplicación Vite/React en `gui/` servida por el proxy. Permite gestionar proveedores, cuentas de Codex/ChatGPT, el catálogo de modelos, sidecars, subagentes y tráfico de solicitudes.

<a id="opening-it"></a>

## Abrirlo

```bash
ocx gui
```

El comando abre en el navegador la dirección del proxy en ejecución: `http://127.0.0.1:<port>` por defecto o `http://[::1]:<port>` si escucha en una dirección literal de loopback IPv6. Estas direcciones literales conservan el origen configurado que exige el emparejamiento local del navegador. Si está habilitado el acceso de administración del hub, abre `http://127.0.0.1:<management port>`. Si hace falta, inicia primero el proxy. Para desarrollar, puedes ejecutar el servidor de la GUI por separado contra un proxy activo; inicia cada comando en su propia terminal:

```bash
ocx start
```

Mantén el proxy en ejecución en esa terminal. En una segunda terminal, inicia el servidor de desarrollo del dashboard:

```bash
bun run dev:gui
```

<a id="sign-in"></a>

## Iniciar sesión

Cuando el proxy escucha en la dirección local predeterminada de loopback (`localhost` / `127.0.0.1`), el dashboard no pide un token. El proxy incorpora sesiones de GUI de corta duración en la página servida y las renueva automáticamente cuando caducan o se reinicia. Solo un dashboard que escucha en un hostname fuera de loopback requiere el token de administración: `OPENCODEX_ADMIN_AUTH_TOKEN` o el archivo generado automáticamente `~/.opencodex/admin-api-token`.

Si el dashboard remoto necesita esa credencial, muestra un formulario de contraseña estándar para que el gestor de contraseñas del navegador pueda ofrecer guardarla y completarla. El dashboard conserva el token únicamente en memoria y nunca lo escribe en `localStorage` ni en `sessionStorage`. Guardarlo depende exclusivamente del navegador o del gestor de contraseñas.

**Recordar este dispositivo** está desactivado por defecto. En un dashboard HTTPS directo (o en loopback local), intercambia el token de administración por una cookie de dispositivo emitida por el servidor, HttpOnly y SameSite=Strict, y una prueba independiente del dispositivo guardada en el localStorage de este sitio. Las cookies HTTPS son Secure y están restringidas al host. Ni la cookie ni la prueba son el token de administración, y ninguna funciona por sí sola. Las cookies se comparten entre los puertos de un mismo hostname; la prueba, limitada al origen, vincula el dispositivo recordado al origen de este dashboard. Aun así, conviene usar un hostname exclusivo. El token de administración nunca se escribe en localStorage ni sessionStorage. Si el almacenamiento del navegador no está disponible o no puede guardar la prueba, Recordar indica que no está disponible.

El archivo privado dashboard-sessions.json almacena hashes de la cookie, la prueba, la credencial de administración y la identidad del navegador, el origen del servidor y una caducidad fija de 30 días. Volver a abrir la aplicación de Safari añadida a la pantalla de inicio reanuda una sesión breve de GUI mientras ese registro sea válido. Las sesiones recordadas no pueden aprobar acciones que requieren consentimiento: estrellas de GitHub, consumo de créditos de restablecimiento, cambios en la capa de prompts, inicio de sesión de Meta Muse, cambios de compatibilidad de escritorio o validación de cuotas. Para esas acciones, usa una sesión local o emparejada nueva. Los diálogos de restablecimiento desactivan el uso y lo indican cuando el inicio de sesión actual no lo permite. Un proxy independiente que escucha en todas las interfaces (`0.0.0.0` o `::`) no inicia esa sesión por sí solo. Abre el dashboard en `http://127.0.0.1:<port>`, a través de `ssh -L <port>:127.0.0.1:<port> <server>` si está en otro equipo, ejecuta `ocx gui pair --origin http://127.0.0.1:<port>` en una terminal de ese equipo e introduce el código en el diálogo de restablecimiento. La sesión dura cinco minutos. OpenCodex rechaza las conexiones que no llegan desde loopback, incluidas las de un puerto publicado de contenedor (usa la red del host) y las de un proxy inverso. Un proxy vinculado a una sola dirección que no es de loopback no puede emitir ninguna de las dos sesiones: usa el [rol de hub](/es/guides/remote-hub/) con emparejamiento por HTTPS o inicio de sesión de Tailscale. En una máquina compartida, no cambies a un bind de loopback solo para esto: no comprueba las claves API del proxy, por lo que cualquier usuario local podría usarlo. Los dashboards de otro origen o retransmitidos y el HTTP remoto sin cifrar no admiten Recordar. La caducidad, un cambio de identidad del navegador o la rotación del token de administración seguida de un reinicio del servidor obligan a iniciar sesión de nuevo.

Cuando **Olvidar este dispositivo** en la barra lateral o en la barra de acciones móvil tiene éxito (al igual que cerrar la sesión), revoca de inmediato el registro y todas las sesiones reanudadas desde él, y elimina la prueba del navegador. Si falla el cierre de sesión, conserva la prueba para que puedas reintentarlo. El servidor sincroniza el contenido del registro antes de publicar el cambio; la persistencia de la entrada del directorio tras un cierre inesperado se garantiza solo en la medida de lo posible. Las claves antiguas de tokens bearer recordados se eliminan sin leerlas ni migrarlas. Úsalo únicamente en un dispositivo de confianza. Esto no hace que Safari ofrezca autocompletar contraseñas.

Una sesión ya emitida que siga siendo válida en los demás aspectos puede usar **Olvidar este dispositivo** incluso después de un cambio del User-Agent del navegador; el acceso ordinario y la reanudación siguen exigiendo la identidad original del navegador.

<a id="remember-behind-a-reverse-proxy"></a>

### Recordar tras un proxy inverso

La opción `dashboardTrustedProxy`, solo en una instancia independiente y con activación explícita, indica el origen exacto del navegador y las IP desde las que conecta el proxy:

```json
"dashboardTrustedProxy": {
  "origin": "https://ocx.example.com",
  "proxyAddresses": ["192.168.1.20"],
  "trustHeaders": ["x-forwarded-proto"]
}
```

- `origin` debe ser un origen `https://` exacto, sin ruta, comodines o credenciales; se rechaza `http://`.
- `proxyAddresses` contiene las IP del proxy vistas desde este equipo, `127.0.0.1` si es local, sin rangos, comodines ni hostnames. Una IP distinta no se trata como proxy aunque envíe esos encabezados.
- Por defecto se lee `Host`; conserva el original. `x-forwarded-host` en `trustHeaders` selecciona `X-Forwarded-Host`; `x-forwarded-proto` exige además `X-Forwarded-Proto: https`.
- Un encabezado `X-Forwarded-Host` o `X-Forwarded-Proto` contradictorio o con varios saltos rechaza la solicitud aunque no sea de confianza.
- Para un puerto no predeterminado con `x-forwarded-host`, reenvía también el puerto; en nginx usa `$http_host` en vez de `$host`.
- Si el proxy sirve HTTP sin cifrar para ese host, exige `x-forwarded-proto` para rechazarlo.
- Solo se respeta en bind fuera de loopback, con token de administración. Hub lo ignora y usa su listener de gestión.

Recordar sigue exigiendo el token; un certificado de cliente en el proxy no otorga acceso por sí solo. Se mantienen Origin, caducidad de 30 días, Olvidar y restricciones de consentimiento. `ocx config set` rechaza valores inválidos; una edición manual inválida desactiva la opción. Reinicia OpenCodex tras cambiarla.

<a id="finding-the-admin-token"></a>

### Encontrar el token de administración

Solo necesitas este token cuando el proxy escucha fuera de loopback. Un dashboard local no lo pide. Si uno local solicita autenticación, consulta [Cuando un panel local no puede iniciar una sesión](#when-a-local-dashboard-cannot-start-a-session).

El proxy genera el token la primera vez que se inicia. Por diseño, no lo imprime. Puedes leerlo desde su archivo:

```bash
cat ~/.opencodex/admin-api-token
```

Si `OPENCODEX_HOME` está establecido, la ruta es `$OPENCODEX_HOME/admin-api-token`. En Windows, la ubicación predeterminada es `%USERPROFILE%\.opencodex\admin-api-token`. Un token generado consta de `ocx_admin_` seguido de 43 caracteres. Si un archivo no tiene ese formato, el proxy lo rechaza en lugar de regenerarlo silenciosamente.

Para elegir el valor, establece `OPENCODEX_ADMIN_AUTH_TOKEN` antes de iniciar el proxy. La variable tiene prioridad: en ese caso no se lee ni se crea el archivo. Usa un valor diferente de la credencial de datos (`OPENCODEX_API_AUTH_TOKEN` o una clave API configurada); se rechaza la reutilización de una misma credencial en ambos planos.

Ningún comando de la CLI imprime el token. `ocx doctor` solo informa si hay una credencial, sin revelar su valor.

<a id="when-a-local-dashboard-cannot-start-a-session"></a>

### Cuando un panel local no puede iniciar una sesión

El dashboard en `localhost` obtiene su propia sesión y no debería pedir un token. Si no puede iniciar una sesión, la causa es la dirección utilizada: el proxy no reconoció la solicitud como loopback. Abre la dirección exacta que muestra el proxy al iniciar, normalmente `http://127.0.0.1:<port>`, y usa ese host y puerto en lugar de una IP de la red local o un alias.

## Panel

El panel abre en **Inicio**. Sus marcadores de `/classic` reciben una redirección HTTP 302 a `/`.

### Barra lateral contraíble

En pantallas de más de `760px`, contraer la barra lateral (con el botón de la franja superior o con `Cmd+B` en macOS / `Ctrl+B` en Windows y Linux en la aplicación de escritorio) reduce la columna de navegación de `232px` a una barra fija de iconos de `56px` a la izquierda, sin ocultar la navegación:

- **Marca y botón superiores**: en Windows, Linux y el navegador, la marca queda centrada en la franja superior de `56px` y el botón para expandir pasa al pie de la barra. La aplicación de escritorio de macOS mantiene los botones de ventana y el botón de contraer en la franja superior.
- **Navegación y búsqueda**: la barra centra el botón de búsqueda del menú (`Cmd+K` / `Ctrl+K`; se cierra con `Escape`, con el botón de cerrar o al hacer clic fuera) sobre los iconos centrados de **Uso diario**, con descripciones emergentes y una barra izquierda que marca la página activa.
- **Menú de ajustes avanzados**: el botón **Ajustes avanzados** contraído abre un menú flotante con **Detalles del proxy**, **Motor y entorno de ejecución**, **Asesor** y **Toda la configuración**, que se recorre con las flechas, se abandona con `Tab` y se cierra con `Escape`.
- **Ventanas del pie**: los botones compactos **Proxy** y **Preferencias y enlaces** (`...`) abren ventanas flotantes con el estado y los controles del proxy (incluidas las etiquetas de detención y recarga), el selector de idioma, el selector de tema, la fila de GitHub y versión, y el indicador de actualización. Las pantallas estrechas (`760px` o menos) conservan el panel lateral deslizante para móviles.

<a id="dashboard-layout"></a>

## Diseño de panel

La barra lateral tiene ocho entradas diarias, en orden: **Inicio**, **Enrutamiento**, **Proveedores**, **Modelos**, **Cuentas y límites**, **Subagentes**, **Uso y registros** y **Enlace remoto**. La categoría **Ajustes avanzados** contiene **Detalles del proxy**, **Motor y entorno de ejecución** (`#engine`), **Asesor** y **Toda la configuración**. **Inicio** incluye **Arranque** (`#startup`). **Enrutamiento** muestra las integraciones de clientes, la lista de configuración y Claude como pestaña. **Uso y registros** agrupa Uso, Registros, Sesiones y Almacenamiento. **Enlace remoto** agrupa Enlace remoto (`#remote`) y Espacio de trabajo remoto (`#remote-workspace`, si está disponible). Se conservan `#codex-set`, `#claude`, `#claude/code` y `#claude/desktop`; el marcador antiguo `#claude/settings` abre Code y `#claude/account` redirige a `#providers?provider=anthropic&tab=accounts`.

La medición del tiempo hasta la primera salida de Responses incluye texto, razonamiento, argumentos de funciones transmitidos y entradas de herramientas personalizadas. Por tanto, un turno que solo llama a herramientas puede tener esa medición aunque no genere prosa. Los deltas vacíos y los avisos de inicio de herramienta no activan el temporizador. Se mide la primera salida observada por el proxy, no el comienzo del razonamiento oculto ni la velocidad exacta de generación del modelo.

La vista general usa tarjetas de estado y filas de ajustes de ancho completo. En pantallas amplias, las etiquetas comparten una columna y los controles de modelo y esfuerzo otra. En pantallas estrechas, los controles pasan debajo de sus etiquetas y conservan el orden de lectura. Las versiones largas se acortan visualmente; pasa el puntero por la etiqueta o el valor para leerlos completos.

<a id="quota-summary-bar"></a>

### Barra de resumen de cuotas

En la parte superior de cada página, salvo Inicio, una línea muestra la cuota que le queda a cada proveedor, por ejemplo `OpenAI 31% restante` y `Claude 54% restante`. Lee los mismos informes de `GET /api/provider-quotas` que la página Proveedores, cada 60 segundos mientras la pestaña está visible, y nunca fuerza una actualización al proveedor.

- Cada indicador muestra una ventana preferida entre las informadas: primero la semanal, luego la mensual, la de cinco horas y, por último, una ventana con nombre propio del proveedor o sus créditos prepagados.
- El indicador cambia a ámbar cuando queda un 30 % de la cuota y a rojo cuando queda un 10 %.
- Pasa el puntero o enfoca el indicador con el teclado para ver todas las ventanas informadas, la hora de lectura y, cuando se indique, la hora de reinicio. El detalle sigue abierto al mover el puntero hacia él, incluso al cruzar la separación visual. En una pantalla táctil, el primer toque abre el detalle.
- Haz clic, o toca por segunda vez, para abrir la pestaña Cuentas de ese proveedor. El enlace **Abrir gestión de cuentas** del detalle abre la misma pestaña; se puede alcanzar con Tab y activar con Enter. Escape cierra el detalle y devuelve el foco al indicador si estaba dentro.
- La barra permanece en una línea. Si no caben los indicadores, desplázala horizontalmente o usa los botones « y » de los extremos.
- Tras una respuesta apta de API con clave enviada por el proxy a OpenAI, xAI, Groq, Anthropic o Mistral, la barra agrupa las lecturas por clave y modelo. Cada ventana muestra **restante / límite** o identifica el único valor conocido, incluso si es cero. Se omiten las ventanas sin ninguna de estas dos cifras. Los valores medidos previamente conservan su hora original de observación y quedan obsoletos al restablecerse; el servidor conserva cada observación durante un máximo de 24 horas. Si falla una consulta del panel, puede seguir mostrándose la instantánea anterior. Estas lecturas solo se muestran: no activan consultas ni afectan al enrutamiento. Para una clave del llavero, la lectura se vincula a la credencial ya almacenada en la caché de enrutamiento y se oculta cuando no se puede verificar esa identidad. Un reemplazo externo en el llavero no es visible hasta invalidar dicha caché; mientras tanto, tanto el enrutamiento como la lectura usan la credencial almacenada. Al vaciar la caché, las lecturas se ocultan hasta que el enrutamiento vuelva a leer cada clave. Una nueva lectura coincidente puede restaurar las observaciones conservadas; se descartan las respuestas recibidas mientras la clave no está verificada.
- Se omiten los proveedores sin informe de cuota ni cifras de límite o saldo restante. Si no hay nada que mostrar, la barra se oculta.
- El extremo derecho muestra la hora de la última lectura del dashboard. Se vuelve ámbar si falló la lectura más reciente y se siguen mostrando los datos anteriores.

<a id="what-you-can-do"></a>

## Lo que puedes hacer

| Zona | Lo que hace |
| --- | --- |
| **Resumen del panel** | Modo multiagente, estado en línea, versión, tiempo de actividad, recuento de proveedores, total de 30 días de token, proveedores activos y modelos nativos/enrutados disponibles. |
| **Retención del razonamiento nativo** | Activa por separado el reenvío de razonamiento cifrado al cambiar de modelo nativo o de cuenta. Ambas opciones están desactivadas por defecto; la retención entre cuentas es experimental. Véase [el ámbito de configuración](/es/reference/configuration/server/#native-reasoning-retention). |
| **Delegación de subagentes** | Elija un modelo nativo o enrutado y un esfuerzo de razonamiento opcional compartido por la guía de delegación OpenCodex y el opt-in nativo predeterminado separado. Este no es un router proxy por spawn; ver más abajo. |
| **Sidecares** | Elija el modelo de búsqueda web y el esfuerzo más el modelo de descripción de la visión. Los cambios se aplican en la siguiente solicitud. |
| **Mantenimiento** | Resincroniza el catálogo de Codex, revisa advertencias de configuraciones locales del proyecto, consulta versiones latest o preview y actualiza con reinicio opcional. Con el reinicio habilitado, se conservan el enrutamiento de Codex y su catálogo durante el reemplazo del paquete, para que Codex siga viendo los modelos enrutados. El proxy reiniciado asume esa configuración; si no vuelve a iniciarse, `ocx stop` restaura Codex nativo. En Desktop, la entrada de actualización abre la página de actualización de la aplicación nativa. |
| **Seguridad de inicio** | Mostrar si el enrutamiento Codex inyectado sobrevive a un reinicio, con servicio separado y estado del lanzador más comandos de reparación exactos. |
| **Bandeja Windows** | Instale una bandeja de inicio de sesión por usuario para iniciar, detener, reiniciar, acceder al panel y el estado del proxy con un solo clic. La bandeja es un controlador, no un servicio de reinicio proxy. |
| **Codex autostart** | Permitir que se ejecute una shim de lanzador Codex ya instalada `ocx ensure`. Este conmutador no instala un servicio de shim o de fondo. |
| **Telemetría** | En **Detalles del proxy** (`#proxy-telemetry`), activa o desactiva compartir estadísticas anónimas y consulta la vista previa JSON. El aviso inicial solo guarda al pulsar **Continuar** (`PUT /api/telemetry`); cerrarlo no registra nada. Consulta [Telemetría y privacidad](/es/guides/telemetry/). |
| **Proveedores** | Añade, edita, habilita, deshabilita y elimina proveedores; solo los habilitados pueden ser predeterminados. Gestiona grupos de cuentas OAuth y de claves API cuando se admiten. Si eliminas el proveedor predeterminado, se selecciona el primer proveedor habilitado restante; si no hay ninguno, se rechaza la eliminación y se conserva el actual. Los ajustes del proveedor permiten desactivar el descubrimiento en vivo cuando su catálogo `/models` no existe, tarda demasiado o es demasiado grande. En Claude (Anthropic) OAuth, cada cuenta conectada muestra sus propias barras de cuota de cinco horas y semanal: el uso corresponde a cada credencial. Si falla una consulta, se conservan las últimas barras válidas y se marcan como no disponibles hasta que una actualización tenga éxito. La actualización de cuotas omite las cuentas OAuth en pausa y las claves API deshabilitadas; las filas omitidas sin una lectura en caché siguen sin estar disponibles, pero no afectan al resultado de la actualización. La actualización informa de un fallo si una cuenta OAuth sin pausar o una clave API habilitada que admita consultas de cuota tiene una lectura no disponible. Cuando no hay un proveedor seleccionado, la vista general ofrece **Actualizar todas las cuotas**, que fuerza una nueva consulta del servidor para cada proveedor configurado. Si falla la consulta a un proveedor, se conserva su última fila válida. El estado informa de que la comprobación terminó, sin afirmar que todos los valores sean nuevos; la antigüedad de cada fila indica la vigencia de sus datos. |
| **Añadir proveedor** | La búsqueda abarca las cinco pestañas: ACP / SDK, Cuentas, API gratuita, API de pago y Local. Los resultados se agrupan por pestaña con su recuento, y la pestaña seleccionada se mantiene. Presiona ArrowDown en el cuadro de búsqueda para enfocar la primera acción disponible de los resultados. Se omiten los botones desactivados. Si no hay acciones disponibles, el foco permanece en el cuadro. Los proveedores CLI de suscripción y ACP (incluido Claude Code CLI) aparecen en **ACP / SDK** con la indicación de suscripción de CLI; al seleccionarlo, el panel aclara que `claude -p` usa la suscripción de Claude con la que iniciaste sesión (para facturar por clave API, usa `anthropic-apikey` en **API de pago**). Las herramientas que se ejecutan localmente (Ollama, vLLM, LM Studio, oMLX, Rapid-MLX y LiteLLM) tienen su propia pestaña **Local** al final. Las notas largas se muestran en dos líneas y se pueden ampliar con un clic. |
| **Autenticación de Codex** | Añade cuentas al grupo de ChatGPT/Codex, elige la cuenta de la próxima sesión y actualiza las cuotas de 5 horas, 1 semana y 30 días. Puedes activar o desactivar el cambio de cuenta por cuota, elegir un umbral de entre 1 y 100 % y configurar el cambio de cuenta ante fallos transitorios. |
| **Subagentes** | Define las primeras 16 prioridades de `spawn_agent` mediante `subagentModels`, con modelos nativos sin prefijo o modelos enrutados con espacio de nombres. No es una lista de permitidos: las posiciones libres pueden completarse con filas visibles del catálogo. El panel **Límites del flujo de trabajo para subagentes** controla los turnos simultáneos, las solicitudes al modelo y los subagentes distintos permitidos por tarea en cada ventana de 10 minutos. Consulta [Límites del flujo de trabajo](/es/reference/configuration/server/#workflow-limits). |
| **Modelos** | Alternar GPT nativo y modelos enrutados, establecer listas de proveedores y límites de contexto, elegir v1/base/v2 y configurar el límite de hilos v2. La página distingue un catálogo guardado en el concentrador, un catálogo obtenido por este cliente y la activación en un cliente en ejecución. Una marca de tiempo fetch no prueba que incluya la última función de guardado del concentrador, y la activación en entorno de ejecución se muestra como no verificada. Los proveedores configurados permanecen visibles como grupos de modelo cero cuando la detección está desactivada o no devuelve filas. |
| **Registros** | Actualizar automáticamente las solicitudes recientes con tokens, el esfuerzo solicitado y (cuando esté disponible) el esfuerzo de salida efectivo, el modelo resuelto, el proveedor, el estado, la identificación de la solicitud, la duración y los detalles del error. La vista de detalle incluye el campo exacto del cable de razonamiento cuando el adaptador emite uno. Filtrar por ID de conversación/sesión opaca (cuando el cliente envía uno) a tokens total y costo de lista-precio estimado para el anillo de registros cargado actualmente. |
| **Uso / Depuración** | Inspeccione la cobertura y las tendencias de uso de token. La tabla Modelos de la página de Uso también divide cada modelo en tokens de entrada, tokens de salida, aciertos de caché, escrituras de caché y tasa de aciertos de caché; un guion significa que la telemetría de caché para esa métrica no está disponible. O habilite el transporte de proveedores y los diagnósticos de extracción de uso. |
| **Almacenamiento** | Desglose de solo lectura del espacio usado en CODEX_HOME: sesiones, archivos, bases de datos y adjuntos. La limpieza opcional de archivos permite previsualizar el N% más antiguo y enviarlo después a cuarentena en `CODEX_HOME/.trash` (opción predeterminada), o eliminarlo definitivamente mediante una casilla de confirmación explícita. La **política de autolimpieza** requiere activación y está **desactivada de forma predeterminada** (`storageCleanupPolicy.enabled`); configura el umbral, el objetivo, la programación y el modo en Almacenamiento, o selecciona **Ejecutar ahora**. Las entradas en cuarentena se pueden restaurar desde esa página (JSONL e hilos). Las sesiones activas son de solo lectura. La limpieza y la restauración se rechazan mientras Codex mantiene bloqueada la base de datos `state_*.sqlite` más reciente o activa. |
| **Motor y entorno de ejecución** | Vista de solo lectura en `#engine` dentro de **Ajustes avanzados**, con seis tarjetas operativas alimentadas por `GET /api/system/runtime` y `GET /api/feature-safety`, y el cambio de motor bloqueado en Bun TypeScript (`ts`). Consulta [Motor y entorno de ejecución](#engine-and-runtime). |
| **Detener** | Detiene de forma ordenada el proxy y el servicio en segundo plano instalado, restaura Codex nativo y termina el proceso (`POST /api/stop`). En Windows con el backend del Programador de tareas, el dashboard rechaza la acción y pide ejecutar `ocx stop`: el contenedor puede volver a iniciar el proxy al terminar la tarea, y la parada debe ejecutarse fuera de ese proceso para comprobar que no reaparezca antes de restaurar la configuración del cliente. Si el proxy pertenece a OpenCodex Desktop, también se rechaza la acción porque la aplicación lo iniciaría de nuevo; usa **Detener proxy** o **Salir** en la bandeja de la aplicación. Ninguno de estos rechazos modifica la configuración. |

Si no se pueden incluir algunos registros de uso, las vistas de Uso, Dashboard, espacio de trabajo del proveedor, catálogo de proveedores y claves API muestran una advertencia, incluso si no queda ningún registro legible. Los recuentos, las fechas y las clasificaciones de uso reflejan únicamente los registros legibles. **Modelos → Instantánea de los más usados → Aplicar orden** rechaza guardar una instantánea incompleta; elige otro orden o repara el historial antes de volver a intentarlo.

<a id="engine-and-runtime"></a>

### Motor y entorno de ejecución

Abre **Ajustes avanzados → Motor y entorno de ejecución** (`#engine`) —también accesible desde el menú flotante de **Ajustes avanzados** y la búsqueda del menú— para consultar una vista de solo lectura alimentada por `GET /api/system/runtime` y `GET /api/feature-safety`.

Bun TypeScript (`ts`) sigue siendo el entorno de ejecución predeterminado. El control **Cambiar motor (bloqueado)** permanece bloqueado y muestra textualmente los `blockers[]` devueltos por el servidor, sin calcular elegibilidad en el navegador.

Seis tarjetas operativas muestran cada área de forma independiente en sus estados de carga, error, desconocido y reportado, mostrando **Desconocido** ante campos ausentes o nulos en lugar de inventar `0` o un estado saludable:

1. **Motor**: entorno activo (`Entorno Bun TypeScript (ts)`), versión, commit de compilación, hora de inicio, rol de ejecución, concesión del directorio (ámbito local) y el control bloqueado con los `blockers[]` del servidor.
2. **Núcleo de cómputo (`ocx-core-wasm`)**: backend, versión de ABI, estado activado/cargado, estado y compilación del manifiesto, SHA-256 del artefacto, motivo de respaldo, responsabilidades activas/compatibles y **Copiar diagnósticos** (JSON sin secretos).
3. **Procesos auxiliares**: recuentos de procesos `ocx-acp` y auxiliares rastreados, resumen de Remote Link (`ocx-child`, rol, escucha y túneles) y acceso directo **Abrir Remote Link** (`#remote`).
4. **Almacenamiento**: estado y esquema del manifiesto de estado, última escritura, almacenes registrados/conocidos, formatos de `ocx.db`, `usage-index.sqlite` y registro de uso, y **Abrir Almacenamiento** (`#storage`).
5. **Actualizaciones y recuperación**: instalador, canal de publicación, estado del trabajo de actualización, registro de arranque/reversión y elegibilidad, y enlace directo **Abrir /recovery** a `/recovery`.
6. **Seguridad de funciones e interruptores**: estado de `feature-safety.json`, interruptores activos desde el archivo y `OCX_DISABLE_FEATURES`, avisos por archivo ilegible o no válido, alertas ante fallos de actualización y el indicador de reinicio requerido.

En ámbito remoto (`scope: "remote"`), el servidor omite los detalles estrictamente locales (como `blockers[]`, la concesión del directorio, el manifiesto de `ocx-core-wasm`, los recuentos de procesos propios y los formatos por almacén). La pantalla muestra el recuento de bloqueos informado por el servidor cuando está disponible, indica que los detalles requieren una sesión local y marca los campos omitidos como **Desconocido**.

<a id="account-selection"></a>

### Selección de cuenta

La selección de cuenta se comparte con el enrutamiento de solicitudes. Elegir manualmente una cuenta OAuth se aplica a la siguiente solicitud, incluso si hay un grupo habilitado. Una cuenta válida no se sustituye solo porque otra cuenta OAuth genérica tenga más cuota disponible. Si la cuenta devuelve 429, la conmutación automática todavía puede seleccionar otra cuenta utilizable aunque el grupo esté desactivado. Una selección automática confirmada se refleja de inmediato en el dashboard, sin esperar al temporizador de actualización de cuotas. Las solicitudes ya enviadas al proveedor conservan sus credenciales originales.

<a id="inspecting-sessions-and-subagents"></a>

### Inspeccionar sesiones y subagentes

Abre **Uso y registros → Sesiones** para inspeccionar prompts, respuestas, llamadas a herramientas y estimaciones de caché. La captura empieza desactivada. Actívala antes de enviar las solicitudes que quieras comparar. Un enlace desde Registros puede abrir una sesión capturada, pero no puede recuperar una solicitud hecha antes de que empezara la captura.

La lista de sesiones agrupa los subagentes capturados bajo su sesión principal. En la línea temporal de solicitudes, despliega **Subagentes** para abrir un hijo o usa **Sesión principal** para volver. Cada agente tiene su propia línea temporal y su recuento de tokens. Un hijo sigue accesible cuando su sesión principal ya no está en el historial conservado.

Una solicitud puede enviar solo los mensajes más recientes. El inspector sigue un ID de respuesta o de mensaje registrado y puede deducir un vínculo a partir de un resultado de herramienta inequívoco. Marca el historial incierto o parcial. En [Responses](https://developers.openai.com/api/reference/resources/responses/methods/create), revisa la solicitud actual para ver las instrucciones y las herramientas. Los [hilos de Messages](https://platform.claude.com/docs/en/build-with-claude/message-threads) conservan el prompt de sistema inicial y las herramientas. La vista reconstruida es una estimación basada en lo que observó el proxy. La vista de JSON sin procesar, cuando está disponible, muestra la solicitud capturada antes de la reconstrucción, sujeta a la redacción y a los límites de tamaño. Un cambio en el prefijo por sí solo no demuestra que un proveedor haya fallado en su caché.

El material capturado puede incluir mensajes privados y resultados de herramientas. La redacción solo cubre patrones conocidos. La persistencia en disco guarda archivos comprimidos y sin cifrar en `OPENCODEX_HOME/session-inspector/sessions`. Desactivar la captura detiene las nuevas grabaciones. Si la última captura supera el límite de disco tras la compresión, puede permanecer en memoria mientras quepa en el presupuesto de memoria.

El inspector estima el tamaño de los datos de diagnóstico una vez descomprimidos. Admite hasta 16 MiB por turno, 64 MiB por sesión y 128 MiB en total. Puede descartar copias sin procesar y turnos anteriores ya completados, omitir una respuesta o saltarse una captura nueva si los turnos activos agotan el presupuesto. Estos límites solo se aplican al inspector. El cliente sigue recibiendo la respuesta. Si una sesión guardada es demasiado grande para cargarla, **Borrar todo** aún puede eliminarla del disco.

Al retirar una sesión de la memoria puede quedar una copia en disco. Para eliminar solo esa copia, usa el ID de la sesión si el inspector puede verificar el archivo. La reducción de los límites de sesiones o turnos también se aplica a las copias guardadas dentro del presupuesto de lectura. Revisa los archivos guardados si el inspector no puede leerlos.

Si al eliminar una sesión recibes un error 409, el inspector no ha podido verificar la eliminación. Desactivar la persistencia en disco no elimina los archivos anteriores. Si un turno se trasladó después de desactivarla y el original sigue guardado, el inspector conserva la sesión en memoria. Puede quedar una copia anterior fuera de la lista. Mantén la versión actual del proxy mientras resuelves el conflicto. Si el límite de sesiones dejó fuera el original, aumenta el límite para que ambas copias se carguen al reiniciar y vuelve a intentarlo. El error 501 indica que esta versión no puede completar la operación de forma segura. Si reducir el límite ocultaría una captura protegida, el proxy también puede devolver un error 501 sin cambiar la configuración.

Antes de volver a una versión anterior del proxy, termina las eliminaciones pendientes y revisa las capturas guardadas. Las versiones anteriores pueden leer una sesión trasladada sin comprobar su ubicación previa. Si la eliminas desde una de esas versiones, podría quedar una copia anterior. Usa **Borrar todo** solo si quieres eliminar todas las capturas.

Elimina una sesión para borrar su captura. **Borrar todo** también elimina las capturas guardadas que el panel no pudo cargar. Conserva la configuración y los archivos cuyos nombres no siguen el formato de las capturas, como `session.backup.json.gz`. Un archivo llamado `backup.json.gz` sí se considera una captura. Si no se puede eliminar un archivo, el panel continúa con los demás e informa del error. Las capturas en memoria se borran aunque no se pueda acceder a la carpeta. El aviso de error sigue visible al actualizar la vista. Cuando vuelvas a tener acceso al almacenamiento, vuelve a pulsar **Borrar todo**.
Hazlo antes de reiniciar el proxy, ya que al arrancar puede volver a cargar los archivos que queden en el disco.

En Linux, el borrado requiere acceso de lectura al directorio abierto a través de `/proc/self/fd`. Si no está disponible, restablece el acceso o usa un entorno compatible con la misma carpeta de datos antes de volver a intentarlo. El proxy no borra archivos mediante rutas sin verificar.

En Windows ARM64, **Borrar todo** en el proxy nativo vacía la memoria pero no puede eliminar las capturas guardadas. Detén el proxy antes de revisar `session-inspector/sessions` en la carpeta de datos de OpenCodex. La versión x64 para Windows puede borrar los archivos de captura normales. Cuando los atributos nativos están disponibles, el panel excluye los puntos de reanálisis de la carga, del cálculo de espacio y del borrado. ARM64 puede mostrar algunos como capturas normales. Antes de reiniciar ARM64, comprueba si quedan capturas en la carpeta aunque el borrado en x64 haya terminado correctamente. No modifiques los destinos de las redirecciones.

En los proxies antiguos, **Borrar todo** solo elimina las sesiones cargadas y requiere al menos una sesión cargada.


<a id="filtering-request-logs"></a>

### Filtrar registros de solicitudes

En las solicitudes de Codex, la columna de razonamiento etiqueta el esfuerzo inicial `disabled` del cliente como **Persistente**. Pasa el cursor sobre la etiqueta para ver el valor registrado. Un cambio posterior aparece como un paso aparte, por ejemplo **Persistente → high**. Esto identifica el modo solicitado y no confirma cómo ejecutó la solicitud el proveedor. Un valor de salida `disabled` por sí solo también puede proceder de un mapeo del proveedor.

En **Registros**, abre una solicitud de inicio de sesión de Codex y comprueba **Información básica → Solicitud de Daybreak Blue** y el modelo que respondió. La preferencia guardada en el chat no demuestra que el cliente haya solicitado Blue en este turno. La fila distingue si faltó la selección de Blue, se solicitó el programa estándar, no hubo una cuenta con permiso confirmado, el envío se detuvo o se perdió la selección antes del envío. Tras enviar Blue, la respuesta puede confirmarlo, indicar el programa estándar, omitir la confirmación o incluir valores contradictorios. Un estado HTTP 200 o un registro anterior sin este campo no permiten confirmar el uso de Blue.

Usa el alias de Daybreak o indica `access_programs.cyber=daybreak_blue` con un modelo compatible. Para un modelo concreto, el grupo aplica sus preferencias entre las cuentas con permiso confirmado para ese modelo, también en los reintentos. Las rutas directas y las cuentas fijadas conservan sus restricciones.

Si una solicitud local de Codex omite el programa, OpenCodex consulta el ajuste de Daybreak del hilo actual, incluso en turnos automáticos y en la compactación nativa. Deben coincidir el identificador del hilo sin archivar, el proveedor de OpenAI y el modelo. Desactivar Daybreak surte efecto en la siguiente solicitud. Las selecciones explícitas de Estándar, Blue o Red tienen prioridad. Un hilo hijo no hereda el ajuste del padre. Si el hilo no se puede verificar, se conserva la solicitud original. La consulta no se aplica a claves de API, redirecciones por políticas ni otros proveedores.

Los detalles de una solicitud priorizan una causa reconocida de fallo del proveedor sobre un mensaje genérico de error del proxy. Siempre muestran los envíos físicos cuando su recuento es válido; si falta o no es válido, indican **No disponible**, no cero. **Reintentos** cuenta los envíos posteriores al primero solo cuando hay un único intento registrado de forma completa y coherente. Si hay varios intentos, resultados pendientes, inconsistencias o una normalización con pérdida de información, el recuento se omite. Una causa persistida desconocida utiliza el encabezado correspondiente al estado HTTP, sin mostrar atribuciones en bruto.

**Motivo del proveedor** muestra una condición clasificada, como límite de tasa, cuota o créditos agotados, exceso de contexto, ubicación no admitida, verificación de cuenta requerida o modelo no disponible. **Detalle del fallo** muestra texto redactado por el proxy, como un timeout de inactividad o un límite de bytes; las filas nuevas no guardan el mensaje de error original del proveedor. Los archivos `usage.jsonl` antiguos aún pueden contenerlo, pero el dashboard lo descarta al leerlos.

Para `upstream_reset_replay_refused`, tanto el HTTP 429 predeterminado como el HTTP 502 opcional conservan la causa del fallo de la solicitud y del intento `transport-ambiguous`, con permiso de reenvío `refused-ambiguous`: el proveedor puede haber procesado ya el turno. Un 429 auténtico del proveedor sigue clasificado como `rate-limit`, con permiso de reenvío `permitted`.

Si Codex cambia de cuenta después de un HTTP 402, los detalles de recuperación del intento muestran **Cuota de cuenta agotada (402)**. También se contabiliza como una recuperación de cuota en las métricas exportadas.

Los filtros de registros combinan superficie, solicitudes interceptadas, proveedor, modelo exacto, estado, tiempo, velocidad e identificador de conversación sobre el búfer de solicitudes cargado. Las opciones de proveedor y modelo también incluyen los intentos de fallback. Los modelos se comparan sin distinguir mayúsculas ni espacios al principio o al final, pero no se aceptan coincidencias parciales. Las opciones que desaparecen del búfer se restablecen a Todos.

El campo de conversación también acepta enlaces `codex://threads/<id>`, como los que genera la opción de Codex para copiar el enlace de sesión. Se ignoran el envoltorio del enlace y sus metadatos, como `?hostId=…`, y se compara únicamente el identificador del hilo. Es el mismo valor que extrae una búsqueda con `ocx logs filter --conversation`.

Las ventanas temporales abarcan los últimos 15 minutos, una hora o un día. Se actualizan cada 30 segundos mientras la pestaña Registros está activa, incluso con la actualización automática desactivada. Usan la marca de tiempo del proxy incluida en la respuesta de registros y avanzan con el tiempo transcurrido en el navegador, para que una diferencia entre relojes no desplace el límite. Con un proxy antiguo que no envía esa marca, se usa el reloj del navegador hasta recibir una muestra válida. La velocidad corresponde a los tokens de salida por segundo durante toda la solicitud: menos de 15, de 15 a menos de 50, o al menos 50. Si hay un filtro de velocidad activo, se excluyen los valores no disponibles. Éxito significa 2xx; error significa 4xx o 5xx.

La lista de registros y la tabla de intentos identifican cada estimación de decodificación como **Ventana de generación** o **Después de la salida visible**. Los detalles usan **Velocidad de salida durante la generación (est.)** o **Velocidad de salida después de la primera salida visible (est.)**. Las respuestas antiguas en caché sin método de medición muestran **Tiempo desconocido** y **Velocidad de salida (est.; método de medición desconocido)**. Una nota bajo la velocidad explica el método; no aparece si la velocidad no está disponible.

Si el proxy observó ambos extremos, divide los tokens de salida entre la duración desde el primer elemento o bloque de salida, incluido el razonamiento, hasta el último delta. Las filas antiguas sin esa ventana usan el tiempo entre el primer token visible y el final de la solicitud. Son observaciones del proxy, no tiempos internos del proveedor: siempre son estimaciones y una ventana inferior a un segundo se muestra como no disponible. Ambos numeradores incluyen los tokens de razonamiento informados, por lo que los dos métodos no son directamente comparables. No se reescriben los registros históricos ni se inventan marcas de tiempo ausentes. La columna tok/s de extremo a extremo y el filtro de velocidad anteriores no cambian.

Los filtros activos muestran el recuento correspondiente del total cargado. Restablecer filtros restaura todo filas y devuelve el foco del teclado al control de toda la superficie; “Sin solicitudes coincidentes” difiere de un anillo de registro vacío. Utilice las teclas de flecha o Home/End en el selector de superficie. Estos controles no consultan registros históricos más allá del anillo cargado.

El selector de idioma incluye **Português** (portugués brasileño, `pt-BR`). El navegador lo selecciona automáticamente si está configurado en portugués y aún no guardaste otro idioma compatible.

**Español** usa español neutro. Si el navegador está configurado en una variante como `es-BO`, `es-MX` o `es-ES`, el panel la detecta, salvo que ya tengas un idioma compatible guardado en `ocx-lang`. El idioma del documento es `es` y las fechas de restablecimiento de cuotas usan el formato regional español.

<a id="linking-to-a-section"></a>

### Vincular a una sección

Las secciones del panel tienen enlaces directos: `#dashboard` abre Vista general, y `#dashboard/providers` y
`#dashboard/models` abren las otras dos secciones. Al recargar, usar un marcador o volver atrás se conserva la sección. **Registros** funciona de la misma manera con `#logs` y `#logs/debug`. Los marcadores antiguos a `#providers/workspace` ahora abren `#providers`.

Valores de costos en **Registros** y **Uso** son equivalentes de lista-precio de API calculados a partir de tokens notificado. Una solicitud OpenAI Ultrafast usa el múltiplo Ultrafast publicado de la tarifa Standard para su modelo y la fecha de la solicitud, en lugar del recargo Priority. Un nivel autoritativo en la respuesta del proveedor decide el precio, así que una respuesta autoritativa Standard conserva el precio Standard, igual que un rechazo explícito de Ultrafast. Solo cuando la respuesta no informa un nivel autoritativo ni lo rechaza, el precio sigue el nivel Ultrafast que envió el proxy y **Registros** marca ese valor como estimado. Un nivel solo solicitado conserva el precio Standard. Para un intervalo de uso personalizado, el servidor debe confirmar las horas de inicio y fin solicitadas. Si un proxy de ejecución anterior no admite esos límites, el panel de control y CLI rechazan su informe; Actualizar y reiniciar ese proxy antes de volver a intentarlo. Restablecer un precio de modelo manual afecta solo a modelo, conservando otras tasas ahorradas independientemente. Los **Uso** Las tablas de resumen y Modelos/Proveedores muestran el rendimiento de salida de extremo a extremo del historial de uso para el rango y los filtros seleccionados: salida sumada tokens dividida por segundos de reloj de pared sumados, no un promedio de tasas individuales. El recuento de muestras se mide por intentos (o solicitudes de filas heredadas sin intentos); se excluyen las muestras que carecen de salida finita positiva tokens o duración. Un guión significa que no hay muestra calificada o el servidor devolvió una tasa inutilizable. Esto incluye la espera de predecodificación y no es una velocidad de decodificación estimada.

En **Registros**, si un Combo combina cargos por créditos y por tokens, `≥` indica que al menos un intento valorado por tokens tiene un límite inferior conocido. Cada uno de los demás intentos valorados por tokens debe tener un límite inferior conocido o un importe calculado sin estimaciones y con datos de caché observados.

Las tablas de modelos y proveedores de **Uso** muestran la parte del costo que se pudo estimar para cada fila. Si el proxy informa la cobertura de precios, junto al importe aparece el número de solicitudes excluidas por falta de una tarifa aplicable o de datos de consumo utilizables. El consumo medido solo parcialmente (`unreported` o `unsupported`) no se valora; una parte potencialmente facturable cuyo costo se desconoce excluye toda la solicitud del recuento con precio de esa fila.

Un intento sin datos de consumo que nunca llegó al proveedor, o que recibió un error HTTP antes de generar salida y sin una interrupción del stream, tiene un costo conocido de cero. No añade costo ni excluye la parte medida de otro intento de la misma solicitud. En cambio, una cancelación del cliente (499), o un intento cuya respuesta empezó o terminó sin estado ni datos de consumo, pudo generar un cargo: ese costo desconocido sí excluye la solicitud del recuento con precio. Un rechazo seguido de un envío exitoso y medido aporta el costo de ese envío al resumen aunque el estado de consumo agregado sea `unreported`. En el resumen general, una solicitud formada solo por rechazos de costo conocido cero sigue sin medición; no se convierte en una estimación confirmada de cero dólares.

Una fila con todas las solicitudes excluidas muestra un guion y su recuento, no una estimación de cero dólares. Un cero mostrado sí representa una estimación calculada. Un proxy antiguo que no informa la cobertura muestra solo un guion, sin recuento: así se distinguen la cobertura ausente, una fila completamente excluida y una estimación cero confirmada. Son estimaciones de tarifa pública, no recibos ni pruebas de un cargo real; pueden aplicarse cuotas de suscripción o créditos del proveedor.

La atribución de uso conserva el modelo y proveedor resueltos por el servidor: los tokens pertenecen al proveedor que atendió la solicitud, no necesariamente al nombrado al entrar. El dashboard conserva el nombre y el uso originales sin adivinar qué modelo se ejecutó. Para un nombre no resuelto que contenga barras, el precio de un modelo de **otro proveedor** no basta para estimar el coste; sí puede aplicarse el precio del proveedor exacto o uno configurado. Las proporciones de modelos se calculan dentro del proveedor seleccionado. Una solicitud a un nombre reservado `policy/` desconocido falla antes de contactar al proveedor; se conserva el uso histórico.

El proveedor seleccionado **Descripción general** y **Uso** tabuladores muestran **Uso de la cuenta corriente** debajo de la Estadísticas de uso. **Cuentas** y **Claves API** muestre la cuota propia de cada credencial soportada, incluyendo saldos de crédito. La visión general de todo el proveedor todavía muestra la capacidad combinada cuando está disponible; no se sustituye por una lectura de cuenta corriente faltante. Búsqueda sin soporte, sin pasivo observación, carga, búsqueda fallida con valores conocidos por última vez y cero medido están separados estados. **Control de cuotas completado** significa la lectura settled—not que una observación pasiva se convirtió en nuevo o que todas las mediciones anteriores se actualizaron.

<a id="model-visibility"></a>

## Visibilidad del modelo

Los **Modelos** Los switches muestran la visibilidad final de Codex: un modelo enrutado solo está activado cuando su lista de proveedores lo incluye (o no está configurada) y no está desactivado. Activar un modelo reconcilia ambos filtros atómicamente; **Todos en** borra la lista de proveedores para que los modelos recién descubiertos también estén encendidos.

Los interruptores responden de inmediato y puedes seguir cambiando modelos mientras los cambios se guardan en segundo plano, en el orden en que haces clic. La confirmación aparece cuando la cola termina y la lista se actualiza con el estado del servidor. Si un guardado falla, se muestra un error y se restaura el estado del servidor cuando puede leerse. Espera esa confirmación antes de salir de **Modelos** o cambiar de servidor: los cambios que sigan en cola y aún no se hayan enviado se descartan al salir.

La pestaña **Todos** (`#models/overall`) muestra en una sola lista todos los modelos de todos los proveedores, en el mismo orden que el catálogo, con un cuadro de búsqueda, un filtro **Todos** / **Activados** / **Desactivados** y el mismo interruptor. Ambas pestañas leen el mismo estado y comparten una cola de guardado, así que un cambio hecho en una se ve en la otra al instante.

<a id="managing-models-in-a-provider-workspace"></a>

Si se conoce el precio de al menos un modelo del proveedor, **Solo gratis** muestra los modelos con tarifas completas y todas a cero. OpenCodex evalúa `pricing`, `metadata.pricing` y `cost.text` en conjunto. Una tarifa positiva, incluida la de caché, excluye el modelo. También se excluyen los modelos con precios desconocidos o incompletos. Solo en OpenCode Go basta con `cost.text`.

### Administrar modelos en un espacio de trabajo de proveedor

La pestaña **Modelos** de un proveedor muestra todos sus modelos, también los desactivados, cada uno con el mismo interruptor que la página **Modelos**; ambas páginas leen y escriben el mismo estado. Un interruptor guarda al instante. Hasta que terminan ese guardado y la recarga posterior, los demás interruptores, **Añadir** y **Eliminar** esperan, de modo que solo hay un cambio en curso; elegir otro proveedor no lo cancela, pero salir de la página **Proveedores** antes de que termine puede cancelar la solicitud; la siguiente carga muestra si se guardó. Desactivar un modelo solo cambia la visibilidad del catálogo: no elimina la definición ni cambia la política de enrutamiento directo. **Gestionar la visibilidad en modelos** abre la página **Modelos**.

**Eliminar** borra la definición personalizada almacenada. El modelo nativo o descubierto en vivo que había debajo puede volver a aparecer, por lo que el recuento de modelos puede quedar igual.

**Añadir** guarda una definición personalizada; no anula una desactivación ni una regla de selección del proveedor que ya existan. Por lo tanto, un modelo guardado puede seguir desactivado; actívalo con su interruptor. Todavía se guarda un guardado confirmado con una actualización de catálogo fallida: siga la actualización mensaje en lugar de añadirlo de nuevo. Si el cambio no se puede confirmar, actualice el estado del modelo antes de volver a intentarlo.

El recuento de modelos del proveedor es el número de entradas únicas no desactivadas en el modelo actual. inventario devuelto por el servidor, antes de buscar o mostrar truncamiento. No es el proveedor tamaño de lista de permisos, un recuento de descubrimiento en vivo o prueba de que se descubrió una entrada de origen. Selección Las insignias y la información de descubrimiento permanecen separadas de esa cuenta.

Ese recuento aparece en la lista de proveedores. El encabezado de la pestaña **Modelos** del proveedor muestra en cambio cuántos modelos están activados sobre el total: el total cuenta todas las entradas listadas, también las desactivadas, y un modelo está activado con la misma regla que en la página **Modelos**: no está desactivado y es un modelo nativo, su proveedor no tiene lista de permitidos o la lista lo incluye.

<a id="delegation-picker-vs-spawn-routing"></a>

## Selector de delegación vs enrutamiento de generación

El selector **Delegación de subagentes** guarda las preferencias orientativas `injectionModel` e `injectionEffort`, este último opcional. **Guía multiagente de OpenCodex** controla por separado si aparecen en la guía de los turnos v2 aptos. El texto incorporado nombra preferencias sin ordenar cambios de modelo; no garantiza qué argumentos enviará Codex a `spawn_agent`. Borrar el modelo también borra el esfuerzo.

La opción **Usar como valores predeterminados de subagentes nativos de Codex** está desactivada de forma predeterminada. Si OpenCodex administra el enrutamiento activo, aplica la misma selección a los valores nativos de `[agents]` en la siguiente sincronización o reinicio. Respeta la configuración de proveedores externos del usuario. Solo afecta a tareas de Codex creadas después y no provoca delegación por sí misma. Los valores de `[agents]` definidos por el usuario se conservan, por lo que pueden seguir teniendo prioridad sobre los solicitados.

:::caution
Ninguno de los controles es un router de generación de modelos cruzados del lado proxy. La guía OpenCodex le pide a Codex que pase Anulaciones para `spawn_agent`; nativo `[agents]` los valores predeterminados se aplican solo cuando Codex crea una nueva tarea después de han sido sincronizados. Véase
[Interfaz de subagentes](/es/guides/sub-agent-surface/) para el comportamiento canónico v1/base/v2.
:::

<a id="remote-hub-sessions-keys-and-usage"></a>

## Sesiones, claves y uso de Remote Hub

En **Enrutamiento → Claves**, la tabla de claves marca una clave desactivada o caducada y, si la clave tiene presupuestos, muestra el presupuesto más consumido. Cada fila tiene un botón para eliminar su clave tras pedir confirmación. Al pulsar una clave, una sesión autorizada de forma independiente puede mostrar su valor completo y un botón **Copiar**.

El encabezado de la clave seleccionada tiene **Desactivar** (o **Activar**) junto a **Renombrar** y **Eliminar clave**. Una clave desactivada o caducada se rechaza como una clave desconocida hasta que se vuelve a activar o se cambia su caducidad. **Consumo** muestra las solicitudes, los tokens de entrada y de salida y el coste estimado de la clave en 7 días, 30 días o todo el período, con una tabla por modelo y proveedor, seguida de la fecha del último uso de la clave y la fecha en que empezó la atribución. **Presupuestos** lista cada presupuesto con su progreso, su límite y su fecha de restablecimiento, y añade uno por medida (coste estimado, tokens o solicitudes), límite, período UTC y el proveedor o modelo al que se aplica. Cuando un presupuesto se agota, las solicitudes que cubre se rechazan hasta que se restablece, y un combo pasa a su siguiente destino. **Acceso** elige los modelos y proveedores que la clave puede alcanzar y si un combo puede usar destinos marcados como de pago por uso. La fila **Caduca** de **Detalles clave** fija o borra la fecha de caducidad. Cada sección guarda su propio cambio. Los equivalentes de la CLI están en [Limitar lo que una clave compartida puede alcanzar y gastar](/es/reference/cli/agents/#limit-what-a-shared-key-may-reach-and-spend).

<a id="applying-a-codex-cli-update-over-http"></a>
<a id="applying-a-codex-cli-update-from-the-dashboard"></a>

### Actualizar Codex CLI desde el dashboard

**Codex → Codex CLI** comprueba y actualiza la CLI que usa OpenCodex. Tanto OpenCodex como la aplicación de escritorio de Codex se actualizan por separado. **Buscar actualización** es de solo lectura. Muestra el instalador, si OpenCodex gestiona la CLI, las versiones instalada y disponible, la comprobación de procesos y el motivo de cualquier bloqueo.

El recuento de procesos de Codex incluye la aplicación de escritorio. Un proceso puede bloquear la actualización aunque use otra instalación. Si Codex está en ejecución, termina tu trabajo, sal de la aplicación de escritorio, cierra las sesiones de la CLI y vuelve a comprobarlo. Si OpenCodex no puede leer la lista de procesos, vuelve a intentarlo más tarde. Si cualquiera de estas condiciones bloquea la actualización tras confirmarla, el panel oculta el resultado anterior de la comprobación de procesos y el comando de instalación hasta la siguiente comprobación.

Solo permite un plan aplicable y exige confirmar que cambia únicamente esa instalación. Aplica exactamente el plan mostrado y sigue su trabajo hasta actualizado, sin cambios, rechazado o incierto. Un resultado incierto nunca se reintenta ni revierte, y puede quedar en ejecución un proceso de esa actualización. Cuando haya terminado, ejecuta el `codex` actualizado con `--version` para ver la versión instalada. Si después se rechaza otra actualización o un ajuste de Codex porque una actualización dejó restos, `ocx doctor` los indica, dice si puede seguir en ejecución algún proceso y da los pasos para eliminarlos. Consultar de nuevo descarta plan y confirmación anteriores. Un dashboard conectado a Remote Hub informa que debe ejecutarse en el equipo propietario.

Aplicar exige una sesión emparejada explícitamente en una entrada de bucle local de confianza, Origin y CSRF coincidentes y `confirmed: true`. El inicio automático, una sesión recordada, un token de administración o Tailscale por sí solos no lo autorizan. Abre la dirección configurada `http://127.0.0.1:<port>` o `http://[::1]:<port>` en el equipo que ejecuta OpenCodex. En **Codex → Codex CLI**, abre el campo del código de un solo uso, ejecuta allí el comando `ocx gui pair --origin "<browser-origin>"` en un terminal e introduce el código en la misma pestaña. El emparejamiento borra la confirmación anterior. Revisa la versión y vuelve a confirmar. Un alias `localhost`, un cliente conectado o una escucha comodín no autorizan esta operación.

El panel solo ofrece `ocx system codex-cli-update apply` si el terminal puede usar el plan. En Windows, Desktop puede reconocer una instalación mediante sus lanzadores registrados aunque el terminal no pueda verificarla. En ese caso, termina la actualización desde el navegador emparejado. El emparejamiento acredita acceso a la configuración protegida y no protege frente a procesos sin restricciones del mismo usuario.

<a id="reading-an-existing-api-key"></a>

### Lectura de una clave API existente

Para mostrar el valor completo de una clave guardada, se necesita una sesión del dashboard autorizada mediante emparejamiento explícito o una identidad de Tailscale de confianza. Una sesión local automática puede mostrar la lista enmascarada, pero no revelar valores existentes; un token de administración sin esa sesión tampoco sirve. Usa el [flujo de emparejamiento](/es/guides/remote-hub/#pairing-this-browser-with-a-hub) antes de solicitar el valor. Si se rechaza, la página explica el requisito. El formulario local solo se ofrece en un dashboard independiente del mismo origen, abierto por HTTP en la dirección literal `127.0.0.1` o `[::1]`, y el origen debe coincidir con la dirección literal de loopback configurada en el servidor, o usar su puerto si el servidor escucha en todas las interfaces. Si abriste `http://localhost:<port>` u otro alias, comprueba esa configuración y abre `http://127.0.0.1:<port>` para un servidor enlazado a `127.0.0.1`, o `http://[::1]:<port>` para uno enlazado a `::1`. Un servidor configurado con hostname `localhost` no tiene un origen local elegible para este formulario. El dashboard no puede deducir la dirección configurada a partir de un alias; por eso muestra una denegación genérica sin proponer otra URL. En ese caso usa el emparejamiento de Remote Hub o Tailscale de confianza, si está disponible. Vuelve a emparejar si la sesión caduca o se revoca. El inicio de sesión normal y la creación, rotación y eliminación de claves no cambian.

Después del emparejamiento, vuelve a pulsar la clave para solicitar su valor; emparejar por sí solo no revela ninguna clave. Los valores visibles y los avisos de copia se borran al quitar o sustituir la sesión compartida, iniciar un emparejamiento, salir de esta página, ocultar la pestaña o ventana de Desktop, o cambiar de servidor. Esto también afecta a los valores recién creados o de reemplazo: copia el valor de una sola visualización antes de salir. Si una creación o rotación termina después de cambiar de sesión o vista, su valor permanece oculto. Al regresar al servidor original, se vuelve a validar la lista de claves. Las rotaciones pendientes siguen disponibles para confirmarlas o cancelarlas expresamente.

La administración desde el dashboard está separada del tráfico de modelos directo entre cliente y hub. **Enrutamiento → Claves API** muestra las rotaciones pendientes, revela el secreto de reemplazo una sola vez y requiere confirmación o cancelación explícita. Cerrar sesión en el navegador invalida únicamente la sesión remota actual. Con conexión se consulta el uso guardado en el hub filtrado por el `apiKeyId` del cliente; sin conexión se muestra el uso local, sin duplicarlo.

La guía v2 **incorporada** presenta preferencias orientativas, sin garantizar cambios de modelo al crear subagentes. Un `injectionPrompt` personalizado la sustituye por completo y debe incluir `{{model}}` y `{{effort}}`, y opcionalmente `{{roster}}`, para mostrar esos valores.

El selector ofrece modelos nativos y enrutados habilitados, además de la escalera de esfuerzo global Codex. El API valida el esfuerzo seleccionado globalmente; Codex todavía valida un esfuerzo de generación contra el objetivo Entrada de catálogo.

<a id="auto-mode-stage-filters-in-logs-and-usage"></a>

## Filtros de etapa de Auto Mode en Logs y Usage

En **Uso y registros → Registros**, cambiar el filtro **Etapa del clasificador** de Auto Mode vuelve a cargar el búfer live limitado del servidor; puede incluir solicitudes recibidas desde la instantánea anterior. No es una búsqueda completa del historial. **Todas las solicitudes** incluye solicitudes sin una etapa reconocida; **Ambas etapas del clasificador** solo incluye solicitudes marcadas como `stage1` o `stage2`, y puedes elegir una etapa individual. El proxy no infiere marcadores ausentes o desconocidos. Tanto `ocx logs list --classifier-stage all` como `ocx logs filter --classifier-stage all` filtran vistas live limitadas; usa `ocx logs history --classifier-stage all` para el índice de archivo. Sustituye `all` por `stage1` o `stage2` para seleccionar una etapa, u omite la opción para todo el tráfico. Los registros representan solicitudes observadas por el proxy y no demuestran que sean visibles todas las comprobaciones que Claude Code realiza dentro del cliente.

**Uso** es distinto de **Registros**: el rango **7d** agrega el uso persistido del período, no la página visible ni el búfer live. **Todas las solicitudes** no restringe el tráfico; **Ambas etapas del clasificador** incluye solo ambas etapas marcadas, o puedes seleccionar una. La entrada incluye lecturas de caché. **Entrada sin lectura de caché** solo se informa en filas con medición de caché observada; no se calcula restando las lecturas de caché conocidas del total de todas las filas, y puede incluir escrituras en caché. Se muestra la cobertura y la latencia media solo usa solicitudes con una métrica de latencia. Son medidas de uso, no dinero gastado ni una factura. El filtro de etapas de Uso en el dashboard está disponible en el proxy local o mediante acceso de administración directo al hub. Hub relay y Remote Link Child no admiten el filtrado de Uso por etapa; abre el dashboard del hub directamente para aplicarlo. Por separado, `ocx usage --classifier-stage stage1` no está disponible en un cliente conectado: ejecútalo localmente o en el hub, u omite la opción.

<a id="codex-auth-and-account-pools"></a>

## Autenticación de Codex y grupos de cuentas

La página **Codex Auth** administra la ruta nativa de ChatGPT/Codex.

Las barras de cinco horas y de la semana muestran la cuota restante de cada cuenta. Tras el reinicio, la barra está llena e indica `100% restante`. Se acorta con el uso hasta quedar vacía en `0% restante`. La hora de reinicio aparece por separado. Las pestañas **Descripción general** y **Uso** del proveedor y la barra de resumen de cuotas también muestran el porcentaje restante.

El modo Pool selecciona en las cuentas Codex principales y agregadas; Direct utiliza solo el inicio de sesión de la persona que llama/principal. Las solicitudes en vuelo mantienen sus credenciales capturadas y una reautenticación 401/403 o un tiempo de reutilización 429 puede borrar la afinidad y rotar a otra cuenta Pool elegible. Esto es separado de `openai-apikey`
y otros proveedores.

:::caution[Responsabilidad sobre las políticas del proveedor]
El grupo de cuentas es una función técnica de administración de cuentas, enrutamiento y resiliencia. Esto no afirma que tener varias cuentas esté prohibido: el cumplimiento depende de la configuración de cada cuenta y del patrón de uso. OpenCodex no respalda el uso de cuentas adicionales para eludir límites de solicitudes, cuotas, límites del plan u otras restricciones del proveedor, ni compartir credenciales entre personas. Usted es responsable de cumplir los términos vigentes del proveedor para cada cuenta y forma de uso. Las restricciones, suspensiones o cancelaciones de cuentas quedan fuera del control de OpenCodex. Los mantenedores no ofrecen asesoramiento sobre políticas ni pueden resolver las medidas que aplique el proveedor. Consulte los
[Términos de uso de OpenAI](https://openai.com/policies/terms-of-use/).
:::

- La elección manual se aplica en la siguiente solicitud, incluso de un hilo ya vinculado; las solicitudes en curso conservan las credenciales que capturaron. Además, la cuenta queda fijada con una insignia **FIJADA**: ninguna prioridad superior la sustituye hasta que se agote, elijas otra o cambies el orden de selección de alguna cuenta. Pulsar de nuevo la insignia pide confirmar que se libere esa fijación. Al confirmar, los hilos vinculados conservan su cuenta y las solicitudes nuevas o no vinculadas vuelven al orden y los umbrales. Una confirmación antigua no puede liberar una fijación más reciente. Si la operación se rechaza o su resultado es incierto, revisa la vista actualizada antes de volver a confirmar.
- Cada cuenta tiene un control **Orden de selección**: primero, antes, normal, después y último. Solo se recurre a un orden inferior cuando todas las cuentas superiores están agotadas o no disponibles. El cambio afecta a la siguiente solicitud no vinculada, sin mover hilos que ya tengan cuenta. La cuenta principal de Codex participa en el mismo orden y puede reservarse como **Última**. Una prioridad personalizada de `ocx account priority` sigue siendo visible y seleccionable aunque no coincida con esos cinco valores.
- La afinidad evita cambiar de cuenta en cada solicitud. Con `pool.cacheAffinity` activado por defecto, un hilo mantiene su cuenta aunque cruce el umbral de uso, hasta que se agote o no pueda atenderlo. Solo se mueve a otra con margen de cuota real y uso estrictamente menor. `false` permite volver a evaluar el cambio al cruzar el umbral, pero mantiene esos requisitos del destino.
- Las sesiones nuevas pueden elegir la cuenta elegible de menor uso. Los planes pagados puntúan las 5h más calientes conocidas, semanal, o 30d ventana; Los planes Go/Free solo usan la ventana 30d.
- Si WHAM proporciona `limit_window_seconds`, Codex Auth clasifica como 30d una ventana principal de al menos 28 días, en lugar de suponer que es semanal. Si la respuesta no indica la duración, conserva la interpretación semanal anterior.
- **Actualizar las cuotas** vuelve a leer el uso de la cuenta inmediatamente, por lo que el enrutamiento y las tarjetas de cuenta usan lo mismo valores.
- Los registros de solicitudes Pool usan etiquetas opacas, como `p3fa91c`, nunca correos electrónicos de cuenta.
- Cada cuenta también muestra su etiqueta de registro estable, el total de tokens observado en 30 días, una estimación de coste equivalente de API y la proporción de intentos con uso medido. Los precios personalizados de `modelCosts` tienen prioridad sobre el catálogo verificado y los precios de respaldo; el uso histórico se vuelve a valorar con los precios activos al consultarlo. Es una estimación para conciliación, no una factura de ChatGPT Plus o Pro. Un modelo sin precio incluido se valora con la lista pública de models.dev u OpenRouter cuando esa lista tiene un precio coincidente, y se marca como estimación de lista en línea; si no, su precio sigue siendo desconocido. Un precio manual siempre gana. Los registros históricos de `openai` anteriores a la atribución explícita siguen siendo ambiguos y no se asignan a la cuenta principal actual.
- **Apuntar a una cuenta específica de Codex desde el selector de modelos** Es una opción explícita. Cuando está habilitado, Las filas del selector GPT ordinarias se reemplazan por una entrada por selector de cuenta pública. La elección de uno bloquea esa conversación a la cuenta asignada: no rota, retrocede o cambiar la cuenta Pool activa. El inicio de sesión de la aplicación Codex incorporado tiene su propio selector; mapas generados normalmente utilizan `main`con un sufijo de colisión segura como `main-2` cuando sea necesario. Cuentas añadidas reciba etiquetas estables y seguras para la privacidad, y se conservan las etiquetas selectoras personalizadas existentes. Las conversaciones existentes y las selecciones de modelo guardadas continúan el enrutamiento. Desactivar la configuración Oculta las entradas generadas del selector sin eliminar cuentas, selectores ni rutas exactas. Llanura GPT Los ID de modelo continúan usando el comportamiento configurado Pool o Direct.
- Los cambios de agregar, quitar y seleccionar cuentas se guardan antes de actualizar el catálogo de modelos. Si esa actualización limitada no puede terminar, el panel de control muestra un aviso ámbar de éxito con recuperación; ejecutar `ocx sync` para reintentar. El cambio de cuenta o configuración en sí permanece guardado.

En modo Pool, la vista general de proveedores muestra una estimación ponderada de la capacidad restante del grupo, la cuota que le queda a la cuenta activa y la próxima recuperación de capacidad. La estimación es solo informativa. Véase
[Capacidad del grupo](/es/guides/providers/#providers-overview-pool-capacity) por el campos visibles, significado de cobertura incompleta y límite de enrutamiento.

## Cuentas y límites · Múltiples cuentas

- Abre **Mostrar más acciones** en una cuenta y activa **Usar la cuota incluida restante** para seguir usándola tras el umbral de cambio. Se conserva la configuración de créditos de pago. En el espacio de inicio de sesión integrado de Codex Desktop, también se omite el bloqueo de cuota principal aunque cambies de cuenta.
- En **Configuración avanzada**, **Conservar la cuota de la cuenta conectada** da prioridad a otras cuentas para sesiones nuevas. Las solicitudes de respaldo o dirigidas a una cuenta concreta aún pueden consumir esa cuota. Las sesiones existentes conservan sus vínculos.
- Confirma **Liberar vínculos existentes** por separado para quitar los vínculos y cualquier fijación correspondiente antes de la próxima solicitud. La vista previa puede cambiar. Al enviar, se aplican la cuenta de escritorio, las cuentas vinculadas y la fijación vigentes. Desactivar la preferencia no los restaura.
- Las cuentas de Codex en pausa del grupo y las cuentas compatibles de Anthropic OAuth ofrecen **Reanudar si funciona correctamente**. Si falla la comprobación de uso, se explica por qué la cuenta sigue en pausa. Puedes elegir **Reanudar** manualmente.
- Abre **Historial de cuotas** en **Mostrar más acciones** de una cuenta guardada o **Ventanas del grupo** debajo del grupo. Los datos en caché se cargan al abrir sin consumir cuota. La comparación de ventanas de cinco horas no programa ninguna activación.

<a id="starring-is-yours-to-decide-not-an-agents"></a>

## Tú decides si dar una estrella

En Linux sin escritorio ni bus de sesión, la comprobación de estrellas no inicia una sesión D-Bus nueva. Si `gh` necesita un llavero de escritorio para autenticarse, el botón puede aparecer sin sesión; utiliza un bus de sesión existente o abre el repositorio en el navegador.

El botón de la barra lateral y la pregunta que `ocx start` muestra en una terminal interactiva usan **tu propia sesión de `gh`**. opencodex no guarda un token de GitHub para esta acción; solo registra tu respuesta.

Como esta acción modifica tu cuenta de GitHub, se rechazan las llamadas dirigidas por agentes en lugar de permitir que respondan por ti:

- `ocx start` y `ocx service install` omiten la pregunta interactiva cuando detectan un agente o entorno automático (`CLAUDECODE`, `CODEX_THREAD_ID`, `CURSOR_TRACE_ID`, `CI`, entre otros). El agente debe trasladar la pregunta una sola vez con una opción clara Sí/No. El silencio queda pendiente: no se registra como Sí ni como No y el agente no debe repetirla en respuestas o sesiones posteriores. Una versión posterior puede volver a activar el aviso de la CLI según los plazos de `AGENTS_INSTALL.md`.
- `POST /api/github/star` devuelve `403` con `code: "agent_consent_required"` cuando el proxy detecta una sesión de agente y la solicitud no acredita una sesión del navegador del panel. Tener el token de administración no constituye consentimiento: un agente local puede leer ese archivo.
- El botón del panel sigue disponible. Un clic real aporta la evidencia de sesión del mismo origen, incluso si el agente inició el proxy.
- Una respuesta negativa termina el asunto; no se insiste ni se añaden indicaciones a los mensajes del modelo para retomarlo después.

<a id="how-the-dashboard-talks-to-the-proxy"></a>

## Cómo el panel de control habla con el proxy

La GUI es un cliente ligero de la API JSON de administración del proxy. Algunos endpoints útiles son:

| Punto de conexión | Finalidad |
| --- | --- |
| `GET` / `PUT /api/settings` | Lee los ajustes o actualiza el inicio automático Codex, los ajustes de flujo/memoria y la visibilidad del selector de segmentación de cuentas. |
| `GET` / `POST /api/github/star` | Lea el `gh`-derivada del estado de estrella, o la estrella del repositorio. El POST es rechazado con `403` `agent_consent_required` para llamadas dirigidas por agentes sin una sesión de panel. |
| `GET /api/startup-health` | Lea los diagnósticos de enrutamiento, servicio, shim y seguridad de reinicio sin secretos. |
| `GET /api/system/runtime` | Lee el estado sin secretos del entorno de ejecución, `ocx-core-wasm`, procesos auxiliares, manifiesto de almacenamiento y actualizaciones/reversión (`scope: "local"` o versión reducida `"remote"`). |
| `GET /api/feature-safety` | Lee los interruptores de emergencia activos de `feature-safety.json` y `OCX_DISABLE_FEATURES`, además del estado de reinicio requerido. |
| `POST /api/startup-action` | Instale el servicio en segundo plano o la shim de lanzador Codex a través de acciones fijas y permitidas. |
| `GET` / `POST /api/windows-tray` | Lea o cambie la instalación de la bandeja Windows y el estado del proceso visible. POST acepta `install`, `start`, `stop`, o `uninstall`. |
| `POST /api/sync` | Reconstruye el catálogo compartido y marca la caché de modelos de Codex como obsoleta. |
| `GET /api/update/check` · `POST /api/update/run` · `GET /api/update/status` | Revisar, ejecutar y supervisar los trabajos de autoactualización. Los PID de los trabajadores persisten para que un trabajo bloqueado se recupere automáticamente; los trabajos heredados sin PID se recuperan después de diez minutos. |
| `GET` / `PUT /api/sidecar-settings` | Leer o establecer la configuración del modelo de búsqueda/visión sidecar. |
| `GET` / `PUT /api/injection-model` | Leer o establecer la selección compartida de modelo/esfuerzo de subagente y los conmutadores de orientación/nativo-predeterminado independientes. |
| `GET` / `PUT /api/v2` | Lea o establezca el modo de superficie, el indicador de características Codex y el límite de hilos v2. |
| `GET /api/providers` · `POST /api/providers` · `PATCH /api/providers?name=...` · `DELETE /api/providers?name=...` | Listar, agregar/reemplazar, habilitar/deshabilitar, establecer el valor predeterminado o eliminar proveedores. `PATCH` utiliza independiente `{ "setDefault": true }` en un proveedor habilitado; `POST` puede incluir `setDefault` al crear/reemplazar (también solo habilitado). Eliminación de la actual por defecto reasigna al primer proveedor habilitado restante cuando existe uno; de lo contrario, el API devuelve `409` con `code: "last_provider"` y mantiene el valor predeterminado actual. |
| `GET /api/models` · `PUT /api/disabled-models` | Enumera filas de modelos nativos/enrutados y actualiza el conjunto de modelos deshabilitados compartidos. |
| `GET /api/selected-models` · `PUT /api/model-visibility` | Lea las listas de proveedores y cambie atómicamente la visibilidad final de un modelo o grupo de proveedores. |
| `GET /api/key-providers` · `GET /api/oauth/providers` | Lea los catálogos de proveedores API y OAuth. |
| `GET /api/oauth/accounts?provider=...&quota=1` · `GET /api/providers/keys?name=...&quota=1` | Lea cada cuenta o cuota de clave donde sea compatible, sin cambiar la credencial activa. Añadir `refresh=1` para omitir la caché de cuota establecida; se puede compartir una lectura de la misma credencial en vuelo. Omita `quota=1` para una lista local barata con cada fila de `quotaMode`: `probe`, `passive`, o `unsupported`. Las lecturas pasivas devuelven las observaciones existentes sin una sonda de red. Que no haya una lectura no significa que el uso sea del 0 %. Las cuotas de varias claves no se suman. |
| `POST /api/oauth/login` · `GET /api/oauth/status` | Inicie un flujo de proveedores OAuth y realice una encuesta para su finalización. |
| `GET /api/codex-auth/accounts?refresh=1` | Enumera la cuenta principal y las del grupo, fuerza la actualización de cuotas e informa si la cuenta principal tiene credencial (`hasCredential`) o debe volver a autenticarse (`needsReauth`). |
| `PUT /api/codex-auth/active` · `PUT /api/codex-auth/auto-switch` · `PUT /api/pool/settings` | Seleccione la cuenta para la siguiente solicitud y configure el enrutamiento del grupo. |
| `GET /api/codex-auth/active` · `PUT /api/codex-auth/accounts/priority` | Consulta la cuenta efectiva, incluidos el indicador `pinned` y la cuenta identificada en `pinnedAccountId`, y establece el orden de selección de una cuenta. |
| `POST /api/codex-auth/login` · `GET /api/codex-auth/login-status` | Agregar una cuenta de grupo a través del inicio de sesión del navegador. |
| `GET /api/logs?tail=50&limit=20&offset=0&provider=...&status=5xx` | Lea los metadatos de las solicitudes recientes con filtros opcionales de cola, proveedor y estado exacto/clase. Con `limit`/`offset`, paging camina hacia atrás desde la fila más reciente (`offset=0` devuelve la última página). Forma de respuesta: `{ timeZone, generatedAt, total, logs }` donde `total` es el recuento de filas filtradas antes de la paginación. |
| `GET` / `PUT /api/subagent-models` | Consulta o configura los 16 modelos destacados que tienen prioridad para `spawn_agent`. |
| `POST /api/stop` | Detenga el proxy/servicio, restaure el Codex nativo y salga. Rechazado con `respawnable_service` en el Backend del Programador de Tareas Windows, con `self_unload_service` cuando este proxy es en sí mismo el trabajo instalado de lanzamiento / sistema, y con `service_state_unknown` cuando no se puede leer el estado del Programador de tareas; nada cambia en ninguno de esos casos. Una sesión de dashboard también es rechazada, con `desktop_supervised`Mientras que la aplicación de escritorio OpenCodex ejecuta el proxy. |

La parada vuelve a comprobar quién controla la conexión antes de restaurar la configuración. Una conexión nueva al hub conserva su enrutamiento, catálogo y configuración de Grok. Si el control aún está cambiando o no se puede confirmar, la API devuelve HTTP 409 con `sharedTeardown: "refused"` y sigue atendiendo solicitudes; deja que termine la operación de conexión y reintenta. Consulta el [flujo de parada de Remote Link](/es/guides/remote-link/).

:::tip
Adición **Ollama Nube** u otro proveedor de catálogo desde el panel copia su texto contra visión En el caso de que la configuración del proveedor sea guardada, [visión sidecar](/es/guides/sidecars/)
se cierra correctamente sin clasificación manual.
:::

<a id="pairing-this-browser-with-a-hub"></a>

### Emparejar este navegador con un hub

La inscripción de la máquina y la autenticación del navegador son independientes. El panel de emparejamiento nombra el concentrador y muestra un `ocx gui pair --origin` comando para el origen exacto actualmente abierto en su navegador. Ejecute ese comando en el concentrador o envíelo al operador del concentrador y solicite un código de emparejamiento único. Pegue ese código en el panel; una clave API de datos o admin token no es un código de emparejamiento.

Mientras la autenticación del navegador está pendiente, el panel de control no recomienda reiniciar un cliente conectado saludable. Completar el emparejamiento actualiza los datos del panel de control inmediatamente, incluido un error de autenticación previamente almacenado en caché. La expiración de la sesión vuelve al emparejamiento; la denegación de permiso mantiene su propia guía de configuración de acceso. Otras actualizaciones fallidas pueden mostrar los últimos datos recibidos con un aviso de datos obsoletos y una acción de reintento.

<a id="usage-chart-keyboard-and-touch-controls"></a>

### Teclado de la tabla de uso y controles táctiles

Los días del mapa de calor de uso tienen un punto de entrada de pestaña. Usa Arriba/Abajo para días adyacentes e Izquierda/Derecha para semanas adyacentes. Las barras semanales exponen los detalles del mismo día en el enfoque del teclado, el puntero o el tacto. Las etiquetas de día incluyen la fecha, el recuento de solicitudes y el recuento de token, y una barra activa enlaza su información sobre herramientas como descripción accesible para anunciar los recuentos de cobertura al recibir el enfoque; las superposiciones permanecen dentro de la ventana. Las filas diarias de modelos muestran **Unavailable** traducido cuando no se conoce ningún uso de tokens, un total numérico cuando se conoce cada atribución y un subtotal conocido con un marcador visible de no disponible o parcial y un recuento accesible de medidos/total cuando la cobertura no está disponible o es incompleta; un proxy más antiguo sin campos de cobertura conserva su presentación anterior.

### Claude

**Claude** es una pestaña dentro **Enrutamiento**, cuya tira de pestañas coloca Codex, Claude, Claude Desktop y Grok Build en ese orden. Claude no tiene subpestañas: muestra la configuración de Claude Code directamente. La página comienza con **Claude Code CLI de primera mano**, seguido de **Empezar**, **General**
(compatibilidad, instrucciones del agente y controles de contexto), **Modelo de ayudante de fondo**,
**Interceptación modelo**, **Modelos disponibles**, y finalmente **Conexión Claude**. Una pegajosa barra de Guardar muestra **Sin cambios** o **Cambios no guardados**, con **Reversión** para descartar ediciones y **Guardar** Comprometer A ellos. Ambos interruptores se aplican inmediatamente; **Guardar** Nunca los cambia. Cuando se detiene la interceptación, la página muestra por qué y ofrece **Iniciar interceptación**, que lo inicia en su lugar sin reiniciar OpenCodex. Las subpestañas de Código, Configuración y Cuenta anteriores han desaparecido; todo lo que mostraba la vista Configuración de solo lectura, excepto el número de puerto de intercepción, está en esta página.

**Claude Desktop** tiene su propia pestaña en Enrutamiento, `#claude/desktop`. Incluye el selector de modo, una lista por modelo que determina qué muestra Claude Desktop (consulta [Elegir los modelos que muestra Claude Desktop](/es/guides/claude-code/#choose-which-models-claude-desktop-lists)) y las familias de modelos en **Avanzado**. Una fila indica si Desktop ejecuta el perfil; una insignia aparte muestra si los cambios del dashboard están guardados, junto a **Guardar** y **Guardar y aplicar**.

En la vista general de Enrutamiento, selecciona **Actualización necesaria** en una tarjeta de Claude Desktop habilitada para volver a aplicar sus ajustes. Si los ajustes se aplican pero OpenCodex no puede guardar el estado de la integración, la tarjeta avisa de que el estado mostrado puede estar desactualizado.

Las cuentas Claude/Anthropic se administran solo en **Proveedores > Anthropic > Cuentas**: inicio de sesión y la opción del navegador, la lista de cuentas con interruptor, pausa, eliminar y volver a autenticar, el campo de código de pegado, la configuración del grupo de cuentas y la cuota. Claude ya no tiene una subpestaña Cuenta. Controles a nivel de proveedor, como el proveedor predeterminado, la eliminación y la opción habilitada permanecer en proveedores.

Los marcadores `#claude` y `#claude/code` abrir esta página, y la anterior `#claude/settings` redirecciona a `#claude/code`; `#claude/desktop` selecciona la token Escritorio Claude separada. El viejo `#claude/account` Marcador redirige a `#providers?provider=anthropic&tab=accounts`. Legado `#integrations/claude` y `#integrations/claude/desktop` Los marcadores todavía redirigen a `#claude/code` y `#claude/desktop`, respectivamente. Las teclas de flecha se mueven entre pestañas; Home y End seleccione la primera y última pestaña.


<a id="test-one-provider-model"></a>

## Probar un modelo de proveedor

En **Proveedores**, **Probar conexión** comprueba la conectividad para descubrir modelos. El control independiente **Probar generación** comprueba si el modelo seleccionado responde. Elige un modelo y confirma que aceptas que la solicitud pueda generar cargos del proveedor. Cancelar la confirmación no envía nada. Cambiar de proveedor o modelo, o salir de la página, cancela la prueba y descarta cualquier resultado que ya no corresponda a la selección actual.

La prueba envía `Reply exactly OK.` una sola vez, con un máximo de 32 tokens de salida, un plazo de 20 segundos y un límite de 64 KiB para el flujo. Informa del tiempo hasta el primer delta de texto no vacío (TTFT), la latencia total y el modelo declarado por el proveedor. Lo compara con el identificador del modelo enviado y muestra coincidencia, diferencia o resultado desconocido. Si faltan metadatos o se contradicen, el resultado es desconocido; los metadatos del proveedor no verifican la identidad del modelo. El panel explica por qué una combinación de autenticación, adaptador o transporte no admite la prueba. No muestra el texto generado ni modifica el estado de enrutamiento, el historial de solicitudes o el catálogo del proveedor.

El endpoint de administración autenticado es `POST /api/providers/test-completion?name=<provider>`, con exactamente `{"model":"<model>","confirm":true}`. Las sesiones del dashboard necesitan su token CSRF habitual. Una entrada inválida devuelve 400; un proveedor desconocido, 404; y otra prueba en curso para el mismo proveedor, 409. Los diagnósticos completados y los resultados de aplicabilidad devuelven 200, incluido un error estructurado si falla la inferencia. Se aplican la política de destinos y la configuración de salida del proveedor. Las redirecciones, los reintentos y el fallback están desactivados. Para usar la CLI, consulta [Proveedores y cuentas](/es/reference/cli/providers-accounts/).

**Probar todos los modelos** ejecuta la misma prueba de generación para cada modelo configurado, listado y predeterminado del proveedor, una solicitud a la vez. Primero pide una confirmación que indica el máximo de solicitudes; algunos modelos pueden omitirse antes del envío. Este control y **Probar modelo** comparten un único bloqueo por proveedor: ambos permanecen deshabilitados mientras el otro confirma o ejecuta la prueba. **Detener** cancela la solicitud en curso y no envía más.

Cada modelo figura como correcto, fallido o no probado. Fallido significa que el proveedor respondió con un error o agotó el tiempo de espera. No probado incluye rechazos de la API de administración, como otra prueba simultánea; rechazos de admisión anteriores al envío, como credenciales ausentes o cambiadas o un destino rechazado; y rechazos HTTP 401/403/429 del proveedor por autenticación, acceso o cuota, devueltos en un resultado estructurado con HTTP 200. Estos casos no se convierten en candidatos para deshabilitar. Un adaptador efectivo no compatible marca solo ese modelo como no probado y continúa, porque un proveedor puede usar protocolos distintos para modelos distintos. Un rechazo que afecte al proveedor completo, como autenticación OAuth o ajustes de transporte no admitidos, detiene el lote.

Si algún modelo falla, **Deshabilitar modelos fallidos** pide una segunda confirmación. Solo entonces oculta esos modelos del catálogo y del selector mediante el mismo ajuste de visibilidad de **Modelos**, desde donde pueden volver a habilitarse. Como los demás modelos ocultos, siguen aceptando llamadas por identificador exacto. Nunca se deshabilitan sin esa confirmación. Salir de la página o cambiar la conexión del proveedor retira el consentimiento pendiente y cancela su solicitud. Un lote nuevo espera a que se resuelva ese consentimiento o la escritura de visibilidad, para que una respuesta antigua no oculte la acción del lote más reciente.


<a id="usage-by-app"></a>

### Uso por aplicación

Uso abre con **Todas las aplicaciones**, **Todos los dispositivos** y **30d**, dentro del ámbito de acceso. Los cambios duran mientras se mantiene abierta la página; al reabrir vuelve a esos valores.

Si el panel carga el número de solicitudes por aplicación, los filtros de **Orca**, **GOAT** y **T3 Code** se habilitan cuando el proxy confirma que admite cada uno. Con versiones anteriores del proxy, algunos filtros pueden seguir deshabilitados.

Con todas las aplicaciones, **Aplicaciones**, después de Modelos y Proveedores, muestra porcentaje y total de tokens, coste estimado a precio de lista, solicitudes y solicitudes medidas. CLI, Desktop e IDE de Codex se agrupan en Codex. Las solicitudes identificadas por `orca_desktop` aparecen por separado como **Orca** en el filtro de aplicaciones, la tabla **Aplicaciones** y los registros. Las solicitudes que se registraron como **Desconocido** conservan esa clasificación. El histórico sin atribución es **Sin clasificar**, distinto de **Desconocido** y **Otro**. Elegir una aplicación oculta el desglose; no disponible no equivale a lista vacía.

Los registros reúnen todas las aplicaciones con un icono accesible por solicitud, no pestañas ni filtro de aplicación. No tener atribución no implica Codex ni fallo. Los filtros combinan intercepción, proveedor, modelo exacto, estado, tiempo e identidad; un `metadata.user_id` de Claude remoto omite `tk` para encontrar toda la sesión. Si el proveedor declara `INVALID_ARGUMENT` o `MALFORMED_FUNCTION_CALL`, el detalle muestra ese identificador sin guardar su mensaje original.

Termina un inicio de sesión o borrado OAuth antes de empezar el otro. Si no puede actualizarse su estado queda sin verificar y **Cerrar sesión** permite reintentar explícitamente. Tras borrar, se comprueba el login; si no se verifica, actualiza la lista antes de repetir. Las cuotas omiten OAuth pausado y claves desactivadas sin convertir sus filas no observadas en fallos. Un proveedor sin seleccionar ofrece **Actualizar todas las cuotas**; las filas fallidas conservan su última lectura y antigüedad, sin prometer frescura global.

Los borradores de Ajustes y JSON se conservan en memoria por servidor: cambiarlo aparca el borrador; guardar escribe donde comenzó. Si cambió la configuración guardada, elige conservar tu borrador o cargarla. JSON combina solo tus cambios y señala conflictos; Ajustes solo escribe campos modificados. Un relay antiguo comprueba destino antes de enviar sin garantía atómica y avisa; actualiza el proxy. Cerrar o recargar pierde los borradores.

- Cuando queda un 10 % o menos de los créditos prepagados, el resumen muestra el saldo de créditos, salvo que la ventana habitual también esté en nivel crítico. En ese caso, la ventana habitual tiene prioridad.

## Elegir los proveedores de inferencia de OpenRouter

OpenRouter sirve la mayoría de los modelos a través de varios proveedores de inferencia que difieren
en precio, cuantización y tasa de aciertos de la caché de prompts. En un proveedor que apunta a
`https://openrouter.ai/api/v1`, la pestaña **Configuración** muestra **Enrutamiento de proveedores de OpenRouter**:

1. Selecciona **Añadir regla** y elige un modelo. Un modelo de la lista muestra sus proveedores al instante;
   para un id que la lista no ofrece, pulsa Intro. La tabla procede de la lista pública de endpoints de
   OpenRouter: proveedor, etiqueta del endpoint, precisión, precios de entrada, lectura de caché y salida
   en USD por millón de tokens, ventana de contexto y disponibilidad reciente. Selecciona el encabezado
   de una columna de precio para ordenar por ella; el precio más bajo de cada columna aparece en negrita.
   En las sesiones de agentes que reenvían un prompt largo en caché, el precio de lectura de caché suele
   decidir la factura.
2. Selecciona una fila para añadir ese proveedor. En los dos modos con orden, el primero se prueba
   primero; con **Solo estos**, OpenRouter elige el orden. Arrastra un proveedor
   por su asa para cambiar el orden, o enfoca el asa y usa las flechas arriba y abajo.
3. Elige un **Modo de enrutamiento**: probar estos primero y luego dejar que OpenRouter use otro proveedor,
   usar solo estos proveedores en este orden, o usar solo estos proveedores en el orden que elija
   OpenRouter.
4. **Más opciones** contiene **Usar como predeterminada para los modelos sin regla propia**, que guarda una
   preferencia para todo el proveedor en lugar de una por modelo, y un campo para un identificador de
   proveedor que la tabla no muestra (un identificador simple como `deepinfra` cubre todos los
   endpoints de DeepInfra, mientras que una etiqueta como `deepinfra/fp8` elige uno).
5. Selecciona **Guardar regla**. El editor se cierra sobre la regla guardada. **Editar** vuelve a abrir una
   regla en su sitio, Escape cierra el editor sin guardar, y eliminar una regla surte efecto al instante
   con **Deshacer** disponible durante unos segundos.

Cada regla se guarda por separado, sin esperar a los demás ajustes de la pestaña. OpenRouter solo
recibe las preferencias de enrutamiento por el transporte Chat Completions, así que cuando el
adaptador del proveedor sigue siendo `openai-responses` (filas creadas por versiones anteriores), el
editor lo indica junto a **Guardar regla** y el guardado también cambia el adaptador a `openai-chat`. Las
reglas se guardan como `openRouterRouting` y `modelOpenRouterRouting`; consulta
[Enrutamiento del proveedor OpenRouter](/es/reference/configuration/providers/#enrutamiento-del-proveedor-openrouter).
Una regla que define `order` y `only` a la vez, o que desactiva las alternativas sin un orden, no tiene
equivalente en el panel: aparece en solo lectura con **Editar en config.json** y se puede eliminar.
**Añadir regla** nunca sustituye una regla guardada: un modelo, o la regla predeterminada, que ya tiene
una se edita o se elimina desde su propia fila.
