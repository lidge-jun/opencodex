---
title: GitHub Copilot Desktop App
description: Enruta el proveedor personalizado de la aplicación de escritorio a través de tu proxy local de OpenCodex.
---

Esta integración configura **GitHub Copilot Desktop App**, no la CLI de GitHub Copilot. Requiere una base de datos de la aplicación de escritorio en `~/.copilot/data.db` y un servidor OpenCodex en loopback sin autenticación. Abre la aplicación una vez para que inicialice la base de datos.

Abre **Integraciones → Aplicación de escritorio de GitHub Copilot** en el panel de OpenCodex para previsualizar y activar el proveedor. También puedes ejecutar:

```sh
ocx integration client preview --client github-copilot-app
ocx integration client enable --client github-copilot-app
```

En la aplicación de escritorio, selecciona un modelo de `opencodex`. Si el selector aún muestra la lista anterior, vuelve a abrir la aplicación. La integración usa la API Responses y sincroniza los modelos compatibles cuando cambia el catálogo de OpenCodex o cuando ejecutas `ocx sync`. Incluye los modelos combo y excluye las rutas directas `github-copilot/*` para evitar volver a enrutar las solicitudes por Copilot.

La configuración y la actualización del catálogo se realizan en el equipo donde se ejecuta el proxy de OpenCodex. Si usas Remote Link, el equipo Home no aplica esta integración ni sincroniza su configuración con los equipos Child vinculados.

Para desconectar el proveedor, ejecuta `ocx integration client disable --client github-copilot-app` o usa el interruptor del panel. Si un cambio eliminaría modelos mientras hay una sesión activa de OpenCodex, archiva esas sesiones en la aplicación de escritorio y vuelve a intentarlo. El historial de operaciones del panel permite deshacer cambios en el proveedor y el catálogo gestionados. Deshacer no reemplaza la base de datos ni revierte otros proveedores, ajustes o sesiones.

`ocx export --client github-copilot-app` genera JSON de referencia. No lo copies sobre `data.db`; usa la integración gestionada para escribir en la base de datos.
