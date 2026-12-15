# DYPAI en tu propio servidor

Con este paquete tus apps de DYPAI funcionan en un servidor tuyo: la base de datos, los usuarios, los ficheros, las tareas programadas y la web de cada app. Puedes tener varias apps en la misma máquina.

## Empieza aquí

No hace falta saber programar. Tú das las órdenes en tu idioma y tu Claude (u otra IA) hace el trabajo.

1. **Consigue un servidor y un dominio.** Un servidor Linux de unos 6 € al mes (Hetzner, OVH, DigitalOcean…) y un dominio, por ejemplo `ejemplo.com`. Mira «Qué necesitas».
2. **Instala DYPAI.** Entra en el servidor y pega:
   ```bash
   curl -fsSL https://raw.githubusercontent.com/lorengarcialv25/dypai/main/selfhost/install.sh | sh
   ```
   Te pide tu dominio y un correo, y al final te dice qué registros crear en el panel de tu dominio (mira «Poner tu dominio») y **la dirección, el usuario y la contraseña de tu panel**. Apunta la contraseña: no se vuelve a enseñar.
3. **Abre tu panel**: `https://admin.<tu dominio>` (por ejemplo `https://admin.ejemplo.com`), con el usuario y la contraseña que te salieron. Desde ahí lo haces casi todo sin volver al servidor.
4. **Crea tu primera app** en «Mis apps» → «Crear app» (por ejemplo `tienda`). Abre `https://tienda.ejemplo.com` en el navegador: ya funciona.
5. **Conecta tu Claude** en «Conectar tu IA»: elige tu programa (Claude Code, Claude Desktop, Cursor o Codex) y sigue los tres pasos. El bloque para pegar ya lleva tu dirección y tu clave. La conexión se llama `dypai-box`; si tenías conectado el DYPAI de la nube (un MCP llamado `dypai`), puedes quitarlo: `claude mcp remove dypai`.
6. **Pídele cosas a tu Claude**, como se lo pedirías a una persona. Por ejemplo:
   - *«Enséñame qué apps tengo en mi servidor.»*
   - *«En la app tienda, añade un formulario de contacto que guarde los mensajes y enséñamelos en una lista.»*
   - *«Cambia el color principal de la web de tienda a verde y publícala.»*
   - *«Quiero que tienda conteste preguntas de los clientes con IA. Dime qué clave necesito y dónde la saco.»*
   - *«Conecta Stripe a tienda para poder cobrar.»*
   - *«Activa “Entrar con Google” en tienda.»*
   - *«Algo no funciona en tienda: mira qué pasa y arréglalo.»*
   - *«Deshaz el último cambio de tienda.»*

   Tu Claude solo te pedirá decisiones y, cuando haga falta, una clave de un servicio (te explicará en una frase dónde sacarla). Nunca te pedirá que escribas comandos.

¿Prefieres la terminal? Todo lo del panel se puede hacer también entrando por SSH al servidor: `./dypai new-app tienda`, `./dypai token` (la clave para tu IA) y el resto de comandos de abajo.

## Tu panel

En `https://admin.<tu dominio>` tienes un panel sencillo (no es un editor: los cambios en tus apps los hace tu IA):

| Pantalla | Qué hace |
|---|---|
| **Mis apps** | Tus apps con su web, si funcionan o no responden, lo que ocupan y su última versión. Botón «Crear app». |
| **Conectar tu IA** | El bloque listo para copiar en Claude Code, Claude Desktop, Cursor o Codex, con la clave ya puesta (oculta hasta que pulses «Mostrar»). Botón «Cambiar la clave» si crees que se ha filtrado. |
| **Tu dominio** | Conectar el dominio propio de una app (por ejemplo `mitienda.com`) paso a paso: dónde lo compraste, qué poner, «Comprobar». Ver «Poner tu dominio». |
| **Servicios de una app** | Las claves guardadas (solo los nombres), añadir la de un servicio (OpenAI, Stripe, Resend…), valores secretos y «Entrar con Google». |
| **Versiones y copias** | Las versiones de cada app y «Volver a esta versión». Cómo hacer copias de seguridad. |
| **Mudanza desde DYPAI** | Pegas el código de mudanza y ves cómo avanza. |
| **Ayuda** | Frases de ejemplo para decirle a tu Claude. |

```bash
./dypai panel              # la dirección del panel y el usuario
./dypai panel password     # otra contraseña (la escribes sin que se vea, o se genera una)
```

