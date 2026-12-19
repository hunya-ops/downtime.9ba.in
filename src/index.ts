import { verifyWriteAuth } from "./auth";
import {
  decodeCursor,
  deleteIncidentById,
  getHealthSnapshot,
  getIncidentWithMeta,
  getTimelineMeta,
  listIncidents,
  upsertIncidents
} from "./db";
import {
  ApiErrorCode,
  DURATION_BASES,
  DurationBasis,
  Env,
  IncidentCursor,
  MAX_BODY_BYTES,
  MAX_OFFSET,
  MAX_QUERY_PARAM_LENGTH,
  RECOVERY_STATUSES,
  RecoveryStatus,
  ValidationIssue
} from "./types";
import {
  isValidIncidentId,
  validateBatchPayload,
  validateIncidentInput
} from "./validation";

const BASE_API_HEADERS: Record<string, string> = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Content-Type": "application/json; charset=utf-8"
};

const READ_CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Access-Control-Max-Age": "86400"
};

function isReadMethod(method: string): boolean {
  const upper = method.toUpperCase();
  return upper === "GET" || upper === "OPTIONS";
}

function jsonResponse(
  payload: unknown,
  status = 200,
  options?: { cors?: boolean; allow?: string }
): Response {
  const headers = new Headers(BASE_API_HEADERS);
  if (options?.cors) {
    headers.set("Access-Control-Allow-Origin", "*");
  }
  if (options?.allow) {
    headers.set("Allow", options.allow);
  }
  return new Response(JSON.stringify(payload), { status, headers });
}

function errorResponse(
  status: number,
  code: ApiErrorCode,
  message: string,
  details?: ValidationIssue[],
  options?: { cors?: boolean; allow?: string }
): Response {
  const body: {
    ok: false;
    error: {
      code: ApiErrorCode;
      message: string;
      details?: ValidationIssue[];
    };
  } = {
    ok: false,
    error: {
      code,
      message,
      ...(details && details.length > 0 ? { details } : {})
    }
  };
  return jsonResponse(body, status, {
    cors: options?.cors ?? (status === 404 || status === 405),
    allow: options?.allow
  });
}

function parseStrictNonNegativeInt(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num < 0) return null;
  return num;
}

async function readJsonBody(
  request: Request
): Promise<
  | { ok: true; data: unknown }
  | { ok: false; response: Response }
> {
  const rawContentType = request.headers.get("Content-Type") ?? "";
  const mediaType = rawContentType.split(";", 1)[0].trim().toLowerCase();
  if (mediaType !== "application/json") {
    return {
      ok: false,
      response: errorResponse(
        415,
        "INVALID_CONTENT_TYPE",
        "Content-Type must be application/json."
      )
    };
  }

  const contentLengthHeader = request.headers.get("Content-Length");
  if (contentLengthHeader) {
    const declaredLength = Number(contentLengthHeader);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
      return {
        ok: false,
        response: errorResponse(
          413,
          "PAYLOAD_TOO_LARGE",
          `Request body exceeds maximum size of ${MAX_BODY_BYTES} bytes.`
        )
      };
    }
  }

  const reader = request.body?.getReader();
  if (!reader) {
    return {
      ok: false,
      response: errorResponse(400, "INVALID_JSON", "Request body is empty.")
    };
  }

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      totalBytes += value.byteLength;
      if (totalBytes > MAX_BODY_BYTES) {
        await reader.cancel();
        return {
          ok: false,
          response: errorResponse(
            413,
            "PAYLOAD_TOO_LARGE",
            `Request body exceeds maximum size of ${MAX_BODY_BYTES} bytes.`
          )
        };
      }
      chunks.push(value);
    }
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(combined);
  } catch {
    return {
      ok: false,
      response: errorResponse(
        400,
        "INVALID_JSON",
        "Request body contains invalid UTF-8 bytes."
      )
    };
  }

  if (!text.trim()) {
    return {
      ok: false,
      response: errorResponse(400, "INVALID_JSON", "Request body is empty.")
    };
  }

  try {
    return { ok: true, data: JSON.parse(text) };
  } catch {
    return {
      ok: false,
      response: errorResponse(400, "INVALID_JSON", "Malformed JSON request body.")
    };
  }
}

