# Guía de despliegue

[English](DEPLOY.en.md) · [中文](DEPLOY.md) · **Español**

No hace falta programar: todo se hace en el navegador, lleva unos 15 minutos y usa solo planes gratuitos.

Necesitas una cuenta de [Cloudflare](https://dash.cloudflare.com/sign-up) (gratis). Para las estadísticas detalladas de jugadores y el xG también necesitas una cuenta de GitHub (paso 4).

> Cloudflare cambia a veces los nombres de los menús del panel. Si no encuentras uno, usa el buscador de la parte superior del panel.

## Paso 1: Crear la base de datos

1. En el panel de Cloudflare, abre **Storage & Databases → D1 SQL Database**.
2. Pulsa **Create database**, llámala `purefootball` (sirve cualquier nombre) y créala.

No hace falta crear tablas. El Worker las crea la primera vez que se ejecuta.

## Paso 2: Crear el Worker y pegar el código

1. Abre **Workers & Pages**, pulsa **Create → Worker**, elige la plantilla Hello World, ponle un nombre (formará parte de la URL, por ejemplo `purefootball`) y despliégalo.
2. Pulsa **Edit code**. Borra el código de ejemplo y pega todo el contenido de [`dist/worker.js`](../dist/worker.js) de este repositorio (abre el archivo en GitHub y usa el botón de copiar de la esquina superior derecha). Pulsa **Deploy**.

## Paso 3: Conectar la base de datos y activar la programación

Vuelve a la página del Worker y abre **Settings**:

1. **Bindings → Add → D1 database**: el nombre de la variable tiene que ser `DB`; elige la base de datos del paso 1.
2. **Triggers → Cron Triggers → Add**: escribe `* * * * *` (cada minuto).

Listo. Abre la URL del Worker (`https://<nombre>.<tu-subdominio>.workers.dev`); los partidos y resultados aparecen en pocos minutos.

**Los datos se completan poco a poco.** Los detalles de los partidos de la temporada actual tardan unas horas. Las temporadas anteriores se importan despacio, un poco cada minuto, para no pasar del plan gratuito de D1 (100.000 filas escritas al día), así que tardan unos días. El progreso se ve en `/api/status`.

## Paso 4 (opcional): Estadísticas detalladas de jugadores y xG

Sin este paso la web funciona igual, pero los datos detallados como el xG, los pases o las entradas quedan vacíos, y las funciones que dependen de ellos (rankings de xG, radares de jugadores, análisis de funciones, táctica…) muestran "Sin datos".

**Por qué hace falta:** estos datos vienen de otra API de ESPN que rechaza las peticiones desde los servidores de Cloudflare pero acepta las de GitHub. Así que una tarea de GitHub Actions obtiene los datos cada hora y se los pasa a tu Worker. GitHub Actions es gratis en repositorios públicos.

### 4.1 Crear una clave de relleno

Genera una cadena aleatoria de 20 caracteres o más. Por ejemplo, pulsa F12 en el navegador para abrir la consola, escribe `crypto.randomUUID()`, pulsa Intro y copia el resultado (sin comillas). Pegarás el mismo valor en dos sitios; después no hace falta recordarlo.

### 4.2 Dar la clave al Worker

En el Worker, abre **Settings → Variables and Secrets → Add**: tipo **Secret**, nombre `FILL_KEY`, valor = la cadena del paso 4.1. Guarda y despliega.

### 4.3 Hacer un fork de este repositorio y configurarlo

1. Pulsa **Fork** arriba a la derecha de este repositorio para copiarlo a tu cuenta de GitHub.
2. En tu fork, abre **Settings → Secrets and variables → Actions**:
   - Pestaña **Secrets** → New repository secret: nombre `FILL_KEY`, el mismo valor que en 4.1.
   - Pestaña **Variables** → New repository variable: nombre `SITE`, valor = la URL de tu web, por ejemplo `https://purefootball.xxx.workers.dev` (sin `/` al final).
3. Abre la pestaña **Actions**. En los forks las Actions vienen desactivadas; pulsa el botón verde para activarlas.
4. Elige **fill** a la izquierda y pulsa **Run workflow**. Cuando termine, abre la ejecución: si la última línea del registro empieza por `完成：` ("hecho"), funciona.

### 4.4 Ejecutarlo cada hora

Elige una opción:

- **Sencilla:** edita `.github/workflows/fill.yml` y quita el `#` delante de las líneas `schedule` y `cron`. Inconveniente: las tareas programadas de GitHub suelen ir con retraso y a veces se saltan una hora.
- **Más fiable (recomendada):** que el Worker pida a GitHub que la ejecute cada hora.
  1. En GitHub, crea un [token de acceso personal de grano fino](https://github.com/settings/personal-access-tokens/new): Repository access → **Only select repositories** → tu fork; Permissions → Repository permissions → **Actions: Read and write**. Copia el token.
  2. En **Settings → Variables and Secrets** del Worker, añade:
     - Secret `GH_DISPATCH_TOKEN` = el token;
     - Variable de texto `GH_FILL_REPO` = `tu-usuario-de-github/nombre-del-repo`.
  3. Hacia el minuto 23 de cada hora (UTC) el Worker lanza la tarea. En `/api/status`, `ghDispatch.status` = `204` significa que ha funcionado.

## Notas para usuarios en China continental

**Las direcciones `workers.dev` a menudo no funcionan desde China continental.** La dirección gratuita `xxx.workers.dev` que da Cloudflare está bloqueada en la mayoría de las redes de China continental (envenenamiento de DNS o sin conexión). Para que la gente allí pueda abrir la web sin VPN, asigna al Worker un dominio propio.

**Usar un dominio propio**

1. **Compra un dominio.** Uno normal cuesta unos 10 US$ al año (`.com`, unos 10–12 US$; `.xyz`, `.top` y similares suelen costar menos de 2 US$ el primer año, pero la renovación es más cara). Puedes comprarlo en el registrador de Cloudflare (a precio de coste) o en cualquier otro. Los registradores chinos, como Alibaba Cloud o Tencent Cloud, piden una verificación de identidad del dominio; no es lo mismo que el registro ICP.
2. **Deja que Cloudflare gestione el dominio.** En el panel de Cloudflare pulsa **Add a domain**, elige el plan gratuito y cambia los servidores de nombres (nameservers) del dominio por los dos que te da Cloudflare, en el registrador donde lo compraste. Tarda de minutos a unas horas. Si compraste el dominio en Cloudflare, sáltate este paso.
3. **Asigna el dominio al Worker.** Abre el Worker → **Settings → Domains & Routes → Add → Custom domain**, escribe un subdominio como `futbol.tudominio.com` y guarda. Cloudflare configura el DNS y el certificado HTTPS; la nueva dirección funciona en unos minutos.
4. Cambia la variable `SITE` de GitHub del paso 4 por la nueva dirección.

**No hace falta registro ICP (备案).** El registro ICP solo se aplica a webs alojadas en servidores de China continental. El plan gratuito de Cloudflare sirve desde fuera, así que el registro ni hace falta ni es posible.

**A tener en cuenta**

- Con un dominio propio la web abre, pero la velocidad no está garantizada. El tráfico del plan gratuito pasa por Hong Kong, Japón o EE. UU., así que por la noche puede ir lento y algunas redes a veces no conectan. Para una aceleración fiable dentro de China hace falta la China Network de Cloudflare (con JD Cloud), que exige el plan Enterprise y el registro ICP; normalmente no compensa para un proyecto personal.
- El panel de Cloudflare (`dash.cloudflare.com`) puede tardar en cargar o quedarse colgado desde China continental. Ten paciencia o prueba con otra red.
- Los escudos de los equipos y los enlaces a noticias de ESPN vienen de los servidores de ESPN y puede que no carguen en China continental; el resto de los datos no se ve afectado.

## Actualizar

Coge el `dist/worker.js` más reciente de este repositorio y pégalo en el editor como en el paso 2. Las tablas y columnas nuevas se añaden solas; los datos existentes se conservan.

## Desplegar desde la línea de comandos

```bash
cp wrangler.toml.example wrangler.toml   # pon el ID de tu base de datos D1
npx wrangler secret put FILL_KEY          # opcional
npm run deploy                            # = node build.mjs && wrangler deploy
```

## Modificar el código

El código fuente está en `src/`, dividido por funciones; `src/app.html` es todo el front end. Después de editar, ejecuta `node build.mjs` (Node.js 18+, sin dependencias) para unirlo en `dist/worker.js`. No edites `dist/worker.js` directamente; la siguiente construcción lo sobrescribe.

Para cambiar un texto en español, busca el texto en inglés en el objeto `ES` de `src/app.html`.

## Problemas frecuentes

- **Página en blanco o error `no such table`:** falta la conexión con la base de datos del paso 3, o el nombre de la variable no es `DB`.
- **Nunca aparecen resultados:** revisa el cron del paso 3. En **Logs** del Worker debería verse una ejecución cada minuto.
- **El registro de la tarea de relleno dice 403:** ESPN también ha empezado a rechazar los servidores de GitHub. De momento no hay solución; el resto de la web no se ve afectado.
- **Límites del plan gratuito:** el plan gratuito de D1 permite 100.000 filas escritas y 5 millones de filas leídas al día. El uso normal queda muy por debajo, aunque despliegues muchas veces en un día.