Cambiar la contraseña cierra las sesiones abiertas. La sesión dura 12 horas. Tras 5 intentos fallidos desde una misma conexión, el panel espera un minuto antes de dejar probar otra vez, y el doble cada vez que se vuelve a fallar.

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
curl -fsSL https://raw.githubusercontent.com/lorengarcialv25/dypai/main/selfhost/install.sh | sh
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
| `./dypai panel` / `./dypai panel password` | La dirección y el usuario del panel / otra contraseña |
| `./dypai token` | La clave para que tu IA edite tus apps (más fácil: el panel, «Conectar tu IA») |
| `./dypai credentials tienda` | Las claves de servicios guardadas en la app (solo nombres, nunca los valores) |
| `./dypai credentials add tienda` | Guarda la clave de un servicio: IA, pagos, correo… (ver «Conectar tus servicios») |
| `./dypai credentials rm tienda openai` | Borra una clave guardada |
| `./dypai secret set tienda NOMBRE` | Guarda un valor secreto con nombre (`list` para verlos, `rm` para borrar) |
| `./dypai auth google tienda` | Activa «Entrar con Google» en la app (`--off` para quitarlo) |
| `./dypai domain add tienda mitienda.com` | Conecta tu dominio propio a la app (`check`, `list`, `rm`; ver «Poner tu dominio») |

## Poner tu dominio

Un **dominio** es el nombre de tu web, como `ejemplo.com`. Lo compraste en una empresa (Hostinger, GoDaddy, IONOS…). Para que ese nombre lleve a tu servidor hay que escribir, en la web de esa empresa, la **dirección de tu servidor** (su IP, unos números como `203.0.113.10`). Eso se hace con unas líneas que se llaman **registros**. No hace falta entender más: aquí y en el panel te decimos exactamente qué poner.

Hay dos cosas distintas:

- **El dominio de tu servidor** (el que escribiste al instalar, por ejemplo `ejemplo.com`): con él funcionan tu panel (`admin.ejemplo.com`) y las direcciones de tus apps (`tienda.ejemplo.com`). Se configura **una vez**.
- **El dominio propio de una app** (por ejemplo `mitienda.com`): para que la web de la app se vea con su propio nombre. Opcional, uno o varios por app. Si tu app estaba en DYPAI, es aquí donde cambias tu dominio de la nube a tu servidor.

### 1. El dominio de tu servidor (una vez)

En la web de la empresa donde compraste `ejemplo.com` crea estos registros de **tipo A** con la IP de tu servidor (el instalador te la dice; también `./dypai doctor`):

| Tipo | Nombre | Valor |
|---|---|---|
| A | `admin` | la IP de tu servidor (tu panel) |
| A | `files` | la IP de tu servidor (los ficheros) |
| A | `*` | la IP de tu servidor (la web de todas tus apps: `tienda`, `blog`…) |
| A | `api.tienda` | la IP de tu servidor (uno por app: el `*` no lo cubre) |

Si tu empresa no deja poner `*`, crea uno por app: `tienda` y `api.tienda`. Los certificados (el candado de HTTPS) se piden y se renuevan solos; los puertos 80 y 443 del servidor deben estar abiertos. `./dypai doctor` te dice si falta algo.

Si aún no habías arrancado el servidor, indica el dominio así: `DYPAI_DOMAIN=ejemplo.com ./dypai up`. (Si ya lo habías arrancado, cambia `BASE_DOMAIN`, `PUBLIC_SCHEME=https`, `FILES_HOST` y `S3_ENDPOINT` en `.env` y vuelve a lanzar `./dypai up`.)

### 2. El dominio propio de una app: «Tu dominio» en el panel

Lo más fácil: en tu panel, **Mis apps → «Conectar tu dominio»** (o la pantalla **Tu dominio**). Te guía en cuatro pasos:

1. **¿Cuál es tu dominio?** Escríbelo como quieras (`https://www.MiTienda.com/` vale: lo limpiamos). Se conectan las dos versiones, `mitienda.com` y `www.mitienda.com`: la que escribas será la principal y la otra lleva a ella (puedes elegir al revés).
2. **¿Dónde lo compraste?** Eliges la empresa y te dice dónde tocar.
3. **Qué poner.** Una tabla con los registros (con botón de copiar) y lo que tu dominio tiene **ahora mismo** («ahora apunta a la nube de DYPAI; tiene que apuntar a 203.0.113.10»), con los registros viejos que hay que **borrar**.
4. **Comprobar.** Te dice si ya está, si todavía no (los cambios tardan de 5 minutos a unas horas) o a qué sitio apunta. Cuando apunta bien, se activa sola y sale «Listo: tu web ya funciona en https://mitienda.com».

