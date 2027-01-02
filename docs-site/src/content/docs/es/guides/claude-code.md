---
title: "Claude Code"
description: "Usa cualquier modelo enrutado desde Claude Code: opencodex ofrece la API Anthropic Messages y el descubrimiento de modelos en el mismo puerto."
---

opencodex sirve `POST /v1/messages` (más `count_tokens`) junto con `/v1/responses`, por lo que Claude Code puede usar todos los proveedores enrutados: OAuth inicios de sesión, grupos de cuentas, conmutación por error de claves y sidecars incluidos, con cero trabajo de autenticación adicional.

En las rutas de Devin (incluyendo SWE-2) alcanzadas a través de la Messages API, las llamadas de texto y herramientas esperan a que se complete el giro aguas arriba para que su firma de razonamiento tardío pueda preceder a la respuesta. Esto evita que el resultado final de Claude Code se vuelva vacío; el razonamiento y el progreso de mantenimiento aún fluyen durante la generación. La memoria intermedia comparte el límite de traducción de 32 MiB de la solicitud y la cancelación detiene al productor. Esta corrección de orden de salida no resuelve el rechazo separado de Cognition de algún texto del sistema generado. Conserva las instrucciones del sistema y las limitaciones de seguridad.

Para una ruta Anthropic en OAuth almacenada o una clave Anthropic API, Fast nativo está disponible en
`claude-fable-5-2`, `claude-opus-5-5`, `claude-opus-5`, y `claude-opus-4-8`: elige el modelo `--fast` fila (listado cuando las filas rápidas están habilitadas) o establecer `fastMode: true`. El propio Claude Code `/fast` toggle no es Traducido a petición: el `speed` El campo que envía no sobrevive a la traducción. El proxy envía la solicitud rápida de Anthropic y registra la `usage.speed`; sólo El uso rápido confirmado obtiene la estimación de costo equivalente a 2x API. Un rechazo reconocido y específico en la ruta de solicitud del adaptador principal obtiene un reenvío de velocidad estándar presupuestado, y un nuevo giro puede incurrir en que se negó viaje de ida y vuelta de nuevo. Las cuentas de suscripción Pro/Max necesitan créditos de uso; Las cuentas de equipo/empresa necesitan habilitación de organización, y las claves API necesitan aprovisionamiento acceso a la investigación-previsión. Véase
[Anthropic Configuración rápida](/es/reference/configuration/providers/#anthropic-fast-anthropic-speed)
para el modelo exacto y alcance de recuperación. Los proveedores de clave API renombrados en `https://api.anthropic.com` (incluida la ruta base `/v1`) usan el mismo interruptor y lista de modelos Fast que `anthropic-apikey`.

<a id="tier-defaults-for-cli-and-external-launchers"></a>

## Valores predeterminados de nivel para CLI y lanzadores externos

En la pestaña Claude Code, seleccione un valor predeterminado de Opus, Sonnet, Haiku o Fable y **Guardar**. Estos `claudeCode.tierModels` valores predeterminados se pasan a los nuevos lanzamientos `ocx claude`. No cambian el modelo principal seleccionado actualmente, el esfuerzo de razonamiento o las asignaciones familiares de escritorio.

Las aplicaciones que lanzan `claude` directamente no reciben el entorno del lanzador `ocx`. Después de guardar, seleccione **Previsualizar la configuración de Claude**, revise los cambios `ANTHROPIC_DEFAULT_*_MODEL`, luego **Aplicar a la configuración Claude**. Esto cambia la configuración del usuario Claude del host OpenCodex, no el equipo de un navegador remoto. Inicie un nuevo proceso Claude para usar los nuevos valores; la operación no detiene ni reinicia las sesiones existentes. No configura el enrutamiento o la autenticación, por lo que el llamante directo ya debe estar conectado al OpenCodex.

Los alias de enrutamiento seleccionados se emparejan con etiquetas `ANTHROPIC_DEFAULT_*_MODEL_NAME`, utilizando los mismos nombres legibles que el selector de modelos. La vista previa incluye los ID y los cambios de etiqueta; el alias sigue siendo el ID del modelo enviado. Una etiqueta existente se administra solo si coincide exactamente con el nombre generado para su alias actual. Otras etiquetas, incluyendo valores vacíos, se conservan. Una etiqueta introducida manualmente idéntica a ese nombre generado es indistinguible de una etiqueta administrada.

Solo se aplican los ID de nivel explícitamente seleccionados. Un nivel no establecido deja intacto su ID de modelo existente y su etiqueta de visualización. Reemplazar un alias con un ID de origen u otro no alias también elimina su etiqueta generada coincidente. La vista previa muestra la eliminación de etiquetas como un reemplazo vacío; las etiquetas personalizadas y las configuraciones no relacionadas permanecen intactas. Los archivos que faltan son compatibles, pero los archivos vacíos o corruptos existentes son rechazados. Los cambios desde la vista previa requieren una nueva vista previa. Aplique brevemente mueve el documento actual a un directorio privado `model-default-backups/apply-*/settings.json` bajo el directorio de configuración Claude, valida el documento capturado y luego publica exclusivamente. Nunca reemplaza el nuevo archivo de un escritor concurrente, incluso durante la reversión. Evite editar o iniciar Claude mientras aplica: otro lector puede ver el breve intervalo de archivo faltante. El sistema de archivos debe admitir movimientos del mismo volumen y enlaces duros; las operaciones no compatibles fallan sin sobrescribirlas. Después de una aplicación interrumpida o una restauración automática fallida, inspeccione esta ubicación de copia de seguridad y reconcilie las ediciones más recientes antes de restaurar. El comportamiento del sistema de archivos Windows / Linux debe verificarse por separado; una prueba local no es una prueba multiplataforma. Verifique el proveedor/modelo resuelto en los registros de solicitudes: la selección de un nivel no es prueba del modelo real servido. Esto es especialmente útil para los clasificadores externos que solicitan Sonnet.

<a id="weekly-subscription-reserve"></a>

## Reserva semanal de la suscripción

Para reservar cuota semanal de Claude para el trabajo interactivo, activa
[`subscriptionReserve`](/es/reference/configuration/#claude-subscription-reserve) y configura un
destino enrutado. Añade `x-ocx-priority: background` en tu cliente o script a cada solicitud
`/v1/messages` que quieras desviar cuando la utilización sea alta. Las solicitudes sin esa marca se
consideran interactivas, incluidas las de Haiku, las de subagentes y las breves sin herramientas.

El proxy obtiene la utilización semanal de las respuestas de paso directo de la misma credencial
de suscripción y del mismo servidor de origen. Solo desvía solicitudes que usarían ese paso directo.
Las solicitudes con hilos de mensajes conservan su conexión con el servidor de origen.
Las observaciones caducan a los 30 minutos o al reiniciarse la ventana semanal, lo que ocurra primero,
y se borran al reiniciar el proxy. Las solicitudes que ya usan credenciales administradas por el proxy
siguen su enrutamiento habitual. El proveedor alternativo recibe las solicitudes marcadas que se
desvían y aplica sus condiciones habituales de enrutamiento y facturación.

<a id="claude-oauth-account-pool-experimental"></a>

## Claude Grupo de cuentas OAuth (experimental)

El passthrough nativo de suscripciones Anthropic conserva las observaciones reconocidas y válidas de `anthropic-ratelimit-*`, con valores normalizados, en las respuestas en streaming, JSON y de error del proveedor. Omite los nombres desconocidos y los valores inválidos, y no inventa observaciones ausentes. Las pruebas verifican el contrato de encabezados que consumen los statusLine de Claude Code, incluidas las fracciones de uso y las horas de restablecimiento. La selección de cuenta y los reintentos no cambian.

Cuando todas las cuentas de Claude utilizables han agotado su cuota y se conocen las horas de restablecimiento y qué límite se restablece primero, la respuesta 429 también indica el límite y el restablecimiento más próximo. Claude Code muestra entonces un límite de uso en lugar de un límite temporal del servidor, y su opción **Continue automatically at usage limit** funciona a través del proxy. Si se desconoce alguna hora de restablecimiento o ese límite, la respuesta omite ambos datos.

Las lecturas de uso admiten Ultra (antes Max 20x). Pro, Max 5x y Team conservan su indicador semanal medido, independientemente de qué límite se aplique en ese momento. Cuando Anthropic marca el límite de sesión como inactivo, el indicador de cinco horas se marca como **No está en vigor ahora** y esa sesión no influye en el enrutamiento ni en el agotamiento; la lectura heredada de cinco horas no puede restaurarlo, aunque la recuperación del enfriamiento sigue usando el porcentaje real de la sesión cuando esa lectura heredada existe. Un límite de cinco horas null en Ultra no crea ese indicador, salvo que Anthropic marque como activo un límite finito de sesión. Los contadores actuales de `limits` prevalecen sobre los duplicados heredados; el límite semanal compartido influye en el enrutamiento aunque esté inactivo, mientras que los límites semanales de una familia de modelos solo afectan a esa familia cuando están activos.

En la pestaña de cuentas, cada cuenta de Claude muestra juntas las barras de cinco horas, semanales y por modelo. Todas tienen la misma anchura e indican el porcentaje restante de cada límite. El panel usa el perfil autenticado para mostrar planes como Pro 1x, Max 5x y Ultra. Si el nivel es `default_claude_ai`, el tipo de organización identifica el plan. Si ninguno de los dos lo identifica, el plan figura como desconocido. Tanto `ultra` como `claude_max_20x` se muestran como Ultra; se conservan los alias de nivel `ultra` y `max_20x`. Los niveles validados desconocidos conservan su nombre original sin hacer fallar la lectura de uso. Las filas de cuentas Claude usan etiquetas ordinales y omiten los identificadores de cuenta y los correos electrónicos.

Puede iniciar sesión en varias cuentas Claude a través del panel Proveedores (`ocx login anthropic` / add-account). De forma predeterminada, cada solicitud utiliza solo la cuenta **activo**.

El **grupo experimental de cuentas Claude**, de activación explícita (`anthropicAccountPool.enabled`), añade afinidad de sesión y selección de cuentas según el uso. No controla la recuperación ante un 429: si hay dos o más cuentas utilizables, una solicitud limitada puede pasar a otra aunque el grupo esté desactivado. Para excluir una cuenta de esa recuperación, ponla en pausa. En las sesiones **nuevas**, `anthropicAccountPool.strategy` selecciona entre las cuentas aptas: `quota` (predeterminado) conserva la cuenta activa hasta que el uso de la ventana elegida por `quotaWindow` (`five-hour` por defecto, o `weekly` / `max-utilization`) alcanza `autoSwitchThreshold` (80 por defecto). Entonces cambia a la cuenta de menor uso, con preferencia por las que sigan por debajo de su propio umbral; `round-robin` reparte uniformemente las sesiones nuevas sin vínculo entre los candidatos que sigan por debajo de su `autoSwitchThreshold` efectivo en `quotaWindow` (el uso desconocido y un `0` efectivo cuentan como margen; el filtrado prefiere candidatos que superen tanto el filtro de ventana de 5 horas en `weekly` como el de agotamiento de modelo, vuelve a los disponibles por ventana si el filtro de modelo no deja ninguno y solo amplía a todas las cuentas aptas si el filtro de ventana tampoco deja ninguno, aplicando luego la preferencia por margen de umbral sobre ese conjunto; `stickyLimit`, por defecto `1`); `fill-first` mantiene la cuenta activa hasta que entre en enfriamiento, necesite reautenticarse o alcance el umbral, y después pasa a la siguiente. El grupo está **desactivado de forma predeterminada** y sigue siendo experimental.

Cada fila de cuenta tiene además un **orden de selección** (primero, antes, normal, después, último). Con el pool activado, las sesiones nuevas y la recuperación desde el pool ordinario usan el orden más temprano que aún tenga una cuenta por debajo de su umbral, y la estrategia anterior elige dentro de él. Las sesiones ya vinculadas a una cuenta no se mueven, una elección manual de cuenta se respeta en su siguiente envío, una ruta de modelo que declara su propia lista de cuentas conserva el orden de esa lista y un pool desactivado ignora el orden. El mismo ajuste está disponible como `ocx account priority anthropic <account-id|alias> <first|earlier|normal|later|last|reset>`.

El panel de control enumera las condiciones para las que está destinado el grupo: suscripciones que posee o está autorizado a usar, el cliente genuino Claude Code y una persona que supervisa la sesión. Anthropic no ha respaldado la agrupación automatizada de cuentas, las cuentas de una organización pueden compartir una cuota (por lo que otra cuenta puede no agregar capacidad), y el cambio de cuentas no protege contra la aplicación del proveedor. OpenCodex no envía solicitudes de mantenimiento y, por defecto, no actualiza Claude tokens ni lee el uso en segundo plano: el uso se lee cuando el panel de control, la aplicación de la barra de menús o un comando `ocx` lo solicitan. Los umbrales son preferencias de selección, no límites de uso o facturación. Esta es la guía del producto, no el asesoramiento legal; consulte los términos actuales de Anthropic.

Para vincular un modelo a cuentas Claude almacenadas en particular, agregue reglas `anthropicAccountPool.routes` ordenadas mientras el grupo está habilitado. Cada regla tiene un seguro `name`, un glob completo de `match` sensible a mayúsculas, una matriz `accounts` de ID de cuenta almacenados y un `fallback` opcional (por defecto `false`). La primera regla de coincidencia limita las selecciones activas, manuales, de afinidad, estrategia y 429 de recuperación a sus cuentas. Una afinidad saludable fuera de esa regla se ignora para esta solicitud, pero se mantiene para otros modelos; la opción enrutada no la sobrescribe. Sin reserva, una ruta vacía devuelve un 401 local, o 429 con `Retry-After` cuando todas sus cuentas declaradas se están enfriando, antes de contactar con Anthropic. La respuesta del cliente no nombra la ruta; el registro proxy registra `route:#<n>`, donde `n` es la posición basada en la regla 1. `fallback: true` usa el grupo ordinario solo cuando la ruta no tiene una cuenta elegible, incluida su orden sucesora de llenar primero; si sus cuentas almacenadas se están enfriando, el 429 devuelto usa el tiempo de reutilización más temprano en ese grupo expandido, incluso si se ha eliminado una cuenta de ruta guardada. Un modelo sin igual sigue la política de agrupación existente; la desactivación de la agrupación deja las reglas guardadas inactivas y restaura el comportamiento de 429 de cuenta activa y de presencia. Una regla es una lista de permisos del operador, no una prueba del derecho del modelo.

Contrato operativo cuando está habilitado:

- Upstream **429** enfría esa cuenta, borra sus afinidades y puede rotar a otra cuenta elegible dentro de la misma solicitud (limitada). El tiempo de reutilización utiliza un `Retry-After` utilizable cuando está presente, de lo contrario el último tiempo de reinicio válido entre las ventanas Anthropic marca `rejected`, incluidas las ventanas semanales. Los plazos iniciales válidos no se acortan a un límite de tiempo fijo. Un rechazo sin un plazo utilizable vuelve a un retroceso predeterminado de 60 segundos.
- Responses reportan la utilización de 5 horas y semanal de la cuenta de servicio, y cualquiera de las dos que lleva la respuesta se registra para esa cuenta - cada ventana de forma independiente, y un rechazo cuenta, así como un éxito. La selección consciente del uso funciona desde el tráfico ordinario, sin esperar una encuesta del panel de control. Los encabezados conservan las ventanas de cuota específicas del modelo y no posponen las sondas de uso ni borran el estado no disponible de una sonda de uso fallida. Las mediciones cuyo tiempo de reinicio conocido ha pasado se descartan como desconocidas, incluidas las ventanas conservadas específicas del modelo. Los valores sin un restablecimiento conocido se conservan; los datos faltantes nunca se informan como uso cero.
- La afinidad sobrevive al reinicio del proxy dentro del mismo directorio de configuración y la misma instancia del proveedor (caduca tras 24 horas de inactividad y conserva los 2000 vínculos más recientes). La instantánea privada almacena resúmenes de sesión y marcadores que delimitan cada inicio de sesión, nunca claves de sesión ni tokens en bruto. Las cuentas antiguas sin una identidad de inicio de sesión persistente conservan afinidad solo dentro del proceso hasta su próximo inicio de sesión. Renovar el token conserva la afinidad; sustituir el inicio de sesión, eliminar la cuenta, pausarla, exigir reautenticación o seleccionar explícitamente una cuenta en el entorno de ejecución la invalida. Un desvío por una limitación transitoria conserva el vínculo original incluso si su pausa vence antes de que se confirme el reintento.
- Un derecho de cuenta o rechazo de facturación **403** completo y estructurado puede rotar antes de la salida. Los casos reconocidos incluyen acceso no Claude Code, una suscripción vencida / inactiva y un saldo de crédito insuficiente Anthropic. La cuenta rechazada pierde sus afinidades y se enfría durante `Retry-After`, o diez minutos sin una fecha límite. Permiso genérico, modelo/acceso a recursos, política y errores no reconocidos permanecen en el terminal. La recuperación respeta las rutas del modelo y los límites de envío; si no es elegible ningún reemplazo, se devuelve el 403 original. Esto también funciona con la agrupación proactiva. Un 403 después de la salida del asistente nunca cambia de cuenta.
- Antes de la salida, un **401** authentication_error estructurado exacto sin código de error y el mensaje "OAuth token de acceso ha sido revocado." marca la cuenta de envío OAuth como que requiere un nuevo inicio de sesión y borra sus afinidades de sesión. Antes de la salida, una cuenta elegible en el mismo grupo puede asumir el control dentro de los límites de envío existentes. Sin reemplazo elegible, se devuelve el 401 original; la cuenta rechazada permanece excluida hasta el inicio de sesión. Otros errores 401 mantienen su comportamiento existente.
- Las fallas de credenciales de actualización de token conservan la política `needsReauth` existente. La renovación de la suscripción no requiere una reautenticación, pero la cuenta espera a que expire su tiempo de reutilización.
- Si cada cuenta elegible se está enfriando, el proxy devuelve **429** (no 401) con `Retry-After` cuando se conoce.
- Recuperación, incluyendo 429 conmutación por error, utiliza `quotaWindow` para clasificar los reemplazos elegibles sin cambiar los límites de tiempo de reutilización o conmutación por error existentes; `round-robin` conserva el orden de anillo normal en los reemplazos de recuperación, pero en sesiones nuevas sin vínculo evalúa el `autoSwitchThreshold` efectivo de cada cuenta en `quotaWindow` (prefiere candidatos que superen tanto el filtro de ventana de 5 horas en `weekly` como el de agotamiento de modelo, vuelve a los disponibles por ventana si el filtro de modelo no deja ninguno y solo amplía a todas las cuentas aptas si el filtro de ventana tampoco deja ninguno; luego omite en ese conjunto las cuentas en o sobre su umbral efectivo mientras alguna tenga margen —el uso desconocido y un `0` efectivo cuentan como margen— y conserva ese conjunto si ninguna lo tiene).
- `autoSwitchThreshold: 0` desactiva la conmutación proactiva basada en el uso y el filtrado por umbral de `round-robin` para las cuentas cuyo umbral efectivo es `0`. Una anulación positiva por cuenta sigue aplicándose. Bajo `quota`, la selección de reemplazos y la recuperación tras 429 siguen consultando `quotaWindow`; en la ventana `weekly`, un `0` efectivo también omite la exclusión por agotamiento de 5 horas, mientras que el filtrado por agotamiento de modelo sigue aplicándose. `fill-first` evalúa su umbral de drenaje en la ventana seleccionada.

Véase [Configuración](/es/reference/configuration/providers/#anthropicaccountpool-experimental).

<a id="native-messages-with-account-pooling"></a>

### Messages nativo con agrupación de cuentas

El Messages nativo administrado muestra el esfuerzo validado de la persona que llama en Logs y `usage.jsonl`, incluyendo cada intento: un esfuerzo explícito como `xhigh` o `low`, `none` para el pensamiento desactivado o `budget:<tokens>` para un presupuesto de pensamiento habilitado. Un esfuerzo explícito tiene prioridad sobre el pensamiento alternativo. El pensamiento adaptativo sin un esfuerzo explícito permanece en blanco. Estas etiquetas describen los controles de solicitud; no confirman qué esfuerzo aplicó la corriente arriba o cambia el cuerpo del cable.

Un grupo de cuentas Anthropic habilitado prefiere Messages nativo para rutas Anthropic directas elegibles cuando ninguna de las dos banderas de despliegue nativas desactiva explícitamente esa ruta. En los proveedores → Anthropic → Account pooling → **Cómo funciona la selección de cuentas**, **Preservar solicitudes nativas Claude** almacena `anthropicAccountPool.nativeMessages` (valor predeterminado true). Apagarlo selecciona el puente heredado para las solicitudes agrupadas. Con la agrupación desactivada, la configuración de implementación nativa explícita mantiene su comportamiento.

`protocols.rollout.managedMessagesNative: false` explícito desactiva ambas rutas nativas; `managedMessagesNativeOAuth: false` desactiva OAuth nativo. Se ha cerrado la configuración actual no válida. La casilla de verificación muestra la preferencia guardada, por lo que una casilla de verificación habilitada no anula estos indicadores ni una ruta que requiera traducción de proxy. Las solicitudes nativas conservan los puntos de interrupción del historial/caché, la afinidad de la sesión, las rutas del modelo, las exclusiones de pausa/enfriamiento y la recuperación previa a la salida limitada.

Las solicitudes nativas CLI y de código de escritorio reconocidas conservan su preámbulo de facturación/identidad y los encabezados beta de características compatibles. Las solicitudes generadas mantienen la forma de identidad SDK. Las herramientas personalizadas declaradas usan nombres consistentes en referencias diferidas y adiciones/eliminaciones en línea, mientras que los argumentos, esquemas y marcadores de caché permanecen sin cambios. Se rechazan las declaraciones ambiguas. Un conmutador de cuenta puede iniciar una caché en frío; esto no transfiere cachés ni garantiza accesos de caché. Para los cambios de herramientas en línea en los mensajes del sistema, envíe la versión beta `inline-tools-2026-09-15` requerida; el constructor nativo de origen la conserva con bloques tipados independientemente del reconocimiento del cliente. Véase [el contrato de herramienta en línea de Claude](https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages).

En una ruta traducida, el proveedor recibe la lista de herramientas resultante: se incluyen las añadidas en mensajes del sistema, una definición nueva sustituye a la anterior y se omiten las retiradas de forma permanente. Si se retiraron todas, la lista se conserva y `tool_choice` pasa a `none`. Forzar una herramienta retirada es una solicitud no válida.

<a id="quickstart"></a>

## Inicio rápido

```bash
ocx claude
```

`ocx claude` asegura que el proxy se está ejecutando, luego inicia Claude Code con el entorno cableado:

| Variable | Valor |
| --- | --- |
| `ANTHROPIC_BASE_URL` | `http://127.0.0.1:<port>` |
| `ANTHROPIC_AUTH_TOKEN` | Solo cuando el proxy requiere una clave API; de lo contrario NO está configurado, por lo que su inicio de sesión claude.ai (suscripción + conectores) se mantiene activo |
| `CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY` | `1` (descubrimiento de selector nativo `/model`) |
| `CLAUDE_CODE_AUTO_COMPACT_WINDOW` | Umbral de compactación de contexto automático (predeterminado `829800`). En lanzamientos enrutados, `ocx claude` usa `--settings` para configurar ventanas de compactación por modelo cuando el catálogo contiene ventanas más pequeñas. |
| `ANTHROPIC_MODEL` | `claudeCode.model` (opcional) |
| `ANTHROPIC_DEFAULT_HAIKU_MODEL` | `claudeCode.tierModels.haiku ?? claudeCode.smallFastModel` (opcional; legado) `ANTHROPIC_SMALL_FAST_MODEL` también) |
| `ANTHROPIC_DEFAULT_{OPUS,SONNET,FABLE}_MODEL` | `claudeCode.tierModels.*`. Al iniciar localmente con una suscripción, con `nativePassthrough` activado y el modo de cómputo de contexto de 1M (el predeterminado), cada ranura sin configurar que cumpla los requisitos del marcado automático recibe su modelo nativo: `claude-opus-5-6[1m]` / `claude-sonnet-5-6[1m]` con Claude Code 2.1.354 o posterior, y `claude-opus-5-5[1m]` / `claude-sonnet-5-5[1m]` si la versión es anterior o desconocida. Fable usa `claude-fable-5-2[1m]` con Claude Code 2.1.290 o posterior y `claude-fable-5-1[1m]` si la versión es anterior o desconocida. Si `claudeCode.contextAccounting` se establece en `200k`, se desactiva el marcado automático `[1m]` y las ranuras sin configurar quedan vacías. El bloque de entorno manual del panel solo exporta Fable cuando se configura su ranura. Si está vacía, Claude Code elige el modelo Fable en la terminal donde se pega el bloque. |
| `ANTHROPIC_DEFAULT_{OPUS,SONNET,FABLE,HAIKU}_MODEL_NAME` | La etiqueta `/model` para una ranura de nivel que OpenCodex establece en un alias encaminado, tal como `gpt-6.1-sol (native)` para `ocx-claude-native--gpt-6.1-sol`. Sin ella, Claude Code etiquetas que rema con el alias. El alias mantiene el ID de modelo seleccionado. Cuando el env del sistema está encendido, el entorno launchd y el gancho de la carcasa obtienen el mismo par de ranura y etiqueta. Una ranura o etiqueta que usted mismo establezca se deja sola |
| `CLAUDE_CODE_ALWAYS_ENABLE_EFFORT` | `1` cuando `alwaysEnableEffort` está encendido (condicional) |
| `ENABLE_TOOL_SEARCH` | `claudeCode.toolSearch` cuando está establecido (condicional; no se inyecta de forma predeterminada; se aplica el valor de Claude Code - ver [Los esquemas de herramientas MCP llenan el contexto](#troubleshooting) ) |
| `CLAUDE_CODE_MAX_CONTEXT_TOKENS` | Anulación de contexto heredado cuando se establece `maxContextTokens` (condicional) |
Las variables que tú mismo exportas siempre ganan. Los argumentos adicionales pasan por: `ocx claude -p "hello"`.

Una excepción es que aproximadamente *donde* una variable viene de, no sobre la precedencia. El paquete Bun en entorno de ejecución carga automáticamente un proyecto `.env` / `.env.local`, por lo que un `ANTHROPIC_API_KEY` extraviado en el directorio desde el que se inicia solía parecer idéntico a una exportación deliberada, y deshabilitó silenciosamente una suscripción saludable a claude.ai a favor de la facturación API. `ocx claude` ahora ignora las credenciales Anthropic que solo un dotenv de proyecto introdujo. Un valor que exportó en su shell aún gana, en cada modo auth. Para usar una clave API deliberadamente, expórtela (`export ANTHROPIC_API_KEY=...`) en lugar de dejarla en un archivo de proyecto.

Lo mismo ocurre con cualquier otra variable que introduzca un dotenv de proyecto, como un `PORT` o una URL de base de datos pensados para las herramientas del propio proyecto. Claude Code lanzado directamente nunca carga un dotenv de proyecto, así que `ocx claude` mantiene esos valores fuera de la sesión enrutada y de la nativa; OpenCodex aún puede leerlos para su propia interpolación de configuración. Exporte la variable en su shell cuando la sesión del agente deba verla. Para ajustes de Claude Code por proyecto, use el bloque `env` del `.claude/settings.json` del proyecto, que Claude Code aplica por sí mismo.
El filtrado depende de la lista de nombres de variables que el lanzador `ocx` publicado entrega al entorno de ejecución Bun. Un lanzamiento directo con `bun src/cli/index.ts`, o un entorno demasiado grande para listarlo (en Windows, cerca del límite de 32 767 caracteres del bloque de entorno), deja los valores del dotenv de proyecto en su lugar, y los nombres `OCX_*` nunca se filtran.

<a id="native-fallback-when-claude-routing-is-off"></a>

### Repliegue nativo cuando el enrutamiento Claude está desactivado

`ocx claude` solía salir con un error cuando se deshabilitó el enrutamiento Claude. Ahora lanza el binario nativo `claude` en su lugar, por lo que el comando sigue siendo útil con el enrutamiento desactivado:

| Donde el enrutamiento está desactivado | ¿Qué sucede? |
| --- | --- |
| `claudeCode.enabled: false` en configuración | Lanzamiento nativo, con un aviso de que el enrutamiento está desactivado |
| El proxy en ejecución informa `enabled: false` desde `GET /api/claude-code` | Lanzamiento nativo; volver a habilitar la intercepción bajo demanda |
| `claudeCode.enabled` ausente o `true` | Enrutado a través del proxy, sin cambios |

Solo un `false` explícito desencadena la reserva, por lo que un proxy anterior al campo permanece enrutado. Un proxy que falta no es un disparador tampoco - con enrutamiento activado, `ocx claude` todavía inicia el proxy.

Una sesión nativa no debe heredar el estado proxy, por lo que el respaldo elimina los valores que puede **probar**
OpenCodex posee: `ANTHROPIC_BASE_URL` solo cuando apunta a la propia dirección de bucle de este proxy y puerto configurado *y* la admisión emparejada token es uno de los proxy emitidos; el
`CLAUDE_CODE_*` palancas de descubrimiento y auto-contexto; y ranuras de modelo que solo se resuelven a través del Proxy (enrutado alias y `provider/model` ID). Cualquier otra cosa es tuya y se conserva — un sin relación `http://localhost:8080` puerta de enlace y su propio `sk-ant-` Ambas credenciales sobreviven.

Si el valor predeterminado del selector `/model` guardado es un modelo solo de proxy, la sesión nativa vuelve a `claudeCode.model` cuando se puede usar de forma nativa y, de lo contrario, le advierte que pase `--model <Anthropic model>`. Un argumento explícito de `--model` siempre gana.

<a id="auth-mode"></a>

## Modo de autenticación

Claude Code necesita un token en `ANTHROPIC_AUTH_TOKEN` para hablar con una puerta de enlace, pero al establecer esa variable también deshabilita su inicio de sesión claude.ai y sus conectores. ¿Cuál de los dos desea depende de algo opencodex puede mirar hacia arriba, por lo que por defecto lo hace.

Deje **Modo de autenticación** en **Auto** (el valor predeterminado) en **Enrutamiento → Claude** y opencodex decide en cada lanzamiento:

| Lo que encuentra | Lo que hace |
| --- | --- |
| Un inicio de sesión Claude (cuenta `~/.claude.json` OAuth, `.credentials.json`, el llavero macOS o un `ANTHROPIC_API_KEY` exportado) | Deja el token sin configurar, por lo que su suscripción y los conectores siguen funcionando |
| Ninguna autenticación de Claude | Inyecta un token de marcador de posición, por lo que Claude Code deja de pedirle que inicie sesión y rutas a través del proxy |
| No puede decir (llavero ilegible, archivo corrupto) | Asume la suscripción e imprime una advertencia: nunca mueve a un suscriptor de pago al proxy en una lectura fallida |

Esto se vuelve a calcular cada lanzamiento, no recordado, por lo que el inicio o salida se recoge en el siguiente `ocx claude` sin nada que reconfigurar.

Elija **Suscripción** o **Proxy** explícitamente cuando lo desee. Una opción explícita se almacena en `claudeCode.authMode` y la detección nunca la anula, incluso después de iniciar sesión o salir más tarde. Vuelve a Auto para devolver la decisión.

Un llavero de macOS bloqueado cuenta como «no puede decir». opencodex espera hasta 1,5 segundos a que el llavero responda, nunca cancela el aviso de desbloqueo, y un proxy en ejecución no vuelve a consultar el llavero durante 60 segundos después de que una consulta agote el tiempo, para que las actualizaciones del dashboard no acumulen avisos. Cada nuevo proceso `ocx claude` pregunta una vez por su cuenta. Con `authMode` establecido en proxy o subscription, el llavero no se consulta en absoluto.

En macOS, la conexión automática (`claudeCode.systemEnv`) sigue la misma resolución, por lo que un `claude` simple lanzado fuera de `ocx` se comporta de la misma manera. Ese archivo es una instantánea actualizada cuando se inicia el proxy o se guarda la configuración, mientras que `ocx claude` siempre se resuelve en vivo.

<a id="system-environment-integration-macos"></a>

## Integración del entorno del sistema (macOS)

<a id="claude-desktop-modes-gateway-default-and-first-party"></a>

## Modos de escritorio de Claude: gateway (predeterminado) y first party

Claude Desktop puede usar OpenCodex en uno de dos modos mutuamente excluyentes. Elija en **Enrutamiento → Claude Desktop → Modo de conexión** en el tablero o con `ocx claude desktop apply
--first-party|--gateway`.

> Los perfiles de biblioteca de escritorio y `_meta.json` deben ser archivos regulares de como máximo 4 MiB. OpenCodex también rechaza el perfil generado o la salida de metadatos por encima de ese límite antes de reemplazar los archivos. Realice una copia de seguridad y reduzca manualmente la configuración de gran tamaño; un rechazo de tamaño no trunca los datos existentes. Las tiendas propiedad de la conexión mantienen sus límites más estrictos existentes.

<a id="gateway-default"></a>

### Puerta de enlace (predeterminado)

Las nuevas instalaciones usan **gateway** de forma predeterminada. Su perfil de terceros, que se describe a continuación, cambia toda la aplicación a OpenCodex como su puerta de enlace de inferencia. El chat se ejecuta localmente a través de OpenCodex y las funciones solo claude.ai no están disponibles. Los indicadores heredados `--static` / `--hybrid` / `--discovery-only` también seleccionan la puerta de enlace.

Los perfiles de pasarela usan distintos alias de modelo con un prefijo `claude-fable-5-` para que Claude Desktop 2.31226 pueda ofrecer su control de esfuerzo sin tratar cada modelo enrutado como el mismo modelo activo. Estos alias no cambian el modelo ascendente ni las etiquetas y los valores predeterminados de la familia que se muestran. Los alias anteriores siguen siendo decodificables para las sesiones existentes. Vuelva a aplicar el perfil de la puerta de enlace y salga / vuelva a abrir completamente el escritorio para cargar la nueva lista. El selector estático utiliza el menú de esfuerzo alternativo de Desktop; no anuncia una escalera autorizada por proveedor, y la normalización del esfuerzo normal del proveedor seleccionado aún se aplica. Este sigue siendo un mecanismo de compatibilidad específico de la versión del cliente.

Gateway apply rechaza los archivos de configuración ilegibles o no regulares, incluidos los enlaces de metadatos colgantes, antes de crear un nuevo perfil. Si la actualización de metadatos falla, apply restaura el contenido anterior del perfil o elimina un perfil que acaba de crear, pero solo mientras el perfil aún contiene lo que se escribió; si otro programa lo cambió mientras tanto, apply mantiene esa versión y los informes "retroceder perfil omitido". Apply vuelve a comprobar el perfil antes de la copia de seguridad y el reemplazo; si detecta una edición concurrente, se niega con `desktop_profile_changed`. Revisar la edición y volver a aplicar. Si la restauración del perfil también falla después de un error de metadatos, la razón informada incluye ambos errores; reconcilia el perfil y los metadatos antes de volver a intentarlo.

<a id="choose-which-models-claude-desktop-lists"></a>

#### Elegir los modelos que muestra Claude Desktop

**Enrutamiento → Claude Desktop → Lista de modelos de Desktop** tiene una casilla por modelo. Busca por nombre o filtra por proveedor y usa **Seleccionar todas las coincidencias** o **Borrar todas las coincidencias** para cambiarlas todas, incluidas las filas de **Mostrar más**. Pulsa **Guardar y aplicar** para escribir la lista en Desktop. Solo cambia la lista de Claude Desktop: los ajustes de modelos del proveedor, Claude Code, Codex y los demás clientes conservan todos los modelos.

**Modelos descubiertos recientemente** determina qué ocurre cuando un proveedor añade un modelo. **Mostrar automáticamente** lo añade a Desktop; **Mantener oculto hasta seleccionarlo** lo excluye hasta que marques su casilla. La selección se guarda en `claudeCode.desktopModelVisibility` y se conserva al actualizar o volver a aplicar el catálogo. Las familias por nivel de **Avanzado** siguen siendo opcionales y no determinan qué modelos se muestran. Un modelo oculto conserva su identificador de Desktop, por lo que una conversación que ya lo usa sigue funcionando.

La tarjeta separa los recuentos de modelos seleccionados, disponibles y aplicados. Cuenta por separado los seleccionados que ya no están disponibles y no los escribe. Si la selección no deja ningún modelo disponible, el escritor utiliza todos los disponibles, incluidas las rutas normalmente ocultas; cambia la selección y aplícala de nuevo para limitarla. Antes de aplicar, la tarjeta muestra qué identificadores ganará y perderá el archivo de perfil seleccionado. El recuento aplicado lee ese archivo; no verifica qué modelos ha cargado el proceso de Desktop. El estado indica **Guardado: aplica los cambios para actualizar Desktop** hasta que la lista guardada llegue al perfil. Reinicia Desktop para cargar los cambios.

Aplicar reemplaza la lista de modelos del perfil de Desktop de OpenCodex, incluida una lista editada a mano. El modo de solo descubrimiento (`--discovery-only`) no escribe ninguna lista y no usa esta selección. El dashboard no permite guardar una selección que oculte todos los modelos disponibles.

<a id="first-party-opt-in"></a>

### Primera parte (opcional)

:::caution[Riesgo para la cuenta]
El modo de primera parte envía su tráfico de suscripción Claude a través de un proxy de interceptación local. Anthropic puede tratar esto como una violación de sus términos y suspender la cuenta. Gateway es el default; elija la primera parte solo si acepta ese riesgo.
:::

El escritorio en sí no está reconfigurado: permanece conectado a claude.ai, y la pestaña Chat, los conectores, las sesiones en la nube y el control remoto siguen funcionando. OpenCodex solo escribe estas variables en el bloque `env` de `~/.claude/settings.json` (honrado por `CLAUDE_CONFIG_DIR`):

```json
{
  "env": {
    "HTTPS_PROXY": "http://opencodex:<per-install token>@127.0.0.1:10200",
    "NODE_EXTRA_CA_CERTS": "<home>/.opencodex/claude-intercept/ca.pem",
    "NO_PROXY": "127.0.0.1,localhost,::1,0.0.0.0"
  }
}
```

El ejemplo usa el puerto público `10100` y el puerto CONNECT predeterminado `10200`.
OpenCodex suma 100 al puerto público. Si usas un puerto público entre `65436` y
`65535`, configura `claudeCode.intercept.port` con un puerto TCP disponible en
este equipo para usar el modo first-party. De lo contrario, la interceptación y el
selector permanecen desactivados y `ocx doctor` omite la comprobación de conexión.
El proxy principal sigue funcionando.

`NO_PROXY` mantiene el tráfico de bucle, como un servidor local HTTP MCP en `127.0.0.1`, `localhost`, un nombre `*.localhost`, `::1` o `0.0.0.0`, fuera del proxy, que solo tuneliza HTTPS a hosts remotos. Un servidor en otra dirección `127.x` necesita que esa dirección se agregue a `NO_PROXY` usted mismo. Si ya ha establecido `NO_PROXY`, OpenCodex agrega solo las entradas de bucle invertido que faltan y registra su cambio en `opencodex-no-proxy.json` junto a `settings.json`. Desactivar first-party devuelve su valor original cuando OpenCodex podría registrarlo y no lo ha cambiado desde entonces; de lo contrario, se mantiene el valor actual, incluidas las entradas agregadas.

Claude Desktop first-party enruta su pestaña Código y subagentes a través de OpenCodex. El Claude Code CLI independiente tiene un interruptor de primera parte separado. Ambos clientes leen el mismo proxy `~/.claude/settings.json` y la configuración de CA: si solo un conmutador está encendido, el otro cliente aún transita el proxy local, donde termina TLS, pero sus solicitudes Messages retransmiten a Anthropic sin cambios. Otros Anthropic caminos retransmiten sin cambios y los anfitriones no relacionados siguen siendo túneles ciegos. Con el interruptor CLI encendido, el `claude` independiente también enumera los modelos enrutados en `/model`; ver [Selector de modelos en el CLI](#model-picker-in-the-cli).

Las conexiones WebSocket de Remote Control a la API de Anthropic se retransmiten a través de la intercepción. Con `claudeCode.anthropicBaseUrl` configurado, las conexiones que OpenCodex enruta van a esa base igual que las solicitudes HTTP, conservando su ruta delante: una base `https://gateway.example/anthropic` recibe `/anthropic/v1/session_ingress/ws/...`. Las conexiones retransmitidas de forma nativa van a `api.anthropic.com`; en un Linked Child, todas las actualizaciones WebSocket de Remote Control lo hacen. Si Remote Control sigue sin estar disponible, revise los [requisitos de Remote Control](https://code.claude.com/docs/en/remote-control#requirements) de Claude Code: ajustes como `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` pueden desactivar sus comprobaciones de funciones con independencia del enrutamiento de OpenCodex.

:::note[Proxy del sistema en Windows: Clash, v2rayN y proxies corporativos]
Cuando la intent del selector está desactivada en el inicio de OpenCodex, su relé Windows permanece desatado. Selector de giro el modo en adelante lo inicia dentro del servicio en ejecución; OpenCodex no necesita un reinicio. Para instalaciones de selección o instalaciones pendientes sin perfil de selección aplicado, un proxy de sistema Windows se entrega a la pestaña Código como `HTTPS_PROXY`, y ese valor tiene prioridad sobre el proxy OpenCodex en `~/.claude/settings.json`. La pestaña Código entonces va alrededor de OpenCodex y los modelos enrutados fallan allí, mientras que el CLI independiente sigue funcionando. Un perfil de selector seleccionado aplicado utiliza el proxy de salida fijo de Desktop mientras está disponible, incluso cuando La falta de confianza deja al selector pendiente y `claude.ai` Retransmite a ciegas. Consejos de bypass del proxy del sistema Se aplica cuando no hay un perfil de selector disponible seleccionado. Añadir `api.anthropic.com` a la lista de bypass del sistema proxy de su cliente proxy (en Clash Verge,
`system_proxy_bypass`), a continuación, cierre completamente y vuelva a abrir Claude Desktop. `ocx doctor` informa esto bajo "Claude Proxy de escritorio de primera parte vs Windows sistema". No puede evaluar un script PAC o detección automática de proxy (WPAD, "Detectar automáticamente la configuración"), por lo que informa de ellos como desconocidos; Con cualquiera de los dos, haz que el guión regrese `DIRECT` por `api.anthropic.com` o desactivar la detección. Si el La configuración de primera parte es obsoleta, te pide que ejecutes `ocx ensure` En lugar de informar `ok`.
:::

Los subagentes en los modelos enrutados (no Claude) no usan los hilos de mensajes del lado del servidor de Claude Code, porque solo Anthropic almacena ese estado. OpenCodex rechaza una solicitud roscada para tal modelo, y Claude Code reenvía ese giro, y los giros posteriores, con la conversación completa.

El modo se mantiene como `claudeCode.desktopMode`. Las instalaciones que ya se aplicaban en cualquiera de los dos modos lo conservan, incluidas las instalaciones de origen desde antes de que persistiera el modo. Un modo explícito tiene prioridad; de lo contrario, una fila de pasarela seleccionada propia, una huella dactilar de pasarela aplicada o configuraciones propias de origen en `~/.claude/settings.json` determinan el modo existente antes del valor predeterminado de la pasarela. Una sincronización de catálogo o actualización de lista nunca escribe un perfil de puerta de enlace sobre una instalación de origen resuelta. Un entorno first-party solo de CLI no es evidencia de que Desktop esté en modo first-party. La conmutación primero aplica el reemplazo, luego elimina la configuración del otro modo (solo los valores OpenCodex escritos: un `HTTPS_PROXY` o `NODE_EXTRA_CA_CERTS` extranjero, por ejemplo, un proxy corporativo, nunca se sobrescribe y en su lugar se rechaza la aplicación). Un reemplazo fallido conserva la conexión anterior. Si la retirada de la configuración anterior falla después de escribir el reemplazo, el comando informa de una limpieza incompleta; resuelva ese error antes de reiniciar Desktop. Una configuración de pasarela ya aplicada mantiene su modo guardado y su marcador de perfil incluso cuando falla la limpieza de la configuración de primera parte. Cierre completamente y vuelva a abrir el escritorio después de un cambio exitoso. `ocx ensure` refresca un env obsoleto de primera parte cuando la integración está ACTIVADA y lo elimina cuando está DESACTIVADA. Establecer `claudeCode.intercept.enabled: false` para deshabilitar el proxy por completo; no se puede aplicar de primera parte. Se rechaza una solicitud de una instalación existente de origen cuando la intercepción está deshabilitada; las nuevas instalaciones aplican puerta de enlace. En un cliente conectado, el proxy se ejecuta en el concentrador, por lo que `ocx claude desktop apply` utiliza el perfil de puerta de enlace.

<a id="picker-mode-opencodex-models-in-the-first-party-code-tab-picker"></a>

### Modo de selector: modelos opencodex en el selector de pestaña de código de primera parte

El modo Selector es parte del modo first party. En macOS, Windows y Linux está activado de forma predeterminada cuando se selecciona first-party, a menos que se establezca `claudeCode.intercept.picker: false`. Cambia el selector de pestañas de código de escritorio de primera parte para que enumere los modelos disponibles de opencodex por nombre. La primera vez que está habilitado, macOS puede pedirle que confíe en una autoridad de certificación local en el llavero de inicio de sesión, y Windows puede pedirle que confíe en el almacén raíz del usuario actual. Esa autoridad está limitada a `claude.ai` y sus subdominios. OpenCodex protege su identidad de firma exportable en el almacén de credenciales del sistema operativo y reutiliza el mismo certificado y clave validados en los reinicios normales. No se almacena ninguna clave de firma de selector de texto sin formato en el directorio de configuración OpenCodex. Todavía se aplican la validación de CA restringida completa y la verificación de confianza del sistema operativo, incluida la huella digital exacta con una hoja verificada en Windows. Con la misma identidad aprobada y un almacén de credenciales disponible, reiniciar OpenCodex no agrega ni elimina la configuración de confianza del certificado macOS. El reinicio y el estado nunca instalan confianza: si la confianza falta, se revoca o se desconoce, el selector permanece pendiente. Ejecute `ocx claude desktop picker on` o `ocx claude desktop picker trust` explícitamente para otorgar confianza, incluida la confirmación Windows cuando sea necesario. El inicio también intenta eliminar una clave de firma del selector en el disco antes de verificar si la interceptación está habilitada. La limpieza es el mejor esfuerzo y no permite la interceptación ni el bloqueo del inicio.

La migración de una sola vez desde una identidad de selector anterior puede requerir el consentimiento para eliminar su confianza anterior. Si la limpieza no puede terminar, el selector permanece indisponible y el perfil aplicado utiliza un relé ciego hasta que la limpieza tenga éxito; `ocx claude desktop picker status` informa que el estado. macOS puede pedirle por separado que desbloquee el llavero o apruebe el acceso de una aplicación a las credenciales almacenadas. Estos mensajes de acceso nativos aún pueden ocurrir en el reinicio o la actualización. En Windows, `on` o `trust` explícito puede mostrar una confirmación para agregar la raíz.

En Linux, la activación explícita del selector usa `certutil` para agregar la CA restringida del selector como autoridad de confianza en la base de datos NSS de usuario de Chromium.
Chromium usa primero `~/.pki/nssdb` si existe y, en caso contrario, `${XDG_DATA_HOME:-$HOME/.local/share}/pki/nssdb`.
OpenCodex recuerda en qué base de datos instaló la CA. Si esa base de datos no está disponible o no se puede confirmar la eliminación, OpenCodex deja la eliminación pendiente y vuelve a intentarla en el siguiente inicio.
Para los registros de eliminación antiguos, OpenCodex guarda la identidad de la base de datos NSS antes de eliminar la CA para poder verificar allí la eliminación en el siguiente intento.
Si la limpieza indica que se desconoce la base de datos NSS original, reinicie OpenCodex con el valor de `XDG_DATA_HOME` que estaba configurado al instalar el certificado.

El modo Selector permite hasta 64 KiB de encabezados en las solicitudes entrantes y respuestas ordinarias HTTP, preservando las cookies de sesión del navegador. Los encabezados de respuesta ascendente más grandes devuelven 502 y registran `upstream:headers-too-large`, sin valores de cookies ni rutas de solicitud. Las conexiones actualizadas continúan retransmitiendo bytes directamente después del protocolo de enlace de solicitud.

El modo Selector utiliza HTTP/2 con Claude Desktop, por lo que las transmisiones de chat de larga duración ya no utilizan las conexiones de Desktop a claude.ai. Las versiones anteriores podían dejar el chat atascado en "Sesión de carga cronometrada" mientras el modo selector estaba activado. Si el chat deja de cargarse con el modo selector activado, apáguelo con `ocx claude desktop picker off` e informe del problema.

Mientras el modo selector está activado, Claude Desktop llega a la red a través de OpenCodex. Si OpenCodex se detiene, el Escritorio estará sin conexión hasta que lo reinicie completamente o desactive el modo de selección. Compruebe el estado con `ocx claude desktop picker status`; use `ocx claude desktop picker trust` para repetir el paso de confianza, o apáguelo con `ocx claude desktop picker off`. El tablero tiene el mismo interruptor de selección bajo **Enrutamiento → Claude Desktop**. Después de seleccionar el perfil de selector, cierre completamente y vuelva a abrir Claude Desktop.

El modo Selector es parte del modo de primera parte, por lo que el [Riesgo de cuenta de primera parte](#first-party-opt-in) también se aplica a él. El catálogo de escritorio y CLI reescribe los límites de fila y metadatos de uso compartido: si la adición de modelos enrutados supera un límite, OpenCodex devuelve el catálogo original de Anthropic sin cambios en lugar de publicar una lista parcial.

Antes de recibir la primera respuesta del proveedor, una subida del selector que no avance durante 60 segundos se cierra sin una respuesta de éxito. En HTTP/2 solo se reinicia el stream afectado. El temporizador de inactividad se pausa si el proveedor aplica contrapresión y se elimina cuando termina la subida o llega la primera respuesta. No impone un límite a la duración total de la subida; siguen vigentes los límites del entorno de ejecución y del protocolo. Los streams de respuesta quedan fuera de este temporizador.

<a id="use-opencodex-models-from-the-desktop-code-tab-first-party-bindings"></a>

### Utilice los modelos opencodex en la token Código de escritorio (enlaces de origen)

En el modo first-party, el selector de modelos de la pestaña Código pertenece a claude.ai: sus filas (Opus 5.5, Sonnet 5, Haiku 4.5 y los modelos anteriores bajo **Más modelos**) provienen de su cuenta, y ninguna configuración local puede agregar una fila opencodex. Lo que llega a OpenCodex es el identificador de modelo Anthropic del selector en cada solicitud, por lo que une una fila de selector a una ruta opencodex:

```bash
ocx claude desktop bind claude-sonnet-4-6 xai/grok-4.7
ocx claude desktop bind claude-opus-4-6 native/gpt-6.1-sol
ocx claude desktop unbind claude-opus-4-6
```

o utilice **Enrutamiento → Claude Desktop → Fichas de código del modelo** en el panel de control. La selección de **Sonnet 4.6** en la pestaña Código es servida por `xai/grok-4.7`. El selector guarda la etiqueta Anthropic, y el modelo todavía se presenta como ese modelo Claude por el indicador del sistema Claude Code, así que prefiere filas que no use de otra manera (las entradas **Más modelos** son buenas candidatas). Los enlaces surten efecto en la siguiente solicitud; El escritorio no necesita un reinicio.

- Las rutas usan el vocabulario de ruta de escritorio: `provider/model`, o `native/<slug>` para el grupo nativo OpenAI. Una ruta debe ser una de las listas del panel de control como disponible.
- Un id de selector con fecha (`claude-haiku-4-5-20251001`) coincide con una vinculación sin fecha (`claude-haiku-4-5`), y `[1m]` y las selecciones de modo rápido siguen la misma vinculación.
- Los enlaces se almacenan en `claudeCode.intercept.modelMap` y se aplican solo al tráfico Claude Code que llega a través del proxy de intercepción local: la pestaña Código del escritorio y el `claude` CLI independiente en modo first-party. `ocx claude` sesiones y el punto final público `/v1/messages` las ignoran; el `claudeCode.modelMap` global todavía se aplica en todas partes, y un enlace lo gana para el mismo id.
- `ocx claude desktop status --json` informa de las vinculaciones vigentes en `firstParty.modelBindings`.

<a id="claude-code-cli-first-party"></a>

### Claude Code CLI de primera mano

Encienda el interruptor CLI en Conecte → Claude, o ejecute `ocx claude config set --first-party on`; use `off` para deshabilitarlo. El interruptor es inmediato y rechaza `{enabled:false, cliFirstParty:true}` antes de que se guarde cualquier campo; también puede negarse a activarse si la intercepción local no está disponible, la CA no puede prepararse, la configuración no se puede leer o una configuración proxy extranjera posee las claves. Desactivar persiste incluso cuando la intercepción no está disponible; deshabilitar el enrutamiento Claude solo deja intacta una configuración propia env. Para el tráfico de terminal totalmente nativo con solo Desktop first-party activado, configure `NO_PROXY='*'` en el shell. Esto aún conlleva el riesgo de la cuenta de primera parte indicado anteriormente. Deshabilitar el enrutamiento Claude deja intactas las configuraciones de propiedad env. Mientras el oyente vinculado sigue ejecutándose, cada solicitud Messages se retransmite sin cambios; después de que se detiene, el `claude` simple no puede conectarse hasta que OpenCodex se ejecute o Desktop/ CLI sea desactivado. Nativo `ocx claude` establece `NO_PROXY=*` solo para un propietario env sin un extranjero heredado `HTTPS_PROXY` / `https_proxy`. Con un proxy externo, conserva ese valor y advierte que la intercepción propiedad de la configuración aún se aplica; desactiva o desactiva la configuración de Desktop/ CLI first party. La interfaz de usuario distingue la incertidumbre sobre si la configuración todavía apunta a su proxy (desconocido), un proxy opencodex que contiene tokens con una CA extranjera (extranjero: arreglar HTTPS_PROXY / NODE_EXTRA_CA_CERTS) y un proxy de bucle de retorno sin token al lado de una CA extranjera (local: la propiedad no está confirmada; quite HTTPS_PROXY si no se usa). Con ajustes aplicados coincidentes y un oyente vinculado pero con el enrutamiento desactivado Claude, desactivado significa que las solicitudes de retransmisión no se modifican mientras está vinculado; apague la primera parte para eliminar los ajustes. Una URL propia sin oyente se detiene; un oyente vinculado con una CA propia pero con puerto o token no coincidente se rompe incluso cuando el enrutamiento está desactivado. Con una intención en, detenido o roto, más pantallas de interceptación no elegibles routingOff: el enrutamiento de Claude o la interceptación están desactivados, o esta máquina es un cliente de otro concentrador opencodex; habilitar la interceptación en esta máquina o a su vez de primera parte para eliminar la configuración. Cuando se detenga la interceptación, utilice **Iniciar interceptación** o `ocx claude intercept start` para volver a intentar dentro del servicio OpenCodex en ejecución. Guardar la configuración de la primera parte también lo inicia automáticamente. Un rechazo informa de enrutamiento deshabilitado, rol de cliente, un puerto público efímero, un puerto ocupado o un fallo de inicio. Para un puerto ocupado, libérelo o configure `claudeCode.intercept.port`. El inicio actualiza un entorno proxy Claude administrado existente solo después de que el proxy de intercepción se enlaza correctamente, utilizando su puerto vinculado; un puerto ocupado deja la configuración Claude sin cambios. Si un par ya está enlazado en un puerto diferente, la respuesta nombra ambos puertos; use el puerto enlazado o restaure el valor configurado. CLI no se aplica intent sin proxy; una intención con un proxy en vivo recibe el aviso de retransmisión compartida; cualquier proxy restante sin ninguna intención es residual, a menos que desconocido, extranjero o local tenga prioridad.

- descubrimiento de puerta de enlace (`/model` → "Desde la puerta de enlace") no se utiliza, porque Claude Code solo consulta
  `GET /v1/models` en una pasarela configurada. Los modelos enrutados llegan al selector de otra manera; ver
  [Selector de modelos en el CLI](#model-picker-in-the-cli). También puede enlazar un Anthropic incorporado id del modelo a una ruta (`ocx claude desktop bind`(arriba) o usar `modelMap`.
- `ANTHROPIC_SMALL_FAST_MODEL` y `CLAUDE_CODE_SUBAGENT_MODEL` son elegidos por el CLI antes de que se envíe la solicitud. El `claude` de primera parte simple usa sus valores `settings.json`. Routed `ocx claude` también ofrece el [ajuste de fuerza subagente](#forced-claude-code-subagent-model) en la página Subagentes y a través del CLI.
- `ocx claude` y first-party coexisten: una sesión iniciada con `ocx claude` habla con `ANTHROPIC_BASE_URL` (plain HTTP en loopback), que `HTTPS_PROXY` no cubre, por lo que el proceso llega a OpenCodex directamente y el proxy simplemente no ve tráfico desde él.
- Claude Code honra a `HTTPS_PROXY` / `NODE_EXTRA_CA_CERTS` como se documenta para proxys corporativos; una versión CLI que deja de hacerlo dejaría de enrutar, no rompería el inicio de sesión.

<a id="model-picker-in-the-cli"></a>

#### Vista previa antes de activarlo y homes de Claude

Al activar el interruptor en el panel, OpenCodex primero muestra las claves que añadiría o cambiaría en el `settings.json` del home predeterminado (por ejemplo `env.HTTPS_PROXY`, `env.NODE_EXTRA_CA_CERTS`, `env.NO_PROXY`) y espera tu confirmación. Nunca muestra valores y la vista previa no escribe nada; si cancelas o la vista previa falla, el interruptor queda apagado y no se envía ningún cambio. El interruptor aún puede rechazar el cambio después, al iniciar la intercepción o preparar su certificado y su token. Los scripts pueden leer la misma vista previa con `GET /api/claude-code/first-party/preview?enabled=true`.

El interruptor solo escribe en el home predeterminado de Claude (`CLAUDE_CONFIG_DIR`, o si no `~/.claude`). Si usas otros homes de Claude, añádelos en `claudeCode.extraConfigDirs` (por ejemplo `ocx config set claudeCode.extraConfigDirs '["~/.claude-work"]' --json`) y la página de Claude Code y **Enrutamiento → Conexiones de clientes** mostrarán adónde se dirige cada uno. OpenCodex solo lee esos homes y nunca busca otros en el disco.

**Conexiones de clientes** en la vista general de Enrutamiento muestra, para Codex, Claude Code (por home) y Claude Desktop, adónde debería ir el cliente, adónde apuntan ahora sus archivos, quién los controla, por qué difieren y qué claves cambiaría volver atrás.

#### Selector de modelos en el CLI

Con el interruptor de primera parte CLI encendido y el enrutamiento Claude habilitado, inicie un nuevo `claude` y abra `/model`. Sus modelos opencodex aparecen junto a los modelos Claude de su cuenta, etiquetados como " Grok 4.7 (xai)" y descritos con su ruta ( `opencodex · xai/grok-4.7` ). Escoger uno dirige esa sesión al modelo, al igual que un enlace.

- Solo las nuevas `claude` sesiones recogen la lista. Reinicie cualquier sesión que ya se estaba ejecutando cuando encendió o apagó el interruptor.
- Claude Code guarda la lista durante aproximadamente una hora. Encender o apagar el interruptor, y `ocx ensure`, borrar esa copia guardada, por lo que el siguiente lanzamiento `claude` trae uno nuevo. Si faltan los modelos enrutados (el primer lanzamiento después de que se inicie OpenCodex puede fallarlos mientras los modelos aún se están descubriendo), ejecute `ocx ensure` y reinicie `claude`.
- Las filas usan identificadores de estilo Claude (por ejemplo, `claude-opus-4-8-…`), porque el CLI solo ofrece identificadores con forma de modelos Claude. La pestaña Código de Claude Desktop no se ve afectada; sigue usando [Obligaciones de primera parte](#use-opencodex-models-from-the-desktop-code-tab-first-party-bindings).

<a id="claude-desktop-profile-gateway-mode"></a>

## Claude Perfil de escritorio (modo puerta de enlace)

El perfil de abajo está escrito solo en modo gateway. Claude Desktop utiliza un perfil separado del Claude Code. Abra **Enrutamiento → Claude Desktop** en el tablero de instrumentos. La tarjeta **Modelos** tiene las dos opciones que la mayoría de la gente necesita: **Modelo predeterminado** aparece primero en Claude Desktop y se envía como el nivel Opus, y **Modelo de tarea rápida** responde a las solicitudes de nivel Haiku de Desktop. Elegir un modelo allí lo traslada a esa familia y lo convierte en el valor predeterminado de la familia. Para colocar cada ruta usted mismo, abra **Avanzado: asignación de niveles Claude**, donde cada ruta disponible se encuentra en una de las cuatro familias: Opus, Fable, Sonnet o Haiku. Todas las rutas comienzan en Opus con un nuevo perfil. La primera ruta Opus se convierte en el valor predeterminado general inicial, y cada familia no vacía siempre tiene un valor predeterminado de familia.

Arrastre una fila a otra familia si lo desea. El arrastre es opcional: cada fila también tiene un control de movimiento visible que funciona con un mouse, un toque o un teclado. Utilice **Hacer predeterminado** para elegir el valor predeterminado de una familia y, a continuación, seleccione **Guardar y aplicar al escritorio**. Se permiten familias vacías. Si un valor predeterminado guardado no está disponible temporalmente, se utiliza la primera ruta disponible de esa familia hasta que vuelva.

También puede administrar el mismo perfil desde la línea de comandos:

Las instrucciones de edición de perfil a continuación describen el perfil local. La aplicación remota conectada se describe por separado a continuación.

```bash
ocx claude desktop [apply]
ocx claude desktop show [--json]
ocx claude desktop status [--json]
ocx claude desktop move <route> <opus|fable|sonnet|haiku> [--default]
ocx claude desktop default <opus|fable|sonnet|haiku> <route|none>
ocx claude desktop export <path|->
ocx claude desktop import <path> [--apply]
```

`ocx claude desktop` y `apply` aplican el modo seleccionado: la primera parte escribe el env del proxy Claude Code, la pasarela escribe el perfil actual en Claude Desktop. `show` da un resumen legible; `status` informa sobre el modo efectivo, el perfil aplicado o proxy env, drift, actividad de solicitud y (solo en modo puerta de enlace) salud de la política administrada Windows. Añadir `--json` para scripts. `export -` escribe la versión JSON a la salida estándar. Import valida el archivo completo antes de guardarlo, por lo que un archivo no válido deja el perfil actual sin cambios. Agregue `--apply` para escribir un perfil importado válido en Desktop inmediatamente. Use `none` solo para una familia vacía; cada familia no vacía debe mantener una predeterminada.

En Windows, una directiva Claude administrada por máquina puede hacer que Desktop ignore el perfil local de terceros. OpenCodex informa esto como `present`; una política que no puede leer es `unknown`, que también es una advertencia en lugar de un resultado limpio. El diagnóstico informa solo de ese estado: no expone nombres o datos de valores de directiva, y nunca elimina ni pasa por alto la directiva. Resuelva la directiva con su administrador y, a continuación, cierre completamente y vuelva a abrir Claude Desktop. La aplicación de nuevo también conserva las claves de perfil que OpenCodex no posee al actualizar sus campos de puerta de enlace y modelo.

Aplicar escrituras a los datos de usuario de Electron reales `configLibrary` de Claude Desktop: `~/Library/Application
Support/Claude/configLibrary` en macOS, `%APPDATA%\Claude\configLibrary` en Windows y `${XDG_CONFIG_HOME:-~/.config}/Claude/configLibrary` en Linux. Establezca `OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR` para una anulación de biblioteca explícita o `CLAUDE_USER_DATA_DIR` para una raíz de datos de usuario de escritorio alternativa. El directorio legacy `Claude-3p` no se lee ni se elimina automáticamente.

Las rutas no Anthropic reciben alias estables como `claude-fable-5-p01q`, con un código de cuatro caracteres prefijado `p`. `claude-opus-4-8-p...` ID de perfil anteriores siguen siendo ID de compatibilidad de solo decodificación; los nuevos perfiles usan el formulario Fable. OpenCodex mantiene una ranura de fecha sintética separada internamente para que las asignaciones de perfil existentes se mantengan estables, pero no expone esa fecha como el ID de modelo de Desktop: Desktop actual construye fechas de terminal de tira al comparar modelos de sesión activa, lo que puede suprimir los cambios de modelo. Real Anthropic Claude rutas mantienen sus identificaciones reales. Las nuevas rutas son predeterminadas para la familia Opus, pero mover una ruta no cambia el proveedor o el modelo al que llama. Los indicadores de aplicación heredados `--static`, `--hybrid` y `--discovery-only` permanecen disponibles para scripts existentes.

<a id="system-environment-integration"></a>

## Integración del entorno del sistema

Cuando `claudeCode.systemEnv` se establece en `true` (por defecto: **desactivado**), `ocx start` usa `launchctl setenv` para inyectar `ANTHROPIC_BASE_URL` y las variables de entorno relacionadas Claude Code en todo el sistema. Nuevas ventanas y pestañas de terminal, por lo tanto, encaminan comandos `claude` simples a través del proxy sin requerir la envoltura `ocx claude`. Las shells ya abiertas no se ven afectadas y deben reabrirse. El cambio de una ranura o palanca de modelo (`smallFastModel`, `tierModels`, `maxContextTokens`, auto-contexto, `autoCompactWindow`, `alwaysEnableEffort`) vuelve a aplicar la inyección de inmediato: una tecla opencodex inyectada anteriormente se actualiza, o se desactiva una vez que la configuración ya no la produce. Un valor que usted mismo establece con `launchctl setenv` antes de opencodex inyecta esa clave nunca se sobrescribe ni se elimina; una clave inyectada por opencodex sigue siendo propiedad de opencodex (se refresca, se desestablece y se elimina con `ocx stop`) incluso si cambia su valor a mano.

`ocx stop` y el apagado del proxy **desactivan las claves inyectadas** (no restauran los valores anteriores: solo se eliminan las claves que inyectó opencodex). El proxy también escribe `~/.opencodex/claude-env.sh`; `ocx start` instala un enlace de carga en `.zshrc` que lo lee automáticamente solo cuando hay un ejecutable del CLI de Claude Code en `PATH`. El arranque y `ocx ensure` eliminan el enlace propiedad de OpenCodex cuando Claude Code no está presente o la integración del entorno del sistema está inactiva. Claude Desktop usa su perfil aparte y no provoca la instalación del enlace del shell.

Mientras las ranuras de Opus y Sonnet están sin configurar, los valores compartidos siguen la versión de Claude Code que encuentra el proxy. Si el `claude` de un shell nuevo es anterior a 2.1.354, `claude-env.sh` cambia ese shell a `claude-opus-5-5[1m]` y `claude-sonnet-5-5[1m]`. Lee la versión en los archivos instalados sin iniciar Claude Code, con el `PATH` vigente en el momento de cargar el archivo. Si no puede determinar la versión, se mantienen los valores compartidos. Las aplicaciones que reciben su entorno solo de `launchctl` usan siempre los valores compartidos. Si una de ellas ejecuta un Claude Code anterior, configura ambas ranuras en OpenCodex. Un valor que hayas exportado en tu shell, o definido con `launchctl` antes de que opencodex inyectara esa clave, sigue teniendo prioridad, así que cámbialo o elimínalo antes.

Cada ranura se trata por separado. `claude-env.sh` la cambia solo mientras no esté configurada en OpenCodex y contenga exactamente el valor automático. Un valor que exportes tú se conserva, salvo que sea idéntico al automático.

Deshabilitar con `claudeCode.systemEnv: false` en la configuración o con el conmutador GUI. Esta función es solo macOS; en otras plataformas, use `ocx claude`.

<a id="native-claude-passthrough-subscription-pierce"></a>

## Paso nativo Claude (perforación de suscripción)

Sin ningún conjunto de anulación de autenticación, Claude Code mantiene su inicio de sesión claude.ai OAuth y lo envía al proxy. Las solicitudes de modelos genuinos `claude*` / `anthropic*` que no se reenvíen **verbatim** a `api.anthropic.com` con su credencial: betas, firmas pensantes, almacenamiento en caché rápido e identidad de facturación permanecen completamente nativas y los modelos enrutados siguen funcionando en la misma sesión a través de los alias del selector.

**Manejo del encabezado:** encabezados salto por salto más `host`, `content-length`, `accept-encoding`, `x-opencodex-api-key` y `origin` siempre se eliminan antes del reenvío. En un enlace que no sea de bucle de retorno, el paso a través nativo también requiere una credencial proxy válida en `x-opencodex-api-key`; `Authorization` y `x-api-key` entonces pertenecen sólo a Anthropic. Se elimina un secreto de admisión de proxy que se encuentra en el encabezado de cualquiera de los proveedores, mientras que se conserva una credencial de proveedor genuina en el otro encabezado. Las cabeceras de credenciales unidas por comas ambiguas no se reenvían.

El passthrough se activa cuando se cumplen todas estas condiciones: `nativePassthrough` no es `false`; el modelo comienza con `claude` o `anthropic`; el token portador o `x-api-key` comienza con `sk-ant-`; la resolución de alias/mapa de modelo devuelve el mismo modelo sin cambios; y, en un enlace que no es de loopback, el encabezado de admisión del proxy dedicado es válido. Esto también significa que la advertencia "los conectores claude.ai están desactivados" ya no aparece con `ocx claude`.

El único cambio en el cuerpo son los identificadores de llamada a herramientas. Un `tool_use.id` o `tool_result.tool_use_id` que Anthropic rechazaría (caracteres fuera de `a-zA-Z0-9_-`, o de más de 64), como uno que un modelo enrutado creó antes en la sesión, se reescribe a un id válido conservando el emparejamiento entre llamada y resultado. Los identificadores válidos se envían sin cambios, y un identificador vacío se responde con un 400 local.

Deshabilitar con `claudeCode.nativePassthrough: false`, `ocx claude config set --native-passthrough off` o el interruptor **Native Claude passthrough** bajo el pool de cuentas de Claude en Providers → Anthropic Claude → Accounts del panel; punto en otro lugar con `claudeCode.anthropicBaseUrl`. Los alias de entrada del selector de modelos de Claude y de Claude Desktop se resuelven antes de `modelMap`. Una entrada de `modelMap` cuya clave sea un ID de modelo sin alias dirige la solicitud a su modelo de destino en otro proveedor en ambos estados. Con el passthrough desactivado, un ID de modelo Claude sin alias ni mapeo pasa al enrutador. Este comprueba primero los alias de políticas de enrutamiento y luego los alias de combos. Si no hay coincidencia, comprueba, en orden, un proveedor habilitado cuyo `defaultModel` sea ese ID, un proveedor `anthropic` o `anthropic-*` habilitado, un proveedor cuya lista de modelos incluya el ID, un alias de modelo del proveedor y, por último, el proveedor predeterminado. Cuando la ruta es un proveedor OAuth de Anthropic, las cuentas de Anthropic guardadas en OpenCodex atienden la solicitud; una segunda cuenta guardada añade conmutación ante un 429, y el [pool de cuentas OAuth de Claude](#claude-oauth-account-pool-experimental) proactivo se aplica cuando `anthropicAccountPool.enabled` está activado. El enrutamiento sigue el ajuste desde la siguiente solicitud; reinicia las sesiones de Claude Code que ya estén en marcha para que sus ranuras de modelo y ventanas de contexto coincidan.

<a id="claude-desktop-on-a-connected-remote-hub"></a>

## Claude Desktop en un centro remoto conectado

Cuando esta máquina está conectada a un concentrador, `ocx claude desktop apply` (o `ocx claude desktop` ) utiliza la instantánea del modelo de escritorio del concentrador. Escribe el origen del concentrador conectado y los ID de modelo emitidos por el concentrador en la configuración del escritorio local sin generar alias de reemplazo localmente. Los modos estático e híbrido copian las entradas de instantánea; el modo de solo descubrimiento usa el origen de concentrador sin incrustar la lista de modelos.

El concentrador posee el perfil de escritorio, las asignaciones familiares y los valores predeterminados. Cambie esos en el concentrador, luego aplique nuevamente en el cliente conectado y vuelva a seleccionar el modelo en Desktop. Los alias antiguos creados solo en el cliente requieren volver a aplicar/reselección; no se migran automáticamente. Local `show`, las ediciones de perfil y la importación/exportación siguen siendo vistas y operaciones locales, no gestión de perfil de concentrador. Mientras está conectado, `ocx claude desktop import <path> --apply` no es compatible y rechaza la importación antes de guardar. La importación sin `--apply` sigue siendo local.

Apply lee la instantánea utilizando la credencial de datos de la conexión existente. No necesita token de administración y no carga ningún perfil. Si el concentrador es demasiado antiguo para admitir la instantánea, la respuesta no es válida o no hay modelos de escritorio disponibles, se aplican errores sin sustituir un catálogo local o un origen de bucle de retorno. Actualizar/configurar el concentrador y volver a aplicar.

Este cambio de alias no corrige la solicitud separada de reproducción y caché de mensajes `thinking` / `redacted_thinking` en [#3719](https://github.com/lidge-jun/opencodex/issues/3719). La admisión de proxy por sí sola no permite la transferencia nativa Anthropic; las rutas traducidas Anthropic aún pueden usar el almacenamiento en caché rápido. La fidelidad de reproducción y las comparaciones de caché siguen siendo un trabajo separado.

<a id="key-rotation-recovery-and-disconnect"></a>

### Rotación, recuperación y desconexión de llaves

La rotación de claves y la recuperación actualizan la credencial almacenada en el perfil de Desktop propiedad de la conexión junto con la credencial de conexión local. No se requiere volver a aplicar el escritorio manual solo para migrar la clave. Se conservan los ID de modelo existentes, las opciones de familia/predeterminado y la selección de perfil actual del usuario; la rotación no vuelve a seleccionar el perfil administrado ni vuelve a habilitar una integración deshabilitada. CLI JSON `rotation: "committed"` significa que la nueva clave está activa. `rotation: "rolled_back"` significa que la clave anterior fue retenida o restaurada, no que una nueva clave fue comprometida o la clave anterior revocada. La recuperación incierta o incompleta se informa como tal, en lugar de como una rotación exitosa.

La primera aplicación conectada registra los ajustes y la selección administrados anteriores para la restauración. La aplicación repetida y la rotación de la tecla conservan esa línea de base original. `ocx disconnect` restaura la configuración de propiedad de la conexión al tiempo que conserva los campos agregados por el usuario actuales y los perfiles no relacionados. La selección anterior se restaura solo si el perfil administrado sigue seleccionado; una selección de usuario válida posterior permanece seleccionada. Un perfil recién creado con adiciones de usuario se conserva en modo estándar legible en lugar de eliminar esas adiciones. `--keep-catalog` mantiene el catálogo, no la credencial de conexión de escritorio.

Para un perfil administrado más antiguo sin un registro original, OpenCodex puede migrarlo cuando pertenece inequívocamente al concentrador actual y a una clave de conexión reconocida. Aplicar, rotación / recuperación o desconexión directa puede manejar este caso sin una nueva bandera o requisito previo volver a aplicar. Una advertencia explica que la desconexión utilizará el modo estándar porque no se registraron los ajustes anteriores. Esa reserva elimina solo la configuración de la puerta de enlace propiedad de la conexión, conserva los campos de usuario y una selección válida separada, y se informa como reserva estándar, no como restauración original.

Los campos gestionados en conflicto, las credenciales no reconocidas o los registros de restauración dañados se conservan y se notifican para su resolución. La limpieza interrumpida puede reanudarse para la misma conexión; no borra una conexión más nueva o reclama la finalización mientras la restauración permanece incompleta. Termine la recuperación de rotación pendiente antes de iniciar la desconexión y conserve la misma opción de catálogo al volver a intentarlo.

Cierre completamente y vuelva a abrir Claude Desktop después de aplicar, rotación / recuperación o restauración: el cambio de archivos no reemplaza una credencial que ya tiene la aplicación en ejecución. OpenCodex no mata/reinicia la aplicación automáticamente. Disconnect funciona localmente sin revocar automáticamente la clave de concentrador o borrar copias externas arbitrarias; revoque por separado en el concentrador si lo desea.

<a id="the-model-picker-from-gateway"></a>

## El selector /model ("Desde la puerta de enlace")

Claude Code 2.1.129+ descubre modelos de puerta de enlace a través de `GET /v1/models?limit=1000` y los enumera en el selector nativo `/model`. Una fila sin un `description` dice "Desde la puerta de enlace"; opencodex envía uno por cada fila Claude Code CLI (`Routed by OpenCodex to <provider>/<model>`; las filas nativas usan `Routed by OpenCodex to native <model>`, las filas rápidas agregan ` · Fast` y las filas 1M mantienen la descripción base), que Claude Code muestra 2.1.257 + en su lugar. Claude Code 2.1.278 acepta un identificador de selector que contiene `claude` o `anthropic`. Un identificador no reconocido que comienza con `claude-` se contabiliza en 200k a menos que se desactive el compacto, por lo que opencodex expone los modelos enrutados como alias estables y reversibles que contienen `claude` pero no comienzan con `claude-`:

| Superficie | Formato | Ejemplo |
| --- | --- | --- |
| Claude Code CLI | `ocx-claude-<provider>--<model>` (plano) o `ocx-claude2-…` (escapado) | `ocx-claude-native--gpt-5.6-sol` |
| Claude Desktop 3P | `claude-fable-5-p<code>` (ranura de perfil de base36 3-char) | `claude-fable-5-p01q` |

El proxy elige la familia por solicitud: `?ids=cli` o `?ids=desktop` gana; de lo contrario, el agente de usuario `claude-code/*` obtiene el formulario CLI legible y otros clientes obtienen el código de escritorio. Ambas familias decodifican para siempre: un modelo guardado en `settings.json` bajo cualquier forma sigue funcionando. Cada entrada lleva un nombre de visualización honesto como `gemini-3-pro (gemini)`, más capacidades de modelo completo (escalera de esfuerzo de razonamiento, tipos de pensamiento) en la forma oficial de ModelInfo para que el modo de puerta de enlace de terceros de Claude Desktop pueda ofrecer su selector de esfuerzo. Los modelos Real Anthropic mantienen sus identificaciones canónicas. La fecha 2026 sintética es una ranura interna, no una fecha de lanzamiento. Los alias hash heredados y los identificadores `claude-ocx-<provider>--<model>` / `claude-ocx2-<provider>--<model>` de configuraciones anteriores aún se resuelven. Una identificación heredada configurada en una ranura de modelo OpenCodex (`claudeCode.model`, `tierModels`, `smallFastModel`) se envía automáticamente a Claude Code en su ortografía actual. Un id legado guardado por el propio selector de Claude Code sigue las rutas, pero Claude Code mantiene sus 200k contabilizando ese id. Elija `ocx-claude-` para una identificación guardada de `claude-ocx-`, y `ocx-claude2-` para una identificación guardada de `claude-ocx2-` escapado, por lo que se aplican tanto la ventana de contexto de catálogo efectiva como la compacta.

Los perfiles administrados más antiguos expusieron directamente sus ranuras internas `YYYYMMDD`. El escritorio afectado crea una tira de esa fecha de terminal al comparar modelos de sesión activa, por lo que dos rutas distintas pueden parecer idénticas y no se envía ninguna solicitud de control `set_model` ([#3782](https://github.com/lidge-jun/opencodex/issues/3782)). Los perfiles actuales exponen códigos no fechados en su lugar. Después de actualizar, vuelva a aplicar el perfil de escritorio y salga completamente y vuelva a abrir el escritorio; un trabajador que ya esté en ejecución aún puede conservar su antiguo ID en forma de fecha. El proxy continúa decodificando esos identificadores antiguos para la migración, pero no puede hacer que Desktop emita un switch suprimido.

También puede intentar seleccionar el modelo predeterminado previsto en el perfil OpenCodex Claude Desktop, volver a aplicar el perfil e iniciar una nueva conversación. Este es un paso de solución de problemas, no una solución garantizada. OpenCodex no puede observar el estado del selector; enruta la identificación del modelo que lleva cada solicitud. Confirme lo que el cliente envía bajo **Logs → requestedModel**.

Los modelos con una ventana de contexto larga (1M o, como mínimo, el umbral de compactación predeterminado de 829.800 tokens; los modelos Claude en una ruta Anthropic necesitan un 1M real) obtienen una fila adicional `…[1m]` en el selector. Seleccionarla hace que Claude Code contabilice un contexto completo de 1M para ese modelo, manteniendo la compactación automática; el proxy retira el marcador antes del enrutamiento.
Los modelos nativos de OpenAI compatibles con Fast también obtienen una fila `…--fast[1m]`, con la etiqueta `· Fast · 1M`, cuando cumplen la misma regla de contexto largo. Esto combina el nivel Fast nativo con la contabilización de contexto largo de Claude Code; no aumenta el límite de entrada del proveedor de origen. La fila conserva el límite de entrada del modelo nativo y la política de compactación automática existente.
La selección se guarda en el campo `model` de `settings.json` de Claude Code; las solicitudes entrantes resuelven el alias al modelo enrutado. En versiones anteriores de Claude Code, el selector permanece nativo: configura las ranuras mediante `ANTHROPIC_MODEL` o escribe cualquier identificador enrutado con `/model` (Claude Code transmite las cadenas tal cual).

**Reglas de gramática de Alias:** proveedor no debe contener `/` o `--` o igual `native`. Los identificadores de los modelos simples (no `/` o `~` ) mantienen el prefijo v1 `ocx-claude-…`. Los identificadores de modelo que contienen `/` o `~` acuñan el prefijo v2 `ocx-claude2-…` con escapes (`/` → `~s`, `~` → `~t` ), p. ej. `openrouter/anthropic/claude-opus-4-8` → `ocx-claude2-openrouter--anthropic~sclaude-opus-4-8`. Los alias v1 decodifican literalmente (de modo que se conserva un identificador de modelo histórico que contenía las secuencias de dos caracteres `~s` / `~t`); los alias v2 expanden los escapes. Las rutas que el formulario legible no puede expresar vuelven al alias hash. Los identificadores del modelo PUEDEN contener `--` (las divisiones de resolución en el primer `--` solamente); las identificadores nativas que contienen `--` vuelven a la forma hash.

**Orden de resolución del modelo:** `[1m]` marcador despojado → alias legible decodificado → Alias de hash de escritorio decodificado → `modelMap` coincidencia exacta → coincidencia de fecha desprovista (`-20250514` eliminado) → paso.

<a id="desktop-alias-resolution"></a>

Un ID de escritorio en forma de fecha no resuelto también puede ser un modelo nativo genuino que falta en el descubrimiento. Messages y count-tokens devuelven HTTP 503 con el error `desktop_model_mapping_unavailable` fijo cuando la evidencia disponible no puede resolver ese ID; esto no establece que el modelo no es válido. Los alias de hash heredados desconocidos todavía devuelven HTTP 400. Ninguno de los casos quita la fecha o vuelve a otra ruta. Los ID conocidos, las asignaciones registradas y las coincidencias exactas `modelMap` mantienen su comportamiento existente, incluidos los ID nativos reales reconocidos. Actualizar el descubrimiento del modelo o volver a aplicar el perfil del concentrador conectado antes de volver a intentarlo; reintentar solo no garantiza la resolución.

Cada entrada lleva un nombre de pantalla como `gemini-3-pro (gemini)`, más capacidades de modelo completo (escalera de esfuerzo de razonamiento, tipos de pensamiento) en la forma oficial `ModelInfo`. Los modelos Real Anthropic mantienen sus identificaciones canónicas en ambas superficies.

<a id="context-variant-1m-marker"></a>

### Variante de contexto `[1m]` marcador

Estas comprobaciones utilizan la ventana de catálogo efectiva, que puede incluir un [Estimación del proveedor personalizado](/es/reference/configuration/providers/#context-windows-on-custom-providers). Una estimación no verifica la capacidad real del relé.

Los modelos con una ventana de contexto de catálogo efectiva de 1M, o al menos el umbral de compactación predeterminado de 829.800 tokens, obtienen una fila de selectores `…[1m]` adicional; el piso es fijo, por lo que un valor de compactación personalizado no lo baja, y los modelos Claude en una ruta Anthropic necesitan un 1M genuino. Desactivar el autocontexto limita la fila a ventanas de 1M. Seleccionarlo hace que la cuenta Claude Code sea un contexto completo de 1M. El proxy quita el sufijo `[1m]` insensible a mayúsculas y minúsculas antes de la resolución y el enrutamiento de alias.

<a id="auto-context-big-context-models-without-the-200k-ceiling"></a>

## Contexto automático (modelos de gran contexto sin techo de 200k)

Claude Code cuentas 200k tokens para cualquier modelo que no reconozca. **Contexto automático** (activado por defecto) corrige que:

1. Las ranuras env de lanzamiento obtienen el marcador `[1m]` cuando la ventana de catálogo efectiva del modelo está por encima de 200k **y** al menos el umbral autocompacto configurado. Las filas del selector Discovery y Desktop no siguen ese umbral: usan el piso fijo de 829.800 tokens (un 1M genuino para los modelos Claude en una ruta Anthropic).
2. La ventana de compactación predeterminada es `829800` (rango de `100000` a `1000000`). Si el catálogo incluye ventanas más pequeñas, `ocx claude` añade `--settings` para esa sesión. Conserva el valor predeterminado y ajusta la compactación al 95 % de la ventana conocida de cada modelo más pequeño, siempre que el resultado esté dentro del rango admitido. Al cambiar de modelo con `/model`, Claude Code selecciona la ventana correspondiente. Las claves se limitan a los identificadores detectados en la puerta de enlace y a las ranuras de modelo del lanzador. Si ningún modelo cumple los requisitos, se conserva `CLAUDE_CODE_AUTO_COMPACT_WINDOW`. También se conserva esta variable si el JSON generado supera 4.000 caracteres en Windows o 32.000 en otros sistemas. En Windows, se vuelve a usar la variable si los argumentos escapados superan en total los 7.000 caracteres, para dejar margen para el shim y el intérprete de comandos.

El JSON generado usa el ámbito de configuración de la línea de comandos de Claude Code, con prioridad sobre los archivos locales, del proyecto y del usuario, y por debajo de la configuración administrada. Pasar `--settings <file>` o `--autocompact` omite el JSON generado. El lanzador reenvía los argumentos explícitos de `--settings` tal como se proporcionaron y deja que Claude Code gestione los archivos.

Al omitir el JSON con cualquiera de esas opciones, el lanzador conserva la variable `CLAUDE_CODE_AUTO_COMPACT_WINDOW` si el contexto automático la establece. Exportarla explícitamente también omite la generación y conserva su valor. Claude Code da prioridad a un valor válido de esta variable sobre `--autocompact` y la configuración de compactación guardada. Para usar la política de compactación de un archivo, configura `claudeCode.autoContext` como `false` para desactivar la inyección automática, elimina cualquier valor exportado de `CLAUDE_CODE_AUTO_COMPACT_WINDOW` y pasa `--settings <file>`. Consulta el [orden de precedencia de la compactación automática de Claude Code](https://code.claude.com/docs/en/model-config#set-the-auto-compact-window).

La configuración generada por modelo se aplica a las sesiones enrutadas mediante `ocx claude`. El lanzador omite esa configuración y conserva los argumentos y el entorno de inicio originales si algún argumento coincide exactamente con un comando o alias de Remote Control (`remote-control`, `rc`, `bridge`, `remote` o `sync`), incluidos los valores de opciones y los argumentos después de `--`. La opción de sesión `--remote-control` admite la configuración generada. El campo `modelUsage.contextWindow` puede diferir de la ventana de compactación que muestra `/context`.

Tres estados de configuración:

- **ausente / `true`:** habilitado (predeterminado)
- **`false`:** desactivado - sin marcadores, sin inyección de ventana de compactación
- **set legado `maxContextTokens`:** auto-contexto está implícitamente deshabilitado

El valor de compactación es ajustable en la página Claude. **Aviso:** elevarlo más allá de la ventana real de un modelo rompe ese modelo: los errores de chat se eliminan antes de que el resumen pueda disparar.

La ventana de contexto anunciada de un modelo no garantiza que una solicitud pesada de herramientas se ajuste al límite de entrada ascendente. Un rechazo de límite de entrada clasificado alcanza Claude Code como `invalid_request_error` con `context_length_exceeded`, redactado de la manera Anthropic palabras ( `prompt is too long: …` ), por lo que Claude Code compacta la conversación y vuelve a intentar por sí solo; una respuesta sin transmisión usa HTTP 400 en lugar de una 502 reintentable. Los proveedores en el carril nativo Messages tienen la misma redacción.

La normalización de errores Messages usa mensajes fijos redactados por el proxy. Un rechazo reconocido por exceso de contexto devuelve `prompt is too long: The request exceeds the model's context window.` en lugar del texto o los recuentos del proveedor. Los errores de tasa de transferencia usan una frase fija distinta para límites de tasa.

En los flujos Messages nativos y de reenvío de credenciales del cliente, solo se normalizan los bloques cuyo primer campo que no sea comentario sea exactamente `event:error` o `event: error`. El diagnóstico completo dentro del límite de retención de errores de 1 MiB determina la indicación de recuperación. Si supera ese límite, el flujo emite `The provider stream reported an error.` sin una indicación de compactación (OVERSIZE-1M) y conserva el estado HTTP ya enviado. Por separado, al convertir errores recopilados en una respuesta nativa sin streaming, se devuelve 502 donde antes un sobre de error sin tipo construido por el proxy devolvía 200 (FOLD-502). Consulta el [contrato de formato Messages](/es/reference/proxy-formats/#post-v1messages-and-count_tokens) para el orden de campos, la reproducción tras un cambio de evento y el alcance de ambas excepciones.

Si la compactación en sí misma aún excede el límite, conserva el historial original e intenta compactar una bifurcación con menos herramientas habilitadas o esquemas MCP, si tu cliente admite ese flujo de trabajo. Un marcador `[1m]` o una configuración de contabilidad de cliente más grande no eleva el límite ascendente, y OpenCodex no elimina silenciosamente el historial o las herramientas para que encaje.

Los modelos Anthropic nativos Sub-1M nunca se marcan automáticamente. Una ventana compacta que usted mismo exporta gana para el marcado de la ranura de lanzamiento (el proxy utiliza su valor para decidir qué modelos son seguros para marcar). Las filas de descubrimiento ignoran esa exportación y mantienen el piso fijo. Los valores de configuración no válidos editados manualmente vuelven a 829.800.

<a id="context-accounting-1m-by-default-200k-opt-in"></a>

### Contabilidad de contexto (1M por defecto, 200k opt-in)

`claudeCode.contextAccounting` decide lo que opencodex escoge por defecto. Ausente (`1m`, el predeterminado), los modelos de ventana larga se ofrecen a 1M en las ranuras de env de lanzamiento, los selectores de escritorio, Desktop 3P (`prefer1m`) y subagentes generados. Configure `200k` para excluirse: nada se marca `[1m]` automáticamente, `CLAUDE_CODE_AUTO_COMPACT_WINDOW` no se inyecta y Desktop 3P cae `prefer1m` mientras mantiene `supports1m`. Un selector que usted mismo marca como `[1m]` permanece disponible (los subagentes generados y forzados aún dejan caer un marcador que la ventana del modelo no puede llevar), y el descubrimiento aún enumera las `· 1M` filas de modelos con ventanas de catálogo de al menos 1M. `200k` gana sobre el contexto automático: una ventana compacta que exporta ya no activa el marcado automático, aunque opencodex deja su propia exportación en su lugar.

```bash
ocx claude config set --context-accounting 200k
```

<a id="effective-model-environment"></a>

### Entorno modelo eficaz

`effectiveModelEnv` calcula seis ranuras inyectadas por `ocx claude` / system env / shell file:
`ANTHROPIC_MODEL`, cuatro `ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU,FABLE}_MODEL`, y legado
`ANTHROPIC_SMALL_FAST_MODEL`. El haiku efectivo es `tierModels.haiku ?? smallFastModel`, alimentado a las dos variables del haiku.

Cuando `ocx claude` se lanza en modo de suscripción, el propio inicio de sesión de Claude Code lleva una identificación desnuda de Claude como `claude-sonnet-5` directamente a Anthropic, por lo que esos id toman sus ventanas de contexto del registro del proveedor, lo que sea que otro proveedor enumere bajo la misma identificación. Una ranura Opus, Sonnet o Fable desactivada obtiene el identificador nativo Claude Code y resuelve ese alias, con el marcador `[1m]`, porque detrás de una puerta de enlace Claude Code cuenta con un identificador sin marcar en 200k. Una fila `anthropic` tapada por debajo de 1M o una entrada `claudeCode.modelMap` mantiene su identificación sin marcar, y el Haiku nunca se llena ni se marca. Cuando el lanzamiento utiliza autenticación proxy o `nativePassthrough` está desactivado, el enrutador decide, y solo cuenta la ventana de una fila enrutada. El env del sistema y el archivo de shell dejan espacios sin establecer vacíos, ya que sus valores también alcanzan lanzamientos que pasan por un concentrador.

Cuando tanto `tierModels.haiku` como `smallFastModel` están ausentes, OpenCodex deja ambas variables auxiliares sin establecer; Claude Code luego elige su modelo de ayudante nativo (actualmente Sonnet), que puede incurrir en cargos de proveedor nativo.

<a id="roster-agents-injectagents"></a>

## Agentes de lista (injectAgents)

Proxy inicio / asegurar, `ocx claude`, y el tablero de instrumentos relevante guarda sincronizar su lista de subagentes destacados (pestaña Subagentes, hasta 5 modelos) más `ocx-self` en `~/.claude/agents/ocx-*.md`.

- **`ocx-self`** pines su `/model` selector predeterminado (regresando a `claudeCode.model`); omitido cuando ninguno existe. No utiliza la herencia modelo.
- Cada cuerpo de agente contiene una directiva `<!-- ocx-route: <model> -->`: el proxy usa esto para fijar la ruta real. Por lo tanto, el argumento `model` de la herramienta Agente es inerte; pase `"haiku"` como marcador de posición.
- Frontmatter lleva el alias; el enrutamiento es impulsado por directivas.
- Solo los archivos `ocx-*.md` verificados con marcadores que contienen `generated-by: opencodex` se sobrescriben o podan; sus propios agentes nunca se tocan.
- Los archivos se sincronizan atómicamente por archivo (escribir + renombrar).
- `enabled: false` o `injectAgents: false` podan todas las definiciones de propiedad verificada.
- Desactivar Claude Code con el interruptor de integración del dashboard también intenta eliminarlas de inmediato, para que una sesión nativa de `claude` iniciada después deje de ver agentes exclusivos del proxy. Los archivos que no se puedan borrar permanecen; si otra instancia de OpenCodex es propietaria de `~/.claude/agents`, no se modifica nada. Volver a desactivar reintenta la limpieza y también elimina definiciones que haya dejado una versión anterior.
- El éxito CLI guarda de primera parte y persiste la configuración de primera parte del escritorio también intenta la sincronización de la lista de mejor esfuerzo, incluida la configuración repetida para reparar las definiciones que faltan. La configuración y la reversión rechazadas no sincronizan los agentes. Desactivar el registro de primera persona por sí solo no deshabilita el registro del agente.
- Los cambios de GUI PUT y de lista se vuelven a sincronizar inmediatamente; cada inicio/garantía de proxy en primer plano o en segundo plano reconcilia los archivos de propiedad antes de que un lanzamiento posterior Claude Code los lea. Inicie una nueva sesión Claude después del registro para que cargue las definiciones generadas.

Despacho: `subagent_type: "ocx-gpt-5-6-sol"`. Los objetivos con capacidad de 1M transportan automáticamente `[1m]`.

<a id="bundled-skill-elision-blockedskills"></a>

## Elisión de habilidades agrupadas (blockedSkills)

La habilidad `claude-api` incluida en Claude Code inyecta ~840 KB (~136k tokens) de documentación de Anthropic que se activa automáticamente cuando se menciona un modelo de Claude. Los modelos enrutados no están entrenados en ese paquete, por lo que por defecto opencodex reemplaza el contenido de la habilidad con un stub corto en las solicitudes **enrutadas**. El passthrough nativo de Anthropic no se toca.

**Se manejan dos transportistas:**

1. **Portaherramientas de resultados:** asistente `Skill(...)` llama - el cuerpo `tool_result` emparejado se reemplaza por un stub cuando la entrada JSON de carcasa inferior contiene un nombre bloqueado.
2. **Portador de bloque de texto:** un bloque de texto de usuario ≥ 10.000 caracteres a partir de `Base directory for this skill: ` - emparejado cuando el nombre base de directorio es igual a un nombre bloqueado (insensible a mayúsculas). La línea de directorio se inspecciona solo hasta 4.096 unidades de código UTF-16; una línea más larga se envía sin cambios, incluso cuando no tiene una nueva línea de terminación.

Configurar con `claudeCode.blockedSkills` (por defecto `["claude-api"]`; `[]` deshabilita la elisión por completo). El stub mantiene intacto el emparejamiento de llamada/resultado de la herramienta.

<a id="model-map-interception"></a>

## Mapa de modelos (intercepción)

`claudeCode.modelMap` reescribe los identificadores de modelo de entrada Anthropic antes del enrutamiento:

```json
{
  "claudeCode": {
    "modelMap": {
      "claude-sonnet-4-5": "gemini/gemini-3-pro",
      "claude-haiku-4-5": "gemini/gemini-3-flash"
    }
  }
}
```

Orden de búsqueda: descubrimiento alias → id exacto → id con fecha sufijo despojado (`-20250514`) → passthrough.

Véase [Resolución de alias de escritorio](#desktop-alias-resolution) para la política de rechazo.

<a id="sidecar-matrix-web-search-and-image-understanding"></a>

## Matriz Sidecar: búsqueda web y comprensión de imágenes

Los modelos enrutados no todos tienen las mismas herramientas alojadas o soporte de imágenes. opencodex llena esos vacíos antes de que el modelo principal responda:

- El **web-buscar sidecar** ejecuta la búsqueda alojada real, luego le da al modelo enrutado la respuesta y las fuentes como resultado de la herramienta.
- El **visión sidecar** describe una imagen adjunta antes de llamar a un modelo listado en `noVisionModels`, luego reemplaza la imagen con esa descripción.

Ambos sidecars pueden usar cualquiera de los dos backend:

| Backend | Cómo funciona | Lo que se requiere |
| --- | --- | --- |
| `openai` | Un pequeño modelo GPT a través del proveedor ChatGPT `forward` | Un inicio de sesión ChatGPT y un proveedor habilitado `authMode: "forward"` |
| `anthropic` | Claude a través de Anthropic OAuth almacenado; la búsqueda web utiliza `web_search_20250305` y la visión envía la imagen a Claude para su descripción | Un proveedor `adapter: "anthropic"`, `authMode: "oauth"` habilitado cuya cuenta activa almacenada no está marcada como `needsReauth` |

Un `backend` explícito siempre gana. Cuando se omite, el sidecar **web-search** siempre selecciona `openai` (`anthropic` se ejecuta solo cuando se configura explícitamente), mientras que el sidecar **visión** selecciona `anthropic` si existe una cuenta Anthropic OAuth almacenada utilizable, de lo contrario `openai`. La selección explícita de `anthropic` sin una credencial utilizable **falla cerrado**: opencodex no toma prestadas silenciosamente credenciales ChatGPT ni cambia los backends. El backend OpenAI también se mantiene desactivado sin autorización de inicio de sesión y sin un proveedor de forward.

Las repeticiones enrutadas de entrada de Claude adjuntan el inicio de sesión principal de ChatGPT a la solicitud interna, de modo que los sidecars de OpenAI siguen accesibles aunque el portador de entrada de Claude Code sea solo la credencial del proxy. Ese portador nunca se reenvía al proveedor principal enrutado.

```json
{
  "webSearchSidecar": {
    "backend": "anthropic",
    "model": "claude-sonnet-5",
    "maxSearchesPerTurn": 3
  },
  "visionSidecar": {
    "backend": "anthropic",
    "model": "claude-sonnet-5",
    "maxDescriptionsPerTurn": 8
  }
}
```

`maxDescriptionsPerTurn` limita las nuevas descripciones de imágenes en un turno de modelo principal. Los hits de caché y las descripciones duplicadas en vuelo no consumen el límite. Las descripciones exitosas para las imágenes `data:` se almacenan en caché por backend, modelo, detalle, bytes de imagen y contexto de solicitud, por lo que el mismo par imagen-contexto no se describe de nuevo en cada repetición. Las imágenes remotas `https:` nunca se almacenan en caché porque su contenido puede cambiar.

Consulte la [referencia de configuración](/es/reference/configuration/server/#sidecars) para conocer cada clave. La búsqueda web y la descripción de imágenes con OAuth de Anthropic reutilizan el precedente de huella dactilar OAuth de Claude Code que ya existe en el repositorio, pero aun así conviene probarlas en profundidad con su cuenta y su carga de trabajo antes de depender de ellas en ejecuciones largas y desatendidas.

<!-- TODO(WP5 GUI): Add the sidecar settings-screen walkthrough after the GUI controls ship. -->

<a id="client-tools-on-cursor-routes"></a>

## Herramientas de cliente en rutas Cursor

Cuando Claude Code utiliza un modelo respaldado por Cursor, OpenCodex conserva nombres de herramientas de clientes reconocidos como `Bash`, `Read`, `Write`, `Edit`, `Grep`, `Glob` y `Task` en el catálogo Cursor, la guía de herramientas y las llamadas reproducidas. Esto mantiene los nombres consistentes con las instrucciones de Claude Code. Los marcos de ejecución nativos de Cursor que se deniegan dirigen el modelo a las herramientas de cliente disponibles en ese turno.

Un catálogo mixto que contiene un puente Codex `exec_command` o `shell_command` usa alias de cable como `ocx_client_Read` para evitar colisiones de herramientas Cursor; las llamadas devueltas a Claude Code todavía usan sus nombres de herramientas originales. Las herramientas Namespace MCP mantienen sus identidades namespace. OpenCodex incluye estos alias en el presupuesto de bytes de transporte de Cursor, por lo que se omite una herramienta cuya definición excedería el límite para ese turno.

<a id="reasoning-effort"></a>

## Esfuerzo de razonamiento

Al traducir solicitudes de Messages a Responses, se asigna el valor de `/effort` de Claude Code así:

| Formato de protocolo | Mapeo |
| --- | --- |
| `thinking.type: "adaptive"` + `output_config.effort` | Esfuerzo pasado directamente ( `minimal` `low` `medium` `high` `xhigh` `max` `ultra`) |
| `thinking.type: "enabled"` + `budget_tokens` | ≤ 4096 → `low`, ≤ 16384 → `medium`, por encima de → `high` |
| `thinking.type: "disabled"` | `reasoning: { effort: "none" }`; resumen omitido |

Para las solicitudes traducidas, el nivel resuelto aparece en la columna **Esfuerzo de razonamiento** del registro de solicitudes. Gestionado nativo Messages registro habilitado pensamiento presupuestos como `budget:<tokens>` cuando no reconoce `output_config.effort` está presente; este registro no cambia el cuerpo del cable.

### Codex Persistent

Esta sección describe las solicitudes que envía Claude Code a rutas compatibles con el modo Persistent nativo de Codex. Si usa Codex como cliente y Claude como modelo, consulte [OpenCodex Persistent](/es/guides/codex-app-models/#opencodex-persistent).

Claude Code no tiene un nivel Persistent, así que OpenCodex ofrece dos formas de pedir Codex
Persistent en una ruta compatible. Usa `gpt-6.3-astra` nativo o una ruta de Chat o Responses compatible
con OpenAI que acepte el esfuerzo Persistent de Codex e incluya `persistent` en la entrada del modelo en
`modelReasoningEfforts`. Añadir la etiqueta a una sesión de CLI, un agente ACP o una ruta Messages
no habilita este modo.

- **Sesión principal:** elija la fila `· Persistent` en `/model`, o escriba el id base con el sufijo
  `--persistent`, por ejemplo `ocx-claude-native--gpt-6.3-astra--persistent`. La fila solo se lista para
  modelos nativos; un modelo enrutado se elige escribiendo su id con sufijo. El proxy quita el sufijo
  y enruta el modelo base. El sufijo no se decodifica cuando el id completo nombra un modelo real
  (una entrada de `claudeCode.modelMap`, o un modelo que lista el catálogo o el proveedor), ni cuando
  la ruta base no admite Persistent; ese id se enruta tal como está.
- **Persistent en el nivel Fast:** elija la fila `· Fast · Persistent`, o añada los dos sufijos en este
  orden: `ocx-claude-native--gpt-6.3-astra--fast--persistent`. La fila se lista para los modelos nativos
  que también tienen una fila `· Fast`; para un modelo enrutado, escriba los dos sufijos.
  Igual que con `--fast` solo, una ruta sin nivel Fast ignora esa parte y ejecuta solo Persistent. Con `fastRows: false`, el sufijo combinado no se decodifica.
- **Subagentes generados:** configure `claudeCode.subagentEffort` como `persistent`.

En ambos casos la solicitud se envía con el esfuerzo Persistent de Codex y sustituye el valor de
`/effort`. Cuando la ruta resuelta es un modelo nativo, OpenCodex también añade tras el prompt de
sistema las instrucciones de modo persistente y de presupuesto del turno del catálogo, como hace la
CLI de Codex, y `count_tokens` las cuenta. Su plazo de 24 horas se renueva cada 12 horas. Una ruta
sin Persistent no recibe ninguna de las dos.

<a id="inbound-translation-messages--responses"></a>

## Traducción entrante (Messages → Responses)

El proxy traduce cada solicitud Anthropic Messages API al formato Codex Responses API:

| Messages entrada | Responses salida |
| --- | --- |
| Nivel superior `system` | `instructions` (bloques de texto unidos con `\n\n`). Para GPT-6.2 Sol/Astra y GPT-6.3 Astra con inicio de sesión de Codex, se envía como el primer mensaje `developer` para poder almacenarse en caché |
| `messages[].role: "system"` | Se traducen a mensajes `developer` en su posición original |
| Texto / imagen del usuario | `input_text` / `input_image` (base64 → URL de datos) |
| Texto del asistente | `output_text` |
| Asistente `tool_use` | `function_call` ( `input` → `arguments` serializado como JSON ) |
| Usuario `tool_result` | `function_call_output` (prefijo `is_error` → `[tool error]`) |
| `tool_reference` en un resultado de herramienta | De forma predeterminada, texto `Tool loaded: <tool_name>` en el resultado emparejado. La [opción de carga añadida al historial](#preserve-cache-prefixes-when-client-tools-load) puede colocar una función diferida actualmente declarada junto al resultado exitoso de descubrimiento del cliente, si la ruta Responses final cumple los requisitos. Una referencia por sí sola nunca concede una herramienta ni habilita búsqueda del servidor. |
| `thinking` / `redacted_thinking` repetición | `reasoning` artículos con `ocxr1` sobres limitados para firmas y cargas útiles redactadas |
| Herramientas de función | `{type: "function"}` (`web_search*` → `{type: "web_search"}`). En una ruta a `api.anthropic.com`, las declaraciones `web_search_*` y `web_fetch_*` escritas también se envían a Anthropic como se declara, sin el `cache_control` ni el `defer_loading` del cliente (OpenCodex puede añadir su propio punto de caché), y se ejecutan en el lado del servidor, a menos que el propio sidecar de búsqueda web suministre `web_search`. Una búsqueda o búsqueda con una llamada coincidente y entrada completa vuelve al cliente como su bloque `server_tool_use` y su bloque `web_search_tool_result` o `web_fetch_tool_result`, literalmente. Los resultados huérfanos se eliminan sin sintetizar una llamada, mientras que el texto circundante se conserva. Cuando el cliente envía un par completo en su historial, la siguiente solicitud `api.anthropic.com` lo lleva en su lugar solo si el siguiente bloque identifica de forma única su turno original. Anclajes repetidos, identificadores de llamada/resultado no coincidentes o duplicados, entrada de llamada malformada o un resultado que aparece antes de que su llamada caiga en el intercambio. La entrada de llamada debe ser un objeto con una consulta de búsqueda no vacía o una cadena de URL de búsqueda; otros destinos nunca ven el intercambio La búsqueda alojada con `allowed_domains`, `blocked_domains` o `user_location` se omite en rutas traducidas de Responses/Chat; forzarla devuelve 400. Las funciones válidas con `defer_loading` siguen siendo invocables como funciones ordinarias. Consulta las [limitaciones de traducción](#search-restrictions-and-deferred-tools-on-translated-routes). |
| `tool_choice` | `auto` → `auto`, `none` → `none`, `any` → `required`, llamada función → `{type:"function",name}`, alojada WebSearch/ web_search → `{type:"web_search"}` |
| `max_tokens` | `max_output_tokens` |
| `stop_sequences` | `stop` |

El modo automático Claude Code siempre envía `stop_sequences`. Para los modelos de la lista `noStopModels` del proveedor enrutado, OpenCodex omite `stop` en los cables Chat Completions y Responses, por lo que los modelos de razonamiento xAI como el grok-4.7 y el grok-4.6 no devuelven `400 invalid-argument` y se marcan temporalmente no disponibles. Véase [`noStopModels`](/es/reference/configuration/providers/).

Replay conserva los bloques firmados no ocultos (incluido el pensamiento vacío) y los bloques redactados opacos en el adaptador Anthropic previsto. `hideThinkingSummary` permanece sin cambios: el texto firmado localmente oculto no está expuesto a Claude clientes, y la reproducción sin pérdida a través de ese límite oculto Claude no se establece. Los sobres de razonamiento combinados más antiguos no pueden recuperar el orden de bloque original una vez que se ha emitido el texto de transmisión. `claudeCode.compatibility: "enforce"` todavía rechaza la repetición del pensamiento. Esto no establece la aceptación de Anthropic en vivo ni las mejoras de caché. [#3719](https://github.com/lidge-jun/opencodex/issues/3719) permanece abierto.

**Casos de error (400):** malformado JSON; faltante/vacío `model`; faltante/vacío `messages`; papel no soportado; `tool_result` sin `tool_use_id`; `tool_use` sin id/name; nombrado `tool_choice` sin nombre.

<a id="search-restrictions-and-deferred-tools-on-translated-routes"></a>

### Restricciones de búsqueda y herramientas diferidas en rutas traducidas

Cuando una herramienta `web_search*` incluye `allowed_domains`, `blocked_domains` o `user_location`, OpenCodex omite la búsqueda alojada del catálogo traducido de Responses/Chat, incluidos el fallback de combos y los sidecars de búsqueda. Esos destinos no pueden conservar las restricciones de manera uniforme, por lo que nunca se amplía la búsqueda silenciosamente. Las declaraciones de búsqueda duplicadas no evitan la regla. Forzar una búsqueda alojada sin ninguna declaración restante devuelve HTTP 400. Los destinos directos de Anthropic siguen recibiendo las declaraciones tipadas, sin el `cache_control` ni el `defer_loading` del cliente, por la ruta existente de herramientas del servidor cuando se traduce la solicitud; el paso directo nativo las reenvía directamente, salvo que con la retención predeterminada de 1 hora de Anthropic de primera parte un punto `cache_control` sin `ttl` recibe `ttl: "1h"`, a menos que el cliente haya fijado otro punto con un TTL distinto. La búsqueda traducida sin restricciones mantiene sus reglas actuales de sidecar y admisión.

Las definiciones de función válidas con `defer_loading: true` siguen siendo invocables como funciones ordinarias en rutas de combos traducidas. Cargarlas de forma anticipada no produce por sí mismo un rechazo de compatibilidad. El modo de aplicación estricta sigue rechazando la postergación de nivel superior no compatible, las herramientas diferidas sin esquema, el descubrimiento ejecutado en el servidor y el historial de descubrimiento no admitido. Las rutas directas de Responses que cumplan los requisitos pueden usar la [opción de solo adición](#preserve-cache-prefixes-when-client-tools-load).

<a id="unicode-property-patterns-in-tool-schemas"></a>

### Patrones de propiedad Unicode en esquemas de herramientas

Un esquema JSON `pattern` escrito para JavaScript puede usar escapes de propiedad Unicode como `\p{Cc}` o `\P{L}`. Los backends de la familia OpenAI validan `pattern` compilándolo con el módulo `re` de Python, que no admite esos escapes, y un esquema que no pueden compilar se rechaza entero, por lo que un solo patrón de este tipo en una herramienta incorporada falla cada solicitud en la sesión, no solo llamadas a esa herramienta.

Para mantener funcionando los parámetros ordinarios de Artifact, las rutas de adaptador `openai-chat` y `openai-responses` omiten las restricciones escalares `pattern` que contienen escapes de propiedad Unicode en posiciones de esquema positivas ordinarias. Restricciones de hermanos, `required`, datos literales y regexes soportados permanecen. Una implementación de herramienta debe validar sus propias entradas porque este proxy no aplica una restricción omitida.

`patternProperties` emparejadores y sus esquemas de valor permanecen sin cambios. La eliminación de un emparejador puede cambiar qué claves son evaluadas por el `unevaluatedProperties` de un antepasado, por lo que la apertura local no es suficiente para demostrar una transformación segura. Los patrones bajo `not`, `oneOf`, `if`, `contains`, `$defs` y `definitions` también permanecen sin cambios: relajar esos subárboles puede cambiar la negación, la selección de ramas, el recuento de coincidencias o el significado de una referencia.

El destino valida estos esquemas conservados. Un destino compatible con ECMA puede usar el regex original; un destino que no puede compilarlo puede rechazar el esquema. OpenCodex no reemplaza silenciosamente ese contrato con uno que prohíbe argumentos previamente válidos.

Esta es la normalización en la ruta del adaptador seleccionado, no una garantía para todo el proveedor. La configuración y autenticación del proveedor no se tocan, y un proveedor en un adaptador diferente no se ve afectado.

Es una medida de compatibilidad, no una afirmación de que cada backend personalizado compatible con OpenAI rechaza estos patrones. Vale la pena saber lo que cuesta: una regla omitida no se conserva en ninguna parte y no se aplica en sentido ascendente, por lo que una implementación de herramienta debe validar sus propias entradas en lugar de confiar en el esquema para rechazar un argumento mal formado.

<a id="outbound-translation-responses--messages-sse"></a>

## Traducción saliente (Responses → Messages SSE)

| Responses evento | Messages SSE |
| --- | --- |
| `response.created` | `message_start` + `ping` |
| Latido del corazón | `ping` |
| Texto deltas | `content_block_start` → `content_block_delta` (texto) → `content_block_stop` |
| Razonamiento resumen/texto | `thinking` bloque con la firma reproducida, o un sobre de reserva limitado `ocxr1` |
| Razonamiento redactado | `redacted_thinking` bloques reproducidos desde el sobre de razonamiento |
| Marcos de llamada de función | Bloque `tool_use` con `input_json_delta` |
| Evento terminal | `message_delta` → `message_stop` |
| EOF antes del terminal | 502-estilo `api_error` |

**Detener el mapeo de la razón:** `completed` → `tool_use` (si hay un bloque `tool_use` del cliente), `refusal` (si el proveedor envió un texto de rechazo, [detalles](/reference/proxy-formats/#post-v1messages-and-count_tokens)) o `end_turn`; `incomplete/max_output_tokens` → `max_tokens` `incomplete/content_filter` → `refusal`.

**Taxonomía de error:** 400 `invalid_request_error`, 401 `authentication_error`, 402 `billing_error`, 403 `permission_error`, 404 `not_found_error`, 409 `conflict_error`, 413 `request_too_large`, 429 `rate_limit_error`, 504 `timeout_error`, 529 `overloaded_error`, otros 5xx `api_error`. El encabezado `Retry-After` se envía como segundos enteros (una fecha HTTP se convierte en los segundos restantes, trasladando un segundo intercalar de fin de mes `23:59:60` al día UTC siguiente), con un máximo de ocho días.

### Turnos que solo producen razonamiento oculto

Algunos modelos de Responses devuelven el razonamiento oculto como un bloque `thinking` vacío y firmado. OpenCodex entrega
estos bloques y los reenvía en la siguiente solicitud para que el modelo conserve su razonamiento. Si un proveedor
transmite más de 256 seguidos, incluidos los bloques `redacted_thinking`, sin texto visible ni llamadas a herramientas, OpenCodex detiene el turno con el
código de error `empty_reasoning_loop_detected`. De lo contrario, Claude Code no mostraría ningún avance mientras su
historial seguiría creciendo. El error se marca como no reintentable. Envía un mensaje nuevo para continuar o elige
otro modelo con `/model` si vuelve a ocurrir.

<a id="prompt-caching-and-token-usage"></a>

## Uso rápido de caché y token

**Solicitudes enrutadas a Anthropic:** el adaptador administra puntos de interrupción de la caché para herramientas, contenido del sistema y el penúltimo mensaje de usuario, además de `cache_control` automático de nivel superior. Los giros estables normalmente producen una tasa de éxito de caché del 99.9%.

**Enrutamiento nativo OpenAI / ChatGPT:** deriva un encabezado `prompt_cache_key` de alcance de sesión (de `metadata.user_id` cuando está presente, volviendo a un hash de contenido de sistema) y `session_id` para afinidad de caché. La clave de caché incluye esquemas de modelo y herramientas completas.

La salida **Matemáticas de token:** Anthropic resta `cached_tokens` y `cache_write_tokens` de `input_tokens`, exponiéndolos como `cache_read_input_tokens` y `cache_creation_input_tokens`. Los registros de solicitud mapean esos de vuelta al `inputTokens` inclusivo, con lecturas tanto en `cachedInputTokens` como en `cacheReadInputTokens`, escribe en `cacheCreationInputTokens`. La página Uso informa de los hits de caché y la creación de caché por separado.

**count_tokens:** modelos enrutados utilizan una aproximación (sistema serializado + mensajes + herramientas). Los modelos nativos Anthropic con una credencial `sk-ant-` pasan la solicitud al punto final real Anthropic `/v1/messages/count_tokens`.

<a id="debug-capture"></a>

## Captura de depuración

`ocx debug claude on|off|status|reset`, `OCX_CLAUDE_DEBUG=1` o `PUT /api/debug {"claude": true}` controlan la captura entrante. `GET /api/claude/inbound-debug` devuelve `{enabled, entries}` (el más nuevo primero, anillo de 20).

Cada entrada registra: `at`, `endpoint`, `model`, `resolvedModel`, `stream`, `maxTokens`, `thinkingType`, `thinkingBudgetTokens`, `outputConfigEffort`, `metadataKeys`, `hasMetadataUserId`, `hasSystem`, `anthropicBeta` en bruto y etiquetas de igualdad HMAC de ocho caracteres para el identificador de usuario / sistema. **No se almacena ningún texto de solicitud, objeto sin procesar o hash de ejecución cruzada estable.** La desactivación de la depuración Claude limpia inmediatamente el anillo.

<a id="gui-claude-page"></a>

## GUI (página Claude)

Abra **Enrutamiento → Claude** para la configuración de una página Claude Code. La página muestra estos controles y secciones en orden:

1. Interruptor **Claude Code CLI primera parte**
2. **Empezar** con `ocx claude` y el bloque de entorno manual
3. **Generalidades** con compatibilidad, instrucciones del agente, modo rápido y controles de contexto
4. **Modelo de ayudante de fondo** selector
5. **Interceptación modelo** editor
6. **Modelos disponibles**, la vista previa en vivo de Claude Code `/model` alias de selector
7. Interruptor **Claude conexión**, también disponible en la tarjeta Claude en la vista general de Enrutamiento

La barra de guardado pegajosa muestra **Sin cambios** cuando la configuración guardada coincide con la página, o **Cambios no guardados** después de editarlos. **Revertir** descarta ediciones no guardadas; **Guardar** confirma la configuración editable. Los interruptores **Claude conexión** y **Claude Code CLI primera parte** se aplican inmediatamente. **Guardar** nunca cambia ninguno de los interruptores.

**Claude Desktop** es una pestaña separada bajo **Enrutamiento**. Su selector **Modo de conexión** ofrece gateway (predeterminado) o first-party, con el puerto proxy en ejecución en modo first-party. Solo **Guardar y aplicar** cambia los modos; **Guardar** solo almacena los carriles de perfil de pasarela para una pasarela posterior aplicada y deja el modo actual como está.

`GET /api/claude-code` devuelve los valores predeterminados efectivos, la configuración, el registro de ventanas de contexto, el env efectivo, los identificadores de ruta disponibles, los alias y el puerto. `PUT /api/claude-code` es parcial y conserva los campos omitidos; `null` restablece los valores de contexto/lista de bloques/ventana compacta.

<a id="troubleshooting"></a>

## Solución de problemas

**Claude Code indica que Anthropic exige verificar la cuenta** — Abra el
[Portal de verificación de Anthropic](https://portal.anthropic.com/verify) e inicie sesión con la cuenta afectada.
OpenCodex conserva el HTTP 403 y registra `account_verification_required` en sus registros de solicitudes para este aviso.

**Una respuesta de Claude Code parece detenida** — Abra la solicitud en Registros del panel y revise **Entrega al cliente** (#9692). Las solicitudes traducidas activas aparecen en **Solicitudes activas**; abra una para ver **Solicitud en vivo**, que consulta los registros autenticados hasta completarse. `stream` muestra lo que pidió Claude Code (`true`, `false`, `omitted` o `unknown`). **JSON recopilado** significa que OpenCodex devuelve la respuesta completa al final, así que no se espera progreso antes de terminar. Una respuesta recopilada que se envía de una vez a un cliente con streaming aparece como un único flujo SSE, donde el almacenamiento en búfer también es lo esperado. En un **flujo SSE**, el número de deltas de texto y los tiempos del primer y último texto (desde el inicio de la solicitud) muestran cuándo OpenCodex puso texto visible en cola para Claude Code; no se cuentan los latidos, el razonamiento ni la entrada de herramientas. Son solo contadores y tiempos. Describen lo que el proxy puso en cola, no lo que mostró Claude Code. **Generación aguas arriba** muestra por separado los bytes estimados generados y su ritmo, además de la antigüedad de la última salida; incluyen razonamiento y entrada de herramientas y no son recuentos de tokens. Las mediciones ausentes indican **No medido**, mientras que 0 es un cero observado. Las solicitudes registradas antes de este campo indican **No se registró para esta solicitud**. El passthrough nativo de Anthropic, las rutas Messages nativas administradas y el carril directo de Antigravity solo registran el valor de `stream`, así que su entrega aparece como no medida.

### Desktop en Windows informa de `client_lifecycle_lock_failed` al aplicar

Actualiza OpenCodex si aplicar la configuración de Desktop se bloquea cuando hay muchos archivos de
bloqueo antiguos. La adquisición del bloqueo de ciclo de vida ahora verifica si el directorio de
ejecución ya es privado antes de repetir los cambios de permisos. Sigue rechazando la aplicación
si falla el endurecimiento de permisos requerido. Conserva los archivos de bloqueo existentes;
eliminarlos mientras hay clientes en ejecución puede romper la coordinación entre procesos.

**Claude Code dice "Hizo 0 búsquedas"** - Las compilaciones actuales traducen los elementos completados Responses `web_search_call` en bloques emparejados Anthropic `server_tool_use` y `web_search_tool_result`, incluido `usage.server_tool_use.web_search_requests`. Actualización opencodex si una compilación anterior completó la búsqueda, pero Claude Code todavía contaba cero.

**Un sidecar no se activa** - Para `backend: "openai"`, confirme que ha iniciado sesión en ChatGPT y que tiene un proveedor `authMode: "forward"` habilitado. Para `backend: "anthropic"`, confirme que la cuenta Anthropic OAuth almacenada activa no está marcada como `needsReauth`. Una selección Anthropic explícita sin esa credencial falla intencionalmente.

**"Los conectores claude.ai están deshabilitados"** - Un `ANTHROPIC_API_KEY` o `ANTHROPIC_AUTH_TOKEN` se establece en su cáscara. `ocx claude` deliberadamente NO establece `ANTHROPIC_API_KEY`; si lo tiene exportado, elimina esa variable del entorno. `ocx claude` inyecta `ANTHROPIC_BASE_URL`, descubrimiento, auto-contexto y ranuras de modelo configuradas, pero nunca `ANTHROPIC_API_KEY`.

**Modelos que no aparecen en /modelo selector** - Verifique que `CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1` esté configurado (automático con `ocx claude`). Si desea usar la puerta de enlace, primero active Messages en la página API (`apiSurfaces.messages.enabled`) y compruebe que el enrutamiento de Claude esté activado (`claudeCode.enabled` no es `false`). Para la lista de modelos, la configuración explícita de Messages tiene prioridad. Si no está definida, se aplica el valor heredado: la lista está habilitada salvo que `claudeCode.enabled` sea `false`. `claudeCode.enabled` controla el enrutamiento de forma independiente. Después, ejecute `ocx claude` para actualizar la caché en `~/.claude/cache/gateway-models.json`.

**Entorno estanco después del cambio de puerto** - Si el puerto proxy ha cambiado, los shells antiguos pueden tener un `ANTHROPIC_BASE_URL` obsoleto. Abra una nueva terminal o vuelva a ejecutar `ocx claude`.

**techo de contexto 200k a pesar de gran modelo** - Seleccione la variante `[1m]` en el selector, o active el contexto automático (activado de forma predeterminada). Si el selector no muestra la fila `[1m]`, la ventana de contexto de catálogo efectiva del modelo puede estar por debajo del piso fijo de 829.800 tokens.

**Alto recuento de tokens de cargas de habilidad** - La habilidad `claude-api` incluida (tokens de -136k) se carga automáticamente en Claude menciones del modelo. Esto es normal para passthrough nativo; en los modelos enrutados, opencodex stubs por defecto (`blockedSkills: ["claude-api"]`).

**Los esquemas de herramientas MCP llenan el contexto en la primera curva** - Claude Code convierte MCP herramienta de aplazamiento cuando `ANTHROPIC_BASE_URL` no es un host Anthropic de primera parte. La comprobación está en el host, no en el modelo, por lo que se aplica a cada sesión `ocx claude`: con muchos conectores configurados, cada esquema de herramienta está alineado antes de escribir nada. Vuelva a habilitar el aplazamiento con:

```json
{ "claudeCode": { "toolSearch": true } }
```

`ocx claude` solo inyecta `ENABLE_TOOL_SEARCH` cuando `claudeCode.toolSearch` tiene un valor activador. Sin ajuste se aplica el predeterminado del cliente; `toolSearch: false` no inyecta nada ni lo desactiva. En Chat traducido, cada carga de ToolSearch cambia catálogo y mensaje de sistema y puede reducir el uso de caché. Consulta abajo la diferencia entre versiones y las opciones para un prefijo estable.

El **passthrough nativo de Anthropic** conserva la búsqueda de herramientas del servidor: el cliente envía las definiciones diferidas y Anthropic las mantiene fuera del contexto hasta descubrirlas. La ruta traducida predeterminada no implementa esa herramienta de servidor: elimina su declaración tipada y normalmente incluye todas las funciones desde el principio, por lo que el cliente puede subestimar la entrada real del proveedor.

Hay una excepción independiente y limitada para **`ToolSearch` ejecutado por el cliente**, en un destino Responses verificado seleccionado mediante [`claudeCode.appendOnlyToolLoadingModels`](#preserve-cache-prefixes-when-client-tools-load). En esa ruta física final, la opción excluye del catálogo inicial las definiciones diferidas aún sin usar y añade las actuales en los resultados estructurados de descubrimiento exitosos. La búsqueda del cliente debe funcionar ya y debe declararse una función `ToolSearch` sin carga diferida. El ajuste del lanzador `toolSearch` puede activar el descubrimiento donde el cliente lo admite, pero no activa por sí solo esa opción ni implementa búsqueda del servidor. Verifica la combinación de cliente y pasarela antes de activarla; mantenla desactivada en otras rutas de terceros. La admisión que exige compatibilidad no cambia y todavía puede rechazar solicitudes de carga diferida no admitidas. Ninguna de las dos opciones garantiza aciertos de caché ni paridad completa con la búsqueda nativa.

Los valores aceptados siguen el propio analizador de Claude Code: `true`, `"auto"`, `"auto:N"` (N al menos 100) y `"force"`. Un valor que usted mismo exporta siempre gana sobre el inyectado.

**Subagente envía al modelo equivocado** — Lista de agentes (`ocx-*`) uso `<!-- ocx-route: ... -->`
directivas, no la herramienta del agente `model` argumento. Asegúrese de que la directiva coincida con el ruta. Pase `"haiku"` como modelo de referencia.

Establecer `claudeCode.stabilizePromptCache` a `true` en `config.json` a Claude arnés de aviso de seguimiento de las instrucciones del sistema en las rutas traducidas. Se han retirado `<total_tokens>N tokens left</total_tokens>` pies reconocidos, incluidos los pies repetidos. Los recordatorios de TaskCreate aún se mueven a un mensaje de usuario final; si solo se pelaron los pies de token, no se agrega ningún mensaje de entrada. El valor predeterminado es `false`. Habilítelo solo cuando este cambio de rol sea apropiado para sus clientes. Conserva ejemplos cercados y texto sin igual; el passthrough nativo Anthropic no cambia. La clave prompt-cache sin metadatos sigue instrucciones estabilizadas. Esto no crea una identidad de conversación ni garantiza accesos de caché ascendentes.

Establezca `claudeCode.compactGuidance` en `true` en `config.json` para pedir un resumen conciso de `/compact` de Claude Code en las rutas traducidas, como los modelos GPT nativos (#9691). Cuando el último mensaje del usuario es el prompt de compactación completo de Claude Code, OpenCodex añade un párrafo que apunta a unos 3000 a 5000 tokens. El párrafo también pide conservar las tareas pendientes, el trabajo actual y el siguiente paso. Va antes de las instrucciones que escriba con `/compact <instructions>`, y sus instrucciones prevalecen si piden otra longitud o nivel de detalle. La salida nunca se corta, los mensajes normales no cambian y el passthrough nativo de Anthropic y las rutas Messages nativas nunca lo ven. El valor predeterminado es `false`. Un mensaje que copia literalmente el prompt de compactación completo se trata como una compactación.

En cada ruta de chat traducida, los recordatorios de línea de tiempo mantienen su posición en la conversación, después de cualquier resultado de herramienta pendiente. Esto evita que un recordatorio recién agregado reescriba el indicador principal del sistema, y evita que una instrucción de conversación intermedia llegue antes de los giros que se escribió a seguir. El papel que lleva la ranura se decide por separado: un recordatorio se envía como `system` a menos que el proveedor registre `foldDeveloperRoleToSystem: false`, que establece que el flujo ascendente acepta el papel `developer` y lo reenvía en la misma posición. Un flujo arriba que no lo acepta responde `400 role 'developer' is not allowed` y el giro nunca comienza, por lo que un destino no registrado se pliega. Esto se aplica con o sin `stabilizePromptCache`, y el paso a través de Anthropic nativo no cambia. La reutilización de caché todavía requiere una identidad de sesión estable y disponibilidad de caché ascendente. Los cambios en las instrucciones o herramientas anteriores, y la compactación de la conversación, aún pueden afectar los golpes de caché; preservar el orden del recordatorio por sí solo no garantiza la reutilización.

<a id="preserve-cache-prefixes-when-client-tools-load"></a>

### Conservar el prefijo de caché al cargar herramientas del cliente

En una **ruta directa de Responses cuyo destino se haya verificado que admite `additional_tools`**, una opción explícita puede conservar el historial de carga de ToolSearch del cliente, en lugar de añadir cada función descubierta al catálogo inicial:

```json
{
  "claudeCode": {
    "appendOnlyToolLoadingModels": ["my-gateway/gpt-example"]
  }
}
```

Los selectores coinciden con nombres `provider/model` resueltos, no con alias del selector. Un único comodín final, como `my-gateway/gpt-*`, selecciona una familia verificada; no se acepta el comodín global `*`. La lista está desactivada de forma predeterminada y admite hasta 128 entradas de 512 caracteres cada una. Solo se reescribe la solicitud saliente si su ruta física final es un proveedor Responses directo. El destino se comprueba de nuevo al vincular el adaptador después de un fallback o reemplazo tardío de subagentes: seleccionar la ruta original no autoriza otro destino. El catálogo original sigue disponible para los demás intentos. Las solicitudes de combo o política conservan ese catálogo incluso si están seleccionadas, porque sus destinos alternativos pueden no respetar la ubicación cronológica de las herramientas.

El endpoint Responses de OpenCode Go y los hosts oficiales de xAI Responses conservan el catálogo completo aunque estén seleccionados. Esos destinos aplanan o rechazan `additional_tools` y no pueden mantener el prefijo de carga cronológico. Mantén desactivada esta opción en cualquier otra pasarela que eleve los descubrimientos al arreglo `tools` inicial.

La optimización requiere un valor de texto en `metadata.user_id` y una función `ToolSearch` declarada sin carga diferida. Las definiciones diferidas que aún no se usan se excluyen del catálogo inicial tanto antes como después del descubrimiento. Un resultado estructurado y exitoso de ToolSearch incorpora en esa posición las definiciones que siguen declaradas. El texto de una referencia nunca concede herramientas ni restaura definiciones revocadas. Las herramientas usadas antes de descubrirse y las herramientas no descubiertas cuya selección se fuerza explícitamente permanecen en el catálogo inicial. Se conservan los esquemas, su carácter estricto y la asociación entre llamadas y resultados. Si faltan metadatos, la configuración está ausente o vacía, o se usa passthrough nativo de Anthropic, se mantiene el comportamiento existente. Una configuración mal formada se rechaza al guardarla; la recuperación durante la carga solo desactiva esta opción, sin descartar los proveedores.

Esto no implementa la búsqueda diferida del lado del servidor, no cambia la admisión que exige compatibilidad ni activa la búsqueda de herramientas del cliente. Se aplica cuando el cliente ya realiza el descubrimiento. Tampoco garantiza aciertos de caché: los cambios de esquema, revocaciones, cambios de modelo, compactaciones y disponibilidad de caché del proveedor todavía pueden exigir un prefijo nuevo.

<a id="chat-routes"></a>

#### Rutas Chat

Chat Completions carece de `additional_tools`. En rutas directas verificadas con los modelos usados, esta opción conserva el catálogo y sistema al cargar herramientas:

```json
{
  "claudeCode": {
    "chatToolDispatchModels": ["deepseek/deepseek-flash"]
  }
}
```

Se aplican los selectores, límites, metadatos y requisito de ToolSearch inmediato de `appendOnlyToolLoadingModels`, así como sus reglas para combos, políticas y alternativas tardías, sobre una ruta física `openai-chat` directa:

- El catálogo añade `use_loaded_tool` desde la primera solicitud y omite las herramientas diferidas aún no usadas; cargarlas no cambia catálogo ni sistema.
- Nombre, descripción y esquema descubierto se añaden como texto al resultado de ToolSearch. El modelo usa `use_loaded_tool` con `{"name": ..., "arguments": {...}}`; las llamadas previas se reproducen así.
- Cada llamada bien formada se convierte al nombre real antes de que llegue a Claude Code. Una herramienta declarada se ejecuta normalmente y una desconocida produce error bajo su nombre. Una envoltura inválida o con claves extra llega intacta y falla como herramienta desconocida.

Los esquemas como texto carecen de validación estricta del proveedor y un argumento inválido consume un turno. Algunos modelos no siguen instrucciones en resultados de herramientas: verifica cada uno. Forzar una herramienta oculta, restringir las permitidas o un historial ambiguo conserva la solicitud original. Llamar a una herramienta diferida sin cargarla la devuelve al catálogo y pierde el prefijo una vez. Ausente, vacía o sin coincidencia conserva los mismos bytes, sin garantizar aciertos de caché. Los argumentos llegan cuando se completa la llamada, como en cualquier herramienta Chat traducida.

Si alguna herramienta tiene una lista `allowed_callers` distinta de `["direct"]`, se conserva el
catálogo original y la ruta Chat rechaza la solicitud antes de enviarla al proveedor porque no
puede representar esa restricción. Sin esa lista, o con solo `["direct"]`, la opción sigue siendo aplicable.

<a id="claude-models-behind-a-gateway-that-also-serves-gpt"></a>

#### Modelos Claude detrás de una pasarela que también ofrece GPT

`appendOnlyToolLoadingModels` no resuelve este problema para modelos Claude enrutados mediante una pasarela Responses. La pasarela puede volver a colocar `additional_tools` en el arreglo inicial `tools` de Claude. Como Claude almacena las herramientas en caché antes del prompt de sistema, la solicitud que carga una herramienta sigue perdiendo la coincidencia. Si una pasarela con autenticación por clave también ofrece Anthropic Messages, envía Claude de forma nativa y conserva Responses para los demás modelos mediante `modelAdapters`:

```json
{
  "protocols": { "rollout": { "managedMessagesNative": true } },
  "providers": {
    "my-gateway": {
      "adapter": "anthropic",
      "modelAdapters": { "gpt-example": "openai-responses" }
    }
  }
}
```

Incluye en `modelAdapters` todos los modelos del proveedor que no sean Claude: los que no estén en la lista se enviarán como Messages. Messages nativo mantiene en su posición las definiciones diferidas de Claude Code y los resultados `tool_reference`; cargar una herramienta amplía el prefijo de caché en lugar de sustituirlo. `claudeCode.stabilizePromptCache` no se aplica ni hace falta en esa ruta; sigue ayudando a las solicitudes Claude que pasan por el puente. Los combos, las políticas, los esfuerzos fijados, las filas sintéticas, el sidecar de búsqueda web y el preprocesamiento de visión mantienen las solicitudes en el puente, como detalla [la configuración de despliegue](/es/guides/protocol-paths/#rollout-switches). Los proveedores compatibles de terceros no reciben los valores `anthropic-beta` del cliente, por lo que la pasarela debe aceptar estas solicitudes sin ellos.

<a id="intercept-token-recovery"></a>

### Interceptar la recuperación de token

El proxy autenticado en ejecución valida el token actual para cada nueva solicitud CONNECT. Una aplicación explícita de primera parte recrea un token faltante y actualiza la configuración de propiedad sin requerir un reinicio proxy; los túneles existentes no se revocan. Los archivos no válidos, vinculados, de gran tamaño o no token se rechazan en lugar de sobrescribirse. Inspeccione dicha entrada antes de eliminar solo el archivo de token obsoleto confirmado y vuelva a aplicar el modo de primera parte; nunca elimine su destino de enlace.

<a id="first-party-picker-context-markers"></a>

### Marcadores de contexto de selector de primera parte

El selector de pestañas de código de escritorio agrega `[1m]` a modelos enrutados cuya ventana de contexto de catálogo efectiva es de al menos un millón de tokens o al menos el umbral de compactación predeterminado de 829.800 tokens (por ejemplo, un modelo nativo GPT-6 elegido en su ventana 872k), por lo que Claude usa su contabilidad 1M en lugar del modelo personalizado más pequeño. Los modelos Claude en una ruta Anthropic todavía necesitan un genuino 1M. Las etiquetas, el orden del perfil y las rutas del proveedor se mantienen sin cambios. Las ventanas desconocidas y más cortas permanecen sin marcar. El selector no puede garantizar que un corredor de escritorio o remoto reciba el entorno de compactación correspondiente, por lo que un modelo de ventana larga que supere su ventana real obtiene un error `prompt is too long`, que Claude Code responde compactando. El escritorio 3P `supports1m` / `prefer1m` y los subagentes generados siguen la misma regla. La configuración de contexto automático emparejado para `ocx claude` no cambia. Una conversación existente mantiene su selector guardado hasta que vuelva a seleccionar el modelo en el selector actualizado.

<a id="forced-claude-code-subagent-model"></a>

### Modelo de subagente forzado Claude Code

La página Subagentes ofrece **Forzar un modelo para todos los subagentes**, una opción **desactivada de forma predeterminada**. Selecciona un identificador disponible en la lista, como `combo/tev-auto`, y después activa la opción. Primero se ofrece la lista de modelos; las entradas guardadas que ya no estén disponibles no se pueden usar como destino forzado.

`ocx agent subagents force combo/tev-auto` conjuntos `claudeCode.subagentModelForce`; `ocx agent subagents force -` lo aclara. `ocx agent status` informa de la configuración. `GET /api/subagent-models` devuelve `force`, `forceAvailable` y `forceStatus`; `PUT` acepta `{ "force": "combo/tev-auto" }` o `{ "force": null }` sin cambiar la lista. Omitir `force` lo deja sin cambios. Los objetivos inválidos o no expuestos son rechazados en la escritura; los objetivos obsoletos son reportados y omitidos en el lanzamiento.

Esto tiene efecto en el **siguiente inicio enrutado de `ocx claude`**, inyectando `CLAUDE_CODE_SUBAGENT_MODEL` como un alias proxy explícito (con `[1m]` cuando la ventana de catálogo efectiva alcanza el piso fijo de 829.800 tokens, y solo para una ventana genuina de 1 M en los modelos Anthropic Claude y selectores desnudos `claude-*`; los objetivos nativos Claude usan un alias nativo reversible) y `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1`. Cada variable no vacía exportada por el shell gana independientemente. Los lanzamientos nativos no inyectan ninguna variable; el `claude` simple no se ve afectado. No hay archivos de plugin o `settings.json` son modificados por esta configuración.

Claude Code **2.1.257 o más reciente** es necesario para la fuerza. Los argumentos de modelo de complemento y agentes incorporados (incluyendo Explorar/Planear) y por llamada se anulan. Las bifurcaciones y las habilidades de subagente con `model: inherit` mantienen el modelo de conversación principal. El bucle principal y los sidecars de pequeño-rápido no se ven afectados. Los archivos de la lista existentes permanecen disponibles.

El panel de control advierte sobre versiones antiguas o desconocidas de CLI, objetivos no disponibles y cualquiera de las variables ya presentes en `settings.json` → `env` (que anula env de lanzamiento). La detección es de solo lectura y local en el servidor: no puede inspeccionar otro shell de lanzamiento, otra máquina o la configuración local del proyecto. Un resultado desconocido no es prueba de apoyo a la fuerza.

Los selectores de puerta de enlace explícitos en una solicitud de agente generada tienen prioridad sobre su alternativa heredada `ocx-route`, incluso si la configuración de fuerza guardada cambia después del lanzamiento. Para las anulaciones de configuración o shell de los agentes de lista generados, use un alias de puerta de enlace explícito; los ids desnudos de Claude retienen el comportamiento de respaldo del cliente más antiguo. Los alias nativos restauran su modelo desnudo antes de las verificaciones de credenciales y mapas de modelo existentes. Los lanzamientos conectados validan los objetivos de fuerza contra un nuevo catálogo de puerta de enlace autenticado; el descubrimiento fallido omite la inyección automática de fuerza y las ventanas de contexto en caché por sí solas nunca demuestran disponibilidad.


<a id="claude-oauth-client-version-errors"></a>

## Errores de versión de Claude con OAuth

Ante `claude_code_version_too_old`, comprueba el proveedor. Codex mediante el adaptador `anthropic` usa el perfil de compatibilidad de OpenCodex: actualizar otro ejecutable `claude` no cambia ese perfil. Actualiza OpenCodex y reinicia su proxy. Con `claude-cli` o Claude Code directo, actualiza esa CLI. Messages nativo con identidad de cliente observada conserva su versión, y los encabezados del operador prevalecen. El error de `claude-fable-5-2` exigía Claude Code 2.1.290 o posterior; este perfil presenta 2.1.321. Un requisito futuro puede exigir actualizar el perfil. No concede acceso a modelos ni cambia cuotas.

Las ventanas semanales específicas de modelo inactivas, como Fable cuando limita la semana compartida, siguen visibles como **No está en vigor ahora**, con la proporción informada por Anthropic, por ejemplo hasta el 50% del límite semanal. Sin fila Fable no se inventa su barra. Las cuentas Claude priorizan el alias y después el correo enmascarado; sin identidad segura usan un ordinal. Overview muestra la misma cuenta si la lista está verificada. `privacy.maskEmails` en `false` muestra el correo completo.

**Límites del paso directo.** Se usa la credencial del cliente y sus límites. Un 429 se devuelve con sus encabezados y `Retry-After`, sin reenviarlo por otra cuenta o proveedor. Las peticiones auxiliares de Claude, como WebSearch con `claude-haiku-5-5`, pueden fallar aunque funcione el modelo principal enrutado. Para moverlas, configura `claudeCode.intercept.modelMap` u `ocx claude desktop bind` en tráfico oficial Desktop/CLI, o `claudeCode.modelMap` en todos los accesos. Al no resolver el ID a sí mismo se enruta normalmente. En sesiones `ocx claude`, `claudeCode.tierModels.haiku` puede pedir un ID enrutado; un `claude-*` sigue en paso directo y `ANTHROPIC_DEFAULT_HAIKU_MODEL` exportado prevalece ([#7912](https://github.com/lidge-jun/opencodex/issues/7912)).

<a id="anthropics-advisor-tool-on-translated-routes"></a>

### Herramienta Advisor de Anthropic en rutas traducidas

Claude Code declara la herramienta tipada `advisor_*`, como `advisor_20260301` con beta `advisor-tool-2026-03-01`. Anthropic consulta al asesor en el servidor de la misma solicitud y devuelve `server_tool_use` con nombre `advisor`, seguido de `advisor_tool_result`:

- Un destino cuyo adaptador seleccionado es `anthropic` con `https://api.anthropic.com` recibe la declaración y beta. Un gateway compatible solo las recibe si configura [`forwardAdvisorTool: true`](/es/reference/configuration/providers/); `forwardAdvisorTool: false` también las desactiva en el oficial. Se usa el protocolo seleccionado para el modelo, incluso después de cambiar de clave o cuenta.
- Cuando la herramienta es opcional, GPT, Gemini y los gateways sin esa opción omiten la declaración y ejecutan el turno sin asesor alojado. Una selección explícita requiere un destino compatible.
- Si el [Advisor de OpenCodex](/es/reference/configuration/advisor/) está activo, controla el nombre `advisor` y no se reenvía la herramienta declarada; el registro indica `advisor-tool-shadowed-by-proxy-advisor`.
- Si la clave del cliente no admite el `model` declarado, se omite con `advisor-tool-outside-model-scope`; el carril Messages nativo administrado rechaza la solicitud.
- Si la política capturada para la solicitud tiene un límite de gasto en tokens aplicable por raíz, identidad o grupo de proveedor al destino seleccionado para el envío actual, se omiten la declaración del Advisor alojado, su historial completado y la beta desde ese envío en adelante. El turno principal continúa cuando la herramienta es opcional. En solicitudes enrutadas directamente, el registro indica `advisor-tool-withheld-by-spend-policy`. Se usa la política capturada para esa solicitud, con la cuenta y el grupo seleccionados; los cambios posteriores de configuración no alteran esa política. Sin un límite aplicable se mantienen las reglas de reenvío anteriores.
  Un reintento con otra clave o cuenta vuelve a comprobar la misma política antes de construir la solicitud. Una vez omitido, el Advisor alojado sigue omitido durante el resto del turno. Los envíos anteriores con una cuenta sin límite no se ven afectados.
  Los intercambios completados de búsqueda o consulta web junto al historial del Advisor se conservan para los destinos que ya los permiten.
  Si `tool_choice` selecciona explícitamente la declaración alojada, OpenCodex rechaza el destino sujeto al límite antes de enviar la solicitud. Un combo o perfil de enrutamiento puede probar un candidato compatible. Si ninguno puede atender la selección, OpenCodex devuelve HTTP 400 antes de iniciar la transmisión o un error terminal si ya se inició.
- `server_tool_use` y `advisor_tool_result` llegan sin cambios, incluidos ID `srvtoolu_`, en streaming y sin él. Incluye `advisor_result`, `advisor_redacted_result` cifrado y `advisor_tool_result_error`. El contenido cifrado no se lee, reescribe ni registra.
- Al reenviar un intercambio completo en el historial, se conserva en su posición, con beta, solo hacia destinos que admiten la declaración. La entrada debe ser un objeto vacío y el resultado una de esas tres variantes; el resto se descarta.
- Una llamada pendiente al terminar con `pause_turn` o `tool_use` de cliente no se muestra ni reanuda. La siguiente solicitud conserva declaración y beta para consultar de nuevo.
- Si OpenCodex controla Advisor, también excluye los intercambios anteriores de Claude durante todo el turno para no cambiar el prompt a mitad.
- OpenCodex no contabiliza por separado los tokens del asesor alojado en los registros de uso, el gasto de clave ni el uso devuelto a Claude Code. Por eso los límites de tokens omiten esta herramienta opcional. Si se reenvía sin límite, consulta su coste en Anthropic.

**Afinidad OpenAI/ChatGPT nativa.** `prompt_cache_key` sirve a la afinidad de caché; `session_id` solo procede de identidad de sesión, nunca de la clave compartida. Si `metadata.user_id` es una cadena JSON con otras claves, se elimina el token por turno `tk` antes del hash, manteniendo identidad entre turnos remotos. Cadenas que no sean objetos JSON, arrays o un objeto con solo `tk` se hashean sin cambios; `user` sigue derivándose de la cadena original. Sin cadena y con sistema, se usa el hash de modelo resuelto, sistema y esquemas de herramientas: identifica un grupo de solicitudes, no una sesión.

**Modelos no disponibles en perfiles.** Una ruta ausente del catálogo se conserva como **No disponible** porque puede ser una caída temporal. **Eliminar no disponibles (N)** o **Eliminar** en una fila avanzada quita asignación y alias. Si se elimina el predeterminado de una familia, se elige el primer modelo disponible; sin ninguno, se quitan también sus otras filas no disponibles, indicándolo antes. No cambia nada hasta **Guardar** o **Guardar y aplicar**, y nunca se elimina automáticamente.

**Búsqueda de herramientas MCP.** Desde Claude Code 2.1.304, ToolSearch está activado por defecto tras un gateway `ANTHROPIC_BASE_URL`, incluido `ocx claude`. Versiones anteriores incluyen todos los esquemas inicialmente; se puede activar en ellas con la opción ya descrita. `ocx claude` solo inyecta `ENABLE_TOOL_SEARCH` cuando `claudeCode.toolSearch` tiene un valor activador. `toolSearch: false` no inyecta nada y no desactiva ToolSearch. En Chat traducido cada carga cambia catálogo y sistema y puede perder la caché del historial ([#7963](https://github.com/lidge-jun/opencodex/issues/7963)). Para priorizar un prefijo estable, exporta `ENABLE_TOOL_SEARCH=false`; un valor exportado siempre gana. Para conservar búsqueda y prefijo, verifica y activa `claudeCode.chatToolDispatchModels`.

Una ruta Responses que acepta `additional_tools` pero lo descarta silenciosamente no está verificada para `claudeCode.appendOnlyToolLoadingModels`. Así se comportó la API oficial Responses de DeepSeek en la medición del 31 de octubre de 2026; usa su ruta Chat.
