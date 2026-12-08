---
title: TRAE CN (ACP)
description: Conecta OpenCodex al CLI oficial de TRAE CN con una sesión iniciada.
---

El adaptador experimental `trae-cn` se configura manualmente mediante `custom`. Su entrada
en el directorio sirve como referencia. AaronZ345 es responsable del mantenimiento del adaptador.
La incorporación al catálogo canónico depende de evidencia del proveedor sobre el descubrimiento
y el reenvío, y de una revisión de seguridad.
La comunicación utiliza el CLI oficial con una sesión iniciada mediante `traecli acp serve`.
La autenticación pertenece al CLI y la integración utiliza su canal ACP oficial.
Las partes de las instrucciones de sistema o de desarrollador que contienen imágenes, vídeos, audio
o referencias a archivos se rechazan antes de iniciar el CLI, tanto en Responses como en Chat y combos.
También se rechazan las referencias a archivos y audio en mensajes nativos del agente. Una política
de enrutamiento o un combo puede seleccionar otro proveedor elegible tras un rechazo previo al despacho.
La selección alternativa se resuelve antes de despachar el prompt de TRAE.

```json
{
  "providers": {
    "trae-cn": {
      "adapter": "trae-cn",
      "baseUrl": "https://www.trae.cn",
      "keyOptional": true
    }
  }
}
```

- **Requisitos previos.** Instala [TRAE CN](https://www.trae.cn/) y su CLI oficial e inicia sesión
  en el host que ejecuta el proxy de OpenCodex. Un panel remoto utiliza la sesión del CLI de ese host.
  El CLI gestiona la autenticación y la renovación de tokens. El proveedor utiliza esa sesión.
  OpenCodex conserva el directorio predeterminado del CLI `~/.trae` al aislar HOME. Define `TRAE_HOME`
  antes de iniciar OpenCodex para seleccionar otro directorio del CLI con una sesión iniciada.
- **Descubrimiento de modelos.** El CLI probado con una sesión iniciada devolvió identificadores mediante
  `session/new` → `models.availableModels[].modelId`. Este comportamiento se observó en el CLI.
  La [documentación ACP del proveedor](https://docs.trae.cn/cli_agent-client-protocol) describe el inicio
  del servidor. Los campos de descubrimiento y su alcance por cuenta requieren verificación adicional.
  Los descubrimientos correctos se almacenan mediante la caché habitual del catálogo de proveedores.
  El último catálogo válido y los modelos configurados explícitamente sirven como alternativas degradadas.
  Las consultas de catálogo de solo lectura y la admisión de gestión utilizan la evidencia en caché.
  El trabajador de actualización automática prepara la evidencia del CLI antes de la siguiente convergencia
  del catálogo, por lo que un CLI lento permite que las respuestas de gestión ajenas continúen.
  Define `liveModels: false` para una lista estática. **Probar conexión** devuelve entonces «no aplicable».
  Tras cambiar la cuenta del CLI, activa el descubrimiento en vivo y ejecuta **Probar conexión**.
  La prueba reemplaza la lista y actualiza Codex y los clientes conectados. Informa por separado de una
  publicación pendiente o fallida. Reinicia las sesiones de Codex en ejecución después de la publicación.
  La lista obtenida permanece disponible durante la publicación bajo presión de memoria. Si supera
  el presupuesto de memoria, la prueba informa de una retención pendiente. Reintenta al finalizar las
  solicitudes activas. Una prueba reemplazada antes de actualizar la caché solicita otro intento.
  Las ediciones efectuadas solo en disco requieren recargar la configuración y repetir la prueba.
- **Transporte.** Cada turno abre una sesión ACP nueva para el modelo seleccionado y transmite texto
  y razonamiento. El historial se reproduce como texto etiquetado. El límite es de 1,000,000 unidades
  de código UTF-16, medidas mediante la longitud de una cadena JavaScript. Un emoji puede ocupar dos
  unidades. Un historial que supera el límite se rechaza.
- **Límites de capacidad.** Esta versión inicial acepta conversaciones de texto. Rechaza herramientas
  del cliente, reproducción de herramientas, imágenes, audio, vídeo y documentos adjuntos. Las
  opciones de capacidad mantienen esta admisión de texto. Las imágenes requieren una descripción
  previa mediante el componente auxiliar de visión.
  Las solicitudes de permisos fallan con `trae_client_request_unsupported`. Las notificaciones de
  herramientas internas fallan con `trae_tool_call_unsupported`. Un `end_turn` vacío falla con
  `trae_empty_response`. Un `max_tokens` sin texto conserva el resultado incompleto.
  Estas finalizaciones y rechazos conservan el uso. La alternativa de proveedores se decide antes
  del despacho. La cancelación del cliente conserva el uso ya recibido para su contabilidad.
  La cancelación iniciada por el CLI devuelve un turno incompleto.
  Los archivos inseguros del registro local de gasto generan el diagnóstico compartido
  `spend_ledger_storage_unavailable`/503. Sigue sus instrucciones de recuperación del almacenamiento.
  Las solicitudes con un límite de salida fallan con `unsupported_max_output_tokens`, ya que el
  campo ACP correspondiente requiere verificación. `max_turn_requests` devuelve un turno incompleto
  con ese motivo.
- **Proceso del CLI.** El CLI utiliza un espacio temporal vacío, una sesión con MCP y habilidades
  vacíos, y una lista finita de herramientas denegadas. El cierre se dirige al grupo de procesos POSIX
  propio o al Windows Job Object, con Windows 10+ y PowerShell 5.1. Los descendientes POSIX que pasan
  a otro grupo pueden seguir activos. Utiliza un CLI y una configuración de confianza para los hooks
  y las herramientas adicionales. El aislamiento del sistema operativo requiere su propia frontera
  de seguridad además de los directorios temporales y la lista de herramientas.
- **Destino.** `https://www.trae.cn` identifica a este proveedor y la comunicación pasa por el CLI.
  La validación rechaza un destino personalizado. Esta entrada identifica TRAE CN. TRAE International
  y un proveedor OpenAI-compatible personalizado llamado `trae` tienen sus propias entradas.
- **Enrutamiento de red.** El CLI oficial gestiona su ruta de red. Las opciones del proveedor `proxy`
  y `noProxy`, incluidos `direct` y `null`, se rechazan antes de iniciar el CLI. La configuración del
  proxy del sistema pertenece al host.
