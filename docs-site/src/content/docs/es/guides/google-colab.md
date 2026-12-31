---
title: "Google Colab"
description: Permite que los agentes de programación ejecuten código en las CPU, GPU y TPU de tu propio plan de Google Colab.
---

Con Google Colab conectado, los agentes de programación como Codex y Claude Code pueden ejecutar
código en las máquinas de Google en lugar de en tu ordenador: pruebas largas, compilaciones,
trabajo con datos o cualquier cosa que necesite una GPU o una TPU. Usa el plan de la cuenta de
Google con la que inicias sesión, gratuito o de pago.

Colab no añade modelos. El nombre `google-colab` está reservado para esta integración.

El acceso de los agentes está **desactivado** al principio. Tras iniciar sesión, define los límites en
**Avanzado** y activa **Permitir que los agentes usen Colab** o ejecuta `ocx colab agents on`.
Mientras esté
activo, quien tenga acceso a la API de administración del proxy podrá iniciar tareas en la cuenta
seleccionada incluso sin conectar un cliente. Al conectar un cliente se instalan las herramientas
MCP. Desconectarlo no cambia el permiso. Para impedir nuevas tareas, desactiva el acceso de los
agentes o ejecuta `ocx colab agents off`.

## Configuración

Todo esto está también en una página del panel: **Proveedores > Añadir proveedor > Cuentas >
Google Colab**. Cuando hay una cuenta guardada, Google Colab tiene su propia fila en la lista de
proveedores.

La API de Colab necesita un cliente de Google propio. Se crea una sola vez:

