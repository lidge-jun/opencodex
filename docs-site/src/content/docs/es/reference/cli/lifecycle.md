---
title: "Ciclo de vida de la CLI"
description: "Comandos de instalación, inicio, parada, servicio, diagnóstico, sincronización y actualización."
---

Estos comandos instalan, ejecutan, inspeccionan, reparan y actualizan el proxy local opencodex y su integración Codex.

<a id="discover-before-starting-services"></a>

## Descubre antes de comenzar los servicios

`ocx help`, `ocx help <family>` y `ocx help <family> <leaf>` están fuera de línea. Utilice `ocx help --all` cuando la raíz compacta es insuficiente. La ayuda, la validación de configuración local y la inspección local de laboratorio no requieren iniciar un proxy.

Antes de un flujo de trabajo de administración en vivo, ejecute `ocx ready --json` y `ocx status --json`. La preparación distingue `pending`, `failed` y `unreachable`; solo `ready: true` confirma la preparación. Compruebe el objetivo y `versionSkew.relation`: `unknown` no es prueba de versiones coincidentes. Un desajuste de versión requiere resolver la instalación prevista, no intentar repetidamente una bandera más nueva contra un servidor más antiguo.

Las convenciones de salida y de código de salida son específicas de cada comando. `ready` y `resolve` rechazan argumentos inválidos con 64, mientras que `doctor --json` no está soportado y sale con 2. Una solicitud de guardado local o de reinicio aceptado satisfactoriamente no prueba convergencia; lea el recibo del comando y vuelva a verificar el estado después de la operación solicitada.

Cuando el descubrimiento de destino en vivo no encuentra proxy, comandos de directiva/catálogo, uso de alcance de clave e informe de sincronización de perfil de Aside: "Proxy no se está ejecutando. Inicie el proxy deseado con: ocx start. No se envió ninguna solicitud." Una solicitud de administración que se envió puede tener un resultado de escritura incierto; leer de nuevo desde el objetivo previsto antes de volver a intentar. Los rechazos de integración de cliente heredados agregan una guía de recuperación fija basada en la razón del rechazo (nunca el propio texto del escritor); los avisos de respaldo y recuperación residual permanecen disponibles.

`ocx system update run --yes` imprime el ID de trabajo aceptado y el estado del trabajo observado. Síguelo con `ocx system update status <job-id>`; la aceptación no establece una instalación o reinicio exitosos. `--json` conserva la respuesta completa del servidor.

<a id="setup"></a>

## Configuración

### `ocx init` · `ocx setup`

Asistente de configuración interactiva (`setup` es un alias de `init`). Indica un proveedor (preestablecido o personalizado), una clave API (literal o `${ENV}`), un modelo predeterminado y un puerto proxy; guarda `~/.opencodex/config.json`; opcionalmente inyecta el proxy en `$CODEX_HOME/config.toml` (predeterminado `~/.codex/config.toml`); y opcionalmente instala la shim de inicio automático Codex.

<a id="proxy-lifecycle"></a>

## Ciclo de vida del proxy

### `ocx start [--port <port>] [--socks5 [host:port] | --socks5-off]`

Inicie el servidor proxy (puerto preferido `10100`). Escribe el estado PID / runtime-port y se niega a iniciar una segunda instancia en vivo. Cuando el puerto preferido está ocupado, `start` pregunta al titular quién es y se detiene en cualquier sentido: se niega rotundamente cuando un opencodex responde allí, e informa a un titular no identificado de lo contrario. Nunca mueve al oyente a otro puerto por sí mismo, porque eso dejaría el primer proxy en funcionamiento y volvería a apuntar al Codex en el segundo. Todavía se rechaza un `--port` explícito diferente cuando el proxy en vivo comparte este `OPENCODEX_HOME`, porque tanto la contabilidad de gastos solo observada como forzada escriben el mismo diario. Use un `OPENCODEX_HOME` separado para un hermano independiente; `port: 0` solo pide al sistema operativo el puerto de esa instancia y no separa su estado. Al inicio, sincroniza los modelos de cada proveedor en el catálogo de Codex. Al apagarlo, restaura el Codex nativo, a menos que se haya lanzado como un servicio administrado (`OCX_SERVICE=1`). Un hermano iniciado junto a un proxy en ejecución no hace ninguna de las dos cosas: sirve solicitudes directas solo en su propio puerto, y Codex, Grok y Claude permanecen apuntando al proxy que ya se estaba ejecutando. Con un `OPENCODEX_HOME` separado, el inicio comprueba el registro de entorno de ejecución del hogar predeterminado y administra Grok y Codex destinos de bucle de retorno para un propietario de opencodex en vivo antes de la sincronización. Una casa personalizada sin propietario en vivo todavía se sincroniza normalmente; `ocx sync` y `ocx grok apply` explícitos permanecen disponibles. Detener a ese hermano con `ocx stop` o una señal también deja su configuración sola. Mientras se ejecuta, el proxy también mantiene Codex apuntado a sí mismo: cuando el enrutamiento opencodex en `~/.codex/config.toml` nombra otro puerto local donde no opencodex ha respondido durante aproximadamente 20 segundos (una instancia que lo volvió a apuntar y luego murió, por ejemplo), el proxy vuelve a apuntar Codex en su propio puerto e imprime una advertencia. Codex hilos abiertos mientras tanto, mantenga la dirección muerta hasta que los vuelva a abrir.

Cuando el inicio se rechaza porque no se puede verificar el propietario del proxy, el error indica el motivo. Para los dos motivos de PID (`pid-probe-failed`, `pid-identity-unverified`) también indica la recuperación: si no hay ningún proxy de OpenCodex en ejecución para este directorio, elimina `runtime-port.json` y `ocx.pid` en `$OPENCODEX_HOME` (`~/.opencodex` si no está definido) y vuelve a iniciar. Un registro escrito por una versión actual guarda la hora de creación del proceso propietario y su espacio de nombres de PID, de modo que en macOS, en Windows y en el espacio de nombres de PID del propio host Linux se reconoce un PID que otro proceso reutiliza después (por ejemplo, tras un reinicio) y el inicio continúa por sí solo. El espacio de nombres de PID propio de un contenedor solo se compara dentro de un mismo arranque: tras un reinicio, un PID reutilizado allí solo se reconoce cuando su línea de comandos legible muestra un programa distinto de OpenCodex, y el inicio sigue rechazándose cuando la línea de comandos no se puede leer o el proceso pertenece a otro usuario; elimina los dos archivos una vez, como se indica arriba. Un registro escrito por 2.100.13 o una versión anterior no tiene espacio de nombres de PID: si su PID se reutiliza, el inicio puede seguir rechazándose hasta que elimines los dos archivos una vez, y el siguiente registro usa el formato nuevo. En Windows la hora de creación procede del identificador del proceso, o de CIM cuando no se puede abrir; la CI ejecuta la ruta del identificador en equipos Windows, y la ruta de CIM no se ha comprobado en un equipo real.

`--socks5` (por defecto `127.0.0.1:10808`) guarda `config.proxy` como una URL de SOCKS5 y las rutas de salida HTTP (S) a través de un túnel real SOCKS5. `--socks5-off` borra solo ese proxy SOCKS5 guardado; no elimina un proxy HTTP. El valor sobrevive `ocx update` porque vive en config, no en el paquete instalado. Se puede incluir un nombre de usuario y una contraseña proxy en la URL, pero los registros de inicio los redactan.

```bash
ocx start
ocx start --port 8080
ocx start --port 10100 --socks5
ocx start --socks5-off
```

### `ocx stop [--json] [--deadline-ms <ms>]`

Si un proceso hermano sirve un Remote Link guardado, `ocx stop` verifica la instancia y la titularidad del Link y detiene solo ese proceso. El enrutamiento compartido se conserva.

En Windows x64, si WMI no devuelve el propietario de un proceso auxiliar del servicio que coincide con la instalación, OpenCodex puede verificar la cuenta de Windows y la hora de creación mediante un identificador del proceso en ejecución. Si no se puede confirmar el propietario, el proceso sigue en ejecución. Si el error menciona el registro en el Programador de tareas, consúltalo con `ocx service status`.

Un Child de Remote Link sin supervisor que recibe una señal de apagado restaura Codex nativo y Grok administrado antes de liberar su listener, comprobando de nuevo la conexión atendida antes de cada escritura. La supervisión de servicio o Desktop, la propiedad de otra instancia y los traspasos de reinicio o reciclaje conservan las integraciones. El Child aplaza la restauración de Codex nativo y Grok solo cuando una parada activa y verificada del padre es titular del recibo correspondiente. El Child completa la limpieza de archivos con la sincronización bloqueada antes de liberar el listener. Un recibo antiguo o ilegible, por sí solo, mantiene el listener abierto y conserva las pruebas de recuperación. Durante el apagado se rechaza un reinicio vinculado con `409 runtime_stopping`. Una terminación forzada puede omitir los manejadores de señales; sigue siendo necesaria la restauración del `ocx stop` del padre. Para volver a enrutar Codex por el Home, inicia primero el Child con `ocx start`, o `ocx service start` si está instalado como servicio, y después ejecuta `ocx sync --restart-codex`. Iniciar por sí solo no restablece el enrutamiento. Sincronizar con el Child detenido también lo restablece, pero apuntaría a un listener que no está ejecutándose: inicia primero el Child.

Durante el apagado por señal sin supervisor, si se rechaza la limpieza de archivos o la restauración de Codex nativo o Grok, incluso por titularidad no verificable, el listener permanece abierto y la sincronización queda pausada; repara la configuración o la evidencia de titularidad indicada y vuelve a ejecutar `ocx stop`. Para salir del Home después de una parada rechazada, `ocx disconnect --recover-config --yes` completa la recuperación de la configuración y reinicia el Child retenido como OpenCodex independiente. Una parada o recuperación todavía en curso sigue rechazando el reinicio. Una parada explícita comprueba que el Child sigue atendiendo la conexión Link guardada y admite el bloqueo de parada. Después elimina las integraciones de archivos creadas por el Link antes de detener el proceso o el servicio. Si la conexión guardada no es válida, ha cambiado de titular o se rechaza la limpieza de archivos, repara la conexión o las pruebas de titularidad indicadas y vuelve a intentarlo. La parada también se rechaza antes de terminar el proceso si un registro de recuperación anterior impediría la restauración nativa. En una parada explícita con `ocx stop`, la restauración nativa se intenta después de que el Child haya terminado; un rechazo informa de la restauración incompleta y conserva las pruebas de recuperación, pero el listener ya está detenido.

La orden debe guardar su recibo de recuperación antes de pedir al gestor del servicio o al proceso que se detenga. En Linux, la terminación directa requiere que el kernel admita pidfd. En macOS, la parada directa envía un solo SIGTERM. Si falla la parada directa, consulta el motivo en el terminal o supervisor del Child, corrige el problema indicado y vuelve a ejecutar `ocx stop`.

Si un Child de Remote Link sigue ejecutando una versión sin el bloqueo de parada, como v2.100.4, la CLI actual rechaza detenerlo. Para conservar la conexión guardada con el Home:

1. Cierra Codex, Grok y los demás clientes que usan el Child antes de liberar su puerto.
2. Detén el entorno antiguo desde su supervisor original. Pulsa Ctrl+C en su terminal si está en primer plano, usa Stop y cierra la aplicación Desktop si lo supervisa, o ejecuta `ocx stop` desde la **instalación antigua** si es un servicio en segundo plano, incluido el Programador de tareas de Windows.
3. Una vez detenido, ejecuta `ocx stop` desde la **instalación actual**, con el mismo `OPENCODEX_HOME` y los mismos directorios de los clientes. Así se completa la limpieza de las rutas de archivos y se conserva la conexión. Mantén cerrados los clientes y resuelve los errores de restauración antes de continuar. En Linux también funciona sin acceso al gestor de usuario de systemd si no existen la unidad instalada ni los registros de instalación del servicio y los endpoints locales conocidos están inactivos.
4. Inicia el entorno actual con `ocx start`, con `ocx service start` si hay un servicio instalado o con la aplicación Desktop actualizada si esta lo administra. Una vez que el Child esté activo, ejecuta `ocx sync --restart-codex`.

Un cliente nativo que no pueda demostrar si atiende una conexión Link o Hub rechaza la parada. Actualiza y reinicia los clientes nativos antiguos mediante su supervisor y vuelve a intentarlo. En un entorno independiente, el comando detiene el proxy en ejecución por su PID, elimina el archivo PID y restaura Codex nativo. Si hay un servicio administrado, `ocx stop` lo detiene primero para impedir que vuelva a iniciar el proxy.

En un cliente conectado a un Hub, la parada conserva el enrutamiento de Codex, su catálogo y la
configuración de Grok, incluso si se detiene correctamente mediante la API. Esos ajustes pertenecen
a la conexión; `ocx start` vuelve a servirlos sin reinyección. Usa `ocx disconnect` para devolver Codex
a su propia cuenta. Si un cliente conectado ya muestra enrutamiento nativo, `ocx status` indica
`ocx sync --restart-codex` para recuperarlo.

Una parada explícita en un Child de Remote Link restaura el enrutamiento y el catálogo nativos de
Codex y los metadatos respaldados del historial de reanudación, y elimina la configuración administrada
de Grok cuando la restauración compartida termina correctamente. La conexión guardada con Home
se conserva; `ocx disconnect` la elimina. Para volver a usar Home desde Codex, inicia el Child con
`ocx start` (o `ocx service start` si hay un servicio instalado) y después ejecuta
`ocx sync --restart-codex`. Iniciar por sí solo no vuelve a aplicar el enrutamiento;
sync no recrea el bloque de Grok. Si no se puede confirmar la titularidad de la conexión antes de
detener el servicio, la API de parada devuelve HTTP 409 con `sharedTeardown: "refused"` y mantiene
en ejecución el proxy y el gestor del servicio. Deja que termine cualquier conexión o desconexión
pendiente y vuelve a intentarlo.

Antes de modificar el servicio, la parada de un cliente conectado verifica el listener frente al
registro local protegido del entorno de ejecución. Tanto los listeners de rol cliente como los proxies
ordinarios deben demostrar esa identidad; un proxy ordinario debe además declarar, mediante una
lectura autenticada, que conserva los ajustes al detenerse mediante API, señal y servicio.
Los entornos antiguos o no verificados se rechazan antes de actuar. Actualiza o reinicia ese entorno
mediante su supervisor y reinténtalo. Usa `ocx disconnect` solo si quieres liberar las integraciones
de la conexión. Si el cliente ya está detenido, otra parada verifica que el gestor del servicio esté
inactivo y que no haya listeners en los endpoints locales conocidos antes de devolver el resultado
habitual de proceso ausente. Para un Child de Link en Linux sin servicio instalado, se aplica la
comprobación de ausencia descrita arriba. Con el puerto configurado en `0`, se comprueba el puerto concreto
guardado en el registro del entorno. Sin ese endpoint registrado, se rechaza la parada porque
no se puede demostrar que el entorno esté ausente.

Mientras OpenCodex Desktop esté abierto, `ocx stop` no mantiene detenido el proxy: la aplicación lo trata como una salida inesperada y lo inicia de nuevo, en segundos si lo había iniciado ella o en aproximadamente un minuto si solo se había conectado a él. Usa **Stop proxy** en su bandeja, para un proxy iniciado por la aplicación, o **Quit** para mantenerlo detenido. Por esa misma razón, el botón **Stop** del dashboard rechaza la acción con `desktop_supervised` sin cambios cuando el proxy pertenece a la aplicación. En otros entornos, ejecuta `POST /api/stop`, salvo con el Programador de tareas de Windows: allí un contenedor puede reiniciar el proxy después de terminar la tarea. El dashboard responde `respawnable_service`, no cambia nada y pide ejecutar `ocx stop` desde fuera del proxy para verificar que no reaparezca antes de restaurar los ajustes del cliente.

El panel de control también se niega cuando el proxy está ejecutando *como* el servicio launchd o systemd instalado. Detener ese administrador desde el interior del proxy terminaría el proceso antes de que se restaure el Codex nativo, dejando la configuración del cliente apuntando a un proxy que se ha ido, por lo que el panel de control devuelve `self_unload_service`, no cambia nada y le pide que ejecute `ocx stop`, lo que detiene el servicio desde el exterior y completa la restauración.

Una salida proxy sola no confirma que la restauración compartida Codex / Grok tuvo éxito. Si la respuesta de parada informa de un fallo, es ilegible o no confirma el modo de desmontaje asignado, el CLI mantiene la restauración con el padre de parada después de las comprobaciones de propiedad y reaparición existentes. No entra en el repliegue forzado para un proceso que ya se ha observado que ha salido. Un aplazamiento respaldado por recibos aún deja la restauración final y la limpieza de recibos con el padre; el fracaso en restaurar la configuración del cliente compartido mantiene la parada fallida y su recibo pendiente.

`ocx stop --json` ejecuta la misma parada y escribe un resumen versionado (`schema: "ocx-stop/1"`) en stdout; los mensajes de progreso van a stderr. El resumen indica el resultado (`stopped`, `not-running`, `history-incomplete`, `history-deferred` o `failed`), la clasificación del servicio y del proxy, si el entorno de ejecución está detenido y un mensaje estable de una línea. Los códigos son iguales con y sin `--json`: 0 si termina correctamente, 1 si falla, 79 si solo quedó incompleta la limpieza del historial de Codex y 80 si el desmontaje compartido se aplazó y sigue pendiente. El código 81 indica que una actualización del dashboard con reinicio transfirió el enrutamiento y catálogo de Codex al futuro proxy en vez de restaurar Codex nativo. Con 81 el proxy está detenido; el reiniciado libera el desmontaje conservado después de su primera sincronización. Si no llega a iniciarse, el siguiente `ocx stop` restaura Codex nativo.

Las paradas de Windows añaden un objeto opcional `settlement` con `version: 1`, `ownership` (`verified`/`unknown`), `manager` (`settled`/`unsettled`/`unknown`), `teardown` (`certified`/`outstanding`/`unknown`) y `endpoint` (`dead`/`live`/`foreign`/`unknown`). `teardown` indica `outstanding` mientras quede en el directorio de OpenCodex algún recibo de desmontaje, incluido uno en cuarentena, y `endpoint` indica `live` solo cuando la parada identificó el listener de esta instalación en el puerto. Se omite cuando la parada no registró evidencia de la parada verificada de Windows. Si una parada rechazada de la actualización tiene ese settlement certificado y el actualizador confirma además que el endpoint está muerto, una instalación de servicio de Windows ejecuta una sola reparación del servicio y verifica un proxy sano con la versión instalada sin cambios; una restauración fallida se informa sin iniciar un proxy directo de respaldo. Cualquier settlement incierto o incompleto mantiene la guía de rechazo y no inicia nada. Si la limpieza del historial de Codex no terminó (código 79), `teardownOutstanding` indica si queda algún otro recibo de desmontaje en el directorio de OpenCodex.

#### Detener el servicio en Windows

En Windows, `ocx stop` detiene una tarea registrada del Programador de tareas o un servicio nativo WinSW mediante una parada verificada. Primero finaliza la tarea y después solo los procesos envoltorios `wscript.exe` y `cmd.exe` que puede vincular a esta instalación (el lanzador o script de servicio de este directorio, una cadena de procesos padres que conduce al proxy o al servicio del Programador de tareas, y una hora de inicio registrada), y espera a que terminen. Solo entonces detiene el proxy de forma controlada. Después confirma que el puerto permanezca libre unos seis segundos y que ningún envoltorio se haya reiniciado, para impedir que un bucle de reinicio vuelva a iniciar el proxy tras una parada exitosa.

OpenCodex verifica que la tarea programada inicie esta instalación con tu cuenta de Windows
y comprueba las cuentas de sus desencadenadores y de cada instancia en ejecución antes de detenerla. Una tarea deshabilitada
de tu cuenta se considera inactiva si no tiene instancias en ejecución. Si hay una tarea en cola,
OpenCodex no confirma la parada. Si la comprobación falla,
revisa el lanzador, las cuentas de los desencadenadores y la cuenta de ejecución en el Programador
de tareas. Finalizar sus instancias no repara el registro. Repara un registro que te pertenezca
o contacta con su propietario o administrador. La parada rechaza nuevas acciones al vencer
su límite de tiempo, cancela el proceso auxiliar de parada y conserva los cambios confirmados
en el resultado, incluso si la verificación final sigue pendiente.
Si se envía la autorización y el auxiliar no responde antes del plazo, la CLI indica
que no pudo leer el estado del servicio (`state-unknown`) y marca la parada como fallida.

