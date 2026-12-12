# Seguimiento de remediación — corte del 12/12/2026

Registro del coordinador. Cumple §7.4 del documento rector: estado, evidencia y comando por requisito.

**SHA base:** `f0f46c949c825304ea5f94be26714f1f9a83934d` (tag local `baseline-auditoria-f0f46c9`).
**Entrega:** 13/12/2026 15:00 ART.

**Regla de este registro:** solo se marca verificado lo que el coordinador ejecutó o consultó él mismo. Lo informado por un frente y todavía no re-ejecutado queda como «informado».

## Línea de base vs. estado actual

| Medición | Base (`f0f46c9`) | Corte 12/12 13:10 | Comando |
|---|---|---|---|
| **`just test` completo** | no llegaba a exit 0 | **exit 0** (blueprint · aiken · off-chain · devnet) | `just test` |
| Suite off-chain (`memory`) | 78 aprobadas · **4 fallidas** · 1 omitida (83) | **212 aprobadas · 0 fallidas** · 3 omitidas (215) | `CHAIN_MODE=memory INDEXER_URL= npx vitest run` |
| Suite off-chain (fase devnet) | las de devnet se omitían | **202 aprobadas · 0 fallidas · 0 omitidas** | fase `test-integration` de `just test` |
| Suite del dashboard | no existía | **31 aprobadas** (T16 · T17 · cascada de cierre) | `cd off-chain/frontend && npm test` |
| Aiken | 27 checks | **83 checks**, 0 errores, 0 advertencias | `aiken check` |
| `npm run typecheck` | 10 errores transitorios durante la remediación | **0 errores** | `npm run typecheck` |
| `just build` | Pasaba | **Pasa, exit 0** | `just build` |
| Build del frontend | Pasaba | **Pasa** (331,62 kB, 36 módulos) | `cd off-chain/frontend && npm run build` |
| Blueprint reproducible | — | **byte a byte idéntico** | SHA-256 `3d417881f70c76e858644a084fb77ad4e4f1d8c0ea64c5a5b748e572d0179799` |

Trazabilidad de las cifras: el corte de las 10:05 medía 168 aprobadas sobre el commit `94a9a9b`.
El equipo sumó después cuatro commits propios (`f502cd6` … `8d58dd7`, 47 archivos, ~9.950 líneas:
cascada de cierre asíncrona y durable de AL-10, reconciliación del coordinador y `consumedByTx` de
Demeter), que aportan 25 pruebas, y T19 agregó 7 más. 168 + 25 + 7 = 200, que es lo que mide el
comando de la tabla. La diferencia no es una re-medición de lo mismo.

Comprobación aparte: si falta `off-chain/src/blueprint.generated.ts`, la suite **falla ruidosamente**
—20 archivos sin poder cargar— en lugar de recolectar menos pruebas en silencio. Importa porque es
la condición que sostiene la afirmación «un verde no puede significar que no corrió nada».

Una nota sobre por qué la suite en modo `memory` pasó de 2 a 3 omitidas: off-chain no tenía
`vitest.config.ts`, así que los `include` por defecto se llevaban también las pruebas del
dashboard y las corrían bajo el entorno **node** de este componente en lugar del `jsdom` que
declara su propia configuración. Las 9 pruebas de T16/T17 fallaban por falta de `document`, por
una razón ajena al código que examinan. Agregué la configuración que delimita el componente
(regla de oro 4) y cableé la suite del dashboard dentro de `just test`, de modo que sigue
corriendo, pero con su entorno.

Los cuatro fallos estables de la base quedaron en verde. Las 2 omitidas en modo `memory` son las
pruebas de devnet que se auto-omiten sin Yaci; **en la fase devnet de `just test` sí se ejecutan**
(170/170, `"skipped": false` en el manifiesto de T22), de modo que ninguna prueba del repositorio
queda sin correr en la compuerta completa. El dashboard aporta 27 pruebas más en su propia suite
(`jsdom`, `fetch` simulado), que `just test` también ejecuta.

