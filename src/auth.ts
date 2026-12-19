import { ApiErrorCode, Env, MIN_SECRET_LENGTH } from "./types";

export interface AuthResult {
  ok: true;
}

export interface AuthFailure {
  ok: false;
  status: number;
  code: ApiErrorCode;
  message: string;
}

const FORBIDDEN_QUERY_SECRET_KEYS = ["api_key", "token", "key", "secret"];

function isLocalhostHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === "localhost" ||
    lower === "127.0.0.1" ||
    lower === "[::1]" ||
    lower === "::1"
  );
}

async function sha256Bytes(value: string): Promise<Uint8Array<ArrayBuffer>> {
  const encoded = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", encoded);
  return new Uint8Array(digest);
}

type WorkersSubtleCrypto = SubtleCrypto & {
  timingSafeEqual?: (a: BufferSource, b: BufferSource) => boolean;
};

function constantTimeEqualBytes(
  a: Uint8Array<ArrayBuffer>,
  b: Uint8Array<ArrayBuffer>
): boolean {
  if (a.length !== b.length) {
    return false;
  }
  const subtle = crypto.subtle as WorkersSubtleCrypto;
  if (typeof subtle.timingSafeEqual === "function") {
    return subtle.timingSafeEqual(a, b);
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export async function verifyWriteAuth(
  request: Request,
  env: Env
): Promise<AuthResult | AuthFailure> {
  const url = new URL(request.url);

  if (url.protocol !== "https:" && !isLocalhostHostname(url.hostname)) {
    return {
      ok: false,
      status: 403,
      code: "HTTPS_REQUIRED",
      message: "Write endpoints require HTTPS."
    };
  }

  for (const key of FORBIDDEN_QUERY_SECRET_KEYS) {
    if (url.searchParams.has(key)) {
      return {
        ok: false,
        status: 401,
        code: "UNAUTHORIZED",
        message: "Do not pass API keys in URL query parameters. Use Authorization: Bearer <token>."
      };
    }
  }

  const configuredKey = env.INGEST_API_KEY?.trim() ?? "";
  if (configuredKey.length < MIN_SECRET_LENGTH) {
    return {
      ok: false,
      status: 503,
      code: "INGEST_NOT_CONFIGURED",
      message: "Write endpoint is not configured with a valid INGEST_API_KEY secret."
    };
  }

  const authHeader = request.headers.get("Authorization");
  if (!authHeader) {
    return {
      ok: false,
      status: 401,
      code: "UNAUTHORIZED",
      message: "Missing Authorization header. Expected Bearer token."
    };
  }

  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  if (!match || !match[1]) {
    return {
      ok: false,
      status: 401,
      code: "UNAUTHORIZED",
      message: "Invalid Authorization header format. Expected 'Bearer <token>'."
    };
  }

  const providedToken = match[1];
  const [expectedHash, providedHash] = await Promise.all([
    sha256Bytes(configuredKey),
    sha256Bytes(providedToken)
  ]);

  if (!constantTimeEqualBytes(expectedHash, providedHash)) {
    return {
      ok: false,
      status: 401,
      code: "UNAUTHORIZED",
      message: "Invalid API key."
    };
  }

  return { ok: true };
}
