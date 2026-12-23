# Pure Football 纯净球讯

[English](README.en.md) · [中文](README.md) · **Español**

Una web de estadísticas de fútbol **sin anuncios**, pensada para el móvil: previas y predicciones antes del partido, datos y análisis después. Cubre la Premier League, LaLiga, la Bundesliga, la Serie A y la Ligue 1, además de la Champions League, la Europa League y la Conference League. Interfaz en chino, inglés y español.

Toda la app es un único Cloudflare Worker con una base de datos D1. Funciona con el plan gratuito y sin servidor que mantener.

[Recorrido por las funciones (con capturas)](docs/FEATURES.es.md) · [Guía de despliegue](docs/DEPLOY.es.md)

![Capturas de Pure Football](docs/images/es/hero.jpg)

## Funciones

En el **[recorrido por las funciones](docs/FEATURES.es.md)** hay una captura y una explicación de cada una.

**Conclusiones**
- Conclusiones sencillas con los datos que las explican: mejores y peores de cada partido, de quién depende el ataque, quién está sancionado o ausente, predicción de campeón en ligas y copas de la UEFA, y quién debería ganar los próximos partidos

**Partidos**
- Calendario, resultados, clasificaciones y cuadros de eliminatorias de la UEFA
- Página de cada partido: goles y tarjetas minuto a minuto, alineaciones, estadísticas de equipo, evolución del xG y mapa de tiros
- Previas: forma reciente, cara a cara y las probabilidades de victoria / empate / derrota del modelo
- Valoración de jugadores por partido (0–10) y jugador del partido
- Análisis de funciones: ¿participó un jugador de forma distinta a lo habitual? ¿No le llegaron ocasiones o falló las que tuvo?
- Duelo táctico: presión, posesión, entradas al área y xG de cada equipo en el partido frente a su media de la temporada
- Noticias antes y después del partido (titulares y resúmenes de ESPN)

**Equipos**
- Valoraciones de nivel (modelo de Poisson con goles y xG, con backtest jornada a jornada)
- "¿Por qué los puntos no cuadran con la valoración?": la diferencia desglosada en calidad de ocasiones, definición, portero, partidos de un gol, goles tardíos, tarjetas rojas y penaltis
- Evolución del nivel, dificultad del calendario restante, perfil de estilo y táctica de la temporada con comparación antes/después (por ejemplo, tras un cambio de entrenador)
- Probabilidades de clasificación en la fase de liga de la UEFA

**Jugadores**
- Rankings de goles, asistencias, xG, xA y más, también por 90 minutos
- Ficha de valoración, radar de percentiles frente a jugadores de su posición, jugadores similares y comparación directa

**Otros**
- Historial de predicciones: las predicciones del modelo frente a las cuotas de cierre de las casas de apuestas (acierto y puntuación Brier)
- Sigue a tus equipos y suscríbete a sus partidos en el calendario del móvil

## Cómo está hecho

| Ruta | Contenido |
|---|---|
| `src/01_config.js` … `src/13_router.js` | Back end, un archivo por área: importación de datos, tareas programadas, API, valoraciones y modelos |
| `src/app.html` | Todo el front end (app de una sola página: HTML + CSS + JS) |
| `build.mjs` | Une `src/` en un único archivo, `dist/worker.js` (sin dependencias: `node build.mjs`) |
| `dist/worker.js` | El Worker ya construido. Es el archivo que se pega al desplegar |
| `fill/fill.mjs` + `.github/workflows/fill.yml` | Opcional: obtiene estadísticas detalladas de jugadores y xG con GitHub Actions |

- Los datos vienen de la API pública (no oficial) de ESPN. El Worker se ejecuta cada minuto, importa partidos, resultados y detalles, y los guarda en D1.
- La API de ESPN con estadísticas detalladas de jugadores rechaza las peticiones desde los servidores de Cloudflare, así que una tarea de GitHub Actions obtiene esos datos y se los pasa al Worker (paso 4 de la guía de despliegue).
- Todos los modelos y valoraciones se calculan dentro del Worker y se guardan en caché en D1.
- Traducciones: el chino es el texto original; en `src/app.html`, `EN` lo traduce al inglés y `ES` traduce el inglés al español.

## Despliegue

Consulta **[docs/DEPLOY.es.md](docs/DEPLOY.es.md)**. Todo se hace desde el navegador, sin programar.

## Apoya el proyecto

Si te resulta útil, puedes invitarme a un café:

[![Ko-fi](https://img.shields.io/badge/Ko--fi-Inv%C3%ADtame%20a%20un%20caf%C3%A9-FF5E5B?logo=ko-fi&logoColor=white)](https://ko-fi.com/bakaku) [![Afdian](https://img.shields.io/badge/Afdian-WeChat%20%2F%20Alipay-946CE6)](https://afdian.com/a/bakaku)

Una ⭐ en el repositorio también ayuda.

## Aviso

- Este proyecto **no está afiliado** a ESPN ni a ninguna liga o club. Los datos vienen de la API pública no oficial de ESPN, que puede cambiar o dejar de funcionar en cualquier momento; no se garantiza su exactitud ni su disponibilidad.
- Solo para **aprendizaje y uso personal**. Si despliegas tu propia copia, eres responsable de que el uso de los datos cumpla los términos de ESPN y la ley de tu país.
- Las probabilidades y valoraciones son estimaciones estadísticas, no consejos de apuestas.
- Los escudos y nombres de los clubes que aparecen en las capturas pertenecen a sus clubes.

## Licencia

[MIT](LICENSE)
