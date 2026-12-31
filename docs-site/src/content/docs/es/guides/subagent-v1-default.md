---
title: "Por qué v1 es la interfaz de subagentes predeterminada"
description: "Qué impide la limitación de tareas cifradas de v2, por qué OpenCodex utiliza v1 y qué opciones existen si prefiere v2."
---

OpenCodex se instala con la interfaz de subagentes en **v1**. Las páginas Panel, Modelos y Subagentes solicitan confirmación antes de cambiar a **base** o **v2** y enlazan esta explicación. La CLI no solicita esa confirmación.

El motivo es concreto: de forma predeterminada, en v2 un modelo enrutado no puede leer la tarea cifrada que recibe de un modelo nativo de ChatGPT. Esto afecta al caso habitual de un agente GPT que crea un subagente Grok, Claude o GLM. Las excepciones explícitas son `keepNativeChatGptOnV1`, que conserva los modelos nativos de ChatGPT en v1 mientras los enrutados usan v2; un destino autorizado que pueda procesar la tarea cifrada mediante `allowEncryptedV2AgentTasks: true`; la recuperación experimental `agentTaskRecovery` o el modo experimental `v2-plaintext`, descritos más abajo.

## V2 opcional con tareas en texto sin cifrar

**V2 · tareas en texto sin cifrar** (`v2-plaintext`) selecciona V2 para chats nuevos mediante asignaciones del catálogo con la anulación global desactivada. Conserva nombres de tareas, jerarquía, seguimiento, cancelación y concurrencia de V2; reutiliza el compilador experimental para solicitudes Responses aptas dirigidas a ChatGPT por la ruta canónica. Los chats existentes conservan su selección, pero la compilación sigue la configuración actual también en sus solicitudes V2 aptas posteriores. Una actualización no selecciona este modo automáticamente. También puede activar el compilador el ajuste independiente `plaintextV2AgentMessages: true`.

Mientras cualquiera de las dos opciones esté activada, las continuaciones locales por ID requieren el mismo principal de clave API de OpenCodex admitido y el `thread-id` propio de la solicitud; el hilo principal no da acceso a las tareas de un hijo. Sin cualquiera de las dos identidades, tras reiniciar el proxy o para entradas antiguas sin vínculo, envía la conversación completa sin `previous_response_id`. El estado vinculado mientras está activado permanece vinculado al desactivarlo. El modo predeterminado `v1` conserva la continuación por hilo principal para el estado no vinculado, incluso en loopback.

En `v2-plaintext`, el panel exige aceptar que el texto puede conservarse en el historial de Codex, las solicitudes al proveedor y el estado local de respuesta o depuración, incluidas instantáneas y archivos en disco. HTTPS y la autenticación siguen activos. No se añade una llamada de recuperación, no se descifra el texto cifrado existente ni se reescribe el historial, y desactivar la compilación no elimina las copias retenidas. Un cliente o backend incompatible aún puede fallar.

```bash
ocx v2 mode v2-plaintext --live --acknowledge-plaintext-agent-messages
```

Para el destino local omite `--live`. Después consulta el mismo destino: `ocx v2 status --live --json` para el proxy activo o `ocx v2 status --json` para el destino local. La configuración y la convergencia del catálogo no prueban que una delegación real haya funcionado. Para salir, selecciona otro modo; se conserva el valor independiente de `plaintextV2AgentMessages`. La API de gestión exige `plaintextAgentMessagesAcknowledged` al entrar.

<a id="what-you-see-when-it-happens"></a>

## Qué ocurre cuando falla

La creación del subagente se rechaza para evitar que reciba una tarea vacía sin advertencia:

```json
{
  "error": {
    "code": "unreadable_encrypted_agent_task",
    "message": "Routed V2 worker task is encrypted for the native ChatGPT backend and cannot be read by the selected provider. Use plaintext V2 agent-message delivery, select a native ChatGPT model, or run 'ocx v2 model-mode <model> v1' for the parent model that spawned this task, then start a new thread (if the old surface persists, run 'ocx sync' and restart the Codex App)."
  }
}
```

Para recuperarte, fija en V1 el modelo padre que creó la tarea con `ocx v2 model-mode <model> v1` y abre un hilo nuevo, porque un hilo existente conserva sus mensajes de agente cifrados. Si una Codex App que lleva tiempo abierta sigue usando la interfaz anterior, ejecuta `ocx sync` y reinicia la aplicación. Esto cambia el destino local. Para un runtime en vivo independiente, ejecuta `ocx v2 model-mode <model> v1 --live` y confirma con `ocx v2 status --live --json`. En el modo base, la fijación se rechaza mientras la anulación global `multi_agent_v2` de Codex esté activa, así que ejecuta antes `ocx v2 off` (`ocx v2 off --live` para un runtime en vivo). Con un `ocx v2 mode` explícito, la propia fijación desactiva esa anulación, y los modelos no fijados conservan la interfaz que selecciona su modo.

