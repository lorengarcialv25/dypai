# Panel de DYPAI (`admin.<tu-dominio>`)

El panel web de la caja: entrar, ver tus apps, crear una, conectar tu IA, tu dominio, servicios, versiones y la mudanza desde DYPAI cloud.

Es **React + Vite + TypeScript + Tailwind**, con componentes al estilo **shadcn/ui** (Radix por debajo) e iconos **lucide-react**: el mismo stack, tema y tokens que la web de DYPAI. Quien instala DYPAI no necesita nada de esto: el panel se compila dentro de la imagen Docker del servicio `api` (`api/Dockerfile`) y el api sirve el `dist/`.

## Desarrollar

```bash
cd selfhost/panel-ui
bun install
bun run dev        # http://localhost:5173
```

`bun run dev` manda las llamadas al api (`/panel/api`, `/v1`, `/dypai-mcp.ts`) a una caja que esté funcionando. Por defecto, `http://admin.localhost` (la que arranca `./dypai up` en tu máquina). Para usar otra:

```bash
DYPAI_PANEL_API=http://admin.localhost:18580 bun run dev
```

Entras con el usuario y la contraseña de esa caja (`./dypai panel`).

- `bun run typecheck`: comprueba los tipos.
- `bun run build`: genera `dist/`, que no se sube al repo.

Las pruebas de verdad son las de la caja: `selfhost/test/panel.sh` (login, sesión, CSRF, cabeceras, que el panel se sirve bien) y `selfhost/test/all.sh`.

## Dónde está cada cosa

```
src/
  styles/globals.css      EL TEMA: colores, sombras, radio, modo oscuro (variables CSS)
  components/ui/          Piezas reutilizables: button, card, badge, input, label,
                          dialog, tabs, tooltip, toast, alert, copy (bloques de
                          código y botón copiar), steps (pasos y stepper), confirm
  components/layout/      El marco: barra lateral (shell), cabecera de página,
                          selector de app (app-scope), enlaces
  screens/                Una pantalla por fichero: login, apps, create-app,
                          connect, services, domain, versions, move, help
  lib/                    api.ts (llamadas con sesión y CSRF), router.ts,
                          format.ts, theme.ts, domain-providers.ts
tailwind.config.ts        Nombres de Tailwind para las variables del tema
```

## Cambiar el tema

Todo el color vive en `src/styles/globals.css`, en variables CSS:

- **Primitivas** (`--p-brand-600`, `--p-neutral-200`…): la paleta. Son las mismas que la web de DYPAI.
- **Tokens semánticos** (`--background`, `--foreground`, `--btn-brand`, `--success`…): lo que usan los componentes. Para cambiar el color de marca, cambia `--btn-brand`, `--btn-brand-hover` y `--brand-accent` (en `:root` y en `.dark`).
- **Radio**: `--radius` (10 px). La escala sale de ahí: 4, 6, 8, 10, 12 y 16 px.
- **Sombras**: `--shadow-crisp`, `--shadow-crisp-card`, `--shadow-crisp-raised` y `--shadow-lifted`.
- **Tipografía**: DM Sans variable, empaquetada (`@fontsource-variable/dm-sans`, sin Google Fonts). Los pesos están remapeados como en la web: `font-medium` = 450 y `font-semibold` = 500; la jerarquía la marca el tamaño (12, 13, 14 base, 16, 20 y 24 px).

Los colores se escriben como tripletes HSL (`221 83% 53%`) para que Tailwind pueda aplicar opacidad (`bg-success/10`).

**Contraste:** cada color de texto lleva al lado su contraste. Mantenlo en 4,5 o más (WCAG AA).

## Reglas de diseño

1. **Un solo botón de marca (`variant="brand"`) por pantalla**: la acción principal. El resto, `outline`, `soft` o `ghost`.
2. **El color nunca va solo.** Un estado lleva icono + palabra (`<StatusBadge kind="ok">Funciona</StatusBadge>`). Hay personas daltónicas usando esto.
3. **Español llano.** Para dueños de peluquerías, cafeterías y consultas, no para programadores: «tu dirección», no «endpoint».
4. **Nada inline.** La CSP del panel es `script-src 'self'; style-src 'self'` sin `unsafe-*`. Por eso:
   - no uses librerías que metan una etiqueta `<style>` (Sonner, Radix Select, Radix Dialog con su bloqueo de scroll…). `Dialog` usa el `<dialog>` nativo, `NativeSelect` el `<select>` nativo y los toasts son propios;
   - nada de CDNs: fuentes, iconos e imágenes van en el paquete.
   - Poner `style={{…}}` desde React sí funciona (va por CSSOM), pero preferimos clases de Tailwind.

## Añadir una pantalla

1. Crea `src/screens/mi-pantalla.tsx` y exporta un componente que reciba `{ params }`. Empieza con `<PageHeader title="…" description="…" />`: un h1 y una frase que diga para qué sirve.
2. Si es «de una app», envuélvela en `<AppScope screen="…" params={params} …>{(app) => …}</AppScope>`: carga las apps y pone el selector.
3. Añade la ruta en `src/lib/router.ts` (`SCREEN_PATHS`), la pantalla en `src/App.tsx` (`SCREENS`) y el enlace en la barra (`NAV` de `src/components/layout/shell.tsx`).
4. Añade la misma ruta a `SCREEN_RE` en `selfhost/api/src/panel/routes.ts`, para que el servidor devuelva el panel si alguien recarga esa dirección.
5. Llama al api con `api("GET", "/v1/…")` de `src/lib/api.ts`: ya lleva la sesión y el token CSRF.

## Licencias de terceros

Van dentro del paquete compilado:

- **DM Sans** (© 2014 The DM Sans Project Authors): SIL Open Font License 1.1, que permite empaquetarla y redistribuirla con el programa. Texto completo en `public/THIRD_PARTY_NOTICES.txt`, que va dentro del `dist/` de la imagen.
- **Lucide** (iconos): ISC. **Radix UI**: MIT. **React**: MIT. **clsx** y **tailwind-merge**: MIT. **class-variance-authority**: Apache-2.0.
