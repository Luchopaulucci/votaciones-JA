# Torneo de memes JA

App web para un torneo de memes el sábado 12/12/2026: el host sube imágenes y videos, se proyecta una lobby con enfrentamientos de a dos, y el resto vota desde el celular en tiempo real.

## Cómo correrla

Hace falta Node.js 20+. En la carpeta del proyecto:

```bash
npm install
export APP_PASSWORD='…'
export HOST_PASSWORD='…'
export SESSION_SECRET='…'
npm start
```

Abrí `http://localhost:3000`. Para que entren desde el celu en la misma red, usá la IP de la notebook o un túnel (`cloudflared`, `ngrok`, etc.): es un solo proceso HTTP + WebSocket.

Tests:

```bash
npm test
```

## Login y roles

- **Participante:** contraseña `APP_PASSWORD` + nombre. Entra a votar con botones 1 y 2.
- **Host:** tildá “Soy el host” y usá `HOST_PASSWORD`. Sube memes, abre la lobby, proyecta, controla el tiempo y el botón Siguiente, y desempata.

La sesión va en una cookie `HttpOnly` firmada con `SESSION_SECRET`.

## Variables de entorno

Solo nombres; nunca pongas valores reales en el repo. Podés definirlas en el entorno o en un archivo local ignorado por git.

- `APP_PASSWORD` — contraseña para entrar a ver y votar
- `HOST_PASSWORD` — contraseña del host
- `SESSION_SECRET` — clave para firmar la cookie de sesión
- `PORT` — puerto HTTP (si no está, 3000)
- `DATA_DIR` — carpeta local de datos (si no está, `./data`)
- `SECURE_COOKIES` — poné `1` si servís por HTTPS
- `R2_ACCOUNT_ID` — cuenta de Cloudflare R2
- `R2_ACCESS_KEY_ID` — access key de R2
- `R2_SECRET_ACCESS_KEY` — secret key de R2
- `R2_BUCKET` — nombre del bucket privado
- `R2_ENDPOINT` — endpoint S3 de R2 (si no está, `https://<R2_ACCOUNT_ID>.r2.cloudflarestorage.com`)

Si faltan las variables `R2_*`, los archivos se guardan en disco en `DATA_DIR/uploads` (fuera de git) y se sirven por la misma ruta autenticada `/media/:id`. El bucket de R2 queda privado: no hay URLs públicas; el servidor hace de proxy y solo entrega media a sesiones válidas.

## Uso el sábado

1. Host entra, sube muchos memes (imágenes y videos, varios a la vez) y puede borrar miniaturas.
2. **Crear lobby** y proyectar `/lobby` en pantalla grande.
3. El resto entra desde el celu con nombre y vota 1 o 2.
4. Se pasa al siguiente enfrentamiento cuando votaron todos los conectados, cuando se acaba el tiempo, o cuando el host toca **Siguiente**.
5. Gana el que tiene más votos. Empate: el host elige 1 o 2 en la proyección. Si hay cantidad impar, uno pasa directo (bye). No se repiten memes ya jugados en la ronda. Se sigue hasta un ganador.
