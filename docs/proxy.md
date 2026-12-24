# Proxy prepago (Cloud Run) — E1, E2, E3, E6 y D15

El proxy es el **punto único de control** de [`prepaid-usage-model.md`](prepaid-usage-model.md):
recibe las escrituras del canal caliente, resuelve el ACL, cuenta la operación,
cobra contra la cuota diaria o el saldo, y escribe datos de usuario con el Admin
SDK (que no pasa por `firestore.rules`). El cliente no puede mentir porque no
tiene otro camino.

Código: `server/` (JS ESM, sin framework). Tests: `tests/proxy-core.test.ts`,
`tests/proxy-http.test.ts`, `tests/checkout.test.ts` (`npm run test:proxy`).

---

## 1. Qué está implementado

| Etapa | Estado | Nota |
|---|---|---|
| **E1** proxy del canal caliente | **parcial** | `block` (1 escritura), `body` (3), `compact` (1 + N borrados) y `DELETE` de nota (0) por HTTP. Presencia sigue del cliente: cobrarla antes de separar modo liviano rompería la cuota gratuita (§7). |
| **E2** cerrar escrituras directas | **hecho, apagado** | Interruptor `config/proxy.enforced` en las rules: bloques y `body` update. Se prende después del despliegue. |
| **E3** cuota + débito + libro | **hecho** | `allowance/{uid}/days/{d}`, débito del saldo, libro inmutable, idempotencia por `opId`, reserva por operación (nunca negativo) y aviso de saldo bajo en el cliente. |
| **E6** checkout MoR | **hecho (Polar)** | Checkout con precio ad-hoc por pack, webhook `order.paid` con Standard Webhooks, packs $5/$20 y vencimiento a 24 meses. |
| **D15** suscripción $5/mes | **hecho** | Producto recurrente, webhook `subscription.*`, entitlement en `profiles/{uid}.subscription` + Custom Claim, y escritura humana sin cuota ni débito (con techo antiabuso). Los agentes siguen en prepago. |
| **E4** agents/MCP por el proxy | **hecho** | `agent/proxy.mjs` enruta `patch`, `append`, `replace` (`vault push`) y `delete` por el proxy (`FIREMD_PROXY_URL`, default `https://firemd.app/api` en producción) con `opId` idempotente, precondición `expectedVersion`/`expectedUpdateTime`, y conteo server-side en `allowance/{uid}/days/{d}.agentOps` (700/día + prepago). |
| **E5** storage exacto + compactación server-side | **parcial** | El stock se mueve en cada `body` y en cada `DELETE` de nota; la compactación (manifest + borrados) ya la escribe el proxy, cobrando los borrados. Una cuenta con saldo puede pasar los 100 MB; falta el cargo diario/mensual por el excedente. |
| E7 retirar `usage`/copy | pendiente | `usage` sigue siendo el contador de transparencia del cliente. |

## 2. API

Todas las rutas salvo el health check y el webhook piden
`Authorization: Bearer <Firebase ID token>`.

| Método | Ruta | Body | Respuesta |
|---|---|---|---|
| `GET` | `/health` | — | `{ ok: true }` (`/healthz` lo intercepta el frontend de Cloud Run) |
| `GET` | `/v1/account` | — | cuota del día, storage, saldo, estado |
| `POST` | `/v1/notes/{noteId}/blocks` | `{ opId, block }` | recibo de la operación |
| `POST` | `/v1/notes/{noteId}/body` | `{ opId, body }` con `body.expectedVersion?` | recibo de la operación |
| `POST` | `/v1/notes/{noteId}/compact` | `{ opId, compact: { blockIds, manifest } }` | recibo (hasta 400 borrados por mensaje) |
| `DELETE` | `/v1/notes/{noteId}` | — | `{ ok, id, kind: "delete", idempotent, deleted, freedBytes }` |
| `DELETE` | `/v1/notes/{noteId}?onlyExpired=1` | — | igual, o `409 not-expired` si no lleva 30 días en la papelera |
| `POST` | `/v1/billing/checkout` | `{ amountUsd, successUrl? }` ($5 a $100, `MIN_TOP_UP_USD`) | `{ url, id, amountUsd }` |
| `POST` | `/v1/billing/portal` | `{ returnUrl? }` | `{ url, id }` (portal de Polar: tarjeta, comprobantes y cancelar el plan) |
| `POST` | `/v1/billing/subscribe` | `{ successUrl? }` | `{ url, id }` (checkout del plan de $5/mes, D15) |
| `POST` | `/v1/billing/webhook` | evento del MoR (crudo) | `{ ok, idempotent }` |
| `POST` | `/v1/metrics/event` | `{ name, props }` (`quota_wall_hit` o `plan_state_rendered`); origen en `X-Firemd-Source` | `{ ok, name, day }`; `429 rate-limited` sobre 10/min por cuenta |
| `GET` | `/v1/admin/metrics?days=30` | — (solo admins) | MAU, cuentas pagas, conversión, ARPU, churn, ingreso y muros |

