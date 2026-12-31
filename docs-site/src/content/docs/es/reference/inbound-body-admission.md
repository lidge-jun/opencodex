---
title: "Admisión de cuerpos de solicitudes entrantes"
description: "Cómo los límites elevados del cuerpo afectan a la concurrencia HTTP, los reintentos y la contabilización de memoria."
---

La [referencia de configuración de proveedores](/es/reference/configuration/providers/) describe `maxInboundBodyBytes`, el tamaño máximo decodificado de un cuerpo JSON entrante. Su valor predeterminado sigue siendo 256 MiB y el intervalo configurable va de 1 MiB a 512 MiB. Reinicia el proxy después de cambiarlo para que el servidor HTTP y los lectores apliquen el mismo límite.

El presupuesto compartido predeterminado es de 1 GiB. Aumentarlo no elimina los compromisos de espera y duración de las respuestas descritos más abajo.

<a id="choose-the-shared-budget-explicitly"></a>

## Elegir explícitamente el presupuesto compartido

`maxConcurrentInboundBodyBytes` es una opción de nivel superior de `config.json`, en bytes. Su valor predeterminado es **1 GiB (`1073741824`)**. Omitirla, usar `0` o un valor inválido conserva ese valor. Los enteros positivos válidos se limitan al intervalo **512 MiB–2 GiB (`536870912`–`2147483648`)** al utilizarlos. Reinicia el proxy después de cambiarla. Todos los listeners de un proceso comparten el presupuesto; es independiente de `appOwnedMemoryBudgetMb`.

Para elegir un límite de 512 MiB por solicitud y activar explícitamente un presupuesto compartido de 2 GiB, incorpora estos campos al nivel superior de `config.json` y reinicia:

```json
{
  "maxInboundBodyBytes": 536870912,
  "maxConcurrentInboundBodyBytes": 2147483648
}
```

Esta decisión del operador aumenta el pico potencial de memoria. El proxy no detecta automáticamente la RAM disponible ni elige un presupuesto en función de ella.

<a id="raising-the-limit-changes-concurrency"></a>

## Aumentar el límite cambia la concurrencia

Cuando el límite efectivo supera 256 MiB, cada solicitud HTTP cubierta debe reservar toda su capacidad por solicitud **antes de leer el cuerpo**. Las reservas comparten el presupuesto del proceso `maxConcurrentInboundBodyBytes`, cuyo valor predeterminado es **1 GiB**.

Antes de terminar el análisis JSON acotado, un `Content-Length` pequeño o un cuerpo comprimido pequeño no reduce la reserva: ninguno demuestra el tamaño del JSON decodificado o normalizado.

Tras un análisis JSON acotado correcto, la reserva se reduce al mayor tamaño observado entre bytes de transporte, bytes decodificados y la medición existente de JSON normalizado cuando el traductor aporta un presupuesto para ella. La reserva solo disminuye, hasta la capacidad original; una medición normalizada mayor nunca la aumenta. La cantidad de bytes de entrada no sustituye al tamaño normalizado potencialmente mayor; se mantienen las comprobaciones de UTF-8 y JSON vuelto a serializar.

Con **1 GiB compartido** y **512 MiB por solicitud**, **dos cargas sin analizar** pueden reservar toda su capacidad. Mientras una solicitud anterior conserve una reserva, aunque sea de **un byte**, queda menos de 1 GiB, por lo que solo cabe una capacidad completa más a la vez. Por eso, el valor predeterminado sigue limitando la concurrencia con 512 MiB por solicitud.

Establecer explícitamente `maxConcurrentInboundBodyBytes` en `2147483648` elige **2 GiB** y admite hasta **cuatro cargas completas de 512 MiB** antes del análisis y las reducciones medidas. Después del análisis no es un límite fijo de cuatro solicitudes: por ejemplo, **ocho solicitudes pequeñas pueden transmitir simultáneamente** si sus reservas reducidas dejan espacio para nuevas admisiones, dentro del presupuesto y los demás límites.