No hace falta que te quedes mirando: el servidor lo vuelve a comprobar solo cada pocos minutos y lo activa en cuanto apunte bien. Mientras no apunte aquí, tu servidor no hace nada con ese dominio (ni siquiera pide su certificado). Tu app sigue funcionando siempre en `tienda.ejemplo.com`.

Con tu Claude es igual: *«Conecta mi dominio mitienda.com a la app tienda»*. Te preguntará dónde lo compraste y te dirá qué poner.

Los registros son siempre estos dos (la IP es la de tu servidor):

| Tipo | Nombre | Valor |
|---|---|---|
| A | `@` (el dominio tal cual; en algunos paneles se deja vacío) | la IP de tu servidor |
| A | `www` | la IP de tu servidor |

Y tres reglas:

- **Borra** los demás registros A, AAAA o CNAME con nombre `@` o `www`. Si venías de DYPAI, el viejo suele ser un CNAME a `edge.dypai.app` o `custom.dypai.app`. Si `www` es un CNAME que apunta a `@` o a tu dominio, puede quedarse.
- **No añadas registros AAAA** (IPv6): si hay alguno para `@` o `www` que no sea de tu servidor, el candado falla. Bórralo.
- **Si tu dominio recibe correo, no toques los registros MX** ni ningún otro: solo `@` y `www`.

**Dónde se cambia en cada empresa** (lo mismo que enseña el panel):

