---
title: "Aplicación de escritorio"
description: "Instala y usa OpenCodex Desktop en macOS, Windows y Linux."
---

OpenCodex Desktop combina una bandeja nativa con el dashboard web. Su CLI incluida busca un proxy local existente; la aplicación solo inicia su propio entorno de ejecución cuando confirma que no hay ninguno.

El dashboard se sirve desde la dirección del proxy local encontrado (puerto `10100` de forma predeterminada). La aplicación de escritorio integra ese dashboard y su entorno de ejecución.

<a id="install"></a>

## Instalar

### macOS

Descarga `OpenCodex-<version>-macos.dmg` desde la [última versión](https://github.com/lidge-jun/opencodex/releases). Abre el DMG y arrastra `OpenCodex.app` a Aplicaciones. Se requiere macOS 13 o posterior.

Las versiones publicadas de `OpenCodex.app` tienen firma de Developer ID y certificación de Apple. Al abrirlas por primera vez, macOS normalmente solo pide la confirmación habitual para una aplicación descargada. Si sigue bloqueándola, usa **Configuración del Sistema → Privacidad y seguridad → Abrir de todos modos**.

#### Homebrew, aplicación de escritorio

Instala el Cask con:

```bash
brew install --cask opencodex
```

- **Actualizaciones internas (`auto_updates`)**: el Cask declara `auto_updates true`. `brew upgrade --cask opencodex` o una actualización greedy aún puede reemplazar una aplicación más nueva actualizada internamente; comprueba ambas versiones.
- **CLI y servicio**: instala solo la aplicación y su CLI/proxy. Una CLI separada npm o de archivo comparte `~/.opencodex`. Para darle el servicio, cierra Desktop, selecciona esa CLI explícitamente, omitiendo el handoff si procede, y ejecuta `ocx service install`. Consulta [selección de terminal](/es/guides/desktop-app/#using-the-ocx-cli-with-the-desktop-app) y [propiedad](/es/reference/cli/lifecycle/#runtime-ownership).
- **Tras actualizar Cask**: puede eliminar el trabajo/plist `com.opencodex.proxy`, incluso de la CLI separada. Cierra Desktop y, en sesión gráfica macOS, comprueba con esa CLI `ocx service status`; si falta, instala, y si no está cargado, `ocx service repair`. Vuelve a comprobar. Instalar toma el puerto de `OCX_BAKE_PORT` o `config.port`, no del trabajo eliminado: actualiza clientes si cambió. También elimina el trabajo de inicio `OpenCodex`: reactívalo en el menú si lo usas.
- **Borrado con `--zap`**: `brew uninstall --zap --cask opencodex` elimina `~/.opencodex` y `~/.opencodex-desktop`, configuración y estado compartidos. Respalda antes. Casks anteriores a 2.97.0 no incluían esos directorios y Homebrew puede usar la definición de instalación; comprueba qué queda antes de quitarlo manualmente.


### Windows

Descarga `OpenCodex-<version>-windows-x64.msi` y ejecuta el instalador. La firma de código a través de SignPath Foundation se está incorporando ([firma de código en Windows](/es/reference/code-signing/)). Hasta que una versión incluya esa firma, Windows SmartScreen puede advertir que el instalador no está firmado. Elige **Más información → Ejecutar de todas formas** después de confirmar que lo descargaste de la página de versiones.

El instalador Windows resume el uso diario anónimo, enlaza la [privacidad](/es/reference/code-signing/#privacy) y muestra marcada **Enviar estadísticas anónimas de uso**. Desmárcala para guardar el rechazo al primer arranque de cada cuenta, antes del proxy. Es de todo el equipo, también en despliegues de administrador. Para instalación silenciosa:

```powershell
msiexec /i OpenCodex-<version>-windows-x64.msi /qn OCX_TELEMETRY_CHOICE=optout
```

Requiere administrador. Solo `send` conserva la opción; `optout`, sin distinguir mayúsculas, y otros valores como `off` o `0` la desactivan. Pasar `OCX_TELEMETRY_CHOICE` registra una decisión nueva: repetirlo en cada actualización vuelve a aplicar el rechazo sobre una decisión posterior del dashboard. La casilla marcada no inicia envíos ni reactiva una cuenta que los rechazó: aún exige el aviso. Actualizaciones internas, modo `/qr` y mantenimiento conservan la elección. Un instalador posterior sin cambiar la casilla no la reaplica sobre el dashboard. Un servicio puede iniciar sin Desktop; una decisión nueva lo alcanza al abrir la aplicación. Usa `ocx telemetry disable` para detener el envío de inmediato.

### Linux

Descarga `OpenCodex-<version>-linux-x86_64.AppImage` o `OpenCodex-<version>-linux-amd64.deb` desde la página de versiones.

Para AppImage:

```bash
chmod +x OpenCodex-<version>-linux-x86_64.AppImage
./OpenCodex-<version>-linux-x86_64.AppImage
```

Para distribuciones basadas en Debian:

```bash
sudo apt install ./OpenCodex-<version>-linux-amd64.deb
```

El icono de la bandeja requiere un entorno de escritorio compatible con AppIndicator.

<a id="first-launch"></a>

## Primer inicio

La aplicación ejecuta `ocx resolve --json` con su CLI incluida y se conecta al proxy local si ya hay uno accesible. Solo inicia su propio entorno de ejecución cuando la CLI confirma que no existe otro; un resultado incierto se muestra como un fallo de inicio. Después abre el dashboard en su vista web, usando la dirección de bucle local encontrada. Si se inicia oculta en la bandeja al abrir sesión, conserva la página ligera de arranque y carga el dashboard cuando lo abres desde la bandeja o vuelves a iniciar la aplicación.

Usa **Open dashboard** (abrir dashboard) u **Open in browser** (abrir en el navegador) en la bandeja para alternar entre el dashboard integrado y tu navegador habitual. La bandeja también permite buscar actualizaciones.

En Windows, aceptar **Take over** (tomar el control) permite hasta 90 segundos para detener de forma segura el entorno de ejecución existente, transferir su control e iniciar el que incluye la aplicación. El tiempo que tardes en decidir no cuenta para ese límite. Mantén la aplicación abierta mientras termina; si falla, usa **Retry** (reintentar) para volver a buscar el entorno de ejecución actual.

En macOS, cerrar el dashboard mantiene la aplicación en la barra de menús. Elige **Open Dashboard** en la barra de menús o vuelve a abrir OpenCodex desde Finder para recuperar el dashboard sin reiniciar el proxy. Activa **Hide Dock icon** en el mismo menú si quieres ocultar el icono del Dock incluso con el dashboard abierto.

En Windows, **Start at Login** (iniciar al abrir sesión) registra la ruta del ejecutable entre comillas para el usuario actual, incluidas las instalaciones en `Program Files`. Los registros habilitados se actualizan una vez al iniciar la aplicación. Las entradas que hayas deshabilitado desde la bandeja o el Administrador de tareas permanecen deshabilitadas.

<a id="using-the-ocx-cli-with-the-desktop-app"></a>

## Usar la CLI ocx con Desktop

Las instalaciones estables de macOS, Windows y del paquete deb de Linux configuran automáticamente el comando `ocx` incluido para las terminales nuevas al iniciar Desktop. Abre **Comando de terminal**, junto a **Actualización de Desktop** en la barra lateral del dashboard, o **Terminal command…** en la bandeja, para desactivarlo, repararlo o quitarlo. Desactivar **Usar el comando ocx de Desktop en las terminales nuevas** elimina la configuración administrada. **Quitar comando de terminal** también conserva esa opción desactivada para los próximos inicios. AppImage y los inicios en desarrollo no realizan esta configuración.

macOS y Linux usan un shim en `~/.opencodex-desktop/bin`, el archivo auxiliar compartido `path.sh` y bloques administrados en los archivos de inicio de zsh, bash y fish. Desktop registra la propiedad y los datos de recuperación en `~/.opencodex-desktop/cli.json`; borrar ese registro no elimina el comando ni sus bloques de shell. El archivo `/usr/bin/ocx` del paquete deb no cambia. Windows añade el directorio de instalación al principio del `Path` del usuario y conserva las demás entradas. Un comando del `Path` del sistema puede seguir teniendo prioridad; Desktop informa de ese conflicto como configuración parcial y no modifica el `Path` del sistema.

Después de habilitar o reparar el comando, abre una terminal nueva. Comprueba `type -a ocx` en macOS/Linux, o `Get-Command ocx -All` y `where.exe ocx` en Windows. Las terminales ya abiertas, los alias, las rutas absolutas y los cambios posteriores de PATH todavía pueden seleccionar otro ejecutable. La configuración persiste después de cerrar Desktop. Si falta el paquete de la aplicación, el shim POSIX falla con instrucciones para repararlo o quitarlo, en lugar de seleccionar otro `ocx` sin avisar.

En POSIX, el shim conserva las opciones de Anthropic exportadas por la shell cuando dispone de las herramientas de verificación del inicio. Si esa verificación falla, o si se ejecuta directamente en Windows, la CLI incluida sigue eliminando las opciones de entorno de Anthropic que no sean de confianza.

En macOS, Linux y Windows, `ocx status` y `ocx doctor` identifican OpenCodex Desktop cuando verifican que la aplicación ejecuta su proxy incluido, incluso si no existe un registro de propiedad. `ocx status` muestra `Runtime supervisor: OpenCodex Desktop`; ninguno de los dos comandos recomienda reparar un servicio de CLI para ese entorno. En macOS y Linux, activa **Start at Login** en el menú de OpenCodex en lugar de instalar un servicio en segundo plano. La protección del inicio solo reconoce a la aplicación cuando verifica su registro de inicio de sesión; si no puede verificarlo, sigue las indicaciones de Desktop que muestra el estado.

La página de inicio muestra entonces **En ejecución · Inicio de sesión no verificado** en la fila de Desktop. En macOS, **Start at Login** solo aparece marcado cuando se puede verificar ese mismo registro. En caso contrario, queda sin marcar y explica la causa:

- **disabled by macOS** abre Configuración del Sistema → General → Ítems de inicio y extensiones, donde puedes permitir que OpenCodex se abra al iniciar sesión.
- **another OpenCodex copy** indica que el registro pertenece a otra copia de la aplicación; desactívalo desde esa copia.
- **registered app is missing** indica que la aplicación registrada ya no existe; elimina `~/Library/LaunchAgents/OpenCodex.plist` y vuelve a activar la opción.
- **status unknown** indica que no se pudo leer el registro.

Mientras la aplicación ejecute el proxy, el instalador del servicio en segundo plano permanece deshabilitado en la página de inicio. Para usar ese servicio, cierra OpenCodex y ejecuta `ocx service install` en una terminal. El shim de inicio de Codex sí se puede instalar desde esa página.

Si al iniciar Codex no hay un proxy, la CLI incluida espera a que Desktop lo recupere cuando puede verificar esa recuperación de forma independiente, incluso sin una declaración de propiedad registrada. Si la instancia de Desktop correspondiente ha detenido su proxy, o no se puede verificar su recuperación, informa de un error. Hay una excepción: en una plataforma sin verificación del ejecutable activo, si existe una declaración de propiedad y la aplicación sigue abierta, conserva la espera con límite de tiempo que ya utilizaba. Un nombre de proceso o un archivo localizador por sí solos no bloquean el inicio normal de la CLI. En macOS, el shim abre OpenCodex si estaba cerrado y su propiedad registrada coincide con un registro válido de **Start at Login**. La reapertura automática usa la ruta de la aplicación de ese registro y comprueba que su ejecutable principal coincida con el ejecutable de Desktop registrado. Si el registro falta, está desactualizado o es incoherente, abre OpenCodex manualmente; no se elige otra copia con el mismo identificador como alternativa. Si el shim muestra "activation not confirmed", añade `. ~/.opencodex/codex-shell-env.sh` al archivo de inicio de tu shell después de las demás opciones de PATH.

La verificación de recuperación abarca la CLI incluida correspondiente en macOS/Linux y la instalación Debian protegida del sistema. Un shim antiguo creado por npm puede seguir apuntando a una instalación separada de Bun/CLI y omitir la transferencia al comando de terminal de Desktop. Ese punto de entrada no puede verificar una instancia de Desktop en macOS o Windows, ni siquiera una copia oficial firmada, ni una copia arbitraria de Linux instalada por el usuario. Vuelve a crear el shim desde la página de inicio de Desktop o ejecuta su CLI incluida. Windows todavía no puede establecer la identidad del ejecutable activo que exige esta prueba de recuperación. Identificar un proceso de Desktop correspondiente en ejecución no demuestra que pueda recuperar el proxy: sin una declaración de propiedad registrada, la CLI informa de un error en lugar de iniciar su propio proxy, aunque las firmas de los archivos en disco sean válidas. Si existe esa declaración y la aplicación sigue abierta, conserva la espera con límite de tiempo para que Desktop recupere su proxy.

La CLI incluida está en `/Applications/OpenCodex.app/Contents/MacOS/ocx` en macOS y en `/usr/bin/ocx` para el paquete deb de Linux. Ejecuta ese archivo con `status` para comprobar el proxy de la aplicación. Windows verifica la supervisión activa cuando el proceso hijo del proxy ya está en ejecución, pero allí **Start at Login** permanece sin verificar y Desktop no se considera una protección del inicio.

Mientras la CLI detecte que Desktop supervisa el proxy, `ocx service install`, `repair`, `start` y `restart` se rechazan antes de modificar el servicio, incluso sin propiedad registrada o sin un inicio de sesión verificado. Cierra OpenCodex y ejecuta `ocx service install` para transferir la gestión del inicio a la CLI. Un `ocx start` duplicado identifica a Desktop como supervisor.

Usa **Check for Updates…** en la bandeja para actualizar la aplicación. La CLI compilada incluida informa `installer: "standalone"` y `reason: "standalone_install"` mediante `ocx system update check`, con `canUpdate: false` e instrucciones para usar las actualizaciones de Desktop. `ocx update` rechaza reemplazar el paquete mientras Desktop supervise el proxy, incluso si se trata de otra instalación de npm/Bun; cierra OpenCodex antes de actualizar esa instalación. Si se acepta `ocx restart`, informa de que Desktop iniciará el reemplazo y espera a que esté disponible. Una CLI más reciente del PATH no puede usar `ocx restart` para reemplazar el proxy de la aplicación por su propio entorno de ejecución.

El comando de terminal `ocx stop` detiene el proxy, pero Desktop puede volver a iniciarlo tras una espera breve. Usa **Stop proxy** o **Quit** en la bandeja para mantenerlo detenido. La salida habitual de `stop` recuerda esto por stderr; `ocx stop --json` omite tanto la comprobación de supervisión como ese aviso.

Estas protecciones son avisos preventivos de las CLI y los entornos de ejecución actuales; las versiones anteriores pueden carecer de ellos. Una comprobación que detecte Desktop pero no termine de verificarlo también bloquea la operación. Una vez bloqueada, otra comprobación inconclusa no elimina el bloqueo: es necesario confirmar que Desktop ya no supervisa el proxy. Si nunca se detectó Desktop, una comprobación inconclusa o incompatible mantiene el comportamiento previo del comando. Las protecciones basadas en la propiedad registrada se aplican de forma independiente.

<a id="startup-safety-on-macos-and-linux"></a>

## Protección del inicio en macOS y Linux

La protección del inicio reconoce **Aplicación de escritorio** cuando un diagnóstico reciente verifica que la aplicación supervisa su proxy incluido y confirma el registro de **Start at Login** de esa misma aplicación. La propiedad registrada se conserva por separado; detectar supervisión no crea una declaración de propiedad.

En Linux, el componente de inicio automático escribe la entrada en `~/.config/autostart/OpenCodex.desktop`, incluso si se definió `$XDG_CONFIG_HOME`. La protección del inicio lee esa entrada y el identificador de instalación bajo `~/.config`. Si `$XDG_CONFIG_HOME` apunta a otro lugar, la sesión busca un directorio distinto de inicio automático; por eso no se reconoce esa entrada como protección de reinicio.

La entrada solo cuenta si no tiene `Hidden=true` ni `X-GNOME-Autostart-enabled=false`, y tampoco condiciones `OnlyShowIn`, `NotShowIn` o `TryExec`. Su campo `Exec` debe contener una ruta absoluta a `opencodex-desktop` sin comillas, espacios, escapes ni códigos de campo, seguida exactamente por `--autostart`. El ejecutable resuelto debe seguir llamándose `opencodex-desktop` y tener el `ocx` incluido a su lado. La protección del inicio lee dos veces toda la cadena de evidencias y solo reconoce la protección cuando ambas lecturas coinciden.

Las instalaciones AppImage no reciben protección Desktop verificada: el inicio automático registra la ruta del archivo AppImage externo, mientras el proceso de Desktop se ejecuta dentro de su punto de montaje. Esa relación no se puede verificar y no se reconoce como protección.

Una comprobación ausente o desactualizada no acredita protección de reinicio. Si Desktop posee o supervisa el proxy, se muestra una nota informativa y se pide comprobar **Start at Login** en el menú. La instalación o reparación del servicio permanece deshabilitada mientras exista esa propiedad. El lanzador Codex sí puede instalarse con diagnósticos recientes, pero no si están desactualizados. En Linux sin bandeja, inspecciona `~/.config/autostart/OpenCodex.desktop` y las condiciones anteriores. `ocx restore` permite deshacer el enrutamiento de Codex.

Las actualizaciones normales de Desktop reemplazan la CLI incluida por la versión con la comprobación de inicio corregida. No necesitas conservar un parche local entre actualizaciones.

## Zoom

En macOS y Linux, Cmd (macOS) o Ctrl (Linux) con `+`, `-` y `0`, o Ctrl con la rueda del ratón, cambia el zoom entre el 50 % y el 300 % en pasos del 10 %. `0` vuelve al 100 %. La barra lateral muestra ese mismo nivel junto al selector de tema: `-`, el porcentaje actual y `+`. Pulsar el porcentaje restablece el 100 %. El nivel se guarda y se vuelve a aplicar al iniciar la aplicación.

El dashboard procede del proxy al que se conecta la aplicación. Si ese proxy es antiguo, conserva el comportamiento anterior (pasos del 20 %, sin guardar el nivel ni mostrar controles en la barra lateral) hasta que se actualice el proxy. Windows usa el zoom propio del motor del navegador, que no se guarda.

<a id="keeping-the-proxy-running"></a>

## Mantener el proxy en ejecución

La aplicación mantiene en ejecución el proxy que inició. Si ese proxy se reinicia a sí mismo —después de **Conectar como Child**, de reiniciar la memoria desde el dashboard o de desconectar un Child— la aplicación inicia el nuevo proxy en el mismo puerto y recarga el dashboard abierto. Suele tardar alrededor de un segundo, o algunos segundos si ya se había reiniciado en los dos minutos anteriores. Así, **Stop proxy** sigue alcanzando al proxy y **Quit** también lo termina.

Si el proxy termina sin que se le haya pedido (por un fallo o por `ocx stop` desde una terminal), la aplicación vuelve a iniciarlo tras una espera que aumenta de 3 a 30 segundos mientras sigan los fallos. Si deja de responder en su puerto, la aplicación lo detecta en unos 15 segundos y se recupera del mismo modo. Para un proxy que no inició ella (por ejemplo, un servicio en segundo plano o uno iniciado manualmente), primero espera aproximadamente un minuto a que vuelva.

Durante la recuperación, la aplicación no detiene ni reemplaza un proxy que otro proceso ya ejecute en ese puerto: se conecta a él sin pedir tomar su control. Esto incluye el proxy de un Child que un servicio haya reiniciado después de **Conectar como Child**; la aplicación se conecta y muestra el dashboard del Child. Si el puerto lo ocupa algo que no puede utilizar, como un proxy vinculado a otra dirección distinta de `127.0.0.1`, deja de reintentar y espera a que eso cambie. Si la recuperación termina mientras está abierta la página de actualización, esa página permanece visible.

**Stop proxy** y **Quit** en la bandeja mantienen el proxy detenido. El botón **Detener** del dashboard no detiene un proxy ejecutado por la aplicación, porque esta volvería a iniciarlo: muestra la explicación y no cambia nada. Las decisiones y sus motivos se registran en `runtime-supervisor.log`, dentro del directorio de registros de la aplicación (`~/Library/Logs/com.opencodex.desktop` en macOS).

<a id="usage-in-the-tray"></a>

## Uso en la bandeja

En macOS y Windows, pulsa el icono de la bandeja para abrir una ventana compacta de uso. **Show usage** también la abre, incluidos los escritorios Linux cuya bandeja no transmite los clics. En Linux, el dashboard se abre al iniciar, incluso cuando el entorno de escritorio no muestra un icono de bandeja.

La ventana muestra los totales de hoy y de 30 días, el gráfico de uso configurado, una lista compacta de modelos y los límites por proveedor o cuenta. Junto a las barras aparecen las cuentas regresivas de restablecimiento de cuota; pasa el puntero para ver la hora exacta. Las opciones de **Barra de menús y widget** controlan las secciones y el gráfico visibles. Los proveedores ocultos se excluyen del título, los totales, las cuotas y el gráfico.

El gráfico incluye la actividad del intervalo actual. Un indicador de datos parciales significa que algunos datos no se pueden atribuir con fiabilidad. La ausencia de mediciones no se representa como uso cero. En Windows y Linux, desplázate dentro de la ventana para llegar a Actualizar y Dashboard al final de una lista larga de cuentas.

En macOS, la ventana usa controles nativos SwiftUI y un panel AppKit desplazable. Se usa Liquid Glass de Apple en macOS 26 o posterior; los sistemas anteriores usan el material nativo de los paneles emergentes. El encabezado y los botones Actualizar y Dashboard permanecen visibles al desplazarse por listas largas de cuentas. También puedes abrir la ventana con **View → Show Usage** (Comando-Mayús-U). Pulsa Escape o haz clic fuera para cerrarla.

El menú de la bandeja muestra las solicitudes y los tokens de hoy, con el costo estimado si está habilitado. Usa el mismo día local que el widget. Elige **Refresh now** para actualizar inmediatamente; la aplicación también actualiza los datos cada 60 segundos. Las preferencias de visualización están en **Barra de menús y widget** del dashboard. Desactivar **Hoy** oculta el resumen y desactivar **Costo** quita el costo del resumen.

El uso no disponible o expresamente no medido se muestra como `—`, en lugar de como un cero medido. Elegir el encabezado de solo icono elimina el contador anterior. Las abreviaturas conservan los ceros enteros: diez millones de tokens son `10M`, no `1M`.

<a id="updates"></a>

## Actualizaciones

Elige **Check for Updates…** en la bandeja para buscar actualizaciones inmediatamente. Las versiones publicadas también las buscan después del inicio y cada seis horas.

Cuando el actualizador de Tauri encuentra una versión más reciente, aparece un punto azul en el icono de la barra de menús de macOS o en la bandeja de Windows/Linux, cuando esta está disponible. El dashboard integrado muestra la misma señal de actualización de Desktop. Un navegador conectado al mismo proxy sigue mostrando el estado de actualización del paquete del proxy. Si la aplicación deja de informar durante unos tres minutos, el indicador integrado pasa a estado desconocido hasta que se reconecta. El punto indica disponibilidad; la instalación sigue requiriendo una acción explícita.

En Desktop, pulsa el botón de actualización del dashboard para abrir la página de actualización de la aplicación. Allí puedes buscar de nuevo, instalar una actualización firmada pendiente o volver al dashboard. La misma instalación está disponible desde la bandeja. Si falla, la actualización sigue disponible para reintentar. La aplicación también recupera el proxy que detuvo para instalarla, de modo que Codex no se quede sin proxy por una actualización fallida. Esta página funciona también en Linux sin icono de bandeja. El dashboard de un navegador normal administra, en cambio, la instalación del paquete de ese proxy.

Si el runtime no se detiene, la bandeja y la página de actualización muestran un motivo fijo en lugar de diagnósticos sin procesar. Los motivos reconocidos son: Windows denegó detener el servicio (ejecuta `ocx stop` desde una terminal con privilegios elevados), el presupuesto de parada segura era demasiado pequeño (reintenta `ocx stop` desde una terminal), un contenedor del servicio iniciado fuera del servicio, un estado del servicio ilegible u otro programa que ocupa el puerto del runtime. Cualquier otro fallo informa «el runtime no se detuvo» sin detalles sin procesar. Una limpieza pendiente del historial de Codex, por ejemplo con Codex abierto, no bloquea la instalación una vez que el runtime ha terminado y su puerto está cerrado. Si un contenedor del servicio se inició fuera del servicio, termínalo primero. Después, en una sesión con icono en la bandeja, elige **Stop proxy** en el menú de la bandeja y selecciona **Install update** de nuevo; un simple reintento puede encontrar el runtime que la aplicación ya volvió a iniciar. Sin icono en la bandeja no hay control para detenerlo: usa el comando de terminal descrito más abajo para terminar la actualización sin la ventana de la aplicación. Si termina con 0, completa cualquier reinicio de Windows que solicite y luego cierra y vuelve a abrir la aplicación de escritorio para cargar la versión actualizada. Si termina con 2, sigue la acción de recuperación que indique y comprueba la versión en ejecución con `ocx status`; cuando la recuperación funcione, cierra y vuelve a abrir la aplicación. Las instalaciones AppImage no tienen la ruta `ocx update --desktop`; usa solo el actualizador de la propia aplicación.

Antes de instalar, las actualizaciones se verifican con la clave pública del actualizador firmado del proyecto. En macOS, las actualizaciones desde la aplicación descargan `OpenCodex-<version>-macos.app.tar.gz`; el DMG se usa para la primera instalación. El manifiesto de publicación solo se genera cuando está configurado el secreto de la clave del actualizador y exige entonces que las cuatro plataformas tengan firma.

También puedes actualizar sin la ventana de la aplicación, por ejemplo por SSH, con el propio `ocx` de la instalación y la cuenta que ejecuta OpenCodex:

- Windows, desde una terminal con privilegios elevados: `"C:\Program Files\OpenCodex\ocx.exe" update --desktop`
  (ajusta la carpeta si instalaste en otra ubicación);
- macOS: `/Applications/OpenCodex.app/Contents/MacOS/ocx update --desktop`;
- Linux, paquete Debian, como root o con `sudo` no interactivo permitido: `/usr/bin/ocx update --desktop`.

Un servicio, una tarea programada como SYSTEM u otra cuenta usan su propio directorio de OpenCodex, no encuentran este proxy y lo dejan con la versión anterior. El comando comprueba la misma versión publicada que la bandeja, verifica el paquete con la misma clave del actualizador y su SHA-256 publicado, lo rechaza ante cualquier discrepancia y lo instala: sin interfaz en Windows, intercambiando el paquete de la aplicación en un solo paso en macOS y mediante `dpkg` en Linux. Después reinicia el proxy que sigue ejecutando la versión anterior, mediante Desktop, el servicio en segundo plano o el propio proxy, para que responda la nueva. `--check` solo informa lo publicado, lo que está en ejecución y si esta cuenta puede instalar, y `--json` emite un resultado legible por máquinas. El código de salida 0 significa completado o ya actualizado; 1, que no se instaló nada; 2, que la actualización está instalada pero el proxy anterior sigue en ejecución (o Windows debe reiniciarse antes); 3, que el resultado necesita revisión (un instalador que no terminó a tiempo o una actualización interrumpida); 77, que esta cuenta no tiene permisos para instalar. Nunca se detiene un proxy iniciado desde otra instalación; el mensaje lo nombra e indica cómo reiniciarlo. La aplicación de la bandeja sigue ejecutando su versión anterior hasta que la cierres y la vuelvas a abrir. Un AppImage solo lo actualiza el actualizador de la propia aplicación. Si instalaste un MSI a mano, `ocx status` ejecutado con el `ocx` de la instalación indica que la versión instalada es más reciente que el proxy en ejecución y muestra el comando que lleva ese proxy a la versión de la aplicación. La aplicación de escritorio no se conecta a un proxy de otra versión: se detiene en el paso **Attaching**, muestra ambas versiones y ese mismo comando. Ejecútalo y elige **Retry**.

### Cuando la aplicación y el proxy ejecutan versiones distintas

La aplicación de escritorio no se conecta a un proxy que ejecuta una versión de OpenCodex distinta de
la que incluye, porque su panel controlaría entonces un runtime para el que no se compiló. En su
lugar, la página de inicio se detiene en **Attaching**, muestra ambas versiones y nombra el comando
que corrige este equipo. Ejecútalo (los comandos de Windows están escritos para PowerShell) y elige **Retry**:

- **En Windows, el proxy es más antiguo y es un servicio en segundo plano que ejecuta el paquete
  `opencodex` instalado por separado**: `& '<install folder>\ocx.exe' service install` traslada el servicio
  al runtime de la propia aplicación (ver más abajo), de modo que las siguientes actualizaciones de la
  aplicación también lo actualizan.
- **En otros sistemas, o para un servicio nativo (WinSW), el proxy es más antiguo y se ejecuta desde el
  paquete `opencodex`**: `opencodex update --yes --json --version <app version>`. Salvo que su resultado
  JSON muestre a la vez `"applied":true` y `"healthy":true`, ejecuta `opencodex service restart`. En
  macOS y Linux ambos comandos empiezan por `OCX_NO_DESKTOP_HANDOFF=1`, para que ellos y la
  actualización del servicio que ejecuta la actualización se queden en el paquete y no pasen al `ocx`
  de la aplicación.

  Tomar el control del proxy desde la aplicación no lo resuelve de forma duradera en ninguno de los dos
  casos, porque el servicio lo vuelve a iniciar en el siguiente inicio de sesión.
- **El proxy es más antiguo y es un servicio en segundo plano que ya ejecuta el `ocx` incluido en la
  aplicación**: `& '<install folder>\ocx.exe' service restart` (en macOS y Linux, la ruta del `ocx` incluido).
- **El proxy es más antiguo y ningún servicio lo gestiona**: `& '<install folder>\ocx.exe' stop`; después
  la aplicación inicia su propio proxy.
- **El proxy es más antiguo y lo inició otra OpenCodex Desktop de esta instalación que sigue abierta**:
  elige **Quit** en el menú de la bandeja de esa aplicación, lo que también detiene su proxy. Detener
  solo el proxy no basta, porque esa aplicación lo vuelve a iniciar.
- **El proxy es más reciente que la aplicación**: actualiza la aplicación con **Check for Updates…** en
  el menú de la bandeja (en Windows también `ocx.exe update --desktop` desde una terminal con
  privilegios elevados).

Cuando la aplicación no puede saber quién ejecuta o supervisa el proxy, o ningún comando que pudiera
nombrar funcionaría (por ejemplo, porque lo supervisa la aplicación de otra instalación), sigue
conectándose como antes y muestra el aviso de versión en los detalles de inicio. Siempre se conecta a
un proxy compartido con un Home de Remote Link (el runtime cliente de un Child).

### El servicio en segundo plano usa el runtime de la aplicación en Windows

`ocx service install`, `ocx service repair`, `ocx service restart` y la actualización del
servicio tras `ocx update` pueden seleccionar una instalación compatible de Desktop para el
Programador de tareas. La aplicación detiene el servicio antes de instalar una actualización
y lo vuelve a iniciar cuando se abre de nuevo.

Para un usuario estándar que ejecuta el comando sin elevación, la búsqueda consulta
primero el registro del equipo y después el del usuario. La ruta de Desktop debe superar
las comprobaciones de propiedad y permisos de escritura, que admiten al usuario actual y a
las cuentas del sistema. Si esta vía selecciona Desktop con un runtime de respaldo, el
servicio usa el runtime del paquete cuando el `ocx.exe` de la aplicación no está disponible
durante unos dos minutos o se cierra repetidamente al iniciarse.

Con un administrador elevado, un administrador con un token filtrado o un token cuyos
privilegios no se pueden verificar, la búsqueda solo considera una instalación de Desktop
para todo el equipo. Sus directorios y ejecutables deben superar las comprobaciones de
propiedad y escritura del equipo, incluidos los permisos de creación en la raíz de la
unidad. El servicio ejecuta el Desktop seleccionado de esta forma sin un runtime de
respaldo. Si ese Desktop no supera la comprobación previa, el comando informa del error.

Si ninguna instalación de Desktop cumple los requisitos, el servicio usa la instalación
desde la que ejecutaste el comando. Incluso con una configuración habitual de la unidad
del sistema, el servicio puede conservar el runtime del paquete si la raíz permite a los
usuarios estándar crear entradas. Para seleccionar Desktop explícitamente, ejecuta el
comando de servicio directamente con el `ocx.exe` de la instalación de Desktop.

Define `OCX_NO_DESKTOP_HANDOFF=1` para omitir la búsqueda de Desktop o
`OPENCODEX_BUN_PATH` para elegir un runtime explícitamente. Un servicio nativo WinSW
y el shim de inicio automático de Codex conservan su selección habitual de runtime.

En macOS, `/Applications/OpenCodex.app/Contents/MacOS/ocx update --desktop` hace lo mismo intercambiando el paquete de la aplicación; en Linux, `/usr/bin/ocx update --desktop` instala el paquete Debian como root o mediante `sudo` no interactivo y reinicia el proxy (systemd reinicia un servicio en segundo plano gestionado con la nueva versión). Si sale con 3 y `recovery-required`, una actualización anterior de macOS se interrumpió de un modo que no pudo terminar ni deshacer por sí misma: el mensaje nombra la carpeta oculta `.ocx-desktop-update-*` junto a la aplicación, que contiene el otro paquete. La salida 77 significa que la cuenta no puede instalar (sin escritura en la aplicación en macOS, o sin root ni `sudo -n` en Linux).

## Widget

La aplicación macOS incluye la extensión WidgetKit de OpenCodex. Consulta la [guía de la aplicación de barra de menús de macOS](/es/guides/macos-menu-bar/) para configurar el widget y conocer los detalles de las instantáneas locales.

<a id="uninstall"></a>

## Desinstalar

Antes de desinstalar una versión de Desktop compatible, abre **Comando de terminal** en el dashboard o **Terminal command…** en la bandeja y elige **Quitar comando de terminal**. Desktop solo elimina su configuración administrada que no haya sido modificada. Los bloques o archivos modificados se conservan y se notifican; resuelve esos problemas antes de borrar la aplicación. Desinstalar directamente no garantiza que se limpien los archivos de shell o el `Path` del usuario.

En macOS, arrastra `OpenCodex.app` desde Aplicaciones a la Papelera. En Windows, quita OpenCodex desde **Aplicaciones instaladas**. En sistemas Linux basados en Debian, ejecuta:

```bash
sudo apt remove opencodex
```

Para AppImage, elimina el archivo descargado.

Si no se puede leer la configuración guardada de la barra de menús, se rechazan las ediciones parciales para conservar el archivo. Restáuralo o restablece expresamente la configuración del complemento antes de editar de nuevo.


La comprobación de Arranque solo marca completo el inicio automático si verifica registro y proxy servido por Desktop. Un registro ausente, obsoleto, Linux con XDG distinto o AppImage no reciben protección comprobada. Revisa el menú de Desktop o `~/.config/autostart/OpenCodex.desktop` sin bandeja. Mientras Desktop supervise, no se instala/repara un servicio; el shim puede instalarse con diagnósticos recientes y `ocx restore` sigue disponible. La palanca de parada del dashboard no detiene un proxy de Desktop: informa y no cambia nada; usa **Detener proxy** o **Salir** en la bandeja.

Antes de desinstalar, quita el comando de terminal. En macOS/Linux un registro Desktop habilitado con ejecutable ausente bloquea launchers npm/pnpm, sin fallback silencioso. `OCX_NO_DESKTOP_HANDOFF=1` permite una invocación explícita del paquete sin reparar registro, shim o PATH.

Para un despliegue sin interfaz, `OCX_TELEMETRY_CHOICE=optout` registra la exclusión para todo el equipo. Consulta arriba cuándo una nueva instalación vuelve a aplicar esa decisión.

Para los permisos de actualización en Windows, la reparación sin supervisión y las advertencias de PATH, consulta [solución de problemas de actualización](/es/troubleshooting/update-failed/).