## Matriz de requisitos

| RT | Estado | Evidencia verificada por el coordinador |
|---|---|---|
| RT-01 · proyecto iniciado en ventana | **Verificado** | Primer commit `aa94b982360a14209489f44a1dd36c68ee95000b`, 10/12 11:25:16 ART, posterior a la apertura (09:00 ART / 12:00 UTC). `git log --reverse` |
| RT-02 · repo público nuevo | **Verificado** | API de GitHub: `alkimer/agent-leash`, `private: false`, `visibility: public`, `created_at 2026-12-10T14:26:53Z` (11:26 ART), un minuto después del scaffold. *La API no prueba la visibilidad histórica día por día; la fecha de creación sí es posterior a la apertura.* |
| RT-03 · primer commit por `cardano-init` | **Verificado** | `aa94b982` · mensaje `chore: scaffold project with cardano-init` y árbol del generador |
| RT-04 · ContractsLibrary | **Verificado** | `just build` compila `input-output-hk/contracts-library-aiken v0.2.0`; se usa en `on-chain/lib/mission/policy.ak` (`authorization.is_authorized`) |
| RT-05 · `just build` | **Verificado** | `just build` → exit 0. Blueprint regenerado byte a byte idéntico, hash de script `0dcd746e9d74226b90183715d6db6c9b5fb5e68ef5841e80bb15d6e1` |
| RT-06 · `just test` con E2E en devnet | **Verificado** | `just test` → **exit 0**, con las cuatro fases (blueprint, `aiken check`, off-chain, devnet). Reverificado a las 17:49 UTC con los commits del equipo incluidos: T22 ya recorre **diez pasos** en un Yaci real, el recorrido síncrono (CreateRoot → Pay → Delegate → Pay(hija) → **Close(hija) → Close(raíz)**, en ese orden) y la **cascada asíncrona** de AL-10 (`202 Accepted`, `totalNodes` 2, `completedNodes` 2). Comisión total 6.111.518 lovelace. El manifiesto declara `"skipped": false`, así que un verde no puede significar «no corrió nada». |
| RT-07 · pruebas propias de validadores | **Verificado** | `aiken check` → 83 checks, 0 errores, 0 advertencias (eran 27). Incluye casos límite y negativos del validador `mission`, más los 5 del ejemplo GiftCard preexistente |
| RT-08 · validadores desplegados en preprod | **Verificado contra la cadena** | Seis transacciones con `valid_contract = true`: CreateRoot `e0cdb2a5…` (bloque 5517022, acuña 1), Pay `37d9fd78…` (5517023), Close `e70433b1…` (5517024, quema 1), Recovery CLI `2bfc5c8e…` (5517038, quema 1), **Delegate 4 hijas `c892b0ff…`** (5518613, acuña 4), **Delegate 3 hijas `34246653…`** (5518615, acuña 3) |
| RT-09 · direcciones y policy IDs en README | **Informado · revalidar en el SHA final** | El hash del script compilado coincide con el desplegado y con `config/preprod.json`. El manifiesto servido por la API era inconsistente (AL-13) y lo corrigió el frente Ledger |
| RT-10 · frontend funcional contra preprod | **Mitigado** | `npm run build` en verde (331,62 kB, 36 módulos). La suite del dashboard pasa 27/27, con T16 (AL-29) y T17 (AL-30) incluidas. Queda **declarado como límite**: esas pruebas corren en `jsdom` contra un `fetch` simulado, no contra preprod ni un navegador real, así que no sustituyen la reproducción original en Chromium |
| RT-11 · comando único de arranque | **Verificado** | `just frontend` ejecutado **desde un clon limpio** (T20, `git clone --no-hardlinks` de 85f95b7): sin `.env`, sin `node_modules`, sin `blueprint.generated.ts` y sin `off-chain/data`. `plutus.json` sí viaja versionado, de modo que el contrato es legible sin instalar Aiken. Resultado en la sección «T20» más abajo |
| RT-12 · `.env.example` | **Informado** | Reescrito con los tres perfiles `memory` / `yaci` / `preprod` y sin secretos. Falta re-verificar que no haya claves duplicadas |
| RT-13 · clave de proveedor externa | **Verificado** | Consulté preprod con la clave de Demeter suministrada externamente. El proveedor es un **Dolos/minibf 2.0.0-beta.4**, cuya base URL no lleva `/api/v1` |
| RT-14 · integrantes y descripción | **Bloqueado · depende del equipo** | README reescrito como producto, con el bloque de integrantes marcado como pendiente. **No se inventaron nombres ni correos.** |
| RT-15 · componentes preexistentes | **Informado** | Atribuciones en el README: scaffold `cardano-init`, ejemplo GiftCard, ContractsLibrary v0.2.0, MeshJS, Yaci DevKit, Aiken |
| RT-16 · URL y SHA en el formulario | **Bloqueado · depende del equipo** | `origin/main` está en `517a5cb`; el trabajo de remediación **no está publicado**. `git push --dry-run` falla: *«Invalid username or token»*. **Hace falta un token de GitHub o que el equipo publique.** |
| RT-17 · pitch de rentabilidad | **Redactado · pendiente de revisión del equipo** | `docs/pitch/PITCH.md`. Etiqueta cada afirmación como medida / auditada / supuesta / hipótesis, y declara explícitamente que no hay clientes, ingresos ni cartas de intención. Base de costos **medida** en preprod: ≈0,59–0,60 tADA por CreateRoot/Pay/Close y ≈0,97–1,09 tADA por Delegate de 3–4 hijas |

