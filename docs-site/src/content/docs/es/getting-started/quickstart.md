---
title: "Inicio rápido"
description: "Instala opencodex, añade tu primer proveedor y conecta la herramienta de programación que ya utilizas: Codex, Claude Code, Claude Desktop, Grok Build u otra compatible."
---

Esta guía te lleva desde una instalación nueva hasta la primera solicitud de la herramienta de programación que ya utilizas. Los pasos 1 y 2 son iguales para todas; el paso 3 tiene una sección breve para cada herramienta. La [página de compatibilidad con clientes](/es/reference/client-support/) enumera todas las herramientas y su forma de conexión.

<a id="standalone-binary-no-npm"></a>

## Binario independiente, sin npm

También puedes usar un archivo de versión con el binario `ocx` y Bun, sin npm. Extráelo con `gui/dist` junto al binario. Sigue los pasos de configuración siguientes con ese ejecutable.

Para los comandos siguientes, añade a PATH el directorio del binario extraído, o sustituye `ocx` por la ruta completa del ejecutable. Conserva `gui/dist` a su lado.

<a id="1-run-the-setup-wizard"></a>

## 1. Ejecuta el asistente de configuración

```bash
ocx init
```

`ocx init` te guía por estos pasos:

1. **Elegir un proveedor**: selecciona uno de los 114 preajustes integrados disponibles o `custom` para introducir una URL base y un adaptador.
2. **Clave API**: pega una clave o indica una variable de entorno como `${ANTHROPIC_API_KEY}`.
   **TRAE CN** se configura manualmente seleccionando `custom` y el adaptador experimental `trae-cn`. Instala el CLI oficial, inicia sesión y deja vacía la clave de API del proveedor personalizado. Consulta la [configuración de TRAE CN (en inglés)](/guides/trae-cn/).
3. **Modelo predeterminado**: para proveedores con clave, locales o personalizados, acepta el preajuste o introduce un identificador de modelo.
4. **Puerto del proxy**: `10100` de forma predeterminada.
5. **¿Integrar con Codex?** En una configuración habitual de bucle local, opencodex añade `openai_base_url` en la raíz de `$CODEX_HOME/config.toml` (de forma predeterminada, `~/.codex/config.toml`) para que el proveedor integrado `openai` de Codex apunte al proxy. Las conexiones remotas o LAN usan una entrada de proveedor dedicada con un encabezado de autenticación de API.
6. **¿Instalar el shim de inicio automático?** Si lo habilitas, al iniciar `codex` se ejecuta primero `ocx ensure`.

El resultado se guarda en `$OPENCODEX_HOME/config.json` (de forma predeterminada, `~/.opencodex/config.json`).

`ocx init` solo crea una configuración si no existe ninguna. Si ya hay una válida, la conserva y termina; usa `ocx config` o el dashboard para actualizarla. Las entradas no válidas, ilegibles o que sean enlaces simbólicos se conservan y se notifican como errores. Si otro proceso crea la configuración durante el asistente, se conserva su archivo y el asistente se detiene antes de administrar copias de seguridad o proponer la integración.

EOF o Ctrl+C antes de crear el archivo cancela la configuración. Cancelar después conserva el archivo guardado. Su creación inicial requiere soporte y permisos para enlaces duros en ese sistema de archivos; si falla, el asistente se detiene sin intentar sobrescribirlo. Si no termina de crear el archivo o limpiar los temporales, inspecciona el directorio antes de reintentar: puede quedar una configuración completa o un archivo temporal privado.

Si el asistente informa de que no pudo asegurar los permisos iniciales, el sistema de archivos o la cuenta no pudieron aplicar los permisos privados requeridos (ACL de NTFS en Windows). Esto ocurre antes de escribir el contenido. Un fallo al publicar mediante enlace duro es distinto: los permisos privados se aplicaron, pero no se pudo publicar el archivo completo o no se puede confirmar el resultado.

Inspecciona el directorio elegido antes de reintentar. Conserva cualquier `config.json` existente; no lo borres para forzar al asistente a continuar. Para una instalación nueva, elige una ubicación con permiso de escritura que admita enlaces duros y permisos privados. Un directorio local NTFS es adecuado en Windows si tu cuenta puede aplicar sus ACL. Por ejemplo, elige una ubicación nueva en la misma terminal antes de ejecutar el asistente:

```powershell
# Windows PowerShell: choose a fresh directory on a local NTFS volume.
$env:OPENCODEX_HOME = Join-Path $env:LOCALAPPDATA "opencodex-local"
ocx init
```

