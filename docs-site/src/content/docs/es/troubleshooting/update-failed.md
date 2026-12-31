---
title: "Fallo de actualización en Windows"
description: "En qué estado se encuentra una instalación de OpenCodex después de que la actualización ocx falle durante el paso de instalación de npm, cómo finalizar la actualización de forma segura y qué carpetas sobrantes puede eliminar."
---

Esta página es para una actualización del panel de control o `ocx update` que se detiene parcialmente, con mayor frecuencia en Windows, con un resultado como este (informado como el problema [#5624](https://github.com/lidge-jun/opencodex/issues/5624)):

```text
update command failed (1)
exit 1 · code: ENOTDIR · syscall: mkdir
```

y, después, una carpeta junto al paquete que no se puede eliminar porque `bunx.exe` está en uso (`EPERM`).

<a id="what-state-you-are-in"></a>

## En qué estado estás

En una instalación con npm, el actualizador descarga y verifica la nueva versión en una carpeta de preparación separada mientras el proxy sigue funcionando. Si algo falla en ese paso, el proxy no se detiene. Solo una versión verificada sustituye a la anterior, después de detener el proxy. Si entretanto cambia la versión del registro o el paquete instalado, el actualizador prepara la descarga de nuevo, como máximo dos veces.

Las instalaciones con Bun y pnpm detienen el proxy antes de instalar. Si falla un paso después de detenerlo, la versión anterior sigue instalada o se restaura cuando es posible. Antes de salir, el actualizador reinicia el servicio o proxy anterior cuando las comprobaciones de propiedad y del directorio del servicio autorizan la recuperación.

Si la terminal indica que no se restauró tu configuración anterior a la actualización, no vuelvas a intentarlo ni reinstales todavía. Sigue primero los pasos de [Si una actualización no pudo restaurar tu configuración](#if-an-update-could-not-put-your-settings-back).

Si la comprobación inicial del directorio del servicio no es concluyente, por ejemplo porque falta Bun o falla la consulta del servicio, el actualizador puede sustituir un paquete inactivo sin detener ni reiniciar el proxy. Una actualización correcta de solo paquete indica que hace falta reiniciar manualmente y explica que no pudo verificarse la propiedad del servicio. Revisa `ocx service status` y la instalación registrada antes de reiniciar. Los cambios de autoridad, una propiedad persistente del entorno desconocida, la supervisión de Desktop, un proceso activo del paquete o un recibo de cierre sin resolver siguen bloqueando la sustitución del paquete; una comprobación inconclusa no autoriza a controlarlos.

Compruebe esto con:

```bash
ocx --version
ocx status
```

En instalaciones de Windows con npm o pnpm, el panel puede detener la actualización antes de reemplazar el paquete. El servicio puede informar que se denegó el acceso, que no se pudo leer su estado o el de un proceso, que no se pudo verificar el propietario del proceso de servicio o que faltó tiempo para confirmar la parada; el panel muestra ese motivo y su paso de recuperación: ejecuta `ocx stop` desde una terminal elevada si se denegó el acceso, finaliza solo el envoltorio `wscript.exe`/`cmd.exe` cuya línea de comandos nombra el script de servicio de este directorio si no se pudo verificar su propiedad (el mensaje de parada no indica un PID; revisa la columna de línea de comandos en el Administrador de tareas, o `Get-CimInstance Win32_Process` en PowerShell, antes de finalizarlo), consulta `ocx service status` y sigue el mensaje de parada si el estado es ilegible, o usa `ocx stop` con `--deadline-ms` y un plazo total mayor si faltó tiempo. Ejecútalo en la misma cuenta de Windows. Cuando confirme la parada, ejecuta `ocx update`. Consulta [Parada del servicio en Windows](/es/reference/cli/lifecycle/#detener-el-servicio-en-windows).

Si la parada falla cuando el proxy ya dejó de responder, el actualizador lo indica: el proxy está detenido y Codex puede seguir dirigido a él. En una instalación de servicio de Windows, cuando el campo `settlement` del informe de parada certifica propiedad verificada, administrador de servicios asentado, desmontaje certificado y endpoint muerto, el actualizador restaura el servicio anterior una vez y verifica un proxy sano con la versión instalada sin cambios; una recuperación fallida se informa sin iniciar un proxy directo de respaldo. En otro caso no vuelve a iniciar el proxy por su cuenta, porque un administrador de servicios todavía puede iniciarlo por sí mismo. Revisa `ocx status` primero: el servicio puede estar sirviendo ya tras un intento de recuperación. Si el proxy sigue caído, ejecuta `ocx service restart` (o `ocx start` si no hay servicio en segundo plano) para volver a atender solicitudes, o `ocx stop` para devolver Codex a su configuración nativa; después revisa `ocx status` y vuelve a intentar la actualización.
Mientras el panel siga mostrando que está actualizando o reiniciando, la actualización está en curso, aunque tarde mucho más de lo habitual. El panel no la termina, porque detener a medias la instalación del paquete o la reparación del servicio omitiría su recuperación. Déjala en marcha y no inicies otra actualización. También puede retenerla una solicitud de permisos de Windows sin responder, así que comprueba si hay alguna en el escritorio.
Para otros fallos, ejecuta `ocx update` en un terminal para ver los detalles. El panel oculta la salida original del instalador porque puede contener rutas locales.

Si una actualización con npm, pnpm o Bun necesita una lista de procesos actualizada para una tarea programada de Windows registrada, el límite habitual de cinco segundos puede ampliarse a diez si queda tiempo suficiente para detener la tarea y verificar el resultado. Si esa consulta termina sin una lista utilizable, se repite una vez mientras todavía quepa un límite completo de cinco segundos. La parada de una actualización dispone de 75 segundos, salvo que `OCX_STOP_DEADLINE_MS` esté definido. Al ejecutar `ocx stop` directamente, se mantienen el límite de cinco segundos, una sola consulta y 60 segundos.

Para finalizar la tarea programada se inicia PowerShell, que puede tardar en un PC muy ocupado. Durante una actualización, este paso puede usar hasta diez segundos de la misma manera. Al ejecutar `ocx stop` directamente, se mantienen dos segundos.

<a id="finish-the-update"></a>

## Finalizar la actualización

<a id="if-npm-staging-times-out"></a>

### Si la instalación npm de preparación agota el plazo

En Windows, la instalación npm de preparación de `ocx update` tiene un plazo de seis minutos (la
reconstrucción posterior de `bun` tiene dos minutos y la descarga alternativa del archivo mantiene
tres minutos). Si lo supera, informa `ETIMEDOUT`. El actualizador termina todo el árbol de
procesos del instalador y confirma su salida antes de retirar el directorio de preparación y
recuperar el servicio anterior. No sigue extrayendo archivos a un directorio eliminado después
de que comience la recuperación.

Si no puede confirmar la salida del instalador, la actualización falla y conserva ese directorio
y su marcador de propiedad. Antes de eliminarlo, confirma que ningún proceso del instalador ni
de OpenCodex se esté ejecutando desde él. Un directorio conservado no impide volver a actualizar.

Si la instalación supera repetidamente el plazo, comprueba la conexión con el registro y
reintenta `ocx update`. No hace falta ampliar el plazo para limpiar con seguridad una instalación
que lo agotó. La garantía de salida del árbol completo se aplica a las actualizaciones npm de
Windows. POSIX conserva su tratamiento anterior de plazos; allí sigue pendiente la limpieza
completa del árbol tras agotar el plazo.

<a id="retry-or-reinstall"></a>

### Reintentar o reinstalar

Omite estos pasos mientras OpenCodex informe de una restauración sin terminar de tu configuración. Consulta [Si una actualización no pudo restaurar tu configuración](#if-an-update-could-not-put-your-settings-back).

1. Cierre cualquier cosa que aún pueda ejecutar archivos OpenCodex: la aplicación Codex, los terminales que iniciaron `ocx` o `bunx` y la bandeja OpenCodex. Un `bun.exe` o `bunx.exe` en ejecución mantiene sus archivos bloqueados en Windows.
2. Vuelva a ejecutar `ocx update` desde una terminal.
3. Si falla de la misma manera, ejecute `ocx status` y deje que termine cualquier recuperación en progreso. Si el actualizador reinició el proxy, deténgalo a través de su propietario (`ocx stop`, su servicio o la aplicación de escritorio) y confirme que se ha detenido. Vuelva a instalar con el mismo administrador de paquetes que posee la instalación; para una instalación npm administrada por el servicio OpenCodex:

   ```bash
   ocx stop
   npm install -g --allow-scripts=bun @bitkyc08/opencodex@latest
   ocx service restart
   ```

   Reinicie a través del servicio propietario o la aplicación de escritorio después de que se complete la instalación; use `ocx start` cuando no se administre. Reemplace `latest` con `preview` si sigue el canal de vista previa.

<a id="if-ocx-is-missing-after-an-interrupted-update"></a>

## Si falta ocx tras una actualización interrumpida

Una actualización npm aparta la versión instalada y después coloca la nueva en su lugar. Si el equipo se apaga
entre esos dos pasos, el comando `ocx` desaparece.

Si es seguro, el servicio en segundo plano lo repara la próxima vez que arranca. Un servicio de una versión anterior lo aprende con
el siguiente `ocx service install` u `ocx service repair`. El servicio nativo opcional de Windows
(`ocx service install --native`) no lo repara.

En los demás casos, ejecuta el comando que la actualización mostró antes de reemplazar el paquete. Con la carpeta
predeterminada de OpenCodex es:

```bash
node ~/.opencodex/update/selector.mjs repair
```

En PowerShell en Windows:

```powershell
node "$HOME\.opencodex\update\selector.mjs" repair
```

Si es seguro, el comando vuelve a poner la versión anterior. Si se niega antes de mover nada, deja los paquetes sin
cambios e indica el motivo —por ejemplo, que OpenCodex podría seguir en ejecución— y el servicio en segundo plano sigue
detenido por el mismo motivo. Una reparación también puede fallar a mitad del proceso (por ejemplo, durante la
sincronización de directorios, la verificación o la actualización del registro de actualización), dejando una reparación
completada solo en parte en la que no se cambió nada *más*; inspecciona el estado indicado antes de volver a intentarlo.
Si el mensaje menciona una restauración sin terminar, continúa con
[Si una actualización no pudo restaurar tu configuración](#if-an-update-could-not-put-your-settings-back).

Si Node indica que no encuentra `selector.mjs`, el actualizador era demasiado antiguo para instalarlo o no pudo
escribirlo. Si el comando responde `There is no interrupted update to repair` aunque falte `ocx`, no tiene constancia de
ninguna actualización que pueda deshacer. En ambos casos sigue estos pasos, que no necesitan ese archivo ni `ocx`:

1. Asegúrate de que ya nada ejecute OpenCodex y de que no siga activo ningún proceso de actualización ni instalador de
   paquetes. Comprueba si hay un proceso independiente `__gui-update-worker` (que puede seguir ejecutándose después de
   cerrar el panel), `ocx update` o un instalador activo de `npm`, `pnpm` o `bun` (en Windows, también `powershell.exe`
   ejecutando `npm-install-job.ps1`), y espera a que termine cualquier actualizador o instalador activo antes de
   reinstalar. El paso 1 de [la sección siguiente](#if-an-update-could-not-put-your-settings-back) explica cómo detener
   el servicio y listar los procesos.
2. Revisa la carpeta `backups` en tu directorio de OpenCodex. Si puedes confirmar que `backups` no existe en absoluto
   (tu directorio de OpenCodex es legible y no contiene ninguna entrada `backups`, ni siquiera un enlace roto), no hay
   ninguna restauración sin terminar y puedes pasar al paso 3. Si `backups` no se puede abrir o leer, es un enlace roto o
   no puedes comprobar si existe, no instales nada todavía y sigue
   [la sección siguiente](#if-an-update-could-not-put-your-settings-back). En caso contrario, abre `backups` y mira
   `update-snapshot-fence.json` en cada carpeta `update-<id>`. Continúa solo si todas las carpetas están resueltas (o no
   hay carpetas `update-<id>`), es decir, si el archivo dice `"schema":1`, su `attemptId` es el `<id>` de la carpeta y
   `state` es `complete`, `creating` o `incomplete`. También está resuelta una carpeta que no contiene ni este archivo ni
   `update-snapshot-manifest.json`. En cualquier otro caso —también si no puedes leer un archivo—, no instales nada
   todavía y sigue [la sección siguiente](#if-an-update-could-not-put-your-settings-back) para inspeccionar todas las
   carpetas `update-<id>` antes de instalar o iniciar. No copies a mano archivos de estas carpetas.
3. Instala el paquete de nuevo con el mismo npm con el que se instaló antes. Si usas un gestor de versiones como nvm,
   cambia primero a esa versión de Node. `npm prefix -g` muestra la carpeta en la que instala npm. En otra carpeta, el
   servicio en segundo plano puede no encontrar el paquete.

   ```bash
   npm install -g --allow-scripts=bun @bitkyc08/opencodex@latest
   ```

   Si usas el canal preview, sustituye `latest` por `preview`. De lo contrario, obtendrás una versión anterior.

4. Si en el paso 1 desactivaste la tarea programada en Windows, actívala primero:

   ```bat
   schtasks /change /tn opencodex-proxy /enable
   ```

   Después inicia OpenCodex mediante su servicio, la aplicación de escritorio u `ocx start`.

<a id="if-an-update-could-not-put-your-settings-back"></a>

## Si una actualización no pudo restaurar tu configuración

Antes de sustituir una instalación npm de OpenCodex, `ocx update` guarda tu configuración y otros archivos de estado en una carpeta de instantánea. Si la versión nueva falla, el actualizador restaura primero esos archivos y después la versión anterior. Si el primer paso falla o se interrumpe, algunos archivos pueden ser anteriores a la actualización y otros posteriores. En ese caso, el actualizador no inicia nada y conserva aparte la versión anterior.

Hasta que resuelvas los archivos, OpenCodex rechaza `ocx update` y todos los comandos que inician o reinician el proxy. También se rechazan los servicios en segundo plano, la bandeja y los lanzadores de clientes. El mensaje indica la carpeta de la instantánea. `ocx status`, `ocx stop`, `ocx update --plan` y `ocx help` siguen funcionando. Reinstalar el paquete no elimina este estado.

La carpeta de la instantánea es `backups/update-<id>` en el directorio de OpenCodex (`%USERPROFILE%\.opencodex` en Windows, `~/.opencodex` en otros sistemas, o la carpeta indicada en `OPENCODEX_HOME`):

| Ruta en la carpeta de la instantánea | Contenido |
|---|---|
| `files/` | Tus archivos anteriores a la actualización |
| `live/` | Los archivos más recientes que la restauración ya había sustituido. No existe si no se sustituyó nada |
| `update-snapshot-manifest.json` | La lista de archivos guardados. `"present": false` marca un archivo que no existía antes de la actualización |
| `update-snapshot-receipt.json` | Lo que hizo la restauración. Se escribe después de todas las comprobaciones y antes del primer cambio, así que si falta, la restauración no cambió ningún archivo |
| `update-snapshot-fence.json` | El estado de la restauración. Si se rechazó o falló, `error` indica el motivo |

Ambas carpetas se dividen según el lugar al que pertenecen los archivos: `opencodex-home` es el directorio de OpenCodex, `codex-home` es el de Codex y `user-home` es tu carpeta de usuario. `roots` en el manifiesto indica la ruta exacta de cada uno. Los archivos pueden contener claves de API y otras credenciales, así que no los compartas ni los subas a ningún sitio.

Estos pasos no necesitan un comando `ocx` que funcione:

1. Detén todo lo que pueda iniciar OpenCodex y mantenlo detenido hasta el paso 6. La versión nueva se niega a iniciarse mientras la carpeta de la instantánea esté en `backups`, pero es posible que la versión anterior no tenga esta comprobación.

   **Espera antes a que termine el trabajo en curso.** Este paso finaliza todos los proxies de OpenCodex de tu cuenta, también los de otros directorios de OpenCodex, e interrumpe sus solicitudes. Desde fuera no se sabe con certeza qué directorio usa un proxy, y la instalación del paso 4 puede sustituir el paquete desde el que se ejecutan todos.

   **No detengas un proxy de la forma habitual.** `ocx stop`, la opción de detener de la bandeja, salir de la aplicación de escritorio, Ctrl+C en la terminal del proxy y un `kill` normal pueden hacer que cambie archivos que pertenecen a las versiones descritas más abajo, por ejemplo los de una conexión de Remote Link. Tampoco cierres la sesión ni reinicies el equipo antes del paso 6, porque el servicio puede volver a iniciarse cuando inicies sesión. Si ocurre de todos modos, repite el paso 1 antes de continuar.

   **En Windows, desactiva ahora la tarea programada**, si la usas. Su script puede volver a poner por sí solo la versión anterior cuando faltan archivos de la nueva, sin comprobar tu configuración:

   ```bat
   schtasks /change /tn opencodex-proxy /disable
   schtasks /end /tn opencodex-proxy
   ```

   **Muestra la lista de procesos.** No te guíes por el puerto, porque un proxy bloqueado tampoco responde. En macOS y Linux:

   ```bash
   ps axww -o pid,user,command | grep -Ei 'ocx|opencodex|src/cli(/index)?\.ts|__gui-update-worker' | grep -wE 'start|opencodex-desktop|__gui-update-worker|update|npm|pnpm|bun'
   ```

   En Windows, usa PowerShell abierto como administrador, porque otras terminales pueden no mostrar todas las líneas de comandos:

   ```powershell
   Get-CimInstance Win32_Process | Where-Object CommandLine -match 'ocx|opencodex|src[\\/]cli([\\/]index)?\.ts|__gui-update-worker|npm-install-job\.ps1' |
     Select-Object ProcessId, @{n='User';e={$o = Invoke-CimMethod -InputObject $_ -MethodName GetOwner; $o.Domain + '\' + $o.User}}, CommandLine |
     Format-List
   ```

   La lista muestra también el usuario de cada proceso. En lo que sigue, finaliza solo los procesos de la cuenta con la que usas OpenCodex, y uno que hayas iniciado para este directorio como otro usuario, por ejemplo con `sudo`. No toques nada más, tampoco un proceso sin nombre de usuario. Para finalizar un proceso, usa `kill -9 <pid>`, o `sudo kill -9 <pid>` si lo iniciaste con `sudo`. En Windows, usa `taskkill /f /pid <pid>` en el mismo PowerShell.

   **Espera a que terminen los procesos de actualización y los instaladores activos.** Si la lista muestra un proceso de actualización activo —como un `__gui-update-worker` independiente iniciado por el panel o un proceso `ocx update`— o un instalador de paquetes (`npm`, `pnpm`, `bun` o, en Windows, `powershell.exe` ejecutando `npm-install-job.ps1`), no lo finalices. Espera a que termine y vuelve a listar los procesos antes de continuar o reinstalar.

   **Finaliza la aplicación de escritorio**, si la lista contiene `opencodex-desktop`. De lo contrario, volvería a iniciar su proxy. Después, cierra la bandeja con `Exit Tray` y cierra los clientes que inicias mediante `ocx`, como `ocx codex` o Codex con el shim de OpenCodex.

   **Detén el servicio en segundo plano.** Esto es seguro para los archivos mencionados, porque un proxy que se ejecuta como servicio no los toca al detenerse. Si no usas uno de estos servicios, su comando indica que no existe. Puedes ignorarlo.

   | Servicio en segundo plano | Comandos |
   |---|---|
   | Windows, servicio nativo (terminal abierta como administrador) | `sc.exe stop opencodex-proxy-native` |
   | macOS | `launchctl bootout gui/$(id -u)/com.opencodex.proxy` y `launchctl bootout user/$(id -u)/com.opencodex.proxy` |
   | Linux | `systemctl --user stop opencodex-proxy` |

   **Muestra otra vez la lista y finaliza lo que quede.** En Windows, empieza por todos los procesos `wscript.exe` o `cmd.exe` cuya línea de comandos contenga `opencodex-service`, porque vuelven a iniciar el proxy. Después, finaliza todos los proxies. Un proxy es un proceso cuya línea de comandos ejecuta `ocx`, `opencodex`, `src/cli/index.ts` o `src/cli.ts` con el argumento `start`.

   Muestra la lista una vez más. Si un proxy vuelve a aparecer con otro `pid`, algo todavía lo inicia. En ese caso, empieza de nuevo el paso 1. **No continúes con el paso 2 mientras aparezca en la lista un proceso de actualización activo, un instalador o un proxy que debas finalizar.**
2. Copia todo el directorio de OpenCodex, que contiene la carpeta `backups`, a un lugar seguro. Conserva esta copia hasta que OpenCodex vuelva a funcionar bien.
3. Abre `backups` en tu directorio de OpenCodex e inspecciona **todas** las carpetas `update-<id>`, no solo la que aparece en un mensaje de error. **No copies ni muevas a mano ningún archivo de las instantáneas a su lugar.** La restauración combina tus claves actuales, compara los formatos de los archivos y comprueba a qué directorio pertenece cada uno. Una copia a mano no hace nada de eso.

   Comprueba cada carpeta `update-<id>` según estas reglas:

   - **Ya resuelta.** `update-snapshot-fence.json` dice `"schema":1`, su `attemptId` es el `<id>` de la carpeta y `state` es `complete`, `creating` o `incomplete`, o la carpeta no contiene ni `update-snapshot-fence.json` ni `update-snapshot-manifest.json`. Deja las carpetas resueltas como están.
   - **Sin resolver y detenida antes de cambiar ningún archivo.** `update-snapshot-fence.json` dice `"schema":1`, su `attemptId` es el `<id>` de la carpeta y `state` es `failed` o `in-progress`, **y** la carpeta no contiene ni `update-snapshot-receipt.json` ni una carpeta `live/`. La restauración se rechazó o se detuvo antes de cambiar nada, así que tus archivos siguen siendo los de la versión nueva. Déjalos como están.
   - **En cualquier otro caso** —si `backups` no se puede abrir o leer (o es un enlace roto), si no puedes abrir una carpeta `update-<id>` o leer su `update-snapshot-fence.json`, si una carpeta sin resolver contiene `update-snapshot-receipt.json` o una carpeta `live/`, o si `update-snapshot-fence.json` falta, es ilegible o no es válido—, no continúes. Mantén todo detenido, deja todas las carpetas como están y [pide ayuda](https://github.com/lidge-jun/opencodex/issues/new/choose). Indica qué carpetas `update-<id>` hay en `backups`, qué archivos contiene cada carpeta sin resolver y qué dice `error` en `update-snapshot-fence.json` (si se puede leer). No adjuntes ninguno de los archivos.

   Continúa con el paso 4 **solo cuando todas las carpetas `update-<id>` de `backups` entren en uno de los dos primeros casos** (ya resueltas, o sin resolver sin `update-snapshot-receipt.json` ni `live/`). Si todas las carpetas ya están resueltas y no queda ninguna sin resolver, puedes volver a reinstalar o iniciar OpenCodex con normalidad.
4. Instala de nuevo con npm la versión nueva, porque el paquete instalado puede estar incompleto. Para encontrar su número, abre `update/journal.json` en tu directorio de OpenCodex. Si `snapshot` nombra ahí tu carpeta de instantánea sin resolver `update-<id>`, el número es `version` dentro de `to`. Los actualizadores anteriores no escribían ese archivo. En ese caso, mira las carpetas `.ocx-backup-<timestamp>` ([dónde están](#leftover-folders)). Usa solo aquella cuyo `.ocx-swap.json` nombre tu carpeta de instantánea sin resolver `update-<id>` en `snapshot`, porque otro directorio de OpenCodex también puede tener una. El número es `installed` en ese archivo. Si nada nombra tu instantánea sin resolver —o si hay varias carpetas sin resolver y no queda claro qué versión instalar—, pide ayuda en lugar de adivinar:

   ```bash
   npm install -g --allow-scripts=bun @bitkyc08/opencodex@<version>
   ```

5. Solo ahora mueve fuera de `backups` todas las carpetas `update-<id>` sin resolver que revisaste en el paso 3. Así OpenCodex sabe que los archivos están resueltos (si queda alguna carpeta `update-<id>` sin resolver en `backups`, OpenCodex seguirá negándose a iniciarse). Si mueves una antes de instalar, un comando `ocx` puede sustituir una versión nueva incompleta por la anterior, que quizá no pueda leer tus archivos.
6. Inicia OpenCodex mediante su servicio, la aplicación de escritorio o `ocx start`, y también los proxies de tus otros directorios. Si desactivaste la tarea programada en Windows, actívala primero:

   ```bat
   schtasks /change /tn opencodex-proxy /enable
   ```

Si la versión nueva no se inicia, instala una posterior o pide ayuda. No instales la versión anterior sobre estos archivos, porque la restauración no confirmó que pueda leerlos.

OpenCodex conserva la instantánea de la última actualización correcta y la de cada actualización fallida. Puedes eliminar la de una actualización fallida cuando OpenCodex vuelva a funcionar bien.

<a id="leftover-folders"></a>

## Carpetas sobrantes

Se sientan al lado del paquete en la carpeta global de npm, generalmente `%APPDATA%\npm\node_modules\@bitkyc08\` en Windows.

| Carpeta | Creado por | Qué hacer |
|---|---|---|
| `.opencodex-<random>` | npm en sí, mientras que la sustitución del paquete durante un `npm install -g` directo | Elimínelo una vez que no se ejecute ningún proceso OpenCodex desde esa carpeta |
| `.ocx-staging-<timestamp>` | la instalación del actualizador OpenCodex | Se informa de una etapa marcada de más de media hora, pero se deja en su lugar; elimínelo a mano una vez que `ocx start` funcione y no se ejecute ningún proceso OpenCodex desde esa carpeta. Una etapa sin un marcador `.ocx-update-owner.json` tiene un origen no verificado: una actualización interrumpida puede dejarla, pero también puede hacerlo cualquier otra cosa que elija el prefijo, así que confirme que pertenece a OpenCodex antes de eliminarlo |
| `.ocx-backup-<timestamp>` | copia del actualizador de la versión anterior | Déjalo; se elimina automáticamente después de que la nueva versión comience saludable y se restaura si no lo hace. Si no se pudo restaurar tu configuración, permanece hasta que la hayas [resuelto](#if-an-update-could-not-put-your-settings-back). |
| `.ocx-lkg-<version>` | copia del actualizador de la última versión que funcionó | Déjala. La siguiente actualización correcta la reemplaza |
| `.ocx-failed-<id>` | una versión nueva que no arrancó y se revirtió | Puedes eliminarla. La siguiente actualización correcta la elimina |
| `.ocx-removing-<id>` | una versión anterior que se está eliminando | Déjala. Si permanece, la siguiente actualización correcta la elimina |

Ninguna carpeta de esta tabla bloquea por su nombre la siguiente actualización: cada intento usa un directorio de preparación nuevo. Una restauración sin terminar en `backups/update-<id>`, en el directorio de OpenCodex, sí la bloquea; consulta [Si una actualización no pudo restaurar tu configuración](#if-an-update-could-not-put-your-settings-back). Sin embargo, sus archivos siguen ocupando espacio y pueden hacer que una copia posterior falle con `ENOSPC`. El actualizador conserva esos directorios en los intentos posteriores e informa los que tengan más de media hora y un marcador de propiedad verificable. Elimina uno solo después de confirmar que `ocx start` funciona, que pertenece a OpenCodex y que ningún proceso lo está usando.

Si una carpeta no se elimina, un proceso sigue ejecutándose desde ella. Al cerrar la sesión o reiniciar Windows, se libera el bloqueo.

<a id="if-every-update-and-sync-says-update-in-flight"></a>

## Si todas las actualizaciones y sincronizaciones dicen update-in-flight

Si `ocx update` y `ocx sync` siguen rechazando `update-in-flight` tras esperar, reiniciar servicio o equipo, puede quedar un marcador de una actualización interrumpida ([#8524](https://github.com/lidge-jun/opencodex/issues/8524)): `update-orchestrated.json` en `%USERPROFILE%\.opencodex` o `~/.opencodex`.

Las versiones actuales registran al supervisor del instalador Windows y limpian el marcador tras el plazo de 15 minutos cuando supervisor y launcher ya no existen. Hasta 2.100.x no se registraba ese supervisor; tras cerrar consola, Ctrl+C, suspensión o corte de energía, ese marcador no se puede verificar y no se limpia solo. Ante esa causa, la terminal muestra ruta y comando para renombrarlo; dashboard, Desktop y Remote Link solo muestran el código. Ejecuta `ocx update` en una terminal para ver las instrucciones.

En Windows, OpenCodex 2.100.17 y anteriores también pueden rechazar la actualización por el Node.js que ejecuta `ocx`. Las compilaciones de Node que incluyen libuv 1.49 o 1.50 (compruébalo con `node -p process.versions.uv`) informan una identidad de archivo distinta para el marcador y para el archivo abierto, así que incluso el marcador de una actualización terminada parece una actualización en curso y no se muestran instrucciones para renombrarlo. Las versiones posteriores aceptan ese marcador. En una versión afectada, actualiza Node.js a una compilación con libuv 1.51 o posterior antes de reintentar. Las actualizaciones de Desktop y Remote Link necesitan esa actualización de Node.js, porque el mismo desajuste también las detiene después de comprobar el marcador. Si todavía no puedes actualizar Node.js, renombrar el marcador como se describe abajo permite ejecutar `ocx update` en una terminal o la actualización del dashboard.


Antes de renombrar, verifica que no haya una actualización activa:

1. Ningún `ocx update` ni actualización de dashboard en otra ventana.
2. Ninguna instalación global `npm`, `pnpm` o Bun. En Windows inspecciona `node.exe` ejecutando npm y `powershell.exe` con `npm-install-job.ps1` en sus argumentos.
3. Solo entonces renombra, conservando una copia, y vuelve a actualizar:

   ```bat
   ren "%USERPROFILE%\.opencodex\update-orchestrated.json" update-orchestrated.json.stale
   ```

   ```bash
   mv -n ~/.opencodex/update-orchestrated.json ~/.opencodex/update-orchestrated.json.stale
   ```

Usa la ruta exacta del error si configuraste `OPENCODEX_HOME`. Si tiene caracteres que el shell expande o interpreta, o caracteres no ASCII en Windows, el error solo identifica el archivo: renómbralo manualmente. Un marcador aún dentro del plazo o con su proceso registrado activo no muestra estas instrucciones; espera a que termine. No renombres un marcador de una actualización vigente.


<a id="if-the-update-reports-an-unsupervised-proxy"></a>

## Si la actualización informa de un proxy UNSUPERVISED

Cuando el servicio en segundo plano no se puede actualizar después de una actualización, el actualizador primero pide a launchd (macOS) o al administrador de usuarios systemd (Linux) que reinicie el servicio que ya tiene. Si eso no trae de vuelta un proxy propiedad del servicio, el actualizador inicia el proxy directamente para que no se quede sin uno, imprime una advertencia de que el proxy se está ejecutando sin supervisión y sale con un estado distinto de cero. Ese proxy funciona, pero nada lo reinicia después de un bloqueo, y un inicio de servicio posterior puede competir con él por el puerto. Ejecute `ocx service repair` para devolverlo al servicio de fondo, luego marque `ocx status`.

Las actualizaciones iniciadas desde el panel siguen el mismo orden. Si solo el inicio directo devuelve el proxy, el panel de control informa que la actualización falló con el mismo mensaje UNSUPERVISED aunque la nueva versión esté instalada y respondiendo; ejecute la misma reparación para borrarla.

En Windows, si el actualizador de npm indica que no inició un segundo proxy, consulta
`ocx service status --json`. El mensaje indica si en el puerto original responde OpenCodex
u otro servicio HTTP, o si no se pudo comprobar. Sigue sin confirmarse si el servicio
supervisa el proxy.

<a id="if-the-proxy-answers-503-after-a-manual-install"></a>

## Si el proxy responde 503 después de una instalación manual

La instalación sobre un proxy en ejecución hace que responda `503` con `package_tree_changed` hasta que se reinicie. Las versiones después de 2.64.0 pueden reiniciarse después de unos segundos una vez que el árbol de paquetes y su entorno de ejecución Bun se hayan completado. Una instalación posterior incompleta o fallida de Bun impide esa recuperación. `ocx restart` o `ocx service restart` pueden encontrar un proxy en ese estado, pero reiniciar aún requiere un entorno de ejecución completo y un árbol de paquetes. Con 2.64.0 y anteriores, el proxy permanece en ese estado, y `ocx restart` puede informar que no se está ejecutando ningún proxy mientras el antiguo aún mantiene el puerto; use `ocx service restart` o finalice el proceso cuya respuesta `pid` muestra la respuesta `/healthz` y luego ejecute `ocx start`.

Si el instalador ha salido o ha fallado, inspeccione su error y ejecute `ocx status`. Deje que cualquier recuperación en curso termine, detenga cualquier proxy en ejecución a través de su propietario (`ocx stop`, su servicio o la aplicación de escritorio) y confirme que se ha detenido. Vuelva a instalar con el mismo administrador de paquetes, permitiendo que se complete la postinstalación de Bun, luego comience de nuevo a través del servicio propietario o la aplicación de escritorio (`ocx start` cuando no se administre).

<a id="if-the-update-stops-at-the-npm-cache-check"></a>

## Si la actualización se detiene en la comprobación de caché npm

`ENOTDIR` en `mkdir` significa que npm intentó crear una carpeta donde un componente de ruta era un archivo, o un enlace cuyo destino ya no existe. Una causa confirmada ([#6288](https://github.com/lidge-jun/opencodex/issues/6288)) es una unión `%LOCALAPPDATA%\npm-cache` que apuntaba a otra unidad después de que la carpeta de destino se hubiera eliminado o la unidad se hubiera eliminado.

El actualizador comprueba la carpeta de caché de npm antes de detener el proxy, y la instalación de estadificación npm utiliza la misma carpeta que `npm config get cache` informa. Si no se puede usar la carpeta de caché, la actualización se detiene con `cache_root_dangling_link` o `cache_root_not_directory` y deja el proxy en ejecución:

- `cache_root_dangling_link`: la carpeta de caché es un enlace o unión cuyo objetivo falta. Vuelva a crear la carpeta de destino o elimine el enlace para que npm pueda crear una carpeta normal.
- `cache_root_not_directory`: la carpeta de caché, o una carpeta encima de ella, es un archivo o se encuentra en una unidad que no está disponible. Mueva el archivo a un lado, o el punto npm en otra caché con `npm config set cache <folder>`.

Luego ejecuta `ocx update` de nuevo. Si `ENOTDIR` persiste después de que pase la comprobación, abra un problema con la salida completa del terminal de `ocx update` y la salida de `npm config get prefix` y `npm config get cache`.

<a id="if-a-pnpm-update-says-the-path-looks-like-a-pnpm-global-store"></a>

## Si una actualización de pnpm indica que la ruta parece un almacén global de pnpm

pnpm 11 y 12 instalan los paquetes globales como enlaces al almacén de pnpm (por ejemplo,
`~/Library/pnpm/store/v11/links/...` en macOS o `~/.local/share/pnpm/store/v11/links/...`
en Linux). El actualizador solo acepta esta instalación si pnpm identifica el almacén que usa:
ejecuta `pnpm store path` para el directorio principal de pnpm y comprueba que el paquete instalado
esté dentro de ese almacén. Una ruta con aspecto de almacén, archivos marcadores o `.modules.yaml`
no bastan por sí solos.

Si no se puede realizar esta comprobación al identificar la instalación, la actualización se detiene
antes de instalar o eliminar nada (la propia consulta de pnpm puede crear una carpeta de almacén vacía).
El mensaje incluye `this install's path looks like a pnpm global store` y el comando alternativo.
El actualizador repite la comprobación después de `pnpm add`; si la respuesta de pnpm ya no la
supera, se detiene sin revertir, pues no puede confirmar en qué almacén escribiría la reversión.
Comprueba `ocx --version` y luego usa el comando de pnpm que aparece abajo.

Causas frecuentes:

- pnpm es anterior o posterior a las versiones cuyo comportamiento se comprobó (11 y 12). Ejecuta `pnpm --version`.
- `PNPM_HOME`, o una carpeta superior, es un enlace simbólico, o pnpm muestra una ruta de almacén que no es una única carpeta absoluta `v<N>`.
- En Windows, el directorio principal de pnpm, las carpetas globales o la ruta del almacén contienen alguno de los caracteres `"%!^&|<>`, que cmd.exe no puede pasar a pnpm de forma segura.
- El grupo global está en una carpeta que solo parece un almacén (una carpeta `v<N>/links` o los marcadores `files` e `index` de pnpm), pero no es el almacén indicado por pnpm.

En cada caso, actualiza con pnpm y reinicia el proxy:

```bash
pnpm add -g @bitkyc08/opencodex@latest
```

Una configuración predeterminada de pnpm 11 o 12 supera esta comprobación y se actualiza normalmente con `ocx update`.

<a id="desktop-app-update-stalls-or-fails-on-installing-update"></a>

## La actualización de Desktop se detiene o falla en «Instalar actualización…»

En la aplicación de escritorio OpenCodex, **Instalar actualización** descarga el paquete desde GitHub Releases y verifica su firma. La ventana indica si falló la verificación, si no se pudo identificar o detener el proxy, si ya se estaba deteniendo o si falló el instalador. Si se agota el tiempo de espera, comprueba el estado antes de volver a intentarlo.

Si falla la descarga del paquete y se conoce la versión, la ventana muestra un enlace a esa versión. Abre el enlace o busca esa misma versión en la [página de versiones de OpenCodex](https://github.com/lidge-jun/opencodex/releases). Descarga el instalador correspondiente a tu sistema operativo y arquitectura. Elige la versión que ofrece la aplicación, incluida la de vista previa si corresponde.

Antes de ejecutar el instalador, detenga el proxy a través de su propietario y confirme que se ha detenido:

1. Salga de la aplicación de escritorio OpenCodex de su menú de bandeja para detener un proxy propiedad de la aplicación.
2. Si un servicio posee el proxy, deténgalo a través de los controles del servicio (`ocx stop` para un servicio administrado OpenCodex). Para un proxy de terminal no administrado, deténgalo en ese terminal.
3. En Windows, use este listado de procesos para ayudar a identificar cualquier entorno de ejecución restante:

   ```powershell
   Get-Process -Name ocx, opencodex-desktop, bun, bunx -ErrorAction SilentlyContinue
   ```

   El listado no establece qué aplicación posee un proceso. Identifique el entorno de ejecución OpenCodex y deténgalo a través de su aplicación o servicio propietario; un proceso `bun` puede pertenecer a otra aplicación. Espere a que la aplicación propietaria y el proxy salgan antes de instalar.

Ejecute el instalador descargado y, a continuación, vuelva a abrir la aplicación de escritorio o reinicie el servicio propietario.
En Windows, `& "C:\Program Files\OpenCodex\ocx.exe" update --desktop` (desde una terminal de PowerShell con privilegios elevados abierta con la cuenta que ejecuta OpenCodex, ajustando la carpeta a su instalación) realiza la misma descarga verificada y una instalación sin interfaz sin la ventana de la aplicación, y después reinicia el proxy con la nueva versión. Si ya ejecutó un MSI a mano y `ocx status` advierte de que la versión instalada es más reciente que el proxy en ejecución, el mismo comando reinicia ese proxy antiguo sin volver a instalar.

En macOS, `/Applications/OpenCodex.app/Contents/MacOS/ocx update --desktop` hace lo mismo intercambiando el paquete de la aplicación; en Linux, `/usr/bin/ocx update --desktop` instala el paquete Debian como root o mediante `sudo` no interactivo y muestra el comando que reinicia el proxy. Si sale con 3 y `recovery-required`, una actualización anterior de macOS se interrumpió de un modo que no pudo terminar ni deshacer por sí misma: el mensaje nombra la carpeta oculta `.ocx-desktop-update-*` junto a la aplicación, que contiene el otro paquete. La salida 77 significa que la cuenta no puede instalar (sin escritura en la aplicación en macOS, o sin root ni `sudo -n` en Linux).

## Permisos y PATH en Windows

En las instalaciones con npm, bun o el MSI de escritorio, la actualización se detiene antes de sustituir archivos si no se puede escribir en el directorio de instalación. En una instalación global con pnpm, la actualización no comprueba antes el acceso de escritura, por lo que el error procede del propio pnpm. Usa una cuenta con los permisos necesarios; para una instalación MSI, ejecuta `& "C:\Program Files\OpenCodex\ocx.exe" update --desktop` en una terminal de PowerShell con privilegios elevados, ajustando la carpeta a tu instalación. Un `ocx` sin ruta puede corresponder a una instalación de paquete, que no puede actualizar la aplicación de escritorio. En una actualización del MSI de escritorio, el código de salida 77 indica que se necesitan permisos elevados; cualquier otro fallo de la comprobación de escritura termina con el código 1 y su propio mensaje antes de iniciar la descarga. Si una advertencia de PATH identifica otro `ocx`, revisa el orden de PATH y usa la instalación deseada.

Cuando la reparación del Programador de tareas vuelve a registrar una tarea existente, suprime UAC si `OCX_UPDATE_NO_UAC=1`, `CI` tiene un valor no vacío o se detecta una sesión SSH. La recuperación es la excepción: si un reemplazo fallido dejó la tarea ausente y Windows deniega volver a crearla, la reparación todavía puede mostrar una solicitud de UAC para restaurar la tarea anterior. Si falla la actualización del servicio en esas condiciones, ejecuta `ocx service repair` en una terminal abierta como administrador.