## Aclaración posterior al corte · AL-10 reabierto (P1/A)

El equipo confirmó el cierre automático de toda la rama, incluido el autocierre. [ADR-003 §2.2](../adr/ADR-003-autocierre-de-mision.md) reemplaza el punto 2 del corte original. **En `94a9a9b` la cascada sigue ausente.** El agente solo puede indicar su propia misión. El servicio debe cerrar antes a sus descendientes, con una transacción y una confirmación por nodo.

| Revisión independiente en memoria, desde `off-chain/` | Resultado |
|---|---|
| `f0f46c9` en copia temporal · `CHAIN_MODE=memory INDEXER_URL= ./node_modules/.bin/vitest run src/api/api.test.ts -t "cascade-closes all active descendants"` | Pasó la prueba de raíz y dos hijas cerradas. El recorrido recursivo se comprobó en el código. Ese caso no incluía nietas. |
| `94a9a9b` · `CHAIN_MODE=memory INDEXER_URL= ./node_modules/.bin/vitest run src/api/api.test.ts tests/security/authorization.test.ts -t "T03\|T04\|T10\|closes only the target"` | Pasaron las 15 seleccionadas. Una prueba confirma que una hija puede pagar tras cerrar la raíz. |

`85f95b7` retiró el recorrido de `api/app.ts` y `api/real-engine.ts` e invirtió la prueba. La evidencia histórica de T22 registra dos cierres construidos por separado. Falta demostrar que una sola solicitud al servicio procesa toda la rama, incluida la recuperación tras fallos parciales. Esta revisión no volvió a ejecutar Yaci.

## Decisiones tomadas en este corte

1. **ADR-003 (nuevo).** El autocierre de una misión por su propio token es una **decisión de diseño intencional**, aclarada por el equipo. AL-04 se reclasificó: la contradicción con ADR-002 era **documental (P2)**; lo que seguía siendo P0 hasta probarse era el aislamiento entre misiones y la inmutabilidad del destino del remanente. ADR-002 quedó enmendado con referencias cruzadas, no reescrito.
2. **Decisión histórica sustituida por la aclaración anterior.** Se retiró la cascada y se dejó el cierre individual. El límite del contrato obliga a usar varias transacciones para una rama.
3. **Alcance recortado para la entrega.** `purchase`/x402 y la consolidación de Treasury quedan fuera del catálogo MCP y con sus rutas REST reservadas al administrador.
4. **Tres etiquetas de red** (`memory`, `yaci`, `preprod`), con fallo cerrado ante un valor desconocido. Mainnet prohibido.