1. Abre el [modo Personal](https://console.cloud.google.com/auth/overview/personal) de Google con
   la cuenta cuyo plan de Colab quieres usar y crea un proyecto nuevo. Elige el tipo de aplicación
   **Aplicación de escritorio (Desktop app)** y descarga el archivo JSON en la última ventana.
   Google muestra el secreto completo solo ahí.
2. Activa la [API de Colab](https://console.cloud.google.com/apis/library/colaboratory.googleapis.com)
   en el mismo proyecto.
3. Elige el archivo en el panel o impórtalo en tu propio terminal en el equipo que ejecuta el proxy.
   Solo tú puedes importar o quitar un cliente de Google. Si la CLI no puede verificar el proxy, usa el panel.

   ```bash
   ocx colab setup <client-json-path>
   ```

4. Inicia sesión en el panel o con:

   ```bash
   ocx login google-colab
   ```

El archivo contiene un secreto. No pegues nunca su texto en un chat, tampoco en uno con un agente
de IA.

### Google rechaza el inicio de sesión

- **«Solo para su organización» (`org_internal`).** El proyecto pertenece a una organización. Abre
  [Público (Audience)](https://console.cloud.google.com/auth/audience) en el mismo proyecto,
  cámbialo a **Externo (External)** y añade tu cuenta como usuario de prueba. Google termina
  entonces la sesión a los 7 días y tienes que iniciarla de nuevo. Un proyecto nuevo en modo
  Personal no tiene ese límite.
- **Una cuenta distinta de la que creó el cliente.** Un cliente del modo Personal solo admite la
  cuenta que lo creó. Consulta [Varias cuentas](#varias-cuentas).

Si el estado indica que la API de Colab está desactivada, actívala con el enlace que aparece ahí y
espera unos minutos.

## Varias cuentas

Puedes guardar varias cuentas de Google. Una está en uso y solo tú la cambias:

- **Añadir cuenta** en el panel, o de nuevo `ocx login google-colab`, guarda otra cuenta. La que
  está en uso no cambia.
- **Usar** en el panel cambia de cuenta con un clic. En un terminal, `ocx colab accounts` muestra
  las cuentas guardadas y `ocx colab use <number>` cambia a la que tiene ese número.
  La CLI indica qué entornos siguen en la cuenta que estaba activa al realizar el cambio.
  Con un proxy anterior, puede que solo confirme tu selección y devuelva `changed: null` en JSON.

OpenCodex no cambia de cuenta al alcanzar un límite ni cuando caduca una sesión. Colab prohíbe
usar varias cuentas para eludir sus límites. Si al cerrar sesión se selecciona automáticamente
otra cuenta guardada, OpenCodex pausa el acceso de los agentes antes del cambio. Comprueba
la cuenta seleccionada y vuelve a activar el acceso cuando quieras usarla.

El trabajo nuevo usa la cuenta seleccionada. Los trabajos en curso pueden terminar en la cuenta
anterior. Para cancelar uno, selecciona primero su cuenta. Una transferencia en curso puede continuar
con la siguiente parte verificada. Puedes detener los entornos de OpenCodex de otras cuentas desde
el panel o ejecutando `ocx colab stop` en tu propio terminal.

Todas las cuentas guardadas usan el mismo archivo de cliente, así que el cliente debe admitirlas a
todas. Para ello, usa el archivo de cliente de una aplicación **Externo (External)** que tenga cada
cuenta como usuario de prueba. Esas sesiones terminan a los 7 días. Para sustituir el archivo de
cliente, quita antes las cuentas guardadas.

## Conectar tus clientes de programación

Los agentes reciben las herramientas de Colab en los clientes que conectes. Selecciona **Conectar**
junto a un cliente en el panel o indícalo en un terminal:

```bash
ocx colab connect codex
```

Sin nombre, `ocx colab connect` conecta todos los clientes encontrados en este ordenador.

Se admiten Codex, Claude Code, OpenCode, Cline CLI, WorkBuddy, Qoder y Command Code. Después,
reinicia el cliente o abre una sesión nueva y permite `opencodex-colab` si el cliente lo pregunta.
OpenCodex añade una entrada a la configuración del cliente y solo cambia o elimina esa entrada.
Usa el panel o tu propio terminal para conectar o desconectar clientes y cambiar sus carpetas.
Si dos clientes usan el mismo archivo de configuración, la entrada se conserva hasta que desconectes
el último cliente que lo usa. Desactiva el acceso de los agentes para impedir que inicien tareas nuevas.
Si OpenCodex no puede leer la configuración, repara el archivo y vuelve a intentar la desconexión.
Si cambia la carpeta de configuración, vuelve a conectar el cliente. Si se interrumpe el traslado,
corrige el problema del archivo y vuelve a conectarlo para que OpenCodex retire la entrada anterior.

Para quitar solo la conexión de Codex, ejecuta este comando por separado.

```bash
ocx colab disconnect codex
```

## Qué pueden hacer los agentes

Un agente ve tu plan y el hardware que incluye, inicia un entorno de ejecución, ejecuta en él código
Python, sigue trabajos largos, copia archivos entre la carpeta del proyecto y el entorno, y detiene
el entorno. Él mismo elige el hardware y la duración.

Si se pierde la conexión tras el envío, OpenCodex consulta el trabajo sin reenviar el código.
Si muestra `run_unclear`, comprueba el trabajo y sus resultados antes de decidir si repetirlo.
Si falla la sustitución de un archivo, ambas copias pueden quedar en el entorno. Comprueba los
nombres que figuran en el error antes de mover o borrar cualquiera de ellas.

Un agente solo puede detener los entornos que OpenCodex inició en la cuenta en uso. De tus
cuadernos solo ve cuántos hay. Puedes detener los entornos de otras cuentas guardadas desde el panel.

Al volver a iniciar sesión se conservan el permiso y los límites guardados.
Cambia los límites en el panel. Para reactivar el acceso o detener un entorno de otra cuenta guardada,
usa el panel o ejecuta el comando en tu propio terminal en el equipo donde se ejecuta el proxy.
Si la CLI no puede verificar el proxy local, usa el panel.

Para pausar el acceso sin cerrar sesión, desactiva **Permitir que los agentes usen Colab** o ejecuta
`ocx colab agents off`. Los agentes aún pueden cancelar trabajos y detener entornos de la cuenta
seleccionada. Mientras el acceso está desactivado, no reciben los resultados de los trabajos, pero
pueden consultar el progreso de las transferencias que ya iniciaron.
Mientras el acceso esté desactivado, OpenCodex bloquea las solicitudes de entornos y el código
en cola que aún no haya enviado. Las tareas ya enviadas pueden continuar. Si hace falta,
cancélalas o detén el entorno.
El servidor MCP comprueba el permiso antes de leer archivos locales o preparar una descarga.
Antes de crear o sustituir el archivo de destino, confirma que el acceso sigue activo y que la
sesión de la cuenta original sigue abierta. Si estás cambiando de cuenta, OpenCodex espera hasta
un segundo a que termine el cambio. Vuelve a comprobar la sesión original una vez sin descargar
de nuevo el archivo. Si la cuenta sigue ocupada, la descarga se detiene.
Un segundo cambio durante la comprobación o un cambio en los permisos puede cancelar el guardado.
Si cierras la sesión original, la descarga pendiente no se guarda, aunque vuelvas a añadir la cuenta. Una operación
ya enviada al sistema, incluida una copia, puede terminar. Se conservan las carpetas creadas
durante la preparación. Si el proxy no admite estas comprobaciones, actualiza OpenCodex y
reinicia el proxy y el cliente MCP.

### Recuperar la configuración

Si falta `colab.json` o se daña con una sesión abierta, restaura una copia válida con tu configuración.
Si necesitas empezar de nuevo, sigue estos pasos en tu terminal y en el panel.

1. En el panel, quita primero las **cuentas guardadas inactivas**. Cierra al final la sesión de la
   cuenta activa con `ocx logout google-colab`. Con la configuración dañada, OpenCodex no puede
   pausar el acceso de forma segura antes de cambiar de cuenta automáticamente. Comprueba las
   paradas sin confirmar en **Gestionar sesiones** de Colab. Solo después de cerrar todas las
   sesiones, mueve el archivo dañado a otra carpeta si existe.
2. Ejecuta `ocx colab agents off` para impedir que los agentes inicien trabajos durante la recuperación.
3. Si importaste un cliente de Google, vuelve a importarlo con `ocx colab setup <client-json-path>`.
   Usa el archivo JSON original de la aplicación de escritorio.
4. Inicia sesión con `ocx login google-colab`. Restablece los límites en **Avanzado** en el panel.
   Comprueba los límites y la cuenta seleccionada antes de volver a activar el acceso si lo deseas.

## Qué cuesta

Todo cuenta en tu plan de Colab. Un entorno de CPU es el que menos gasta. En un plan de pago, las
GPU y TPU más potentes consumen unidades de computación más rápido. Un entorno gasta el plan
mientras existe, también cuando no ejecuta código.

OpenCodex pide a Google que libere el entorno tras 30 minutos de inactividad, salvo que el agente
haya pedido otro intervalo. También lo solicita al cerrarse. Si Google no lo confirma, el entorno
podría seguir gastando unidades. Revisa **Gestionar sesiones** en Colab.

Para detener un solo entorno, selecciónalo en el panel o usa `ocx colab stop <runtime-id>`.
En tu propia terminal, `ocx colab stop` sin identificador solicita detener **todos los entornos
registrados de todas las cuentas guardadas**. Esto puede interrumpir las tareas en curso.

En **Avanzado** puedes limitar la duración de cada entorno y el número de entornos simultáneos
por cuenta. Solo se cuentan los entornos registrados en este directorio de OpenCodex. Los que
inicies directamente en Colab o desde otro directorio de OpenCodex también pueden consumir
unidades de computación. Al cambiar de cuenta, los entornos de la anterior siguen activos y
el mismo límite se aplica por separado a la nueva cuenta.
Las paradas sin confirmar siguen contando para el límite de su cuenta. El plazo total para
conectar con el kernel y preparar el envío es de diez minutos. Cuando vence, la sesión queda libre
para la siguiente tarea. El plazo deja de aplicarse en cuanto se envía el código.

## Privacidad

- El código y los archivos que envían los agentes van a un entorno de Colab en tu cuenta de
  Google. Por defecto, los agentes pueden copiar archivos de las carpetas de proyecto que
  indique el cliente. Si no indica ninguna, se usa el directorio de trabajo. La raíz de una
  unidad, tu carpeta personal y sus directorios superiores no se aceptan automáticamente.
  En Windows tampoco se admiten automáticamente rutas de red o de dispositivos.
  OpenCodex siempre protege su propia carpeta de configuración. Para fijar carpetas concretas,
  usa `ocx colab connect <client> --root <folder>`. Al volver a conectar se conservan esas carpetas.
  Evita mover o sustituir carpetas durante la transferencia. En una unidad sin enlaces
  físicos, como FAT32 o Google Drive, el archivo nuevo
  puede verse antes de que termine la descarga. Si la copia falla o la cancelas, comprueba el
  destino antes de volver a intentarlo. Puede quedar un archivo vacío o incompleto.
- No modifiques el archivo de origen durante la descarga. Si el entorno no proporciona un
  identificador de versión fiable para una descarga por partes, OpenCodex vuelve a leer el
  archivo para comprobar su contenido. Si la comprobación falla, se conserva la copia local anterior.
- La sesión y el archivo de cliente se guardan sin cifrar en la carpeta de OpenCodex de este
  ordenador. Los protegen los permisos de los archivos. Las herramientas MCP no reciben credenciales
  de Google, dirección de correo ni número de proyecto. Cuando la CLI detecta un agente, oculta las
  listas de cuentas y limita la información de estado. El agente con acceso al terminal conserva los
  permisos de tu usuario del sistema operativo.
- OpenCodex solo pide a Google la identidad y la dirección de tu cuenta y el acceso a Colab.

## Quitarlo

Desconecta las herramientas y quita todas las cuentas de Colab guardadas antes de borrar el
archivo de cliente importado. Al cerrar sesión, OpenCodex pide a Google que detenga únicamente
los entornos que OpenCodex creó en esa cuenta.
Guarda antes los resultados que necesites. Al cambiar entre cuentas guardadas, los resultados
anteriores siguen disponibles. Si eliminas una cuenta, pierdes el acceso a sus resultados
anteriores aunque vuelvas a añadirla.
Para cerrar sesión, eliminar una cuenta guardada o cambiar las carpetas de un cliente, usa el panel
o tu propia terminal. Solo tú puedes cerrar sesión, incluso si solo hay una cuenta guardada.
El token de administración por sí solo no permite estos cambios. Si un nuevo inicio de sesión
interrumpe la eliminación, OpenCodex conserva la nueva sesión e indica cuántos entornos se
detuvieron y cuántos quedan sin confirmar. Revisa **Gestionar sesiones** en Colab.
Volver a iniciar sesión no reinicia el trabajo ya detenido.
Mientras OpenCodex elimina una cuenta de Colab, es posible que los demás clientes que comparten
la misma carpeta de OpenCodex tengan que esperar a que termine para iniciar un entorno nuevo.

1. Ejecuta `ocx colab disconnect` para quitar las herramientas.
2. Consulta `ocx colab accounts`. Si hay varias cuentas, quita cada una desde el panel.
   Cuando quede una sola, `ocx logout google-colab` cierra su sesión.
3. Comprueba que no queden cuentas y ejecuta `ocx colab setup --remove`.

Si vuelves a iniciar sesión en la cuenta que estás quitando mientras OpenCodex detiene sus
entornos, se conserva la nueva sesión y se informa de un conflicto. Comprueba la cuenta
seleccionada antes de volver a cerrar sesión.

Si `ocx logout google-colab` termina con el código 6 (`cleanupIncomplete`), la cuenta se ha quitado, pero algún
entorno podría seguir gastando unidades de computación. Revisa **Gestionar sesiones** en Colab.
No repitas el comando. Podrías cerrar la sesión de otra cuenta. Para quitar varias cuentas,
selecciona cada una en el panel.

Si OpenCodex se cierra antes de que veas el aviso, consulta la tarjeta de Google Colab o ejecuta
`ocx colab status`. Si OpenCodex no puede leer el registro de entornos, verás el aviso aunque la
lista esté vacía. También aparece si hay una parada pendiente, falta el registro de la cuenta,
se ha sustituido o es antiguo y no tiene identificador. Si falla la parada, puedes volver a pulsar
**Detener** cuando termine la solicitud. Si Google confirma la parada y no se puede borrar el registro
local, OpenCodex reintenta la limpieza local. El entorno deja de contar para el límite en ese
proceso. Si la parada sigue sin confirmarse, revisa **Gestionar sesiones** con la cuenta original.
Después de siete días, OpenCodex puede dejar de reintentar una parada automáticamente.
Cuando vuelvas a guardar la cuenta original, busca el identificador en **Paradas sin confirmar**
en la tarjeta de Colab o en `ocx colab status`. Pulsa **Detener** o ejecuta
`ocx colab stop <runtime-id>`. Solo el usuario puede ver estas entradas y solicitar la parada.
El aviso permanece hasta que se confirme la limpieza.
Si no se puede leer `colab-client-entries.json`, repara el archivo antes de reintentar la
desinstalación. Si lo borras, podrían quedar entradas en los clientes.

`ocx uninstall` también quita las herramientas de los clientes.

Para retirar el permiso en Google, quita la aplicación en
[las conexiones de tu cuenta de Google](https://myaccount.google.com/connections). También puedes
eliminar el proyecto que creaste en Google Cloud.
