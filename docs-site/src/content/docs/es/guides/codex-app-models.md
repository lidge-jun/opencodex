---
title: "Selector de modelos de Codex App"
description: "Cómo aparecen los modelos enrutados de opencodex en Codex App, Codex CLI y Codex TUI mediante el catálogo compartido de Codex."
---

opencodex no parchea la aplicación Codex. Escribe la misma configuración Codex y el catálogo de modelos que Codex CLI / TUI. El servidor de aplicaciones lee ese estado compartido, pero algunas versiones de escritorio Codex aplican una segunda lista de permisos de modelo remoto en el renderizador y aún pueden eliminar las filas enrutadas del selector.

Las entradas de OpenAI usan dos rutas de credenciales: la sesión nativa de Codex y el transporte con clave API `openai-apikey/<model>`. Cambiar `codexAccountMode` entre Pool y Direct no cambia por sí solo los identificadores del selector. Cuando `codexAccountPickerEnabled` y `codexAccountNamespaces` habilitan selectores por cuenta, opencodex añade filas `<selector>/<native-openai-model>` para los selectores elegibles cuyas cuentas asignadas aún existen, y oculta las filas nativas sin calificar del selector de Codex. Las etiquetas son nombres públicos elegidos por el usuario; no implican un rol de cuenta. Una fila calificada utiliza únicamente su cuenta asignada, no cambia la cuenta activa de Pool y rechaza la solicitud si esa cuenta no está disponible, en lugar de sustituirla por otra. Si el catálogo de Codex contiene un identificador de la familia OpenAI visible para una cuenta y respaldado por la API que aún no está en el conjunto estático de opencodex, se conserva exactamente en una fila calificada para los selectores elegibles de la cuenta principal. No se copia a cuentas ajenas ni se añade a las listas sin calificar o con clave API. La fila debe tener los campos de una entrada real del catálogo, lo que excluye entradas mal formadas; esto no demuestra que proceda del proveedor, porque la caché es un archivo propiedad del usuario. Véase [Selectores exactos de cuenta de Codex](/es/reference/configuration/routing/#exact-codex-account-selectors).

`gpt-daybreak-blue-latest` depende del acceso de cada cuenta. opencodex comprueba la lista de modelos de Codex de cada cuenta ChatGPT autenticada antes de anunciarlo o enrutarlo. En modo Pool, la fila sin calificador existe solo si alguna cuenta Pool apta informa de ese identificador. En modo Direct, sigue la cuenta principal del catálogo local, y cada solicitud también comprueba la credencial reenviada del cliente, o la principal almacenada si se sustituyó un bearer de admisión de OpenCodex. Una fila `<selector>/gpt-daybreak-blue-latest` solo existe si la cuenta asignada a ese selector lo informa. Pool excluye las cuentas sin acceso. Si no se puede confirmar ninguna lista, la fila restringida rechaza la selección, en vez de gastar un prompt en un HTTP 400 del proveedor.

Cuando el catálogo se reconstruye después de cambiar el inicio de sesión de una cuenta Pool o el inicio de sesión almacenado en modo Direct, opencodex ignora una lista en caché de modelos restringidos por cuenta si puede confirmar que el inicio de sesión almacenado difiere. El selector puede seguir mostrando una fila anterior hasta que se actualice el catálogo; ejecuta `ocx sync` para reconstruirlo. Si no se puede leer el inicio de sesión actual, la lista en caché puede seguir incluyéndose hasta que caduque. Ver un modelo en el selector no demuestra que tu inicio de sesión actual pueda usarlo; las comprobaciones de acceso en el momento de la solicitud no cambian.

`gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna` y `gpt-6-astra` son deliberadamente **no** filtrados de esa manera: se enumeran en cada instalación, diga lo que diga la lista de derechos. opencodex pregunta aguas arriba bajo una versión de cliente lo suficientemente nueva como para devolverlos, pero no puede hacer que aparezca una respuesta: una cuenta no confirmada, una búsqueda que agota el tiempo o un fragmento que aún no se ha puesto al día haría desaparecer el modelo del selector sin explicación. Enumerarlos significa que se envía la solicitud y en su lugar se ve el estado ascendente real. Una cuenta que no tiene uno de estos modelos obtendrá un rechazo ascendente en el momento de la solicitud en lugar de una fila ausente, y en una cuenta múltiple Pool la solicitud ya no se dirige primero a la cuenta que posee el modelo. `disabledModels` es la palanca para ocultar cualquiera de ellos.

Un modelo nativo que aparece en la lista de descubrimiento más reciente, pero no en la lista del cliente instalado, conserva los programas de acceso de esa fila de descubrimiento en su fila base del selector. Desktop puede tratar la fila como un modelo nativo normal cuando `cyber` es una lista de cadenas que incluye `standard`. Los valores que no son listas de cadenas se descartan. Un valor explícito de la lista del cliente instalado, incluida una concesión vacía explícita, prevalece. Una fila calificada por cuenta no hereda esta concesión de descubrimiento y usa únicamente la lista de la cuenta que selecciona esa fila.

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

Solo ese proveedor exacto, el punto final y la identificación del modelo reciben la instantánea de capacidad de Sol fijada: una ventana predeterminada de 272.000 tokens con compactación automática a los 244.800 (784.800 si la ventana se amplía a 872.000), los niveles de razonamiento nativos y los metadatos de la herramienta nativa Codex. OpenCodex comprueba si la cuenta tiene acceso a `gpt-daybreak-blue-latest`. En modo automático elige el modelo más reciente de esa cuenta compatible con `daybreak_blue`. Si fijas un modelo en los ajustes del proveedor OpenAI (Codex login), solo se usa ese modelo. Si ninguna cuenta elegible lo ofrece con acceso a Blue, la solicitud se rechaza antes del envío. En el registro, `wireModel` identifica el modelo enviado y `servedModel` recoge el modelo que indica la respuesta cuando puede registrarse. El nombre en el selector no acredita el acceso a Daybreak. La fila `openai-apikey/daybreak-blue-latest` API facturada por separado es una ruta diferente y sus límites de 1.050.000 / 922.000 nunca se copian en la fila de inicio de sesión Codex.

En la API pública de Responses, OpenAI documenta `gpt-6-sol` con `access_programs.cyber` en `daybreak_blue`. Se requiere una organización autorizada y una clave de un proyecto distinto del predeterminado en el que un propietario de la organización haya habilitado ese acceso. [Guía de Daybreak de OpenAI](https://developers.openai.com/api/docs/guides/daybreak)

Para las filas personalizadas de Astra y Daybreak en ese destino canónico `openai` Codex-forward, las capacidades explícitas `reasoningEfforts` están limitadas por las capacidades del modelo Codex ancladas. Un `["none", "minimal", "low"]` personalizado se convierte en `["low"]` en el catálogo; una lista no vacía sin valores compatibles también vuelve al valor predeterminado nativo como una sola opción. Un `[]` explícito permanece vacío y no tiene anuncios predeterminados. Un valor predeterminado declarado se retiene solo si pertenece a la lista resultante; de lo contrario, se usa el valor predeterminado nativo cuando está presente, luego la primera opción sobreviviente. La configuración personalizada almacenada no cambia y las sincronizaciones repetidas no vuelven a agregar `max` a una lista personalizada estrecha.

El mismo vínculo de catálogo se aplica cuando el identificador de modelo personalizado ha fijado metadatos de capacidad nativa, incluida una puerta de enlace arbitraria como `YYLJ/gpt-6-astra`. Desktop valida el ID del modelo, por lo que `none` y `minimal` se eliminan de esa fila del catálogo. La identidad nativa completa todavía requiere la identidad exacta del proveedor, el destino y el modelo respaldado por capacidades; una puerta de enlace no hereda Responses Lite, multiagente o ventanas nativas de su nombre. La elección nativa Astra `ultra` de Codex se conserva: es un modo de delegación de cliente convertido en un esfuerzo de cable soportado, distinto del [Lista de esfuerzo del modelo API](https://developers.openai.com/api/docs/models/gpt-6-astra). La normalización de catálogos no reescribe los ajustes de subprocesos existentes. Las pinzas de esfuerzo nativas de tiempo de solicitud permanecen solo canónicas.

Cuando el mapa `codexAccountNamespaces` está vacío, las filas de selector calificadas para la cuenta están desactivadas. Si se omite `codexAccountPickerEnabled` con un mapa no vacío, se tratan como habilitados para la compatibilidad con versiones anteriores. Establezca el valor en `false` para ocultar filas calificadas generadas y restaurar filas nativas desnudas en el selector sin eliminar asignaciones ni deshabilitar el enrutamiento exacto `<selector>/<native-openai-model>`.

Las entradas API GPT-5.6 y Daybreak usan 1.050.000 entradas de contexto / 922.000 entradas máximas, y los identificadores del selector `*-pro` se resuelven en el modelo de cable base con `reasoning.mode: "pro"` mientras que los registros, el uso y el estado del selector mantienen el identificador virtual. El catálogo API se fija a exactamente diez ids: `gpt-5.5`, `gpt-5.6`, Sol/Terra/Luna, sus tres ids virtuales Pro, `daybreak-red-latest`, y `daybreak-blue-latest`; no hay alias `gpt-5.6-pro` genérico. Las solicitudes compactas mantienen el nivel seleccionado pero envían el modelo base sin un objeto de razonamiento.

Seleccione la ruta de credenciales representada por el identificador de selector. Cambiar Pool / Direct en la página de Proveedores; `<selector>` a continuación es una etiqueta pública elegida por el usuario mapeada a través de `codexAccountNamespaces`:

```text
gpt-5.6-sol                         # bare Codex-login route via Pool or Direct
<selector>/gpt-5.6-sol              # stored Codex account mapped by that selector
openai-apikey/gpt-5.6-sol           # API key
openai/gpt-daybreak-blue-latest     # explicit Codex-forward custom row (272,000 by default, up to 872,000)
<selector>/gpt-daybreak-blue-latest # account-qualified native id, only when that account reports it
openai-apikey/daybreak-blue-latest  # separate API-key route (1,050,000 / 922,000)
```

Instalación y configuración nuevas sin modo guardado predeterminado a Pool. Las configuraciones actuales usan el marcador 2 y retienen la fuente v1 enviada en `~/.opencodex/config.json.pre-openai-tiers-v2.bak`; restaurarla con:

```sh
cp ~/.opencodex/config.json.pre-openai-tiers-v2.bak ~/.opencodex/config.json
```

Las configuraciones anteriores de tres proveedores v1 migran automáticamente a la fila de una sola opción.

<a id="desktop-remote-allowlist-limitation"></a>

## Limitación de lista remota de escritorio

Si `codex debug models` y app-server `model/list` contienen un modelo enrutado pero Desktop no lo muestra, compruebe el [incidencia de Codex #19694](https://github.com/openai/codex/issues/19694) anterior. Con la directiva remota `use_hidden_models` activa, Desktop puede mantener solo los id en su lista nativa `available_models` y también puede mostrar filas nativas cuya visibilidad de catálogo es `hide`. Las actualizaciones de catálogo y los reinicios proxy solos no pueden cambiar esa directiva de renderizador.

Para un modelo enrutado equivalente, opencodex ofrece un modo de combo con alias nativo que exige activación explícita y está desactivado de forma predeterminada. Publica una identificador desnuda listada con una etiqueta de visualización personalizada honesta y rutas que exactas identificador a través del combo configurado antes del enrutamiento canónico OpenAI. También omite las filas nativas desnudas deshabilitadas del catálogo efectivo mientras existen alias de compatibilidad, por lo que Desktop no puede resucitarlas ignorando `visibility`. Consulte [Codex Compatibilidad con la lista nativa de equipos de escritorio](/es/guides/combos/#codex-desktop-native-allowlist-compatibility) para el comando, la semántica de la clave de inhabilitación y las restricciones de seguridad.

<a id="what-this-means-for-a-disabled-native-model"></a>

### Lo que esto significa para un modelo nativo desactivado

De forma predeterminada, sin un alias nativo configurado, deshabilitar un identificador GPT nativo sin calificar no lo elimina del catálogo. La fila se queda con `visibility: "hide"`, que `/v1/models` y el tablero de instrumentos honran, dejan de enumerar el modelo, mientras que Desktop, bajo la política anterior, puede seguir mostrándolo. Por lo tanto, el modelo aún se puede elegir en Desktop después de deshabilitarlo, y las superficies no están de acuerdo sobre si existe.

La selección no se rechaza por estar deshabilitado. `disabledModels` controla la visibilidad del catálogo, no la admisión, por lo que la solicitud se enruta según las reglas ordinarias como si el modelo estuviera habilitado: el turno se ejecuta en el modelo que deshabilitó o falla en cualquier ruta que se resuelva. De cualquier manera, el resultado no es el que implica la palanca.

La fila se conserva deliberadamente porque contiene los metadatos reales del proveedor: al habilitar de nuevo el modelo se restauran esos datos. Para omitir filas nativas deshabilitadas sin un alias nativo, configura `"omitDisabledNativeModels": true` en `config.json` y ejecuta `ocx sync`. La opción está desactivada de forma predeterminada. La sincronización, la caché generada y el descubrimiento HTTP con formato de Codex omiten esas filas, pero conservan una plantilla nativa de herencia validada por separado. Así, las filas enrutadas mantienen sus metadatos de entrada y herramientas, incluso cuando la única fila que servía de plantilla está deshabilitada. Las solicitudes directas a un identificador nativo deshabilitado siguen enrutándose con normalidad. Un combo `nativeAlias` conserva su comportamiento de omisión independientemente de este ajuste.

Si el `config.toml` de Codex fija un `model` raíz que este proxy no expone —entre ellos un modelo deshabilitado—, cada sesión nueva empieza en un modelo que opencodex no sirve. `ocx doctor` lo informa bajo **Exposición del modelo predeterminado de Codex**, como advertencia y no como fallo, e indica cuándo no pudo determinar en absoluto el conjunto expuesto.

<a id="integration-path"></a>

## Ruta de integración

`ocx init`, `ocx start`, y `ocx sync` cablear la configuración y el catálogo compartidos de Codex en el proxy; ver
[Integración con Codex](/es/guides/codex-integration/) para inyección de configuración, sincronización de catálogo, shims, WebSocket fallback, y restaurar la mecánica.

<a id="native-quota-fallback-limitation"></a>

## Limitación de reserva de cuota nativa

Cuando la aplicación Codex agota su cuota nativa de cinco horas, puede cambiar a un modelo de reserva y en gris las otras filas en su selector. Informado en [#2813](https://github.com/lidge-jun/opencodex/issues/2813), esa puerta también oculta opencodex filas enrutadas, a pesar de que utilizan credenciales de proveedor no relacionadas y no consumen ninguna de la cuota ChatGPT.

Esta puerta es aplicada por el cliente antes de que una solicitud llegue al proxy, por lo que opencodex no puede levantarla. Las filas enrutadas se escriben con `visibility: "list"`, el filtrado de catálogo consulta solo `disabledModels` y el `selectedModels` de cada proveedor, y ningún valor de cuota participa en la visibilidad enrutada.

La selección de un modelo enrutado explícitamente no pasa por el selector. Fije el modelo en `config.toml`:

```toml
model = "anthropic/claude-sonnet-5"
```

o enviarlo directamente:

```bash
ocx access test anthropic/claude-sonnet-5 --protocol responses
```

Ambos caminos encaminan correctamente **Una vez que la solicitud llega al proxy** - esa parte está cubierta por pruebas. La aplicación de escritorio Codex, sin embargo, no envía el modelo configurado mientras el modo de reserva está activo: decide la reserva de su propia encuesta `wham/usage` (`luna_reserve` más un límite adicional permitido `gpt-reserve`) y fuerza la configuración del modelo a `gpt-reserve` antes de que la solicitud se vaya, por lo que la ruta `config.toml` se anula en la aplicación. Utilice `ocx access test`, Claude Code a través del proxy (`ocx claude`), o cualquier cliente `/v1` directo hasta que se restablezca la ventana. Véase [Modelos encaminados durante el modo de reserva Codex](/es/guides/codex-integration/#routed-models-during-codex-reserve-mode).

<a id="why-routed-models-show-up"></a>

## Por qué aparecen los modelos enrutados

El selector de modelos de Codex espera entradas de catálogo en forma de Codex. opencodex construye entradas enrutadas clonando una plantilla de modelo nativa Codex y reemplazando la identidad del modelo enrutado:

```text
slug = "anthropic/claude-sonnet-..."
display_name = "anthropic/claude-sonnet-..."
visibility = "list"
```

El clon mantiene campos de análisis estrictos, como niveles de razonamiento, tipo de shell, banderas de soporte API e instrucciones base. opencodex luego elimina las capacidades solo nativas que la ruta no puede cumplir, incluidos los metadatos de nivel de servicio OpenAI.

<a id="current-stable-model-coverage"></a>

## Cobertura actual del modelo estable

El conjunto de reserva nativo incluye `gpt-5.5` y GPT-5.6 Sol / Terra / Luna. Para la familia GPT-5.5, opencodex conserva las entradas en vivo más ricas del catálogo Codex instalado y solo sintetiza una entrada faltante. La instantánea de flujo ascendente agrupada se usa solo para GPT-5.6, donde proporciona la identidad real por modelo y los metadatos en lugar de una aproximación de plantilla anterior.

| Ruta | Identificadores de selección y metadatos de catálogo |
| --- | --- |
| Inicio de sesión de Codex (filas por cuenta desactivadas) | Identificadores nativos sin prefijo como `gpt-5.6-sol`, `gpt-5.6-terra` y `gpt-5.6-luna`; `codexAccountMode` selecciona Pool o Direct. Las filas GPT-5.6 tienen una ventana predeterminada de 272.000 tokens, ampliable a 872.000. `gpt-6.1-terra` tiene 500,000 de forma predeterminada y 872,000 en contexto largo. |
| Codex inicio de sesión (filas calificadas por cuenta habilitadas con selectores elegibles) | Una fila `<selector>/<native-openai-model>` por selector elegible y modelo nativo compatible; cada fila usa solo su cuenta asignada, y las filas nativas desnudas están ocultas para el selector. Se conservan los metadatos nativos y las ventanas de contexto. |
| Codex inicio de sesión (explícita fila de Daybreak forward) | `openai/gpt-daybreak-blue-latest` solo cuando la fila exacta `customModels` está configurada en el proveedor canónico `openai`. Comprueba el acceso a Daybreak, envía el modelo compatible con Blue seleccionado y utiliza la instantánea de capacidad Sol fijada (ventana predeterminada de 272.000 con compactación a los 244.800, o ventana ampliada a 872.000 con compactación a los 784.800). |
| OpenAI (clave API) | Los modelos con espacio de nombres incluyen `gpt-5.5`, `gpt-5.6`, Sol/Terra/Luna, los identificadores virtuales `*-pro` y los alias Daybreak (1.050.000 de contexto y 922.000 de entrada máxima). `openai-apikey/gpt-6.1-terra` añade 1,050,000 de contexto y 128,000 de salida máxima. |
| OpenRouter | `openrouter/openai/gpt-5.6-sol`, `openrouter/openai/gpt-5.6-terra`, `openrouter/openai/gpt-5.6-luna` (922.000) |
| OpenRouter | `openrouter/openai/gpt-6.1-terra` (1,050,000) |
| Cursor | La reserva estática incluye `cursor/gpt-5.6-sol`, `cursor/gpt-5.6-terra` y `cursor/gpt-5.6-luna` (1.000.000), más filas regulares/rápidas para Grok 4.5, 4.6 y 4.7 (500.000); 4.6 y 4.7 agregan `xhigh`, y el descubrimiento de cuenta real decide qué filas permanecen visibles. |
| xAI | El descubrimiento en vivo es autoritario. El catálogo alternativo incluye `xai/grok-4.6` y `xai/grok-4.7` y por defecto a `xai/grok-4.5`; los tres tienen ventanas de 500.000 tokens. Grok 4.6 y 4.7 exponen `low` / `medium` / `high` / `xhigh` (por defecto aguas arriba: `high` ), mientras que Grok 4.5 se detiene en `high`. |

Las entradas GPT-5.6 fijadas preservan la escalera aguas arriba exacta. Sol y Terra exponen `low` a través de `ultra`; Luna se detiene en `max`. Sol tiene el valor predeterminado de `low`, mientras que Terra y Luna tienen el valor predeterminado de `medium`. La fila explícita de Daybreak Blue en Codex hereda los niveles de razonamiento y el valor predeterminado de Sol salvo que se configuren otros. Con `reasoningEfforts: []`, no se anuncia ningún nivel ni valor predeterminado. `ultra` es una opción orientada al cliente para un razonamiento máximo más delegación proactiva y llega al backend como `max`. Una entrada de selector solo significa que el catálogo está listo: la cuenta conectada o la clave API aún deben tener derecho a usar ese modelo.

<a id="native-and-routed-model-toggles"></a>

## Conmutadores de modelo nativo y enrutado

Cuando la detección oculta modelos nuevos o los añade a una selección personalizada, conserva esas decisiones automáticas mientras los modelos figuren en la lista activa o en el historial de bajas. Las actualizaciones posteriores pueden retirar las entradas automáticas que ya no figuran en ninguna de las dos listas. Se conservan las opciones anteriores sin marcar y las listas editadas.

La página Modelos del panel de control expone `disabledModels` alterna para ids nativos desnudos y `provider/model` ids enrutados. Los identificadores `<selector>/<native-openai-model>` calificados para la cuenta también son compatibles con `disabledModels`, pero el panel de control no enumera ni cambia esas filas de selector exactas; agréguelas a la configuración manualmente:

- Los identificadores de ruta son namespaced (`provider/model` ). Deshabilitar uno lo excluye del catálogo sincronizado y `/v1/models`.
- Los identificadores nativos calificados para la cuenta usan `<selector>/<native-openai-model>`. Agregar uno a `disabledModels` oculta solo esa fila del selector.
- Los identificadores nativos de GPT no llevan prefijo. Deshabilitar uno conserva su entrada del catálogo con `visibility: "hide"` para poder volver a habilitarla después; oculta del descubrimiento tanto la fila sin prefijo como cada copia que especifica un selector para ese modelo.
- Si hay al menos un combo con alias nativo, las filas nativas sin prefijo deshabilitadas se omiten del catálogo en lugar de conservarse ocultas, porque las versiones de Desktop afectadas ignoran esa marca de ocultación. La página Modelos también omite una fila nativa sin prefijo cuando un alias nativo ocupa su identificador; por eso esa fila no muestra un interruptor nativo. Solo las filas no sustituidas por un alias conservan su interruptor. Al volver a habilitar una de esas filas, la sincronización restaura sus metadatos nativos originales o actuales.
- Las filas nativas no sombreadas provienen del conjunto estático admitido, por lo que un modelo no sombreado desactivado permanece visible en el panel y se puede volver a activar.

El pase de visibilidad se ejecuta después de las actualizaciones de instantáneas, y la administración API actualiza el catálogo y fuerza la caché del modelo de Codex después de un cambio.

<a id="multi-agent-surface-mode"></a>

## Modo de superficie multiagente

El control Models-page v1/base/v2 cambia qué superficie de colaboración Codex usa cada entrada del selector; vea [Superficie del subagente](/es/guides/sub-agent-surface/) para el modo canónico, la delegación, la herencia, la reserva y el comportamiento de la tarea cifrada.

<a id="reasoning-top-tiers"></a>

## Razonamiento de los niveles superiores

La visibilidad del nivel de razonamiento es independiente del modo de superficie v1/base/v2. Las entradas con capacidad de razonamiento generadas anuncian `max` para que los sobresueldos directos de esfuerzo de subagente validen; las entradas enrutadas generadas actuales y las entradas GPT nativas más antiguas también anuncian `ultra`. Se conservan escaleras GPT-5.6 aguas arriba exactas, por lo que Luna tiene `max` pero no `ultra`.

En el cable, los adaptadores enrutados mapean o sujetan niveles no compatibles. Para los modelos nativos más antiguos cuya escalera real se detiene en `xhigh`, `nativeEffortClamp` asigna una selección directa de `max` o `ultra` a `xhigh` (por ejemplo, GPT-5.5). Sol, Terra y Luna tienen un verdadero `max` peldaño.

El backend de ChatGPT acepta niveles desde `none` hasta `max`, así que una solicitud nativa nunca reenvía `ultra` literalmente. Los modelos nativos con un nivel real `max` reciben `max`, incluidos Astra, GPT-6.1 Sol y GPT-6.1 Terra aunque anuncien `ultra`; los antiguos, como GPT-5.5, reciben `xhigh` como se explicó arriba. Esto se aplica tanto a `/v1/responses` como a `/v1/chat/completions`. Esa normalización nativa no afecta a los identificadores enrutados: un paso directo OpenAI Chat enrutado puede copiar `reasoning_effort: "ultra"` al proveedor sin cambios, mientras que el adaptador traducido ordinario convierte `ultra` en `max`.

La publicidad del catálogo de los dos niveles superiores es incondicional: `ocx sync` ya no elimina `max` o `ultra` cuando el binario Codex instalado es demasiado viejo para ofrecerlos: las versiones Codex sin esos peldaños están fuera de soporte, y ocultarlos de los clientes actuales cuesta más de lo que compra. Otros peldaños todavía se intersectan con la escalera de entorno de ejecución observada, y un diagnóstico de pinza registrado por un binario anterior deja de aplicarse una vez que el binario en esa ruta informa una versión diferente (el caso de actualización en el lugar), por lo que `ocx status` y `ocx doctor` dejan de advertir sobre una pinza que el entorno de ejecución actualizado ya no necesita. La visibilidad del catálogo no es un derecho: la publicidad `max` / `ultra` no garantiza que la cuenta ascendente o el proveedor acepte el nivel, y para los modelos nativos más antiguos cuya escalera real se detenga en `xhigh`, la limitación aplicada al protocolo descrita antes aún mapea la selección en el momento de la solicitud.

<a id="auto-speed"></a>

Un modelo GPT recién publicado puede funcionar antes de que OpenCodex incluya sus datos. Cuando la lista de modelos de su cuenta ya lo contiene, OpenCodex usa los niveles de razonamiento de esa lista. Hasta entonces envía `max` sin cambios en GPT-5.6 y posteriores, y lo reduce a `xhigh` en modelos anteriores. OpenAI puede rechazar `max` si el modelo nuevo no lo admite. OpenCodex también lee el formato de `models_cache.json` que escriben las versiones actuales de Codex.

## Velocidad automática

Activa **Velocidad automática** en **Modelos → Configuración del modelo** y actualiza la lista de modelos
del cliente. En los modelos con Fast o Ultrafast, elige **Auto** en el selector de velocidad
del cliente. **Usar Auto por defecto** cambia la selección inicial del catálogo.
El cliente puede conservar su propia elección.
Si la solicitud omite `service_tier`, se sigue aplicando la política de Fast. Por ejemplo,
si se fuerza Fast, una ruta compatible puede enviar `priority`. Las opciones manuales mantienen su comportamiento habitual.
Al desactivar la función, solo se recupera la velocidad anterior si el modelo aún la admite.

Al elegir **Auto**, OpenCodex selecciona primero la ruta y la cuenta habituales. Después elige la
velocidad permitida más rápida que, según la previsión, respeta la reserva en todas las ventanas.
La reserva inicial es del 5 %. Admite enteros de 0 a 99. Con la función activa, el comando
`ocx config set autoSpeed.quotaReservePercent 10` fija un objetivo de consumo del 90 %.
Si los ajustes de Auto no son válidos, `ocx config set` y `ocx config import` conservan la configuración guardada.
Si ya se agotó la cuota de alguna ventana, Auto usa la velocidad estándar incluso con una reserva del 0 %.

Los modelos de una misma cuenta de suscripción de Codex comparten la cuota. Auto conserva el consumo
total de la cuenta y estima la velocidad a partir de los intervalos en que el proxy solo envió
solicitudes al modelo elegido. Usa el modelo enviado al proveedor, de modo que una solicitud directa
y un Combo con ese mismo destino pueden compartir datos. El consumo de un modelo en Fast no sirve
para determinar el de otro en Fast.

Para GPT-6.3 Astra, Auto usa el consumo observado en Fast cuando está disponible. En los intervalos
etiquetados como GPT-6.3 Astra a velocidad estándar, estima que Fast consumiría el doble.
La lectura de la cuenta ya refleja el coste de cada modelo. Auto nunca divide esa lectura por un
multiplicador del modelo.

Supongamos que Auto ha etiquetado **todos los intervalos** de la previsión como GPT-6.3 Astra
a velocidad estándar. Si la cuenta ya ha usado el 60 % y al ritmo estándar consumiría otros
16 puntos porcentuales, la previsión con Fast es del 92 % (60 + 2 × 16), dentro del objetivo
predeterminado del 95 %. El uso de otros modelos o un intervalo sin etiqueta, como el primero
tras un reinicio, pueden cambiar la estimación.

El archivo local conserva las muestras recientes y los identificadores de los modelos en forma de hash
hasta un máximo de 8 MiB. Cuentan los envíos con esa cuenta en modelos
que comparten su cuota, incluidas las solicitudes manuales y las de compactación nativa. Se excluyen
los rechazos locales y las pasarelas de pago por uso. La previsión abarca desde la última lectura
hasta el reinicio de la cuota. Al renovar las credenciales de la misma cuenta se conserva el historial.
Si baja el porcentaje de uso, Auto descarta la tendencia de esa ventana aunque falte la hora de
reinicio. Si dos lecturas del mismo instante incluyen horas de reinicio válidas pero indican
porcentajes distintos, también se reinicia la tendencia. Un aumento sin hora de reinicio no modifica el historial.
Si una ventana deja de aparecer antes del reinicio previsto, Auto usa la velocidad estándar
hasta que vuelva a tener datos suficientes o termine ese período.

Cada ventana requiere al menos tres lecturas del período actual. Se necesitan al menos dos intervalos
con el modelo elegido que sumen 30 minutos para una ventana de cinco horas o seis horas para una
semanal o mensual. Pueden ser intervalos separados. Si se mezclan modelos o se desconoce su identidad,
como en historiales antiguos, el consumo cuenta para la cuota de la cuenta, pero esos intervalos
no sirven para alcanzar el mínimo. Si el consumo ha aumentado últimamente, Auto necesita que
parte del aumento corresponda a un intervalo en el que solo se haya usado el modelo elegido.
Por ejemplo, tras varios días de usar solo GPT-6.3 Astra, al volver a GPT-6.2 Astra, Auto
puede empezar a velocidad estándar hasta que detecte consumo reciente de ese modelo.

Si la lectura de la cuota no cambia y el intervalo no tiene una velocidad asignada, el intervalo
no suma consumo a la previsión. Un envío realizado hasta 15 minutos antes de su inicio puede
influir en la velocidad asignada. Si se usó otro modelo en ese envío, Auto puede incluir en la
previsión el consumo estimado del modelo elegido durante ese intervalo.

Con datos insuficientes o desactualizados, claves de API o cuotas que no se pueden comparar, Auto
utiliza la velocidad estándar. Esto incluye las solicitudes directas y de Combo que usan Chat
o Messages de forma nativa. El proxy quita la opción Auto antes de enviarlas y solo registra
la velocidad estándar cuando comienza el envío.
Ultrafast también requiere permiso para la credencial en uso.
Si la política de la solicitud excluye a esa cuenta de Ultrafast, Auto usa Fast cuando está
permitido y la cuota alcanza hasta el reinicio. En los demás casos usa la velocidad estándar.
Auto vuelve a comprobar la política en cada reintento.
Si el permiso de Ultrafast caduca mientras la solicitud espera en la cola, el proxy rechaza ese envío.
El destino del Combo sigue disponible para la siguiente solicitud.

Los detalles de las solicitudes enviadas muestran la velocidad elegida, la enviada y, cuando está disponible,
la previsión de cada ventana. Si supera el 100 %, se prevé que la cuota se agote antes del reinicio.
La demanda puede variar y otros clientes también pueden consumir cuota.

<a id="fast-tier-rules"></a>

## Reglas de nivel rápido

Codex almacena el modo rápido como:

```toml
service_tier = "fast"

[features]
fast_mode = true
```

Pero el catálogo de modelos y el identificador de nivel de solicitud en entorno de ejecución usan `priority`. opencodex preserva esa división. Los modelos de transferencia nativos OpenAI mantienen un soporte rápido; los proveedores enrutados tienen acceso a la capacidad: `service_tier` se elimina solo cuando el proveedor declara `supportsServiceTier: false` (el registro clasifica los canónicos OpenAI como `true`, DeepSeek y Volcengine Ark como `false`), mientras que las puertas de enlace personalizadas no clasificadas mantienen intactos los valores suministrados por el llamante y nunca reciben una inyección. Una puerta de enlace personalizada puede optar a nivel mundial con `supportsServiceTier: true`, o por poco con `modelSupportsServiceTier: { "verified-model": true }`; un `false` exacto reduce un predeterminado de proveedor de `true`, mientras que el nivel de proveedor `false` permanece cerrado por error. La misma decisión final del adaptador/modelo controla tanto los metadatos del catálogo como la inyección en entorno de ejecución, por lo que la opción rápida nunca se anuncia donde no se puede cumplir. Un destino `openai-chat` puede autorizar todos los modelos elegibles con `chatServiceTier: true`, o autorizar solo modelos exactos con `modelSupportsServiceTier`; Responses rutas no necesitan esa autorización de cable de chat adicional.

<a id="selecting-flex-in-codex"></a>

### Seleccionar Flex en Codex

En la API oficial de OpenAI (Responses con una clave de API), elige tu modelo habitual y
selecciona **Flex** en su menú de velocidad. No necesitas otro proveedor ni otra clave de API.
Mantén el modo Fast global de OpenCodex en **Auto** (`fastMode` sin configurar): `true`
envía `priority` y `false` elimina `service_tier`, aunque el selector siga ofreciendo Flex.
El menú anuncia Flex solo para los modelos exactos de la
[tabla de precios Flex de OpenAI](https://developers.openai.com/api/docs/pricing?latest-pricing=flex),
como `gpt-6-sol`. GPT-6.2 Astra y Sol conservan sus opciones existentes. Standard sigue
siendo el valor predeterminado. Batch es una API de trabajos asíncronos separada, no una
velocidad interactiva.

Si OpenAI devuelve **429 Resource Unavailable**, vuelve a intentarlo más tarde con Flex o
elige Standard si te importa más la latencia que el precio. La ruta directa no cambia la
velocidad ni rota claves de API por falta de capacidad compartida de Flex. Un reintento
configurado con la misma clave conserva Flex. Las estimaciones de uso aplican los precios
publicados de Flex cuando la respuesta oficial confirma ese nivel, salvo que tengan
precedencia los precios de modelo definidos por el operador o los cargos por créditos del
proveedor. Cuando se aplican los precios publicados de Flex, las escrituras de caché sin una
duración de facturación distinguible quedan sin estimar.

Para otros proveedores y modelos enrutados cuya compatibilidad con `service_tier: "flex"` esté
verificada, declara Flex junto con la configuración existente de Fast. Combina estos campos
con la entrada **existente** de `providers.nanogpt`; no reemplaces su URL ni sus credenciales:

```json
{
  "modelSupportsServiceTier": { "openai/gpt-6-luna": true },
  "fastWire": {
    "kind": "service-tier",
    "canonicalToWire": { "priority": "priority", "flex": "flex" },
    "foreignCallerTiers": "verbatim"
  }
}
```

En una ruta `openai-responses` apta, la fila Luna anuncia Standard, Fast y Flex en el selector
de velocidad de Codex. Para `openai-chat`, añade `chatServiceTier: true` **solo si** el endpoint
Chat Completions acepta niveles de servicio indicados por el cliente. La asignación `fastWire`
se aplica a **todo el proveedor**: otros modelos aptos para niveles de servicio dentro de la misma
entrada `providers.nanogpt` también pueden anunciar Flex cuando se publican como filas enrutadas
ordinarias, aunque no aparezcan en `modelSupportsServiceTier`. Ese mapa no es una lista que excluya
a los demás modelos aptos. Las filas de espacios de nombres de Combos y de alias nativos **no**
publican Flex. Verifica la compatibilidad de **cada** modelo enrutado ordinario apto; si solo Luna
admite Flex, usa una entrada de proveedor separada sin otros modelos aptos para Fast.
La compatibilidad con Fast no implica compatibilidad con Flex.

Mantén el modo Fast global de OpenCodex en **Auto** (`fastMode` sin configurar): forzar Fast o
Default reemplaza la elección Flex del cliente. Después de `ocx sync`, actualiza la lista de
modelos de Codex. Selecciona **Flex** en el selector de velocidad o usa
`/model <routed-id> --speed=flex` en Codex CLI. Es un nivel seleccionable, no un valor predeterminado
forzado por modelo: cambiar de modelo no activa Flex automáticamente. Se reenvía como
`service_tier: "flex"` y el proveedor puede rechazarlo. La disponibilidad, el costo y la latencia
dependen del proveedor; ni el menú ni una solicitud prueban por sí solos qué nivel se facturó.

<a id="selecting-ultra-fast-in-codex-desktop"></a>

### Selección ultra rápida en el escritorio Codex

Para un proveedor que admita `service_tier: "ultrafast"`, declare esa asignación de cables una vez. opencodex publica entonces **Ultrafast** en el menú de velocidad nativo Codex del modelo enrutado; no hay necesidad de editar `opencodex-catalog.json` después de cada sincronización. Por ejemplo, fusione estos campos en un proveedor API configurado para GPT-6.1 Sol:

```json
{
  "models": ["gpt-6.1-sol"],
  "modelSupportsServiceTier": { "gpt-6.1-sol": true },
  "fastWire": {
    "kind": "service-tier",
    "canonicalToWire": { "priority": "priority", "ultrafast": "ultrafast" },
    "foreignCallerTiers": "verbatim"
  }
}
```

La asignación se aplica a todos los modelos Fast-elegibles en ese proveedor. Utilice una entrada de proveedor independiente si solo algunos de sus modelos son compatibles con Ultra Fast. Mantenga el modo rápido de opencodex en **Auto** (omit `fastMode` ) para que la selección de velocidad de la aplicación llegue al proveedor; forzó a Fast a enviar `priority`, y forzó a Default a dejar caer el nivel. Actualizar el catálogo de modelos, reiniciar el escritorio Codex si todavía tiene la lista anterior, seleccione el modelo enrutado y luego elija **Ultrafast** en su menú de velocidad. El estándar sigue siendo el valor predeterminado.

Solo un cable `service-tier` elegible con una asignación explícita de `ultrafast → ultrafast` agrega esta opción a las filas enrutadas; el soporte Fast ordinario o un nombre similar a GPT es insuficiente. La eliminación de la asignación o la desactivación del soporte de nivel de servicio de ese modelo elimina la opción enrutada generada tanto del catálogo como de la caché en la siguiente sincronización exitosa. La declaración activa también controla la opción Ultra Fast cuando Codex carga su lista de modelos sobre HTTP.
[Fast y Ultrafast para combos](/es/guides/combos/#fast-and-ultrafast-in-codex)

Para solicitudes del Pool nativo de Codex, Ultra Fast usa solo cuentas cuya lista autenticada concede ese nivel para el modelo. Las cuentas con una ventana de uso agotada quedan excluidas, incluso si tienen créditos habilitados. `ultraFastAccountIds` puede restringir las cuentas permitidas (por ejemplo, `["work-account"]`); si se omite permite todas las cuentas elegibles y una lista vacía desactiva Ultra Fast para el Pool. La lista en vivo se consulta con una versión de cliente suficientemente reciente para incluir todas las filas GPT-6.x fijadas. El editor del panel o `ocx system settings --ultra-fast-accounts <all|none|id[,id...]>` permite modificarla. Los valores incorrectos con identificadores recuperables se rescatan; los irrecuperables y `null` persistido desactivan Ultra Fast para el Pool y se señalan en el panel. OpenCodex vuelve a comprobar la lista permitida activa y la ventana de uso antes de enviar una solicitud. Si no hay ninguna cuenta elegible, la solicitud se rechaza antes de generar.

Para filas enrutadas, `ultraFastTier` conserva los niveles Ultra Fast suministrados de forma independiente desde la misma fila persistente exacta; los niveles enrutados generados no se tratan como proporcionados por el operador. Para las filas nativas sin calificar `gpt-6-astra`, `gpt-6.1-sol`, `gpt-6.2-astra` y `gpt-6.2-sol` y sus clones vinculados a la cuenta de confianza, habilitar `ultraFastTier` ofrece Ultrafast tanto en el catálogo generado como en la lista en vivo de `/v1/models?client_version=…`, sin cambiar el nivel predeterminado nativo. Si la lista observada y confirmada de una cuenta no incluye el modelo, se retira la opción Ultrafast generada para su fila; sin observación se mantiene el comportamiento del interruptor. Al deshabilitarlo, solo se retiran los metadatos de nivel nativo rastreados según se generan; se conservan los descriptores de nivel nativo suministrados o editados de forma independiente.

La [guía de velocidad de OpenAI](https://learn.chatgpt.com/docs/agent-configuration/speed#ultrafast-mode) documenta Ultrafast para GPT-6.2 Astra y Sol, además de GPT-6 Astra y GPT-6.1 Sol. El acceso a la API y el [plan y acceso al espacio de trabajo de Codex](https://learn.chatgpt.com/docs/agent-configuration/speed) son independientes. La elección del menú no otorga acceso al proveedor ni garantiza la velocidad medida; Ultra Fast aumenta el uso / costo, y los requisitos de características propias de Codex aún se aplican.

<a id="subagent-selection"></a>

## Selección de subagentes

Codex ordena las entradas del catálogo visibles en el selector por `priority` ascendente y anuncia las cinco primeras como alternativas de modelo para `spawn_agent`. La página Subagentes del dashboard permite seleccionar y guardar hasta cinco identificadores nativos sin prefijo o identificadores `provider/model` enrutados. Un `subagentModels` configurado manualmente también acepta identificadores `<selector>/<native-openai-model>` que especifican una cuenta. El dashboard conserva esos identificadores exactos al guardar la lista, incluso si sus modelos ya no están disponibles en el catálogo actual. opencodex asigna prioridades bajas de catálogo en el orden seleccionado; cuando están habilitadas las filas del selector por cuenta, las selecciones nativas sin prefijo se expanden a grupos por selector. Los demás modelos siguen siendo invocables mediante su identificador exacto.

La lista de modelos destacados está separada de la selección **Delegación de subagentes** del Dashboard. Controla que anula Codex ofrece primero; no selecciona un modelo o desencadenar delegación por sí mismo.

<a id="desktop-remote-servers"></a>

## Servidores remotos de escritorio

Codex El modo de servidor remoto del escritorio filtra el selector contra el propio cliente
`available_models` allowlist (activo cuando el control remoto `use_hidden_models` El ajuste está activado). Encaminado Las entradas del catálogo todavía se cargan y sirven - `model/list` devuelve y el CLI incluido lee - pero el renderizador de escritorio deja caer cualquier cosa que no esté en esa lista de permisos solo nativa antes renderizado. opencodex no tiene ningún gancho en esa lista; el error de flujo ascendente se rastrea en
[openai/codex#19694](https://github.com/openai/codex/issues/19694).

Until Desktop expone un control para la lista de permisos:

- Fije el modelo directamente en `~/.codex/config.toml` en la máquina remota, por ejemplo `model = "input/grok-4.5"`. El selector puede mostrar `Custom`, pero las solicitudes aún usan el modelo enrutado configurado.
- Utilice Codex CLI o TUI en lugar del selector de escritorio; no aplican la lista de permisos y la lista de modelos enrutados normalmente.

<a id="refreshing-model-state"></a>

## Estado del modelo refrescante

Si el selector sigue mostrando entradas obsoletas, actualice el catálogo y reinicie la superficie de destino Codex:

```bash
ocx sync
```

opencodex reescribe `models_cache.json` con un envoltorio de caché deliberadamente obsoleto cada vez que cambia la visibilidad del catálogo, la prioridad o los metadatos, por lo que la próxima actualización del modelo Codex lee el nuevo catálogo.

Después de escribir un catálogo o modelo de caché, OpenCodex invalida su observación de aplicación-servidor en caché para que la siguiente solicitud verifique la frescura del proceso nuevamente. Una sincronización de configuración también invalida la observación cuando el contenido del catálogo no cambia. Esta actualización no reinicia los procesos Codex.

## Enrutamiento experimental de Skydive en Windows, macOS y Linux

El selector de modelos de Codex y `ocx sync` no cambian el motor de Skydive.
Para conectarlo, el cliente debe admitir una URL de motor externo y un token
exclusivo de tipo bearer. Aún no se ha verificado la compatibilidad con la
aplicación oficial. Si tu versión no incluye ese ajuste, iniciar el servidor
local no cambia el destino de las solicitudes de la aplicación.

### Elegir un modelo de visión y probar una imagen guardada

Inicia un proxy local de OpenCodex que acepte consultas de modelos y solicitudes
de Responses por la interfaz de bucle local. Desde la raíz del repositorio,
prepara el entorno de Python y sustituye el ID de ejemplo por uno de la lista
que admita imágenes. El proveedor recibirá la imagen y la pregunta y puede
cobrar por la solicitud.

En Windows, usa PowerShell con Python 3.14.

```powershell
bun install --frozen-lockfile
py -3.14 -m venv native/skydive/.venv
.\native\skydive\.venv\Scripts\python.exe -m pip install --only-binary=:all: -r native/skydive/requirements.txt
```

En macOS y Linux, usa los siguientes comandos.

```sh
bun install --frozen-lockfile
python3 -m venv native/skydive/.venv
native/skydive/.venv/bin/python -m pip install -r native/skydive/requirements.txt
```

Después, ejecuta estos comandos en cualquiera de las tres plataformas.

```sh
bun src/cli/index.ts chatgpt skydive list
bun src/cli/index.ts chatgpt skydive set 'provider/vision-model'
bun src/cli/index.ts chatgpt skydive ask --image ./example.png 'Describe the toolbar'
```

La selección se guarda en el directorio de configuración de OpenCodex.
Para usar otro modelo una sola vez, añade `--model <id>` antes de la pregunta.
En Windows y macOS, si sustituyes `--image <file>` por `--screen`, se envía al
proveedor elegido una sola captura de toda la pantalla principal. Cierra las ventanas
con datos privados antes de hacerlo. En macOS necesitas permiso de grabación de
pantalla. Puedes usar `ask` sin configurar un motor externo en la aplicación.

`ask` muestra hasta 8192 caracteres e indica si ha acortado la respuesta. Para usarla en un
script, añade `--json` antes de la pregunta. El campo `status` puede ser `answered`, `not_sent`
(fallo previo al envío) o `unconfirmed` (por ejemplo, si se pierde la respuesta o el proceso
auxiliar devuelve un informe no válido). En este último caso, es posible que el proveedor ya
tenga la imagen. Compruébalo antes de volver a enviarla para evitar un segundo cargo.

### Permitir que un agente de Codex pregunte sobre una imagen

Registra en Codex una herramienta llamada `skydive_ask`. Completa antes los pasos
anteriores, incluido `set`. Indica la ruta absoluta de una carpeta que contenga solo
imágenes que el agente pueda enviar.

```sh
codex mcp add skydive -- bun /absolute/path/to/checkout/src/cli/index.ts chatgpt skydive mcp --root /absolute/path/to/screenshots
```

Después, añade estas líneas a la nueva tabla `[mcp_servers.skydive]` del archivo `config.toml`
de Codex. En Windows, escribe la ruta entre comillas simples.

```toml
cwd = "/absolute/path/to/checkout"
required = true
```

- **Indica siempre en `cwd` una carpeta de confianza.** De lo contrario, la herramienta se
  inicia en el proyecto que Codex tiene abierto y Bun aplica los archivos `bunfig.toml` y
  `.env` que encuentre allí.
- Sin `required`, Codex puede enviar su primera solicitud antes de que la herramienta esté
  lista. Con esa opción, Codex no inicia ninguna sesión mientras la herramienta no pueda
  arrancar, por ejemplo si borras la carpeta de `--root`. Para recuperarlo, ejecuta
  `codex mcp remove skydive`.
- Un `ocx` instalado puede sustituir a `bun` y a la ruta del código fuente. Añade
  `--worker-dir` con la ruta absoluta de la carpeta `native/skydive` de esa misma versión.
  Mantén `cwd`.
- Si usas otro `OPENCODEX_HOME`, escribe `--env OPENCODEX_HOME=/absolute/path` antes de `--`.
  Codex no transmite esa variable por sí mismo.
- Repite `--root` para permitir más carpetas. Usa carpetas locales dedicadas en Windows x64,
  macOS o Linux. No se admite la raíz de una unidad ni del sistema de archivos. La herramienta
  resuelve los alias de las carpetas al iniciarse. Reiníciala si sustituyes una carpeta.

Codex inicia y detiene este proceso con la sesión. No abre ningún puerto y funciona aunque el
entorno aislado impida el acceso a la red a los comandos del shell. El agente envía la ruta
absoluta de una imagen y una pregunta. No puede elegir el modelo, capturar la pantalla, mover
el puntero ni leer archivos fuera de esas carpetas. La herramienta rechaza los enlaces simbólicos
y los puntos de unión dentro de las carpetas, los archivos con varios enlaces físicos y los de
más de 20 MiB. Si no puede verificar la ruta, se detiene antes del envío. El proceso auxiliar
coloca las imágenes transparentes sobre un fondo blanco y elimina los metadatos del archivo
antes de enviar la imagen y la pregunta al proveedor.

Normalmente, Codex pregunta antes de cada llamada, porque la imagen sale de tu equipo.
`codex exec` no puede preguntar, así que cancela la llamada. Para permitir todas las llamadas,
añade `default_tools_approval_mode = "approve"` a la misma tabla. **Una sesión con acceso
completo y las aprobaciones desactivadas nunca pregunta**, aunque ese modo sea `prompt`. Si no
hay pregunta, el agente puede enviar cualquier imagen de esas carpetas y el proveedor puede
cobrar por cada una.

Una respuesta describe una sola imagen guardada y no sirve como posición para hacer clic.
Si el agente también controla una aplicación, debe capturar la ventana de nuevo antes de
actuar. Si el modelo del agente admite imágenes, Codex puede abrir el archivo sin esta
herramienta.

### Cambiar de modelo durante una conexión

Para iniciar el servidor opcional, proporciona un certificado de confianza
para localhost, su clave privada y un archivo con un token aleatorio exclusivo
para el motor. Nunca reutilices credenciales de tu cuenta ni del proveedor.

Sustituye las rutas de ejemplo por las de tus archivos fuera del repositorio.

```sh
bun src/cli/index.ts chatgpt skydive --follow-model --cert /path/to/localhost.pem --key /path/to/localhost.key --token-file /path/to/engine.token
```

En una instalación que incluya esta función, el comando equivalente es
`ocx chatgpt skydive`. Si usas un ejecutable compilado, indica con
`--worker-dir` la ruta absoluta al directorio `native/skydive` de una copia
de confianza. El servidor acepta ofertas HTTPS en
`https://localhost:10101/realtime/sd/v1/connect`.

Cada pregunta envía un fotograma y el texto al proveedor y puede generar
costes. Para cambiar el modelo de la siguiente solicitud, ejecuta
`ocx chatgpt skydive set <id>` en otra terminal que use el mismo directorio
de configuración. La solicitud en curso conserva su modelo. Para fijar uno
durante toda la conexión, sustituye `--follow-model` por `--model <id>`
al iniciar el servidor. Ctrl-C lo detiene. Las conversaciones habituales
de Codex conservan su configuración.

La respuesta predeterminada es una etiqueta breve. Con `--control`, el servidor puede
enviar al cliente una orden de movimiento o clic izquierdo por solicitud sin pedir
confirmación en la terminal. El servidor nunca mueve el puntero local. Usa un cliente
que revise las órdenes antes de ejecutarlas. No se admiten la entrada de voz ni la
automatización continua.
Consulta `native/skydive/README.md` para la instalación y las pruebas sin conexión.
