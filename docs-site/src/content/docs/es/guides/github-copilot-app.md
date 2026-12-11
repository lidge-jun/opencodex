---
title: GitHub Copilot Desktop App
description: Enruta el proveedor personalizado de la aplicación de escritorio a través de tu proxy local de OpenCodex.
---

Esta integración configura **GitHub Copilot Desktop App**, no la CLI de GitHub Copilot. Requiere una base de datos de la aplicación de escritorio en `~/.copilot/data.db` y un servidor OpenCodex en loopback sin autenticación. Abre la aplicación una vez para que inicialice la base de datos.

Abre **Integraciones → Aplicación de escritorio de GitHub Copilot** en el panel de OpenCodex para previsualizar y activar el proveedor. También puedes ejecutar:

```sh
ocx integration client preview --client github-copilot-app --operation apply
ocx integration client enable --client github-copilot-app
```

En la aplicación de escritorio, selecciona un modelo de `opencodex`. Si el selector aún muestra la lista anterior, vuelve a abrir la aplicación. La integración usa la API Responses y sincroniza los modelos compatibles cuando cambia el catálogo de OpenCodex o cuando ejecutas `ocx sync`. Incluye los modelos combo y excluye las rutas directas `github-copilot/*` para evitar volver a enrutar las solicitudes por Copilot.

La configuración y la actualización del catálogo se realizan en el equipo donde se ejecuta el proxy de OpenCodex. Si usas Remote Link, el equipo Home no aplica esta integración ni sincroniza su configuración con los equipos Child vinculados.

Para desconectar el proveedor, ejecuta `ocx integration client disable --client github-copilot-app` o usa el interruptor del panel. OpenCodex no elimina el proveedor si está vinculado a alguna sesión, aunque esté archivada. Deja la integración activada si necesitas conservar esos vínculos. Archivar sesiones solo permite que, al actualizar el catálogo, se retiren los modelos obsoletos que ya no usa ninguna sesión activa.

Si ya existe un proveedor `opencodex`, revisa la vista previa de la sobrescritura antes de adoptarlo. OpenCodex no sobrescribe ajustes que no puede respaldar y restaurar de forma segura. El historial de operaciones del panel solo permite deshacer cambios en las filas del proveedor y los modelos gestionados. No es una copia de seguridad de `data.db` y no restaura otros proveedores ni sesiones.

`ocx export --client github-copilot-app` genera JSON de referencia. No lo importes ni lo combines con SQLite, ni lo uses para sustituir `data.db`; utiliza la integración gestionada.
