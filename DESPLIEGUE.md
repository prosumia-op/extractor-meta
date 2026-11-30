# Cómo dejar el extractor corriendo todos los días

Para Juan Pablo. Acá van solo **nombres** de variables. Los valores se cargan en el panel de Railway y **nunca** en un chat, un archivo ni GitHub.

Ya está hecho, por el chat DataJunta:
- El código, con 17 pruebas que pasan.
- La revisión de seguridad de Auditoría: «se puede subir», con los arreglos 1 a 4 y 8 hechos. Informe en `auditoria/informes/2026-11-30-seguridad-extractor-meta.md`.
- Un repositorio git local con un commit. **Sin push.**

| # | Paso | Quién | Dónde |
|---|---|---|---|
| 1 | Generar el token largo (60 días) | **JP** | Meta for Developers |
| 2 | Crear el repositorio privado vacío `extractor-meta` | **JP** | GitHub, organización `prosumia-op` |
| 3 | Subir el código (push) | DataJunta, con OK de JP | — |
| 4 | Crear el servicio en Railway desde ese repositorio | **JP** | Railway de la empresa |
| 5 | Cargar las variables, primero **en seco** | **JP** | Railway → Variables |
| 6 | Mirar la primera mañana en seco (registro del servicio) | DataJunta con JP | Railway → Logs |
| 7 | Prenderlo de verdad: `ESCRIBIR_BQ=1` y, solo la primera vez, `CREAR_TABLAS=1` | **JP** (OK puntual) | Railway → Variables |
| 8 | Avisar por BUZON a PAUTADOR, Seguimiento, Salud de Pauta y Datos | DataJunta | `orquestacion/BUZON` |

## 1. Token largo
Está en el `LEEME.md`, sección «El token»: Graph Explorer → **PAUTADOR Oficial Test** → `ads_read` → **Extend Access Token**. Copialo; va directo al paso 5.

## 2. Repositorio en GitHub
github.com/organizations/prosumia-op → **New repository**:
- nombre `extractor-meta`;
- **Private**;
- **sin** README, .gitignore ni licencia (tiene que quedar vacío).

## 4. Servicio en Railway
1. En Railway, cuenta de la empresa: **New Project → Deploy from GitHub repo** → `prosumia-op/extractor-meta`. Si pide permiso para ver el repositorio, dárselo.
2. Settings:
   - Root Directory: la raíz.
   - Start Command: `npm start`. Railway lo toma solo del `package.json`.
3. **No generes dominio público.** No hace falta, y así `/salud` no queda abierto (Auditoría, hallazgo 5).

## 5. Variables, en seco
| Variable | Valor | Para qué |
|---|---|---|
| `META_TOKEN_EXTRACCION` | El token largo del paso 1 | Leer Meta |
| `BQ_SERVICE_ACCOUNT_KEY_JSON` | El texto del JSON de la **misma cuenta de servicio de BigQuery** que ya usa PAUTADOR (la de `BQ_SERVICE_ACCOUNT_KEY_JSON` del servicio pautador) | Leer el catálogo y, en el paso 7, escribir |
| `AVISO_WEBHOOK_URL` | Opcional: un webhook entrante de Slack | Aviso de vencimiento del token y de frenos |

**No cargues todavía `ESCRIBIR_BQ` ni `CREAR_TABLAS`.** Sin ellas el servicio lee todo, pero no escribe nada en BigQuery.

## 6. Primera mañana en seco
- El servicio arranca a las 5:30 y en el registro va mostrando cada cuenta: «ok», «pausa» o «parcial».
- Mirame el registro de esa mañana; si querés, pegámelo, que el token sale tapado como [TOKEN].
- Ahí se ve cuántas cuentas entran en el día con el cupo actual.

## 7. Prenderlo de verdad (OK puntual)
1. Cargá `ESCRIBIR_BQ=1` y `CREAR_TABLAS=1` y redesplegá. El servicio crea las tablas en `prsm-bq-media.automatizado`. En Informativo ya existen `meta_alcance_diario` y `meta_alcance_corridas`: ahí solo se agregan las columnas nuevas.
2. Al día siguiente, **sacá `CREAR_TABLAS`**.
3. Desde ese día, a las 11:45, el control compara gasto e impresiones contra DataJunta. El resultado queda en `meta_alcance_corridas`, con `proceso = control`.

## A tener en cuenta
- **El token es tuyo y vence.** El servicio avisa 10 días antes en el registro y, si cargaste el webhook, en Slack. Al renovarlo, se cambia solo `META_TOKEN_EXTRACCION`. El acceso a datos de la app vence el 10/12/2026: según Auditoría, renovar el token lo extiende. No está verificado.
- **Presupuestos:** `meta_estado_anuncio` guarda el presupuesto de cada conjunto. La regla es que el PM nunca vea presupuesto. Hay que confirmar que ningún tablero de PM lea ese dataset (Auditoría, hallazgo 7).
- **Cupo:** hasta que Meta apruebe el App Review (pendiente de verificar Patio Digital), las cuentas grandes se leen de a tramos y algunas pueden quedar «sin_terminar» al cierre de las 23:30.
