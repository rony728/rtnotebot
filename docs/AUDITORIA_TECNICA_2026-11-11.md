# Informe de auditoría técnica — RTNote

**Fecha:** 11 de noviembre de 2026
**Repositorio auditado:** `/home/rony/rtnotebot`
**Rama / commit:** `main` — `dca99243fe778345fc04bea5268a894d102b062b`
**Backend desplegado:** `/var/www/rtnote/backend`
**Alcance:** revisión estática de arquitectura y código, comparación clon/producción, comprobaciones de sintaxis, pruebas automatizadas, dependencias y disponibilidad del endpoint.
**Restricción aplicada:** auditoría de solo lectura sobre código y configuración de producción. No se modificó código, base de datos, PM2, túneles ni credenciales.

---

## 1. Resumen ejecutivo

RTNote presenta una arquitectura pequeña y coherente para una PWA de recordatorios con backend Node.js/Express, PostgreSQL y notificaciones por Telegram. Las funciones principales están implementadas y el backend de producción coincide con el código del repositorio clonado.

**Resultado de validación:**
- 17/17 pruebas automatizadas aprobadas.
- Sintaxis correcta en todos los archivos JavaScript del backend y frontend.
- `npm audit`: 0 vulnerabilidades reportadas, incluyendo dependencias de desarrollo.
- Endpoint local de producción `/api/health`: HTTP 200; PostgreSQL responde como `up`.
- PM2: `rtnote-api` online, Node.js 24.11.0, modo fork, 1 reinicio registrado.
- El repositorio clonado permanece limpio; no se hicieron cambios de código.

**Hallazgo prioritario:** existe un archivo `/var/www/rtnote/backend/.env.bak` con permisos `664` (`-rw-rw-r--`). Por su nombre y ubicación debe tratarse como un posible respaldo de secretos. Es legible por cualquier usuario local y no cumple el principio de mínimo privilegio. No se inspeccionó su contenido.

## 2. Arquitectura y estructura

### Backend
- Node.js 24 / Express 4.
- PostgreSQL mediante `pg` y pool de hasta 10 conexiones.
- JWT HS256 con issuer, expiración y verificación explícita del algoritmo.
- bcryptjs con 12 rondas.
- Telegram Bot API mediante `fetch` nativo y timeout de 10 segundos.
- Scheduler `node-cron`, con reclamo atómico de registros mediante `FOR UPDATE SKIP LOCKED` y lease `locked_until`.
- Controladores separados para autenticación y recordatorios; middleware de autenticación y manejo de errores; utilidades de fecha/hora.

### Frontend / PWA
- HTML, CSS y JavaScript sin framework ni proceso de compilación.
- Cliente API centralizado y módulo de sesión.
- Manifest e iconos de 192/512 px y SVG.
- Service worker con precache, navegación Network-First y recursos estáticos Stale-While-Revalidate.
- API excluida de caché; GitHub Actions publica la carpeta `frontend/` en GitHub Pages.

### Datos
- Tablas principales: `users` y `reminders`.
- Índice único de username sin distinguir mayúsculas/minúsculas.
- Índices parciales para recordatorios pendientes y preavisos.
- Fechas almacenadas como `TIMESTAMPTZ`; zona de negocio configurable, por defecto `America/Tegucigalpa`.

## 3. Comparación con producción

El backend clonado y `/var/www/rtnote/backend` tienen los mismos archivos de aplicación y configuración versionada. La comparación recursiva no detectó diferencias de contenido excluyendo dependencias, logs y archivos de entorno.

Diferencias observadas:
- Producción contiene `.env.bak`; el clon no.
- El archivo de respaldo no forma parte del repositorio Git.
- No se leyó ni copió ningún archivo de secretos.

Estado operativo:
- PM2 mantiene `rtnote-api` online desde `/var/www/rtnote/backend/src/index.js`.
- Puerto local validado: 3006.
- `GET http://127.0.0.1:3006/api/health` devolvió `{"status":"ok","db":"up"}`.
- El servicio usa Node.js 24.11.0 y entorno `production`.

## 4. Funcionalidades

### Implementadas y verificadas por inspección
- Registro e inicio de sesión.
- Hash de contraseñas, JWT y rutas protegidas.
- Protección del registro una vez creado el primer usuario.
- Perfil y vinculación/desvinculación de Telegram.
- Consulta de estado del bot y envío de mensaje de prueba.
- CRUD de recordatorios, cancelación y eliminación permanente.
- Listado por próximos e historial, filtros y paginación.
- Interpretación de fechas locales de Honduras y salida UTC/local.
- Envío de recordatorios vencidos a Telegram.
- Preavisos de 30 y 15 minutos.
- Reintentos con backoff para errores transitorios; fallos permanentes registrados.
- PWA instalable y despliegue automatizado del frontend.

