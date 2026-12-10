# DYPAI en tu propio servidor

Con este paquete tus apps de DYPAI funcionan en un servidor tuyo: la base de datos, los usuarios, los ficheros, las tareas programadas y la web de cada app. Puedes tener varias apps en la misma máquina.

## Empieza aquí

No hace falta saber programar. Tú das las órdenes en tu idioma y tu Claude (u otra IA) hace el trabajo.

1. **Consigue un servidor y un dominio.** Un servidor Linux de unos 6 € al mes (Hetzner, OVH, DigitalOcean…) y un dominio, por ejemplo `ejemplo.com`. Mira «Qué necesitas».
2. **Instala DYPAI.** Entra en el servidor y pega:
   ```bash
   curl -fsSL https://get.dypai.dev/selfhost | sh
   ```
   Te pide tu dominio y un correo, y al final te dice qué registros crear en el panel de tu dominio (mira «Poner tu dominio»).
3. **Crea tu primera app y ábrela.**
   ```bash
   cd /opt/dypai/selfhost
   ./dypai new-app tienda
   ```
   Abre `https://tienda.ejemplo.com` en el navegador: ya funciona.
4. **Conecta tu Claude.** Ejecuta `./dypai token`, copia la clave que sale y sigue los pasos de «Editar tus apps con tu IA» (es copiar y pegar una línea).
5. **Pídele cosas a tu Claude**, como se lo pedirías a una persona. Por ejemplo:
   - *«Enséñame qué apps tengo en mi servidor.»*
   - *«En la app tienda, añade un formulario de contacto que guarde los mensajes y enséñamelos en una lista.»*
   - *«Cambia el color principal de la web de tienda a verde y publícala.»*
   - *«Quiero que tienda conteste preguntas de los clientes con IA. Dime qué clave necesito y dónde la saco.»*
   - *«Conecta Stripe a tienda para poder cobrar.»*
   - *«Activa “Entrar con Google” en tienda.»*
   - *«Algo no funciona en tienda: mira qué pasa y arréglalo.»*
   - *«Deshaz el último cambio de tienda.»*

   Tu Claude solo te pedirá decisiones y, cuando haga falta, una clave de un servicio (te explicará en una frase dónde sacarla). Nunca te pedirá que escribas comandos.

## Qué necesitas

- Un servidor (VPS) con **Linux**, **4 GB de RAM** como mínimo (mejor 8 GB) y 2 núcleos. Sirve uno de Hetzner, OVH, DigitalOcean, etc. desde unos 6 € al mes.
- **Docker** instalado. En un servidor recién creado basta con:
  ```bash
  curl -fsSL https://get.docker.com | sh
  ```
- Este directorio (`selfhost/`) y la carpeta `engine/` del repositorio, una al lado de la otra.

No necesitas instalar nada más: ni Node, ni Postgres, ni nada de programación.

## Instalación en un servidor

En un servidor Ubuntu o Debian recién creado, con un solo comando:

```bash
curl -fsSL https://get.dypai.dev/selfhost | sh
```

Instala Docker si falta, descarga DYPAI en `/opt/dypai` y lo arranca. Solo te pregunta dos cosas: **tu dominio** (por ejemplo `ejemplo.com`) y **un correo** para los certificados HTTPS (solo se usa para avisos de caducidad). Al terminar te dice qué registros DNS crear.

Si lo vuelves a lanzar, actualiza DYPAI sin tocar tus datos ni tus claves.

Para comprobar que todo está bien publicado (DNS, puertos 80 y 443, certificados):

```bash
./dypai doctor
```

Te dice, app por app, si el dominio apunta a este servidor, si se llega por el puerto 80 y si el certificado HTTPS es válido y cuántos días le quedan.

## Los tres comandos

```bash
cd selfhost
./dypai up                 # 1. arranca todo (la primera vez tarda unos minutos)
./dypai new-app tienda     # 2. crea una app llamada "tienda"
./dypai status             # 3. comprueba que todo está en marcha
```

