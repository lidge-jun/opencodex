---
title: Open Design
description: "El proveedor integrado opendesign: clave de control por autorización de dispositivo, llamadas de modelos con clave de inferencia y ventanas de cuota por espacio de trabajo."
---

`opendesign` es el proveedor integrado de Open Design Cloud. Utiliza chat compatible con OpenAI en
`https://amr-link.open-design.ai/v1` con una clave de inferencia (`sk-amr_…`) pegada en la
configuración del proveedor, mientras que `ocx login opendesign` ejecuta la autorización por
dispositivo de Open Design y guarda la clave separada del plano de control usada para consultar
cuotas. Las dos credenciales nunca cruzan de plano: la clave de control nunca firma llamadas de
modelos y la clave de inferencia no puede leer la cuota.

La cuota de cuenta consulta el plano de control (`https://amr-api.open-design.ai`): un único
informe de cuota de cuenta con ventanas etiquetadas por espacio de trabajo, desde
`GET /api/v1/workspaces` y después `GET /api/v1/workspaces/{id}/billing/preflight` para cada uno —
como máximo 25 espacios de trabajo; si la comprobación previa de un espacio de trabajo falla o no es
válida, ese espacio de trabajo se omite de las ventanas devueltas mientras los demás siguen
informando. Cada ventana del plan de programación (5 horas y 7 días) pasa a ser una ventana de cuota
en ese informe. El contrato es código público: el propio demonio de Open Design
([`nexu-io/open-design`](https://github.com/nexu-io/open-design), Apache-2.0) implementa estas rutas
en [`apps/daemon/src/integrations/vela.ts`](https://github.com/nexu-io/open-design/blob/84b2d940fc30b01360c2adf65c799c6c674f4d32/apps/daemon/src/integrations/vela.ts),
[`vela-console-origin.ts`](https://github.com/nexu-io/open-design/blob/84b2d940fc30b01360c2adf65c799c6c674f4d32/apps/daemon/src/integrations/vela-console-origin.ts)
(URL `amr-link` del plano de modelos), [`vela-billing.ts`](https://github.com/nexu-io/open-design/blob/84b2d940fc30b01360c2adf65c799c6c674f4d32/apps/daemon/src/integrations/vela-billing.ts)
(comprobación previa de facturación, mediante la ruta `funding-check`) y [`vela-wallet.ts`](https://github.com/nexu-io/open-design/blob/84b2d940fc30b01360c2adf65c799c6c674f4d32/apps/daemon/src/integrations/vela-wallet.ts),
y el contrato de ejecución está descrito en
[`docs/testing/amr-runtime-contract.md`](https://github.com/nexu-io/open-design/blob/84b2d940fc30b01360c2adf65c799c6c674f4d32/docs/testing/amr-runtime-contract.md).
La CLI de Vela que ejecuta el flujo de dispositivo se publica en npm como
[`@powerformer/vela-cli`](https://www.npmjs.com/package/@powerformer/vela-cli). Como estas rutas
carecen de una referencia de API publicada aparte, los informes conservan la marca `reverseEngineered`. Los reinicios de ventana siguen calendarios recurrentes fijos
(`resetMode: "anchored_recurring"`): el próximo reinicio es una hora fija del reloj, no un
desplazamiento desde la última observación.