La respuesta es HTTP 400 y nunca devuelve el texto cifrado. El rechazo es deliberado: reenviar una carga ilegible entregaría al subagente instrucciones vacías y podría producir una respuesta incorrecta presentada con seguridad.

<a id="why-it-happens"></a>

## Por qué ocurre

![Comparación de la delegación: en v1, ChatGPT envía una tarea sin cifrar mediante OpenCodex y el subagente enrutado puede leerla. En v2 envía encrypted_content del backend de ChatGPT; OpenCodex no puede descifrarlo y la solicitud falla con unreadable_encrypted_agent_task al cruzar el límite entre proveedores.](../../../../assets/subagent-v2-encrypted-task.svg)

En v1, el agente principal emite la tarea del subagente como texto sin cifrar. OpenCodex la lee y la enruta; el subagente recibe instrucciones que puede ejecutar.

En v2, el agente principal emite la tarea como `encrypted_content`, generado por el backend de ChatGPT. La clave permanece en ese backend; OpenCodex nunca la tuvo. El proxy no puede descifrar ni reescribir el contenido: es texto cifrado real. Es una limitación estructural: ningún ajuste del proxy permite descifrar el contenido localmente.

Ningún ajuste del proxy permite descifrar localmente. La opción experimental `agentTaskRecovery` puede pedir al backend de ChatGPT que recupere tareas elegibles; no descifra su contenido en el equipo. Se mantienen la autorización, la elegibilidad y los límites de fallo descritos arriba.

La comparación de estas tres combinaciones muestra dónde aparece el límite:

| Combinación | v1 | v2 |
| --- | --- | --- |
| Agente ChatGPT a subagente enrutado | funciona | **falla de forma predeterminada**; excepciones: `keepNativeChatGptOnV1` conserva el agente nativo en v1, un destino autorizado usa `allowEncryptedV2AgentTasks: true` o la recuperación experimental `agentTaskRecovery` recupera la tarea |
| Agente enrutado a subagente enrutado | funciona | depende de si el subagente puede leer la tarea |
| Agente ChatGPT a subagente ChatGPT | funciona | funciona: el backend puede descifrar lo que generó |

El backend puede leer su propio texto cifrado. El problema aparece al cruzar hacia otro proveedor.

<a id="is-it-fixed-upstream"></a>

## ¿Está resuelto en Codex?