La primera vez, `./dypai up` crea el fichero `selfhost/.env` con contraseñas y claves aleatorias. **Guarda una copia de ese fichero en un sitio seguro**: sin él no se pueden leer las claves de tus apps.

Para probarlo en tu ordenador, sin dominio: después de `./dypai new-app tienda` abre `http://tienda.localhost` en el navegador.

Otros comandos útiles:

| Comando | Qué hace |
|---|---|
| `./dypai list` | Lista tus apps y sus direcciones |
| `./dypai keys tienda` | Muestra las claves de la app (la pública y la de administrador) |
| `./dypai logs` | Muestra lo que está pasando (Ctrl+C para salir) |
| `./dypai down` | Para todo sin borrar nada |
| `./dypai storage check` | Comprueba que la subida y bajada de ficheros funciona |
| `./dypai doctor` | Comprueba dominios, puertos y certificados |
| `./dypai mail setup` | Configura el correo (ver «Correo») |
| `./dypai backup` | Hace una copia de seguridad (ver «Copias de seguridad») |
| `./dypai token` | La clave para que tu IA edite tus apps (ver «Editar tus apps con tu IA») |
| `./dypai credentials tienda` | Las claves de servicios guardadas en la app (solo nombres, nunca los valores) |
| `./dypai credentials add tienda` | Guarda la clave de un servicio: IA, pagos, correo… (ver «Conectar tus servicios») |
| `./dypai credentials rm tienda openai` | Borra una clave guardada |
| `./dypai secret set tienda NOMBRE` | Guarda un valor secreto con nombre (`list` para verlos, `rm` para borrar) |
| `./dypai auth google tienda` | Activa «Entrar con Google» en la app (`--off` para quitarlo) |

## Poner tu dominio

1. En el panel de tu dominio crea registros **A** que apunten a la IP del servidor (cambia `ejemplo.com` por tu dominio y `tienda` por el nombre de tu app):
   - `files.ejemplo.com` (una vez, para los ficheros)
   - `admin.ejemplo.com` (una vez, para que tu IA edite tus apps)
   - `tienda.ejemplo.com` (la web de la app)
   - `api.tienda.ejemplo.com` (la API de la app)

   Por cada app nueva, añade sus dos registros. Un comodín `*.ejemplo.com` cubre `files`, `admin` y la web de todas las apps, pero no `api.tienda.ejemplo.com`: ese hay que crearlo aparte.
2. Antes del primer arranque, indica el dominio:
   ```bash
   DYPAI_DOMAIN=ejemplo.com ./dypai up
   ```
   (Si ya lo habías arrancado, cambia `BASE_DOMAIN`, `PUBLIC_SCHEME=https`, `FILES_HOST` y `S3_ENDPOINT` en `.env` y vuelve a lanzar `./dypai up`.)
3. Crea la app. Su web será `https://tienda.ejemplo.com` y su API `https://api.tienda.ejemplo.com`. Si quieres otra dirección:
   ```bash
   ./dypai new-app tienda --domain mitienda.com
   ```
   (Entonces los registros son `mitienda.com` y `api.mitienda.com`.)

Los certificados HTTPS se piden y se renuevan solos. Los puertos 80 y 443 del servidor deben estar abiertos. Todo lo que llega por `http://` se redirige a `https://`. `./dypai doctor` te dice si falta algo.

**La web de tu app:** `./dypai deploy <app>` la compila y la publica (ver «Editar tus apps con tu IA»). También puedes copiar a mano los ficheros ya compilados (`dist/`) en `selfhost/apps/<app>/dist/`: se sirven al momento.

## Editar tus apps con tu IA

Tu IA (Claude, Cursor, Codex…) edita las apps del servidor con unas herramientas (MCP): descarga la app a una carpeta de tu ordenador, la cambia y la vuelve a subir. El servidor guarda **cada versión** y puedes volver a cualquiera. No hace falta saber git ni programar.