function validateQueryStringLength(
  value: string | undefined,
  field: string
): Response | null {
  if (value && value.length > MAX_QUERY_PARAM_LENGTH) {
    return errorResponse(
      400,
      "VALIDATION_ERROR",
      `Query parameter '${field}' exceeds maximum length.`,
      [
        {
          field,
          message: `Must be at most ${MAX_QUERY_PARAM_LENGTH} characters.`
        }
      ],
      { cors: true }
    );
  }
  return null;
}

function parseListQuery(url: URL) {
  const q = url.searchParams.get("q")?.trim() || undefined;
  const provider = url.searchParams.get("provider")?.trim() || undefined;
  const category = url.searchParams.get("category")?.trim() || undefined;

  const qLenErr = validateQueryStringLength(q, "q");
  if (qLenErr) return { ok: false as const, response: qLenErr };

  const providerLenErr = validateQueryStringLength(provider, "provider");
  if (providerLenErr) return { ok: false as const, response: providerLenErr };

  const categoryLenErr = validateQueryStringLength(category, "category");
  if (categoryLenErr) return { ok: false as const, response: categoryLenErr };

  let year: number | undefined;
  const yearParam = url.searchParams.get("year")?.trim();
  if (yearParam) {
    const parsedYear = parseStrictNonNegativeInt(yearParam);
    if (parsedYear === null || parsedYear < 2024 || parsedYear > 2100) {
      return {
        ok: false as const,
        response: errorResponse(
          400,
          "VALIDATION_ERROR",
          "Invalid year query parameter.",
          [{ field: "year", message: "Must be an integer between 2024 and 2100." }],
          { cors: true }
        )
      };
    }
    year = parsedYear;
  }

  let status: RecoveryStatus | undefined;
  const statusParam = url.searchParams.get("status")?.trim();
  if (statusParam) {
    if (!(RECOVERY_STATUSES as readonly string[]).includes(statusParam)) {
      return {
        ok: false as const,
        response: errorResponse(
          400,
          "VALIDATION_ERROR",
          "Invalid status query parameter.",
          [
            {
              field: "status",
              message: `Must be one of: ${RECOVERY_STATUSES.join(", ")}.`
            }
          ],
          { cors: true }
        )
      };
    }
    status = statusParam as RecoveryStatus;
  }

  let durationBasis: DurationBasis | undefined;
  const basisParam = url.searchParams.get("duration_basis")?.trim();
  if (basisParam) {
    if (!(DURATION_BASES as readonly string[]).includes(basisParam)) {
      return {
        ok: false as const,
        response: errorResponse(
          400,
          "VALIDATION_ERROR",
          "Invalid duration_basis query parameter.",
          [
            {
              field: "duration_basis",
              message: `Must be one of: ${DURATION_BASES.join(", ")}.`
            }
          ],
          { cors: true }
        )
      };
    }
    durationBasis = basisParam as DurationBasis;
  }

  const mergedParam = url.searchParams.get("merged_only")?.trim().toLowerCase();
  const mergedOnly = mergedParam === "1" || mergedParam === "true";

  let limit = 100;
  const limitParam = url.searchParams.get("limit")?.trim();
  if (limitParam) {
    const parsedLimit = parseStrictNonNegativeInt(limitParam);
    if (parsedLimit === null || parsedLimit < 1 || parsedLimit > 500) {
      return {
        ok: false as const,
        response: errorResponse(
          400,
          "VALIDATION_ERROR",
          "Invalid limit query parameter.",
          [{ field: "limit", message: "Must be an integer between 1 and 500." }],
          { cors: true }
        )
      };
    }
    limit = parsedLimit;
  }

  let offset = 0;
  const offsetParam = url.searchParams.get("offset")?.trim();
  if (offsetParam) {
    const parsedOffset = parseStrictNonNegativeInt(offsetParam);
    if (parsedOffset === null || parsedOffset > MAX_OFFSET) {
      return {
        ok: false as const,
        response: errorResponse(
          400,
          "VALIDATION_ERROR",
          "Invalid offset query parameter.",
          [
            {
              field: "offset",
              message: `Must be a safe integer between 0 and ${MAX_OFFSET}.`
            }
          ],
          { cors: true }
        )
      };
    }
    offset = parsedOffset;
  }

  let cursor: IncidentCursor | undefined;
  const cursorParam = url.searchParams.get("cursor")?.trim();
  if (cursorParam) {
    const decoded = decodeCursor(cursorParam);
    if (!decoded) {
      return {
        ok: false as const,
        response: errorResponse(
          400,
          "VALIDATION_ERROR",
          "Invalid cursor query parameter.",
          [{ field: "cursor", message: "Malformed or unsupported pagination cursor." }],
          { cors: true }
        )
      };
    }
    if (offset > 0) {
      return {
        ok: false as const,
        response: errorResponse(
          400,
          "VALIDATION_ERROR",
          "Cannot combine cursor pagination with a non-zero offset.",
          [{ field: "cursor", message: "Use either cursor or offset, not both." }],
          { cors: true }
        )
      };
    }
    cursor = decoded;
  }

  let includeMeta = true;
  const includeMetaParam = url.searchParams.get("include_meta")?.trim().toLowerCase();
  if (includeMetaParam !== undefined && includeMetaParam !== "") {
    if (includeMetaParam === "0" || includeMetaParam === "false") {
      includeMeta = false;
    } else if (includeMetaParam === "1" || includeMetaParam === "true") {
      includeMeta = true;
    } else {
      return {
        ok: false as const,
        response: errorResponse(
          400,
          "VALIDATION_ERROR",
          "Invalid include_meta query parameter.",
          [{ field: "include_meta", message: "Must be one of: 0, 1, true, false." }],
          { cors: true }
        )
      };
    }
  }

  return {
    ok: true as const,
    query: {
      q,
      year,
      provider,
      category,
      status,
      duration_basis: durationBasis,
      merged_only: mergedOnly,
      limit,
      offset,
      cursor,
      include_meta: includeMeta
    }
  };
}