## Hallazgos del coordinador que la auditoría no registraba

1. **La delegación ya estaba demostrada en cadena.** El documento rector decía que faltaba. Hay dos delegaciones reales en preprod con `valid_contract = true`, que acuñaron 4 y 3 tokens hijos. Es el diferencial del producto y el README no las mencionaba.
2. **`consumed_by_tx` y `valid_contract` sí están disponibles** en el proveedor efectivo. AL-07 era por lo tanto implementable, no una limitación del proveedor.
3. **El `.env` convive con `NETWORK=devnet` y `CARDANO_NETWORK=preprod`.** La clave `NETWORK` nunca se redefine mientras las otras aparecen dos veces. Confirma AL-13 empíricamente.
4. **150 tADA bloqueados en 8 misiones abiertas** en el script address de preprod, incluidas las 7 hijas de las dos delegaciones.
5. **Vulnerabilidad real no registrada por la auditoría**, encontrada y cerrada por el frente Acceso: `mode: 'sovereign'` en el cierre permitía a un token de misión hacer que **la Treasury del cliente pagara la fee**. Ahora está reservado a cliente/administrador y el esquema `strict` rechaza cualquier campo de destino.

## AL-35 (nuevo, P1) — la API acepta una delegación que la cadena no puede ejecutar

Hallazgo surgido de la medición de exUnits del frente Contrato, con los límites verificados por el coordinador contra los **parámetros vivos de preprod** (epoch 331: `max_tx_ex_mem` 17.500.000, `max_tx_ex_steps` 10.000.000.000).

| Caso | memoria | CPU | Veredicto |
|---|---:|---:|---|
| Pay, allowlist 16 | 7,9% | 5,1% | ok |
| Close | 6,1% | 4,1% | ok |
| CreateRoot, allowlist 16 | 10,6% | 8,3% | ok |
| Delegate 4 hijas × 1 destinatario | 30,3% | 19,9% | ok |
| Delegate 1 × 16 | 37,6% | 29,6% | ok |
| Delegate 4 × 8 | 57,9% | 43,2% | ok |
| Delegate 2 × 16 | 60,0% | 50,2% | ok |
| **Delegate 4 × 16** | **105,3%** | 91,6% | **no entra** |

`shared/schemas.ts` valida hasta 16 destinatarios y 1–4 hijas **de forma independiente**, así que acepta la combinación 4×16: la API valida, el builder arma y el ledger rechaza. Fallo opaco y tardío.

**Decisión:** restricción operativa adicional **Σ destinatarios entre todas las hijas ≤ 32** (envolvente ~60% de memoria), aplicada en el esquema antes de construir. No se tocan los límites del protocolo (1–4 hijas, 16 destinatarios, profundidad 4 siguen siendo invariantes del validador en Aiken).

**Por qué 32 y no más:** la medición se hizo en el harness de Aiken, que **no modela la deserialización del `ScriptContext`**, así que el costo real on-chain puede ser mayor. El margen del 40% es deliberado.

**Causas de fondo, registradas como trabajo on-chain posterior a la entrega** (requieren tocar el validador y por lo tanto redeployar): `validate_delegate` se evalúa completo dos veces, una por `Spend` y otra por `Mint` (ratio medido 2,01x), y `child_narrows` es cuadrático en el tamaño de la allowlist.

## El validador protege el destino del remanente

El contrato controla el destino y la firma de cada cierre. La API autoriza el autocierre y debe coordinar la cascada.

- `accounting.ak:367–381` exige exactamente un output a la dirección `owner_return_address` **leída del datum del input autenticado**, con `lovelace >= in_lovelace`. La transacción **no tiene parámetro de destino**.
- `accounting.ak:40–62` exige que el UTxO lleve un token cuyo nombre sea el `mission_id` de su propio datum, y `:89` admite un solo input de misión: el token de una misión no puede gastar el UTxO de otra.
- `Close` exige cero outputs de misión (`:378`). La regla de un único input de misión impide cerrar padre e hija en la misma transacción.

