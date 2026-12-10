/**
 * Límites de lectura y descompresión para `file_extract`.
 *
 * Por qué existe esto: `file_extract` parsea bytes ajenos DENTRO del proceso
 * del engine, y en pool eso es `pool-engine` — réplicas de 2Gi compartidas por
 * todos los proyectos. Un OOM ahí no lo paga quien subió el fichero, lo pagan
 * los vecinos. Y no hace falta malicia: un xlsx legítimo de 300 MB produce el
 * mismo incidente que una bomba de descompresión. DYP-271.
 *
 * El vocabulario es prestado de ClamAV (MaxFileSize / MaxScanSize / MaxFiles /
 * AlertExceedsMax), que lleva veinte años resolviendo exactamente este problema.
 * Lo que NO copiamos es un guardia por ratio de compresión: un CSV legítimo
 * comprime 10-20x sin ser sospechoso, así que el ratio como guardia principal
 * corta clientes buenos. El guardia real es el techo absoluto de bytes más el
 * número de entradas del contenedor.
 *
 * Arranca en `shadow`: registra lo que habría cortado y no corta. Ese registro
 * ES la medición — el tamaño de fichero que pasa por este nodo no se persiste
 * en ningún sitio, así que no se puede medir a posteriori. Cuando una semana de
 * shadow diga que no corta nada legítimo, se pasa a `enforce`; el rollback es
 * devolver la variable a `shadow`.
 */
import { logger } from "../../../core/logger";

export type FileExtractLimitsMode = "shadow" | "enforce";

export const FILE_EXTRACT_LIMIT_KINDS = [
  "input_size",
  "archive_input_size",
  "archive_entries",
  "archive_output_size",
  "archive_unverifiable",
  "decompressed_size",
  "download_deadline",
] as const;
export type FileExtractLimitKind = (typeof FILE_EXTRACT_LIMIT_KINDS)[number];

export interface FileExtractLimits {
  mode: FileExtractLimitsMode;
  /** MaxFileSize: bytes que aceptamos leer, sea cual sea el formato. */
  maxInputBytes: number;
  /** MaxFileSize para contenedores ZIP (xlsx/docx), más estrecho: el parser expande ×5-10 en objetos JS. */
  maxArchiveInputBytes: number;
  /**
   * MaxScanSize: techo de bytes descomprimidos. Cubre los dos caminos — lo que
   * un ZIP declara en su directorio central y lo que gzip produce de verdad.
   */
  maxDecompressedBytes: number;
  /** MaxFiles: entradas dentro del contenedor. */
  maxArchiveEntries: number;
  /** Tope de reloj para la descarga desde storage. */
  downloadTimeoutMs: number;
}

const MB = 1024 * 1024;

/**
 * De dónde salen los números.
 *
 * Dos criterios, y el que manda es el segundo:
 *
 * 1. Memoria: un solo parseo no debería pasar de ~10% de la réplica (2Gi
 *    compartidos), y para los ZIP hay que dividir además por la expansión del
 *    parser en objetos JS (×5-10 sobre los bytes).
 * 2. **Event loop**: el engine ejecuta los workflows en línea, así que un
 *    parseo síncrono no consume «algo de CPU» — se queda el turno de todos los
 *    proyectos de la réplica mientras dura. Ese es el daño real, y es el que
 *    fija el tope de los contenedores ZIP.
 *
 * Medido el 1-sep-2026 con el SheetJS que corre hoy (portátil; en un vCPU del
 * clúster, entre dos y tres veces más): 0,8 MB → 30 ms · 7,8 MB → 196 ms ·
 * 31,8 MB → 833 ms. Con un presupuesto de ~250 ms de turno compartido, eso son
 * unos 4 MB de XLSX; el techo de las tallas grandes acepta ~1 s.
 *
 * Los formatos planos (pdf, csv, html) conservan el tope de memoria porque su
 * curva no está medida. Cuando el modo shadow diga qué tamaños llegan de
 * verdad, se recalibran con el mismo criterio.
 */
const BASE = {
  inputBytes: 32 * MB,
  archiveInputBytes: 4 * MB,
  decompressedBytes: 64 * MB,
};

const CEILING = {
  inputBytes: 128 * MB,
  archiveInputBytes: 16 * MB,
  decompressedBytes: 256 * MB,
};

const DEFAULT_MAX_ARCHIVE_ENTRIES = 512;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 30_000;