function decodeIncidentId(rawSegment: string): string | null {
  try {
    const decoded = decodeURIComponent(rawSegment);
    return isValidIncidentId(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

async function handleApiRequest(request: Request, env: Env, url: URL): Promise<Response> {
  const method = request.method.toUpperCase();
  const pathname = url.pathname.replace(/\/+$/, "") || "/";

  if (method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        ...READ_CORS_HEADERS,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff"
      }
    });
  }

  // GET /api/health
  if (pathname === "/api/health") {
    if (method !== "GET") {
      return errorResponse(
        405,
        "METHOD_NOT_ALLOWED",
        `Method ${method} is not allowed on /api/health.`,
        undefined,
        { allow: "GET, OPTIONS" }
      );
    }
    const snapshot = await getHealthSnapshot(env.DB);
    return jsonResponse(
      {
        ok: true,
        service: "downtime.9ba.in",
        db: "ok",
        incident_count: snapshot.incident_count,
        revision: snapshot.revision,
        last_updated_at: snapshot.last_updated_at,
        server_time: new Date().toISOString().replace(/\.\d{3}Z$/, "Z")
      },
      200,
      { cors: true }
    );
  }

  // GET /api/meta
  if (pathname === "/api/meta") {
    if (method !== "GET") {
      return errorResponse(
        405,
        "METHOD_NOT_ALLOWED",
        `Method ${method} is not allowed on /api/meta.`,
        undefined,
        { allow: "GET, OPTIONS" }
      );
    }
    const meta = await getTimelineMeta(env.DB);
    return jsonResponse(
      {
        ok: true,
        schema_version: "1.0",
        ...meta
      },
      200,
      { cors: true }
    );
  }

  // /api/incidents
  if (pathname === "/api/incidents") {
    if (method === "GET") {
      const parsed = parseListQuery(url);
      if (!parsed.ok) return parsed.response;
      const result = await listIncidents(env.DB, parsed.query);
      return jsonResponse(
        {
          ok: true,
          schema_version: "1.0",
          ...result
        },
        200,
        { cors: true }
      );
    }

    if (method === "POST") {
      const auth = await verifyWriteAuth(request, env);
      if (!auth.ok) {
        return errorResponse(auth.status, auth.code, auth.message);
      }

      const body = await readJsonBody(request);
      if (!body.ok) return body.response;

      const validated = await validateBatchPayload(body.data);
      if (!validated.ok) {
        return errorResponse(400, validated.code, validated.message, validated.issues);
      }

      const result = await upsertIncidents(env.DB, validated.items);
      return jsonResponse(
        {
          ok: true,
          ...result
        },
        200
      );
    }

    return errorResponse(
      405,
      "METHOD_NOT_ALLOWED",
      `Method ${method} is not allowed on /api/incidents.`,
      undefined,
      { allow: "GET, POST, OPTIONS" }
    );
  }

  // /api/incidents/:id
  if (pathname.startsWith("/api/incidents/")) {
    const rawSegment = pathname.slice("/api/incidents/".length);
    if (rawSegment.includes("/")) {
      return errorResponse(404, "NOT_FOUND", "API endpoint not found.");
    }

    const id = decodeIncidentId(rawSegment);
    if (!id) {
      return errorResponse(
        400,
        "VALIDATION_ERROR",
        "Invalid incident ID in path.",
        [
          {
            field: "id",
            message: "ID must match ^[A-Za-z0-9][A-Za-z0-9._:-]{1,95}$."
          }
        ],
        { cors: isReadMethod(method) }
      );
    }

    if (method === "GET") {
      const snapshot = await getIncidentWithMeta(env.DB, id);
      if (!snapshot.incident) {
        return errorResponse(
          404,
          "NOT_FOUND",
          `Incident '${id}' not found.`,
          undefined,
          { cors: true }
        );
      }
      return jsonResponse(
        {
          ok: true,
          schema_version: "1.0",
          revision: snapshot.revision,
          last_updated_at: snapshot.last_updated_at,
          incident: snapshot.incident
        },
        200,
        { cors: true }
      );
    }

    if (method === "PUT") {
      const auth = await verifyWriteAuth(request, env);
      if (!auth.ok) {
        return errorResponse(auth.status, auth.code, auth.message);
      }

      const body = await readJsonBody(request);
      if (!body.ok) return body.response;

      if (
        typeof body.data === "object" &&
        body.data !== null &&
        !Array.isArray(body.data) &&
        "id" in body.data &&
        (body.data as Record<string, unknown>).id !== undefined
      ) {
        const bodyId = (body.data as Record<string, unknown>).id;
        if (typeof bodyId !== "string") {
          return errorResponse(
            400,
            "VALIDATION_ERROR",
            "Body id must be a string matching the path parameter id.",
            [
              {
                field: "id",
                message: "Must be a string equal to the URL path parameter."
              }
            ]
          );
        }
        if (bodyId !== id) {
          return errorResponse(
            400,
            "ID_MISMATCH",
            "Body id does not match the path parameter id.",
            [
              {
                field: "id",
                message: `Expected '${id}' to match URL path parameter.`
              }
            ]
          );
        }
      }

      const validated = await validateIncidentInput(body.data, 0, id);
      if (!validated.ok) {
        return errorResponse(
          400,
          "VALIDATION_ERROR",
          `Validation failed with ${validated.issues.length} issue(s).`,
          validated.issues
        );
      }

      const result = await upsertIncidents(env.DB, [validated.value], {
        returnSingleId: id
      });
      const action = result.results[0]?.action ?? "unchanged";

      return jsonResponse(
        {
          ok: true,
          revision: result.revision,
          last_updated_at: result.last_updated_at,
          action,
          incident: result.incident ?? null
        },
        action === "inserted" ? 201 : 200
      );
    }

    if (method === "DELETE") {
      const auth = await verifyWriteAuth(request, env);
      if (!auth.ok) {
        return errorResponse(auth.status, auth.code, auth.message);
      }

      const deleted = await deleteIncidentById(env.DB, id);
      if (!deleted.deleted) {
        return errorResponse(404, "NOT_FOUND", `Incident '${id}' not found.`);
      }

      return jsonResponse(
        {
          ok: true,
          deleted: true,
          id,
          revision: deleted.revision,
          last_updated_at: deleted.last_updated_at
        },
        200
      );
    }

    return errorResponse(
      405,
      "METHOD_NOT_ALLOWED",
      `Method ${method} is not allowed on /api/incidents/:id.`,
      undefined,
      { allow: "GET, PUT, DELETE, OPTIONS" }
    );
  }

  return errorResponse(404, "NOT_FOUND", "API endpoint not found.");
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      try {
        return await handleApiRequest(request, env, url);
      } catch (err) {
        const message = err instanceof Error ? err.name : "UnknownError";
        console.error("API unhandled error:", message);
        return errorResponse(
          500,
          "INTERNAL_ERROR",
          "An internal server error occurred.",
          undefined,
          { cors: isReadMethod(request.method) }
        );
      }
    }
    return env.ASSETS.fetch(request);
  }
} satisfies ExportedHandler<Env>;
