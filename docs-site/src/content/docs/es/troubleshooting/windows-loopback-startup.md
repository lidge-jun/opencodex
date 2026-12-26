---
title: Inicio y tiempos de espera en bucle local en Windows
description: Cómo comprueba OpenCodex quién controla el puerto cuando se agota el tiempo de conexión a un puerto de bucle local libre en Windows.
---

En algunos equipos con Windows, una conexión a un puerto local libre, como
`127.0.0.1:10100`, puede agotar el tiempo de espera. Las versiones anteriores
de OpenCodex pueden rechazar el inicio con «Proxy ownership is unverified» o
«Shared-client owner could not be verified». El servicio del Programador de
tareas puede entonces volver a iniciarse y cerrarse repetidamente.

Algunos equipos rechazan la conexión de inmediato, por ejemplo con
`connect EACCES ::1:10100` cuando se filtra el tráfico IPv6 de bucle local.
OpenCodex lo trata igual que un tiempo de espera agotado.

Si se agota el plazo o se deniega la conexión durante el inicio, OpenCodex
puede abrir brevemente un socket exclusivo en la misma dirección y puerto.
También comprueba si hay sockets a la escucha en todas las direcciones de esa
familia, pues pueden coincidir con un socket de bucle local en Windows. El inicio
solo continúa si las comprobaciones de titularidad lo permiten. Un puerto
ocupado, una comprobación inconclusa o indicios de que otro proceso controla el
puerto aún pueden impedir el inicio.
`ocx resolve` usa esta misma prueba de socket de bucle local en Windows cuando
la aplicación de escritorio comprueba si ya hay un proxy en ejecución; si aun así
no se puede demostrar que no hay ninguno, el rechazo `liveness_unknown` indica
los puntos de conexión que no se pudieron verificar y sugiere iniciar el proxy
manualmente con `ocx start`.
Si la CLI incluida no responde antes del plazo de inicio de la aplicación de
escritorio, la página de error lo indica y sugiere elegir Retry o iniciar el proxy
manualmente de la misma forma.

WSL 2 con red en modo reflejado (`networkingMode=mirrored`) puede agotar el
tiempo de espera del mismo modo en un puerto `127.0.0.1` libre. En ese modo
Linux y Windows comparten los mismos puertos, así que OpenCodex hace la misma
comprobación de socket dentro de WSL. Lee el modo con
`wslinfo --networking-mode`. En el modo NAT predeterminado, Linux y Windows
tienen puertos separados y desde WSL no se puede descartar un proxy de Windows,
así que un tiempo de espera agotado sigue impidiendo el inicio. Un puerto
incluido en `[experimental] ignoredPorts` de `.wslconfig` se puede abrir en WSL
aunque Windows lo use, así que la comprobación se omite y el inicio se sigue
rechazando si el puerto de OpenCodex aparece ahí, si su propio `.wslconfig` no
se puede leer o decodificar desde WSL, o si la comprobación no termina a tiempo.
WSL en modo reflejado también excluye por defecto el puerto TCP 53 (DNS).
Si se agota el tiempo en ese puerto, la titularidad queda sin determinar incluso con una configuración vacía.

Un cliente conectado puede iniciarse con otro `--port` explícito si su propio
`OPENCODEX_HOME` no tiene registros de PID ni de ejecución y OpenCodex verifica
que el proceso que escucha en el puerto configurado pertenece a otro directorio.

Usa `ocx service status` y `ocx status` para comprobar el servicio registrado y
el proxy. Si persiste el conflicto, comprueba qué proceso controla el puerto
indicado y vuelve a intentarlo cuando se haya detenido o recuperado. Conserva
el registro del PID y el diario de recuperación para la próxima comprobación.

Si al ejecutar `ocx service install --scheduler` se agota el plazo para
consultar la lista de procesos o finalizar la tarea, el mensaje indica cuánto
tiempo se concedió a la operación. Esto puede ocurrir mientras se inicia
Windows PowerShell o mientras Windows comprueba a quién pertenecen los procesos.
Si Windows deniega el acceso, OpenCodex muestra un mensaje distinto. Antes de
cambiar los permisos, comprueba qué operación falló y qué cuenta de Windows
ejecutó el instalador.

Algunas imágenes de Windows omiten el componente opcional VBScript. En esas
imágenes, una instalación nueva del servicio con el Programador de tareas usa
un lanzador JScript para ejecutar el mismo script del servicio con la ventana
oculta. El servicio se ejecuta con los permisos del usuario que ha iniciado
sesión. Se necesitan Windows Script Host y el motor JScript.

Si el error incluye `pid-probe-failed`, Windows puede haber reutilizado el
PID registrado para un proceso que OpenCodex no puede consultar. Un puerto
cerrado no demuestra la identidad del proceso. No termines un proceso solo
por el PID registrado, especialmente si Windows lo identifica como un
proceso del sistema.
