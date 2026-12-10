/**
 * Lectura del directorio central de un ZIP, sin descomprimir nada.
 *
 * XLSX y DOCX son contenedores ZIP, y sus parsers (SheetJS, mammoth) hacen el
 * inflate por dentro: no admiten un contador de bytes, así que no se les puede
 * poner un techo desde fuera. Lo que sí podemos hacer es mirar antes de
 * entregarles los bytes: el directorio central declara cuántas entradas hay y
 * cuánto ocupa cada una descomprimida. Es la comprobación barata que hace
 * ClamAV con MaxFiles / MaxScanSize.
 *
 * Los tamaños declarados pueden mentir — un ZIP malicioso puede declarar poco y
 * traer mucho — por eso esto vale COMBINADO con el tope de bytes de entrada, no
 * en solitario. Un fichero pequeño que declara poco sólo puede expandir hasta
 * ~1032x su tamaño (máximo teórico de deflate), y el tope de entrada acota ese
 * peor caso.
 *
 * A propósito sin dependencias: cada librería nueva que procesa bytes hostiles
 * es superficie de ataque nueva, que es justo la mordida que ya tenemos con
 * `xlsx@0.18.5`. Son cien líneas de formato bien documentado. DYP-271.
 */

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_FILE_SIGNATURE = 0x02014b50;
const LOCAL_FILE_SIGNATURE = 0x04034b50;

/** Registro EOCD sin comentario. */
const EOCD_MIN_SIZE = 22;
/** El comentario final del ZIP cabe en 16 bits, así que el EOCD está en los últimos 64K + 22. */
const MAX_EOCD_SEARCH = 0xffff + EOCD_MIN_SIZE;
/** Parte fija de una entrada del directorio central. */
const CENTRAL_FILE_HEADER_SIZE = 46;
/** Centinela de ZIP64: el valor real vive en un campo extra que no interpretamos. */
const ZIP64_SENTINEL_32 = 0xffffffff;
const ZIP64_SENTINEL_16 = 0xffff;

export interface ZipInspection {
  entries: number;
  /** Suma de tamaños descomprimidos declarados por el directorio central. */
  declaredUncompressedBytes: number;
  /** true cuando el ZIP usa ZIP64: los tamaños reales no se pueden verificar aquí. */
  unverifiable: boolean;
}

/** ¿Empieza por la firma de un ZIP local? XLSX, DOCX y ODS lo hacen; XLS binario no. */
export function looksLikeZip(bytes: Buffer): boolean {
  return bytes.length >= 4 && bytes.readUInt32LE(0) === LOCAL_FILE_SIGNATURE;
}

function findEndOfCentralDirectory(bytes: Buffer): number {
  const start = Math.max(0, bytes.length - MAX_EOCD_SEARCH);
  for (let offset = bytes.length - EOCD_MIN_SIZE; offset >= start; offset -= 1) {
    if (bytes.readUInt32LE(offset) === EOCD_SIGNATURE) return offset;
  }
  return -1;
}

/**
 * Inspecciona el ZIP. Devuelve `null` cuando los bytes no son un ZIP en
 * absoluto; para un ZIP que no se puede leer devuelve `unverifiable: true`,
 * nunca un "todo bien" silencioso: quien llama decide, y decide cerrando.
 */
export function inspectZip(bytes: Buffer): ZipInspection | null {
  if (!looksLikeZip(bytes)) return null;

  const eocd = findEndOfCentralDirectory(bytes);
  if (eocd < 0) {
    return { entries: 0, declaredUncompressedBytes: 0, unverifiable: true };
  }

  const totalEntries = bytes.readUInt16LE(eocd + 10);
  const centralDirectorySize = bytes.readUInt32LE(eocd + 12);
  const centralDirectoryOffset = bytes.readUInt32LE(eocd + 16);

  if (
    totalEntries === ZIP64_SENTINEL_16
    || centralDirectorySize === ZIP64_SENTINEL_32
    || centralDirectoryOffset === ZIP64_SENTINEL_32
  ) {
    return { entries: totalEntries, declaredUncompressedBytes: 0, unverifiable: true };
  }

  if (centralDirectoryOffset + centralDirectorySize > bytes.length) {
    return { entries: totalEntries, declaredUncompressedBytes: 0, unverifiable: true };
  }

  let declaredUncompressedBytes = 0;
  let entries = 0;
  let unverifiable = false;
  let cursor = centralDirectoryOffset;
  const end = centralDirectoryOffset + centralDirectorySize;

  while (cursor + CENTRAL_FILE_HEADER_SIZE <= end) {
    if (bytes.readUInt32LE(cursor) !== CENTRAL_FILE_SIGNATURE) {
      unverifiable = true;
      break;
    }

    const uncompressedSize = bytes.readUInt32LE(cursor + 24);
    const nameLength = bytes.readUInt16LE(cursor + 28);
    const extraLength = bytes.readUInt16LE(cursor + 30);
    const commentLength = bytes.readUInt16LE(cursor + 32);

    // Tamaño en centinela = el real vive en el campo extra ZIP64. No lo
    // interpretamos: se marca como no verificable y decide quien llama.
    if (uncompressedSize === ZIP64_SENTINEL_32) {
      unverifiable = true;
    } else {
      declaredUncompressedBytes += uncompressedSize;
    }

    entries += 1;
    cursor += CENTRAL_FILE_HEADER_SIZE + nameLength + extraLength + commentLength;
  }

  // El directorio dice una cosa y las entradas leídas otra: no nos fiamos.
  if (entries !== totalEntries) unverifiable = true;

  return { entries: Math.max(entries, totalEntries), declaredUncompressedBytes, unverifiable };
}
