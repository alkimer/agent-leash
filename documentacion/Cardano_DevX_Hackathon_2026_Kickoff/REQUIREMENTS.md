# Agent-Leash — Requisitos del pitch

**Equipo:** Neurentia  
**Evento:** Cardano DevX Hackathon 2026  
**Fecha de verificación:** 12 de diciembre de 2026  
**Propósito:** guía de preparación y revisión del pitch PDF y de su presentación oral.

## 1. Fuentes y alcance

- [Reglamento oficial — Cardano DevX Hackathon](https://alwaystrue.io/terms-hackathon), actualizado el 8 de diciembre de 2026. Secciones relevantes: 4 (How to Enter), 5 (Entry Conditions) y 6 (Judging).
- [Página oficial del evento](https://alwaystrue.io/hackathon), apartados How it runs, Judging y FAQ.
- [Cardano Developer Portal — Spending Control](https://developers.cardano.org/x402/#spending-control), referencia técnica de la propuesta Agent-Leash, no requisito del concurso.
- `BUSINESS_MODEL_v3.1.md`, referencia interna para cifras, supuestos y estrategia comercial; no auditada nuevamente para este documento.

Las dos primeras fuentes se consultaron el 12/12/2026. Ante discrepancias prevalece el reglamento oficial. Las recomendaciones de diseño y contenido que se presentan a continuación son decisiones internas propuestas, no exigencias de los organizadores.

## 2. Requisitos oficiales específicos del pitch

La sección 4 establece:

> Include a pitch for the project that shows its possible profitability.

| Aspecto | Exigencia oficial |
|---|---|
| Pitch del proyecto | Obligatorio. |
| Rentabilidad potencial | Debe quedar demostrada en el pitch. |
| Presentación oral | Si el equipo es convocado, debe presentar el proyecto en una videollamada grabada. |
| PDF | Los equipos no convocados deben subir el pitch en PDF a su repositorio, salvo que ya lo hayan incorporado al commit final. |
| Entrega anticipada | Se admite incluir el PDF en el commit final del 13 de diciembre. |
| Entrega posterior | El pitch PDF es la única modificación posterior al cierre que puede considerarse, conforme a la excepción del reglamento. |
| Duración de la llamada | Aproximadamente 20 minutos para proyecto y pitch, según la página del evento; no es la duración exigida del discurso comercial. |

No se especifican públicamente en las dos fuentes consultadas:

- Número mínimo o máximo de páginas.
- Orientación, dimensiones, plantilla, tipografía o diseño.
- Idioma obligatorio.
- Nombre exacto del PDF o carpeta del repositorio.
- Métricas financieras concretas, horizonte de proyección o ponderación de criterios.

El formulario final aún figuraba pendiente de publicación al consultar la página. Revisar sus instrucciones cuando esté disponible, así como las indicaciones adicionales enviadas a los equipos convocados.

## 3. Calendario de entrega

Horarios argentinos: ART (UTC−3).

| Evento | UTC | Argentina (ART) |
|---|---|---|
| Cierre de entrega del proyecto | 13/12/2026, 18:00 | 13/12/2026, 15:00 |
| Preselección | 14/12/2026 | 14/12/2026, horario no informado |
| Fase de negocios | 14–15/12/2026 | 14–15/12/2026 |
| Presentación de equipos convocados | 15/12/2026 | 15/12/2026, horario a comunicar |
| Límite del PDF para no convocados | 15/12/2026, 18:00 | 15/12/2026, 15:00 |

**Recomendación interna:** incorporar el PDF al repositorio antes del cierre del 13/12, siempre que ello no perjudique la finalización técnica. La fase de negocios es opcional para quienes ya incluyeron su pitch en el commit final; ello no exime de asistir a una presentación si son convocados.

## 4. Criterios oficiales de evaluación

La sección 6 define cinco criterios para el proyecto:

1. Ejecución técnica: arquitectura, calidad de código e ingeniería.
2. Innovación y aplicabilidad real.
3. Completitud.
4. Seguridad del protocolo.
5. Uso correcto de las herramientas designadas.

La rentabilidad potencial es un requisito adicional explícito de la sección 4, no un sexto criterio formal de la sección 6. No se publican ponderaciones numéricas en las fuentes consultadas.

## 5. Especificación recomendada del PDF para Agent-Leash

| Parámetro | Recomendación interna |
|---|---|
| Entregable | [Inglés](../../docs/PITCH_EN.pdf) · [Español](../../docs/PITCH_ES.pdf) |
| Idioma | Inglés |
| Extensión | 8 páginas (una diapositiva por página) |
| Proporción | Horizontal 16:9 |
| Diseño | Profesional, visual, legible, con identidad Neurentia / Agent-Leash |
| Lectura | Autocontenido; comprensible sin explicación oral |
| Documento complementario | `BUSINESS_MODEL.md` (versión vigente del modelo de negocio) |
| Material de apoyo | README, arquitectura, pruebas y enlaces verificables a preprod |

No es necesario convertir el plan de negocios íntegro en el pitch. El PDF debe sintetizar la propuesta, las evidencias y la lógica económica. Mantener textos breves, cifras legibles y fuentes enlazadas. Evitar claves privadas, tokens, credenciales y datos personales innecesarios.

## 6. Guion de ocho diapositivas

| # | Título sugerido (inglés) | Contenido mínimo recomendado |
|---:|---|---|
| 1 | Agent-Leash — Financial autonomy without losing control | Marca, equipo y propuesta de valor en una frase. La analogía con Mercado Pago puede aparecer como visión futura, claramente identificada. |
| 2 | The Problem | Caso de supermercado autónomo, presupuesto de ARS 100.000 y plazo. Riesgos de errores, prompt injection y pérdida de control financiero. |
| 3 | Our Solution | Infraestructura de gobernanza financiera independiente del modelo y harness. Presupuestos por misión, límites de pago, destinatarios permitidos, delegación restrictiva, plazos y remanentes. |
| 4 | Why Cardano? | Spending Control, referencia al Developer Portal y valor de imponer restricciones on-chain. Diferenciación y complementariedad conceptual con alternativas existentes; no afirmar integración o exclusividad sin pruebas. |
| 5 | Working MVP & Security | Arquitectura on-chain/off-chain, MCP/API, uso de cardano-init y ContractsLibrary, pruebas y evidencia preprod. Explicitar modelo custodial, límites y estado real de implementación. |
| 6 | Market & Business Model | B2B inicial; B2C y B2B2C como oportunidades. SaaS, suministro opcional de ADA y servicios empresariales. Demanda todavía no validada. |
| 7 | Path to Profitability | Escenarios financieros, ingresos, costos, margen y punto de equilibrio. Supuestos transparentes y escenario sin suministro de ADA. |
| 8 | Team, Roadmap & Vision | Dos ingenieros y metodología de desarrollo con agentes de IA bajo responsabilidad humana. Próximos pasos hacia producción y visión futura de infraestructura comercial y financiera para agentes. |

### 6.1 Correspondencia con la evaluación

| Criterio o requisito | Diapositivas principales |
|---|---|
| Ejecución técnica | 3, 5 |
| Innovación y aplicabilidad | 2, 3, 4, 6 |
| Completitud | 5 |
| Seguridad | 3, 5 |
| Herramientas designadas | 5 |
| Rentabilidad potencial | 6, 7 |

Esta correspondencia es una guía de cobertura, no una rúbrica oficial ni una ponderación de puntajes.

## 7. Requisitos internos de la diapositiva financiera

El requisito oficial es mostrar rentabilidad potencial. Para satisfacerlo de forma convincente, la diapositiva 7 debería incluir:

- Suscripción mensual por organización, en USD, identificada como precio hipotético si no ha sido validado.
- Costos fijos y variables: infraestructura, soporte, seguridad, cumplimiento y costos asociados a la operatoria de ADA, según corresponda.
- Recargo por suministro opcional de ADA, diferenciando recargo sobre costo de margen bruto sobre ventas (un recargo del 20% equivale a un margen bruto del 16,67%, antes de otros costos).
- Margen de contribución por cliente y punto de equilibrio mensual.
- Escenario conservador que contemple la posibilidad de que los clientes adquieran ADA externamente y no utilicen el suministro de Agent-Leash.
- Separación entre ingresos propios, fondos de clientes y fees de red.
- Identificación explícita de hipótesis, simulaciones y ausencia de validación comercial donde corresponda.

Fórmula orientativa: `clientes de equilibrio = ceil(costos fijos mensuales / margen de contribución mensual promedio por cliente)`, siempre que el margen sea positivo.

Utilizar las cifras y los supuestos de la versión vigente del modelo de negocio, comprobando su consistencia antes de publicar el PDF. No inventar precios, clientes, márgenes ni evidencia de ventas. No contabilizar fondos custodiados como ingresos ni proyectar ingresos de seguros, crédito, factoring o auditorías futuras dentro del negocio inicial.

## 8. Mensajes estratégicos que deben quedar claros

- Agent-Leash no es una plataforma de IA: controla la autoridad financiera de agentes externos, independientemente de su modelo y harness compatibles.
- La inteligencia de un agente puede ser probabilística; sus límites financieros deben ser determinísticos.
- El valor directo es la gobernanza financiera y la contención del daño dentro de las garantías reales del protocolo. El ahorro en compras, la negociación y la logística dependen de los agentes y las integraciones externas.
- El supermercado autónomo es un caso de uso ilustrativo, no una integración comercial demostrada.
- La referencia Spending Control respalda la pertinencia tecnológica, no la originalidad mundial, la demanda validada ni un aval institucional al proyecto.
- La visión de un equivalente a Mercado Pago para agentes autónomos es una analogía aspiracional, sin vinculación comercial con dicha empresa.
- Red de proveedores auditados, análisis de riesgo con ML, seguros y financiación por terceros pertenecen a la visión futura. No forman parte del MVP ni de sus proyecciones iniciales.
- No utilizar fondos Treasury o Sponsor de clientes para conceder préstamos.
- SQLite es una decisión del MVP; PostgreSQL es una alternativa de producción, no una migración completada. La persistencia y la integridad siguen siendo exigencias actuales.

## 9. Checklist técnico de respaldo (requisitos oficiales de entrega)

Estos puntos corresponden al proyecto y su repositorio, no necesariamente a contenido obligatorio de cada diapositiva. El listado no certifica que Agent-Leash ya los cumpla.

- [ ] Proyecto nuevo, iniciado dentro del período habilitado.
- [ ] Repositorio GitHub público desde su creación y creado después del inicio del hackathon.
- [ ] Registro individual de integrantes y formulario de kickoff presentado en plazo.
- [ ] Primer commit generado con `cardano-init`; utilización de `ContractsLibrary`.
- [ ] README con integrantes y descripción del proyecto.
- [ ] `just build` y `just test` exitosos, incluidos E2E de devnet y pruebas de validadores propias.
- [ ] Validadores desplegados en preprod; direcciones e IDs de políticas documentados en README.
- [ ] Frontend sobre preprod ejecutable mediante un comando documentado.
- [ ] `.env.example` y soporte de clave externa de proveedor preprod.
- [ ] Componentes preexistentes y de código abierto identificados; funcionalidad nueva distinguida.
- [ ] Formulario final con URL del repositorio, SHA final y, opcionalmente, URL del frontend alojado.
- [ ] Pitch que muestra rentabilidad potencial, entregado según corresponda.
- [ ] Ausencia de instrucciones destinadas a manipular evaluaciones automatizadas o humanas (motivo de descalificación según sección 5).

Solo se evalúa el SHA declarado, con la excepción del PDF posterior en las condiciones reglamentarias. No afirmar que las pruebas pasan ni que la seguridad está garantizada sin evidencia correspondiente al estado entregado.

## 10. Checklist de aceptación del pitch PDF (interno)

- [ ] Se entiende el problema, la solución y el comprador objetivo sin explicación oral.
- [ ] Se explica por qué Cardano resulta pertinente.
- [ ] Las capacidades demostradas están separadas de las futuras.
- [ ] Las afirmaciones técnicas están respaldadas por el repositorio, resultados de pruebas o transacciones verificables.
- [ ] Se explicitan las limitaciones de custodia y seguridad; no se promete seguridad absoluta.
- [ ] La rentabilidad potencial se demuestra con números coherentes y supuestos visibles.
- [ ] Las cifras coinciden con el modelo de negocio vigente.
- [ ] Los enlaces y fuentes son funcionales, el PDF abre correctamente y su texto es legible.
- [ ] No se incluyen secretos ni instrucciones dirigidas a evaluadores automatizados.
- [ ] Se revisaron las instrucciones del formulario final y, si corresponde, de la convocatoria oral.
- [ ] Se confirmó la entrega del PDF por la vía y dentro del plazo aplicable.

## 11. Presentación oral recomendada

Preparar una exposición comercial de aproximadamente 4–5 minutos, una demostración breve del MVP y material técnico de apoyo. Reservar tiempo para preguntas dentro de la llamada de unos 20 minutos. La distribución es una propuesta interna: no existe un cronograma obligatorio por segmento en las fuentes consultadas.

Priorizar una demostración verificable de una operación autorizada y del rechazo de una operación que exceda una restricción, si ambas están efectivamente disponibles y probadas. Llevar evidencia alternativa de transacciones y pruebas ante fallos de conectividad.

**Criterio final:** el pitch debe demostrar una oportunidad de negocio realista, un producto técnicamente verificable y un camino hacia rentabilidad que no dependa de promesas sobre funcionalidades todavía inexistentes.
