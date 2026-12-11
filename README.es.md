<p align="center">
  <img src="selfhost/panel-ui/public/dypai-logo.svg" width="72" alt="DYPAI logo">
</p>

<h1 align="center">DYPAI</h1>

<p align="center"><b>El backend de tus apps, en tu propio servidor.</b><br>Base de datos, usuarios, ficheros, cron, la web de cada app y un servidor MCP para tu IA. Con un solo Docker Compose.</p>

<p align="center"><a href="README.md">English</a> · <a href="selfhost/README.md">Guía completa</a> · <a href="LICENSE">AGPL-3.0</a></p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/panel-apps-dark.png">
    <img src="docs/images/panel-apps.png" width="860" alt="El panel de DYPAI: tus apps, sus dominios, servicios y versiones">
  </picture>
</p>

DYPAI pone el backend de tus apps en **un servidor tuyo**: un motor de
workflows para los endpoints de tu API, una base de datos Postgres por app,
usuarios (auth), ficheros, tareas programadas (cron), la web de cada app y
un servidor MCP para que tu IA (Claude, Cursor, Codex…) edite tus apps.
Varias apps comparten la misma máquina.

Todo funciona con Docker Compose. Sin Kubernetes y sin cuenta en ninguna nube.

## En tres comandos

En una máquina con Docker (Linux o macOS; 4 GB de RAM como mínimo, mejor 8):

```bash
git clone https://github.com/lorengarcialv25/dypai.git dypai && cd dypai/selfhost
./dypai up              # la primera vez construye las imágenes y crea .env con claves aleatorias
./dypai new-app tienda  # crea una app llamada "tienda"
```

Abre <http://tienda.localhost>. `./dypai status` te dice qué está en marcha
y `./dypai help` lista todos los comandos.

**Guarda una copia de `selfhost/.env`**: lleva las claves que cifran los
secretos de tus apps.

La guía completa (dominio propio y HTTPS, copias de seguridad, correo,
importar una app, conectar tu IA) está en
[`selfhost/README.md`](selfhost/README.md).

## ¿Vienes de DYPAI cloud?

En DYPAI, entra en tu app → **«Llévate tu app»** → **«Preparar mi app»** y
pega el mensaje que te sale en tu Claude (o la IA que uses): te guía para
alquilar un servidor, instalar DYPAI y traer tu app con sus datos, usuarios y
web. Si prefieres hacerlo tú, en un servidor Ubuntu nuevo:

```bash
curl -fsSL https://raw.githubusercontent.com/lorengarcialv25/dypai/main/selfhost/install.sh | sh
cd /opt/dypai/selfhost && ./dypai import-cloud     # te pide el código de mudanza
```

Todos los pasos: [Mudarte desde DYPAI cloud](selfhost/README.md#mudarte-desde-dypai-cloud-con-un-código).

## Conecta tu IA

El panel te guía para conectar Claude Code, Claude Desktop, Cursor o Codex.
Luego le pides cosas como *«Enséñame qué apps tengo en mi servidor»* o
*«Añade una tabla de reservas a mi app tienda»*.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/panel-connect-ai-dark.png">
    <img src="docs/images/panel-connect-ai.png" width="760" alt="Conectar Claude Code a tu servidor DYPAI">
  </picture>
</p>

## Qué no incluye

Este repositorio es la caja autoalojada. No incluye el panel web ni el
Studio, el control plane, la facturación, la IA gestionada (usa tus propias
claves), el inicio de sesión con Google gestionado, los PDF gestionados, el
Stripe gestionado, el relay de correo (usa tu SMTP o Resend) ni el sandbox
de JavaScript de la nube: aquí el JavaScript de tus apps corre en un
contenedor aparte (`jsrunner`) sin claves ni Internet. La caja es para
**tus** apps: lee [SECURITY.md](SECURITY.md) antes de alojar código ajeno.

## Contribuir y seguridad

Lee [CONTRIBUTING.md](CONTRIBUTING.md) (en inglés). Las vulnerabilidades se
comunican en privado: [SECURITY.md](SECURITY.md).

## Licencia

Software libre bajo la **GNU Affero General Public License v3.0**
(`AGPL-3.0-only`), ver [LICENSE](LICENSE). Si ofreces una versión
modificada como servicio en red, debes ofrecer su código a sus usuarios.

Componentes de terceros y sus licencias: [NOTICE](NOTICE).
