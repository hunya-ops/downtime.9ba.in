import { describe, expect, it } from "vitest";
import { verifyWriteAuth } from "../src/auth";
import { Env } from "../src/types";

const TEST_KEY = "test-secret-token-with-sufficient-entropy-1234";

function makeEnv(key?: string): Env {
  return {
    DB: {} as D1Database,
    ASSETS: {} as Fetcher,
    INGEST_API_KEY: key
  };
}

describe("verifyWriteAuth", () => {
  it("rejects non-HTTPS requests on non-localhost hosts", async () => {
    const req = new Request("http://downtime.9ba.in/api/incidents", {
      method: "POST",
      headers: { Authorization: `Bearer ${TEST_KEY}` }
    });
    const res = await verifyWriteAuth(req, makeEnv(TEST_KEY));
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.status).toBe(403);
      expect(res.code).toBe("HTTPS_REQUIRED");
    }
  });

  it("allows http on localhost for local development", async () => {
    const req = new Request("http://localhost:8787/api/incidents", {
      method: "POST",
      headers: { Authorization: `Bearer ${TEST_KEY}` }
    });
    const res = await verifyWriteAuth(req, makeEnv(TEST_KEY));
    expect(res.ok).toBe(true);
  });

  it("returns 503 when INGEST_API_KEY is missing or too short", async () => {
    const req = new Request("https://downtime.9ba.in/api/incidents", {
      method: "POST",
      headers: { Authorization: `Bearer ${TEST_KEY}` }
    });
    const missing = await verifyWriteAuth(req, makeEnv(undefined));
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.status).toBe(503);
      expect(missing.code).toBe("INGEST_NOT_CONFIGURED");
    }

    const shortKey = await verifyWriteAuth(req, makeEnv("short"));
    expect(shortKey.ok).toBe(false);
    if (!shortKey.ok) {
      expect(shortKey.status).toBe(503);
      expect(shortKey.code).toBe("INGEST_NOT_CONFIGURED");
    }
  });

  it("rejects secrets passed in query parameters", async () => {
    const req = new Request(
      `https://downtime.9ba.in/api/incidents?api_key=${TEST_KEY}`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${TEST_KEY}` }
      }
    );
    const res = await verifyWriteAuth(req, makeEnv(TEST_KEY));
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.status).toBe(401);
      expect(res.code).toBe("UNAUTHORIZED");
    }
  });

  it("rejects missing, malformed, or wrong Bearer tokens", async () => {
    const missing = await verifyWriteAuth(
      new Request("https://downtime.9ba.in/api/incidents", { method: "POST" }),
      makeEnv(TEST_KEY)
    );
    expect(missing.ok).toBe(false);

    const basic = await verifyWriteAuth(
      new Request("https://downtime.9ba.in/api/incidents", {
        method: "POST",
        headers: { Authorization: "Basic abc123" }
      }),
      makeEnv(TEST_KEY)
    );
    expect(basic.ok).toBe(false);

    const wrong = await verifyWriteAuth(
      new Request("https://downtime.9ba.in/api/incidents", {
        method: "POST",
        headers: { Authorization: "Bearer wrong-token-value-1234567890" }
      }),
      makeEnv(TEST_KEY)
    );
    expect(wrong.ok).toBe(false);
    if (!wrong.ok) {
      expect(wrong.status).toBe(401);
      expect(wrong.code).toBe("UNAUTHORIZED");
    }
  });

  it("accepts a matching Bearer token over HTTPS", async () => {
    const req = new Request("https://downtime.9ba.in/api/incidents", {
      method: "POST",
      headers: { Authorization: `Bearer ${TEST_KEY}` }
    });
    const res = await verifyWriteAuth(req, makeEnv(TEST_KEY));
    expect(res.ok).toBe(true);
  });

  it("uses crypto.subtle.timingSafeEqual when runtime provides it", async () => {
    const subtle = crypto.subtle as SubtleCrypto & {
      timingSafeEqual?: (a: BufferSource, b: BufferSource) => boolean;
    };
    const original = subtle.timingSafeEqual;
    let called = 0;
    subtle.timingSafeEqual = (a, b) => {
      called += 1;
      const ua = new Uint8Array(a as ArrayBufferLike);
      const ub = new Uint8Array(b as ArrayBufferLike);
      if (ua.length !== ub.length) return false;
      let diff = 0;
      for (let i = 0; i < ua.length; i += 1) diff |= ua[i] ^ ub[i];
      return diff === 0;
    };
    try {
      const req = new Request("https://downtime.9ba.in/api/incidents", {
        method: "POST",
        headers: { Authorization: `Bearer ${TEST_KEY}` }
      });
      const res = await verifyWriteAuth(req, makeEnv(TEST_KEY));
      expect(res.ok).toBe(true);
      expect(called).toBe(1);
    } finally {
      if (original === undefined) {
        delete subtle.timingSafeEqual;
      } else {
        subtle.timingSafeEqual = original;
      }
    }
  });
});
