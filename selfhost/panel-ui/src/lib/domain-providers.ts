// Where to change the records, by the company the domain was bought from.
// Same menus as the MCP recipe (mcp/dypai-mcp.ts, how_to "domain") and the
// README. Help links were opened and checked (Dec 2026); where no official
// page could be checked (Arsys) there is no link, only the menu's name.
// **text** = bold. {IP} = this server's address.

export interface Provider { id: string; name: string; mark: string; steps: string[]; help?: string | null }

export const PROVIDERS: Provider[] = [
  {
    id: "hostinger", name: "Hostinger", mark: "H",
    steps: [
      "Entra en **hPanel** y ve a **Dominios** → tu dominio → **DNS / Nameservers** (la «Zona DNS»).",
      "Si ya hay un registro **A** con nombre **@** (suele ser el de la página de «aparcado»), pulsa **Editar** y cambia el valor. Si no, añade uno nuevo.",
      "Tipo **A**, Nombre **@**, Apunta a **{IP}**. El TTL, déjalo como venga.",
      "Haz lo mismo con el nombre **www**.",
    ],
    help: "https://www.hostinger.com/es/support/4468886-como-administrar-registros-a-en-hpanel/",
  },
  {
    id: "godaddy", name: "GoDaddy", mark: "G",
    steps: [
      "Entra en tu cuenta → **Portafolio de dominios** → pulsa tu dominio → pestaña **DNS**.",
      "GoDaddy suele tener un registro **A** con nombre **@** y valor «Parked»: pulsa el **lápiz** de ese registro y pon **{IP}** en Valor.",
      "Si no lo hay: **Agregar nuevo registro** → Tipo **A**, Nombre **@**, Valor **{IP}** → **Guardar**.",
      "Para **www**: si es un **CNAME** que apunta a **@**, déjalo así. Si no, crea otro registro **A** con nombre **www** y valor **{IP}**.",
    ],
    help: "https://www.godaddy.com/es/help/agregar-un-registro-a-19238",
  },
  {
    id: "ionos", name: "IONOS (1&1)", mark: "I",
    steps: [
      "Entra en IONOS → **Menú** → **Dominios & SSL**.",
      "En la fila de tu dominio pulsa la **rueda dentada** (Acciones) → **DNS**.",
      "Solo puede haber un registro **A** por nombre: si ya hay uno con nombre **@**, edítalo o bórralo.",
      "**Añadir registro** → Tipo **A**, Nombre de host **@**, Valor **{IP}** → **Guardar**. Repite con **www**.",
    ],
    help: "https://www.ionos.es/ayuda/dominios/configurar-la-direccion-ip/conectar-el-dominio-con-una-direccion-ip-estatica/",
  },
  {
    id: "dondominio", name: "DonDominio", mark: "D",
    steps: [
      "Entra en tu **Área de cliente** → pulsa tu dominio → **Gestionar dominio**.",
      "Ve a **DNS** / **Zona DNS**.",
      "Añade (o edita) un registro de tipo **A** con nombre **@** (o vacío) y valor **{IP}**, y otro igual con nombre **www**.",
      "Si tu dominio usa «servidores DNS personalizados», los registros se cambian en esa otra empresa.",
    ],
    help: "https://dondominio.com/help/es/209/zona-dns/",
  },
  {
    id: "arsys", name: "Arsys", mark: "A",
    steps: [
      "Entra en el **Área de Cliente** → abre el **Panel de Control** de tu dominio.",
      "Ve a **Entradas DNS**.",
      "Añade (o edita) un registro de tipo **A** para tu dominio con valor **{IP}**, y otro para **www**.",
    ],
    help: null,
  },
  {
    id: "namecheap", name: "Namecheap", mark: "N",
    steps: [
      "Entra en Namecheap → **Domain List** → **Manage** al lado de tu dominio.",
      "Abre la pestaña **Advanced DNS** y busca **Host Records**.",
      "Borra los registros **URL Redirect** o de «parking» que tengan Host **@** o **www**.",
      "**Add New Record** → **A Record**, Host **@**, Value **{IP}** → pulsa el **✓** verde para guardar. Repite con Host **www**.",
    ],
    help: "https://www.namecheap.com/support/knowledgebase/article.aspx/319/2237/how-can-i-set-up-an-a-address-record-for-my-domain/",
  },
  {
    id: "cloudflare", name: "Cloudflare", mark: "C",
    steps: [
      "Entra en Cloudflare → pulsa tu dominio → **DNS** → **Records** (Registros).",
      "**Add record** (Añadir registro) → Type **A**, Name **@**, IPv4 address **{IP}**.",
      "**Importante:** en **Proxy status** pon la nube en **gris** («DNS only» / «Solo DNS»). Con la nube naranja tu servidor no puede sacar su certificado.",
      "Repite con Name **www**. Si ya existían registros para **@** o **www**, edítalos en lugar de crear otros.",
    ],
    help: "https://developers.cloudflare.com/dns/manage-dns-records/how-to/create-dns-records/",
  },
  {
    id: "squarespace", name: "Google Domains / Squarespace", mark: "S",
    steps: [
      "Google Domains pasó a **Squarespace**: entra en **Squarespace Domains** con la misma cuenta de Google.",
      "Pulsa tu dominio → **DNS**.",
      "En los registros predeterminados de Squarespace, borra los que tengan nombre **@** o **www**.",
      "En los registros personalizados añade: Tipo **A**, Nombre **@**, Datos **{IP}**; y otro igual con nombre **www**.",
    ],
    help: "https://support.squarespace.com/hc/es/articles/360002101888",
  },
  {
    id: "ovh", name: "OVHcloud", mark: "O",
    steps: [
      "Entra en OVHcloud → **Web Cloud** → **Dominios y DNS** → tu dominio.",
      "Abre la pestaña **Zona DNS**. Si ya hay un registro **A** sin subdominio, edítalo; si no, pulsa **Crear un registro**.",
      "Elige **A**, deja el **Subdominio** vacío y en **Destino** pon **{IP}** → **Siguiente** → **Agregar**.",
      "Repite con Subdominio **www**.",
    ],
    help: "https://docs.ovhcloud.com/es/guides/web-cloud/domains/dns-zone-a-record-creation",
  },
  {
    id: "other", name: "Otro / no lo sé", mark: "?",
    steps: [
      "¿No sabes dónde lo compraste? Busca en tu correo el email de la compra (escribe «dominio» o el nombre de tu dominio en el buscador del correo), o escribe tu dominio en **lookup.icann.org** y mira dónde pone «Registrar».",
      "En el panel de esa empresa busca **DNS**, **Zona DNS** o **Gestionar DNS**.",
      "Crea (o edita) un registro de tipo **A** con nombre **@** y valor **{IP}**, y otro igual con nombre **www**.",
    ],
    help: null,
  },
];