Recibo:

```json
{
  "ok": true,
  "id": "opId",
  "kind": "block",
  "idempotent": false,
  "chargeUsd": 0,
  "balanceUsd": 5,
  "subscribed": false,
  "state": "free",
  "allowance": { "day": "2026-11-23", "humanOps": 1, "opsUsed": 1, "writes": 1, "deletes": 0,
                 "quota": 6000, "remaining": 5999, "renewsAt": "2026-11-24T00:00:00.000Z" }
}
```

Rechazos de la operación (no escriben nada; el muro de cuota es `402`):

| `error` | `state` | Significado |
|---|---|---|
| `no-funds` | `free-exhausted` | tope diario y nunca hubo saldo |
| `no-funds` | `pay-exhausted` | tope diario y el saldo se terminó (o venció) |
| `storage-over` | `storage-over` | la escritura cruza los 100 MB y la cuenta no tiene saldo |

Con el plan activo (D15) la escritura humana no se rechaza por cuota ni por saldo: el recibo
llega con `subscribed: true` y `state: "subscribed"`, y `allowance.humanOps` no se mueve. El
sync de escritorio (D4/D16) **no** usa el plan: su push cuenta en el pool de automatización
(`agentOps`, 700/día) y después paga saldo del dueño, con el mismo muro de storage que al resto.

**Humano o automatización.** Se decide por operación y se niega por defecto:

| Pedido | Pool | Plan D15 |
|---|---|---|
| token con claim `agent: true` o proveedor `anonymous` | `agentOps` | no |
| `X-FireMD-Actor: agent` o `actor: "agent"` (CLI/MCP) | `agentOps` | no |
| `X-FireMD-Client: web` + `X-Firebase-AppCheck` válido (la app web) | `humanOps` | sí |
| `X-FireMD-Client: web` sin token de App Check válido | `agentOps` | no |
| sin marca (scripts propios, escritorio) | `agentOps` | no |

La primera fila que coincide manda. La marca `X-FireMD-Client: web` solo cuenta como humana
cuando viene acompañada de un token de Firebase App Check verificado por el servidor
(`getAppCheck().verifyToken`). Sin token válido (o si el verificador no está configurado), el
proxy falla cerrado al pool `agentOps` y no aplica el plan D15.

**Orden de despliegue**: primero Hosting compilado con `VITE_APPCHECK_SITE_KEY` (para que la
web mande `X-FireMD-Client: web` y `X-Firebase-AppCheck`), después el proxy. Una pestaña con
el bundle anterior o un navegador que bloquee reCAPTCHA Enterprise no manda token válido y
consume el pool de agente hasta que se recarga o desbloquea.

**Precondición de cuerpo, conservadora.** El `expectedUpdateTime` que manda el agente sale del
**documento de la nota**, no del cuerpo: renombrar, mover de carpeta o cambiar un tag desde la
web mueve ese `updateTime` y el siguiente `body` del agente recibe `409 precondition-failed`
aunque el texto no haya cambiado. Falla cerrado a propósito (nunca pisa un cambio
concurrente): el agente relee la nota y reintenta con el `updateTime` nuevo.

**Storage sobre 100 MB.** El muro es de la cuenta **sin saldo**: con `balanceUsd > 0` (no
vencido) la escritura que cruza pasa y el stock sigue subiendo, porque el storage es un
stock y no un flujo. `storage-over` queda para la cuenta gratis o con el saldo vencido. El
cobro del excedente (E5, $0,60/GiB-mes) todavía no se debita: hoy se permite y se documenta.

**Saldo vencido (D3).** `credits/{uid}.expiresAt` se escribe a 24 meses en cada recarga.
Vencido, el saldo se lee como **0** en cada operación y `/v1/account` responde
`balanceUsd: 0, expired: true` junto con su `expiresAt`; el documento no se borra (el libro
sigue explicando de dónde vino) y una recarga nueva **no revive** lo vencido: acredita el
pack nuevo con su propia vigencia.

`403 forbidden` = el ACL de la nota (o de su carpeta) no le da escritura al
remitente; `404 note-not-found`, o `404 note-trashed` si está en la papelera (de solo lectura hasta restaurarla); `400` = payload inválido (no se cobra).

`409 version-conflict` = el `body` traía `expectedVersion` y la nota ya no está
en esa versión; responde `{ error, version }` con la versión actual. Es la
precondición del push del escritorio: la escritura no ocurre y el cliente deja
el trabajo local como copia de conflicto. La idempotencia manda: un reintento
del mismo `opId` devuelve su recibo aunque la versión ya haya subido.

