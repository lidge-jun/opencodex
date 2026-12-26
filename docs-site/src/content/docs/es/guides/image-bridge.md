---
title: "Puente de imágenes"
description: "Enruta las llamadas a la herramienta alojada image_generation hacia xAI Grok Imagine al usar un proveedor distinto de OpenAI."
---

<a id="optional-image-tools-for-mcp-clients"></a>

## Herramientas de imagen opcionales para clientes MCP

Estas herramientas utilizan el endpoint de imágenes de forma independiente del puente de herramientas alojadas.
El proxy debe escuchar en el puerto configurado explícitamente en un archivo de configuración válido.

Inicia primero el proxy local y configura su ruta de imágenes. En un cliente MCP
stdio, sustituye `IMAGE_MODEL_ID` por un ID admitido por esa ruta.

```json
{
  "mcpServers": {
    "ocx-media": {
      "command": "ocx",
      "args": ["media", "mcp", "--model", "IMAGE_MODEL_ID"]
    }
  }
}
```

Repite `--model` para permitir más ID. `list_media_models` devuelve esta lista
sin comprobar disponibilidad ni precios. `generate_image` recibe un prompt,
un modelo permitido y un tamaño opcional, y devuelve una imagen en línea.
El proxy local debe pertenecer al directorio OpenCodex actual y la generación se
rechaza antes del envío si el puente de imágenes activo o la ruta alternativa
sustituirían el modelo solicitado por otro diferente.
El modelo de chat no cambia. No se admiten hubs remotos ni proxies que requieran
una clave de cliente independiente.

El proxy controla el enrutamiento y la facturación. Exige aprobación de la
herramienta en tu cliente si deseas confirmar cada cargo. La herramienta envía
un único POST y espera hasta 180 segundos. Comprueba el uso antes de reintentar
una solicitud cancelada o agotada porque el proveedor puede completarla igualmente.

<a id="overview"></a>

## Descripción general

Cuando enrutas Codex mediante un modelo distinto de OpenAI (Claude, Gemini, Grok, etc.), la **herramienta alojada** `image_generation` normalmente no funciona, porque requiere el entorno de ejecución de OpenAI en el servidor. El puente de imágenes detecta estas llamadas y las redirige de forma transparente a xAI Grok Imagine, de modo que el modelo con el que conversas pueda generar imágenes.

<a id="prerequisites"></a>

## Requisitos previos