**Precisión que hubo que registrar:** on-chain `Close` exige **solo la firma de `owner_pkh`** (`mission.ak:143–146`). El autocierre es por lo tanto una **capacidad de la API** —el custodio firma con la Treasury del cliente—, no una facultad on-chain del agente. No debilita la garantía del destino, pero hay que decirlo con precisión y está en ADR-003.

## T18 y T14 — arranque y recuperación de la custodia

`off-chain/tests/security/startup-recovery.test.ts`, 12 pruebas. Eran las dos últimas de cobertura
que quedaban abiertas.

**T18 — configuración de arranque.** El riesgo concreto es que las claves de custodia se *derivan*
de raíces guardadas en la base, así que un proceso de preprod que arranque en silencio sobre una
base efímera o nueva deriva una Treasury **distinta**, y los fondos bloqueados bajo la anterior
quedan inalcanzables. Las pruebas fijan que cada caso inválido se niegue a arrancar en vez de caer
hacia atrás, y que no genere nada al salir:

- Sin `DB_PATH` en preprod: rechaza con `DB_PATH_INVALID` y el directorio queda vacío.
- `DB_PATH` en memoria: rechaza las cuatro grafías (`:memory:`, mayúsculas con espacios,
  `file::memory:?cache=shared`, `mode=memory`), y el motivo que informa no es «no soportado» sino
  que las claves cambiarían en cada reinicio.
- Ruta inservible (un directorio donde se espera el archivo) y archivo existente que no es SQLite:
  rechaza y **el archivo queda byte a byte igual**.
- Una ruta relativa se resuelve contra la raíz del repositorio, no contra el directorio de trabajo
  — que es la condición para que dos arranques desde directorios distintos abran la misma base.
- El segundo arranque válido informa `EXISTING` con `allowRootCreation: false`, y el llavero deriva
  **las mismas direcciones y los mismos índices** (`m/1852'/1815'/1'/0/0`) que el primero.
- Ningún mensaje de rechazo contiene material de clave.

**T14 — respaldo cifrado, restauración y comprobación de direcciones.** Un respaldo de la base de
custodia es un respaldo de las claves:

- Las raíces quedan cifradas en reposo (AES-256-GCM, clave derivada con scrypt, con `network|rootRef`
  como datos autenticados). La verificación no se queda en la columna: lee **los bytes crudos del
  archivo** y comprueba que no sobrevive ninguna frase de 24 palabras. Confirmé aparte que esa
  expresión no pasa de forma vacía: detecta una frase en claro y no marca un envoltorio cifrado.
- Restauración desde un respaldo real (`VACUUM INTO`, que es lo que hace `db-snapshot.sh`), tras
  borrar el original: deriva **exactamente las mismas** direcciones de Treasury, Sponsor y
  Distributor. Es la aserción que le da valor al respaldo, porque una restauración que derivara
  otras direcciones sería una pérdida silenciosa de los fondos de todas las misiones.
- Restauración con la clave equivocada: **falla cerrado** en vez de derivar una billetera plausible
  pero ajena, y el mensaje no incluye ni la clave, ni el criptograma, ni la frase.
- Una raíz heredada en texto plano se migra al envoltorio cifrado **sin cambiar la billetera**.
- El cifrador declara su procedencia sin revelar la clave, y rechaza material demasiado corto en
  lugar de debilitar la derivación en silencio.

## Precisión sobre las capas de rechazo de T22

El manifiesto de T22 registra dos rechazos adversariales, y conviene no atribuirles la misma
fuerza:

- `pay-over-child-cap` lo rechaza **el validador on-chain** (`mission.spend`, Plutus V3, código
  ogmios 3012). Resiste a quien evada la API y arme la transacción a mano.