Todavía falta la parte necesaria para este caso. Codex integró [openai/codex#35845](https://github.com/openai/codex/pull/35845), que permite recibir mensajes de colaboración sin cifrar. Ese cambio afecta al receptor: procesa texto que ya fue generado sin cifrar, pero no hace que un agente de OpenAI lo emita de esa forma.

La parte de envío sigue descrita en [#36376](https://github.com/openai/codex/issues/36376), reproducida con las versiones CLI 0.146 a 0.151 en Windows, macOS y Linux, y en [#37197](https://github.com/openai/codex/issues/37197), que solicita una política de entrega para el emisor. No hay un compromiso de implementación ni una fecha estimada del mantenedor.

OpenCodex registró esta consecuencia en [#92](https://github.com/lidge-jun/opencodex/issues/92), cerrada como no planificada: este repositorio no puede resolver el cifrado del emisor. La issue remite al trabajo en Codex.

<a id="what-the-three-modes-do-now"></a>

## Qué hace cada modo

| Modo | Interfaz | Cuándo elegirlo |
| --- | --- | --- |
| **v1** (predeterminado) | Todos los modelos anuncian las herramientas clásicas de creación con espacio de nombres. Cada creación puede indicar otro modelo directamente. | Si delega entre proveedores. Es el valor incluido en la instalación. |
| **base** | Respeta la asignación de Codex por modelo: Sol y Terra usan v2, Luna usa v1 y los modelos sin asignación siguen la opción de Codex. | Si desea la interfaz prevista por Codex y delega dentro de un mismo proveedor. |
| **v2** | Todos los modelos anuncian las herramientas concurrentes sin espacio de nombres. | Si desea las sesiones concurrentes nuevas y ambos agentes están del mismo lado del límite entre proveedores. |
| **v2-plaintext** | Asigna V2 a sesiones nuevas con la anulación global desactivada y compila las solicitudes aptas en texto sin cifrar. | Si acepta la conservación del texto y desea usar esta opción experimental. |

base aparece en segundo lugar porque asigna v2 a Sol y Terra, modelos utilizados habitualmente como agentes principales. Para delegar de ChatGPT a un modelo enrutado, base tiene la misma limitación que v2.

<a id="if-you-already-chose-base-or-v2"></a>

## Si ya eligió base o v2

La actualización no sobrescribe una elección existente. El panel muestra el aviso una vez y espera una respuesta.

- **Continuar** conserva el modo actual y deja de preguntar.
- **Cambiar a v1** aplica v1 y deja de preguntar.

Ambas respuestas quedan registradas. Cerrar el aviso sin responder lo deja pendiente para la siguiente apertura del panel.

Las asignaciones del catálogo se aplican a las sesiones **nuevas** de Codex; el compilador de texto sin cifrar sigue la configuración actual para las solicitudes aptas, incluidas las posteriores de sesiones V2 existentes. Inicie otra sesión después del cambio. Si un proceso de la aplicación que lleva tiempo abierto todavía muestra la interfaz anterior, ejecute `ocx sync` y reinicie esa aplicación.

<a id="if-you-want-v2-anyway"></a>

## Si prefiere utilizar v2

Además de `v2-plaintext`, hay cuatro opciones:

1. **Mantener ChatGPT en v1.** Dentro de v2, `keepNativeChatGptOnV1` conserva Sol y Terra en v1 para que puedan crear subagentes Grok o Claude; los agentes principales enrutados utilizan v2.
2. **Compruebe la ruta del agente principal.** Un proveedor de Responses de terceros puede enviar una tarea cifrada que el subagente no pueda leer. Asigne v1 a ese agente principal con `ocx v2 model-mode <modelo> v1`.
3. **Confiar en un relay directo de Responses con clave API.** Un proveedor marcado explícitamente con `allowEncryptedV2AgentTasks: true` recibe la carga opaca en lugar de HTTP 400. Utilícelo únicamente con un destino que sepa que puede procesarla.
4. **Activar `agentTaskRecovery`.** Es experimental y está desactivado de forma predeterminada. Recupera los elementos cifrados ilegibles `NEW_TASK`, `MESSAGE`, `FOLLOWUP_TASK` y `FINAL_ANSWER` mediante el backend de ChatGPT, con consumo de cuota, latencia y dependencia de un comportamiento no documentado. La recuperación de Combo sigue limitada a los turnos de subagentes creados; los fragmentos de tokens divididos no son compatibles.

No tiene que ser todo o nada. `ocx v2 model-mode <model> <v1|v2|v2-plaintext>` da a un modelo su propia interfaz mientras los demás siguen el modo. Puede mantenerse en v1 y pasar a v2 un único agente principal enrutado, o usar v2 y devolver a v1 un agente principal cuyas tareas llegan cifradas a sus subagentes. Eso incluye un modelo GPT servido por un relay de Responses de terceros: sus tareas se cifran como las de un agente principal de ChatGPT y el compilador de texto sin cifrar no llega a esa ruta.

Consulte [Interfaz de subagentes](/es/guides/sub-agent-surface/) para conocer su funcionamiento y [Configuración de agentes](/es/reference/configuration/agents/) para los ajustes.

<a id="when-this-page-goes-away"></a>

## Cuándo dejará de ser necesaria esta página

Cuando Codex permita que un agente nativo de ChatGPT emita sin cifrar la tarea de un subagente enrutado, desaparecerá el motivo de este valor predeterminado. Entonces podrá volver a base, dejar de mostrar la confirmación y conservar esta página como registro histórico.

<a id="changing-the-mode"></a>

## Cambiar el modo

Panel, Modelos y Subagentes comparten el selector v1/base/v2/v2-plaintext y solicitan confirmación antes de pasar a base o v2; entrar en `v2-plaintext` requiere aceptar sus condiciones. Desde la CLI:

```bash
ocx v2 status
ocx v2 mode v1
```

La CLI no solicita confirmación. Modifica la misma configuración; elija el modo teniendo en cuenta estas limitaciones.

<a id="concurrent-child-limit"></a>

## Límite de subagentes simultáneos

En **Modelos → Ajustes del modelo**, el control de subagentes establece el máximo de agentes secundarios simultáneos, sin contar al principal. Está disponible en v1, base y v2, incluido el modo híbrido con la opción global de v2 desactivada. El modo de interfaz y este límite se eligen por separado.

Aumentar el límite permite más subagentes; no los crea automáticamente ni garantiza mayor velocidad. Inicie una sesión nueva de Codex después de cambiarlo. Si un proceso de la aplicación que lleva tiempo abierto sigue usando el límite anterior, reinícielo.