```sh
# macOS/Linux: choose a fresh directory on a filesystem with hard links and Unix permissions.
export OPENCODEX_HOME="$HOME/.opencodex-local"
ocx init
```

Usa el mismo `OPENCODEX_HOME` en los comandos posteriores y en el servicio que ejecute el proxy. Cambiar esta variable selecciona otra ubicación de configuración; no migra una instalación existente. El asistente no usa como alternativa la escritura directa ni un cambio de nombre que reemplace archivos: crear un archivo exclusivo y escribir después en él podría exponer contenido parcial.

:::note[Entradas del despliegue de GPT-5.6]
La versión estable actual incluye GPT-5.6 Sol/Terra/Luna para el paso directo de ChatGPT, OpenAI con clave API, OpenRouter y el adaptador experimental de Cursor. Solo funcionan si la cuenta del proveedor tiene acceso. Los preajustes de OpenAI con clave API y OpenRouter anuncian una ventana de contexto utilizable de 922.000 tokens; Cursor conserva los metadatos de su propio adaptador.
:::

<a id="2-start-the-proxy"></a>

## 2. Inicia el proxy

Ejecuta una de estas alternativas; ambas mantienen el proxy en primer plano:

```bash
ocx start            # defaults to port 10100
```

Como alternativa, elige otro puerto:

```bash
ocx start --port 8080
```

Deja abierta esa terminal del proxy. Ejecuta los comandos de estado y del dashboard que siguen en una segunda terminal con el mismo `OPENCODEX_HOME`.

Al iniciar, opencodex:

- Escribe su PID en `~/.opencodex/ocx.pid` y rechaza un segundo inicio.
- Descubre los modelos disponibles cuando el proveedor lo permite y **sincroniza las entradas nativas y enrutadas en el catálogo de modelos de Codex**.
- Escucha en `http://localhost:<port>/v1`.

Una instancia activa de opencodex con el mismo `OPENCODEX_HOME` impide iniciar otra, aunque el nuevo puerto esté libre. Detén primero esa instancia con `ocx stop`, o usa otro `OPENCODEX_HOME` para una instancia independiente. Si un proceso ajeno ocupa el puerto solicitado, `ocx start` lo identifica; elige un puerto libre con `ocx start --port <port>`. Nunca cambia de puerto automáticamente, para evitar que queden dos proxies activos y Codex apunte al más reciente.