OpenCodex solo finaliza directamente un envoltorio si comprueba que pertenece a tu cuenta.
Ignora los envoltorios que pertenecen a otro usuario. Si no puede verificar el propietario
de un envoltorio que debe finalizar, detenlo desde la sesión de su propietario con el
Administrador de tareas y vuelve a intentarlo.
Si OpenCodex no puede confirmar que un envoltorio terminó porque no dispone de un identificador
de objeto de proceso (handle), como puede ocurrir en ARM64, compruébalo en el Administrador de tareas desde la sesión
de su propietario, detenlo si sigue en ejecución y vuelve a intentarlo.

Si no puede demostrarse que el servicio se detuvo, `ocx stop` no envía una solicitud de parada al proxy ni continúa con la restauración nativa compartida. En un Child de Remote Link, el prevuelo puede haber eliminado ya las integraciones de archivos propiedad del Link y pausado la sincronización; repara la parada del servicio y vuelve a ejecutar `ocx stop`. El comando falla. Con `--json`, el resumen conserva `outcome: "failed"` y `proxy: "unknown"`, y añade `serviceStopReason`:

| `serviceStopReason` | Significado | Qué hacer |
|---|---|---|
| `access-denied` | Se denegó la finalización de la tarea o de un envoltorio, normalmente por detener una tarea elevada desde una terminal sin elevar | Ejecuta `ocx stop` desde una terminal elevada |
| `unbound-wrapper` | No se pudo vincular al servicio un envoltorio que ejecuta el script de servicio de este directorio, por ejemplo uno iniciado manualmente | Finaliza ese `wscript.exe`/`cmd.exe` y vuelve a intentarlo |
| `evidence-unreadable` | No se pudo verificar la tarea, el envoltorio o el estado del servicio, o confirmar que el puerto está libre | Sigue las indicaciones del mensaje de parada o consulta `ocx service status` y vuelve a intentarlo |
| `unverified-budget` | El tiempo restante no permitía verificar la parada, por lo que no se cambió nada | Vuelve a intentarlo desde una terminal |

Si otro programa escucha en el puerto después de que terminen los procesos de esta instalación, la parada sigue siendo exitosa y `--json` informa `portHeldByForeign: true`. Ambos campos son adicionales y no existe ningún valor nuevo de `outcome`. `serviceStopReason` se omite cuando no hay nada que informar; `portHeldByForeign` aparece (`true` o `false`) siempre que se haya comprobado el puerto y se omite en caso contrario.

`--deadline-ms <ms>` limita toda la parada desde el inicio del comando. Antes de cambiar nada, comprueba que el tiempo restante cubra el peor caso (unos 57 segundos para un servicio registrado del Programador de tareas con la configuración predeterminada); de lo contrario, rechaza la operación con `unverified-budget`. Sin esa opción, usa `OCX_STOP_DEADLINE_MS` (la aplicación de escritorio lo establece) o, en su ausencia, 60 segundos. La parada que `ocx update` y la actualización del panel ejecutan antes de reemplazar los archivos del paquete usa 75 segundos, salvo que `OCX_STOP_DEADLINE_MS` esté definido; el tiempo límite de actualización del panel lo tiene en cuenta. macOS y Linux ignoran ambos.

La parada solo finaliza la instancia activa. Los desencadenadores de inicio de sesión y desbloqueo de la tarea siguen habilitados, por lo que el proxy volverá a iniciarse en el siguiente inicio de sesión o desbloqueo; usa `ocx service uninstall` para eliminar el servicio. `ocx service stop`, `ocx service uninstall`, `ocx uninstall` y `ocx service install` usan la misma parada verificada: la desinstalación y la instalación rechazan eliminar o reemplazar la tarea si no se puede demostrar que el servicio está detenido, y la instalación también se detiene si otro programa ocupa el puerto. En Windows en Arm aún no se pueden finalizar los envoltorios, por lo que una parada que lo requiera devuelve `evidence-unreadable`; finaliza el envoltorio manualmente y vuelve a intentarlo.

Durante una instalación del Programador de tareas, el tiempo no utilizado del análisis de procesos puede dar a la CLI hasta cuatro segundos para verificar la tarea registrada y detener sus instancias en ejecución dentro del mismo plazo.

Para una adquisición aprobada por el escritorio, `ocx stop --json` también acepta el conjunto completo de `--expect-*` valores suministrados por `ocx resolve --json`. En Windows, esta parada vigilada puede detener una tarea del Programador de tareas solo cuando su definición registrada, el estado de ejecución y el antepasado de la envoltura demuestren que posee el proxy aprobado. Un servicio WinSW debe probar su ruta binaria instalada y la ascendencia PID del servicio. Después de detener cualquiera de los administradores, el CLI señala el proxy aprobado por separado y verifica que la tarea ya no se esté ejecutando, que no sobreviva ningún envoltorio y que se detenga WinSW. Un proceso `wscript.exe`, `cscript.exe` o `cmd.exe` con una línea de comandos ilegible en la cadena de supervisión del proxy aprobado (o sobrevivir bajo el administrador detenido) deja desconocida la propiedad del envoltorio, por lo que el stop vigilado no puede informar el éxito. La evidencia faltante o ilegible bloquea la parada vigilada.

### `ocx restart`

Cuando este CLI es más nuevo que un proxy POSIX independiente certificado, el reinicio puede detener la instalación anterior y ejecutar esta. Esta actualización vigilada requiere un hogar físico no reclamado, un proxy separado cuyo padre es PID 1, supervisión de servicio positivamente inactiva y una versión conocida CLI. Un registro de servicio launchd instalado pero descargado o systemd inactivo solo es elegible cuando no conlleva ningún reclamo de propiedad. Ambos dominios launchd deben estar ausentes; systemd debe informar inactivo con MainPID cero. La evidencia de un gerente ilegible o incierto se niega. El comando congela todos los registros de servicio y la definición de la plataforma y los verifica a través de stop, lanzamiento y publicación secundaria. Cualquier reescritura, reemplazo, cambio de permiso o creación / eliminación de registros se niega; reintente después de inspeccionar `ocx status`. El stop usa la misma conexión que probó la identidad del viejo proxy. El comando se inicia una sola vez después del apagado confirmado, luego requiere el PID hijo exacto, el punto final, la prueba de identidad nueva y la versión coincidente. La versión que falta, la parada incierta, el tiempo de espera o un reemplazo inesperado informa de un fallo sin otra parada o inicio. Si el entorno de ejecución este CLI se lanzaría sigue siendo el pequeño marcador de posición, una instalación npm en el lugar deja antes de su postinstalación, el reinicio se niega antes de detener cualquier cosa; después de una parada confirmada, espera el entorno de ejecución dentro de la misma fecha límite y no lanza nada si no llega. Windows, en primer plano, supervisado por el escritorio, servicio activo, cliente conectado y tiempos de ejecución hermanos no utilizan esta ruta de actualización; utilizar sus controles de ciclo de vida de posesión. Un proxy más nuevo o una versión incomparable aún rechaza una degradación in situ. Utilice el `ocx` de la instalación más reciente para reiniciar; inspeccione `which -a ocx` y `ocx status` para identificarlo. Los rechazos de elegibilidad nombran la razón y la siguiente acción: use el `ocx service restart` de la instalación propietaria para un servicio, el terminal propietario para un proxy en primer plano o la aplicación de servicio / escritorio propietario en Windows. La ascendencia desconocida o un objetivo cambiado requiere `ocx status` antes de cualquier reinicio.