### Parcialmente cubiertas / por fortalecer
- Pruebas automatizadas: existen pruebas unitarias de fecha/hora, plantillas Telegram, backoff y autenticación, pero no pruebas de integración HTTP, PostgreSQL real, scheduler completo ni ciclo de entrega a Telegram.
- Observabilidad: hay logs y health check, pero no métricas persistentes de latencia, tasa de errores, cola de pendientes o entregas fallidas.
- Experiencia sin conexión: se cachean archivos estáticos, pero las operaciones de API son Network-Only; no existe cola offline ni sincronización diferida.
- Seguridad de sesión: la sesión persiste en el navegador usando localStorage.
- Documentación operativa: hay instrucciones que no reflejan del todo el entorno actual.

### No implementadas / no evidenciadas
- Notificaciones push del navegador o notificaciones nativas independientes de Telegram.
- Cola de operaciones offline con reconciliación.
- Pruebas end-to-end automatizadas.
- Pipeline CI que ejecute pruebas y auditoría de dependencias antes de publicar.
- Política de migraciones versionadas separadas del esquema idempotente actual.

## 5. Hallazgos de seguridad y riesgos

### CRÍTICO — Respaldo de entorno con permisos demasiado abiertos
Archivo: `/var/www/rtnote/backend/.env.bak`
Permisos observados: `664` (`-rw-rw-r--`), propietario `rony:rony`.

Un archivo de respaldo de entorno puede contener contraseña de PostgreSQL, JWT secret y token de Telegram. Con permisos 664, otros usuarios locales pueden leerlo.

**Acciones recomendadas:**
1. Cambiar permisos a `600` y confirmar propietario correcto.
2. Verificar de forma controlada si contiene secretos activos; no publicar ni copiar su contenido.
3. Si contiene credenciales vigentes y pudo ser accesible por usuarios no confiables, rotar JWT secret, contraseña de base de datos y token de Telegram según el impacto, coordinando reinicio controlado del servicio.
4. Evitar conservar respaldos de entorno sin cifrado y con permisos amplios.

### ALTO — JWT almacenado en localStorage
El token de acceso es accesible para cualquier JavaScript que se ejecute en el mismo origen. Aunque los campos dinámicos revisados se escapan antes de insertarse en HTML, una futura vulnerabilidad XSS podría exponer sesiones.

**Recomendación:** evaluar migración a cookies `HttpOnly; Secure; SameSite` con estrategia CSRF y CORS explícita. Requiere diseño coordinado entre GitHub Pages y API; no es un cambio aislado.

### ALTO — Validación TLS de PostgreSQL desactivada cuando SSL está habilitado
En `backend/src/config/db.js`, la opción SSL usa `rejectUnauthorized: false`. Esto cifra el canal, pero no verifica correctamente la identidad del servidor PostgreSQL.

**Recomendación:** si se usa PostgreSQL remoto con SSL, validar CA/certificado y activar `rejectUnauthorized: true`. Si la base permanece en localhost y SSL está deshabilitado, este riesgo no afecta la conexión local actual.

### MEDIO — Condición de carrera en el registro inicial
El middleware y el controlador comprueban por separado si existe algún usuario. Dos solicitudes concurrentes durante el bootstrap podrían observar la tabla vacía y ambas intentar registrarse. La unicidad del username evita duplicados de nombre, pero no garantiza que solo una cuenta se cree durante el bootstrap.

**Recomendación:** serializar el bootstrap en una transacción con bloqueo asesor de PostgreSQL o una restricción de inicialización equivalente. Añadir prueba concurrente.

### MEDIO — Limitación de solicitudes dependiente de memoria
Los limitadores de login/registro y prueba Telegram usan almacenamiento en memoria. Los contadores se reinician al reiniciar el proceso y no se comparten entre varias instancias.

**Recomendación:** mantenerlo para despliegue de una sola instancia si el riesgo es aceptable; usar un almacén compartido (por ejemplo Redis) si se escala o se necesita persistencia.

### MEDIO — Validación de tipos en actualización
En los controladores, los flags booleanos se convierten con `Boolean(valor)`. Un cliente que envíe la cadena `"false"` puede activar el flag porque una cadena no vacía es truthy.

**Recomendación:** rechazar tipos distintos de booleanos reales para `notify_30m_before` y `notify_15m_before`, y añadir pruebas de payload inválido.

### BAJO — Limpieza de caché del Service Worker
En activación, el service worker elimina todas las cachés del origen cuyo nombre no coincida con el suyo. Si se alojan otras aplicaciones bajo el mismo origen, podría borrar cachés ajenas.

**Recomendación:** eliminar únicamente cachés con prefijo `rtnote-`.

## 6. Pruebas y dependencias

### Pruebas
- `npm test`: 17 aprobadas, 0 fallidas.
- `node --check` sobre todos los JS del backend: correcto.
- `node --check` sobre JS del frontend y service worker: correcto.
- `npm audit`: 0 vulnerabilidades reportadas.

La cobertura actual es un conjunto de pruebas unitarias. No debe interpretarse como certificación funcional de todos los endpoints ni del envío real de mensajes.