Una ubicación `OPENCODEX_HOME` distinta permite otra instancia, pero no enruta por separado la configuración compartida de Codex, Grok o Claude. Esa instancia atiende solicitudes directas en su puerto; los clientes compartidos siguen apuntando a la instancia existente. Un cliente Hub conserva su ruta al detenerlo; detener una instancia hermana no restaura la configuración compartida. Consulta [la propiedad del entorno](/es/reference/cli/lifecycle/#runtime-ownership).


Compruébalo:

```bash
ocx status
ocx gui       # open the dashboard on the live port
```

<a id="3-use-codex"></a>
<a id="3-connect-your-tool"></a>

## 3. Conecta tu herramienta

Elige la sección de la herramienta que utilizas. Puedes conectar varias: comparten los mismos proveedores y modelos.

### Codex

Si aceptaste la propuesta de integración con Codex del paso 1, Codex ya se comunica con opencodex de forma transparente. Si la rechazaste, o el asistente terminó porque ya había una configuración, activa el interruptor de Codex en **Conectar** del dashboard antes de ejecutar Codex. [Integración con Codex](/es/guides/codex-integration/) explica qué cambia y cómo restaurarlo.

```bash
codex "Refactor this function for readability"
```

Para elegir un modelo enrutado concreto, usa el formato `provider/model` que muestra el selector de Codex:

```bash
codex -m "anthropic/claude-opus-5" "Explain this stack trace"
codex -m "ollama-cloud/glm-5.2"      "Write a SQL migration"
```

### Claude Code

Con la CLI `claude` instalada:

```bash
ocx claude
```

`ocx claude` inicia el proxy si no está en ejecución y abre Claude Code con su entorno dirigido a opencodex. Los argumentos adicionales se reenvían. Consulta [Claude Code](/es/guides/claude-code/) para los modelos predeterminados por nivel, otros lanzadores y cómo desactivar la integración.

### Claude Desktop

```bash
ocx claude desktop
```

En una instalación nueva, configura el perfil de pasarela para toda la aplicación. Si ya utilizas el modo de conexión directa con Anthropic, lo conserva; ejecuta `ocx claude desktop apply --gateway` para cambiarlo explícitamente. Ese otro modo mantiene Desktop en claude.ai y solo enruta la pestaña Code; se describe en [Modos de Claude Desktop](/es/guides/claude-code/#claude-desktop-modes-gateway-default-and-first-party).

Cierra Claude Desktop por completo y vuelve a abrirlo después de cambiar de modo.

### Grok Build

Con un listener local, `ocx start` registra los modelos visibles en `~/.grok/config.toml` si existe `~/.grok`. Elige un modelo `ocx-*` en Grok Build. [Grok Build](/es/guides/grok-build/) explica las conexiones remotas y el bloque administrado.

Después de añadir proveedores o modelos, ejecuta `ocx ensure` o reinicia el proxy para que Grok Build los vea.

### Otras herramientas

Las herramientas con integración administrada, como OpenCode, Pi, Qoder, WorkBuddy, Kilo, Cline y T3 Code, se conectan desde **Conectar** del dashboard o mediante:

```bash
ocx integration client enable --client <id>
```

[Integraciones](/es/guides/integrations/) enumera el archivo de configuración de cada herramienta y cuándo entra en vigor el cambio. Cualquier otra herramienta que admita un endpoint personalizado puede usar la URL base compatible con OpenAI `http://localhost:<port>/v1` o la URL base de Anthropic `http://localhost:<port>`.

<a id="choose-sub-agent-models-optional"></a>

## Elegir modelos de subagentes, opcional

Una configuración nueva incluye `gpt-6.2-astra`, `gpt-6.2-sol` y `gpt-6-luna` en el selector de subagentes de Codex. Abra `ocx gui` para sustituirlos o reordenar hasta cinco modelos nativos o enrutados. El panel también permite elegir un modelo preferido de subagentes y su esfuerzo de razonamiento. Consulte [Interfaz de subagentes](/es/guides/sub-agent-surface/) para elegir v1/base/v2 y conocer cuándo se aplican las instrucciones, los valores nativos predeterminados y las alternativas.

<a id="logging-in-instead-of-pasting-a-key"></a>

## Iniciar sesión en lugar de pegar una clave

Algunos proveedores permiten iniciar sesión con una cuenta mediante OAuth y renovar las credenciales automáticamente:

```bash
ocx login xai          # or: anthropic, kimi, kiro, google-antigravity, cursor
ocx logout xai
```

El proveedor predeterminado de OpenAI **no necesita una clave**: reenvía directamente las credenciales existentes de `codex login`. Consulta [Proveedores](/es/guides/providers/).

<a id="stopping--restoring"></a>

## Detener y restaurar

```bash
ocx stop      # stop this instance; restoration depends on ownership (see below)
ocx restore       # restore native Codex without stopping (alias: ocx eject)
ocx restore back  # route Codex through the still-running proxy again
```

<a id="startup-ownership-could-not-be-verified"></a>

## No se pudo verificar la propiedad al iniciar

Si al iniciar aparecen `Shared-client owner could not be verified` y `refusing startup`, OpenCodex no pudo determinar de forma segura si otro proxy controla las opciones compartidas de los clientes. Se detiene antes de publicar otro entorno de ejecución o modificar esas opciones. Reintenta cuando se recupere la conectividad local; un servicio en segundo plano ya instalado reintenta mediante su gestor de servicios. Un tiempo de espera agotado no convierte permanentemente el proceso nuevo en una instancia secundaria.

`Proxy ownership is unverified; startup refused` significa que la comprobación del propietario local no fue concluyente. OpenCodex conserva el registro del PID, el diario de recuperación y los ajustes compartidos de los clientes. Reintenta cuando el propietario responda o termine; una comprobación de salud fallida por sí sola no autoriza la recuperación tras un cierre inesperado. Si el proceso registrado ya no existe y nadie escucha en el puerto, la recuperación sigue siendo automática.

No es necesario habilitar IPv6 en el bucle local. El inicio comprueba si puede vincular cada dirección de bucle local y omite las familias no disponibles. Si se agota el tiempo de espera de una familia disponible, se detiene hasta que pueda verificar la propiedad.

<a id="next"></a>

## Siguientes pasos

- [Cómo funciona](/es/getting-started/how-it-works/): qué sucede con cada solicitud.
- [Proveedores](/es/guides/providers/): todas las formas de autenticación.
- [Configuración](/es/reference/configuration/): referencia completa de `config.json`.
