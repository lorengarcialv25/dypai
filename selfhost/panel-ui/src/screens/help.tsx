// «Ayuda»: phrases to say to your Claude, ready to copy.
import { Lightbulb, MessageSquareText } from "lucide-react";
import { to } from "@/lib/router";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { CopyButton, Mono } from "@/components/ui/copy";
import { Link } from "@/components/layout/link";
import { PageHeader } from "@/components/layout/page";

const PHRASES: [string, string[]][] = [
  ["Para empezar", ["Enséñame qué apps tengo en mi servidor.", "Explícame qué hace la app tienda, sin tecnicismos."]],
  ["Cambiar tu app", [
    "En la app tienda, añade un formulario de contacto que guarde los mensajes y enséñamelos en una lista.",
    "Cambia el color principal de la web de tienda a verde y publícala.",
    "Añade a tienda una página con mis horarios y mi teléfono.",
  ]],
  ["Conectar servicios", [
    "Quiero que tienda conteste preguntas de los clientes con IA. Dime qué clave necesito y dónde la saco.",
    "Conecta Stripe a tienda para poder cobrar.",
    "Activa «Entrar con Google» en tienda.",
  ]],
  ["Si algo va mal", [
    "Algo no funciona en tienda: mira qué pasa y arréglalo.",
    "Deshaz el último cambio de tienda.",
    "¿Cuántos usuarios se han registrado en tienda esta semana?",
  ]],
];

export function HelpScreen() {
  return (
    <>
      <PageHeader title="Ayuda" description={<>Tu Claude hace el trabajo: tú le dices lo que quieres, como a una persona. Si todavía no lo has conectado, ve a <Link href={to("conectar")} className="text-brand-accent underline">Conectar tu IA</Link>.</>} />
      <div className="grid gap-4 md:grid-cols-2">
        {PHRASES.map(([title, list]) => (
          <Card key={title}>
            <CardHeader><CardTitle>{title}</CardTitle></CardHeader>
            <CardContent>
              <ul className="phrases divide-y">
                {list.map((p) => (
                  <li key={p} className="flex items-start gap-3 py-3 first:pt-0 last:pb-0">
                    <MessageSquareText className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="flex-1 text-body">«{p}»</span>
                    <CopyButton text={p} size="xs" variant="ghost" />
                  </li>
                ))}
              </ul>
            </CardContent>
          </Card>
        ))}
      </div>
      <Card className="mt-6">
        <CardHeader className="flex-row items-center gap-3"><Lightbulb className="size-5 text-warning" aria-hidden /><CardTitle>Cosas útiles</CardTitle></CardHeader>
        <CardContent>
          <ul className="list-disc space-y-2 pl-5 text-body marker:text-muted-foreground">
            <li>Tu IA nunca te pedirá que escribas comandos: solo decisiones y, a veces, la clave de un servicio.</li>
            <li>Cada cambio queda guardado como una versión: siempre puedes volver atrás en <Link href={to("versiones")} className="text-brand-accent underline">Versiones y copias</Link>.</li>
            <li>Si pierdes la contraseña de este panel, en el servidor: <Mono>./dypai panel password</Mono></li>
            <li>Para comprobar que tu dominio y los certificados están bien, en el servidor: <Mono>./dypai doctor</Mono></li>
          </ul>
        </CardContent>
      </Card>
    </>
  );
}