`DELETE` es la excepción al orden de decisión (§3): no cobra, no consume cuota y
no se frena en `storage-over` — es el camino de salida (ticket #15). Solo el
dueño borra (`note.ownerId == senderUid`, igual que `firestore.rules`), y es
idempotente: un reintento encuentra la nota ya borrada y responde
`idempotent: true, deleted: false, freedBytes: 0` en lugar de `404`.

Con `?onlyExpired=1` (la purga automática de una sesión abierta) el servidor borra
solo si `deletedAt` tiene 30 días según **su** reloj, y lo decide dentro de la
transacción: una nota recién restaurada, o un equipo con la hora adelantada,
reciben `409 not-expired` y no pierden nada. "Borrar para siempre" va sin el
parámetro y no espera.

### 2.1 Topes del body

El proxy escribe con el Admin SDK, que **se saltea `firestore.rules`**: `validBody`
(`server/src/core.mjs`) es la única frontera real, así que replica los topes de las
reglas y no confía en el cliente.

| Campo | Tope | Error |
|---|---|---|
| `markdown` | ≤ `maxChars`, y `maxChars` recortado a **600.000** (`HARD_MAX_MARKDOWN`) | `invalid-markdown-length` |
| `maxChars` | solo puede **bajar** el techo; por defecto **250.000** (`DEFAULT_MAX_MARKDOWN`), el corte de una nota normal | — |
| `title` | ≤ **300** caracteres (igual que `firestore.rules`) | `invalid-title` |
| `tags` | ≤ **30** tags de ≤ **50** caracteres | `invalid-tags` |

Un canvas guarda JSON Canvas en el mismo `markdown` y no se puede recortar, por eso el
cliente pide `maxChars: 600000` (`MAX_CANVAS_CHARS`); mandar `maxChars: 9999999` no sube
el techo. Los tags se validan por forma (lista acotada) como en las reglas: el contenido
lo sanea el cliente y las etiquetas de Obsidian aceptan unicode y mayúsculas.

El push del escritorio (`desktop/src/proxy.rs`) manda `markdown`, `version`,
`expectedVersion`, `maxChars` y los `tags` recalculados del archivo, para que el campo
denormalizado que filtra la app web siga al día igual que con la escritura directa.

## 3. Orden de decisión (implementado en `server/src/core.mjs`)

1. ACL efectiva de la nota (la carpeta manda si `aclSource == 'folder'`).
2. **Pagador = `note.ownerId`**, no el remitente (D7: el invitado gasta la cuota
   y el saldo del dueño).
3. Idempotencia: el `opId` es el id del bloque; un reenvío no vuelve a cobrar.
4. Suscripción: si el **pagador** tiene plan activo (D15) y está bajo el techo
   antiabuso de 600 operaciones/minuto, se aplica sin consumir cuota ni saldo. El
   entitlement se lee del claim del token verificado (`subscriptionUntil`), así que
   esta decisión no cuesta una lectura; para un invitado se lee una vez
   `profiles/{dueño}` porque paga el dueño (D7). Sin plan, se sigue al paso 5.
5. Cuota: 6.000 operaciones de **escritura humana**/día UTC. Un op que cruza el tope se
   cobra solo por la parte que cruza. Las 700 operaciones de agente/día son otro contador
   (`agentOps`, en `usage/{uid}/days`): las mide la CLI/MCP y no pasan por el proxy.
6. Saldo: se debita en la **misma transacción** que aplica la escritura
   (no hay camino donde se cobre sin escribir ni se escriba sin cobrar).
7. Sin cuota ni saldo: rechazo con estado explícito; nunca saldo negativo.
8. Aviso de saldo bajo: si `balanceUsd` queda bajo $1 el recibo trae `state: 'low'`
   y el cliente muestra el aviso. No hay cobro automático: la recarga la pide el
   usuario.

Escrituras por operación (`OP_WRITES`): `block` = 1, `body` = 3 (body + nota +
recibo de idempotencia), `compact` = 1 (manifest) + 1 por bloque podado. El cargo
se calcula con el precio publicado (`$0,50/100k` escrituras, `$0,10/100k`
borrados) sobre lo que cruza la cuota.

### 3.1 Sin recarga automática

El proxy nunca cobra solo. Cuando un débito deja `balanceUsd` bajo $1, la cuenta
queda en estado `low` y el cliente muestra un aviso con el botón de recarga; el
usuario elige el pack y pasa por el checkout del MoR. El saldo se acredita cuando
llega el webhook `order.paid`, con el mismo `creditTopUp` idempotente por
`order.id`. La orden off-session (`/v1/orders/{id}/finalize`) y el guardado de
`polarCustomerId` se retiraron junto con la recarga automática.

## 4. Datos que escribe

| Documento | Contenido |
|---|---|
| `notes/{id}`, `notes/{id}/body/main` | contenido, en la misma transacción del cobro |
| `notes/{id}/updates/{opId}` | bloque del log Yjs (el `opId` es el id) |
| `allowance/{uid}` | `storageBytes` (stock: sube con cada `body`, baja con cada `DELETE` de nota, nunca bajo 0) |
| `allowance/{uid}/days/{YYYY-MM-DD}` | `opsUsed`, `writes`, `deletes`, `quota`, `renewsAt` |
| `credits/{uid}` | `balanceUsd`, `totalToppedUpUsd`, `expiresAt` (24 meses) |
| `credits/{uid}/ledger/{id}` | asiento inmutable: `usage` (−) o `topup` (+); el de uso lleva `writes`, `deletes` y `ops = writes + deletes` |
| `proxyOps/{uid}_{opId}` | recibo de idempotencia de `body`/`compact`: `writes`, `deletes`, `ops`, `expireAt` (+7 días) |
| `payments/{provider}_{eventId}` | idempotencia del webhook de `order.paid` |
| `profiles/{uid}` | `subscription` (D15): lo escribe solo el webhook; el cliente puede cambiar `name` y nunca ese campo (rules) |
| `subscriptionEvents/{provider}_{eventId}` | idempotencia del webhook de suscripción |
| `metricsDaily/{YYYY-MM-DD}` | contadores globales del día; solo recibe incrementos, nunca se lee en una transacción |
| `metricsAccounts/{uid}` | estado del día, `lastActiveDay`, `lastPaidDay`, `subscriberThrough` y eventos ya contados hoy |
| `metricsEvents/{id}` | evento saneado (sin títulos, cuerpos ni emails) |

Desvío documentado respecto de §3.5: el stock de storage vive en
`allowance/{uid}`, no repetido por día — un stock por día no significa nada y se
desincroniza. La cuota sí es por día.

### 4.0 Analítica (ticket #11)

- **Ingreso de suscripción**: $5 por **período pago**. Cada renovación corre
  `currentPeriodEnd` y suma una vez; `subscription.billedThrough` recuerda el último
  período contado, así que un reintento, un `updated` o un pago recuperado no duplican.
- **MAU y cuentas pagas**: `count()` sobre `metricsAccounts` con `lastActiveDay` /
  `lastPaidDay` dentro de la ventana. El costo no depende de cuántas cuentas haya.
- **Churn mensual**: bajas / suscriptores de la ventana (`churn.subscribers`), llevado
  a 30 días. La base cuenta `subscriberThrough` dentro de la ventana: el fin del período
  mientras el plan sigue vigente, o el día de la baja. Las recargas no entran.
- **Escritura del usuario**: no toca métricas. La primera operación del día de cada
  cuenta y los cambios de estado se anotan en otra transacción, después del commit.
- **Muros**: cuentas frenadas por día, no intentos. `kind` es `agent` si la operación
  se cobró al pool de agente (§2) o el origen es `cli`/`mcp`. La CLI y el MCP escriben por
  el proxy, así que su muro sale del propio `402` con `X-Firemd-Source`; solo sin proxy
  (`FIREMD_PROXY_URL` vacía) avisan su tope con `POST /v1/metrics/event`.
- **No incluye** el ingreso del plan Equipo ($12/mes).

**TTL.** `firestore.indexes.json` declara las políticas de vencimiento que corren en
producción: `events/expireAt`, `presence/updatedAt` y `proxyOps/expireAt`. Firestore borra
solo esos documentos; sin la de `proxyOps`, los recibos de idempotencia se acumulan para
siempre.

### 4.1 Reconciliar el stock de storage

`storageBytes` lo mueven dos operaciones: el `body` (delta) y el `DELETE` de la
nota (resta del body, con piso en 0). Si algo escribe por fuera del proxy —un
cliente viejo, un `deleteDoc` directo, un script a mano— el número queda
desviado, y una cuenta inflada en `storage-over` no puede volver a escribir.

`scripts/reconcile-storage.mjs` recalcula el stock desde las notas reales y lo
**reemplaza** (no ajusta un delta sobre un valor que ya está mal):

```bash
node scripts/reconcile-storage.mjs --dry-run        # informa, no escribe
node scripts/reconcile-storage.mjs                  # reescribe allowance/{uid}.storageBytes
node scripts/reconcile-storage.mjs --uid <uid>      # una sola cuenta
```

Suma los bytes UTF-8 de `notes/{id}/body/main.markdown` (o del `markdown` inline
de una nota anterior a ese documento) por `ownerId`, y recorre también las
cuentas con stock aunque ya no tengan notas: ese es justamente el caso que hay
que arreglar.

## 5. Despliegue

```bash
# 1. Servicio (Cloud Run, escala a 0) — redeploy de código: conserva las variables
cd server
gcloud run deploy firemd-proxy \
  --source . \
  --region southamerica-east1 \
  --project md-sync-app
```

> **No uses `--set-env-vars` en un redeploy.** Reemplaza *todas* las variables del
> servicio: borraría `POLAR_ACCESS_TOKEN` y `POLAR_WEBHOOK_SECRET` y el checkout
> dejaría de funcionar. Para cambiar una variable usá `--update-env-vars CLAVE=valor`
> (sólo toca esa), y los secretos mejor desde Secret Manager con `--update-secrets`.

Primer despliegue (servicio nuevo, todavía sin variables):

```bash
gcloud run deploy firemd-proxy \
  --source . \
  --region southamerica-east1 \
  --project md-sync-app \
  --allow-unauthenticated \
  --update-env-vars '^@^GOOGLE_CLOUD_PROJECT=md-sync-app@ALLOWED_ORIGINS=https://firemd.app,https://www.firemd.app,https://md-sync-app.web.app'
```

(`^@^` cambia el separador de variables a `@`, porque `ALLOWED_ORIGINS` lleva comas.)

Variables:

| Variable | Uso |
|---|---|
| `GOOGLE_CLOUD_PROJECT` | proyecto de Firestore (o el default de Cloud Run) |
| `ALLOWED_ORIGINS` | lista separada por comas para CORS. La app llama por `/api` en su mismo origen (rewrite de Hosting), así que sólo hace falta para llamadas directas a la URL de Cloud Run |
| `STORAGE_BUCKET` | bucket de los adjuntos (`md-sync-app.firebasestorage.app`). Sin él, las rutas de adjuntos responden 503 |
| `POLAR_ACCESS_TOKEN` | OAT de Polar (`polar_oat_…`), scope `checkouts:write` (E6) |
| `POLAR_CUSTOM_PRODUCT_ID` | producto "Firemd Credits" con precio libre (`custom`, mínimo $5) |
| `POLAR_PRODUCT_5/20` | opcional: un producto por pack, si algún día se vuelve a precios fijos |
| `POLAR_TEAM_PRODUCT_ID` | producto **recurrente** "FireMD Team" de $12/mes: suscripción del plan Equipo hasta 5 personas (D14) |
| `POLAR_SUBSCRIPTION_PRODUCT` | producto **recurrente** mensual de $5 (D15). Sin él, `/v1/billing/subscribe` responde 503 |
| `POLAR_WEBHOOK_SECRET` | secreto del endpoint (`whsec_…`), firma Standard Webhooks |
| `POLAR_SERVER` | `production` (default) o `sandbox` |

La service account necesita `roles/datastore.user` y `roles/firebaseauth.viewer`, y para
escribir el Custom Claim del plan (`setCustomUserClaims`) también
`roles/firebaseauth.admin`.

Para los adjuntos necesita además `roles/storage.objectAdmin` sobre el bucket. El bucket es
privado: sólo entra el proxy, que revisa los permisos de la nota y la cuota.

```bash
gcloud storage buckets update gs://md-sync-app.firebasestorage.app --public-access-prevention
gcloud storage buckets add-iam-policy-binding gs://md-sync-app.firebasestorage.app \
  --member=serviceAccount:<service-account-del-proxy> --role=roles/storage.objectAdmin
firebase deploy --only storage --project md-sync-app   # storage.rules: niega todo a los clientes
```

`storage.rules` no frena al proxy (usa el Admin SDK). `npm run deploy` no la incluye: hay
que desplegarla a mano si cambia.

### 5.1 Provisionar el MoR (Polar)

Lemon Squeezy ya no acepta altas nuevas y cierra el 31-mar-2027; el adaptador es
`server/src/providers/polar.mjs` (Polar es MoR y acepta comercios en Uruguay).

```bash
polar auth login --production
# Un producto con precio libre: el monto lo elige el usuario en la app
polar products create --name "Firemd Credits" --visibility private \
  --prices '[{"amount_type":"custom","minimum_amount":500,"maximum_amount":10000,"preset_amount":500}]' --json
# Productos recurrentes: plan individual de $5/mes (D15) y plan Equipo de $12/mes (D14)
polar products create --name "FireMD Plan" --visibility private \
  --prices '[{"amount_type":"fixed","price_amount":500,"recurring_interval":"month"}]' --json
polar products create --name "FireMD Team" --visibility private \
  --prices '[{"amount_type":"fixed","price_amount":1200,"recurring_interval":"month"}]' --json
# Webhook: order.paid (saldo) y subscription.* (planes individual y Equipo),
# formato raw, a la ruta del proxy
polar webhooks create_webhook_endpoint \
  --url https://firemd-proxy-XXX.southamerica-east1.run.app/v1/billing/webhook \
  --name "FireMD proxy" --format raw \
  --events order.paid,subscription.created,subscription.active,subscription.updated,subscription.canceled,subscription.revoked,subscription.past_due \
  --json   # imprime el whsec_
# Token de la organización para el proxy
polar auth token --scope checkouts:write
```

Los dos secretos van a Secret Manager, no a variables de entorno:

```bash
printf %s "$OAT"    | gcloud secrets create polar-access-token --data-file=-
printf %s "$WHSEC"  | gcloud secrets create polar-webhook-secret --data-file=-
gcloud run services update firemd-proxy --region southamerica-east1 \
  --set-secrets POLAR_ACCESS_TOKEN=polar-access-token:latest,POLAR_WEBHOOK_SECRET=polar-webhook-secret:latest \
  --update-env-vars POLAR_CUSTOM_PRODUCT_ID=<product_id>,POLAR_SERVER=production
```

Hay **un** producto con **precio libre** (`amount_type: custom`, mínimo $5, máximo
$100, preset $5): el monto viaja en `amount` en cada checkout, así que la app
ofrece presets ($5/$20) y deja escribir cualquier número. Cambiar el rango es
editar el producto en el dashboard.

El plan Equipo necesita además un producto **recurrente** (mensual, $12) creado desde el
dashboard de Polar: su id va en `POLAR_TEAM_PRODUCT_ID`. El checkout de equipo manda ese
producto sin precio ad-hoc, y el webhook `subscription.*` activa o cancela el plan en
`teams/{ownerUid}.subscription` (idempotente por `webhook-id`). El primer `order.paid` de
una suscripción de equipo se ignora a propósito: acreditarlo al saldo regalaría el plan.

El saldo se acredita con el **neto** de la orden (`net_amount`), sin impuestos ni
descuentos, para que el saldo sea exactamente el valor del pack. `allow_discount_codes`
va en `false` para que el monto no se pueda manipular desde el checkout.

**El plan es otro producto y otro evento.** Su checkout manda
`metadata: { uid, kind: 'subscription' }` y el `order.paid` de esa compra **no** acredita
saldo (el adaptador lo ignora si trae `subscription_id`). Lo que mantiene el plan es
`subscription.*`:

| Evento | Estado resultante (D15) |
|---|---|
| `subscription.created` / `.active` / `.uncanceled` / `.resumed` | `active` |
| `subscription.updated` | el de `data.status` (`active`, `past_due`, `canceled`…) |
| `subscription.past_due` / `.paused` | `grace` (sigue con acceso) |
| `subscription.canceled` | `cancelled` (acceso hasta `current_period_end`) |
| `subscription.revoked` | `expired` (sin acceso al plan; cae a la cuota gratis) |

El período se toma **absoluto** de `data.current_period_end`, nunca se calcula sumando un
mes: dos entregas del mismo evento escriben el mismo instante. Cada evento deja su marca en
`subscriptionEvents/{provider}_{eventId}` y un evento con `eventAt` anterior al último
aplicado se descarta (`stale: true`), así un reintento fuera de orden no pisa el estado
nuevo. Después de la transacción el proxy escribe el Custom Claim
(`subscription`, `subscriptionUntil`); si eso falla, el webhook responde 5xx para que Polar
reintente: el claim es el camino rápido del proxy y no puede quedar mintiendo.

### 5.2 Vaciado programado de la papelera

Una nota en la papelera se borra a los 30 días aunque su dueño no vuelva a abrir la
app. Lo hace `server/src/purge.mjs`, un **Cloud Run Job** con la imagen del proxy;
sin este paso solo queda la purga de las sesiones abiertas. Se provisiona una vez:

```bash
cd server
gcloud run jobs deploy firemd-trash-purge \
  --source . \
  --command node --args src/purge.mjs \
  --region southamerica-east1 --project md-sync-app \
  --set-env-vars GOOGLE_CLOUD_PROJECT=md-sync-app,STORAGE_BUCKET=md-sync-app.firebasestorage.app \
  --max-retries 1 --task-timeout 30m

gcloud run jobs execute firemd-trash-purge --region southamerica-east1 --project md-sync-app --wait

# $SA: service account con roles/run.invoker sobre el job
gcloud scheduler jobs create http firemd-trash-purge-daily \
  --location southamerica-east1 --project md-sync-app \
  --schedule '23 6 * * *' --time-zone UTC \
  --uri 'https://run.googleapis.com/v2/projects/md-sync-app/locations/southamerica-east1/jobs/firemd-trash-purge:run' \
  --http-method POST --oauth-service-account-email "$SA"
```

El job usa `roles/datastore.user`, como el servicio, y la misma `STORAGE_BUCKET`:
los adjuntos de una nota vaciada se borran del bucket con la nota (sin ella, el
job falla sin borrar nada, para no dejarlos huérfanos). Cada
corrida deja `papelera: {"purged":…,"skipped":…,"failed":…,"freedBytes":…}` en el log
y termina en error si alguna nota falló. Un cambio en el borrado (`core.mjs`) pide
redesplegar **el servicio y el job**. Desplegá el servicio antes que el cliente: un
proxy anterior ignora `onlyExpired` y borra sin comprobar.

### 5.3 Cliente y corte

```bash
# 2. Cliente: el proxy pasa a ser el escritor
#    `.env.production` (versionado) ya fija `VITE_PROXY_URL=/api`, así que
#    cualquier `npm run build` de producción escribe por el proxy. Sin esa
#    variable, Vite pliega `proxyEnabled = false` y el minificador borra el
#    cliente del proxy del bundle: la app vuelve a escribir directo.
npm run build && firebase deploy --only hosting
```

**Mismo origen (recomendado)**: `firebase.json` ya tiene la rewrite
`{"source": "/api/**", "run": {"serviceId": "firemd-proxy", "region": "southamerica-east1"}}`,
así que el build del cliente va con `VITE_PROXY_URL=/api`. Ventajas: sin CORS y sin tocar la
CSP (`connect-src` no necesita el origen de `run.app`). El router descarta el prefijo
`/api` para que las rutas sigan siendo `/v1/...`.

Si el proxy queda en otro origen, la CSP de `firebase.json` tiene que incluir esa URL en
`connect-src` (hoy solo permite Google/Firebase), o el navegador bloquea el `fetch`.

```bash
# 3. E2: cortar la escritura directa del cliente (reversible)
#    Solo después de verificar que el cliente nuevo escribe por el proxy.
#    En la consola de Firestore: config/proxy { enforced: true }
```

Con `config/proxy.enforced == true`, `notes/{id}/updates` (create/delete) y
`notes/{id}/body` (update) dejan de aceptar escrituras de cliente. Las lecturas
no se tocan nunca (D9). Volver a `false` o borrar el documento restaura la
escritura directa sin deploy.

## 6. Verificación end-to-end (§8 del diseño)

| # | Escenario | Cómo se comprueba |
|---|---|---|
| 1 | 30 mensajes nuevos | `allowance/{uid}/days/{hoy}.opsUsed` sube; `credits.balanceUsd` no cambia |
| 2 | Tope a mitad de tipeo | el proxy responde `402 free-exhausted`; el texto queda en la cola local y la UI dice que se renovará a las 00:00 UTC |
| 3 | Cambia el día | `opsUsed` arranca en 0; el reintento del bloque usa un `opId` nuevo |
| 4 | Carga $5 | `credits.balanceUsd = 5`, asiento `topup` en el libro, `expiresAt` a 24 meses |
| 5 | Segundo usuario escribe | se debita el `uid` del **dueño** (`payerOf`), no el del invitado |
| 6 | Cliente directo | con `config/proxy.enforced` falla con `permission-denied` |

**Corrida real contra producción (24-nov-2026)**: 19/19. ID token de un usuario
sintético → `https://md-sync-app.web.app/api` → Cloud Run → `verifyIdToken` →
transacción: bloque contado, reenvío idempotente, débito `0,001 → 0,000995` con
asiento `−0,000005` en el libro, body con `storageBytes = 13`, compactación de 2
bloques (manifest + borrados, `opsUsed = 707`), bloque posterior intacto y `402
free-exhausted` que no escribe. El usuario y los documentos de prueba se
borraron al final.

Para repetirla hace falta un usuario real: `accounts:signUp?key=<apiKey>` desde
un contexto con `Referer: https://md-sync-app.web.app/` (la API key está
restringida por referrer) y un `config/proxy.enforced` apagado, o un custom
token firmado con IAM `signBlob` (el camino que se usó acá).

Tests automáticos que cubren 1-5 sin emulador: `tests/proxy-core.test.ts`
(56 casos) y `tests/proxy-http.test.ts` (29 casos). El 6 lo cubre
`tests/firestore.rules.test.ts` ("allowance y corte del proxy").

El adaptador real (`server/src/firestore.mjs`: transacción, `DELETE_FIELD`,
`Timestamp`) tiene su propio test contra el emulador, que necesita
`npm --prefix server install`:

```bash
npm run test:proxy:store
```

## 7. Estado del corte (E2)

Con E4 completado y el push del escritorio (#18) ya enrutado por el proxy, `agent/core.mjs`
(`patchNote`, `appendNote`, `replaceNote` / `vault push` y `deleteNote`) escribe a través del
proxy con `actor: 'agent'` y `opId` idempotente, por lo que `config/proxy.enforced == true` ya no
rompe la compactación, ni el body del cliente web, ni el push del escritorio, ni los agentes
CLI/MCP (verificado en `test:agent` y `test:vault`). Solo queda revisar el resto de escrituras
directas antes de prender el corte global en producción.

## 8. Lo que falta para cerrar E1/E5

- **Presencia**: se escribe directo (`presence/{uid}`) y no se cobra. Cobrarla
  hoy agotaría la cuota gratuita en minutos (una escritura cada pocos segundos),
  así que primero hay que separar modo liviano (sin presencia) de modo live (D1).
- **Agentes CLI/MCP**: escriben por REST con el token del agente; siguen fuera
  del medidor hasta E4.
- **Escritorio**: el push escribe por el proxy (`POST /v1/notes/{id}/body`), así que
  funciona con `config/proxy.enforced` y se mide. El pull sigue leyendo Firestore cada
  15 s (las lecturas no se cobran, D9): pasar a un canal realtime es la fase 2 de D4.
- **Storage**: el cargo mensual por MB extra no se debita todavía (E5).

**Verificado**: el adaptador de Firestore corre contra el emulador en
`tests/proxy-store.integration.test.ts` (8 casos: transacción, idempotencia, débito, libro,
`DELETE_FIELD`, rechazo sin escritura, borrado con devolución del stock y purga de la papelera). El servicio
desplegado arrancó, sirve `/health` y rechaza tokens inválidos con `401`.

**Sin verificar todavía**: `verifyIdToken` con un ID token real de usuario — nadie escribió
desde una sesión firmada después del despliegue. La prueba de 30 segundos: abrir la app,
tipear en una nota y ver que `allowance/{tu-uid}/days/{hoy}.opsUsed` sube y que el diálogo
de uso muestra "Medido por el servidor".

## 9. Endurecimiento antabuso y camino a App Check *enforced*

Controles activos en el proxy (ticket #20):

- **`emailVerified` obligatorio para la cuota gratuita**: `server/src/auth.mjs` expone
  `emailVerified: decoded.email_verified === true`; `executeNoteOperation` no concede
  cuota diaria gratis a cuentas no verificadas/anónimas cuando pagan su propio documento
  (`403 email-not-verified`, `state: 'email-unverified'`). Las escrituras en documentos
  compartidos siguen usando la cuota/saldo del dueño (D7), y una cuenta con saldo pago
  puede gastar su propio saldo. El cliente lo muestra como un muro de cuenta (`QuotaBand`:
  verificar el email o cargar saldo), no como falta de permiso; «I verified it» pide un ID
  token nuevo y reintenta la cola.
- **Rate limiting por UID e IP en memoria** (`server/src/rateLimit.mjs`):
  - Billing (`/v1/billing/checkout`, `/v1/billing/portal`, `/v1/billing/subscribe`,
    `/v1/team/checkout`): **10/min por UID** y **30/min por IP** (protege la API de Polar).
  - Notas (`POST /v1/notes/{id}/(blocks|body|compact)`, `DELETE /v1/notes/{id}`):
    **1200/min por UID** y **2400/min por IP**.
  - Cuenta (`GET /v1/account`): **120/min por UID** y **300/min por IP**.
  - Exceder el límite responde `429 Too Many Requests` con header `Retry-After` y cuerpo
    `{ error: 'rate-limited', retryAfterSec }`.
  - El contador vive en cada instancia de Cloud Run: los límites son por instancia, no globales.
- **Tope de 5 personas por documento, dueño incluido** (dueño + 4 invitados) en
  `firestore.rules` (`memberCapHolds`), alineado con `teams/{ownerUid}` (D14/D18, #8).
- **Documentos anteriores al tope (6 a 50 miembros): se conservan, sin migración.** El tope
  se compara contra la lista anterior: contenido, nombre y acceso se siguen editando, y la
  lista solo puede achicarse (ni sumar ni reemplazar a nadie) hasta quedar en 5 o menos;
  desde ahí rige el tope normal. Una nota que hereda de una carpeta anterior al tope copia
  la lista de esa carpeta, así que crear o mover notas ahí también sigue funcionando. No hace
  falta contar ni recortar documentos antes de desplegar las reglas.

### Camino para activar App Check *enforced* (una vez completados E2/E4/D4)

1. **Mover CLI/MCP (E4) y Desktop (D4) al proxy**: todos los clientes no web se autentican
   contra el proxy con ID token (sin escrituras REST directas a Firestore).
2. **Prender E2 (`config/proxy.enforced = true`)**: las escrituras del canal caliente sólo
   entran por el proxy (Admin SDK).
3. **Compilar la web con `VITE_APPCHECK_ENFORCE=true`**: en `src/firebase.ts`, esto saltea
   `onAuthStateChanged` y `scheduleAppCheck` e inicializa App Check en el arranque, antes
   del primer request a Auth/Firestore.
4. **Verificación de App Check en el proxy (activa para `actor: 'human'`)**: el proxy valida
   `X-Firebase-AppCheck` con `getAppCheck().verifyToken(token)` cuando el cliente pide
   `X-FireMD-Client: web`. Sin token válido el pedido falla cerrado al pool `agentOps` (sin
   plan D15), manteniendo autenticación/rate-limit propios para CLI/Desktop.
5. **Confirmar en consola y activar *enforced***: comprobar que el tráfico web sin token en
   modo *monitor* sea ~0% y pasar Firestore (y luego Identity Toolkit si CLI/Desktop ya no
   lo usan directo) a *enforced*.
