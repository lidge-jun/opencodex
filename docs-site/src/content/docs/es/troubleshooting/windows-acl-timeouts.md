---
title: Permisos de archivos en Windows
description: Cómo se recuperan las escrituras después de un bloqueo temporal de icacls y cómo reparar un archivo privado que no se puede abrir.
---

En Windows, opencodex usa `icacls` para proteger los archivos temporales antes de
escribir configuraciones, credenciales o datos de caché. Si no consigue aplicar
los permisos requeridos, la escritura falla y el destino anterior se conserva.

Un tiempo de espera temporal de `icacls` no exige reiniciar el proxy. Una escritura
atómica posterior al mismo destino puede realizar un intento de recuperación. Si
también agota el plazo, se rechazan las escrituras posteriores a ese destino hasta
que hayan pasado cinco minutos desde el inicio del intento de recuperación. La
siguiente escritura podrá volver a intentar aplicar los permisos. La recuperación
ocurre cuando se solicita una escritura; no hay un temporizador que la ejecute.

Si un proceso anterior de `icacls` sigue activo después de que venza el plazo de
quien lo inició y aún no se ha recogido su terminación, se rechazan las escrituras
al mismo destino, incluso después de los cinco minutos. Esos rechazos se devuelven
pronto y conservan el siguiente intento de recuperación. Las escrituras simultáneas
sin problemas pueden continuar, incluso mientras otra aplica permisos a su archivo
temporal o espera para renombrarlo.

Cada intento de recuperación debe completar la protección de permisos antes de
publicar el archivo. Los errores de permiso denegado siguen siendo fallos y no
activan un reintento automático. Limpiar una escritura fallida no consume el intento
de recuperación de la siguiente. Cada destino mantiene su propio seguimiento de
tiempos de espera.

Si `icacls` tarda en iniciarse, puedes establecer
`OPENCODEX_ACL_BATCH_RESTRICTIONS=1` en el entorno del proceso que ejecuta
opencodex. Esta opción experimental concede primero los permisos al propietario
y luego elimina con un solo comando la herencia y los permisos explícitos de
grupos amplios en archivos y directorios privados. Si el comando combinado
falla, el intento de proteger el archivo o directorio también falla, incluso
si no se puede identificar qué operación falló. Quita la variable para volver
a la secuencia habitual de tres comandos. Los archivos preparados para procesos
con privilegios elevados conservan su secuencia de permisos independiente.

## Un archivo privado no se puede abrir

OpenCodex mantiene sus archivos privados legibles solo para tu cuenta de Windows. Aplica los
permisos de una carpeta y los de sus archivos uno tras otro, comprueba el resultado y repite el paso
una vez. Si el resultado sigue siendo incorrecto, la escritura obligatoria falla e informa
`EACLVERIFY`.

Aun así, un archivo privado puede quedarse sin ningún permiso. En ese caso Windows no deja abrirlo ni
borrarlo, aunque te pertenezca. Las señales son:

- Una solicitud para la cuenta principal nativa responde con 503 y `NATIVE_MAIN_CLAIM_UNAVAILABLE`,
  y el mensaje indica que Windows deniega el acceso a un archivo de bloqueo del directorio de Codex.
- `service.log` contiene una línea con `native main claim unavailable` y `repair=`.

OpenCodex repara ese archivo cuando lo necesita. No hace falta reiniciar el proxy, el contenido no
cambia y no se requieren permisos de administrador. Si el acceso sigue denegado, ejecuta:

```powershell
ocx doctor
```

La sección **Private files** repara lo que puede. Para cada archivo restante muestra el motivo y el
comando que lo resuelve:

| Motivo | Qué hacer |
| --- | --- |
| El archivo pertenece al grupo Administradores | Abre una terminal con **Ejecutar como administrador** y ejecuta allí `ocx doctor` una vez |
| El archivo pertenece a otra cuenta de Windows | Ejecuta `takeown /F "<file>"` en una terminal abierta con **Ejecutar como administrador** y después `ocx doctor` de nuevo |
| El archivo es un enlace o tiene un segundo nombre | Elimina el enlace y ejecuta `ocx doctor` de nuevo |
| La lista de permisos tiene entradas, pero ninguna permite que tu cuenta lea el archivo | Ejecuta `icacls "<file>" /reset` para darle los permisos de su carpeta |

OpenCodex nunca solicita permisos de administrador para esta reparación. En el directorio de Codex solo
modifica los dos archivos de bloqueo que crea allí, nunca el `auth.json` de Codex.