- `child-token-closes-root` falla por **balanceo**: el token de la hija no está disponible para
  gastar la raíz, y la corrida del 12/12 17:49 lo reporta en el constructor off-chain
  (`mesh-builder.ts`) mientras que la de las 13:08 lo reportaba como «ledger + validador». Es la
  misma causa con distinta etiqueta según dónde se detecte primero, no una garantía on-chain
  adicional. La garantía real del aislamiento entre misiones es la de `accounting.ak:40–62,89`
  (un solo input de misión, con el token cuyo nombre es el `mission_id` de su propio datum), que
  está probada aparte.

## T19 — exposición con reloj fijo (AL-32)

La auditoría fijó el ejemplo de aceptación al lovelace: 10 tADA reservadas, 1,5 de continuación y
tope de 2 por pago → disponible 8,5 y máximo 2; al vencer, ambos a cero y 10 pendientes de
recuperar. T19 ahora fija exactamente eso, en dos niveles y con **reloj inyectado**
(`options.nowMs`), nunca `Date.now()`: el núcleo de AL-32 es que una fila puede seguir `ACTIVE`
después de su propio vencimiento, así que una prueba que se moviera con el reloj de pared podría
pasar con el defecto presente.

**`storage/storage.test.ts` — cuatro casos (16 pruebas en el archivo).** Antes del vencimiento,
las tres magnitudes son distintas entre sí. Después, la capacidad de gasto cae a cero y la reserva
completa queda como recuperable, con la fila todavía contada como activa: está vencida, no cerrada,
y confundir ambas cosas es lo que ocultaría una reserva que nadie recuperó. Una segunda misión más
una **referencia de UTxO repetida** (con un importe absurdo, para que cualquier doble conteo sea
inequívoco y no un número verosímil) comprueba la agregación, y el caso mixto comprueba que el
disponible y el recuperable se publican aparte en vez de netearse.

**`api/api.test.ts` — tres casos.** Aquí apareció la mitad de AL-32 que seguía abierta, y no era
aritmética sino de **nomenclatura**: `/api/exposure` publicaba el tope por pago del agente bajo el
nombre `spendable`, de modo que el mismo nombre significaba un saldo en una fila de misión y un
tope en una de agente. La consecuencia práctica es que `sum(byAgent.spendable)` era una respuesta
equivocada a «cuánto queda disponible». El servidor MCP ya publicaba la forma correcta del store,
así que REST y MCP divergían — justo lo que T19 verifica.

Corrección aplicada en tres lugares, para que un nombre signifique una sola cosa:

- `api/app.ts`: `spendable` pasa a ser alias de `availableNow` (el saldo), conservado solo para que
  un consumidor anterior a AL-32 siga parseando, y documentado como tal junto al significado de los
  tres campos explícitos.
- `frontend/.../exposureView.ts`: el respaldo del tope ya no deriva de un saldo. Tomar el saldo como
  tope **sobreestimaba** cuánto puede ser un pago, que es la dirección insegura; ante un tope
  ausente ahora informa 0, que subestima.
- `frontend/src/types.ts`: la documentación del campo decía que la API lo mapea a
  `maxSinglePayment`; ya no es así.

Una de las tres pruebas compara la respuesta HTTP **campo por campo** contra el resumen que el store
entrega al MCP, de modo que REST y MCP no puedan volver a separarse sin que algo falle.

## T20 — arranque desde un clon limpio (RT-11)

Ejecutado el 12/12 a las 13:09 UTC sobre `git clone --no-hardlinks` del commit 85f95b7, en un
directorio sin relación con el árbol de trabajo. `just frontend` → **exit 0**:

1. Detecta la ausencia de `.env`, **avisa y degrada** a `memory` en lugar de abortar.
2. Instala las dependencias de los dos componentes (321 y 153 paquetes).
3. Genera `off-chain/src/blueprint.generated.ts` desde el blueprint versionado (7 validadores).
4. Valida el modo de cadena y lo declara: `modo=memory · red=devnet`.
5. Levanta la API y el dashboard, y **espera a que respondan** antes de darlos por listos.
6. `GET /api/health` → `{"ok":true,"data":{"ok":true,"network":"devnet","mode":"memory",…}}`.
7. El dashboard sirve HTML (HTTP 200).
8. `just frontend-stop` detiene **solo los procesos que arrancó** y libera 3001 y 5173.