/** Prefijos estables: son el canal por el que sale la medición, y se grepean. */
export const SHADOW_LOG_PREFIX = "file_extract limit would block (shadow)";
export const ENFORCE_LOG_PREFIX = "file_extract limit blocked";

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function bytesFromMb(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed * MB) : fallback;
}

/**
 * Carga los límites efectivos.
 *
 * La talla del proyecto sube los topes (mismo `capacity_weight` que usa
 * Compute), siempre contra un techo duro. Una variable de entorno los sustituye
 * por completo: es la palanca del operador y el camino de vuelta.
 */
export function loadFileExtractLimits(
  env: Record<string, string | undefined> = process.env,
  planConfig?: { capacity_weight?: number } | null,
): FileExtractLimits {
  const weight = Math.max(1, Number(planConfig?.capacity_weight) || 1);
  const scaled = (base: number, ceiling: number) => Math.min(base * weight, ceiling);

  return {
    mode: env.DYPAI_FILE_EXTRACT_LIMITS_MODE?.trim().toLowerCase() === "enforce" ? "enforce" : "shadow",
    maxInputBytes: bytesFromMb(
      env.DYPAI_FILE_EXTRACT_MAX_INPUT_MB,
      scaled(BASE.inputBytes, CEILING.inputBytes),
    ),
    maxArchiveInputBytes: bytesFromMb(
      env.DYPAI_FILE_EXTRACT_MAX_ARCHIVE_INPUT_MB,
      scaled(BASE.archiveInputBytes, CEILING.archiveInputBytes),
    ),
    maxDecompressedBytes: bytesFromMb(
      env.DYPAI_FILE_EXTRACT_MAX_DECOMPRESSED_MB,
      scaled(BASE.decompressedBytes, CEILING.decompressedBytes),
    ),
    maxArchiveEntries: positiveInt(
      env.DYPAI_FILE_EXTRACT_MAX_ARCHIVE_ENTRIES,
      DEFAULT_MAX_ARCHIVE_ENTRIES,
    ),
    downloadTimeoutMs: positiveInt(
      env.DYPAI_FILE_EXTRACT_DOWNLOAD_TIMEOUT_MS,
      DEFAULT_DOWNLOAD_TIMEOUT_MS,
    ),
  };
}

const BYTE_LIMITS: ReadonlySet<FileExtractLimitKind> = new Set([
  "input_size",
  "archive_input_size",
  "archive_output_size",
  "decompressed_size",
  "download_deadline",
]);

function formatAmount(kind: FileExtractLimitKind, value: number): string {
  if (!BYTE_LIMITS.has(kind)) return String(value);
  const mb = value / MB;
  return `${mb >= 10 ? mb.toFixed(0) : mb.toFixed(1)} MB`;
}

/** Equivalente a `Heuristics.Limits.Exceeded` de ClamAV: el motivo va en el error, no en un OOM mudo. */
export class FileExtractLimitExceeded extends Error {
  readonly code = "file_extract_limit_exceeded";

  constructor(
    readonly limit: FileExtractLimitKind,
    readonly observed: number,
    readonly allowed: number,
    readonly detail?: string,
  ) {
    super(
      limit === "archive_unverifiable"
        ? `File rejected: the archive declares ZIP64 sizes, so its uncompressed size cannot be verified before parsing.${detail ? ` ${detail}` : ""}`
        : `File rejected by the '${limit}' limit: ${formatAmount(limit, observed)} over a maximum of ${formatAmount(limit, allowed)}.${detail ? ` ${detail}` : ""}`,
    );
    this.name = "FileExtractLimitExceeded";
  }
}

export interface LimitCheck {
  limit: FileExtractLimitKind;
  observed: number;
  allowed: number;
  detail?: string;
  /** Contexto que viaja al log de shadow (formato, nombre…). Sin datos del contenido. */
  context?: Record<string, string | number | undefined>;
}

/**
 * Aplica un límite: lanza en `enforce`, sólo registra en `shadow`.
 *
 * Devuelve `true` cuando el límite se habría aplicado, para que quien llama
 * pueda anotarlo en el resultado del nodo sin repetir la comparación.
 */
export function applyLimit(limits: FileExtractLimits, check: LimitCheck): boolean {
  recordObservation(limits, check);
  if (check.observed <= check.allowed) return false;

  recordLimitEvent(limits.mode, check);

  if (limits.mode === "enforce") {
    throw new FileExtractLimitExceeded(check.limit, check.observed, check.allowed, check.detail);
  }
  return true;
}

