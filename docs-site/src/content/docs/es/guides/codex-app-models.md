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

Un modelo GPT recién publicado puede funcionar antes de que OpenCodex incluya sus datos. Cuando la lista de modelos de su cuenta ya lo contiene, OpenCodex usa los niveles de razonamiento de esa lista. Hasta entonces envía `max` sin cambios en GPT-5.6 y posteriores, y lo reduce a `xhigh` en modelos anteriores. OpenAI puede rechazar `max` si el modelo nuevo no lo admite. OpenCodex también lee el formato de `models_cache.json` que escriben las versiones actuales de Codex.

## OpenCodex Persistent

**Desactivado por defecto.** Actívalo para un modelo de terceros y elige **Persistent** en Codex. El modelo usa el esfuerzo que le hayas fijado, con independencia del control deslizante de Codex. El proxy de OpenCodex gestiona la ejecución, aplica un límite de tiempo y cuenta todas las llamadas al modelo. Codex sigue ejecutando las herramientas y solicitando las aprobaciones. La [API nativa de Persistent de OpenAI](https://developers.openai.com/api/docs/guides/persistent-reasoning) tiene sus propias reglas sobre plazos y esfuerzo. La ruta nativa de Astra y el sufijo `--persistent` de Claude Code conservan su comportamiento habitual.

### Qué modelos pueden usarlo

Depende del tipo de conexión del proveedor. Es el valor `adapter` de su entrada en `config.json`.

| Conexión | Modelos |
| --- | --- |
| Chat Completions (`openai-chat`) | Cualquier modelo que pueda llamar a herramientas, de un ajuste preestablecido, una pasarela propia o un servidor local. También los que solo aparecen en la lista en línea. |
| Responses (`openai-responses`) | Cualquier modelo que pueda llamar a herramientas, salvo en Azure y Meta. Los modelos de OpenAI con sesión de ChatGPT y los que tienen Persistent nativo conservan el modo nativo. |
| Gemini (`google`) | Los modelos de Google AI Studio con clave y de Google Antigravity, incluidos sus modelos Claude. Se excluyen los modelos de imagen y Vertex AI. |
| Messages (`anthropic`) | Los modelos Claude incluidos en OpenCodex, con su ID exacto. |

No está disponible para modelos a los que se accede mediante un agente local o una sesión del navegador, como Cursor, Devin, Claude Code, Kiro, Microsoft 365 Copilot y todos los agentes ACP. Ejecutan su propio ciclo de herramientas o reenvían solicitudes por su cuenta, así que OpenCodex no puede comprobar cada llamada antes de enviarla ni contarla. Tampoco está disponible para MiMo Free, la entrada `auto` de GitHub Copilot, otros modelos con conexión Messages, combinaciones, alias ni modelos personalizados. El diálogo del modelo en el panel lo indica.

Un modelo sin niveles de esfuerzo conocidos funciona con su propio valor predeterminado. Codex sigue mostrando sus niveles habituales junto a **Persistent**, porque tampoco conoce los del modelo. Un modelo declarado sin niveles muestra uno solo. Si el modelo sí admite niveles, decláralos antes en la opción del mismo diálogo que reemplaza el esfuerzo de razonamiento.

**Configúralo una sola vez por modelo.** Actívalo en el panel como se indica abajo. OpenCodex revisa entonces cada respuesta frente a tu tarea antes de terminar el turno. Con **Persistent** seleccionado en Codex, escribe tu tarea en un solo mensaje de texto, por ejemplo «Explica en una frase por qué flota el hielo». En cada turno puedes usar lenguaje natural sin añadir marcadores ni listas de comprobación. Una política escrita a mano solo incluye esta revisión con `"completionReview": "independent"`. Para desactivar solo la revisión, elimina ese campo, vuelve a cargar la configuración y sincroniza el catálogo.

Antes de volver a una versión anterior, elige un esfuerzo fijo, revoca los permisos en el servidor nuevo y actualiza todos los catálogos. Un proxy antiguo puede interpretar la selección como Max y usar el límite máximo de salida del modelo. Comprueba el destino antes de volver a autorizarlo.

Si usas la API Responses directamente, ni `reasoning.experimental.persistent` ni `reasoning_effort: "persistent"` en el nivel superior activan este modo. Un modelo que lo tiene activado responde con HTTP 400 (`provider_persistent_stopped`). Los demás modelos los tratan como hasta ahora.

1. Parte de un proveedor configurado y habilitado cuyo modelo ya complete una tarea normal con herramientas. El proveedor debe transmitir sus respuestas en streaming. Para Claude con conexión Messages, el ajuste preestablecido `anthropic` exige que indiques explícitamente `authMode: "oauth"` y el de `anthropic-apikey` usa la dirección oficial fija. Una pasarela de Messages propia necesita su propio nombre de proveedor y autenticación con clave, y debe admitir el modelo exacto, el formato de razonamiento de ese modelo, las llamadas a herramientas en streaming y la [conservación del razonamiento](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks). La mayoría de los modelos usan [razonamiento adaptativo y nivel de esfuerzo](https://platform.claude.com/docs/en/build-with-claude/effort). Opus 4.6, Sonnet 4.6 y Haiku 4.5 usan un presupuesto de razonamiento.
2. En el panel, abre **Modelos** y pulsa **Editar** en la fila del modelo. Elige **Esfuerzo que usa** y activa **Modo Persistent**. El cambio se guarda al momento, sin pulsar **Aplicar**, y la fila muestra **Persistent activo** con el nivel. Los niveles por encima del `effortCap` global aparecen como no disponibles. El diálogo indica la dirección y el inicio de sesión que permite. Si después cambias esa dirección, la autenticación o las cabeceras estáticas del proveedor, el modo se desactiva hasta que vuelvas a activarlo. En un dispositivo que usa los modelos de otro OpenCodex, cambia el ajuste allí. En **Límites por tarea** puedes cambiar **Continuaciones automáticas**, **Límite de tiempo (minutos)** y **Llamadas al modelo**, y pulsar **Guardar límites**. **Usar predeterminados** recupera los [valores predeterminados](#limits-and-cost). La tarea en curso conserva sus límites. Las tareas nuevas usan los guardados, y un límite más alto se aplica cuando vuelves a abrir Codex. Al cambiar el esfuerzo se conservan todos los límites. Al desactivar el modo se restablecen. Continúa con el paso 3.

   Si prefieres fijar tú los límites de entrada o de salida, o prescindir de la revisión, incorpora este fragmento a la entrada del proveedor en `config.json`. Incluye solo los identificadores de los modelos que uses. Conserva las credenciales y el resto de la configuración. No añadas `persistent` a la lista de niveles de razonamiento de estos modelos.

```json
{
  "modelPersistent": {
    "your-model-id": {
      "target": { "adapter": "openai-chat", "baseUrl": "https://api.example.com/v1", "auth": "bearer" },
      "effort": "high",
      "completionReview": "independent",
      "budgetSeconds": 86400,
      "maxRequests": 300,
      "maxInputBytes": 629145600,
      "maxOutputTokens": 8192,
      "maxContinuations": 10
    }
  }
}
```

   Para Claude con conexión Messages, no incluyas `adapter` en el destino.

```json
{
  "modelPersistent": {
    "claude-opus-5-6": {
      "target": { "baseUrl": "https://api.anthropic.com", "auth": "x-api-key" },
      "effort": "medium",
      "completionReview": "independent"
    }
  }
}
```

   Cada modelo necesita un `target`. Copia el valor de `baseUrl` del proveedor, incluidos el puerto y la ruta. Indica también el `adapter` con el que se sirve el modelo, salvo si es `anthropic`. Algunos proveedores sirven ciertos modelos con otro protocolo. El panel rellena el correcto. Usa `auth: "bearer"` para una clave de API, `"x-goog-api-key"` para una clave de Google AI Studio, `"oauth"` para una cuenta con sesión iniciada y `"none"` para un servidor local sin clave. Una conexión Messages usa `"x-api-key"` para las claves normales. Si hay cabeceras personalizadas no confidenciales, repite su configuración en `target.headers` sin sustituir las referencias a variables de entorno. Si el proveedor tiene su propio `chatCompletionsPath` o `responsesPath`, añade en `target.path` el que corresponda a `target.adapter`. Si lo cambias, la autorización se retira. Omite `path` cuando el valor viene del ajuste preestablecido. No copies credenciales ni valores secretos. Un modelo cuyo `target` no coincide con el proveedor pierde su autorización al cargar la configuración, incluso si un editor anterior cambió el destino.

3. Comprueba la integración y la versión de Codex con `ocx status`. Usa Codex 0.177.0 o posterior. Tras editar el archivo, deja que terminen las tareas activas y carga la configuración en el proxy que atiende las solicitudes siguiendo el procedimiento de tu instalación. Después ejecuta `ocx sync --local-only` en el Home. El comando escribe el catálogo local sin distribuirlo a los Child. Esto no recarga el proxy que atiende las solicitudes. En un Child conectado, la sincronización sigue contactando con el Home y puede reiniciar el relé local. Si usas Link, actualiza tanto el Home como el Child, configura el Home y sincroniza el catálogo del Child correspondiente. El relé HTTP debe transmitir la cancelación incluso antes de recibir el primer byte de la respuesta. Un relé HTTP antiguo pierde la opción del proxy al sincronizar y no puede usar una selección guardada. Una conexión WebSocket verificada de Link gestiona la cancelación directamente. Mantén el reloj del cliente sincronizado con el del proxy. Usa un Link vinculado y una clave de datos persistente. Los relés antiguos sin prueba de vinculación y las claves válidas solo durante una concesión pueden usar niveles de esfuerzo fijos. Los permisos del modelo se comprueban al enviar la solicitud. Tras cambiar la versión del Child, sincroniza aunque el Home indique que la última descarga está al día.
4. En Codex, elige la ruta directa del proveedor y el modelo y selecciona **Persistent**. En el terminal, usa `/model`. En este ejemplo, la opción de Opus aparece como **OpenCodex Persistent (medium effort, independent review)**. Los menús compactos pueden mostrar solo el nombre del nivel. En Codex Desktop, abre el menú del modelo y pulsa el botón **∞** junto al control deslizante. Los modelos sin esta autorización no muestran ese botón. También puedes configurar `model_reasoning_effort = "persistent"` para ese modelo de la ruta directa. Si Codex conserva el catálogo anterior, guarda tu trabajo, vuelve a abrir Codex e inicia una tarea nueva. Una política de Desktop puede ocultar modelos enrutados. En ese caso elige la ruta directa con `/model` en el terminal. Los alias y los combos no heredan la autorización.
5. Para salir del modo, elige un nivel de esfuerzo normal o vuelve a usar `/persistent` si tu terminal admite ese comando. Después de enviar un mensaje, el terminal puede aplicar el cambio solo a la sesión actual. Para guardar un nivel normal como predeterminado, elígelo en una sesión nueva antes de enviar el primer mensaje y compruébalo al volver a abrir el terminal. Para revocar la autorización, desactiva **Modo Persistent** en el mismo diálogo del panel. En `config.json`, elimina solo `providers[name].modelPersistent[modelId]`, conserva el modelo y las credenciales, vuelve a cargar la configuración del servidor y sincroniza de nuevo. Cambiar el destino, la autenticación, el transporte de la clave o los encabezados estáticos puede revocar una autorización heredada. Revoca la autorización antes de cambiar a mano el destino de un proveedor. Editar el archivo por sí solo no cambia la política del servidor en ejecución.

Si subes el límite de esfuerzo y el panel sigue avisando de una actualización pendiente del catálogo después de sincronizar, revisa la conexión con el proveedor y vuelve a sincronizar. Codex puede conservar el modelo en el selector sin ofrecer todavía el modo Persistent.

**Si el Home vuelve a una versión anterior**, vuelve a sincronizar el Child. Un Child actualizado quita la opción del proxy del catálogo que instala si el Home no confirma la compatibilidad. La opción puede seguir visible en un cliente abierto o en una caché sin conexión. El Child bloquea un turno en este modo antes de enviarlo a ese Home. Los hilos que nunca usaron el modo no se ven afectados. El Child no puede leer un resumen comprimido y lo deja pasar. El Home antiguo puede ejecutar ese resumen una vez con el nivel de esfuerzo más alto del modelo. Actualiza ambos extremos, sincroniza y vuelve a abrir Codex cuando termine el trabajo en curso. Mientras tanto, puedes elegir un nivel de esfuerzo fijo en un hilo nuevo.

Si falta la opción, comprueba el ID exacto. Con `liveModels: false`, debe figurar en `models`, `retainModels` o `defaultModel`. Si `selectedModels` no está vacío, también debe incluirlo. Un valor incorrecto en una política escrita a mano solo retira la autorización de ese modelo al cargar la configuración. Las demás autorizaciones del proveedor se mantienen. Un campo que esta versión no conoce desactiva `modelPersistent` para todo el proveedor. En ambos casos OpenCodex avisa y no modifica el archivo.

<a id="limits-and-cost"></a>

### Límites y coste

| Ajuste | Valor predeterminado | Valores permitidos y alcance |
| --- | --- | --- |
| `effort` | Obligatorio | `low`, `medium`, `high`, `xhigh` o `max`. La configuración efectiva del modelo también debe admitir el nivel elegido. Un modelo sin niveles conocidos solo admite `default`, que no envía ningún esfuerzo. Si el [`effortCap`](/es/reference/configuration/agents/) global es inferior, la opción se retira en todos los turnos. OpenCodex no reduce el nivel configurado para ajustarlo al límite. |
| `budgetSeconds` | 86400 | 30–86400 segundos desde el inicio del turno original. El panel muestra minutos. Las 24 horas predeterminadas son también el plazo del Persistent nativo. Incluye la ejecución de herramientas y el tiempo de espera de una decisión. No se amplía automáticamente. |
| `maxRequests` | 300 | 1–2000 llamadas al proveedor, incluidas las de resumen y verificación. Es el ajuste que limita el coste. |
| `maxInputBytes` | 2 MiB por cada llamada permitida | 8192–4294967296 bytes acumulados en UTF-8 de los cuerpos de las solicitudes, una vez serializados y antes de comprimirlos. El historial cuenta cada vez que se envía. Si no se fija, depende de `maxRequests`, de modo que 300 llamadas permiten 629145600 bytes. |
| `maxOutputTokens` | 8192 | 256–128000 por llamada, sujeto a los límites del modelo y del cliente. Los tokens de razonamiento cuentan para este límite. Una respuesta truncada detiene el turno. Para los modelos Claude que usan un presupuesto de razonamiento, el valor predeterminado es mayor para que quede sitio para la respuesta. Son Opus 4.6, Sonnet 4.6 y Haiku 4.5. Si fijas a mano un valor menor, los niveles que no caben dejan de estar disponibles. Si el cliente pide un límite demasiado bajo para el nivel, la petición se rechaza. |
| `maxContinuations` | 10 | De 0 a 100 reanudaciones por turno, como máximo una por solicitud del cliente. Para usar solo el ciclo de herramientas del cliente, omite `completionReview` y elige 0. |
| `completionReview` | Desactivado si se omite | `"independent"` requiere al menos 2 en `maxRequests` y un valor positivo en `maxContinuations`. Se permiten hasta `maxContinuations + 1` revisiones por turno, más una por cada mensaje que envíes durante el turno. Cada revisión admite hasta 8192 tokens de salida, o 4096 con conexión Messages, y nunca más que `maxOutputTokens`. Si el proveedor exige un `minMaxOutputTokens` superior, se oculta esta opción. |

Sin revisión independiente, el modelo puede responder directamente en la última llamada. Con revisión, reserva al menos dos llamadas para la respuesta y su revisión. OpenCodex impide usar una herramienta si no queda presupuesto para procesar el resultado y realizar la revisión necesaria. Una sola llamada no basta para completar un ciclo de herramientas.

Cada revisión y cada reanudación es una llamada facturable al modelo. Todas comparten los límites originales de tiempo, solicitudes, bytes de entrada, gasto, frecuencia y autorización. Al reanudar, se vuelve a enviar el historial. Una respuesta, su revisión, una corrección del texto y la revisión final consumen cuatro llamadas. Con `maxOutputTokens` en 8192 y conexión Messages, esas llamadas permiten un máximo de 24576 tokens de salida en total (8192 + 4096 + 8192 + 4096). Los precios y el coste de la caché varían según el servicio.

Si hay un límite de tokens en `spend`, cada llamada de Persistent reserva la entrada estimada para el cuerpo completo de la solicitud y el máximo de salida. Antes de la siguiente llamada, OpenCodex liquida el consumo si la medición está completa. Si faltan datos, conserva la reserva. Con algunos servidores locales y pasarelas ocurre en todas las llamadas. Una revisión incompleta detiene el turno. El consumo real puede superar la estimación. El presupuesto de solicitudes de una clave de API cuenta una sola vez cada solicitud del cliente que termina con éxito, aunque haya requerido cuatro llamadas al modelo. Un rechazo posterior no anula los cargos anteriores.

El plazo impide que el modelo siga trabajando. Un comando que ya se ejecuta en Codex puede terminar después. Una solicitud de aprobación puede seguir abierta hasta que la cierres. Usa el botón para detener el turno si quieres interrumpirlo.

Estos límites se aplican al turno principal seleccionado. Codex puede enviar solicitudes independientes, por ejemplo para generar el título de un hilo con un nivel de esfuerzo fijo. Esas solicitudes se contabilizan por separado. Algunos clientes copian Persistent a la solicitud del título. OpenCodex rechaza esa solicitud, así que el hilo puede quedar sin título automático. La tarea principal continúa. Las herramientas del cliente también pueden tener costes propios.

<a id="verify-a-run"></a>

### Comprobar una ejecución

Busca en el registro de solicitudes `requestedEffort: persistent`, el valor configurado de `effectiveEffort` y el esfuerzo correspondiente en la solicitud al proveedor, que puede darle otro nombre. El registro de consumo incluye todas las llamadas al modelo. Si el turno termina con éxito, Codex recibe la medición de contexto de la respuesta final.

**Comprueba quién responde.** Con conexión Messages, OpenCodex se detiene si responde otro modelo. En las demás conexiones solo comprueba el modelo que solicita, porque muchas pasarelas devuelven otros nombres. Si un proveedor cambia el modelo detrás de un nombre, OpenCodex no puede detectarlo.

**Cómo funciona la revisión independiente.** Tras un `end_turn` normal, OpenCodex puede enviar la tarea original, la respuesta propuesta y los resultados disponibles de las herramientas al mismo proveedor, con la misma cuenta, modelo y nivel de esfuerzo. El modelo que revisa la respuesta trabaja en un contexto aparte, sin herramientas ni autoridad para aprobar acciones. Su salida se limita a 8192 tokens, o a 4096 en una conexión Messages, y nunca supera `maxOutputTokens`. Por eso, los modelos Claude de Messages con presupuesto de razonamiento razonan menos en la revisión que en la tarea. Codex no recibe el texto de la revisión. Si queda trabajo, la conversación original puede continuar con los mismos permisos o limitarse a corregir el texto. Una evaluación errónea puede detener el turno antes de tiempo o provocar trabajo innecesario. El turno también puede detenerse si faltan pruebas o se agota algún límite. Comprueba los resultados reales.

**Pide una comprobación.** Envía uno de estos ejemplos como único mensaje al iniciar un turno. Elige comprobaciones breves, sin condiciones, que puedas repetir sin riesgo. Si la operación no debe repetirse, depende de una condición o quieres que te consulten primero, usa un turno normal y controla cada paso. Codex sigue aplicando las restricciones del entorno y las aprobaciones.

OpenCodex puede reconocer pasos en algunas instrucciones en inglés y chino y comprobarlos localmente antes de revisar la respuesta. Si prefieres aplicar solo las reglas locales de verificación, declara los pasos con `OCX-CHECKS`. Así se omite la revisión independiente. Las llamadas al modelo necesarias para la tarea siguen contando.

Puedes indicar qué archivos locales leer o cuántas referencias seguir. Conserva el texto en inglés de estos ejemplos.

```text
Read x.md and y.md, then compare them.
```

```text
Start at index.txt and follow the two local pointers. Check the final marker. Report mismatch or verified, then stop.
```

Dos referencias implican tres lecturas. Cada archivo intermedio debe contener únicamente el nombre del siguiente, por ejemplo `part.txt`, con un salto de línea final opcional. Usa nombres sencillos con extensión en el mismo directorio. Una ruta, un nombre repetido o instrucciones adicionales en un archivo intermedio detienen la verificación.

Para ejecutar un comando literal o comprobar un cambio, conserva los acentos graves que delimitan el comando.

```text
Run `bun test`.
```

```text
Fix the parser. Verify with `bun test`.
```

**Indica los pasos exactos.** Para hacer solo las comprobaciones, envía `OCX-CHECKS` y un array JSON en una sola línea. Si quieres realizar una tarea y después comprobarla, usa `task` y `checks`. No añadas más texto. OpenCodex rechaza las declaraciones mal formadas.

```text
OCX-CHECKS [{"cmd":"bun test"}]
```

```text
OCX-CHECKS {"task":"Fix the parser.","checks":[{"cmd":"bun test"}]}
```

Incluye de 1 a 16 pasos distintos en orden. Cada lectura cuenta como un paso. Usa `cmd` o `read`. Con `read`, `follow` indica cuántos archivos adicionales hay que leer. Ambos formatos admiten `sha256` con 64 dígitos hexadecimales en minúsculas. Calcula el hash sobre el texto exacto en UTF-8 que devuelve Codex tras la cabecera `Output:`, incluidos los saltos de línea finales. En este ejemplo, el último archivo debe contener `ok` y un único salto de línea LF.

```text
OCX-CHECKS [{"read":"index.txt","follow":2,"sha256":"dc51b8c96c2d745df3bd5590d990230a482fd247123599548e0632fdbf97fc22"}]
```

Usa un cliente con `exec_command` y el formato de salida estándar del intérprete de Codex. Cada comprobación requiere una llamada independiente con solo el valor exacto de `cmd` y `login: false`. Para leer archivos se usa `/bin/cat ./NAME` o `/bin/cat NAME`. Elige comprobaciones que terminen en una llamada con código de salida cero y texto completo y breve. Si la sesión sigue en curso, la salida está truncada, el código es distinto de cero o el hash no coincide, la comprobación falla. Para las instrucciones sencillas de lectura o ejecución, el seguimiento automático puede desactivarse si Codex usa otra herramienta u otros argumentos.

**Si el modelo termina antes de tiempo.** Si queda una comprobación pendiente tras un `end_turn` normal, OpenCodex puede mostrar la respuesta como avance y pedir al mismo modelo el siguiente paso en ese turno, incluso si la respuesta dice «Listo». En esta llamada adicional el modelo solo puede solicitar la siguiente comprobación prevista. OpenCodex puede hacerlo una vez antes de usar la primera herramienta. Las verificaciones posteriores requieren nuevos avances.

Con la revisión independiente desactivada, una respuesta normal cierra el turno si no se reconoce ninguna comprobación. Tras obtener un nuevo resultado de una herramienta, el modelo también puede enviar el mensaje exacto `OpenCodex: verification pending.` para pedir una verificación. Las reanudaciones comparten `maxContinuations` y pueden generar costes. La compactación conserva los pasos pendientes y los límites. Si el límite es cero o se ha agotado, una comprobación pendiente puede hacer que el turno termine con un error.

**Consulta el resultado.** El campo opcional `persistentVerification` en `/api/logs` y `usage.jsonl` indica el estado `state`, los pasos completados (`completed`) de los previstos (`total`) y todas las llamadas al modelo (`calls`) hasta ese momento, incluidas las reanudaciones (`continuations`) y, cuando corresponda, las revisiones (`reviews`). No contiene comandos ni resultados de herramientas. Los registros antiguos pueden carecer de este campo.

- `unchecked` indica que no se sigue ninguna comprobación. `pending` indica que quedan comprobaciones o una revisión pendientes.
- `reviewed` indica que el modelo consideró completa la respuesta. Su evaluación puede variar y no demuestra lo ocurrido fuera de la conversación.
- `satisfied` indica que se cumplieron las comprobaciones observables. Aún debes revisar la corrección o la comparación. Sin un hash, el éxito de la última lectura solo acredita que Codex devolvió texto con contenido.
- `paused` indica que hay un impedimento o falta información. Revisa la respuesta antes de iniciar otro turno. `failed` indica un fallo de verificación o una interrupción anómala del turno.

**Cuándo se detiene.** Si el modelo se detiene para preguntar si debe seguir con un trabajo que ya pediste, OpenCodex puede dejar que continúe. El turno vuelve a ti si la pregunta requiere tu aprobación, una elección o tu criterio, si trata de una acción que tu tarea no mencionaba, como editar, borrar, reiniciar, enviar o pagar, o si hay un problema de permisos. Si tu tarea limita el trabajo, por ejemplo a un archivo, una pregunta sobre un cambio vuelve a ti salvo que nombre un archivo que pediste cambiar. Estas comprobaciones se basan en el texto. Pueden pasar por alto alguna frase, y una pregunta poco habitual puede devolverte el turno aunque ya hayas pedido ese trabajo. Codex sigue aplicando su sandbox y sus aprobaciones. OpenCodex nunca responde en tu nombre. Si quieres que te consulte antes de cada paso, indícalo en la tarea. Puedes escribir la tarea en cualquier idioma, y si el modelo termina antes de tiempo sin preguntar nada, la revisión funciona en todos. Seguir adelante tras una pregunta innecesaria solo funciona en inglés y chino. En los demás idiomas, una pregunta final te devuelve el turno. Mencionar un error en el informe no impide la revisión. Los turnos de Persistent usan solo las herramientas del cliente. El Advisor y la búsqueda web del proxy quedan desactivados en ellos. La falta de progreso, un límite agotado, el rechazo de una herramienta, un cambio de identidad o un error del proveedor pueden detenerla. Para interrumpir una solicitud en curso, usa el control de parada de Codex. Una desconexión pone fin a esa solicitud. No queda ninguna tarea en segundo plano y el proxy no puede deshacer lo que ya ejecutó una herramienta del cliente.

Comprueba si el resultado cumple el objetivo. Un turno completado o un código de salida cero pueden acompañar una respuesta incompleta. Tras tres lotes consecutivos de llamadas y resultados idénticos, OpenCodex detiene la siguiente solicitud al modelo. El cliente ya ha ejecutado esas herramientas. Para continuar tras una parada, inicia otro turno.

Puedes escribir al modelo mientras trabaja. Un mensaje como «Lee también c.txt» o «Usa nombres en inglés» pasa a formar parte de la tarea, y el mismo turno continúa con sus herramientas, permisos, plazo y presupuesto de llamadas. La revisión evalúa la petición original junto con tus mensajes posteriores y, si se contradicen, prevalece el más reciente. Cada mensaje permite una revisión más dentro de `maxRequests`. Si pides detener el trabajo, por ejemplo con «Stop», recibes una única respuesta de texto y el trabajo termina. Se reconoce en todos los idiomas del panel. También se responde solo con texto si el mensaje incluye una imagen, si el turno declara `OCX-CHECKS`, si queda una sola llamada o si Codex no indica que el mensaje es tuyo. Esto último ocurre con una entrada independiente `[model_providers.opencodex]`. El proveedor integrado `openai` con `openai_base_url` sí envía esa indicación. Con HTTP, la opción predeterminada, Codex interrumpe la solicitud en curso en cuanto envías el mensaje. Una respuesta o llamada a herramienta que aún no había aceptado se descarta sin ejecutarse. Con `websockets` activado, Codex deja terminar antes la respuesta o la llamada en curso. Si el mensaje coincide con la respuesta final, tiene cinco segundos para continuar el mismo turno. Si el modelo te pregunta algo en un cuadro de diálogo, conserva sus herramientas después de tu respuesta, pero OpenCodex no reanuda el trabajo por su cuenta hasta que vuelvas a escribir. Para cancelar, detén el turno y escribe de nuevo la petición. **Resume** no envía ningún mensaje con el que comprobar el resultado, así que este modo lo rechaza, igual que las automatizaciones y los turnos que Codex inicia tras reiniciarse o actualizarse.

A medianoche, Codex puede actualizar la fecha. OpenCodex comprueba el cambio con el entorno original y su propio reloj. Si la fecha o los ajustes no coinciden, las herramientas pueden detenerse. Para continuar, inicia otro turno. Si el cliente omite las etiquetas de los mensajes, una copia exacta del aviso puede parecer una actualización automática. Para interrumpir el trabajo, usa el botón de parada.

Fuera de las comprobaciones que sigue el proxy, el modelo puede leer los datos de diagnóstico de un comando fallido. Si la cabecera del intérprete de Codex indica un código de salida distinto de cero, ese resultado no permite una verificación adicional.

<a id="compatibility-and-recovery"></a>

### Compatibilidad y recuperación

- Usa un turno principal de Codex con la API Responses y el historial completo. El modelo debe figurar en [la tabla anterior](#qué-modelos-pueden-usarlo). Elige la ruta directa del modelo sin el sufijo `--fast`. OpenCodex rechaza las solicitudes con un valor no vacío en `service_tier`. Si el menú muestra Fast o Auto, comprueba si el cliente envía ese campo. La autorización de Persistent en el proxy no cubre Combo/JEV, alias, turnos secundarios, el esfuerzo por mensaje ni las herramientas del proveedor. Tampoco se puede usar este modo si hay un ajuste fijo incompatible, una reasignación o un modelo no admitido.
- Si usas un grupo de claves de API, selecciona la clave activa antes de empezar. Una preferencia anterior de la caché no puede sustituirla. OpenCodex oculta este modo si el control de frecuencia distribuye las solicitudes entre varias claves (`requestPacing.enabled` con `keySelection: "round-robin"`).
- Trabaja en un solo hilo. OpenCodex rechaza las llamadas directas que inician o reactivan otra tarea de Codex y las solicitudes de tareas descendientes que identifican este turno de Persistent como raíz, incluso con un esfuerzo fijo. Para trabajar con varios agentes, usa otro turno normal. El proxy no puede controlar clientes ajenos al turno, herramientas externas ni solicitudes enviadas directamente a otro servicio.
- Un hilo que bifurcas tú puede usar Persistent como cualquier otro. Tiene su propio presupuesto y no incluye el razonamiento firmado del original.
- Los subagentes de otros turnos nunca usan este modo. Un rol que solo indica el modelo hereda **Persistent** de su agente principal, y el subagente trabaja entonces con el esfuerzo normal más alto de ese modelo. Indica `model_reasoning_effort` en el archivo del rol para elegir otro.
- Se omiten las declaraciones opcionales de herramientas alojadas de búsqueda web e imágenes. Si la búsqueda de herramientas del cliente cambia la lista firmada de herramientas, inicia una tarea nueva con esas herramientas disponibles desde el principio.
- Cuando eliges Persistent, los resúmenes automáticos se mantienen en el proveedor elegido y cuentan para el presupuesto del turno, incluso si preceden al nuevo mensaje del usuario. Si cambias a un esfuerzo fijo, el resumen del turno anterior usa el nivel nuevo. Las solicitudes posteriores siguen las reglas habituales de enrutamiento y contabilización. El comando manual `/compact` usa una sola llamada independiente. Los resúmenes desactivan las herramientas. En este modo se desactivan la compactación entre modelos y los reintentos automáticos. El proxy acepta los resúmenes mediante Responses en streaming. Si el cliente usa la ruta antigua `/v1/responses/compact`, elige un nivel de esfuerzo normal.
- El resumen previo al turno contiene el historial anterior sin las nuevas instrucciones del catálogo. Si la autorización sigue vigente, el resumen puede consumir una llamada aunque una plantilla obsoleta impida generar la respuesta. Revocar la autorización también bloquea el resumen de Persistent. Sincroniza el catálogo después de cada cambio de política.
- El cliente puede solicitar un resumen local o usar la compactación remota v2 del proveedor integrado. OpenCodex guarda el resumen que devuelve el modelo en su formato legible `ocx1:`. Para conservar el historial firmado, en esta ruta omite la reescritura y el archivado opcionales de `reasoningRetention`.
- Para compactar una respuesta anterior, OpenCodex necesita el historial, los permisos y la lista de herramientas originales del cliente. Guarda un registro limitado en memoria durante una hora como máximo. Un reinicio, la expulsión del registro, un mensaje recortado o un cambio de permisos pueden impedir la verificación del resumen. El resumen previo al turno consume el registro una sola vez, incluso si lo cancelas mientras se genera. Si no se puede verificar el historial, inicia otro hilo con un resumen legible. Pasar a un esfuerzo fijo no recupera el registro.
- Cambia de modelo, proveedor o cuenta solo entre turnos. OpenCodex conserva el historial legible de las herramientas y solo reutiliza el razonamiento firmado para la ruta y el cliente de origen. Un nuevo turno del usuario puede usar las instrucciones de reemplazo de Codex para el perfil elegido. Con conexión Messages, un hilo que se reanudó por sí solo guarda una instrucción privada en su historial firmado. Mientras el proxy siga en marcha, los permisos, las herramientas y el perfil deben coincidir. Si cambian, hasta un turno con esfuerzo fijo puede requerir una bifurcación o un hilo nuevo. Tras reiniciar el proxy, el hilo continúa sin esa instrucción ni el razonamiento firmado anterior. Las demás conexiones no tienen este límite. Las llamadas en curso conservan los límites originales.
- Para continuar con un historial verificado, cambia a un nivel de esfuerzo normal mientras siga disponible la misma política. Revocarla o modificarla puede impedir que se recupere una instrucción de verificación anterior. Si un servicio de Messages rechaza el historial firmado, OpenCodex comunica el error sin quitar las firmas ni reenviar el turno. En ese caso, inicia un hilo nuevo.

Si falta una opción, abre **Modelos → Editar** en ese modelo. El diálogo indica el motivo si Codex no muestra el modo. También puedes comprobar el identificador del modelo, que el proveedor esté habilitado, la lista efectiva de niveles de esfuerzo, los ajustes fijos, `effortCap` y la versión detectada de la CLI. Si reduces `effortCap` y Codex aún muestra la opción anterior, esa selección se rechaza y un turno en curso se detiene antes de la siguiente llamada. Al cambiar el límite en el panel o con `ocx effort set` en un proxy en ejecución, se actualiza el catálogo local. Si editas el archivo, vuelve a cargar la configuración y sincroniza. Si falta el presupuesto del turno o está desactualizado, es posible que el cliente necesite actualizar el catálogo. Se rechazan las solicitudes cuya marca de tiempo del cliente se adelanta al reloj del proxy. Después de reiniciar el proxy, inicia un turno nuevo. No se puede reanudar un turno interrumpido reenviando su solicitud.

<a id="auto-speed"></a>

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

Codex ordena las entradas del catálogo visibles en el selector por `priority` ascendente y anuncia las 16 primeras como alternativas de modelo para `spawn_agent`. La página Subagentes del dashboard permite seleccionar y guardar hasta 16 identificadores nativos sin prefijo o identificadores `provider/model` enrutados. Un `subagentModels` configurado manualmente también acepta identificadores `<selector>/<native-openai-model>` que especifican una cuenta. El dashboard conserva esos identificadores exactos al guardar la lista, incluso si sus modelos ya no están disponibles en el catálogo actual. opencodex asigna prioridades bajas de catálogo en el orden seleccionado; cuando están habilitadas las filas del selector por cuenta, las selecciones nativas sin prefijo se expanden a grupos por selector. Los demás modelos siguen siendo invocables mediante su identificador exacto.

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