1. En el servidor, saca la clave de administrador (es una contraseña: no la compartas):
   ```bash
   ./dypai token
   ```
   Si alguna vez se filtra, `./dypai token --rotate` crea otra y la vieja deja de valer.
2. En tu ordenador hace falta [Bun](https://bun.sh) (o Node 22.18 o más nuevo). Descarga la herramienta:
   ```bash
   curl -o ~/dypai-mcp.ts https://admin.ejemplo.com/dypai-mcp.ts
   ```
   (Hace falta el registro DNS `admin.ejemplo.com`, ver «Poner tu dominio».)
3. Conéctala a tu IA. Cambia la dirección y la clave por las tuyas:

   **Claude Code**
   ```bash
   claude mcp add dypai -e DYPAI_URL=https://admin.ejemplo.com -e DYPAI_TOKEN=LA_CLAVE -- bun ~/dypai-mcp.ts
   ```
   **Claude Desktop** (`claude_desktop_config.json`) y **Cursor** (`~/.cursor/mcp.json`), el mismo bloque:
   ```json
   {
     "mcpServers": {
       "dypai": {
         "command": "bun",
         "args": ["/Users/TU_USUARIO/dypai-mcp.ts"],
         "env": { "DYPAI_URL": "https://admin.ejemplo.com", "DYPAI_TOKEN": "LA_CLAVE" }
       }
     }
   }
   ```
   **Codex** (`~/.codex/config.toml`):
   ```toml
   [mcp_servers.dypai]
   command = "bun"
   args = ["/Users/TU_USUARIO/dypai-mcp.ts"]
   env = { DYPAI_URL = "https://admin.ejemplo.com", DYPAI_TOKEN = "LA_CLAVE" }
   ```
4. Pídele cosas: *«En la app tienda, añade un listado de pedidos con su total»*. La IA trae la app (`pull`, a `~/dypai-apps/tienda`), lee las instrucciones (`AGENTS.md`), cambia los ficheros, la sube (`push`), la prueba (`test_endpoint`) y publica la web (`deploy`).

Lo que puede hacer la IA: `list_apps`, `pull`, `push`, `versions`, `restore`, `migrate`, `deploy`, `execute_sql`, `test_endpoint`, `logs`; para las claves de servicios, `list_credentials`, `credential_types`, `save_credential`, `delete_credential`, `save_secret`, `delete_secret`, `set_sign_in`, `sign_in_status`; y `how_to`, unas recetas paso a paso que la IA consulta antes de hacer algo nuevo. Las claves que le pegues las guarda cifradas en el servidor: **ni tú ni la IA pueden volver a leerlas**, solo usarlas o cambiarlas. Si algo no compila, `push` no cambia nada. `execute_sql` solo lee, salvo que la IA te pida permiso para cambiar datos. `restore` vuelve al código de una versión anterior; los datos no se tocan (para recuperar también los datos, usa una copia de seguridad).

Lo mismo desde el servidor, sin IA:

| Comando | Qué hace |
|---|---|
| `./dypai pull tienda` | Descarga la app a `./tienda` (`--overwrite` para reemplazar) |
| `./dypai push tienda -m "qué cambió"` | Compila, aplica migraciones nuevas, publica y guarda una versión |
| `./dypai versions tienda` / `./dypai restore tienda 3` | Versiones / volver a la 3 |
| `./dypai migrate tienda` | Aplica las migraciones nuevas de la última versión |
| `./dypai deploy tienda` / `--rollback` | Compila la web (Vite) y la publica / vuelve a la anterior |

**Seguridad.** La API de administración (`admin.<tu dominio>`) solo acepta la clave, y Caddy la sirve con HTTPS. Con `localhost` va por http: úsalo solo para pruebas en tu ordenador. Quien tenga la clave puede cambiar el código y los datos de todas las apps. La web se compila dentro del servidor con el código de tu app: como el resto, es para tus propias apps.

## Conectar tus servicios (IA, correo, pagos…)

Tus apps pueden usar otros servicios: inteligencia artificial, enviar correos, cobrar con tarjeta, entrar con Google. Cada servicio te da una **clave** (una especie de contraseña larga). La guardas una vez en la app y la app la usa.

**Lo más fácil: pídeselo a tu Claude.** Dile por ejemplo *«Conecta OpenRouter a la app tienda»*. Te dirá dónde sacar la clave, tú se la pegas en el chat, y él la guarda y prepara la app para usarla.

**Si prefieres hacerlo tú en el servidor**, el comando te pregunta todo (lo que escribes en los campos de clave no se ve en pantalla):

```bash
./dypai credentials add tienda
```

Primero te pregunta qué quieres conectar (`openai`, `stripe`, `resend`…), luego un nombre para reconocerla (por defecto, el mismo) y luego la clave. Para ver lo que tiene guardado una app: `./dypai credentials tienda` (salen los nombres, nunca las claves).

Las claves se guardan **cifradas** con la llave de esa app: una app no ve las claves de otra, y no se pueden volver a leer (ni desde aquí ni desde la IA). Si te equivocas, guárdala otra vez con el mismo nombre y se sustituye.

### Inteligencia artificial con OpenRouter

[OpenRouter](https://openrouter.ai) te da acceso a muchos modelos de IA (de OpenAI, Anthropic, Google…) con una sola clave y un solo saldo.

1. Entra en <https://openrouter.ai/keys>, inicia sesión, pulsa **Create Key** y copia la clave (empieza por `sk-or-`). Añade algo de saldo en **Credits**.
2. Guárdala en la app. Con tu Claude: *«Guarda esta clave de OpenRouter en la app tienda: sk-or-…»*. En el servidor:
   ```bash
   ./dypai credentials add tienda --type http_request --name openrouter
   ```
   (te pide la clave sin que se vea).
3. Úsala: pídele a tu Claude *«En tienda, haz que el endpoint de preguntas conteste con IA usando OpenRouter»*. Para quien quiera verlo por dentro, el endpoint llama a OpenRouter con un paso `http_request`:
   ```yaml
   - id: ia
     type: http_request
     method: POST
     url: https://openrouter.ai/api/v1/chat/completions
     auth_type: credential
     credential: openrouter
     body_type: json
     body_json:
       model: openai/gpt-4o-mini
       messages: [{ role: user, content: "${input.pregunta}" }]
   ```
   La respuesta está en `choices[0].message.content`.

¿Prefieres usar directamente OpenAI, Anthropic o Gemini? Saca la clave en <https://platform.openai.com/api-keys>, <https://console.anthropic.com/settings/keys> o <https://aistudio.google.com/apikey>, guárdala con `./dypai credentials add tienda` eligiendo `openai`, `anthropic` o `gemini`, y el paso de IA (`type: agent`) la usa con `provider: openai` y `credential: openai`.

> La «IA gestionada por DYPAI» (el proveedor `openrouter` del paso de IA, que en la nube cobra DYPAI) no existe en tu servidor: si un endpoint la usa, falla con un mensaje que dice qué usar en su lugar.

### Correo (Resend o tu propio servidor de correo)

- **Los correos del propio servidor** (confirmar registro, recuperar contraseña…): se configuran una vez para todas las apps con `./dypai mail setup` (ver «Correo»).
- **Correos que manda tu app desde sus endpoints** con Resend: saca una clave en <https://resend.com/api-keys> y guárdala con `./dypai credentials add tienda` eligiendo `resend`. El paso `resend` la usa con `credential: resend`.

### Cobrar con Stripe

1. En <https://dashboard.stripe.com/apikeys> copia la **Secret key** (`sk_live_…`; para probar sin dinero real, activa «modo de prueba» y copia la `sk_test_…`).
2. Guárdala: *«Conecta Stripe a tienda, esta es la clave: sk_…»*, o `./dypai credentials add tienda` eligiendo `stripe`.
3. Si Stripe tiene que avisar a tu app de los pagos (webhooks), en Stripe crea el webhook con la dirección que te dé tu Claude y guarda su «Signing secret» (`whsec_…`) eligiendo `stripe_webhook`.

### Entrar con Google

Para que los usuarios de tu app entren con su cuenta de Google:

```bash
./dypai auth google tienda
```

El comando te enseña una dirección (la «URI de redirección») y te guía:

1. Entra en <https://console.cloud.google.com/apis/credentials> (crea un proyecto si te lo pide; la primera vez te pedirá rellenar la «pantalla de consentimiento»: basta con el nombre de la app y tu correo).
2. **Crear credenciales → ID de cliente de OAuth → Aplicación web**.
3. En **URIs de redirección autorizados** pega la dirección que te dio el comando (algo como `https://api.tienda.ejemplo.com/api/v0/auth/callback/google`) y guarda.
4. Copia el **ID de cliente** y el **secreto del cliente** y pégalos cuando el comando te los pida.

Funciona al momento. Para quitarlo: `./dypai auth google tienda --off`. También hay `github`, `apple`, `discord` y `microsoft` con el mismo comando. Tu Claude lo hace igual (*«Activa entrar con Google en tienda»*): te pedirá solo esos dos datos.

### Otros servicios y valores secretos

Si un servicio no está en la lista (`./dypai credentials types tienda` la enseña) o necesitas un valor secreto suelto (por ejemplo la clave de una API cualquiera), guárdalo con nombre:

```bash
./dypai secret set tienda MI_API_KEY      # te lo pide sin que se vea
./dypai secret list tienda
./dypai secret rm tienda MI_API_KEY
```

Los endpoints lo usan como `${secrets.MI_API_KEY}` (y en los flujos TypeScript, `ref.secret("MI_API_KEY")`). Nunca escribas claves dentro de los ficheros de la app: se guardarían en cada versión.

Para scripts: los dos comandos también leen el valor de la entrada estándar (`printf %s "$CLAVE" | ./dypai secret set tienda MI_API_KEY`, o `echo '{"apiKey":"…"}' | ./dypai credentials add tienda --type openai`). Las claves nunca se ponen en la línea de comandos.

## Traer o mover una app

Puedes traer una app que ya tienes en DYPAI cloud, o pasar una app de un servidor tuyo a otro. La app llega completa: datos, usuarios (siguen entrando con su contraseña y **sin tener que volver a iniciar sesión**), claves de tus integraciones, ficheros, tareas programadas y la web.

1. Consigue el fichero de tu app (`.dypai`) y la **contraseña** con la que se protegió:
   - Desde DYPAI cloud: pídeselo a DYPAI.
   - Desde otro servidor tuyo: `./dypai export tienda` (te pedirá una contraseña de al menos 12 caracteres).
2. Copia el fichero al servidor nuevo y ejecuta:
   ```bash
   ./dypai import tienda.dypai
   ```
   Si quieres otro nombre o tu propio dominio: `./dypai import tienda.dypai --slug tienda --domain mitienda.com`.
3. Al terminar te dice qué registros DNS crear y si hay algo de la app que aquí no funciona (por ejemplo, IA gestionada por DYPAI o correos de DYPAI) y qué hacer.

Puedes repetir la importación con un fichero más nuevo: la app se actualiza, no se duplica.

**Cuida ese fichero**: lleva los datos de tus usuarios. Las claves van cerradas con tu contraseña, pero el resto no; guárdalo como una copia de seguridad.

¿Importar una app o recuperar una copia? `./dypai import` trae **una** app y deja las demás como están. `./dypai restore <copia>` (ver «Copias de seguridad») sustituye **todo** el servidor.

## Ficheros (almacenamiento)

Por defecto los ficheros se guardan **en el propio servidor** con [Garage](https://garagehq.deuxfleurs.fr/), un almacenamiento compatible con S3 muy ligero (usa unos 50 MB de memoria).

Si prefieres guardarlos fuera (Cloudflare R2, Backblaze B2, Hetzner Object Storage, Amazon S3, Wasabi…), crea en tu proveedor dos buckets (uno privado y otro público) y una clave de acceso, y ejecuta:

```bash
./dypai storage use-external
```

Te preguntará la dirección, la región, la clave y los nombres de los buckets. Si tu proveedor no deja configurar CORS desde fuera, actívalo en su panel para `GET`, `PUT` y `HEAD` desde cualquier origen: el navegador sube los ficheros directamente.

**Por qué Garage y no MinIO.** MinIO era la opción habitual, pero desde 2025 su edición gratuita perdió la consola de administración, dejó de publicar imágenes oficiales (octubre de 2025) y su repositorio quedó en mantenimiento (diciembre de 2025). Garage (licencia AGPL) se sigue publicando (v2.6.0, noviembre de 2026), tiene imagen oficial, gasta muy poco y hace lo que necesita DYPAI: URLs firmadas de subida y bajada, subidas por partes y CORS. Lo comprobamos en cada prueba (`./dypai storage check`). SeaweedFS (Apache-2) era la alternativa, pero es más pesado y tiene más piezas. RustFS todavía es demasiado nuevo.

## Correo

Tus apps envían correos: confirmar el registro, recuperar la contraseña, enlaces para entrar sin contraseña y los pasos «DYPAI Mail» de tus endpoints. Para eso necesitan un servidor de correo. Configúralo una vez:

```bash
./dypai mail setup
```

Te deja elegir entre:

1. **Tu propio correo (SMTP)**: el de tu proveedor (Gmail o Google Workspace, Brevo, Mailgun, Postmark, Amazon SES, OVH…). Te pide el servidor, el puerto, el usuario y la contraseña.
2. **Resend**: pegas tu clave de Resend y listo.

En los dos casos te pide el remitente, por ejemplo `Mi Tienda <hola@mitienda.com>`. Tu proveedor tiene que permitir enviar desde esa dirección (normalmente, tener el dominio verificado en su panel).

Para probarlo:

```bash
./dypai mail test tu@correo.com
```

Si llega (mira también en spam), ya está. Los enlaces de los correos llevan a la dirección de tu app (`https://tienda.ejemplo.com/...`). Para dejar de enviar: `./dypai mail off`.

## Copias de seguridad

Un solo comando guarda **todo**: las bases de datos de todas las apps, los usuarios, los ficheros, las webs de las apps y el fichero `.env` con las claves.

```bash
./dypai backup
```

La copia queda en `selfhost/backups/` como un único fichero (`dypai-backup-<fecha>.tar.gz`). Se guardan las 7 últimas (cámbialo con `BACKUP_KEEP=14` en `.env`).

> **Cuidado:** la copia lleva dentro el fichero `.env`, es decir, las llaves de todas tus apps. Quien tenga ese fichero puede leer todos tus datos. Trátalo como una contraseña. Si prefieres guardar `.env` aparte: `./dypai backup --no-secrets`.

**Copia diaria automática** (por ejemplo a las 3:30 de la madrugada):

```bash
./dypai backup schedule 03:30
```

**Guardar las copias fuera del servidor** (recomendado: si el servidor se pierde, la copia también). Sirve cualquier almacenamiento compatible con S3 (Cloudflare R2, Backblaze B2, Hetzner, Amazon S3, Wasabi…). Usa un bucket distinto del de los ficheros de tus apps:

```bash
./dypai backup remote                         # una vez: te pide los datos del bucket
./dypai backup --upload                       # copia y la sube
./dypai backup schedule 03:30 --upload        # cada día, y la sube
./dypai backup list                           # las que hay, aquí y fuera
./dypai backup download dypai-backup-….tar.gz # bajar una de fuera
```

**Recuperar una copia** (sustituye TODO lo que hay en el servidor por lo de la copia):

```bash
./dypai restore backups/dypai-backup-20261208-033000.tar.gz
```

Sirve también para **mudarte a otro servidor**: instala DYPAI en el nuevo, copia allí el fichero de la copia y ejecuta `./dypai restore`. Si el servidor nuevo ya tenía claves propias, añade `--use-backup-env` para usar las de la copia. Los usuarios de tus apps siguen con su sesión abierta.

## Qué todavía no funciona

- **IA gestionada por DYPAI.** Los pasos de IA usan tu propia clave (OpenAI, Anthropic, Gemini, o OpenRouter con un paso `http_request`) guardada en la app: ver «Conectar tus servicios».
- **Conectar con «Iniciar sesión con…» servicios que lo piden (Google Sheets, Gmail, Notion por OAuth…).** Necesitan una ventana del navegador que aquí todavía no existe; usa los que funcionan con clave.
- **Código JavaScript que importa paquetes `npm:`.** El código sencillo sí funciona.
- **Webs con servidor (SSR, p. ej. Next.js con servidor).** Solo se sirven webs estáticas (`dist/`).
- «Entrar con Google» con la cuenta de Google de DYPAI, PDFs gestionados y cobros de DYPAI: son servicios de la nube. (Entrar con Google con **tu** cuenta de Google sí funciona: `./dypai auth google`.)

## Seguridad: lo que conviene saber

- La máquina es para **tus** apps. Aun así, el código de una app no llega a las llaves del servidor: el JavaScript de los endpoints se ejecuta en un contenedor aparte (`jsrunner`) sin claves, sin Internet y con un usuario distinto por app; la compilación y la web (`push`, `deploy`) se ejecutan con un usuario sin privilegios y sin claves. **Importar (`./dypai import`) un fichero `.dypai` restaura su base de datos como administrador: importa solo ficheros en los que confíes.** Más detalle en `SECURITY.md`.
- **Cada app solo ve su propia base de datos.** El SQL de una app (sus endpoints, su código, el editor SQL) se ejecuta con un usuario de base de datos propio de esa app, sin permisos de administrador. Aunque una app tuviera un fallo, no puede leer los datos de otra app ni las claves del servidor.
- Solo están abiertos a Internet los puertos 80 y 443 (Caddy). La base de datos, Redis y el almacenamiento no se publican. Las rutas internas del motor no se pueden llamar desde fuera.
- Las webs y APIs se sirven con HTTPS obligatorio (HSTS) y cabeceras de seguridad. La API de cada app solo acepta llamadas con cookie de sesión desde su propia web (otra app del mismo dominio no puede leer las sesiones).
- La API de administración (`admin.<tu dominio>`) no hace nada sin la clave de `./dypai token`. Quien tenga esa clave controla todas tus apps: si se filtra, `./dypai token --rotate`.
- La copia de seguridad y el fichero `.env` llevan las llaves de todo; el fichero `.dypai` de una app lleva sus datos. Guárdalos como guardarías una contraseña.

## Para desarrolladores

| Pieza | Qué es |
|---|---|
| `docker-compose.yml` | Postgres 17 + pgvector, Redis (AOF, con contraseña), motor DYPAI en modo *pool*, `jsrunner` (el JavaScript de las apps, sin claves ni red salvo el motor), Garage, Caddy y la API de administración (`api`) |
| `dypai` | La herramienta (bash). La lógica de apps está en `admin/cli.ts`, que corre dentro de la imagen del motor |
| `registry/schema.sql` | Sustituye al control plane: exactamente las tablas y columnas que lee `engine/src/core/project-config.ts` |
| `seed/project-db.sql` | Esquema de una app nueva. **Generado** con `seed/generate.sh` a partir de `initialize_internal_db` del Core y `engine/sql/project-migrations` (el commit de origen está en la cabecera) |
| `engine-shim/` | Arranque del motor. En modo local reenvía `127.0.0.1:<puerto>` a Caddy, porque `fetch` de Bun envía cualquier `*.localhost` a la propia máquina sin consultar el DNS |
| `admin/commands/credentials.sh`, `api/src/credentials.ts` | `./dypai credentials / secret / auth` y su API: escriben en `system.credentials` de la app con el mismo cifrado que lee el motor (Fernet con la llave de la app) y validan el tipo contra `CREDENTIAL_REGISTRY` del motor |
| `admin/commands/import.*`, `export/` | `./dypai import` / `export` y el exportador de la nube. Formato del fichero: `export/FORMAT.md` |
| `api/`, `mcp/` | API de administración (servicio `api`: pull/push/versiones/deploy) y el cliente MCP/CLI de un solo fichero. `api/vendor/backend-compiler` es el compilador de la nube copiado con `api/vendor-compiler.sh` |
| `install.sh` | Instalador para Ubuntu/Debian (`--dry-run` enseña lo que haría). La URL del paquete es provisional (`DYPAI_PACKAGE_URL`) |
| `lib/ops.sh` | `mail`, `backup`, `restore`, `doctor` (bash; las copias de ficheros usan `rclone/rclone` en un contenedor) |
| `admin/lib/tenant-role.ts` | Rol `tenant_<bd>` por app: el script de la nube (`registry/provision_tenant_sql_role.sql`, copiado tal cual) y la contraseña derivada de `PROJECT_SQL_ROLE_SECRET`. El motor corre con `PROJECT_SQL_ROLE_MODE=enforce` |
| `admin/lib/caddy-hardening.ts` | HSTS, cabeceras, límites de tamaño, rutas internas cerradas, `TLS_MODE=internal` |
| `test/all.sh` | Lanza las seis pruebas siguientes una tras otra, cada una desde cero |
| `test/smoke.sh` | Prueba completa: instala desde cero en un proyecto aparte, crea una app, prueba endpoints, auth, base de datos, ficheros y cron, y lo borra todo |
| `test/hardening.sh` | Roles por app (aislamiento), correo contra un Mailpit local, cabeceras de Caddy, `doctor`, HTTPS con CA interna y copia → borrado → restauración |
| `test/import.sh` | Exportación desde una nube falsa → `./dypai import`, con el rol de la app en modo `enforce` |
| `test/edit.sh` | Prueba de edición: pull, push, migraciones, versiones, restore, deploy y el MCP por stdio |
| `test/credentials.sh` | Claves y secretos: guardarlos (CLI, API, MCP), que un endpoint los use de verdad contra un servicio falso local (`test/fakeapi.ts`), que nunca se devuelvan, que otra app no los vea, `${secrets.X}` y «Entrar con Google» |
| `test/security.sh` | Los ataques de `SECURITY.md` como pruebas: escape de `node:vm`, `RESET ROLE` en `execute_sql`, código en compilación y build, rutas internas, otra app, CORS, logs |

Correo: con `MAIL_TRANSPORT=smtp` el motor envía por `SMTP_HOST`… (`engine/src/core/mail-transport.ts`) en lugar de Resend/relay, y no anota el consumo en el control plane. Los enlaces usan `APP_PUBLIC_URL_TEMPLATE` (`https://{slug}.ejemplo.com`) en vez de `*.dypai.app`. Sin esas variables, el motor se comporta igual que en la nube.

Cómo encuentra el motor cada app: Caddy recibe `api.<dominio>` y reenvía al motor con `Host: <project-id>.engine.local`. El motor lee la configuración de esa app en `dypai_registry` (las claves van cifradas con `PLATFORM_ENCRYPTION_KEY`) y se conecta a la base de datos de la app.