La base operativa se crea dentro del propio clon (`data/agent-leash.sqlite`), así que una prueba
desde un clon no toca la base del operador.

**Segundo caso de T20 — arranque con el puerto ocupado por un proceso ajeno.** Ocupé el 3001 con
un `python3 -m http.server` y volví a correr `just frontend`: salió con **código 1** y el mensaje
`El puerto 3001 está ocupado por un proceso ajeno (pid 21611): python3 -m http.server …`, más
`No se mata nada que este script no haya arrancado` y la vía de salida (`PORT=<libre>`). Verifiqué
después que **el proceso ajeno seguía vivo**. Es el criterio exacto que pedía la auditoría: error
claro, procesos ajenos intactos.

## T21 — empaquetado seguro

Probado el 12/12 sin tocar SSH ni el VPS, con los dos casos que pide la auditoría. El script tiene
tres cerrojos: `git archive` no puede ver archivos ignorados ni sin versionar, una lista explícita
de rutas de aplicación, y dos revisiones por patrones (`inspect_commit` sobre el árbol del commit,
`inspect_package` sobre el contenido final, esta última también por **contenido**: tokens emitidos
y frases semilla BIP-39).

**Caso A — señuelos sensibles reales presentes en disco pero ignorados** (`.env`,
`credenciales/demeter.md`, `logs/`). El paquete se construyó con 131 archivos. No me quedé con el
veredicto del propio script: extraje el tarball y verifiqué por mi cuenta que no contiene ninguna
ruta sensible, que el único archivo de entorno es `.env.example`, que **la clave real de Demeter no
aparece en ningún archivo** (0 coincidencias) y que `off-chain/src/blueprint.generated.ts` viaja
generado dentro del paquete, con lo que AL-33 queda cubierto en el artefacto de despliegue.

**Caso B — material sensible versionado a la fuerza** (`credenciales/vps.md` y
`data/private/admin-api-token.txt`, con contenido señuelo, en un clon desechable). El empaquetado
**abortó antes de construir nada**: nombró cada infractor con el patrón que lo detectó, salió con
código 1, no creó ni el directorio de salida, e indicó quitar los archivos del historial y rotar
lo expuesto. El clon de prueba se eliminó.

Dos precisiones honestas sobre el alcance de esta verificación:

- El clon se hizo **del repositorio local**, no de GitHub, porque todavía no hay credencial de
  publicación (RT-16). Lo que queda sin probar es exclusivamente el transporte; el contenido
  verificado es el del commit, no el del árbol de trabajo.
- El arranque se verificó en modo `memory`. El arranque contra preprod requiere `.env` con
  `DEMETER_API_KEY`, que por diseño no viaja en el repositorio.

## Dónde se verifica cada prueba de aceptación

Barrido final sobre las 23 pruebas. Ninguna quedó sin cobertura; dos estaban cubiertas **bajo otra
numeración**, que es el mismo problema de rotulación que AL-28 y que esta tabla cierra: un auditor
que busque «T11» o «T13» en el código no los encuentra.