| Empresa | Dónde |
|---|---|
| Hostinger | hPanel → Dominios → tu dominio → DNS / Nameservers. Edita el registro A `@` que ya hay (el de «aparcado»). [Ayuda](https://www.hostinger.com/es/support/4468886-como-administrar-registros-a-en-hpanel/) |
| GoDaddy | Portafolio de dominios → tu dominio → pestaña DNS. Edita (lápiz) el A `@` «Parked» o «Agregar nuevo registro». [Ayuda](https://www.godaddy.com/es/help/agregar-un-registro-a-19238) |
| IONOS (1&1) | Menú → Dominios & SSL → rueda dentada del dominio → DNS → «Añadir registro». Solo un A por nombre. [Ayuda](https://www.ionos.es/ayuda/dominios/configurar-la-direccion-ip/conectar-el-dominio-con-una-direccion-ip-estatica/) |
| DonDominio | Área de cliente → tu dominio → Gestionar dominio → DNS / Zona DNS. [Ayuda](https://dondominio.com/help/es/209/zona-dns/) |
| Arsys | Área de Cliente → Panel de Control del dominio → «Entradas DNS». |
| Namecheap | Domain List → Manage → Advanced DNS → Host Records → «Add New Record». Borra los «URL Redirect» de `@` y `www`. [Ayuda](https://www.namecheap.com/support/knowledgebase/article.aspx/319/2237/how-can-i-set-up-an-a-address-record-for-my-domain/) |
| Cloudflare | Tu dominio → DNS → Records → «Add record». **Pon la nube en gris («DNS only»)**: con la naranja no sale el certificado. [Ayuda](https://developers.cloudflare.com/dns/manage-dns-records/how-to/create-dns-records/) |
| Google Domains / Squarespace | Google Domains pasó a Squarespace: Squarespace Domains → tu dominio → DNS. Borra los registros predeterminados de `@` y `www`. [Ayuda](https://support.squarespace.com/hc/es/articles/360002101888) |
| OVHcloud | Web Cloud → Dominios y DNS → tu dominio → pestaña «Zona DNS» → «Crear un registro» (Subdominio vacío para `@`). [Ayuda](https://docs.ovhcloud.com/es/guides/web-cloud/domains/dns-zone-a-record-creation) |
| ¿No lo sabes? | Busca en tu correo el email de la compra, o escribe tu dominio en <https://lookup.icann.org> y mira «Registrar». |

Si tu dominio usa los «servidores DNS» (nameservers) de otra empresa (a menudo Cloudflare), los registros se cambian en esa otra empresa.

**Desde el servidor:**

```bash
./dypai domain add tienda mitienda.com     # lo conecta (pendiente hasta que apunte aquí) y te dice qué poner
./dypai domain check tienda                # comprueba ahora; se activa si ya apunta aquí
./dypai domain list tienda                 # sus dominios y en qué estado están
./dypai domain rm tienda mitienda.com      # lo quita (también el www)
```

Opciones de `add`: `--main www` (la principal es `www.mitienda.com`) y `--no-www` (solo ese nombre; para subdominios como `tienda.mitienda.com` no se añade `www`).

**Qué cambia al activarlo.** La web se sirve también en tu dominio, con las mismas protecciones; el otro (`www` o sin `www`) redirige al principal. Los correos de la app (confirmar registro, recuperar contraseña) llevan a tu dominio. La API de la app sigue en `api.tienda.ejemplo.com`, así que no hay que volver a publicar la web: tu servidor deja que la web la llame desde tu dominio (CORS) y acepta tu dominio para el inicio de sesión. Al quitarlo, todo vuelve a `tienda.ejemplo.com`.

**Al mudarte desde DYPAI cloud** con un código, el servidor apunta tus dominios de la nube como pendientes: el día del cambio, cambia los registros y se activan solos en minutos.

**Limitación conocida.** «Entrar con Google» (y los demás inicios de sesión con otra cuenta) funciona en `tienda.ejemplo.com`; desde el dominio propio todavía no está soportado (la web y la API quedan en dominios distintos y el navegador bloquea la cookie de ese paso). El correo y la contraseña sí funcionan.

**La web de tu app:** `./dypai deploy <app>` la compila y la publica (ver «Editar tus apps con tu IA»). También puedes copiar a mano los ficheros ya compilados (`dist/`) en `selfhost/apps/<app>/dist/`: se sirven al momento.

### 3. La web de la app alojada en otro sitio (Vercel, Netlify, Hostinger…)

Si la web de tu app no la sirve este servidor sino otro, autoriza su dirección para que pueda llamar a la API con la sesión de quien la visita:

```bash
./dypai web-origin add tienda https://mitienda.vercel.app
./dypai web-origin list tienda          # ver;  ./dypai web-origin rm tienda <dirección> para quitarla
```

(o pídeselo a tu IA: herramienta `add_web_origin`). Sin esto el navegador bloquea las llamadas con sesión de esa web (CORS). Solo se acepta la dirección exacta, con `https://` y sin ruta. Las demás webs siguen sin poder usar la sesión de tus usuarios.

## Editar tus apps con tu IA

Tu IA (Claude, Cursor, Codex…) edita las apps del servidor con unas herramientas (MCP): descarga la app a una carpeta de tu ordenador, la cambia y la vuelve a subir. El servidor guarda **cada versión** y puedes volver a cualquiera. No hace falta saber git ni programar.

**Lo más fácil: el panel.** Entra en `https://admin.ejemplo.com`, ve a «Conectar tu IA» y sigue los tres pasos: el bloque ya lleva tu dirección y tu clave. Lo de abajo es lo mismo a mano, desde el servidor.

1. En el servidor, saca la clave de administrador (es una contraseña: no la compartas):
   ```bash
   ./dypai token
   ```
   Si alguna vez se filtra, `./dypai token --rotate` (o «Cambiar la clave» en el panel) crea otra y la vieja deja de valer.
2. En tu ordenador hace falta [Bun](https://bun.sh) (o Node 22.18 o más nuevo). Descarga la herramienta:
   ```bash
   curl -o ~/dypai-mcp.ts https://admin.ejemplo.com/dypai-mcp.ts
   ```
   (Hace falta el registro DNS `admin.ejemplo.com`, ver «Poner tu dominio».)
3. Conéctala a tu IA. Cambia la dirección y la clave por las tuyas:

   **Claude Code**
   ```bash
   claude mcp add dypai-box -e DYPAI_URL=https://admin.ejemplo.com -e DYPAI_TOKEN=LA_CLAVE -- bun ~/dypai-mcp.ts
   ```
   **Claude Desktop** (`claude_desktop_config.json`) y **Cursor** (`~/.cursor/mcp.json`), el mismo bloque:
   ```json
   {
     "mcpServers": {
       "dypai-box": {
         "command": "bun",
         "args": ["/Users/TU_USUARIO/dypai-mcp.ts"],
         "env": { "DYPAI_URL": "https://admin.ejemplo.com", "DYPAI_TOKEN": "LA_CLAVE" }
       }
     }
   }
   ```
   **Codex** (`~/.codex/config.toml`):
   ```toml
   [mcp_servers.dypai-box]
   command = "bun"
   args = ["/Users/TU_USUARIO/dypai-mcp.ts"]
   env = { DYPAI_URL = "https://admin.ejemplo.com", DYPAI_TOKEN = "LA_CLAVE" }
   ```
   La conexión se llama `dypai-box`. Si tenías conectado el DYPAI de la nube (un MCP llamado `dypai`), puedes quitarlo: `claude mcp remove dypai` (en Claude Desktop, Cursor o Codex, borra su bloque `"dypai"` del fichero).
4. Pídele cosas: *«En la app tienda, añade un listado de pedidos con su total»*. La IA trae la app (`pull`, a `~/dypai-apps/tienda`), lee las instrucciones (`AGENTS.md`), cambia los ficheros, la sube (`push`), la prueba (`test_endpoint`) y publica la web (`deploy`).

Lo que puede hacer la IA: `list_apps`, `pull`, `push`, `versions`, `restore`, `migrate`, `deploy`, `execute_sql`, `test_endpoint`, `logs`; para las claves de servicios, `list_credentials`, `credential_types`, `save_credential`, `delete_credential`, `save_secret`, `delete_secret`, `set_sign_in`, `sign_in_status`; para el dominio propio, `add_domain`, `check_domain`, `list_domains`, `remove_domain`; y `how_to`, unas recetas paso a paso que la IA consulta antes de hacer algo nuevo. Las claves que le pegues las guarda cifradas en el servidor: **ni tú ni la IA pueden volver a leerlas**, solo usarlas o cambiarlas. Si algo no compila, `push` no cambia nada. `execute_sql` solo lee, salvo que la IA te pida permiso para cambiar datos. `restore` vuelve al código de una versión anterior; los datos no se tocan (para recuperar también los datos, usa una copia de seguridad).

Lo mismo desde el servidor, sin IA:

| Comando | Qué hace |
|---|---|
| `./dypai pull tienda` | Descarga la app a `./tienda` (`--overwrite` para reemplazar) |
| `./dypai push tienda -m "qué cambió"` | Compila, aplica migraciones nuevas, publica y guarda una versión |
| `./dypai versions tienda` / `./dypai restore tienda 3` | Versiones / volver a la 3 |
| `./dypai migrate tienda` | Aplica las migraciones nuevas de la última versión |
| `./dypai deploy tienda` / `--rollback` | Compila la web (Vite) y la publica / vuelve a la anterior |

**Seguridad.** La API de administración (`admin.<tu dominio>`) solo acepta la clave o una sesión del panel, y Caddy la sirve con HTTPS. Con `localhost` va por http: úsalo solo para pruebas en tu ordenador. Quien tenga la clave puede cambiar el código y los datos de todas las apps. La web se compila dentro del servidor con el código de tu app: como el resto, es para tus propias apps.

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

### Mudarte desde DYPAI cloud (con un código)

Antes necesitas un servidor con DYPAI instalado (mira «Empieza aquí»: servidor, dominio e instalación). Si no tienes dominio, consigue uno: lo pide la instalación y cuesta unos 10 € al año.

1. En DYPAI, entra en tu app, ve a **«Llévate tu app»** y pulsa **«Preparar mi app»**. En uno o dos minutos te aparece un mensaje para copiar con tu **código de mudanza** (empieza por `dypai-move-`). Vale 7 días. Trátalo como una contraseña. **Si tienes varias apps**, ahí mismo se ven todas: un solo botón las prepara todas y el mensaje lleva un código por app. Van todas al mismo servidor.
2. Pega ese mensaje a tu Claude (u otra IA): sabe hacer el resto. O, en el servidor:
   ```bash
   cd /opt/dypai/selfhost
   ./dypai import-cloud          # te pide el código sin mostrarlo
   ```
   El servidor descarga la app, la comprueba, la importa y borra el fichero descargado. La web de la app pasa a hablar con **tu** servidor, no con la nube.
3. Pruébala en la dirección que te da. Mientras tanto la app **sigue funcionando en la nube**, y lo que la gente haga allí a partir de ahora todavía no está aquí.

   **Sus tareas programadas y sus bots llegan apagados.** La nube los sigue ejecutando: encendidos en los dos sitios, cada tarea correría dos veces (una sincronización con Stripe, un correo a tus clientes…) y el bot de Telegram dejaría de contestar en la nube antes de tiempo. El informe de la importación los enumera. Para verlos: `./dypai schedules tienda`. Si de verdad los quieres encendidos desde el principio (porque en la nube ya no corren): `./dypai import-cloud --schedules-on`.
4. **El día del cambio**, en un momento tranquilo: pulsa «Preparar otra vez», importa el **código nuevo** (la app se actualiza, no se duplica) y justo después apunta tu dominio a este servidor. Lo que entre en la nube entre el código nuevo y el cambio de dominio se pierde: cuanto más seguidos, mejor. Después **apaga las tareas programadas en DYPAI cloud y enciéndelas aquí**:
   ```bash
   ./dypai schedules tienda on --all      # o una sola: ./dypai schedules tienda on <nombre>
   ```
   (o pídeselo a tu IA: herramienta `set_schedules`). Lo que enciendas aquí se queda encendido aunque vuelvas a importar la app. Un `push` tampoco enciende nada que hayas dejado apagado. Los webhooks de entrada (Stripe, un formulario…) no corren solos: empiezan a llegar aquí cuando el servicio apunta a la dirección nueva.
5. **Si tu app usaba la IA de DYPAI** («IA gestionada»), aquí necesita tu propia clave: mira «Inteligencia artificial con OpenRouter». Los correos de acceso (verificar, cambiar contraseña) también: mira «Correo».

Si algo falla a mitad, vuelve a lanzar la importación con el mismo código: puede usarse varias veces durante esos 7 días.

#### Con Hostinger, sin que la persona escriba nada (instrucciones para su IA)

Muchas personas que se mudan no saben nada de servidores. Si eres la IA que la ayuda (Claude Code, Codex…), **haz tú cada paso**: nunca le pidas que escriba órdenes. Pregúntale antes de pagar, borrar o cambiar algo importante, y háblale con palabras sencillas, de una cosa en una.

1. **Lo que compra la persona en [Hostinger](https://www.hostinger.com/es/servidor-vps)** (lo paga ella, con su tarjeta): un servidor **VPS** y, si no tiene, un **dominio** en la misma cuenta, así puedes poner tú sus registros. Avísale de que Hostinger ofrece extras al pagar: no le hacen falta. El plan, según lo que pesen **todas** sus apps juntas (su mensaje ya trae el que le recomendamos):

   | Sus apps | Plan |
   |---|---|
   | 1 a 3 apps, menos de 20 GB entre todas | **KVM 2** (2 núcleos, 8 GB) |
   | 4 a 8 apps, hasta 60 GB, o alguna con potencia «medium» en DYPAI | **KVM 4** (4 núcleos, 16 GB) |
   | 9 apps o más, más de 60 GB, o alguna «high» | **KVM 8** (8 núcleos, 32 GB) |

   Si alguna tiene mucho uso (muchos usuarios a la vez, muchos ficheros o mucha IA), coge uno más. Hostinger deja subir de plan más tarde.
2. **La llave**: pídele un **API token** de Hostinger. Se crea en hPanel, en el apartado **API** de su cuenta; se enseña una sola vez. Con él usas la [API de Hostinger](https://developers.hostinger.com) (cabecera `Authorization: Bearer <token>`) o su [servidor MCP oficial](https://github.com/hostinger/api-mcp-server).
3. **El servidor**: busca su VPS en la API. Si está sin instalar, instálalo con **Ubuntu 24.04** y una clave SSH que generes en su ordenador (así entras tú, sin contraseñas que copiar).
4. **El dominio**: con la API de DNS de Hostinger crea los registros A de «El dominio de tu servidor» (`admin`, `files`, `*` y `api.<app>`, todos a la IP del VPS). Si el dominio está en otra empresa, guíale tú pantalla a pantalla (mira la tabla de «Poner tu dominio»). Los registros pueden tardar de minutos a unas horas: espera y díselo con calma.
5. **Instalar DYPAI**, por SSH: `curl -fsSL https://raw.githubusercontent.com/lorengarcialv25/dypai/main/selfhost/install.sh | sh -s -- --yes --domain <su dominio> --email <su correo>`. Apunta la **contraseña del panel** que enseña al final.
6. **Traer la app**: `cd /opt/dypai/selfhost && ./dypai import-cloud <código>`. Si trae varias apps, una detrás de otra, cada una con su código, en el mismo servidor; si una falla, sigue con las demás y vuelve luego a ella.
7. **Dejar funcionando lo que la app usaba en DYPAI**: el correo (`./dypai mail setup`, para que lleguen «recuperar contraseña» y compañía), la IA con su propia clave (OpenRouter), «Entrar con Google» y Stripe (sus webhooks deben apuntar a la dirección nueva). Si necesitas una clave suya, dile dónde se saca, paso a paso. Comprueba con `./dypai doctor`.
8. **Copia de seguridad diaria**: `./dypai backup schedule 03:30` (mejor con `--upload`, si tiene dónde guardarla fuera).
9. **Al terminar**, dile: la dirección nueva de su app, la contraseña de su panel (que la guarde), qué decir a sus clientes (la dirección cambia) y que **el día del cambio** prepare la app otra vez en DYPAI y te dé el código nuevo: con `./dypai import-cloud <código nuevo>` la app se actualiza con los últimos datos.

Si tu servidor no tiene que hablar con la nube de DYPAI de siempre, cambia la dirección con `DYPAI_CLOUD_URL` en `.env`.

### Con un fichero `.dypai`

1. Consigue el fichero de tu app (`.dypai`) y la **contraseña** con la que se protegió:
   - Desde DYPAI cloud: mejor con el código de arriba.
   - Desde otro servidor tuyo: `./dypai export tienda` (te pedirá una contraseña de al menos 12 caracteres).
2. Copia el fichero al servidor nuevo y ejecuta:
   ```bash
   ./dypai import tienda.dypai
   ```
   Si quieres otro nombre o tu propio dominio: `./dypai import tienda.dypai --slug tienda --domain mitienda.com`.
3. Al terminar te dice qué registros DNS crear y si hay algo de la app que aquí no funciona (por ejemplo, IA gestionada por DYPAI o correos de DYPAI) y qué hacer. También avisa de lo que la app tiene que cambiar: endpoints cuyo SQL escribe en las tablas de usuarios (`auth.*`, aquí de solo lectura para el SQL de la app: se usa la API de administración de usuarios, `/api/v0/admin/users`) o un rol de registro por defecto que no existe (el registro de usuarios nuevos responde «no disponible» hasta que lo crees).
4. Si el fichero viene de DYPAI cloud, sus tareas programadas y bots llegan apagados, como con el código (`--schedules-on` para traerlos encendidos).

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

**Un remitente para todo el servidor.** Todas las apps envían desde el remitente y la cuenta que pones aquí; el nombre que se ve es el de cada app. El remitente y las credenciales de correo que una app tenía en DYPAI cloud (en su configuración de acceso) no se usan aquí todavía. Si dos apps necesitan remitentes de dominios distintos, de momento hace falta un servidor por dominio o un proveedor que acepte los dos.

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
- **Un solo dominio base y una sola dirección de ficheros por servidor.** Cada app puede tener además su dominio propio (`./dypai domain add`), pero los ficheros públicos de todas salen por `files.<dominio del servidor>`.
- «Entrar con Google» con la cuenta de Google de DYPAI, PDFs gestionados y cobros de DYPAI: son servicios de la nube. (Entrar con Google con **tu** cuenta de Google sí funciona: `./dypai auth google`.)

## Seguridad: lo que conviene saber

- La máquina es para **tus** apps. Aun así, el código de una app no llega a las llaves del servidor: el JavaScript de los endpoints se ejecuta en un contenedor aparte (`jsrunner`) sin claves, sin Internet y con un usuario distinto por app; la compilación y la web (`push`, `deploy`) se ejecutan con un usuario sin privilegios y sin claves. **Importar (`./dypai import`) un fichero `.dypai` restaura su base de datos como administrador: importa solo ficheros en los que confíes.** Más detalle en `SECURITY.md`.
- **Cada app solo ve su propia base de datos.** El SQL de una app (sus endpoints, su código, el editor SQL) se ejecuta con un usuario de base de datos propio de esa app, sin permisos de administrador. Aunque una app tuviera un fallo, no puede leer los datos de otra app ni las claves del servidor.
- Solo están abiertos a Internet los puertos 80 y 443 (Caddy). La base de datos, Redis y el almacenamiento no se publican. Las rutas internas del motor no se pueden llamar desde fuera.
- Las webs y APIs se sirven con HTTPS obligatorio (HSTS) y cabeceras de seguridad. La API de cada app solo acepta llamadas con cookie de sesión desde su propia web (otra app del mismo dominio no puede leer las sesiones).
- La API de administración (`admin.<tu dominio>`) no hace nada sin la clave de `./dypai token` o sin entrar en el panel con tu usuario y contraseña. Quien tenga esa clave, o tu contraseña del panel, controla todas tus apps: si se filtra la clave, «Cambiar la clave» en el panel (o `./dypai token --rotate`); si se filtra la contraseña, `./dypai panel password`.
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
| `admin/commands/import.*`, `export/`, `api/src/importcloud.ts` | `./dypai import` / `import-cloud` / `export` y el exportador de la nube. Formato del fichero: `export/FORMAT.md` |
| `panel-ui/`, `api/src/panel/` | El panel web (`admin.<dominio>/`): React + Vite + Tailwind con los componentes y el tema de la web de DYPAI (ver `panel-ui/README.md`). Se compila dentro de la imagen del servicio `api`, que lo sirve. Usuario y contraseña (argon2id), sesiones y la clave de la IA viven en `dypai_registry` (`selfhost_panel*`); `.env` guarda una copia de la clave que `./dypai` mantiene al día |
| `api/`, `mcp/` | API de administración (servicio `api`: pull/push/versiones/deploy) y el cliente MCP/CLI de un solo fichero. `api/vendor/backend-compiler` es el compilador de la nube copiado con `api/vendor-compiler.sh` |
| `install.sh` | Instalador para Ubuntu/Debian (`--dry-run` enseña lo que haría). Descarga el paquete de la última versión publicada en GitHub (`DYPAI_PACKAGE_URL` para otra) |
| `lib/ops.sh` | `mail`, `backup`, `restore`, `doctor` (bash; las copias de ficheros usan `rclone/rclone` en un contenedor) |
| `admin/lib/tenant-role.ts` | Rol `tenant_<bd>` por app: el script de la nube (`registry/provision_tenant_sql_role.sql`, copiado tal cual) y la contraseña derivada de `PROJECT_SQL_ROLE_SECRET`. El motor corre con `PROJECT_SQL_ROLE_MODE=enforce` |
| `admin/lib/domains-core.ts`, `api/src/domains.ts`, `panel-ui/src/screens/domain.tsx` | Dominio propio por app (tabla `selfhost_domains`): limpiar lo escrito, `www`↔sin `www`, DNS público (`PUBLIC_DNS`, por defecto 1.1.1.1/8.8.8.8/9.9.9.9) contra `PUBLIC_IP` (o api.ipify.org), activación, re-comprobación cada `DOMAIN_RECHECK_SECONDS` (300; tras dos días, cada hora) y el asistente del panel (`panel-ui/src/lib/domain-providers.ts`: menús por empresa) |
| `admin/lib/caddy-hardening.ts` | HSTS, cabeceras, límites de tamaño, rutas internas cerradas, `TLS_MODE=internal` |
| `test/all.sh` | Lanza las ocho pruebas siguientes una tras otra, cada una desde cero |
| `test/smoke.sh` | Prueba completa: instala desde cero en un proyecto aparte, crea una app, prueba endpoints, auth, base de datos, ficheros y cron, y lo borra todo |
| `test/hardening.sh` | Roles por app (aislamiento), correo contra un Mailpit local, cabeceras de Caddy, `doctor`, HTTPS con CA interna y copia → borrado → restauración |
| `test/import.sh` | Exportación desde una nube falsa (subida como el Job del Core) → `./dypai import-cloud` contra un Core falso (`test/fakecore.ts`), `./dypai import`, caja → caja y la tool MCP `import_from_cloud`, con el rol de la app en modo `enforce` |
| `test/edit.sh` | Prueba de edición: pull, push, migraciones, versiones, restore, deploy y el MCP por stdio |
| `test/credentials.sh` | Claves y secretos: guardarlos (CLI, API, MCP), que un endpoint los use de verdad contra un servicio falso local (`test/fakeapi.ts`), que nunca se devuelvan, que otra app no los vea, `${secrets.X}` y «Entrar con Google» |
| `test/panel.sh` | El panel: login bueno y malo, bloqueo por intentos, caducidad de la sesión, CSRF, todo 401 sin sesión, la clave solo con sesión, credenciales sin valores, crear app, cambiar la clave (la vieja deja de valer en el MCP), cabeceras y `./dypai panel password` |
| `test/domains.sh` | Dominio propio: qué se acepta de lo que escribe la persona, nada servido ni certificado hasta que el DNS público (un DNS falso, `test/fakedns.ts`, vía `PUBLIC_DNS`) apunta aquí, activación con «Comprobar» y sola, redirección `www`, CORS y auth desde el dominio, certificado de la CA interna, quitarlo, `./dypai domain` y las tools MCP |
| `test/security.sh` | Los ataques de `SECURITY.md` como pruebas: escape de `node:vm`, `RESET ROLE` en `execute_sql`, código en compilación y build, rutas internas, otra app, CORS, logs |

Correo: con `MAIL_TRANSPORT=smtp` el motor envía por `SMTP_HOST`… (`engine/src/core/mail-transport.ts`) en lugar de Resend/relay, y no anota el consumo en el control plane. Los enlaces usan `APP_PUBLIC_URL_TEMPLATE` (`https://{slug}.ejemplo.com`) en vez de `*.dypai.app`. Sin esas variables, el motor se comporta igual que en la nube.

Cómo encuentra el motor cada app: Caddy recibe `api.<dominio>` y reenvía al motor con `Host: <project-id>.engine.local`. El motor lee la configuración de esa app en `dypai_registry` (las claves van cifradas con `PLATFORM_ENCRYPTION_KEY`) y se conecta a la base de datos de la app.
