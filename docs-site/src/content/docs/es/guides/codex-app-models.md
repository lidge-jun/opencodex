---
title: "Selector de modelos de Codex App"
description: "Cómo aparecen los modelos enrutados de opencodex en Codex App, Codex CLI y Codex TUI mediante el catálogo compartido de Codex."
---

opencodex no parchea la aplicación Codex. Escribe la misma configuración Codex y el catálogo de modelos que Codex CLI / TUI. El servidor de aplicaciones lee ese estado compartido, pero algunas versiones de escritorio Codex aplican una segunda lista de permisos de modelo remoto en el renderizador y aún pueden eliminar las filas enrutadas del selector.

Las entradas de OpenAI usan dos rutas de credenciales: la sesión nativa de Codex y el transporte con clave API `openai-apikey/<model>`. Cambiar `codexAccountMode` entre Pool y Direct no cambia por sí solo los identificadores del selector. Cuando `codexAccountPickerEnabled` y `codexAccountNamespaces` habilitan selectores por cuenta, opencodex añade filas `<selector>/<native-openai-model>` para los selectores elegibles cuyas cuentas asignadas aún existen, y oculta las filas nativas sin calificar del selector de Codex. Las etiquetas son nombres públicos elegidos por el usuario; no implican un rol de cuenta. Una fila calificada utiliza únicamente su cuenta asignada, no cambia la cuenta activa de Pool y rechaza la solicitud si esa cuenta no está disponible, en lugar de sustituirla por otra. Si el catálogo de Codex contiene un identificador de la familia OpenAI visible para una cuenta y respaldado por la API que aún no está en el conjunto estático de opencodex, se conserva exactamente en una fila calificada para los selectores elegibles de la cuenta principal. No se copia a cuentas ajenas ni se añade a las listas sin calificar o con clave API. La fila debe tener los campos de una entrada real del catálogo, lo que excluye entradas mal formadas; esto no demuestra que proceda del proveedor, porque la caché es un archivo propiedad del usuario. Véase [Selectores exactos de cuenta de Codex](/es/reference/configuration/routing/#exact-codex-account-selectors).

`gpt-daybreak-blue-latest` depende del acceso de cada cuenta. opencodex comprueba la lista de modelos de Codex de cada cuenta ChatGPT autenticada antes de anunciarlo o enrutarlo. En modo Pool, la fila sin calificador existe solo si alguna cuenta Pool apta informa de ese identificador. En modo Direct, sigue la cuenta principal del catálogo local, y cada solicitud también comprueba la credencial reenviada del cliente, o la principal almacenada si se sustituyó un bearer de admisión de OpenCodex. Una fila `<selector>/gpt-daybreak-blue-latest` solo existe si la cuenta asignada a ese selector lo informa. Pool excluye las cuentas sin acceso. Si no se puede confirmar ninguna lista, la fila restringida rechaza la selección, en vez de gastar un prompt en un HTTP 400 del proveedor.

`gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna` y `gpt-6-astra` son deliberadamente **no** filtrados de esa manera: se enumeran en cada instalación, diga lo que diga la lista de derechos. opencodex pregunta aguas arriba bajo una versión de cliente lo suficientemente nueva como para devolverlos, pero no puede hacer que aparezca una respuesta: una cuenta no confirmada, una búsqueda que agota el tiempo o un fragmento que aún no se ha puesto al día haría desaparecer el modelo del selector sin explicación. Enumerarlos significa que se envía la solicitud y en su lugar se ve el estado ascendente real. Una cuenta que no tiene uno de estos modelos obtendrá un rechazo ascendente en el momento de la solicitud en lugar de una fila ausente, y en una cuenta múltiple Pool la solicitud ya no se dirige primero a la cuenta que posee el modelo. `disabledModels` es la palanca para ocultar cualquiera de ellos.

Una entrada separada y explícita `customModels` puede mostrar la misma selección como `openai/gpt-daybreak-blue-latest` a través del proveedor de reenvío de inicio de sesión canónico Codex:

```json
{
  "customModels": [
    {
      "id": "daybreak-codex-forward",
      "provider": "openai",
      "modelId": "gpt-daybreak-blue-latest"
    }
  ]
}
```

Solo ese proveedor exacto, el punto final y la identificación del modelo reciben la instantánea de capacidad de Sol fijada: una ventana predeterminada de 272.000 tokens con compactación automática a los 244.800 (829.800 si la ventana se amplía a 922.000), los niveles de razonamiento nativos y los metadatos de la herramienta nativa Codex. OpenCodex comprueba si la cuenta tiene acceso a `gpt-daybreak-blue-latest` y envía el modelo compatible con `daybreak_blue` más reciente de esa cuenta. Puedes fijar un modelo concreto en los ajustes del proveedor OpenAI (Codex login). En el registro, `wireModel` identifica el modelo enviado y `servedModel` recoge el modelo que indica la respuesta cuando puede registrarse. El nombre en el selector no acredita el acceso a Daybreak. La fila `openai-apikey/daybreak-blue-latest` API facturada por separado es una ruta diferente y sus límites de 1.050.000 / 922.000 nunca se copian en la fila de inicio de sesión Codex.
