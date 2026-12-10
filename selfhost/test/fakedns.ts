/**
 * A tiny fake PUBLIC DNS server for test/domains.sh: it answers A, AAAA and
 * CNAME questions from a JSON file the test rewrites between steps
 * (re-read on every question). The box asks it through PUBLIC_DNS, exactly
 * as it would ask 1.1.1.1, so the code under test is the real one.
 *
 *   records.json: { "mitienda.test": { "a": ["203.0.113.10"], "aaaa": [], "cname": null }, … }
 *   unknown name → NXDOMAIN; known name without that type → empty answer.
 *
 *   bun fakedns.ts <records.json> [port=53]
 */
import dgram from "node:dgram";
import { readFileSync } from "node:fs";

const file = process.argv[2];
const port = Number(process.argv[3] || 53);
type Rec = { a?: string[]; aaaa?: string[]; cname?: string | null };
const load = (): Record<string, Rec> => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return {}; } };

function readName(buf: Buffer, off: number): { name: string; next: number } {
  const labels: string[] = [];
  while (buf[off] !== 0) { const len = buf[off]; labels.push(buf.subarray(off + 1, off + 1 + len).toString()); off += len + 1; }
  return { name: labels.join(".").toLowerCase(), next: off + 1 };
}
const encName = (name: string) => Buffer.concat([...name.split(".").filter(Boolean).map((l) => Buffer.concat([Buffer.from([l.length]), Buffer.from(l)])), Buffer.from([0])]);
function ipv6(ip: string): Buffer {
  const [head, tail = ""] = ip.split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const parts = ip.includes("::") ? [...h, ...Array(8 - h.length - t.length).fill("0"), ...t] : h;
  const b = Buffer.alloc(16);
  parts.forEach((p, i) => b.writeUInt16BE(parseInt(p || "0", 16), i * 2));
  return b;
}
function rr(name: Buffer, type: number, data: Buffer): Buffer {
  const fixed = Buffer.alloc(10);
  fixed.writeUInt16BE(type, 0); fixed.writeUInt16BE(1, 2); fixed.writeUInt32BE(0, 4) /* TTL 0: the test changes answers at will */; fixed.writeUInt16BE(data.length, 8);
  return Buffer.concat([name, fixed, data]);
}
const addrRecords = (name: string, rec: Rec | undefined, qtype: number) =>
  qtype === 1 ? (rec?.a || []).map((ip) => rr(encName(name), 1, Buffer.from(ip.split(".").map(Number))))
  : qtype === 28 ? (rec?.aaaa || []).map((ip) => rr(encName(name), 28, ipv6(ip))) : [];

const sock = dgram.createSocket("udp4");
sock.on("message", (msg, from) => {
  try {
    const { name, next } = readName(msg, 12);
    const qtype = msg.readUInt16BE(next);
    const question = msg.subarray(12, next + 4);
    const db = load();
    const rec = db[name];
    const answers: Buffer[] = [];
    let rcode = 0;
    if (!rec) rcode = 3;
    else if (rec.cname) {
      answers.push(rr(encName(name), 5, encName(rec.cname)));
      if (qtype !== 5) answers.push(...addrRecords(rec.cname, db[rec.cname.toLowerCase()], qtype));
    } else answers.push(...addrRecords(name, rec, qtype));
    const head = Buffer.alloc(12);
    msg.copy(head, 0, 0, 2);
    head.writeUInt16BE(0x8580 | rcode, 2); // response, authoritative, recursion desired + available
    head.writeUInt16BE(1, 4); head.writeUInt16BE(answers.length, 6);
    sock.send(Buffer.concat([head, question, ...answers]), from.port, from.address);
  } catch (e) {
    console.error("fakedns:", e);
  }
});
sock.bind(port, "0.0.0.0", () => console.log(`fakedns on :${port} (${file})`));