- **Activa el puente** con `images.bridgeEnabled: true`. Está desactivado de forma predeterminada para evitar cargos inesperados de xAI; consulta [Configuración](#configuration).
- Añade un proveedor `xai` con una **clave API**. El puente Responses usa el destino de imágenes de xAI del registro (`https://api.x.ai/v1`) e ignora cualquier cambio de `baseUrl` para esas llamadas. OAuth o `ocx login xai` por sí solos **no activan este bucle sidecar**. La misma opción `bridgeEnabled` sí activa el relé independiente de `/v1/images`, que permite al cliente integrado `image_gen` usar Imagine con la autorización de Grok CLI. Consulta [Generación de imágenes integrada](/es/guides/codex-integration/#built-in-image-generation-image_gen). Si existe un proveedor xAI pero carece tanto de esa autorización como de una clave API, `/v1/images` devuelve un error sin recurrir a ChatGPT. Si no existe ningún proveedor xAI, el relé no atiende la solicitud y la selección normal puede elegir un proveedor de imágenes ChatGPT configurado.

  El relé solo administra esa ruta si no se ha configurado un proveedor de imágenes: requiere `images.bridgeEnabled` en `true` y que se omita `images.provider`. Si estableces `images.provider` explícitamente, `/v1/images` usa ese proveedor y devuelve sus errores de validación sin volver a intentar mediante xAI.

  En las ediciones enrutadas a xAI, el menor entre `maxInboundBodyBytes` y 100 MiB limita la solicitud JSON descomprimida. Cada imagen en línea puede contener unos 66,7 MiB de texto base64. Las imágenes en línea distintas comparten un presupuesto de 100 MiB de datos codificados. Las URL de imagen HTTPS cuentan para el límite de cinco fuentes y no añaden datos de imagen en línea.

  ```json
  {
    "providers": {
      "xai": { "adapter": "openai-chat", "apiKey": "xai-…", "authMode": "key" }
    }
  }
  ```

- Un modelo no OpenAI seleccionado como su proveedor activo. (Cuando el proveedor activo es OpenAI, la herramienta alojada nativa se usa directamente y el puente se pasa por alto.)

<a id="configuration"></a>

## Configuración

Las opciones del puente de imágenes se encuentran en `images`, dentro de `~/.opencodex/config.json`. La función es **opcional**: debes establecer `bridgeEnabled: true` para habilitar la generación de pago mediante xAI Grok Imagine:

```json
{
  "images": {
    "bridgeEnabled": true,
    "bridgeModel": "grok-imagine-image-2.0",
    "maxRounds": 3,
    "timeoutMs": 60000
  }
}
```

| Opción | Predeterminado | Descripción |
| --- | --- | --- |
| `bridgeEnabled` | `false` | Interruptor maestro. Establecer `true` para permitir el puente. Desactivado por defecto para evitar cargos inesperados de xAI. |
| `bridgeModel` | `grok-imagine-image-2.0` | El identificador de modelo de imagen xAI para enviar mensajes. |
| `maxRounds` | `3` | Iteraciones máximas de bucle de generación de imágenes por turno. Los valores se redondean hacia abajo al entero inferior y se limitan al intervalo `[0, 10]`; los valores no finitos usan el valor de respaldo `3`. |
| `timeoutMs` | `60000` | Fecha límite xAI por llamada en milisegundos. Los valores positivos finitos se redondean hacia abajo al entero inferior y se pasan a la solicitud xAI. |
| `artifactsKeepCount` | `200` | Número máximo de archivos retenidos bajo `artifacts/`. Cuando se excede, los archivos más antiguos se eliminan después de cada llamada completada. Establezca en `0` o un valor negativo para deshabilitar la poda. |

<a id="artifact-retention"></a>

## Retención de artefactos

Las imágenes generadas se escriben en `~/.opencodex/artifacts/`. Para evitar el crecimiento ilimitado del disco en sesiones de larga duración, el directorio se poda automáticamente después de cada llamada de imagen completada (una vez que el lote completo para esa llamada está en el disco): los archivos más antiguos (por tiempo de modificación) se eliminan cuando el recuento excede el máximo configurado (por defecto 200, configurable a través de `images.artifactsKeepCount`). Solo las rutas que sobreviven a la poda se devuelven al modelo.

<a id="how-it-works"></a>

## Cómo funciona

El puente de imágenes intercepta únicamente turnos **Responses** que incluyan la herramienta alojada `image_generation` en `tools` de `/v1/responses` al usar un modelo **de otro proveedor que no sea OpenAI**. La herramienta integrada `image_gen` de Codex sigue otra ruta: envía un POST directamente a `/v1/images/generations` o `/images/edits` y usa un relay integrado independiente, descrito en [Integración con Codex](/es/guides/codex-integration/#built-in-image-generation-image_gen).

1. OpenCodex detecta `image_generation` en `tools` durante el preprocesamiento de la solicitud Responses.
2. Sustituye la herramienta alojada por una **función sintética** que el modelo enrutado puede invocar, en lugar de una herramienta alojada que no puede ejecutar.
3. Cuando el modelo la invoca, OpenCodex intercepta la llamada y envía el prompt a la API de generación de imágenes de xAI.
4. Guarda las imágenes en `~/.opencodex/artifacts/` y devuelve al modelo la **ruta local del archivo** como resultado de la herramienta.
5. El modelo continúa la conversación con la información de la imagen generada y su ubicación.

Desde la perspectiva del modelo, nada cambió: llamó a una herramienta y obtuvo un resultado. Desde la perspectiva del usuario, la generación de imágenes funciona con cualquier proveedor enrutado en lugar de fallar silenciosamente.

<a id="limitations"></a>

## Limitaciones

- **Solo xAI Grok Imagine es compatible.** DALL-E y otros proveedores de imágenes se pueden agregar más tarde.
- **La búsqueda web tiene prioridad** cuando la solicitud es apta para el bucle de búsqueda web. Si se solicitan búsqueda y generación de imágenes en el mismo turno apto, se ejecuta la búsqueda y se omite la generación de imágenes. Esto incluye adaptadores `runTurn` aptos, como Cursor, mediante `runTurnWebSearchLoop`. El puente de imágenes solo puede atender esos turnos con ambas herramientas si la búsqueda web no resulta elegible.
- **Se aplican costos de xAI.** La generación de imágenes a través de xAI requiere una suscripción activa a xAI o créditos API.
- **Sólo streaming.** El puente funciona interceptando el flujo de respuesta SSE; las solicitudes con `stream: false` se rechazan con un error 400.

El modelo predeterminado es `grok-imagine-image-2.0`. `quality` acepta `low`, `medium` y `auto`; `high` y `hd` de OpenAI se convierten en `medium`. El modelo retirado `grok-imagine-image-quality` (y `grok-imagine-image-pro`, redirigido a él desde 2026-05-15) se sirve como 2.0 con calidad baja. El precio depende de la calidad y la resolución; las ediciones añaden $0.01 por imagen de entrada. El relé `/v1/images/edits` reenvía hasta cinco imágenes de entrada (primero elimina duplicados); la herramienta puente `image_gen` envía una.