### Dependencias
Versiones instaladas en el clon:
- Express 4.22.3
- pg 8.23.1
- jsonwebtoken 9.0.3
- bcryptjs 2.4.3
- express-rate-limit 7.5.1
- helmet 8.3.0
- node-cron 4.6.0
- dotenv 16.6.1
- nodemon 3.1.14

No se detectaron vulnerabilidades con el estado actual del lockfile. Hay versiones mayores disponibles para algunas dependencias (bcryptjs 3, dotenv 18, express 5 y express-rate-limit 8). No recomiendo actualizarlas todas en bloque: hacerlo en ramas separadas, con pruebas y revisión de compatibilidad, especialmente Express 4 a 5.

Oportunidades:
- Añadir ESLint y formato consistente.
- Añadir pruebas de integración con PostgreSQL de pruebas.
- Añadir pruebas de concurrencia y scheduler con reloj simulado.
- Automatizar `npm ci`, `npm test` y `npm audit` en GitHub Actions.
- Revisar periódicamente dependencias directas y transitivas.

## 7. Mejoras recomendadas para frontend, PWA y Telegram

### Frontend
1. Validación de tipos en el cliente y servidor.
2. Mejorar manejo de expiración de sesión y estados de conectividad.
3. Incorporar paginación real del historial si el volumen de registros crece.
4. Evitar que el frontend dependa de HTML interpolado cuando pueda usar `textContent` y nodos DOM para contenido dinámico.

### PWA
1. Restringir limpieza de caché al prefijo RTNote.
2. Añadir estrategia de versionado de caché coordinada con releases.
3. Mostrar claramente estado offline y errores de sincronización.
4. Como etapa futura, evaluar cola offline; requiere resolver conflictos y caducidad de JWT.
5. Validar instalación y actualización del service worker en Android y escritorio.

### Telegram y scheduler
1. Registrar métricas por tipo de notificación: pendiente, enviada, reintento y fallida.
2. Añadir pruebas de concurrencia para varios workers y expiración de lease.
3. Probar explícitamente casos 429, timeout, 5xx, bot bloqueado y chat inválido.
4. Revisar y documentar la política de reintentos de preavisos; actualmente los errores transitorios usan reintentos cortos mientras la ventana del preaviso siga abierta.
5. Añadir una vista o endpoint administrativo de salud del scheduler, sin exponer datos sensibles.

## 8. Documentación y mantenimiento

- README describe correctamente la arquitectura general, pero parte de la estructura mostrada es anterior a los controladores y servicios actuales.
- README indica Node 18+ en un apartado, mientras `package.json` exige Node 20+.
- La guía de despliegue conserva rutas locales `file:///c:/Users/...` que no son útiles para otros operadores.
- La guía recomienda ejecutar `schema.sql` en cada actualización; conviene formalizar migraciones numeradas y revisar cada cambio de esquema.
- El puerto documentado por defecto es 3000, mientras la instancia desplegada usa 3006. Documentar explícitamente la diferencia por entorno.

## 9. Plan de desarrollo priorizado

| Prioridad | Trabajo | Motivo |
|---|---|---|
| P0 | Restringir permisos de `.env.bak` a 600 y evaluar exposición de secretos | Posible exposición de credenciales en el servidor |
| P1 | Corregir bootstrap concurrente del primer usuario | Evitar registro inicial duplicado/no controlado |
| P1 | Validar estrictamente flags booleanos y demás tipos de entrada | Integridad de datos y comportamiento predecible |
| P1 | Definir almacenamiento seguro de sesión y mitigación XSS | Reducir impacto de robo de JWT |
| P1 | Corregir verificación TLS si PostgreSQL remoto usa SSL | Evitar confiar en certificados no verificados |
| P2 | Añadir pruebas de integración, concurrencia y scheduler | Cubrir flujos críticos que hoy no se prueban |
| P2 | CI con pruebas, sintaxis y npm audit | Detectar regresiones antes de desplegar |
| P2 | Mejorar métricas y diagnóstico de Telegram/scheduler | Reducir tiempo de diagnóstico |
| P3 | Mejoras PWA offline, caché y sincronización | Mejor experiencia de uso |
| P3 | Actualizar documentación y evaluar upgrades de dependencias | Mantenibilidad y reducción de deuda técnica |

## 10. Archivos y cambios realizados

- Informe creado en el repositorio clonado: `AUDITORIA_TECNICA.md`.
- No se modificó ningún archivo fuente ni configuración de producción.
- No se reinició ni recargó PM2.
- No se modificó PostgreSQL ni se enviaron mensajes a Telegram.
- El repositorio fuente debe permanecer sin cambios salvo el informe nuevo.

**Conclusión:** RTNote está funcional y el clon representa fielmente el backend desplegado. Las pruebas actuales y la salud operativa son satisfactorias. Antes de añadir funcionalidades, la prioridad debe ser asegurar el respaldo de entorno con permisos abiertos, cerrar la condición de carrera del bootstrap y ampliar las pruebas de integración.