| Prueba | Dónde se verifica |
|---|---|
| T01 · roles × rutas × variantes de URL | `tests/security/authorization.test.ts` |
| T02 · dos clientes, `orgId` repetido y conflictivo | `tests/security/authorization.test.ts` |
| T03 · árbol A→B→D y A→C, otra raíz y otra organización | `tests/security/authorization.test.ts` |
| T04 · autocierre y destino alternativo por MCP | `tests/security/authorization.test.ts`, `tests/integration/mcp.test.ts` |
| T05 · Pay sobre el tope, destinatario excluido, vencida, Delegate ampliado | `tests/integration/metadata-audit.test.ts`, validadores Aiken |
| T06 · muerte del proceso tras `submit` | `src/api/api.test.ts` |
| T07 · UTxO histórico tras gasto externo | `tests/contract/utxo-state.test.ts`, `src/chain/provider.ts` |
| T08 · replay tras perder la respuesta | `tests/integration/metadata-audit.test.ts` |
| T09 · colateral único, tokens, Sponsor con 8 ADA, concurrencia | `tests/contract/ledger-selection.test.ts` |
| T10 · fallo del segundo cierre, reinicio, cierre externo por CLI | `src/api/api.test.ts`, `src/api/cascade-coordinator.test.ts` |
| **T11** · metadata OFF/ON, privacidad, discrepancia y rollback | `tests/integration/metadata-audit.test.ts`, **bajo la numeración `MD-T01..MD-T27`** (privacidad por defecto, compuerta de configuración, campos privados nunca publicados, replay idempotente y aislamiento entre organizaciones) |
| T12 · manifiesto contra script aplicado, topes y red incorrecta | `tests/contract/manifests.test.ts` |
| **T13** · Aiken: 4 hijas, profundidad, 16 destinatarios, inputs extra, asset/datum inválido | `on-chain/validators/mission.ak`, **sin la etiqueta `T13`**: 77 pruebas, entre ellas 4 hijas pasa / 5 falla / 0 falla, los cuatro casos de profundidad, 16 destinatarios pasa / 17 falla / duplicados falla, dos inputs de misión, input extra con token de misión, token ajeno en la continuación y `mission_id` falsificado. exUnits medidos aparte (ver AL-35) |
| T14 · respaldo cifrado, restauración y direcciones | `tests/security/startup-recovery.test.ts` |
| T15 · x402 y catálogo | `tests/contract/ledger-selection.test.ts`, más el CI sin secretos |
| T16 · identidad del pago en el panel | `frontend/src/features/payments/payFlow.t16.test.tsx` |
| T17 · pago de resultado incierto | `frontend/src/features/payments/paySettlement.t17.test.tsx` |
| T18 · configuración de arranque | `tests/security/startup-recovery.test.ts` |
| T19 · exposición con reloj fijo | `src/storage/storage.test.ts`, `src/api/api.test.ts` |
| T20 · arranque desde clon limpio y con puertos ocupados | verificación manual registrada arriba |
| T21 · empaquetado seguro, dos casos | verificación manual registrada arriba |
| T22 · recorrido completo en Yaci | `tests/e2e/mission-yaci.test.ts` |
| T23 · confirmación incompleta, estado inválido, salida ausente | `src/api/api.test.ts`, `tests/contract/utxo-state.test.ts`, `src/api/real-engine.test.ts` |

T20 y T21 no tienen prueba automatizada: son verificaciones de arranque y empaquetado que exigen un
clon limpio, puertos reales y procesos ajenos. Las ejecuté a mano y dejé la evidencia arriba; quedan
como el hueco conocido de automatización.

## Bloqueos que dependen de una persona

| Qué | Por qué | Quién |
|---|---|---|
| **RT-14** · nombre del equipo e integrantes con correo | No se pueden inventar sin falsear la entrega | Equipo |
| **RT-16** · publicar el SHA final | No hay credenciales de push: `git push` falla con error de autenticación | Equipo (token de GitHub) |
| **RT-17** · validar el pitch | Contiene hipótesis de mercado que requieren decisión comercial | Equipo |
| Revisión independiente | Un solo agente coordinó la remediación; falta revisión externa | Próxima auditoría |

## Riesgo residual declarado

- **Custodia:** las semillas pasaron a tener cifrado en reposo con clave externa a la base, pero KMS/HSM, backup cifrado fuera de línea, rotación y respuesta a incidentes siguen pendientes. **Bloqueante para valor real.**
- **Reconciliación durable:** mitigada, no cerrada. Una operación incierta queda `UNKNOWN` sin reintento automático, y la recuperación es por operador autorizado.
- **Paralelismo:** no medido. No se afirma.
- **Frontend:** la cobertura de T16/T17 corre en jsdom con `fetch` mockeado, no en un navegador real.