La reserva reducida se mantiene durante el trabajo asíncrono y la espera del proveedor hasta el fin del flujo, un error o la cancelación completada. Analizar el cuerpo no la libera. Si el cliente se desconecta, se conserva hasta que termina la cancelación del productor. Se libera exactamente una vez, incluso si compiten errores, abortos y cancelaciones.

Los destinos POST cubiertos son `/v1/responses`, `/v1/responses/compact`, `/v1/chat/completions`, `/v1/messages`, `/v1/messages/count_tokens`, `/v1/images/generations`, `/v1/images/edits`, `/v1/embeddings` y `/v1/alpha/search`. Las imágenes, la búsqueda y el recuento de tokens conservan sus límites configurables por cuerpo. Las ediciones enviadas mediante el puente de xAI también tienen un límite fijo de 100 MiB por solicitud. Se aplica el menor de los dos límites. Las llamadas internas de traducción directa y de Combos no reservan una segunda capacidad HTTP. No cambian los límites de administración, audio, historial de contexto ni WebSocket.

Para los cuerpos sin comprimir, este control adicional solo se activa cuando `maxInboundBodyBytes` efectivo supera 256 MiB. Omitir esa opción o usar `0` conserva los 256 MiB predeterminados y deja el control inactivo. Omitir o poner a cero `maxConcurrentInboundBodyBytes` elige el presupuesto compartido predeterminado de 1 GiB; no desactiva un control que ya esté activo. Se mantienen los demás límites de solicitudes y recursos.

## Cuerpos comprimidos

Un cuerpo con `Content-Encoding`, por ejemplo zstd, comparte el presupuesto con **cualquier** límite por solicitud, porque una carga pequeña puede descomprimirse en un cuerpo grande. Codex y Remote Link envían estos cuerpos. Con un límite de hasta 256 MiB, la solicitud reserva **cuatro veces su `Content-Length`**, como mínimo 8 MiB y nunca más que el límite por solicitud, antes de leer el cuerpo. Sin `Content-Length` reserva todo el límite por solicitud. Tras el análisis, la reserva se ajusta al tamaño medido. Los números como `1e20` ocupan más una vez escritos por completo, así que ese tamaño puede superar la reserva, que entonces crece como se describe a continuación.

Un cuerpo que se descomprime a más de lo reservado debe reservar primero todo el tamaño al que puede llegar. Solo uno de estos cuerpos a la vez puede superar el presupuesto compartido. El siguiente espera a que haya espacio, por delante de las cargas en cola. Si no lo hay en 120 segundos, se rechaza con HTTP **503** y `Retry-After: 5`. Un cuerpo puede descomprimirse como máximo hasta el mayor de estos dos valores: 200 veces su tamaño comprimido u 8 MiB, y nunca por encima del límite por solicitud. Uno mayor se rechaza con HTTP **413**, o **400** en `/v1/chat/completions`.

<a id="temporary-refusal-versus-an-oversized-body"></a>

## Rechazo temporal y cuerpo demasiado grande

Si no hay capacidad completa disponible, la solicitud puede entrar en una **cola FIFO de hasta 32 solicitudes**, con un **plazo de espera de 120 segundos**. La aplicación no lee los cuerpos en cola. La capacidad liberada por una reducción medida o una liberación final admite las solicitudes en orden FIFO. Si una solicitud en espera se aborta, se retira y se cancela su cuerpo sin consumirlo.

Una cola llena o una espera vencida produce HTTP **503**, `Retry-After: 1` y `server_busy`, antes de analizar el cuerpo o enviar la solicitud al proveedor. Los cuerpos sin leer se cancelan. Los clientes Messages y de recuento de tokens reciben el formato Anthropic con `overloaded_error`; los clientes OpenAI reciben `server_error`. Las comprobaciones de autenticación y origen preceden a la admisión y la cola.

Respeta el encabezado de reintento y la espera progresiva del cliente. La espera acotada y las reservas medidas reducen rechazos evitables, pero no eliminan todos los 503. Aumentar el límite por solicitud no resuelve el agotamiento sostenido.