En un entorno cliente conectado (Remote Link Child o cliente Hub), `ocx restart` pide al propio entorno iniciar su reemplazo en el mismo puerto. Si el reemplazo no responde dentro del plazo, se detiene y el entorno anterior vuelve a ocupar el puerto y sigue atendiendo; el comando informa que el reinicio no se completó. Un entorno cliente administrado por un servicio o la aplicación Desktop rechaza la solicitud y sigue funcionando ("Restart not performed; the running client runtime was kept"); reinícialo con `ocx service restart` o desde la aplicación. Un entorno cliente con solo `OCX_SERVICE=1` (un servicio instalado antes de 2.49, o un proxy iniciado por `ocx claude`, `ocx codex` u `ocx opencode`) no puede demostrar quién lo controla y siempre se rechaza sin detener nada: vuelve a registrar su servicio una vez con `ocx service repair` o, si es el proxy de un acompañante, ejecuta `ocx stop` y vuelve a iniciarlo. Consulta [Paridad de aplicación de Remote Link](#remote-link-apply-parity).

Si los archivos de paquete o el entorno de ejecución del Bun permanecen incompletos después de que el instalador haya salido o haya fallado, ejecute `ocx status`, detenga cualquier proxy que se ejecute a través de su propietario (`ocx stop`, o su servicio o aplicación de escritorio), luego vuelva a instalar con el mismo administrador de paquetes y vuelva a iniciarlo. Véase [Fallo de actualización](/es/troubleshooting/update-failed).

Cuando un proxy se está ejecutando, pida que PID y puerto certificados exactos se reinicien en su lugar, espere a que su normal, y verificar un entorno de ejecución diferente PID en el mismo puerto. Enrutamiento y servicio gestionados La supervisión permanece instalada en todas partes; una petición incierta se observa más bien que se repite como un problema. Parada/Inicio por separado. Si no se está ejecutando ningún proxy, el comando vuelve a la posición normal. `ensure` Inicio. Si un reinicio aceptado pierde su reemplazo, el comando intenta un inicio de recuperación limitado incluso cuando el inicio automático Codex está deshabilitado, e informa de un error si no se inicia ningún proxy. Cuando el proxy inicia su propio reemplazo (ningún servicio en segundo plano lo supervisa) después del drenaje terminado normalmente, un reemplazo que sale antes de que responda se inicia de nuevo hasta dos veces. ¿Qué Las impresiones de reemplazo van a `~/.opencodex/restart-handoff.log`, que se mantiene cerca de 256 KiB: a El reinicio lo vacía una vez que alcanza ese tamaño, y el reemplazo en ejecución lo verifica una vez por minuto. Un proxy que la aplicación de escritorio OpenCodex inició no inicia su propio reemplazo: sale y la aplicación inicia el nuevo proxy en el mismo puerto. Si no se puede certificar un oyente en vivo a un PID en entorno de ejecución (incluido un proxy de actualización previa), se produce un error de reinicio Cerrado sin un `ensure` o detener/iniciar el retroceso. Después de confirmar la propiedad, el uso `ocx stop` entonces
`ocx start` para un proxy independiente. Para un proxy administrado por servicio, use `ocx stop` seguido por
`ocx service start` Se restablece la supervisión. Una invocación vuelve a observar las razas de descubrimiento transitorias. Un inicio fallido se vuelve a intentar solo cuando el intento anterior nunca lanzó un niño o se sabe que el niño lanzado ha salido. Si un inicio aún puede estar en ejecución, reinicie los informes del error original sin iniciar un segundo proxy, incluso cuando una investigación de salud no encuentra nada. Cuando un reinicio aceptado nunca publica un reemplazo, el comando vuelve a observar una vez antes de renunciar a — un proxy que se estrelló a mitad de reinicio lee ausente y se inicia fresco, mientras que un reemplazo que aterrizó justo después de la espera de reemplazo acortada todavía demuestra el éxito dentro del plazo general de observación. Fuera de la ruta de actualización CLI más reciente, un destino en vivo es nunca se detuvo para hacer espacio, por lo que un proceso de escucha rancio no puede ser reemplazado por un segundo Para el puerto. Cada intento fallido de inicio es seguido por un ritmo y una fuerte re-observación antes de la siguiente intento: un niño que acaba de ser lanzado puede seguir siendo vinculante, y los pasos posteriores a la salud puede haber lanzado en un proxy que ya sirve. Una lectura en vivo significa no se genera un segundo comienzo: un rechazo limpio luego da fe del éxito, mientras que un tiro se propaga como un fallo de inicio porque el trabajo posterior a la salud falló en un proceso de servicio. Durante la recuperación de un accidente después de un reinicio en vivo aceptado, el éxito requiere una entorno de ejecución PID en el puerto original: si el PID original se vuelve a leer en vivo, el reinicio falla como un reemplazo perdido en lugar de informar el éxito. Pruebas de ausencia y lanzamiento-salida confirmadas juntas permiten otro intento de inicio. Mientras que el PID anterior todavía está activo, o una sonda es incierta, la La ventana de confirmación mantiene la votación para un reemplazo dentro de la reserva en lugar de Fracasó de inmediato. Un segundo proxy nunca se genera junto a uno vivo. La espera de reemplazo termina lo suficientemente temprano como para que la ventana de confirmación aún se ajuste dentro del plazo de observación general.

La recuperación del puerto después de la parada o actualización respeta una comprobación de proceso OCX fallido incluso cuando el PID se registró antes del apagado. Un soporte en vivo rechazado se deja en funcionamiento y evita la limpieza de la fila TCP. Si no se verifica, la espera de recuperación limitada puede caducar con el puerto todavía ocupado. Compruebe el titular del puerto actual y vuelva a intentar el reinicio después de que se resuelva el conflicto.

### `ocx ensure`

Asegúrese de que se está ejecutando un proxy en segundo plano y, a continuación, sincronice su catálogo de modelos en vivo. Si `codexAutoStart` es `false`, se imprime que el inicio automático está deshabilitado y no hace nada.

Con una configuración de cliente conectado validada, `ensure` tiene éxito sin iniciar un proxy de proveedor local después de conciliar el diario del cliente. Esto no prueba ni certifica la disponibilidad del concentrador remoto. El estado del cliente no válido o no coincidente sigue fallando.

### `ocx restore [back]` · `ocx eject [back]`

Restaurar nativo Codex **sin** detener el proxy - tiras de las líneas de configuración inyectadas y entradas de catálogo enrutado para llanura `codex` funciona de forma nativa de nuevo. `eject` es un alias de `restore`.

La salida del catálogo restaurado excluye los modelos nativos retirados, incluidos los `gpt-5.3-codex-spark`, ya sean almacenados como ID desnudos o filas calificadas para cuentas de confianza. Esto se aplica con o sin una copia de seguridad del catálogo; se conservan la copia de seguridad original y la configuración histórica seleccionada por el usuario.

La restauración informa de un fallo en lugar de reemplazar los archivos de configuración modificados cuando un diario guardado carece de los hashes de inyección correspondientes. Los archivos actuales y el diario permanecen disponibles para su revisión; ver [recuperación sin hashes de inyección](/es/guides/codex-integration/#recovery-without-injection-hashes).

Pase `back` para volver a señalar el plano `codex` en un proxy que ya se esté ejecutando sin cambiar el ciclo de vida del proxy:

```bash
ocx restore back
ocx eject back
```

### `ocx recover-history --legacy-openai --yes`

Recuperación explícita para versiones de desarrollo anteriores que volvieron a mapear el historial de la aplicación Codex antes de que existiera el soporte de copia de seguridad reversible. Cierre primero Codex si su base de datos de historial está bloqueada.

Este es un reetiquetado amplio y destructivo: cada hilo de mensaje de usuario etiquetado actualmente `opencodex` se cambia a `openai`, `exec` se normaliza a `cli` y se establece el marcador de evento. Eso incluye la historia legítima de proveedores dedicados. Realice una copia de seguridad del estado y ejecútelo solo cuando se pretenda ese alcance completo.

La comprobación previa se detiene antes de reetiquetar y muestra `history_rollout_uninspectable` si el historial de un hilo solo existe en formato `.jsonl.zst`, si el último registro no termina con un salto de línea o si no se puede determinar el formato de los últimos registros al leer hasta 16 MiB. Conserve los archivos existentes. Este comando no reconstruye el índice de conversaciones de la aplicación móvil.

### `ocx recover-history --ocx-compaction <thread-id> --yes`

Repare un hilo que se compactó a través de un proveedor enrutado antes de reanudarlo a través del Codex nativo. El comando lee el subproceso exacto seleccionado por UUID, guarda una copia de seguridad privada de byte por byte y, a continuación, convierte solo el estado de compactación `ocx1:` / `ocx2:` propiedad de OpenCodeX en un resumen sencillo que el Codex nativo puede reproducir. El contenido cifrado nativo y otros hilos se dejan sin cambios. Cierre el subproceso seleccionado antes de ejecutar el comando; un cambio de implementación concurrente hace que la recuperación se detenga sin reemplazar el archivo.

### `ocx uninstall` · `ocx remove`

Detenga el servicio y el proxy, elimine el servicio y la compensación Codex, restaure el Codex nativo y, a continuación, elimine la configuración local opencodex solo si todos los pasos de restauración tuvieron éxito. `remove` es un alias de `uninstall`. La limpieza de configuración requiere metadatos de propiedad creados por una instalación nueva; los directorios heredados o compartidos se dejan en su lugar. OpenCodex 2.100.30 y versiones anteriores también podían crear un directorio de configuración sin esos metadatos, normalmente cuando `ocx start` u `ocx sync` era el primer comando. OpenCodex no puede distinguir ese directorio de uno que contiene tus propios archivos, así que la desinstalación lo deja en su lugar, explica el motivo y muestra un comando para apartarlo. Revisa el contenido antes de borrarlo.

Cuando `ocx uninstall` se ejecuta como root o desde una terminal Windows elevada, comprueba primero que ninguna otra cuenta pueda modificar el directorio de configuración, sus antecesores ni los directorios que contiene. También comprueba que ningún enlace interno salga de ese directorio; en Windows exige que no haya enlaces. Si una comprobación falla, se detiene antes de modificar nada e indica el motivo. Ejecuta `ocx uninstall` con la cuenta propietaria, sin `sudo` ni privilegios de administrador, o restringe los directorios a esa cuenta y elimina esos enlaces antes de reintentarlo. En Windows ARM64, donde no puede determinarse la elevación, se aplica la misma comprobación; si no puede completarse, detén opencodex y elimina tú mismo el directorio de configuración.

Una entrada registrada cuyo directorio padre dentro de la configuración sea un enlace simbólico o junction se conserva y se informa como ruta pendiente; el resultado es una desinstalación parcial. Sustituye ese enlace por el directorio real o elimínalo, y vuelve a ejecutar `ocx uninstall` para terminar.

Si un cambio en la configuración de un cliente quedó interrumpido y no se puede resolver, por ejemplo porque falta el directorio del cliente o porque lo hizo una versión más reciente de opencodex, la desinstalación conserva el directorio de configuración e indica el cliente y el motivo. Consulta [Cambios interrumpidos](/es/guides/integrations/#interrupted-changes) para terminar cada caso de forma segura.

Ambos comandos no aceptan argumentos. Las banderas no soportadas (incluyendo `--dry-run` y `--yes`) salen con el estado de uso 2 antes del prevuelo o desmontaje; no se realizan cambios. Para obtener ayuda, ejecute `ocx help uninstall` o `ocx help remove`.

<a id="status-and-health"></a>

## Situación y salud

### `ocx status [--json]`

El estado y `ocx doctor` también comprueban si `ocx start` sería rechazado porque no se puede verificar la propiedad del proxy, con la misma comprobación de solo lectura que ejecuta el inicio, limitada a un segundo: el estado cuando ningún proxy responde a su comprobación de salud, y el doctor cuando no encuentra ningún proxy activo verificado. En ese caso, la línea del proxy y la sugerencia del doctor muestran el texto del error de inicio con su paso de recuperación, y `--json` informa `proxy.startupRefusal: { reason, message }` (en otro caso `null`). Describe el estado actual, no un fallo anterior; una comprobación que solo agota el tiempo no informa nada, y un cliente conectado no se comprueba.

Estado y `ocx doctor` comparan la versión de este CLI con la del proxy en ejecución. Si el CLI es más nuevo, reinicie el proxy utilizando la instalación actual prevista; para un servicio en segundo plano, ejecute `ocx service restart`. En macOS, un sesgo de versión deja la definición de servicio byte-idéntica, por lo que `ocx service repair` no recargaría nada y mantendría el antiguo proceso en servicio. En un Child de Windows conectado mediante un Remote Link con el Programador de tareas, `ocx service restart` se niega, así que `ocx status` (no `ocx doctor`) indica el orden que sí funciona: para un enlace que añadió el Home, `ocx link revoke --link-id <id>` en el Home (u `ocx disconnect --expect-link <id>` en el Child cuando el Home ya no lo muestra), luego `ocx service restart` y volver a añadir el enlace; para un enlace que inició el Child, `ocx disconnect` en el Child, luego `ocx service restart` y volver a conectarse. Si el `client-link.json` del Child ya no nombra ese enlace, la desconexión no puede revocarlo en el Home, así que el consejo añade `ocx link revoke --link-id <id>` en el Home justo después de la desconexión; volver a conectarse mientras el Home aún tiene el enlace falla con `link_exists`. Cuando los registros de enlace del Child no se pueden leer y ninguno nombra el enlace, no se sabe quién lo inició y `--expect-link` se negaría, así que el consejo no nombra ninguna desconexión y pide comprobar el enlace con `ocx connect status --json` en el Child y `ocx link status` en el Home primero. En una instalación de Desktop, se mantiene en su lugar la solución que indica el aviso de Desktop existente. Si el proxy es más nuevo, actualice el CLI o resuelva `PATH` a la instalación prevista. Estos diagnósticos no reparan el servicio ni cambian si se permiten solicitudes.

Las cadenas de versión idénticas y los marcadores de posición `unknown` / `0.0.0` suprimen la advertencia, al igual que una versión proxy ausente. El doctor no reporta marcadores de posición como un partido confirmado. Las diferentes cadenas aún producen una advertencia neutral cuando no pueden analizarse estrictamente como SemVer o difieren solo en los metadatos de compilación; ninguno de los lados se llama más antiguo. Las versiones no se recortan y no se normaliza un `v` principal. JSON expone el mismo consejo en `versionSkew`, cuyos campos permanecen `cliVersion`, `proxyVersion`, `skewed` y `warning`.

En un Remote Link Child y su Home, `--json` también informa `appliedCodexSettingsDigest`, `lastApplyAt` y `runtimeStartedAt`; consulta [Paridad de aplicación de Remote Link](#remote-link-apply-parity).

Imprima un resumen de diagnóstico de solo lectura: PID proxy, accesibilidad `/healthz`, URL del panel de control, ruta de configuración, proveedor predeterminado, configuración de inicio automático Codex, estado del servicio, estado de compensación y la casa Codex efectiva redactada. Solo la firma de inicio de ejecución Windows explícita y de alta confianza de Orca agrega una advertencia procesable de desajuste de App-home; nunca cambia `CODEX_HOME` automáticamente. También advierte cuando el Codex enrutamiento opencodex escribió nombres de un puerto local que el proxy en ejecución no sirve. `ocx sync` lo repara inmediatamente, y un proxy de propietario en ejecución también puede volver a apuntarlo por su cuenta una vez que nada responde en ese puerto. El estado de un hermano no lo informa, porque su enrutamiento nombra el proxy al lado del cual se ejecuta.

Cuando un proxy en vivo ya ha pasado la verificación de identidad / vitalidad, `ocx status` prefiere el informe de salud de inicio certificado de ese proceso para reiniciar la seguridad y la viabilidad del servicio. Esto evita falsos negativos de una prueba de administrador de servicio local de shell que carece del entorno de administrador del servicio en ejecución. El informe en vivo se valida por esquema; si no está disponible o está mal formado, el estado vuelve al servicio local y a los diagnósticos de shim. `ocx doctor` utiliza la misma regla de live-first para su sección **Seguridad de reinicio Codex**, por lo que los dos comandos deben acordar la protección de reinicio. Si está diagnosticando una discrepancia, compare el veredicto de inicio en vivo reportado con los detalles del servicio local en lugar de tratar la sonda de shell como más autorizada.

La lectura en vivo permite que la sonda de servicio limitada termine: hasta 6,5 segundos en macOS / Linux y 16,5 segundos en Windows cuando la caché de diagnóstico está fría o caducada. Cached lee el regreso rápidamente. Cuando un diagnóstico termina sin un resultado nuevo o supera esa espera, las lecturas de los cinco minutos siguientes no vuelven a esperar: devuelven de inmediato el último resultado, marcado como obsoleto, mientras el diagnóstico sigue ejecutándose en segundo plano, por lo que un host con dependencia de enrutamiento local puede informar `at-risk` brevemente hasta que llegue un resultado nuevo. Un resultado nuevo restablece la espera; guardar la configuración no. Un tiempo de espera todavía vuelve a los diagnósticos locales; un `/healthz` saludable solo no establece protección de reinicio.

El diagnóstico `clients=pending-restart(...)` enumera Codex CLI clientes que son anteriores a la inyección de enrutamiento. En macOS, los renderizadores de electrones, la utilidad y los ayudantes de crashpad bajo el marco Codex.app están excluidos de esa lista de clientes, incluidos los ayudantes cuyas rutas ejecutables contienen espacios.

La salida humana también incluye un bloque **OAuth salud** después del resumen de inicios de sesión OAuth: `OAuth health:
ok` cuando cada cuenta conocida está sana, o `OAuth health: warning` con una línea redactada por cuenta no saludable (proveedor, ID de cuenta enmascarada, estado tal como reautenticación requerida, tasa o cuota limitada o conflicto de actualización) más una sugerencia opcional `Action:`. Los identificadores de la cuenta se redactan; los tokens y los correos electrónicos nunca se imprimen. El contrato `--json` no incluye actualmente este bloque de salud.

```bash
ocx status
ocx status --json
ocx status --runtime
ocx status --runtime --json
```

#### `ocx status --runtime [--json]`

`ocx status --runtime` y `ocx status --runtime --json` devuelven un resumen pasivo y de solo
lectura del entorno de ejecución (`schema: "ocx.system-runtime/1"`, `schemaVersion: 1`) sin
lanzar sondeos nuevos, compilar WASM ni escribir archivos. El resumen cubre la identidad del
motor activo (`engine`, `version`, `buildSha`, `startedAt`, `protocol`, `runtimeRole`), la
selección de motor y sus bloqueos, el estado de `homeLease`, los diagnósticos pasivos del
núcleo WASM y los metadatos de su manifiesto, los conteos de procesos hijos administrados y
Remote Link, las versiones de formato del manifiesto de almacenamiento y el estado de
actualización y reversión.

- **Lectura en vivo y respaldo sin conexión**: cuando `runtime-port.json` identifica un proxy
  en ejecución verificado, la CLI consulta `GET /api/system/runtime` mediante una capacidad de
  lectura local vinculada con atestación de respuesta (`source: "proxy"`). Si ningún proxy
  responde o el proxy en ejecución no tiene esta ruta, recurre a metadatos locales sin conexión
  (`source: "local"`, `startedAt: null` y contadores no observados como `null` o `"unknown"`).
  Los archivos `config.json` malformados o de un esquema más reciente se leen de forma pasiva
  con código de salida 0, `stderr` vacío y sin escribir copias de respaldo.
- **Privacidad y alcance remoto**: la salida omite rutas del sistema de archivos, correos de
  cuentas, tokens, claves API e identificadores de enlaces. Si el proxy responde con un resumen
  reducido de `scope: "remote"`, tanto `--json` como la salida legible muestran solo esos campos
  reducidos.

Forma de ejemplo abreviada:

```json
{
  "schemaVersion": 1,
  "proxy": {
    "running": false,
    "pid": null,
    "health": {
      "ok": false,
      "url": "http://127.0.0.1:10100/healthz",
      "message": "unreachable"
    }
  },
  "dashboard": {
    "url": "http://localhost:10100/"
  },
  "paths": {
    "config": "/Users/example/.opencodex/config.json",
    "pid": "/Users/example/.opencodex/ocx.pid",
    "runtime": "/path/to/bun"
  },
  "runtime": {
    "source": "bundled"
  },
  "codexHome": {
    "effectiveCodexHome": "C:\\Users\\[USER]\\.codex",
    "appCodexHome": "C:\\Users\\[USER]\\.codex",
    "mismatch": false,
    "warning": null,
    "action": null
  },
  "codexAutostart": true,
  "defaultProvider": "openai",
  "service": {
    "summary": "not installed (logs: /Users/example/.opencodex/service.log)"
  },
  "codexShim": {
    "summary": "Codex autostart shim: not installed"
  }
}
```

El objeto real también incluye `listen` (puerto, nombre de host, entorno de ejecución/fuente de configuración), carga de configuración diagnósticos y diagnósticos de complementos Codex incluidos. El esquema JSON es solo aditivo: versiones futuras puede agregar campos, pero los campos existentes deben permanecer estables. Excluye intencionadamente las claves API, OAuth tokens, encabezados de autorización, contenido de solicitud, correos electrónicos e identidades de cuenta.

### `ocx health [--json]`

Verifique la identidad del proxy en vivo. La salida humana informa del PID y el puerto; `--json` emite `{ok, pid, port}`. El comando sale con 0 solo cuando está sano y con 1 en caso contrario, lo que lo hace adecuado para sondas de servicio.

### `ocx system health [--json]`

```bash
ocx health --json
ocx system health --json
```

La salud de la raíz es la sonda de vitalidad. La salud del sistema es una observación de gestión separada: `{status:"ok",service:"opencodex",version,uptime,pid,spendLedger}`, con tiempo de actividad en segundos. `system status` sigue siendo su configuración / inicio / memoria agregada. Una observación válida de la salud del sistema sale con 0 incluso si el libro mayor de gastos está degradado. Lea la propiedad retenida o no retenida, inicializada, configurada, degradada, `persistFailures` y `corruptRecords`; un estado ok no certifica que todos los subsistemas estén sanos. Las lecturas fallidas o malformadas siguen devolviendo un código distinto de cero con un stderr seguro, no con datos inventados.

Para diagnósticos limitados, [solicitud/inyección seguir](/es/reference/cli/agents/#follow-request-windows-or-injection-sequences) se detiene en caso de error o cambio de objetivo detectado en lugar de volver a conectarse automáticamente. SIGINT sale con 130 y SIGTERM con 143. Los eventos de registro con versiones reconstruyen las ventanas observadas, no el tráfico perdido entre sondeos; la secuencia de inyección no puede excluir las brechas de reinicio / desalojo.

### `ocx ready [--json] [--wait [--timeout <seconds>]]`

Comprueba si el proxy está listo después de la sincronización mediante el endpoint no autenticado `GET /readyz`. Devuelve `200` cuando está listo, o `503` con `Retry-After: 1` para `pending` y el estado terminal `failed`. Su identidad HTTP depurada es `{service, version, uptime, pid, port, status}`, junto con los campos del protocolo del hub remoto `{protocol, minimumClientProtocol, managementUrl, features}`. `protocol` identifica el protocolo del hub y `minimumClientProtocol` el cliente más antiguo aceptado, para rechazar un emparejamiento incompatible antes de enviar otros datos. `managementUrl` indica el origen del plano de administración: `hub.managementPublicOrigin` cuando `runtimeRole` es `hub`; en los demás casos, el origen por el que llegó la solicitud. Se rechazan las solicitudes sin un origen HTTP(S) en lugar de adivinar uno.

`features` enumera las capacidades que ofrece esta compilación para que otro nodo pueda comprobarlas sin comparar versiones: `relay-auth/<n>` identifica la versión de autenticación del relé Remote Link; `link-management-relay`, su relé de administración de solo lectura; `link-peer-report/<n>`, el informe de versión y compatibilidad de cada Child que el Home muestra en `ocx link status`; `quota-pool/1`, la consulta de administración `GET /api/quota-pool`; y `served-by-header`, el encabezado de respuesta `x-opencodex-served-by`. Las capacidades no disponibles se omiten. La lista contiene únicamente nombres fijos, nunca datos de cuentas o configuración.

Los proxies antiguos sin `/readyz` se consideran `unreachable` y no se aceptan como listos; `/healthz` comprueba por separado si el proceso responde. El comando realiza una comprobación por defecto. `--wait` repite la consulta hasta que el proxy esté listo o se agote el plazo, pero termina inmediatamente al observar `failed`. El plazo predeterminado es de 45 segundos; `--timeout <seconds>` requiere `--wait` y acepta enteros de 1–300. La salida `--json` de la CLI contiene menos campos que la respuesta HTTP: `{ready, status, pid, port}`, donde `status` es `ready`, `pending`, `failed` o `unreachable`. Los códigos de salida son 0 si está listo; 1 si no está listo, sigue pendiente, falla, se agota el plazo o no es accesible; y 64 si los argumentos no son válidos.

En un Child de Remote Link, la disponibilidad también incluye el enlace. Si no puede transportar solicitudes, `/readyz` devuelve `503` con `status: "pending"` y `link: {state: "unavailable", reason}`; `ocx ready --wait` sigue esperando a que se recupere. Un enlace operativo añade `link: {state: "available"}` a la respuesta `200`. En un Child, `/healthz` sigue indicando únicamente que el proceso responde. Los motivos se enumeran en [Remote Link](/es/guides/remote-link/#link-status).

Si al iniciar el proxy aparece un mensaje que indica que falta el directorio de Codex, abre Codex una vez o configura `CODEX_HOME` para que apunte al directorio que Codex ya ha inicializado. Después ejecuta `ocx sync`. Si la sincronización se completa, se restablece el enrutamiento, pero `failed` sigue reflejando el fallo al iniciar el proceso actual. Reinicia el proxy y ejecuta `ocx ready` para comprobar el nuevo proceso.

Para un servicio instalado con la CLI, usa los valores registrados de `CODEX_HOME` y `OPENCODEX_HOME`. Si la definición antigua del servicio omite estas rutas, ejecuta `ocx service repair` una vez con esos valores. Inicializa el directorio de Codex si hace falta, ejecuta `ocx sync` y reinicia el servicio. Si la aplicación de escritorio gestiona el proxy, reinícialo desde la aplicación.

Para trasladar el servicio de la CLI a otro directorio de Codex existente, ejecuta `ocx service uninstall` con la configuración original. Si el servicio se elimina pero falla la restauración de Codex nativo, corrige el error indicado y ejecuta `ocx restore` con esa misma configuración.

Si en Windows la restauración falla y deja un registro de limpieza pendiente, ejecuta `ocx stop` desde la instalación responsable con los directorios originales antes de cambiarlos. Mientras exista ese registro, `ocx update` rechazará el reemplazo del paquete.

Una vez completadas la desinstalación y la restauración, conserva `OPENCODEX_HOME`, selecciona el nuevo `CODEX_HOME` y ejecuta `ocx service install` con el backend y las opciones originales. Con los nuevos valores, ejecuta `ocx sync` y comprueba el resultado con `ocx ready`. Si el inicio ha fallado, sigue los pasos de recuperación anteriores.

### `ocx resolve [--json]`

Resolver los hechos de entorno de ejecución que un shell necesita sin volver a implementarlos: la configuración de inicio, el puerto efectivo y el veredicto de vivacidad verificado de identidad. `--json` emite un documento versionado (`schema: "ocx-resolve/1"`) con `cliVersion`, `configHome`, `port` (`effective`, `configured` y `source`), y `liveness` (`status`, `pid`, `port`, `source`, más `version`, `role` y `hostname` cuando el proxy en vivo los informa). Cuando un proxy está activo, el documento también lleva `versionSkew` - la misma superficie de comparación `ocx status` y `ocx doctor` - con `cliVersion`, `proxyVersion`, `skewed`, `relation` de `match`, `cli-newer`, `proxy-newer`, `incomparable` o `unknown`, y el `warning` orientado al operador. Los shells leen `relation` en lugar de reformular la advertencia; el escritorio usa `proxy-newer` para evitar que una toma de control disminuya el oyente. Liveness tiene tres respuestas: `live`, `absent-proven` (cada punto final registrado y configurado rechazó o respondió definitivamente no opencodex), y desconocido: una sonda agotada o un oyente que no responde a `/healthz` sale con 1 en lugar de leerse como ausente, por lo que solo `absent-proven` puede autorizar el inicio de un nuevo entorno de ejecución. El puerto es el puerto del oyente en vivo cuando un proxy responde, de lo contrario, el puerto configurado (por defecto 10100). El código de salida 0 lleva un veredicto digno de confianza; el código de salida 1 significa que el CLI no se pudo resolver, incluido un `config.json` inválido, que nunca se repara aquí, y la persona que llama debe negarse a adivinar; cualquier argumento desconocido sale con 64. Discovery utiliza el mismo presupuesto de sondeo seguro para la propiedad que `ocx start`, porque una respuesta falsa de "no escuchar nada" es cómo suceden los proxies duplicados. El verbo es de solo lectura y omite la función de restauración automática previa. Un tiempo de espera sí se resuelve: cuando `hostname` es una de las direcciones no loopback de esta máquina (una IP de Tailscale o de la LAN) y la propia conexión agota el tiempo, como hace Windows con una dirección local sin listener, resolve intenta un bind exclusivo en esa dirección y puerto. Solo un bind que funciona cuenta como ausencia; un puerto ya en uso sigue siendo desconocido. Con `--json`, la salida 1 también imprime un documento, `{"schema":"ocx-resolve/1","ok":false,"reason":…,"error":…}`, donde `reason` es `config_unreadable`, `config_invalid`, `discovery_failed` o `liveness_unknown` y `error` repite el mensaje de stderr; no tiene campos de vivacidad ni de puerto.

### `ocx doctor`

El informe predeterminado incluye el estado del coordinador de escritura nativa y la ruta exacta utilizando la inspección de solo lectura inmutable SQLite. Los estados de cero bytes, vacío-sin versionar y sin filas se muestran por separado del estado del catálogo/servidor de aplicaciones, por lo que una actualización de catálogo exitosa no se confunde con una inyección de configuración Codex exitosa.

La comprobación de historial pendiente lee un WAL-mode `state_5.sqlite` con puntos de control incluso cuando Codex está cerrado y sus archivos `-wal` / `-shm` están ausentes. Los sidecares que faltan por sí solos no indican un fallo de integridad de la historia. Los manifiestos de copia de seguridad y los objetivos de restauración aún se someten a validación de integridad.

Después de detener el servicio/proxy OpenCodex, conserve y mueva explícitamente un coordinador no autorizado probado, luego vuelva a intentar la sincronización:

```bash
ocx doctor --recover-zero-byte-coordinator --yes
ocx sync
```

La recuperación solo acepta un remanente probado de cero bytes. Rechaza todas las bases de datos no vacías, válidas, desconocidas, cambiadas, inseguras u ocupadas y crea un archivo del mismo directorio `.zero-byte-backup-*` en lugar de eliminar nada.

Ejecuta diagnósticos de solo lectura sobre rutas de estado, sistema de archivos, instalaciones WSL duplicadas, configuración y entorno de proxy, conectividad con ChatGPT, avisos de plugins y configuración de proyectos Codex, y migración pendiente del historial. La sección **Native main refresh** consulta el endpoint autenticado de solo lectura de admisión de la cuenta principal del proxy activo. Así, un `ocx doctor` iniciado por separado informa `foreign-ownership` u otro motivo de bloqueo del servicio; si no puede consultar el proxy, indica que la admisión no está disponible. El diagnóstico del directorio de Codex App también detecta el caso limitado de desajuste de directorio de ejecución de Orca en Windows y explica la migración del servicio cuando corresponde. Las rutas ocultan el nombre de usuario del sistema operativo. Doctor propone reparaciones, pero no las aplica, con una excepción en Windows: la sección **Private files** restablece los permisos de un archivo escrito por OpenCodex cuando Windows no deja abrirlo. Nunca cambia el contenido y, para cada archivo que no puede reparar, muestra el motivo y el siguiente paso. Consulta [Permisos de archivos en Windows](/es/troubleshooting/windows-acl-timeouts/#un-archivo-privado-no-se-puede-abrir).

Los diagnósticos de Project-config ignoran los ejemplos de proveedores dentro de cadenas multilínea TOML, incluyendo `developer_instructions`. La configuración real del proveedor y del perfil después del delimitador de cierre sigue estando marcada, incluso cuando una cita escapada precede inmediatamente a ese delimitador.

La sección **OAuth fiabilidad** informa si el almacenamiento de credenciales es escribible, si se pueden crear archivos de actualización de un solo vuelo/bloqueo bajo `OPENCODEX_HOME`, OAuth o Codex cuentas de grupo no saludables (ids redactados) con una recuperación `Action:`, y un OK estático de que la ruta de reenvío Codex no fabrica metadatos de cliente oficial. Doctor nunca cambia el contenido de las credenciales. Aparte de los permisos de archivos en Windows descritos arriba, no aplica reparaciones.

<a id="catalog-sync"></a>

## Sincronización de catálogo

<a id="read-saved-state-separately-from-synchronization"></a>

### Leer el estado guardado por separado de la sincronización

El modelo, el proveedor, la configuración y los recibos v2 tienen contratos de finalización distintos. Los cambios locales de modelos personalizados se sincronizan de forma oportunista: si no hay proxy, el guardado se considera exitoso, con `needsSync:true`, `sync.status:"not-attempted"` y código de salida 0. En cambio, un `--sync` explícito de un proveedor local sin proxy devuelve un valor distinto de cero después de guardar.

Las escrituras de configuración usan `catalogRefreshPending`, mientras que las escrituras en vivo de v2/catálogo usan un resultado completo de `catalogRefresh`. El modo local de v2/keep-native y un on/off modificado siguen intentando su sincronización habitual incluso cuando no se descubrió ningún puerto. JSON informa del estado realmente modificado y de la evidencia de sincronización; una sincronización sin verificar o fallida devuelve un código distinto de cero. Los hilos, las sugerencias y un on/off sin cambios no introducen un nuevo intento de sincronización.

Inspeccione el mismo objetivo con `ocx v2 status --json` o `ocx v2 status --live --json` y utilice `ocx system settings --json` para la lectura de la configuración. Un resultado guardado pero pendiente o desconocido no demuestra una reversión y no autoriza a repetir una escritura. Consulte los [resultados de v2](/es/reference/cli/agents/#explicit-v2-target-and-outcome) y la [política de cuentas](/es/reference/cli/providers-accounts/#pool-policy-account-thresholds-and-paid-credit-intent) para conocer los límites de destino, alcance y gasto. Una lectura de estado de una concesión de reinicio puede contactar con el estado ascendente, pero nunca consume ni reanuda una concesión.

### `ocx sync [--expect-link <linkId> | --expect-hub-key <apiKeyId>] [--local-only] [--json] [--restart-codex] [--restart-app-server-only] [--child <linkId>]... [--restart-children[=app-server] | --restart-children=codex --yes]` <span id="ocx-sync---restart-codex---restart-app-server-only"></span>

En Home, un catálogo confirmado se distribuye a Children aptos salvo `--local-only`. `--json` devuelve `ocx.sync.fanout/1` con Home y cada Child, incluidos motivo e `hint` de omisiones. Actualiza un Child antiguo a 2.93.0 o posterior mediante el instalador que administra el `ocx` seleccionado; para Desktop Windows sin sesión gráfica, usa el actualizador de la bandeja con sesión iniciada. Un vínculo cambiado puede requerir volver a enlazar; si el Child se está actualizando, vuelve a intentarlo después de la actualización. Se conserva el código de salida distinto de cero de Home; si Home termina con 0, un Child conectado omitido, fallido, con timeout, reinicio incierto o almacén ilegible produce 6. Omisiones intencionales por enlace iniciado en Child, selección `not-selected`, `--local-only` o `child-busy` mantienen su comportamiento. El error de almacén no expone rutas; 7 se reserva a una actualización activa. Si Home lanza error en JSON, stdout conserva un único resultado y stderr un mensaje saneado.

El fan-out no reinicia Codex salvo `--restart-children`, para app-servers, o `--restart-children=codex --yes`, para Desktop con sesión gráfica. Sync se realiza primero, luego se comprueba actividad otra vez y se envía otro sync fijado con reinicio. Se omite solo el reinicio ante `restart-skipped:link-active`, `restart-skipped:activity-unknown`, `restart-skipped:windows` o `restart-unsupported:ocx-child`, terminando con 6. Un tipo de Child desconocido recibe la opción para identificarlo; el ligero la ignora. Envío no realizado o resultado incierto indica `restart-not-run` o `restart-result-unknown`, también 6. Es protección de mejor esfuerzo: una petición nueva aún puede interrumpirse. `--child <linkId>` selecciona enlaces; el resto es `not-selected`, y una operación ocupada, `child-busy`. El sync puede reiniciar el runtime OpenCodex del Child tras cambiar ajustes. Un timeout del SSH local no garantiza que el sync remoto se detuviera.

Un Child cuyo catálogo y ajustes de Codex se sincronizaron sigue terminando con 0 cuando la intención de ruta dejó un cliente opcional (cualquiera salvo Codex, como Aside o Claude Desktop) fallido o en conflicto. Muestra cada uno como advertencia y su sync fijado lo comunica al Home, que informa el Child como `synced` con motivo `optional-client-warnings` y termina con 6. Un fallo de ruta de Codex sigue haciendo fallar el sync del Child. Un Home anterior a este cambio lo informa como sincronizado sin más; `ocx route to status` muestra los resultados por cliente en ambos casos.

Si hay una actualización activa o no se puede determinar el estado del mutex compartido entre actualización y sincronización, sync no cambia nada, informa `update-in-flight` y termina con código de salida 7. Cuando el rechazo se debe a un marcador dejado por una actualización interrumpida en OpenCodex 2.100.x o anterior, stderr también identifica el marcador y su recuperación; consulta [Actualización fallida](/es/troubleshooting/update-failed/#if-every-update-and-sync-says-update-in-flight). Si otra sincronización posee el mutex, informa `sync-in-progress` y termina con 1; el Home cuenta ese Child como fallido y devuelve 6 si su propia sincronización tuvo éxito. Con `--json`, ambos rechazos imprimen un único resultado con el Home omitido y el motivo en `fanout.reason`.

Un reinicio solicitado explícitamente también se ejecuta después de un cambio realizado con éxito de `config.toml`, incluso si los bytes de catálogo y caché no cambian. Una escritura de solo configuración sin opción, de rechazo, previa o de retroceso no la activa. Sin un indicador de reinicio, la sincronización nunca se reinicia automáticamente Codex.

En un Remote Link Child, `ocx sync` también aplica la configuración de Codex del Home y reinicia el entorno cliente si este arrancó antes de esa aplicación; consulta [Paridad de aplicación de Remote Link](#remote-link-apply-parity).

Obtenga la lista de modelos en vivo de cada proveedor configurado y vuelva a inyectar el catálogo combinado en Codex. Ejecutarlo después de agregar un proveedor o para actualizar los modelos disponibles.

Antes de la detección de proveedores o el reemplazo de catálogo/caché, `ocx sync` valida que se puede inyectar la configuración administrada Codex. Si esa validación rechaza la configuración, el comando sale con un código distinto de cero, imprime la razón concreta en stderr y deja el catálogo y la caché existentes sin cambios. `ocx restore back` usa el mismo prevuelo sin escritura antes de volver a habilitar el enrutamiento.

Si los procesos de larga vida Codex `app-server` todavía se están ejecutando, `ocx sync` advierte que pueden seguir sirviendo la lista de modelos en memoria anterior a pesar de que `opencodex-catalog.json` / `models_cache.json` se actualizaron. Pase `--restart-codex` para reiniciar los procesos `codex … app-server` y `codex-code-mode-host` que coinciden con **y** y reinicie completamente la aplicación de escritorio Codex, en macOS, Linux y Windows, por lo que el selector de modelos vuelve a leer el catálogo. Las conversaciones en vivo terminan. La coincidencia amplia `pkill -f codex` se evita intencionadamente.

`--restart-desktop-app` es un alias obsoleto de `--restart-codex`. Todavía funciona, imprime un aviso de obsolescencia y no está limitado a Windows.

`--restart-app-server-only` restaura el comportamiento más antiguo y más estrecho: `SIGTERM` solo a los procesos de host de modo de código y de servidor de aplicaciones correspondientes propiedad del usuario actual, con la aplicación de escritorio en ejecución. Los giros activos aún pueden interrumpirse. Si se combina con `--restart-codex` o `--restart-desktop-app`, el alcance estrecho gana, porque perder conversaciones en vivo es irrecuperable y un selector obsoleto no lo es.

Cuando el comando se ejecuta desde dentro de la aplicación Codex, el reinicio se transfiere a un ayudante separado y esta sesión finaliza con la aplicación.

<a id="sync-only-from-the-expected-home-expect-link-and-expect-hub-key"></a>

#### Sincronizar solo desde el Home esperado: `--expect-link` y `--expect-hub-key`

```bash
ocx sync --expect-link <linkId> [--restart-codex]
ocx sync --expect-hub-key <apiKeyId> [--restart-codex]
```

Un script que lee `ocx connect status --json` y luego ejecuta `ocx sync` no puede saber si, entre
ambos comandos, el equipo se desconectó o se vinculó a otro Home. Un `ocx sync` sin más opciones
sincronizaría entonces los proveedores locales o el catálogo del otro Home. Pasar la identidad leída
evita esa situación. `--expect-link` recibe el `link.linkId` de un Remote Link Child, y
`--expect-hub-key` recibe el `apiKeyId` de un cliente de Hub. La comprobación se ejecuta bajo el mismo
bloqueo que elige la ruta de sincronización, y todas las escrituras posteriores quedan vinculadas
a la conexión que la superó.

Si la identidad coincide, el comando realiza exactamente la sincronización conectada descrita arriba.
En otro caso no cambia nada —ni siquiera la reparación automática de la shim de Codex que otros
comandos ejecutan primero—, nunca sincroniza los proveedores locales, termina con código **5** y
escribe en stderr una línea legible seguida de una línea JSON, que es la última:

```json
{"phase":"child_link_mismatch","reason":"other_link"}
```

`phase` es `child_link_mismatch` para `--expect-link` y `hub_client_mismatch` para `--expect-hub-key`.

| `reason` | Estado del equipo |
| --- | --- |
| `disconnected` | No está conectado a ningún Home ni Hub |
| `invalid_state` | No se puede leer la configuración del cliente o un marcador de conexión |
| `disconnect_pending` | Se inició una desconexión que aún no termina |
| `pending_operation` | Hay una rotación de clave, conexión u otra sincronización en curso, incluida una operación que mantiene los bloqueos que esta comprobación necesita |
| `hub_client` | Se usó `--expect-link` en un cliente de Hub |
| `link_client` | Se usó `--expect-hub-key` en un Remote Link Child |
| `other_link` / `other_key` | Está conectado, pero mediante otro enlace o con otra clave |

Un valor ausente o mal formado, una opción repetida o las dos opciones juntas terminan con código 2
antes de leer ningún estado. Si la conexión cambia después de la comprobación, mientras se obtiene
el catálogo, la operación falla como una sincronización conectada normal: código 1 y ninguna escritura.
Las versiones que no admiten estas opciones las ignoran; comprueba antes `ocx --version`.

### `ocx sync-cache [--restart-codex] [--restart-app-server-only]`

Invalide la caché local del selector de modelos de Codex para que se reconstruya a partir del catálogo activo de opencodex. Se aplican las mismas advertencias obsoletas `app-server` y los indicadores de reinicio opcionales que `ocx sync`.

Si la caché derivada ya tiene bytes idénticos, el comando se ejecuta correctamente sin reescribirlo ni reiniciar Codex. Con `--json`, esto se informa como `ok: true`, `wrote: false`, `skipped: true` y `skippedReason: "unchanged"`; un catálogo no válido o una escritura en caché fallida sigue saliendo con un código distinto de cero.

<a id="catalog-write-diagnostics"></a>

### Diagnósticos de escritura de catálogo

Catalog write auditing records diagnostics en `opencodex-catalog-audit.jsonl` bajo `CODEX_HOME`. Un catálogo o caché sin cambios no produce ningún evento; un error de auditoría no falla la publicación del catálogo.

En Windows, **como máximo se registra el evento de creación de nuevo archivo exitoso**. El archivo se crea vacío y endurecido antes de que se escriban los datos de diagnóstico. Todos los eventos posteriores omiten el archivo existente, tanto en el mismo proceso como después de reiniciar. Un fallo de endurecimiento puede dejar un archivo vacío, que eventos posteriores también omiten. Los archivos existentes y sus ACL no se cambian para la auditoría, incluso cuando otra casa OpenCodex posee el catálogo. Este es un retroceso de la privacidad, no un flujo de auditoría Windows completo; el comportamiento NTFS nativo para esta ruta de auditoría aún no se ha validado.

La auditoría POSIX continúa agregando y conservando registros limitados. La limitación Windows no deshabilita la protección del catálogo o la curación del propietario. Los archivos de auditoría en un `CODEX_HOME` separado permanecen como residuos de limpieza porque el manifiesto de desinstalación de configuración no puede reclamar rutas fuera de su propia raíz.

### `ocx catalog pull <https-url> [--auth-env <NAME>] [--json] [--restart-codex] [--restart-app-server-only]`

Instale un catálogo completo servido por el punto final `/v1/catalog` de otra instancia OpenCodex y, a continuación, sincronice `models_cache.json`. A diferencia de `ocx sync`, este comando no descubre proveedores configurados ni inyecta la configuración Codex. A diferencia de `ocx sync-cache`, reemplaza el catálogo activo antes de reconstruir la caché. Funciona incluso cuando el estado deseado de la integración local Codex está desactivado.

La URL debe ser HTTPS; se acepta loopback HTTP para pruebas locales. Las credenciales de URL incrustadas, consultas, fragmentos, redirecciones, respuestas de gran tamaño, JSON malformadas, identificadores duplicadas o inseguras y desconocidas `input_modalities` se rechazan antes de cualquier escritura local.

Las solicitudes de Loopback HTTP son rechazadas antes de que se adjunten las cabeceras de autenticación o se envíe cualquier solicitud cuando se aplica `HTTP_PROXY` o `http_proxy` sin una derivación `NO_PROXY` o `no_proxy` coincidente. `ALL_PROXY` / `all_proxy` y la configuración limitada a `HTTPS_PROXY` / `https_proxy` no activan esta restricción HTTP; La adquisición del catálogo HTTPS permanece permitida. El mensaje de denegación no incluye ni la dirección proxy ni el testigo de autenticación. `http_proxy` y `no_proxy` tienen prioridad sobre `HTTP_PROXY` y `NO_PROXY`, respectivamente. Para reglas de omisión compatibles con Bun, use nombres de host, entradas coincidentes `host:port`, direcciones IPv6 entre corchetes como `[::1]` o `*`; no use URL, rutas o prefijos `*.`.

La autenticación es opcional y solo se lee mediante referencia de entorno variable:

```bash
export OPENCODEX_CATALOG_AUTH_TOKEN='...'
ocx catalog pull https://proxy.example.com/v1/catalog \
  --auth-env OPENCODEX_CATALOG_AUTH_TOKEN
```

El valor se envía como token Bearer, pero no se acepta como argumento en argv. El comando
rechaza las redirecciones para que la autorización no se envíe a otro origen. Las escrituras
del catálogo y de la caché usan el bloqueo compartido del catálogo de Codex y el mecanismo
de escritura atómica. Si falla la descarga, la validación, la adquisición del bloqueo o la
escritura del catálogo o de la caché, se conservan los últimos archivos válidos.
`--restart-codex`, `--restart-app-server-only` y el alias en desuso `--restart-desktop-app`
seleccionan los mismos procesos que en `ocx sync` y `ocx sync-cache`. Al usar `ocx catalog pull`,
solo se aplican si se escribe el catálogo.

La URL debe nombrar `/v1/catalog` en la raíz del host. Este comando no admite un proxy inverso que sirva el punto final bajo un prefijo de ruta.

El comando descarga el catálogo completo y compara sus bytes localmente en vez de enviar una
solicitud condicional con `ETag` / `If-None-Match`. Si los bytes del catálogo coinciden, el
archivo se conserva sin cambios. El comando sí repara `models_cache.json` si falta o está
desactualizado. En ese caso, el resultado puede indicar `status: "unchanged"` junto con
`cacheSynced: true`. Si ambos archivos ya coinciden, mantienen sus fechas de modificación.

`--json` emite un sobre estable en stdout. `schemaVersion`, `ok`, `status`, `catalogWritten`, `cacheSynced` y `codexRestarted` están siempre presentes. `codexRestarted` todavía significa solo servidores de aplicaciones. `desktopAppRestarted` está presente solo cuando se solicitó un reinicio del escritorio, y es `true` solo cuando se inició el relanzamiento; un traspaso no es un éxito. `status` es `updated`, `unchanged`, o `failed`. Un tirón exitoso agrega `modelCount`; un fallo agrega `code`, que es el campo en el que se ramifica un script:

| `code` | Descripción | Salir |
| --- | --- | --- |
| `usage` | Los argumentos no eran una invocación `catalog pull` válida. | 2 |
| `auth_env_missing` | `--auth-env` nombró una variable que no está establecida | 1 |
| `url_invalid`, `insecure_http_refused` | La URL fue rechazada antes de cualquier solicitud | 1 |
| `request_failed`, `redirect_refused`, `http_error` | La solicitud no produjo una respuesta utilizable | 1 |
| `body_too_large`, `body_invalid`, `catalog_invalid` | La respuesta fue rechazada antes de cualquier escritura local. | 1 |
| `write_failed`, `lock_database`, `unsafe_path` | La escritura coordinada no se completó; los archivos no han cambiado | 1 |
| `lock_busy` | Otro escritor tiene el bloqueo de catálogo Codex | 3 |
| `restart_incomplete` | El catálogo y la caché aterrizaron, pero un Codex app-server sobrevivió `--restart-codex` o `--restart-app-server-only` | 1 |

`restart_incomplete` es el único fallo que reporta escrituras reales: `catalogWritten` y `cacheSynced` permanecen verdaderas y `ok` es falsa, porque un servidor de aplicaciones sobreviviente todavía sirve el catálogo anterior de memoria.

<a id="background-service"></a>

## Servicio en segundo plano

Un servicio administrado puede iniciar una instalación más nueva que anteriormente servía a la misma casa OpenCodex, incluso cuando su definición de servicio aún apunta a una instalación más antigua. Si ese hijo más nuevo sale antes de vincularse, con cualquier código de salida, el servicio original se inicia en su lugar y aplica sus propias comprobaciones antes de servir. Los inicios de primer plano y los proxies lanzados por el cliente mantienen su ejecutable seleccionado. En Windows, esto se aplica al Programador de tareas y a los servicios nativos WinSW recién instalados o reparados. Una definición nativa de WinSW creada antes de este comportamiento necesita `ocx service repair` para actualizar su XML antes de que pueda pasar a una instalación más reciente.

### `ocx service [install|repair|restart|start|stop|status|uninstall|remove]`

En Windows Task Scheduler, el envoltorio de servicio reinicia el proxy después de cinco segundos, incluso cuando una herramienta externa lo termina con el código de salida 0. Si otro proxy opencodex ya posee el puerto, el contenedor sale deliberadamente. Utilice `ocx stop` o `ocx service stop` para detener el servicio y su bucle de reinicio. Después de actualizar una instalación existente, ejecute `ocx service repair` para actualizar el envoltorio generado.

Ejecute opencodex como un servicio en segundo plano gestionado por el inicio de sesión (macOS **launchd**, Linux **unidad de usuario de systemd**, Windows **Programador de tareas**) que se inicia solo al iniciar sesión y se reinicia solo tras un fallo. El servicio establece `OCX_SERVICE=1` para que un reinicio no altere la configuración de Codex.

Windows Las instalaciones del Programador de tareas usan la prioridad de proceso normal (`Priority=4`). La prioridad de fondo más antigua (`7`, también el planificador predeterminado cuando se omite) puede retrasar las respuestas de estado del proxy en la contención de la CPU, haciendo que la bandeja informe Desconectado incluso mientras el proceso está activo. Después de actualizar, ejecute `ocx service repair` para migrar esa prioridad registrada y reinicie el servicio. Esta migración puede solicitar la aprobación de UAC; una prioridad ya establecida a normal o alta no desencadena la sustitución.

En un host Windows en el que nadie inicia sesión, la tarea predeterminada `InteractiveToken` del Programador de tareas nunca se inicia (el Programador de tareas informa `0x41303`). Instale el servicio nativo con `ocx service install --native`, o registre la tarea del Programador de tareas para que inicie la sesión de su cuenta con `S4U` ("Ejecutar tanto si el usuario inició sesión como si no", sin contraseña almacenada) y arranque con el sistema (`AtStartup`, opcionalmente con retraso). OpenCodex reconoce una tarea `opencodex-proxy` sin interfaz de este tipo cuando sigue ejecutando el lanzador generado (`wscript.exe` con `opencodex-service-launcher.vbs`, o `opencodex-service-launcher.js` en hosts sin VBScript) como la cuenta actual con `LeastPrivilege`. `ocx service status`, `restart`, `repair` y un `install` del Programador de tareas la mantienen sin interfaz en lugar de sustituirla por la tarea interactiva; `install --native` cambia de backend y la elimina. Volver a registrar la tarea sin interfaz requiere derechos de administrador: `ocx service install` la rechaza de antemano desde un terminal sin elevar, mientras que una migración de reparación (prioridad o SID de la cuenta) puede solicitar la aprobación de UAC. Una tarea sin interfaz que se ejecuta elevada (`HighestAvailable`), como otra cuenta, con otro programa o que rechaza los inicios a petición se conserva para revisión manual. Un `install` del Programador de tareas también se rechaza, sin detener nada, cuando la definición de la tarea registrada no se puede leer desde el terminal actual (ejecútelo desde un terminal elevado). Ni `install` ni `repair` vuelven a registrar una tarea sin interfaz que tenga desencadenadores de inicio además del de arranque, porque la reescritura los eliminaría. Si una reinstalación falla después de detener una tarea sin interfaz, OpenCodex restaura los archivos anteriores del lanzador y reinicia esa tarea, pero solo mientras su registro siga siendo el que leyó antes de la detención.

El envoltorio Windows admite fechas de configuración regional que contienen paréntesis, incluidos los formatos de fecha coreano y japonés. Después de actualizar, ejecute `ocx service repair` para reemplazar un envoltorio generado más antiguo que sale antes de lanzar Bun en esas configuraciones regionales.

El envoltorio Windows verifica su entorno de ejecución Bun horneado y su entrada CLI antes de cada intento de inicio. Si una actualización de paquete interrumpida elimina cualquiera de los archivos, registra un mensaje `installation is incomplete` y se detiene en lugar de volver a intentar el mismo ejecutable que falta cada cinco segundos. Vuelva a instalar opencodex y, a continuación, ejecute `ocx service repair` para actualizar la tarea con las rutas de paquetes restauradas.

Las definiciones de servicio omiten los directorios multishell version-manager locales de sus `PATH` guardados. Esto incluye el servicio nativo Windows instalado con `ocx service install --native`; ejecute `ocx service repair` para regenerar una definición de WinSW anterior con un `PATH` duradero.

En Linux, la unidad systemd invoca el primer ejecutable normal `ocx` archivo encontrado en `PATH` en tiempo de instalación en lugar de las rutas Bun y CLI dentro del árbol de paquetes instalado. Administradores de versiones como el **mise** y **asdf** instalar en un directorio versionado y eliminar el antiguo en la actualización; su shim estable mantiene la unidad resolviendo. Fuente checkouts sin un `ocx` lanzador mantener el forma directa Bun + CLI. Un confiable `OPENCODEX_BUN_PATH` seleccionado antes de Bun se inicia se conserva a través de la shim; las rutas de paquetes locales Bun se redescubren después de las actualizaciones.

En macOS, launchd en su lugar utiliza el paquete local Bun y CLI rutas seleccionadas durante la instalación o reparación. Esto evita que una shim PATH mutable reciba el token de servicio API y el entorno proxy configurado en un reinicio posterior. Después de actualizar una instalación del administrador de versiones, ejecute `ocx service repair` para actualizar esas rutas antes de reiniciar el servicio. Lanzado reinicia el proxy después de un fallo o un traspaso de reinicio fallido, pero lo deja detenido cuando el servicio sale deliberadamente de forma limpia porque la aplicación de escritorio es propietaria del entorno de ejecución. Ejecute `ocx service repair` una vez para aplicar este comportamiento a un servicio instalado por una versión anterior.

Las definiciones anteriores no fijan los valores resueltos de `CODEX_HOME` y `OPENCODEX_HOME` para los reinicios del servicio. Después de actualizar, ejecuta `ocx service repair` una vez para que el shell generado restablezca ambos directorios después de inicializar el perfil de inicio, y el Programador de tareas conserve rutas absolutas en vez de expandir variables del perfil de ejecución. La reparación también actualiza rutas antiguas versionadas; si ya se eliminó el ejecutable antiguo, reinstala opencodex antes de reparar. En Linux, el servicio sigue el lanzador; en macOS, la reparación escribe las nuevas rutas del paquete y los directorios en la definición de launchd. En macOS, instalar o reparar rechaza valores de directorio o entorno proxy con caracteres de control que un plist XML no puede contener, como U+0001, e identifica la variable que debes corregir. Una actualización externa no sustituye un proxy activo: si la CLI instalada es más reciente, ejecuta `ocx service restart` para servir la nueva versión. En macOS no basta con `repair` si la definición no cambia, porque una reparación sin cambios no recarga nada. Si el proxy es más reciente que la CLI, comprueba la instalación y `PATH` como explica [`ocx status`](#ocx-status---json).

**Actualización de servicios.** macOS usa la política launchd `Interactive` para evitar limitación de CPU/E/S de daemon; `ocx service repair` la aplica. Si la definición cambia y launchd rechaza, la reparación falla e intenta restaurar la anterior cuando su estado puede comprobarse. Sin comprobación inicial no escribe plist ni respaldo. Si la comprobación inmediatamente posterior a bootstrap no puede determinar el estado, conserva la nueva definición y cualquier respaldo existente sin otra expulsión ni restauración: un bootstrap rechazado hace fallar la reparación; uno aceptado informa de una recarga no verificada con una advertencia. Para una definición sin cambios, un kickstart de recuperación correcto seguido de una comprobación incierta todavía puede provocar otra expulsión. Inspecciona `launchctl print gui/$(id -u)/com.opencodex.proxy` antes de reintentar; puede requerir sesión gráfica.

Un estado pendiente no se confirma solo por bytes o comando iguales. Conserva cualquier respaldo original creado correctamente hasta que bootstrap sea aceptado y la comprobación confirme el proceso esperado. La creación del respaldo es de mejor esfuerzo; una instalación nueva no tiene una definición anterior. Quitar `.prev` después de una reparación verificada que haya guardado el estado de instalación también es de mejor esfuerzo y su fallo no anula el éxito. La limpieza de archivos de recuperación en una instalación nueva, la eliminación del marcador pendiente y la limpieza de desinstalación ignoran solo los archivos ya ausentes; cualquier otro error en estos pasos se notifica sin borrar el estado instalado.

| Subcomando | Medidas adoptadas |
| --- | --- |
| Ninguno | Instale e inicie cuando esté ausente; de lo contrario, `repair` el servicio existente. Se reutiliza una definición saludable del planificador Windows; una definición obsoleta puede volver a registrarse y requerir elevación. |
| `install` | Crea e inicia el servicio. El Programador de tareas de Windows intenta registrar la tarea nueva con los permisos actuales. |
| `repair` | Actualizar un servicio instalado en su lugar. En macOS, el administrador se recarga solo cuando algo cambia, por lo que un trabajo saludable y sin cambios sigue funcionando y la reparación no es una interrupción. En Linux y Windows, el servicio se reinicia; se reutiliza una definición de planificador de Windows saludable, mientras que una definición obsoleta puede volver a registrarse y requerir elevación. |
| `restart` | La misma actualización y un reinicio garantizado en todas las plataformas. En el macOS se inicia un trabajo sin cambios y ya cargado. No es un alias de `repair`. |
| `start` | Iniciar un servicio instalado. |
| `stop` | Detener el servicio y restaurar nativo Codex. |
| `status` | Informar los diagnósticos del servicio y del proxy, y las rutas de registros. `--json` muestra el documento pasivo descrito a continuación. |
| `uninstall` | Retire el servicio y restaurar nativo Codex. |
| `remove` | Alias de `uninstall`. |

En `ocx service`, un Windows ejecuta la ruta de instalación solo después de que se demuestre que está ausente el Programador de tareas y WinSW. Si cualquiera de las consultas de estado no es concluyente, se niega a registrar nada y le pide que ejecute `ocx service status`; use `ocx service install` explícito solo después de confirmar la ausencia.

`ocx service status --json` muestra un documento pasivo para scripts y otros clientes, como el inventario de dispositivos de GOAT. Realiza las mismas lecturas que el informe de texto y nunca instala, inicia, detiene ni repara nada; cualquier otro verbo `service` rechaza `--json`. Campos: `schemaVersion` (1), `platform`, `supported`, `backend` (`launchd`, `systemd`, `schtasks`, `winsw` o `none` si no hay ningún registro), `label` (nombre del trabajo, unidad, tarea o servicio WinSW), `installed`, `enabled`, `running` (veredicto del administrador de servicios), `viable`, `stale`, `conflict`, `serving` (`probed`, `ok`, `port`; solo se sondea cuando hay un registro), `summary`, `logPath`, `ownershipLease` y `desktopLogin`. Una plataforma no admitida o un contenedor Docker también recibe el documento, con `supported: false`.

<a id="runtime-ownership"></a>

### Propiedad en entorno de ejecución

La aplicación de escritorio OpenCodex puede tomar el proxy de fondo de una instalación CLI. Cuando lo hace, registra el traspaso en el estado de instalación del servicio compartido, y ese registro es lo que hace que la adquisición sobreviva a un reinicio. Su registro de servicio es **mantenido, nunca eliminado** - el registro lo reemplaza en lugar de reemplazarlo.

Un archivo de estado sin registro de propiedad significa que la instalación CLI es propietaria del entorno de ejecución, que es en lo que se realiza cada instalación antes de que se encuentre esta función. Nada cambia para ti hasta que una aplicación se hace cargo.

Los hijos de servicio supervisados también verifican al propietario registrado antes del inicio y una vez más mientras mantienen el contrato de arrendamiento de propiedad de inicio, antes de elegir un puerto o publicar un PID. Si la aplicación de escritorio reclama el entorno de ejecución durante el inicio, el hijo de servicio se desactiva incluso si el proxy de escritorio aún no ha comenzado a escuchar. Un registro de propiedad ilegible tiene el mismo comportamiento de stand-down.

Home rutas dentro de un registro de estado se comparan con la casa actual por el directorio físico que resuelven, no solo su ortografía. Un cruce o enlace simbólico registrado bajo una instalación anterior todavía nombra la misma casa y sigue funcionando después de la mudanza; un alias que ya no se resuelve solo se trata como una casa diferente cuando su ortografía registrada también difiere de la actual, por lo que un montaje obsoleto aún produce la negativa del propietario extranjero en lugar de reclamar silenciosamente el entorno de ejecución.

Mientras que algo más que este CLI posee el entorno de ejecución, los subcomandos que **activar** su registro se niegan en su lugar:

| Subcomando | Comportamiento bajo un propietario extranjero |
| --- | --- |
| `repair`, `restart` | Se rechazan antes de cambiar nada. El registro no se vuelve a habilitar, reescribir ni reiniciar. |
| `start` | Se niega por la misma razón, por lo que un inicio automático de bandeja no puede poner un segundo proxy al lado de la aplicación. |
| `stop`, `uninstall` | Sin cambios. Se desactivan, por lo que nunca están cerradas. |
| `install` | Devuelve el tiempo de ejecución. Limpia el registro de propiedad después de que el registro tenga éxito, e informa de quién fue. |

`ocx update` se comporta de la misma manera: ni detiene el proxy en ejecución ni actualiza el servicio mientras la aplicación posee el entorno de ejecución, porque el servidor en ejecución es el propio binario incluido de la aplicación y la actualización volvería a habilitar el lanzador que reemplazó la adquisición. La aplicación actualiza su propio entorno de ejecución.

La denegación nombra la instalación propietaria y la generación de consentimiento, por ejemplo:

```text
Background service repair stopped: the desktop app owns the runtime (install <id>, consent generation 2).
The service registration was left exactly as it is — not re-enabled, not rewritten and not restarted.
Quit the desktop app and run 'ocx service install' to hand the runtime back to this CLI.
```

Un registro que no se puede leer o no analiza produce el mismo rechazo con una primera línea diferente, porque una reclamación ilegible no es lo mismo que ninguna reclamación - tratándolo como "nadie es dueño de esto" es como un error de permisos reactivaría silenciosamente su servicio.

**La recuperación en todos los casos es `ocx service install`.** Es deliberadamente el único verbo que nunca está cerrado, por lo que eliminar la aplicación sin devolver el entorno de ejecución, o un archivo de estado dañado, aún le deja una forma de recuperar el servicio:

```bash
ocx service install
```

```bash
ocx service
ocx service install
ocx service repair
ocx service restart
ocx service status
ocx service uninstall
```

`install`, `start` y `repair` confirman que un proxy realmente responde en el puerto instalado antes de informar el éxito en las tres plataformas. Esperan hasta 20 segundos y luego imprimen el puerto de servicio:

```
✅ opencodex service installed and serving on port 10100.
```

Si nada responde, advierten y **salen con un código distinto de cero**:

```
⚠️  Service installed, but no proxy answered on port 10100 within 20s.
   The manager registered the job; that is not the same as serving.
   Log:       ~/.opencodex/service.log
   Meanwhile: ocx start   (serves in the foreground)
```

Una salida distinta de cero significa aquí *Registrados pero sin servicio*, no *no instalado*. El gerente de servicio aceptó el trabajo; el proxy detrás de él nunca conectó el puerto. Lea el registro nombrado en el mensaje y use `ocx start` para servir en primer plano.

`ocx service status` informa los mismos tres estados en lugar de la salida del administrador en bruto:

```
✅ installed and loaded (launchd; logs: …)
   Serving on port 10100.
```

```
⚠️  installed and loaded (launchd; logs: …)
   Registered, but no proxy is answering on port 10100.
   launchd is running an OLDER plist than the one on disk.
   Fix:    launchctl bootout gui/$(id -u)/com.opencodex.proxy && ocx service repair
   Log:    ~/.opencodex/service.log
   Repair: ocx service repair
   Meanwhile: ocx start           (serves in the foreground)
```

Ya no imprime la línea sin procesar `launchctl list` / `systemctl status`, que informaba de un trabajo registrado de manera idéntica si estaba sirviendo, vinculado a nada o ejecutando una definición anterior. La línea `Diagnostics:` todavía lleva la trayectoria logarítmica y cualquier hallazgo de trayectoria anticuada.

En Windows, el backend del programador mantiene su propia salida de estado más rica, que ya informó el registro del Programador de tareas por separado de la accesibilidad del proxy.

<a id="service-logs"></a>

### Registros de servicio

El proxy administrado escribe stdout y stderr a `~/.opencodex/service.log` (o `$OPENCODEX_HOME/service.log` con un hogar personalizado). Cuando se establece `OCX_SERVICE`, `ocx start` prefija cada línea de registro de consola, incluidos los diagnósticos multilínea, con una marca de tiempo UTC ISO-8601 como `2026-10-14T03:04:05.678Z`. La salida en primer plano y otros comandos CLI mantienen su formato existente.

El servicio comprueba el tamaño del registro en el inicio y una vez por minuto. Por encima de 20 MiB copia los 20 MiB más nuevos en `service.log.1`, mueve el archivo anterior a `service.log.2` y trunca el archivo activo en su lugar para que los identificadores de apéndice abierto del administrador de servicios sigan siendo utilizables. El archivo activo puede superar el umbral entre comprobaciones; cada archivo está limitado a 20 MiB. Las fallas de rotación no detienen el servicio. Copy-truncate puede perder líneas escritas durante la copia, y un archivo puede comenzar a mitad de camino a través de una línea. Los mensajes de envoltura Windows existentes mantienen su formato de envoltura.

En macOS esto también cubre un fallo más sutil: `launchctl load` informa de un fallo en stderr mientras sale con 0, por lo que una carga que no surtió efecto dejaba a launchd ejecutando una versión **anterior** de la definición de servicio mientras el comando imprimía una marca de verificación. `install` ahora falla ruidosamente en ese caso y nombra el comando `launchctl bootout` que limpia el trabajo obsoleto.

En Windows, `ocx service status` informa el registro del Programador de tareas por separado de la accesibilidad del proxy OpenCodex verificado por identidad. No imprime la tabla localizada `schtasks`, por lo que el resumen sigue siendo legible en Windows páginas de código. La recuperación de copia de seguridad transaccional registra un mensaje de éxito fijo en lugar del nombre del directorio de copia de seguridad; los nombres de copia de seguridad que contienen metacaracteres de shell no se convierten en comandos en ese mensaje de registro.

En Windows, desinstalar una tarea `opencodex-proxy` registrada con elevación puede requerir un
terminal elevado. Si se deniega su eliminación, o termina con código 1 y la tarea sigue presente,
OpenCodex informa de que se requiere elevación y conserva los archivos del servicio.
Abre PowerShell o Terminal con **Ejecutar como administrador** y ejecuta:

```powershell
schtasks /delete /tn opencodex-proxy /f
```

Después, vuelve a ejecutar `ocx service uninstall` desde la cuenta original para terminar la limpieza
y comprueba `ocx service status`. Los comandos de inicio o parada con acceso denegado indican el
comando `schtasks` elevado correspondiente. Los fallos del Programador usan diagnósticos y códigos
de salida estables en lugar de reproducir el stderr localizado del hijo, que puede usar otra página
de códigos de Windows. Si la tarea está ausente o no puede leerse después de una eliminación fallida,
el código 1 por sí solo no confirma una denegación de acceso; el texto de acceso denegado reconocido
en la eliminación sigue clasificándose como tal.

En Windows, la sintaxis es `ocx service install [--native|--scheduler] [--allow-uac]`.
En una instalación nueva con el Programador de tareas, la CLI intenta registrar la tarea con los permisos actuales. Si se deniega el acceso, ejecute `ocx service install --scheduler` desde PowerShell como administrador, o use `ocx service install --scheduler --allow-uac` para que Windows pueda pedir autorización. Si el Programador de tareas devuelve el mensaje en coreano `오류: 액세스가 거부되었습니다.`, la CLI muestra esas mismas instrucciones. Sin la opción, ni el registro ni la limpieza tras un fallo abren un aviso de UAC. Si durante la reversión se intenta eliminar la tarea, la CLI indica si sigue registrada cuando puede verificar el resultado. Si la instalación falla, compruebe `ocx service status` antes de volver a intentarla. La opción solo se admite al ejecutar `service install` con el Programador de tareas. La aprobación y el éxito de la instalación siguen dependiendo de Windows. WinSW (`--native`) y `ocx service repair` conservan sus propios mecanismos de elevación.

Si la tarea de OpenCodex no existe en el Programador de tareas de Windows, se registra sin `/f`. Si reconoce una denegación de acceso, `ocx service install` la comunica sin abrir un aviso de UAC. Al elegir **Instalar** para el Programador de tareas en el panel, se ejecuta `ocx service install --allow-uac`, que permite a la CLI pedir elevación si Windows deniega el registro.

Al reemplazar su propia tarea con `/f`, OpenCodex también puede interpretar el código de salida 1 como una denegación de acceso si confirma que el proceso se ejecuta sin privilegios elevados. El reintento de elevación del panel solo se aplica a **Instalar**. **Reparar** gestiona la elevación por separado.

Cuando se confirma que la tarea de OpenCodex no existe, el registro y cualquier aprobación de UAC necesaria se completan antes de que el instalador detenga un proxy existente. Su XML de registro único se organiza en un directorio privado endurecido por ACL fuera de la raíz de configuración OpenCodex, y la tarea se registra sin ejecutarse. Solo después de que el registro tenga éxito, OpenCodex elimina ese XML, requiere metadatos de propiedad para una raíz de configuración genuinamente nueva, detiene el antiguo oyente, elimina y vuelve a verificar de manera limitada cualquier registro nativo de WinSW, publica los activos de servicio e inicia la tarea programada. La cancelación o denegación de UAC, o no reclamar una nueva raíz de forma segura, por lo tanto, deja el proxy de trabajo y su enrutamiento Codex en su lugar. Los registros de planificador existentes o conflictivos continúan fallando en lugar de ser eliminados como un retroceso inseguro del mejor esfuerzo.

Si los informes de inicio `another process owns the runtime mutation lease` o `ocx service status` muestran `Runtime mutation lease busy`, el contrato de arrendamiento bloquea el inicio o los cambios de servicio incluso si el proxy no se está ejecutando. El mensaje incluye la ruta de bloqueo, el PID registrado, la vida actual, el nombre ejecutable cuando esté disponible y la edad de arrendamiento. La identidad del proceso no está verificada: el PID puede haber sido reutilizado, por lo que la vitalidad y el nombre ejecutable describen el proceso que ocupa ese PID ahora. Espere a que la operación termine y vuelva a intentarlo; no elimine el bloqueo ni detenga un proceso basado solo en este PID. Un intento de mutación posterior puede reclamar un arrendamiento obsoleto una vez que su edad supera los 30 segundos y el PID registrado ya no está vivo; el estado solo lo inspecciona.

En Windows, este diagnóstico compartido del Nodo/Bun no lanza un ejecutable para buscar el nombre de la imagen; el PID, la vivacidad, la edad de arrendamiento y la guía de recuperación registrados permanecen disponibles.

### `ocx codex-shim <install|status|uninstall|remove>`

En macOS y Linux, instale un envoltorio de inicio automático privado en `<OPENCODEX_HOME>/bin/codex` y un `<OPENCODEX_HOME>/codex-shell-env.sh` fuente, utilizando el home de OpenCodex resuelto. El lanzador nativo se queda donde brew, npm o fnm lo instaló; las actualizaciones del administrador de paquetes y las reversiones de versiones continúan funcionando sin volver a envolver ese lanzador. En Windows, los lanzadores basados en scripts todavía están envueltos en su lugar. Los objetivos reales `codex.exe` se dejan intactos. Si se rechaza la instalación o el contenedor no se puede ejecutar, el comando sale con un código distinto de cero y el panel de control informa de la razón del fallo. Un envoltorio Unix ejecutable cuenta como una instalación exitosa incluso antes de la activación en el shell actual; una shim saludable ya instalada también cuenta como éxito. Para las instalaciones de Windows que exponen solo `codex.exe`, use `ocx service install` para autoarranque.

En macOS /APFS, un reinicio puede cambiar los números de dispositivo del sistema de archivos. Después de ese cambio, un entorno de envoltura y shell privado permanece intacto, por lo que el estado, la reparación y la desinstalación continúan funcionando. OpenCodex todavía comprueba sus inodos registrados, rutas, propietario, permisos y enlace de contenido/lanzador; se conservan los archivos reemplazados o no validados.

Después de brew/fnm y otra configuración PATH, ejecute el comando de activación impreso por install. Con la casa por defecto, es:

```sh
. "$HOME/.opencodex/codex-shell-env.sh"
```

Para un hogar personalizado, use la ruta impresa y cotizada. El abastecimiento es idempotente: elimina entradas duplicadas de contenedores privados y pone ese directorio primero en PATH. Para activar futuros proyectiles, agregue esa línea de origen después de configurar su PATH de administrador de paquetes usted mismo; OpenCodex nunca edita archivos de inicio de shell. La instalación no puede cambiar su shell padre. `ocx status`, `ocx codex-shim status`, `ocx doctor` y `ocx connect` informan de una envoltura ejecutable pero no seleccionada como **No activo**, con el commando de activación. Los alias/funciones de Shell y los lanzadores de escritorio o servicios configurados por separado aún necesitan su propia configuración.

Para fnm-managed Codex, la instalación resuelve el directorio multishell temporal a la instalación duradera del Nodo mientras se conserva el nombre de archivo del lanzador. Si ese directorio no se puede resolver, la instalación se niega en lugar de envolver una ruta temporal. Cuando se selecciona Codex, `ocx connect` también informa de la preparación de la shim. Esta comprobación de preparación omite entradas PATH de archivo especial y, en macOS y Linux, archivos sin permiso de ejecución, incluidos los objetivos de enlace simbólico. Preserva el orden de los lanzadores ejecutables regulares, incluidos los enlaces simbólicos npm y fnm. Windows mantiene su búsqueda PATHEXT. Si un envoltorio PATH diferente oculta una shim ejecutable, corrige el orden PATH; reinstalar la misma shim no cambia qué comando encuentra primero tu shell. Si la shim rastreada se puede ejecutar pero no se encuentra ningún comando `codex`, connect lo informa como inactivo e imprime el comando de activación. Una inspección PATH fallida informa la activación como no verificada en lugar de afirmar que no existe ningún comando. Estas advertencias no cambian el estado de salida del comando connect.

Antes de que se realice una instalación o reparación, OpenCodex ejecuta el lanzador guardado con `--version` mientras se omite el inicio del servicio. Rechaza el cambio y retrocede cuando el lanzador resuelve `codex` de nuevo a la shim, sale distinto de cero, excede los cinco segundos, deja a los descendientes corriendo o no puede validarse y limpiarse de forma segura. Por lo tanto, `codex-shim install` no es incondicional. Si se rechaza, reinstale Codex para que la entrada PATH sea un ejecutable concreto o un lanzador y reintente; use `ocx service install` en su lugar cuando un lanzador de administrador de comandos dinámico no pueda cumplir con estas comprobaciones. Los rechazos de limpieza incluyen un sufijo de diagnóstico limitado que identifica la fase de sonda, un código o señal de error nativo reconocido, y el estado de salida cuando se conoce. No incluye rutas de lanzamiento ni salida de raw child, y no relaja las comprobaciones de validación o reversión. Una shim Unix más antigua instalada en su lugar es migrada solo por una `ocx codex-shim install` explícita. La migración restaura el lanzador nativo registrado sin reemplazar un lanzador más nuevo ya presente, luego instala el envoltorio privado. Si la instalación privada falla después de la restauración nativa, el lanzador nativo permanece restaurado y la operación se puede volver a intentar. Lanzadores nativos faltantes o inutilizables requieren reparación del gestor de paquetes; OpenCodex no adivina otra instalación ni vuelve a envolver la ruta del administrador. La migración también se niega cuando el `codex-shim.json` registrado no es un archivo regular de su propiedad o es grabable en grupo o en todo el mundo. Las versiones anteriores escribieron ese archivo con el proceso umask, por lo que un umask de `002` lo dejó en el modo `0664`. El rechazo nombra el archivo y el `chmod 600` que aclara solo el rechazo escrito en grupo o en todo el mundo. Se mantienen Symlink y las denegaciones de propietarios extranjeros; OpenCodex no cambia los permisos en sí.

La instalación del lanzador por sí sola no prueba que las solicitudes Codex usarán OpenCodex. Después de una instalación ejecutable, el comando comprueba el enrutamiento Codex actual e informa una advertencia en lugar de un resultado verde cuando el enrutamiento es externo, de propiedad del usuario o no verificable. También advierte cuando existen variables proxy salientes solo en el proceso actual, mientras que `config.proxy` no está configurado o no se ha resuelto, porque los lanzadores Codex y los servicios en segundo plano pueden no heredar ese entorno. Estas comprobaciones son de solo lectura y nunca imprimen valores de proxy; resuelva el traspaso informado y ejecute `ocx doctor` antes de confiar en el inicio automático.

En Unix, la reparación automática actualiza solo el envoltorio privado y nunca reescribe el gestor de paquetes Lanzadores o migra una shim más antigua en el lugar. En Windows, si se ha completado una actualización externa de Codex sobrescribe una shim instalada, el siguiente ordinario `ocx` El comando respalda el nuevo lanzador estable y restablece la shim antes del envío. El efecto cero
`ocx system codex-cli-update check` de inspección e invocaciones malformadas en su reserva
`ocx system codex-cli-update` El espacio de nombres nunca realiza esa reparación. `ocx status`, `ocx doctor`, y
`ocx codex-shim status` también omita la reparación automática de la shim e informe el estado observado. Un lanzador que todavía está cambiando se deja intacto y se vuelve a intentar más tarde. Fallas de reparación advierten sin fallar el pedido comando; fallback manual: `ocx codex-shim install`. Establecer `codexShimAutoRestore` a `false`, o establecer
`OPENCODEX_CODEX_SHIM_AUTO_RESTORE=0` para una opción de exclusión a nivel de proceso.

Si un archivo por lotes de Windows se detiene después de `call codex.cmd`, ejecuta `ocx codex-shim install` en otra consola. Se sustituye el contenedor afectado de la revisión 1 y se conserva el lanzador guardado. La reparación automática espera a que se ejecute un comando fuera de ese contenedor.

El contenedor Unix conserva su ruta nativa de lanzador registrada. Los cambios del gestor de paquetes detrás de esa entrada duradera se siguen automáticamente; eliminar esa entrada requiere reparación del gestor de paquetes. Los lanzadores de administradores de comandos dinámicos todavía tienen que pasar la validación anterior. Windows reparación en el lugar necesita el original guardado al lado de la shim; si un gestor de versiones destruye todo el árbol y copia de seguridad, OpenCodex informa de la condición y se detiene en lugar de inventar un original de reemplazo.

Si el lanzador del gestor de versiones no puede pasar la validación, rutee la configuración Codex en lugar del lanzador: `ocx start` escribe `openai_base_url` y `ocx service install` proporciona autoarranque. Ejecute `ocx status` para confirmar - informa el enrutamiento activo, y advierte cuando un proxy en ejecución no es el Codex se apunta.

| Subcomando | Medidas adoptadas |
| --- | --- |
| `install` | Instalar la cuña (o reparar si es rancio). |
| `uninstall` | Retire los artefactos privados de Unix, dejando intacto el nativo Codex; el Windows, restaure el lanzador original. |
| `remove` | Alias de `uninstall`. |
| `status` | Informe el estado de la cuña y si el envoltorio privado está activo en PATH. |

```bash
ocx codex-shim install
ocx codex-shim status
ocx codex-shim uninstall
```

Después de desinstalar Unix, elimine la línea de origen del archivo de inicio de shell y reinicie el shell o elimine la entrada de bin privado de su PATH. La desinstalación elimina el envoltorio, el archivo de entorno de shell y el estado propios; deja intacto el lanzador del administrador de paquetes. Se libera una shim Unix más antigua en el lugar utilizando sus datos de restauración registrados.

:::note[Entorno del token en Windows]
Los shims nuevos de CMD y PowerShell en Windows restauran al terminar el valor de `OPENCODEX_API_AUTH_TOKEN` que tenía el proceso que los llamó. Codex y sus procesos secundarios aún pueden heredar el token.

Después de actualizar OpenCodex, vuelva a crear una shim Windows existente con `ocx codex-shim uninstall` seguido por `ocx codex-shim install` para obtener este comportamiento. Una actualización ordinaria no reescribe una shim Windows saludable.
:::

:::tip[Servicio y shim]
Uso `ocx service` para un proxy de fondo siempre activo (recomendado). Uso `ocx codex-shim` por arranque ligero bajo demanda sin un demonio — el proxy se inicia solo cuando `codex` es lanzado.
:::

<a id="token-injection-into-codex"></a>

#### Inyección de token en Codex

En un enlace que no es de loopback, el proveedor inyectado lleva `env_key = "OPENCODEX_API_AUTH_TOKEN"`. Esa línea indica a Codex qué variable leer; no la crea. Codex se niega a iniciar una solicitud cuando falta la variable (`Missing environment variable: OPENCODEX_API_AUTH_TOKEN`), y el proxy nunca se alcanza. El valor vive en `$OPENCODEX_HOME/service-api-token`; el proceso de lanzamiento debe suministrarlo en el entorno de Codex.

Utilice la shim mantenida instalada por `ocx codex-shim install`. Cuando el contexto de lanzamiento resuelve esta shim, lee el archivo de token creado por OpenCodex y suministra la variable a Codex. Los lanzamientos de escritorio, cron y servicio deben usar una ruta PATH o un trazado de lanzamiento que seleccione la shim; la instalación no configura esos entornos automáticamente. Codex Desktop y otros lanzadores gráficos que ejecutan su propio binario `codex` directamente omiten una shim CLI saludable y fallan con `Missing environment variable: OPENCODEX_API_AUTH_TOKEN` en modo Hub salvo que el entorno de la aplicación reciba la variable desde `$OPENCODEX_HOME/service-api-token` o la máquina se conecte mediante [Remote Link](/es/guides/remote-link/) (cuyo relé loopback local adjunta la clave sin `env_key`; `--desktop-authless` es inerte en un cliente conectado). `ocx connect`, `ocx connect status` y `ocx doctor` informan de esta limitación sin imprimir ningún token. Los propios procesos hijo de Codex aún pueden heredar el token.

No exporte este token portador desde un archivo de inicio de shell ni lo copie en `config.toml`. El archivo `service-api-token` contiene el token sin procesar, no las asignaciones `NAME=value`, por lo que no se puede usar directamente como un systemd `EnvironmentFile=`.

Un `EnvironmentFile=` o `OCX_API_TOKEN_FILE` en `opencodex-proxy.service` configura el proceso proxy solamente y nunca fluye a un `codex exec` lanzado independientemente.

Las actualizaciones de Unix package-manager dejan el envoltorio privado intacto. Un envoltorio ejecutable que es **No activo** no inyecta el token: fuente del archivo de activación impreso en el shell de inicio. En Windows o con una shim en el lugar más antigua, una actualización Codex que reemplaza el lanzador elimina la shim; en Windows el siguiente comando ordinario `ocx` lo restaura (ver arriba), pero un `codex exec` que corre antes falla. `ocx doctor` informa de este estado exacto bajo "Codex env_key listo para el lanzamiento" (env_key configurado, variable unset, calza faltante o insalubre, archivo de token presente) con reparación o guía de activación, y nunca imprime el token. La lectura del archivo token no forma parte del contrato `env_key` inyectado; el proceso de lanzamiento debe suministrar esa variable.

### `ocx tray <install|start|stop|status|uninstall|remove> [--json] [--no-start]`

Instale y controle el icono de la bandeja de estado Windows. Se inicia en el inicio de sesión Windows y proporciona controles proxy con un solo clic. `start` y `stop` controlan el icono solamente; use su menú para controlar el proxy. `--no-start` se aplica a `install` e instala la bandeja sin lanzarla inmediatamente. En desuso: la aplicación de escritorio OpenCodex proporciona la bandeja en Windows, macOS y Linux; `ocx tray` permanece para las instalaciones sin la aplicación de escritorio. Cuando se conoce una versión de paquete más reciente, la bandeja agrega un punto azul a su icono en línea, advertencia o sin conexión y muestra **Actualización disponible**. La bandeja comprueba su insignia local almacenada en caché aproximadamente una vez por minuto; los resultados obsoletos o no disponibles eliminan el punto. El elemento de menú abre el panel de control, donde puede iniciar la actualización del paquete. No se instala automáticamente.

<a id="dashboard"></a>

## Panel

### `ocx gui`

Abra el [panel web](/es/guides/web-dashboard/) en `http://127.0.0.1:<port>` - o en `http://127.0.0.1:<management port>` cuando la entrada de administración de concentradores esté habilitada - inicie automáticamente el proxy si no se está ejecutando.

<a id="updating"></a>

## Actualización

`ocx update` actualiza OpenCodex en sí; no actualiza el Codex CLI. Utilice el [comandos de inspección del sistema](/es/reference/cli/agents/) para inspeccionar el candidato Codex CLI configurado con inspección de procedencia limitada de solo lectura. `ocx system codex-cli-update check` no consulta un registro de paquetes ni instala una actualización.

### `ocx update [--tag latest|preview]`

<a id="orchestrated-update"></a>

#### Actualización orquestada

Antes de volver a una versión sin canje seleccionado, resuelve cualquier canje seleccionado incierto reintentándolo con su `operationId` original hasta que termine: las versiones anteriores no consultan el ledger para canjes genéricos.

La automatización puede comprobar la compatibilidad mediante `ocx capabilities --contracts --json`: el array `contracts` incluye `update.orchestrated/1`. La opción de solo contratos no puede combinarse con `--route` ni `--mutating-only`.

```bash
ocx update --plan --json [--tag latest|preview | --version <version> [--allow-downgrade]]
ocx update --yes --json [--version <version> [--allow-downgrade]] [--expect-plan <token>] [--not-after <unix-ms>]
```

Plan emite un único objeto JSON `ocx.update.plan/1`: `currentVersion`, `targetVersion`, `installer`, `runtimeOwner`, `servingPath`, `cliPath`, `canApply`, el `reason` opcional, `restartRequired`, `planToken`, `updateInFlight` y `mutationBoundMs`. El plan es de solo lectura. Los motivos son `desktop-app-owned`, `source-checkout`, `mise-managed`, `installer-unknown`, `plan-unavailable`, `serving-install-unknown`, `cli-not-serving-install`, `runtime-ownership-refused`, `target-unresolved`, `downgrade-refused` y `up-to-date`. `desktop-app-owned` dirige la actualización a Desktop; una identidad de ejecución incierta provoca rechazo en vez de adivinar. Cuando no aplica antes otro rechazo (por ejemplo `desktop-app-owned`), una `--version` anterior a la instalada planifica como `downgrade-refused` salvo que también se indique `--allow-downgrade`; esa opción requiere `--version`, nunca baja de `2.97.0` (la primera versión con este contrato) y no cambia ningún otro rechazo. Las versiones anteriores a la que añadió la opción la rechazan como uso no válido (64), así que pásala solo cuando el destino sea anterior a la versión instalada. En un Home, el plan también es `downgrade-refused` mientras un Child vinculado ejecute una compilación más nueva que el destino, o no haya dado su versión a un `ocx link check` u `ocx link update` en los últimos 15 minutos: baja primero la versión de los Child o compruébalos. El mensaje en stderr los nombra e indica los pasos para cada tipo, por ejemplo `ocx link update --link-id <id> --yes` con la compilación anterior de `ocx-child` en la caché de compilaciones del Home. Una versión no publicada planifica como `target-unresolved`. Una CLI que pertenece a un paquete Debian (el paquete de escritorio para Linux instala `/usr/bin/ocx`) planifica como `installer-unknown`; `ocx update` indica en su lugar cómo actualizar el paquete, lo que requiere root (`sudo apt install ./OpenCodex-VERSION-linux-amd64.deb`), y `ocx link update` en un Home informa de una CLI de Child en `/usr/bin/ocx` como la acción del propietario `deb-managed` con ese comando, salvo que el propio `ocx update --desktop --check` de ese Child indique que puede instalar la versión de este Home como root sin pedir contraseña, lo que lo enruta a `desktop-request`. Una instalación MSI de Windows cuya CLI está emparejada con el ejecutable de Desktop planifica como `desktop-app`. Los Child anteriores que informan un instalador desconocido con una CLI llamada `ocx` u `ocx.exe` aparecen como `standalone-binary`: actualízalos con el actualizador de Desktop o reinstálalos desde el archivo de GitHub Releases. Ejecuta `ocx start` u `ocx stop` para resolver un registro de ejecución obsoleto antes de volver a planificar.

Apply emite un objeto `ocx.update.result/1` con `applied`, `fromVersion`, `toVersion`, `installer`, `restarted`, `healthy`, `rolledBack` y un `error` opcional. Pasa el `planToken` del plan como `--expect-plan` para rechazar con `plan-changed` si cambia la instalación seleccionada o la identidad de ejecución. `--not-after` es un entero positivo y seguro con la hora Unix en milisegundos; después de ese momento se rechaza la modificación con `deadline-passed`. `mutationBoundMs` es 900000 (15 minutos): excederlo informa de un resultado incierto sin terminar una transacción activa. `updateInFlight` sigue siendo true mientras una actualización pueda modificar archivos, incluso si su estado es indeterminado; una sincronización por sí sola no lo activa. Una sincronización simultánea puede rechazar apply con `sync-in-progress`, y otra actualización, con `update-in-flight`.

La aplicación orquestada sale con 0 cuando el resultado está verificado o ya estaba actualizado; con 10 ante un rechazo; con 11 cuando la actualización falló pero se verificó que la versión anterior sigue activa (incluido el runtime cuando corresponde); con 12 cuando el resultado no está verificado o sigue en curso; y con 64 por uso no válido. `rolledBack` solo es verdadero si una reversión real del instalador se realizó y se verificó. Un comando de plan emite su plan con código de salida 0; los campos `canApply` y `reason` describen la elegibilidad. Una aplicación que sale con 10, 11 o 12 también escribe una línea en stderr, `opencodex: update refused|failed|unverified (<code>): <reason>`, según su código de salida y el código `error`; stdout solo lleva el resultado JSON. El uso no válido (64) imprime en su lugar la línea de uso.

Un orquestador puede ejecutar el `ocx` instalado por ruta absoluta desde un shell cuyo `PATH` no tiene npm ni Bun. En instalaciones globales de npm y Bun en Linux, el plan y la aplicación pueden añadir al final de `PATH` el directorio `bin` de la instalación (`<prefix>/bin` para npm, `~/.bun/bin` para Bun). Solo si ese directorio cumple los requisitos se considera también el directorio del ejecutable de Node que está ejecutando `ocx`. Ambos directorios deben pasar las mismas comprobaciones. Un directorio solo se usa cuando cada parte de su ruta, y cada enlace seguido para llegar a él o a los `npm`, `node` y `bun` que contiene, pertenece a ti o a root y ningún otro usuario puede cambiarlo. En Linux se omiten los directorios cuya ruta resuelta contiene dos puntos, ya que no cabe en una sola entrada de PATH.

Tanto en instalaciones de npm como de Bun, el plan y la aplicación usan `npm view` para resolver la versión, incluso con `--version`. La aplicación usa `bun` para instalar la actualización de una instalación de Bun. Si se omite el directorio `bin` de la instalación, incluye `npm` en el `PATH` del proceso que ejecuta `ocx` y, para una instalación de Bun, incluye también `bun`. Si `npm` se inicia con `#!/usr/bin/env node`, `node` debe estar disponible en el `PATH` resultante. Si solo se omite el directorio de Node, asegúrate de que otro directorio de ese `PATH` proporcione `node`.

Las instalaciones de pnpm, y todas las instalaciones en macOS (donde las listas de control de acceso pueden conceder escritura que el modo del archivo no muestra) y Windows, siguen necesitando el gestor de paquetes en `PATH`.

Las instalaciones independientes compiladas, incluido el paquete de escritorio MSI Windows, se actualizan a través de **Buscar actualizaciones...** en OpenCodex Desktop, con `ocx update --desktop` en una instalación de Desktop para Windows, macOS o el paquete Debian (consulta más abajo), o reinstalando el binario independiente desde [GitHub Lanzamientos](https://github.com/lidge-jun/opencodex/releases). `ocx system update check` reporta `installer: "standalone"`, `canUpdate: false` y `reason: "standalone_install"` con esa guía. `ocx update` sin `--desktop` sale sin éxito con la misma pista; no ejecuta una actualización de gestor de paquetes para el ejecutable compilado. Una comprobación de fuente genuina todavía reporta `installer: "source"` y `reason: "source_checkout"`. Cuando un paquete Debian es dueño del ejecutable (el `/usr/bin/ocx` del paquete de escritorio para Linux), ambos indican en su lugar la actualización del paquete (arriba).

Si el host ya usa un actualizador externo, por ejemplo un temporizador de systemd
que despliega y activa versiones del código fuente en `/opt/opencodex/releases/`,
configura `OCX_MANAGED_RELEASE=1` en el entorno del servicio del proxy e inicia
el proxy con el lanzador `ocx` de Node de la versión activa. Por ejemplo, configura
el servicio para ejecutar `node /opt/opencodex/current/bin/ocx.mjs start` y haz que
el actualizador reinicie el servicio después de cambiar el enlace `current`. El
lanzador obtiene este ajuste antes de iniciar Bun. El archivo `.env` del proyecto
no puede activar este modo. El administrador del host proporciona el actualizador y sus directorios
de versiones. El nombre del directorio por sí solo no activa este modo y la
variable de entorno no instala ni programa un actualizador.

El panel y `ocx system update check` pueden comparar la versión instalada con el
canal de npm seleccionado. Si la consulta se completa, se obtienen
`installer: "source"`, `canUpdate: false` y `reason: "managed_release"`, sin
una sugerencia de ejecutar `git pull`. Si npm no devuelve la última versión, se
obtiene `reason: "latest_unavailable"` y el panel permite reintentar la consulta.

#### Actualización de Desktop sin interfaz

```bash
ocx update --desktop [--check] [--json] [--version <version>]
```

Actualiza una instalación de OpenCodex Desktop sin su ventana, por ejemplo por SSH o desde un host de
automatización. Ejecútalo con el propio `ocx` de la instalación, con la cuenta que ejecuta el proxy
(el comando encuentra el proxy a través del directorio de OpenCodex de esa cuenta):

| Instalación | Su `ocx` | Instala | Permisos necesarios |
|---|---|---|---|
| MSI de Windows | `C:\Program Files\OpenCodex\ocx.exe` (junto a `opencodex-desktop.exe`) | `OpenCodex-<v>-windows-x64.msi`, sin interfaz | una terminal con privilegios elevados |
| Aplicación de macOS | `/Applications/OpenCodex.app/Contents/MacOS/ocx` | `OpenCodex-<v>-macos.app.tar.gz`, intercambiado de forma atómica | escritura en la aplicación y su carpeta |
| Paquete Debian `open-codex` para Linux (x86-64) | `/usr/bin/ocx` | `OpenCodex-<v>-linux-amd64.deb`, mediante `dpkg` | root, o `sudo` no interactivo (`sudo -n`) |

Cualquier otro `ocx`, incluido un AppImage, sale con 64 sin cambiar nada (el AppImage lo actualiza el
actualizador de la propia aplicación). El comando lee el canal de versiones que usa el actualizador de la
aplicación y, cuando hay una versión más reciente publicada:

1. descarga el paquete de la instalación desde el recurso exacto de la versión en GitHub por HTTPS (como
   máximo tres redirecciones a los hosts de recursos de GitHub, un límite de 1 GiB y plazos de conexión,
   inactividad y total), sin enviar credenciales;
2. lo verifica con la clave pública integrada del actualizador de la aplicación, rechaza una firma
   incorrecta o ausente, una firma de otra versión o plataforma o un archivo de otro tipo, y comprueba que el
   `.sha256` publicado nombra los mismos bytes;
3. lo instala:
   - **Windows:** guarda el MSI y su registro en una carpeta nueva (desde una sesión elevada, bajo
     `%SystemRoot%\Temp` con acceso solo para SYSTEM y Administradores) y vuelve a verificar la copia
     guardada, aparta su propio `ocx.exe` en ejecución dentro de la carpeta de instalación y vuelve a poner
     una copia con el nombre instalado, ejecuta `msiexec /i <msi> /qn /norestart /l*v <log>` y espera su
     código de salida (0 y 3010 son éxito; 3010 indica que Windows debe reiniciarse para reemplazar archivos
     en uso). Tras una instalación fallida la carpeta conserva el `ocx.exe` anterior y el registro; un
     instalador que sigue en ejecución tras 15 minutos se deja en paz junto con su carpeta de preparación;
   - **macOS:** descomprime el archivo en una carpeta privada junto a la aplicación y solo admite archivos y
     carpetas normales dentro de `OpenCodex.app`. Antes de ejecutar nada de su contenido, su `Info.plist`
     debe nombrar OpenCodex Desktop y exactamente la versión publicada, macOS debe aceptar su firma de código
     y su equipo de firma debe coincidir con el de la aplicación instalada cuando esta lo tiene. Después su
     `ocx` debe informar la versión. El paquete instalado y el nuevo se intercambian en un solo paso
     (`renamex_np` con `RENAME_SWAP`), de modo que la ruta de la aplicación nunca falta; un volumen que no
     lo admite se rechaza. Si el `ocx` intercambiado no informa la nueva versión, se vuelve a poner el
     paquete anterior. Un registro en esa carpeta permite que la siguiente ejecución termine o deshaga una
     actualización interrumpida; `--check` solo la muestra (`pendingRecovery`);
   - **Linux:** comprueba que el paquete es `open-codex` para amd64 en exactamente la versión publicada y
     que el paquete instalado está instalado limpiamente, copia el paquete a una carpeta en la que solo root
     puede escribir, vuelve a calcular su hash ahí como root y ejecuta
     `dpkg --force-confdef --force-confold -i` con un entorno limpio. Un fallo de dpkg se informa con el
     estado del paquete que dpkg muestra después; un dpkg que sigue en ejecución tras 15 minutos se deja en
     paz junto con su paquete. Sin root ni `sudo -n`, no se descarga nada (salida 77);
4. comprueba que el `ocx` instalado informa la nueva versión;
5. reinicia el proxy que aún sirve la versión anterior mediante su propio reinicio en el
   lugar, de modo que Desktop, el servicio o el proxy independiente inician el ejecutable instalado, y espera
   a que la nueva versión responda en `/healthz`. En macOS y Linux la identidad del proxy (ejecutable, hora de
   inicio del proceso y registro de ejecución) se registra antes del intercambio o de que dpkg reemplace
   `/usr/bin/ocx`, y debe seguir igual antes de reiniciarlo; un servicio de usuario de systemd gestionado sale
   para que systemd inicie el nuevo `/usr/bin/ocx`. Un proxy de cliente conectado se conserva a sí mismo en ese reinicio: si lo gestiona su
   servicio en segundo plano, lo reemplaza el `ocx service restart` instalado; si la comprobación demuestra
   que el OpenCodex Desktop de esta instalación ejecuta exactamente ese proxy, el `ocx stop --json` instalado
   lo detiene, igual que el actualizador de la propia aplicación, y la aplicación inicia la nueva versión al
   cabo de unos segundos. Ambas rutas del propietario solo se ejecutan mientras el proxy que rechazó el
   reinicio siga siendo el que sirve.

Nunca se detiene un proxy cuyo ejecutable no sea el `ocx` de esta instalación, uno que este directorio de
inicio no pueda acreditar ni uno más reciente que la instalación. Si no se encontró ningún proxy de este
directorio de inicio, no se inicia ninguno (`installed-stopped`). Sin una versión más reciente publicada,
el comando reinicia igualmente un proxy antiguo que haya dejado una instalación anterior (por ejemplo, uno que
la aplicación Desktop dejó en ejecución al salir); en macOS y Linux primero registra la identidad de ese proxy
del mismo modo, y un proxy cuya identidad no se puede registrar solo se informa. Antes de nada, una aplicación termina o deshace una actualización de macOS
interrumpida; si la deshace, la ejecución termina (salida 1; vuelve a ejecutarla). `--check` informa las
versiones publicada, instalada y en servicio, si esta cuenta puede instalar (`capability`) y cualquier
actualización interrumpida, sin descargar, recuperar ni reiniciar nada. La ventana de la aplicación Desktop
sigue ejecutando su versión anterior hasta que la cierres y la vuelvas a abrir.

Códigos de salida: 0 actualizado, ya al día o instalado sin encontrar un proxy de este directorio de inicio;
1 no se instaló nada (firma o suma de comprobación rechazada, fallo de descarga, fallo de Windows Installer
cuya ruta de registro se muestra, un paquete devuelto a su estado anterior u otra actualización de esta
instalación en curso); 2 instalado, pero el proxy anterior sigue sirviendo o Windows
debe reiniciarse antes; 3 incierto: el instalador no terminó a tiempo, informó éxito sin instalar la nueva
versión, un fallo de dpkg o una actualización interrumpida que necesita a una persona; 64 uso no válido o no
es una instalación de Desktop compatible; 77 esta cuenta no tiene permisos para instalar. `--json` imprime
exactamente un objeto `ocx.desktop.headless-update/1` en stdout para cada salida, incluidos el uso no válido
y las instalaciones no compatibles, con `outcome`, `exitCode`, `platform`, `installKind`,
`installedVersion`, `targetVersion`, `artifact` (`name`, `sha256`), `capability` (`supported`,
`elevation`, `reason`), `pendingRecovery`, `runtime`, `installer`, `backup`, `reason` y
`message`; el progreso va a stderr. `ocx update --plan --json` sigue informando esas instalaciones como
`reason: "desktop-app-owned"`; un orquestador ejecuta entonces `ocx update --desktop --check --json` para
saber si este host puede actualizar sin interfaz. `--version <version>` actúa solo sobre esa versión publicada: si el
feed anuncia otra, el comando termina `refused` con el motivo `version_mismatch` (salida 1) antes de descargar nada, con
`--check` y al actualizar. Un Home que actualiza un Child de Desktop enlazado pasa así su propia versión.

Cuando `ocx status` en una instalación de Desktop para Windows detecta una versión instalada más reciente que
el proxy en ejecución, su aviso de versión nombra ambas versiones y muestra este comando.

Cuando OpenCodex se instala a través de mise, este comando sale sin éxito antes de detener el proxy o cambiar los archivos del paquete y muestra `mise upgrade <tool>`, utilizando el alias local mise verificado. Las comprobaciones de actualización permanecen disponibles e informan la instalación como administrada externamente. Un registro de propiedad de mise ilegible o inconsistente provoca el rechazo de la operación sin intentar adivinar el nombre de la herramienta, y `--tag preview` nunca cambia la selección configurada de mise.

En Linux, un servicio en segundo plano cuyo lanzador registrado es el lanzador de paquetes de mise (`<tool>/latest/node_modules/.bin/ocx`, no es una mise shim) sigue `mise upgrade` por sí mismo: dentro de unos diez segundos de la nueva versión se establece, drena las solicitudes activas y se reinicia en ella, y se recupera de la misma manera si mise poda más tarde la versión que estaba ejecutando. En macOS, para un servicio instalado a través de una shim de mise, y para un proxy en primer plano, reinicie el servidor después de actualizar (en macOS, `ocx service repair` primero).

Auto-actualización opencodex de npm. Las instalaciones estables usan `@latest`; las instalaciones de vista previa permanecen en `@preview` a menos que pase `--tag latest|preview`. Detecta una comprobación de origen y le dice que `git pull && bun install` en su lugar, y es una opción prohibida si ya está en la versión más reciente para esa etiqueta. Antes de detener cualquier cosa, las instalaciones npm ejecutan una propiedad de caché Unix limitada y una verificación de acceso. Los enlaces simbólicos anidados se verifican con `lstat` pero no se siguen; Windows omite explícitamente esta comprobación de solo Unix. Un error se aborta mientras la bandeja y el proxy siguen ejecutándose. Un proxy en ejecución se detiene antes de reemplazar los archivos; un servicio instalado se reconstruye y se inicia automáticamente, mientras que una instalación en primer plano imprime `ocx start` como el siguiente paso. Los registros de actualización del panel de control redactan las rutas de perfil/caché y los valores UID/GID antes de que persistan. Cuando la dirección IP literal de un oyente detenido deja caer el dial de vitalidad en lugar de rechazarlo (por ejemplo, en una red Tailscale), el actualizador intenta brevemente vincular esa misma dirección y puerto. Un enlace exitoso confirma la ausencia en ese instante; un enlace fallido o una sonda de nombre de host no concluyente aún impide la actualización.

Las versiones preliminares se llaman `X.Y.Z-preview.<date>` o `X.Y.Z-preview.<date>.<attempt>`, por ejemplo `2.100.6-preview.20261119.1`; el intento numera las publicaciones de esa fecha. En el canal preview, las versiones preliminares se ordenan por versión base, luego por fecha y luego por intento, y una versión sin intento cuenta como intento 0. En ambos canales, una versión estable solo se ofrece a una instalación preliminar cuando su versión base es superior a la de la preliminar, y el canal estable nunca ofrece una versión preliminar. Estas reglas rigen las comprobaciones de actualización, las notificaciones y la oferta de actualización del panel. `ocx update` instala la versión a la que apunta la etiqueta seleccionada siempre que difiera de la instalada, así que `ocx update --tag latest` en una instalación preliminar pasa a la versión estable actual aunque su versión base no sea superior.

En Windows, las instalaciones predeterminadas de Scoop `nodejs` y `nodejs-lts` `npm` se pueden usar desde el directorio de inicio del usuario cuando su unión `current` permanece dentro del directorio de la aplicación Node; también se admite el directorio `bin` persistente predeterminado. Ejecutando dentro de esa instalación (incluyendo su directorio de versiones resueltas o persistentes `bin`), las entradas de directorio de versiones `npm`, `NO_JUNCTION` de project-local y las raíces Scoop personalizadas debajo de la casa permanecen excluidas.

Si el paso de instalación falla, la versión anterior permanece instalada y su servicio se reinicia; la salida del terminal nombra el siguiente paso, y [Fallo de actualización en Windows](/es/troubleshooting/update-failed/) cubre terminar la actualización y las carpetas que un intento fallido puede dejar atrás.

```bash
ocx update
ocx update --tag preview
```

Las nuevas versiones estarán disponibles cuando el [Liberar el flujo de trabajo](https://github.com/lidge-jun/opencodex/actions/workflows/release.yml) las publique en npm.

<a id="save-cleanup-thresholds-without-starting-a-cleanup"></a>

## Ahorre umbrales de limpieza sin iniciar una limpieza

```bash
ocx storage policy show --json
ocx storage policy set --archived-bytes-over 1073741824 --reduce-to-bytes 536870912 --json
ocx storage policy show --json
```

El setter escribe anidado `trigger.archivedBytesOver` y un objetivo. Los valores de bytes son enteros no negativos seguros. Alternativamente, elija `--remove-oldest-percent 10` o `--percent 10` heredado; los dos indicadores de porcentaje y reducir a son mutuamente excluyentes. CLI porcentajes son enteros con el servidor-compatible con el rango 1-100. Omitido `--enabled` deja el valor almacenado sin cambios; los valores explícitos son `true` y `false`. El conjunto no se ejecuta en la limpieza, pero un programa ya habilitado permanece vigente. No agregue habilitar o ejecutar una política inmediata a menos que esté previsto.

El recibo de nuevo campo es `{ok:true,policy,job:{status}}`, con el disparador observado, el objetivo, el modo, la programación y los hechos opcionales de última/siguiente ejecución. `job.status` describe un estado inactivo/de funcionamiento existente, no una limpieza iniciada por este commando. Lee de nuevo sobre un resultado desconocido en lugar de reproducir la escritura.

<a id="remote-link-apply-parity"></a>

## Paridad de aplicación de Remote Link

Un Remote Link Child aplica la configuración de Codex administrada por su Home al enlazarse (`ocx link add` en el Home) y en cada `ocx sync`. Tres datos permiten comprobar que el Child realmente usa la configuración aplicada sin leer los archivos de configuración de ninguno de los equipos.

`ocx status --json`, en cualquier dispositivo, incluye:

| Campo | Significado |
| --- | --- |
| `appliedCodexSettingsDigest` | SHA-256 hexadecimal en minúsculas de la configuración aplicada (descrita abajo). En un Child, los valores de la última aplicación registrada. En un Home o una instalación independiente, el documento que sirve actualmente a sus Children, calculado con su configuración actual. Es `null` en un cliente Hub, un Child sin aplicación registrada, o uno cuya aplicación de cambios está en curso o falló (primero se retira el resumen anterior para no informar valores que Codex ya no tiene). |
| `lastApplyAt` | Solo en un Child: milisegundos desde epoch de la última aplicación correcta que cambió los ajustes. Reaplicar los mismos valores conserva la fecha; un `ocx sync` sin cambios nunca fuerza un reinicio. Es `null` en los demás casos. |
| `runtimeStartedAt` | Solo en un Child: milisegundos desde epoch en que arrancó el entorno cliente en ejecución. Es `null` cuando no responde ningún entorno cliente. |

El resumen se calcula sobre este JSON compacto en UTF-8, con las claves exactamente en este orden, sin espacios y con los valores realmente aplicados:

```json
{"version":1,"settings":{"fastMode":true,"multiAgentMode":"v1","webSearchSidecarEnabled":false,"subagentDefaults":null}}
```

`subagentDefaults` es `null` si no se configura; en caso contrario, es `{"model":…,"reasoningEffort":…}` en ese orden. El ejemplo anterior produce `57c751eff89844f93db71a6ee4acdac03afbc29fec52734ade80a40193e826cd`. El resumen no contiene los valores de los ajustes, y el nombre y la versión del Home no forman parte de él: un Home y un Child que aplicaron los mismos valores informan el mismo resumen.

En el Home, cada fila de `ocx link status --json` incluye lo último que declaró el Child: `lastApplyAt`, `runtimeStartedAt`, `appliedCodexSettingsDigest` (con los significados anteriores) y `reportedAt` (milisegundos desde epoch según el reloj del Home). El Child informa poco después del arranque y luego una vez por minuto. El Home solo conserva los informes en memoria: tras reiniciarse, los campos son `null` hasta el siguiente informe. Un Child cuyo entorno arrancó antes de `lastApplyAt` ejecuta un entorno anterior a su última aplicación de ajustes.

<a id="child-operations-from-the-home"></a>

## Operaciones sobre Children desde Home

```text
ocx link update (--link-id <id> | --all) --yes [--no-wait] [--json]
ocx link sync (--link-id <id> | --all) [--no-wait] [--json]
ocx link sync --link-id <id> (--restart-app-server-only | --restart-codex --yes) [--no-wait] [--json]
ocx link restart-codex --link-id <id> [--scope app-server|codex] --yes [--no-wait] [--json]
```

Estos comandos crean un trabajo para enlaces iniciados en Home y devuelven `ocx.link.child-job/1`: `{schema, jobId, op, trigger, restart, state, createdAt, finishedAt, items}`. Cada elemento incluye `linkId`, `alias`, `state`, `reason`, `startedAt`, `finishedAt` y, cuando procede, `hint`, `fromVersion`, `toVersion`, `sync` con `{state, reason}` y `restart` con `{requested, outcome}`. `outcome` es `requested`, `unsupported`, `not-run` o `skipped`. La actualización de un Child de Desktop incluye además `desktop` (`{outcome, artifactSha256, runtimeVersion}`: el resultado sin interfaz, el SHA-256 de la carga que verificó el Child, o null, y la versión con la que respondió su OpenCodex reiniciado, o null). Consulta [Operar Children desde Home](/es/guides/remote-link/#operating-children-from-the-home) para acciones, versiones y restricciones Windows/ligeras. Reiniciar nombra un solo enlace; `update`, `restart-codex` y `--restart-codex` requieren `--yes`.

| Salida | Significado |
|---|---|
| 0 | Todos `succeeded` o `up-to-date` y cada reinicio solicitado se envió; con `--no-wait`, solo confirma aceptación, no finalización. |
| 6 | Alguno `busy`, `offline`, `refused`, `owner-action`, `unsupported`, o con `restart-skipped:link-active`, `post-update-sync-failed` u `optional-client-warnings`. |
| 1 | `failed`, `uncertain`, estado desconocido, plazo de espera agotado o Home fuera de loopback. |
| 2 | Argumentos inválidos, por ejemplo reinicio con `--all` o update sin `--yes`. |
| 4 | Enlace desconocido o Home sin esas operaciones. |
| 5 | Enlace ocupado, único enlace iniciado desde Child, Home sin enlaces o comando ejecutado en Child; el mensaje distingue la causa. |

La espera excluye el tiempo de un elemento en cola detrás de otro trabajo. Quitar un enlace ocupado devuelve `409 link_operation_in_progress`.

<a id="child-policy-from-the-home"></a>

## Política de Children desde Home

```text
ocx link policy [--updates off|notify|auto-when-idle] [--catalog-fanout auto|manual] [--child-codex-restart never|app-server-when-idle] [--idle-after-minutes <1-60>] [--json]
```

`ocx link policy` no crea un trabajo ni devuelve `ocx.link.child-job/1`. Lee la política y solo modifica los ajustes nombrados: `--catalog-fanout auto|manual`, `--child-codex-restart never|app-server-when-idle`, `--updates off|notify|auto-when-idle`, `--idle-after-minutes <1-60>`. Imprime una línea por ajuste o `{policy, warning}` con `--json`. Un archivo dañado informa `policy-file-invalid` y desactiva automatismos; guardar conserva apagado lo no nombrado, por lo que debes indicar `--catalog-fanout auto` y un modo `--updates` para activarlos otra vez. El catálogo se distribuye automáticamente por defecto; consulta [la política](/es/guides/remote-link/#automatic-catalog-fan-out-and-the-child-policy). Salidas: 0 éxito, 2 argumentos, 4 Home antiguo, 5 conflicto `runtime_role_client`, 1 Home no loopback, respuesta inválida o rechazo local por ejecutar en Child.

<a id="remote-link-ssh-capture"></a>

## Captura SSH de Remote Link

```text
ocx link capture start [--minutes <1-60>] [--json]
ocx link capture stop [--json]
ocx link capture status [--json]
```

Ventana local de 15 minutos por defecto, hasta 60, con `LogLevel=DEBUG1` y copia saneada bajo `<OPENCODEX_HOME>/link/ssh-capture/`. No requiere proxy ni token y sirve en Home o Child. Devuelve `{enabled, logLevel, startedAt, expiresAt, directory, retentionHours, maxMinutes, maxFileBytes, files, removed}`. `stop` conserva archivos; `status` y `start` depuran los que llevan 72 horas sin escribir e informan cuántos quitaron. Consulta [los datos y su saneamiento](/es/guides/remote-link/#capture-ssh-diagnostics). Argumentos inválidos terminan con 2.

`ocx link diagnostics [--limit <n>] [--since <iso-time|epoch-ms>] [--json]` solo lee el historial acotado en el equipo que lo creó, sin proxy activo ni escrituras. Consulta [diagnósticos 503](/es/guides/remote-link/#retryable-503-diagnostics).

**Children ligeros.** `ocx-child sync [--expect-link <id>] [--json]`, `ocx-child status [--json]`, `ocx-child disconnect` y `ocx-child detach` se ejecutan allí; `ocx link status --json` sigue siendo del Home. Un sync correcto inicia `ocx-child serve` si falta, aun sin cambios, lo reemplaza si `runtimeStartedAt < lastApplyAt` y envía un informe de paridad de mejor esfuerzo en sync no obsoleto. Acepta `--restart-codex` y `--restart-app-server-only` sin reiniciar Codex; reinicia Desktop y app-servers por separado. Detach restaura `~/.codex` sin conexión y termina el relay sin dejar daemon.

Solo una instalación ligera administra cada `CODEX_HOME`: usa `CODEX_HOME/.ocx-child.lock`, conservado permanentemente, y `CODEX_HOME/.ocx-child-owner.json` hasta completar detach. `ocx-child attach` o `sync` desde otro `OPENCODEX_HOME` no escribe y exige separar primero el propietario. En un Child completo, sync sin runtime cliente activo no inicia nada; un reinicio fallido deja al anterior sirviendo. El ligero detiene el anterior antes de reemplazar: si falla, no queda relay hasta `ocx-child sync` u `ocx-child restart`. No se intercalan applies. Un segundo `ocx-child sync --expect-link <id>` termina con `5`, `pending_operation`, sin cambios; sin expect-link espera al primero. Un Child completo también rechaza la sincronización mientras su runtime se detiene. Un registro de parada sobrante se trata como sin conexión solo cuando se demuestra que el runtime terminó en el mismo espacio de PID, cualquier propietario de la parada está comprobado como obsoleto en un espacio de PID de confianza y no existe evidencia de desmontaje pendiente. El registro no se elimina.

En una instalación Bun, `ocx update` comprueba antes de parar que `config.json` sea legible y no necesite fallback o rescate; si no, termina con 1 manteniendo servicio y bandeja. `ocx config validate` diagnostica sin modificar. Inspecciona permisos, enlaces y destino: validar valores predeterminados ante un enlace roto no demuestra que el archivo sea correcto. Corrige o restaura desde un respaldo confiable antes de reintentar.

En un Child, `ocx connect status` añade `Link tunnel:` con `up`, `down (<reason>)` o `unknown (<reason>)` según `/readyz`; `--json` usa `linkTunnel`. `Connection: connected` solo indica vínculo, no disponibilidad del túnel.




<a id="remote-link-child-attestations"></a>

## Atestaciones del Child de Remote Link

Un equipo que envía trabajo a través de un Child de Remote Link puede comprobar dos datos más en
`ocx status --json` del Child. Ambos campos se omiten, nunca son `null`, si no pueden demostrarse.

| Campo | Significado |
| --- | --- |
| `localCredentials` | `{count, generation}`. `count` es el número de credenciales de proveedor que esta instalación guarda en este equipo: cuentas OAuth, entradas de claves API de proveedor (incluidas las deshabilitadas y las referencias al llavero o al entorno), registros del pool de cuentas de Codex, el `auth.json` nativo de Codex y los perfiles nativos inactivos de Codex. No cuentan las claves de enlace, los tokens de administración ni las claves API entrantes, ni tampoco las cuentas que sirve un Home. `generation` es opaco y cambia cada vez que se añade, sustituye o elimina una credencial guardada, aunque el recuento final sea el mismo. Solo se informa mientras haya un entorno de ejecución de OpenCodex activo en este equipo y todos los almacenes puedan leerse por completo. Si la configuración nativa de Codex tiene `cli_auth_credentials_store` con un valor distinto de `file`, se omite. |
| `link.connectionGeneration` | En un Child: es opaco y cambia cada vez que el túnel a su Home se conecta (incluida una reconexión que conserva el mismo enlace) y cada vez que se reinicia cualquiera de los dos entornos de ejecución. Solo se informa cuando el entorno del Child está listo. Para un enlace iniciado desde Home, el Child lo obtiene de la respuesta firmada del Home, por lo que un Home con una versión anterior lo omite. |

Un Child que informa `localCredentials.count` 0, con `localCredentials.generation` y
`link.connectionGeneration` sin cambios durante una solicitud, no tuvo credenciales locales de
proveedor durante ella ni observó ninguna reconexión del túnel.

Para los enlaces añadidos por Home, cada fila incluye además `tunnel`: `attempt`, cantidad de intentos SSH desde la última conexión; `nextRetryAt`, hora ISO del próximo intento o `null` si hay uno activo o no hay ninguno programado; `lastTransition` (`{from, to, at, cause}`) y `lastFailure` (`{cause, at}`). Las causas posibles son `auth`, `hostkey`, `forward`, `remote_forward_conflict`, `timeout`, `network`, `unknown`, `spawn_failed` y `listener_unavailable`. Home guarda estos datos en memoria, por lo que empiezan vacíos tras reiniciarse. `GET /api/link/status` solo incluye el campo con `?diagnostics=1`, porque las versiones antiguas de `ocx link status` rechazan campos desconocidos.

Después de aplicar los ajustes del Home en el Child, `ocx sync` reinicia el entorno cliente si arrancó antes de `lastApplyAt`, mediante el mismo mecanismo de `ocx restart`. No modifica un entorno que ya arrancó después de la aplicación ni inicia uno si no hay ninguno en ejecución. Un reinicio fallido termina con código distinto de cero y deja funcionando el entorno anterior; vuelve a ejecutar `ocx sync` o `ocx restart` para reintentarlo. Dos aplicaciones en un Child nunca se intercalan: un segundo `ocx sync` mientras se aplica otro falla de inmediato y no cambia nada.

<a id="forced-link-revoke-and-remote-recovery"></a>

## Revocación de enlace forzado y recuperación remota

Solo cuando se pretenda explícitamente omitir la limpieza remota, use el ID de enlace seleccionado real (el `lnk_0123456789abcdef` a continuación es ficticio):

```bash
ocx link revoke --link-id lnk_0123456789abcdef --force --yes --json
```

`--force` requiere `--yes`; `--yes` solo no es válido. La revocación ordinaria no cambia. Un éxito forzado devuelve `{linkId,remoteCleanup:"skipped",recovery}`. En su lugar, un link-not-found idempotente informa de `remoteCleanup:"unverified"`. Ambos pueden salir con 0; estos hechos derivan de la intención de la CLI, no de un informe de limpieza del servidor. Ninguno de los dos significa que se intentara o confirmara una desconexión remota. Siga la instrucción de recuperación cuando esa acción esté autorizada: en un Child completo, ejecute allí `ocx disconnect --expect-link <id>`, que solo actúa mientras el equipo esté conectado a este enlace. Un OpenCodex anterior a esa opción la rechaza como error de uso antes de tocar el enlace; entonces ejecute `ocx disconnect` solo si `ocx connect status --json` muestra el identificador de este enlace o ninguna conexión, justo después de esa comprobación (una inscripción que llegue entre los dos comandos se eliminaría), y déjelo si muestra otro enlace, un hub u otro Home, o su estado no se puede leer; un Child ligero usa `ocx link recover` (abajo). Un enlace guardado antes de que el Home registrara el tipo de Child no conserva lápida, así que la instrucción nombra los comandos vinculados al enlace de ambas instalaciones.

Una revocación forzada de un Child ligero (`ocx-child`) al que el Home llegó por SSH deja en el Home un registro (tombstone) con el enlace, su alias y su clave de host fijada; la instrucción de recuperación nombra entonces `ocx link recover`. Cuando ese equipo vuelva a responder, ejecute:

```bash
ocx link recover --link-id lnk_0123456789abcdef --json
```

El Home se conecta por el alias del enlace con la clave de host que registró (una clave cambiada se rechaza con `host_key_changed` antes de conectar) y ejecuta `disconnect --purge --expect-link <id>` del binario instalado. El Child restaura sus archivos de `~/.codex` y elimina el binario instalado solo cuando sus registros nombran ese enlace y ningún otro: su estado y su registro de propiedad lo nombran, o una desconexión o una conexión interrumpida de ese enlace dejó el registro de propiedad nombrándolo sin el estado (cualquier copia de reversión de una conexión que quede, incluida una que una desconexión dejó a medio restaurar, puede no nombrar ningún enlace o nombrar ese, nunca otro). Un éxito imprime `{linkId,outcome:"clean",purged:true}` y elimina el registro; `purged:false` significa que el Child restauró su estado pero conservó el binario instalado porque otro home de OpenCodex en ese equipo ejecuta un relay desde él, y el registro también se elimina. `child_residual` (salida 5) significa que el Child conserva registros que este comando no restaura, como un registro de propiedad escrito por un `ocx-child` anterior o una conexión interrumpida de otro enlace, y no se cambió nada. No ejecute allí un `ocx-child detach` simple: también restauraría y eliminaría un enlace que dejó esa conexión interrumpida. Para un equipo que ya no existe o cuya limpieza no se puede probar, una persona en el Home puede ejecutar `ocx link recover --forget --link-id <id> --yes`. `child_conflict` (salida 5) significa que el Child pertenece a otro enlace o a otro home de OpenCodex, y no se cambió nada. `alias_linked` (salida 5) significa que otro enlace iniciado por el Home sigue usando ese alias, como alias o entre sus rutas, así que el equipo puede pertenecer a ese enlace: no ejecute `ocx-child detach` allí. Deje ese enlace: ninguna comprobación de estado en el equipo puede mostrar que está obsoleto, porque una conexión suya aún en curso puede no mostrar ningún enlace o mostrar uno anterior, y un estado que no se puede leer no muestra ninguno. La lápida espera hasta que ese enlace se elimine; después vuelva a ejecutar la recuperación. Revocar ese enlace (tras cerrar cualquier operación abierta sobre él) lo termina y desconecta el equipo si el equipo lo ejecuta, así que hágalo solo si quiere terminar ese enlace. Una persona en el Home puede en cambio olvidar la lápida cuando se haya confirmado que el equipo está limpio o ya no existe. `link_present` (salida 5) significa que el propio enlace sigue existiendo; revóquelo en su lugar (con `--purge` en un Child ligero). `--operation-id` recupera un Child que dejó una inscripción interrumpida; necesita el registro de operaciones del enlace y, de lo contrario, responde `operation_journal_unavailable`. La automatización puede detectar la compatibilidad con `ocx capabilities --contracts --json`: el array `contracts` contiene `link.recover/1`.

<a id="observe-remote-workspace-from-the-hub"></a>

## Observar el espacio de trabajo remoto desde el Hub

```bash
ocx remote-workspace hub status --json
ocx remote-workspace hub runtimes --json
ocx remote-workspace hub sessions --json
```

Estas lecturas de gestión fija están separadas del ejecutor-local `ocx remote-workspace status`. La disponibilidad en entorno de ejecución es un objeto clave; un concentrador disponible sin dispositivos/sesiones es un éxito vacío. La observación del Hub desactivado puede llegar como HTTP 200 con `available:false` pero sale con 1; no es un éxito vacío. Una respuesta HTTP 409 interna sale con 5. Nunca registra dispositivos, crea sesiones ni envía mensajes. Véase [Observación y recuperación del Hub](/es/guides/remote-workspace/#inspect-the-hub-without-starting-a-session).

<a id="remote-hub-client-lifecycle"></a>

## Ciclo de vida del cliente de Remote Hub

Use `ocx connect <url> --pairing-code-stdin`, `ocx connect status`, `ocx sync` y `ocx connect rotate --pairing-code-stdin`. La descarga inicial del catálogo falla después de cinco segundos sin bytes entrantes, pero las transferencias activas pueden durar más; use `--catalog-timeout <seconds>` (1-120) para anular esa ventana de inactividad. `ocx disconnect` restaura el estado local sin conexión y no revoca la clave de concentrador. Mientras está conectado solamente, `ocx connect revoke --admin-token-stdin` revoca el `apiKeyId` persistente; después de desconectar, use la página **Conecte las llaves → API** del concentrador. Los secretos son solo Stdin y nunca pertenecen a Argv.

<a id="setup-port-validation"></a>

## Validación del puerto de configuración

`ocx init` acepta TCP puertos 1-65535 como números enteros decimales. Presione Enter para usar 10100. La entrada no válida como `0`, `10100oops` o `1.5` nunca se reemplaza o trunca silenciosamente; la configuración la informa y vuelve a solicitar el puerto.

<a id="login-registration-diagnostics"></a>

## Iniciar sesión registro diagnósticos

En Linux, `ocx service install` controles `loginctl show-user <current-user> -p Linger` antes de imprimir el consejo de arranque. La demora habilitada se informa como ya habilitada. La persona desactivada se queda con el `loginctl enable-linger $USER` hint; los diagnósticos faltantes o ilegibles indican la incertidumbre y no fallan la instalación.

En macOS, `ocx service status` distingue un elemento de inicio de sesión de escritorio cargado de un registro válido habilitado en espera del siguiente inicio de sesión. `ocx status` acredita a este último en seguridad de reinicio cuando la misma aplicación de escritorio supervisa actualmente el proxy. Una etiqueta o comando de lista incorrecto, una entrada deshabilitada, una sonda de carga no verificada o una identidad de proceso cambiada aún no pueden obtener protección.

<a id="custom-codex-provider-consent"></a>

## Consentimiento personalizado del proveedor Codex

`ocx codex-provider status` enumera los ID de proveedor aprobados para el hogar seleccionado Codex. `ocx codex-provider allow <id>` pregunta antes de permitir la administración de solo URL en inicio/sincronización; `--yes` es el consentimiento explícito no interactivo para ese proveedor nombrado. `ocx codex-provider revoke <id>` restaura una URL administrada sin cambios y revoca el permiso. Estos comandos son locales y no requieren un proxy en ejecución. Ver [enrutamiento de proveedor personalizado](/es/guides/codex-integration/#opt-in-a-custom-provider-to-managed-local-routing) para elegibilidad, comportamiento de restauración y preservación del transporte.

### Diagnóstico de propiedad y comandos del Child

1. Verifica de manera independiente identidad del proceso, instalación, directorio, supervisor y dirección/puerto real de escucha, con permisos suficientes para IPv4, IPv6 y comodines. Un PID reutilizable o una inspección incompleta no prueba propiedad ni ausencia; las herramientas citadas abajo solo aportan indicios.
2. Solo si todos esos hechos se confirman y se acepta terminación forzada, el dueño puede ejecutar `ocx stop` desde la instalación y el directorio propietarios. Primero intenta parar con normalidad, pero puede forzar la terminación o rechazarla. No eludas un rechazo.
3. Confirma independientemente que el proceso terminó, que ningún supervisor lo reiniciará y que dirección y puerto están libres. Una parada correcta o un resultado de estado no prueba las tres cosas. Solo entonces usa `ocx start` desde la instalación, directorio, bind y puerto previstos. Si una comprobación queda incompleta o forzar el cierre no es aceptable, detente y pide al propietario o administrador que investigue; no edites el registro ni mates procesos ajenos.


Antes de detener un PID desconocido, inspecciona su proceso con `ps -p <pid> -o pid=,ppid=,args=` y el listener con `lsof -nP -iTCP:<port> -sTCP:LISTEN`. Que `lsof` encuentre un puerto no demuestra que ese proceso pertenezca al registro de OpenCodex. No elimines registros de propiedad ni detengas procesos cuando no se puede confirmar el dueño.

En el Home, el bloque `child` muestra la instalación, el catálogo y la actividad observados. `ocx link check (--link-id <id> | --all) [--no-wait] [--json]` comprueba los enlaces iniciados por el Home sin modificar la instalación. En una instalación completa dispone de 60 segundos para ejecutar `ocx update --plan` por SSH. Para `ocx-child` en macOS o Linux dispone de 30 segundos para consultar el estado por SSH y solo registra la versión si el relay del enlace ejecuta la versión publicada instalada. Si se compiló desde el código fuente o no se puede verificar, la versión queda sin determinar. El Home no consulta por SSH los enlaces iniciados por el Child ni los `ocx-child` de Windows.

Con confirmación del operador, `ocx link update` puede reemplazar el binario ligero administrado en un enlace activo iniciado por el Home en macOS o Linux. En Windows requiere intervención local. El reemplazo nunca es automático. El reinicio local de `ocx-child` reinicia el relay. El Home no admite `ocx link restart-codex` en un Child ligero. Consulta [operaciones de Remote Link](/es/guides/remote-link/#child-install-catalog-and-activity).

Para los permisos de actualización en Windows, la reparación sin supervisión y las advertencias de PATH, consulta [solución de problemas de actualización](/es/troubleshooting/update-failed/).

<a id="claude-code-command-shim-linux-and-macos"></a>

## Shim de comandos de Claude Code (Linux y macOS)

Usa `ocx claude-shim install` para permitir que los programas que buscan `claude` en PATH utilicen
OpenCodex. Carga el script de activación impreso después de configurar PATH, o configura
una aplicación para ejecutar la ruta absoluta impresa del shim. La instalación no modifica ni los
archivos de inicio de tu shell ni el ejecutable del proveedor. `ocx claude-shim status` informa si el
PATH del proceso actual resuelve al shim. Con el shim inactivo, `ocx claude` y Remote Workspace
continúan buscando Claude en PATH.

Después de preparar el lanzamiento, el shim transfiere su identificador de proceso y terminal
directamente a Claude. Si instalaste un shim anterior, desinstálalo y vuelve a instalarlo para usar
el nuevo traspaso.

Cuando está activo, `claude -p` usa el mismo enrutamiento y la misma autenticación que `ocx claude`.
Las banderas iniciales de ayuda y versión y los comandos de mantenimiento usan Claude nativo
directamente. El shim también reconoce la ayuda después de las opciones `--print` o `--model`.

Si `ocx claude-shim status` informa un bloqueo vacío o un registro de propietario ilegible, confirma
que no haya ninguna operación del shim en ejecución. Aparta el directorio de bloqueo indicado y
vuelve a intentar el comando.

Ejecuta `ocx claude-shim uninstall` antes de eliminar OpenCodex o bajar a una versión sin soporte
para el shim. Elimina cualquier línea de activación y actualiza la caché de comandos de tu shell.
Para las aplicaciones configuradas con la ruta absoluta del shim, selecciona el ejecutable del
proveedor o reinstala el shim con el lanzador `ocx` actual en PATH.
