# Extractor de Meta → BigQuery (pedido 160)

Lee Meta **solo para leer** y deja tres cosas al lado de DataJunta, en el dataset `automatizado` de cada canal:

| Tabla | Qué tiene | Cuándo |
|---|---|---|
| `meta_api_metricas_dia` | Métricas que DataJunta no trae, por día, anuncio, red y posición | Desde las 5:30; reescribe los últimos 10 días de cada cuenta |
| `meta_alcance_diario` | Alcance y frecuencia **de Meta** por nivel, período y red. **Nunca se suma** | Desde las 5:30, cuenta por cuenta |
| `meta_estado_anuncio` | Estado real de cada anuncio, conjunto, campaña y cuenta | Turnos de 6:00, 9:00, 11:45 y 14:45 |
| `meta_alcance_corridas` | Cómo terminó cada cuenta en cada proceso, pausas, vencimiento del token y control contra DataJunta | En cada tarea; el control, a las 11:45 |

- Propuesta aprobada: `datajunta/documentos/propuesta-160-extraccion-meta.md`.
- Pruebas de alcance contra Meta: `pruebas/`.
- Tablas: `sql/crear-tablas.sql`. **No se crean sin el OK de JP.**

## Cómo reparte la lectura (desde el 30/11)
La app está en nivel **development_access** de Meta, con **cupo chico por cuenta publicitaria**. Una cuenta grande no entra entera en una hora. Por eso la lectura se reparte:
- Cada cuenta tiene sus tareas del día: métricas y alcance (desde las 5:30) y estado (4 turnos).
- Cuando **una cuenta** llega al 50 % de su cupo, **se pausa esa cuenta** 15 minutos, o lo que pida Meta si es más. Las demás siguen.
- Al volver, la tarea **sigue desde la consulta que faltaba**, sin repetir lo ya leído.
- Prioridad: estado, después métricas, después alcance. Hay como mucho 3 cuentas a la vez y una sola tarea por cuenta.
- Si un turno de estado no se llegó a leer y ya llegó el siguiente, el viejo queda como «saltada».
- Lo leído se escribe por cuenta y agrupado cada 10 minutos, para hacer pocas cargas por día.
- **A las 23:30 cierra el día.** Lo que quedó a medias se guarda con lo leído y queda como «sin_terminar».
- Si el que se llena es el cupo de **la app entera**, o el token falla, **se frena todo hasta el día siguiente** y avisa.

Cuando Meta apruebe el acceso estándar (App Review, pendiente de la verificación de Patio Digital), el mismo código lee más rápido y pausa menos.

## Candados
- Solo GET a Meta: el cliente no tiene forma de escribir.
- **En seco por defecto.** Lee Meta y BigQuery, pero deja archivos en `salida/` y no escribe ninguna tabla. Para escribir: `ESCRIBIR_BQ=1`. Para crear las tablas que falten: `CREAR_TABLAS=1`. Las dos cosas van solo con el OK de JP.
- `CUENTAS_FILTRO` sirve solo para pruebas y no se puede combinar con `ESCRIBIR_BQ=1`.
- El token y la clave de BigQuery viven solo en variables. Nunca van al código, a un log ni a un chat.

## El token (lo hace JP)
El token del Graph Explorer **dura 1 o 2 horas**. Para el servicio hace falta el **largo, de unos 60 días**:
1. En https://developers.facebook.com/tools/explorer/ elegí la app **PAUTADOR Oficial Test** y **User Token**.
2. Agregá el permiso `ads_read` (alcanza con ese) y tocá **Generate Access Token**.
3. Tocá el ícono **(i)** al lado del token → **Open in Access Token Tool**.
4. Abajo, tocá **Extend Access Token**. Copiá el token nuevo: ese dura unos 60 días.
5. No lo pegues en el chat. Va en la variable `META_TOKEN_EXTRACCION`, en PowerShell para probar o en Railway.

El servicio lee la fecha de vencimiento cada día y **avisa 10 días antes**: en el log y, si está `AVISO_WEBHOOK_URL`, en Slack.

## Probar en esta computadora (en seco)
```powershell
cd "C:\Users\juan.pablo.molina\Desktop\Automatizaciones\datajunta\extractor-meta"
```
```powershell
$env:META_TOKEN_EXTRACCION = Read-Host "Pegá el token"
```
Una cuenta, esperando las pausas hasta terminar (puede tardar). `1657227318524833` es Gobierno Santa Fe (SMC):
```powershell
$env:CUENTAS_FILTRO = "1657227318524833"; node src/cli.js todo --esperar
```
Sin `--esperar`, lee lo que puede, lista las cuentas que quedaron en pausa y termina.
- Lo leído queda en `salida/*.ndjson`.
- El registro de cada corrida queda en `salida/ultima-corrida.log`, con el token tapado.
- BigQuery se lee con la cuenta de servicio de siempre (`GCP/`), que el código nunca abre.

Pruebas con datos de mentira: `npm test`.

## Railway (con OK de JP)
- Servicio nuevo, aparte de PAUTADOR. Comando: `npm start`.
- Variables:
  - `META_TOKEN_EXTRACCION`;
  - `BQ_SERVICE_ACCOUNT_KEY_JSON` (el texto de la cuenta de servicio de BigQuery);
  - `ESCRIBIR_BQ=1`;
  - `CREAR_TABLAS=1`, solo la primera vez;
  - opcional `AVISO_WEBHOOK_URL`;
  - opcional `PORT`, para ver `/salud`.
- Si el servicio se reinicia en el día, no repite lo que ya quedó guardado: lo lee de las corridas.

## Cosas a saber
- **Cuentas:** son las que tienen gasto en Meta en los últimos 90 días según `automatizado.datajunta_meta_90d` de cada canal. Al 30/11 son 46 de Oficial y 29 de Informativo; la consulta lee unos 60 MB por día. Se cruzan con Meta **por nombre**, hasta que DataJunta tenga `ID_Cuenta`. La que no se encuentra queda como `sin_acceso` en las corridas.
- **Contenido:** los primeros 14 caracteres del nombre del **conjunto**, igual que DataJunta. Antes, el lector de PAUTADOR lo tomaba del nombre del anuncio.
- **Período «día»** de `meta_alcance_diario`: cada lectura rehace los últimos 10 días. Hay que usar la lectura más nueva y no sumar días.
- **Control:** compara gasto e impresiones (que sí se suman) contra DataJunta. DataJunta Oficial saca Pulso, Vibes, P&P y CBACORGPS, así que en esas cuentas la API da más.
- **Lo que falta:** que la lectura espere si PAUTADOR está publicando. Usa otra app (PAUTADOR Oficial Test, no Motora), y los cupos de Meta se cuentan por app y por cuenta; esto último es inferencia, no está verificado. Lo revisa Auditoría antes de subir.