/**
 * Deja constancia por los dos canales, porque sirven para cosas distintas:
 *
 * - `logger` va a los logs del pod: inmediato, para el operador que está mirando.
 * - `userLogNode.warned` va a `engine_logs` de la metrics-db, con el proyecto
 *   atribuido desde el AsyncLocalStorage de la petición. Ése es el que dura y el
 *   que se consulta a la semana: sin él, el modo shadow no mide nada.
 *
 * El import es en caliente porque `core/userLog` arrastra `core/db`, y estos
 * límites se ejercitan en tests puros que no tienen ese contexto. Si no está
 * disponible, el log del pod ya se ha emitido.
 */
function recordLimitEvent(mode: FileExtractLimitsMode, check: LimitCheck): void {
  const fields: Record<string, unknown> = {
    limit: check.limit,
    observed: check.observed,
    allowed: check.allowed,
    ...check.context,
  };
  const serialized = Object.entries(fields)
    .filter(([, value]) => value !== undefined && value !== "")
    .map(([key, value]) => `${key}=${value}`)
    .join(" ");

  const prefix = mode === "enforce" ? ENFORCE_LOG_PREFIX : SHADOW_LOG_PREFIX;
  logger.warn(`${prefix}: ${serialized}`);

  void import("../../../core/userLog")
    .then(({ userLogNode }) => {
      userLogNode.warned(
        {
          node_type: "file_extract",
          error_type: check.limit,
          usage: check.observed,
          limit: check.allowed,
          filename: check.context?.filename,
        },
        mode === "enforce"
          ? `file rejected by the '${check.limit}' limit`
          : `file would be rejected by the '${check.limit}' limit (shadow mode, nothing was blocked)`,
      );
    })
    .catch(() => {
      /* Sin contexto de petición (tests, local): basta con el log del pod. */
    });
}

/** Tramos del histograma. El último recoge todo lo que pase del anterior. */
const OBSERVATION_BUCKETS_MB = [1, 4, 8, 16, 32, 64, 128] as const;

function bucketFor(bytes: number): string {
  const mb = bytes / MB;
  for (const edge of OBSERVATION_BUCKETS_MB) {
    if (mb < edge) return `lt_${edge}mb`;
  }
  return `gte_${OBSERVATION_BUCKETS_MB[OBSERVATION_BUCKETS_MB.length - 1]}mb`;
}

/**
 * Cuenta CADA comprobación, no sólo las que se pasan.
 *
 * Sin esto el modo shadow es ambiguo: una semana sin avisos puede significar
 * que ningún fichero llega al tope, o que nadie ha ejecutado el nodo — y no hay
 * forma de distinguirlo, porque `engine_logs` sólo persiste warn y error, y no
 * existe telemetría por nodo. El silencio no es un dato.
 *
 * Un histograma en Redis, con el mismo patrón de contadores que usa
 * `telemetry.ts`: barato, sin esquema que migrar, y con caducidad propia para
 * que no sobreviva a su propósito.
 *
 * Sólo cuenta en `shadow`. En `enforce` la decisión ya está tomada y seguir
 * midiendo sería pagar por un dato que nadie va a leer.
 */
function recordObservation(limits: FileExtractLimits, check: LimitCheck): void {
  if (limits.mode !== "shadow") return;

  void (async () => {
    try {
      const { redisClient } = await import("../../../core/redis");
      const redis = redisClient.getClient();
      if (!redis) return;

      const key = `${OBSERVATION_KEY_PREFIX}:${check.limit}`;
      const field = check.observed > check.allowed ? "over_limit" : bucketFor(check.observed);
      const count = await redis.hincrby(key, field, 1);
      // El TTL se fija sólo al crear la clave, como en telemetry.ts: reemitir
      // EXPIRE en cada incremento es una ida y vuelta desperdiciada.
      if (count === 1) await redis.expire(key, OBSERVATION_TTL_SECONDS);
    } catch {
      /* La medición nunca debe estorbar a la extracción. */
    }
  })();
}

/** Prefijo de las claves del histograma, para poder leerlas y borrarlas de una. */
export const OBSERVATION_KEY_PREFIX = "file_extract:shadow";
const OBSERVATION_TTL_SECONDS = 30 * 24 * 60 * 60;

/** Los tramos, exportados para que quien lea el histograma no los adivine. */
export const OBSERVATION_BUCKETS = OBSERVATION_BUCKETS_MB;