Un cuerpo que supere su límite por solicitud sigue recibiendo HTTP **413**. Si el tamaño declarado excede el límite, se mantiene esa respuesta en lugar del rechazo por capacidad ocupada.

<a id="what-the-budget-measures"></a>

## Límite de objetos y arrays

El cuerpo JSON de una solicitud puede contener como máximo **1.000.000 de objetos y arrays**. Este límite es fijo e independiente de `maxInboundBodyBytes`. El proxy los cuenta antes de analizar el cuerpo. Si se supera el límite, responde con HTTP **413** y no se contacta con ningún proveedor. `/v1/chat/completions` responde **400**, igual que con cualquier cuerpo que no puede leer. Un cliente WebSocket recibe un mensaje de error con estado 413. Los mensajes de una conexión de voz en vivo que ya está abierta se tratan por separado.

Los corchetes y llaves dentro de cadenas no cuentan, por lo que los textos largos y las imágenes no se ven afectados. La sesión real más grande medida para este límite tenía unos 11.000. Si una solicitud lo alcanza, envía menos definiciones de herramientas o más sencillas, o inicia una conversación más corta.

## Varias solicitudes muy grandes a la vez

Las solicitudes con más de **20.000 objetos y arrays** comparten además un límite fijo de **4.000.000** en todo el proceso. Una solicitud cuenta desde que se lee su cuerpo hasta que termina su respuesta. Las solicitudes más pequeñas nunca cuentan, y una solicitud grande que está sola siempre se acepta.

Una solicitud grande que no cabe junto a las demás se rechaza con HTTP **503** y `Retry-After: 5`. No se contacta con ningún proveedor y el rechazo no cuenta como un fallo del proveedor. Repite la solicitud después del tiempo indicado. El cuerpo del error sigue la API del cliente. La mayoría de los clientes recibe el código de error `server_busy`. Un cliente Gemini recibe `error.code` 503 con `error.status` `UNAVAILABLE`, y un cliente Ollama solo recibe un texto en `error`. Un cliente WebSocket recibe un mensaje de error con el estado 503 y `server_busy`. Si el mensaje rechazado dirige o continúa un turno en curso, ese turno sigue.

Los mensajes grandes que dirigen o continúan el mismo turno se suman hasta que ese turno termina. Por eso, uno posterior puede rechazarse aunque no haya ninguna otra solicitud en curso. El proxy comprueba si el mensaje cabría cuando todas las demás solicitudes liberen su cupo. Si cabría, el rechazo es el 503 `server_busy` reintentable anterior; solo se rechaza el mensaje y el turno sigue. Si el turno en curso por sí solo seguiría superando el límite, el proxy envía una trama de error WebSocket con estado **413** y código `inbound_body_too_large`. El campo `headers` no incluye `Retry-After`. El turno sigue para que el cliente envíe un mensaje más pequeño o lo cancele. En ese caso esperar no sirve, porque el espacio del propio turno solo queda libre cuando termina el turno.

`GET /api/system/memory` muestra en `requestContainers` el total actual, el total más alto y el número de rechazos.

## Qué mide el presupuesto

El presupuesto contabiliza unidades de admisión: capacidades completas antes del análisis y reservas medidas después. **No preasigna 2 GiB** ni la cantidad configurada y **no limita la memoria RSS ni el heap de objetos analizados**. La decodificación, las cadenas, los objetos, las copias y otros estados consumen memoria adicional; el uso real puede superar el presupuesto.

Elegir 2 GiB en vez de 1 GiB permite el doble de reserva total. Con 512 MiB por solicitud, admite hasta cuatro cargas completas antes del análisis en lugar de dos y aumenta el pico potencial de memoria. Elige según el margen de memoria del despliegue. Un límite por solicitud de 256 MiB o menos deja inactivo este control adicional para los cuerpos sin comprimir, independientemente del presupuesto compartido.

Conserva el límite por solicitud predeterminado siempre que sea posible. Auméntalo deliberadamente para flujos con mucho historial, considerando el mayor pico de memoria y la espera acotada.
