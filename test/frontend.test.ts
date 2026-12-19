import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const APP_JS_PATH = resolve(process.cwd(), "public/app.js");
const DOCS_JS_PATH = resolve(process.cwd(), "public/docs.js");

function runInMockBrowser(
  scriptPath: string,
  options: {
    origin?: string;
    storageThrows?: boolean;
    initialStorage?: Record<string, string>;
    fetchImpl?: (url: string, init?: RequestInit) => Promise<{
      ok: boolean;
      status: number;
      json: () => Promise<unknown>;
    }>;
  }
) {
  const elements = new Map<string, MockElement>();
  const docListeners = new Map<string, Array<(ev: unknown) => void>>();
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let nextTimerId = 1;

  class MockClassList {
    private readonly set = new Set<string>();
    add(...names: string[]) {
      for (const n of names) if (n) this.set.add(n);
    }
    remove(...names: string[]) {
      for (const n of names) this.set.delete(n);
    }
    toggle(name: string, force?: boolean) {
      if (force === undefined) {
        if (this.set.has(name)) {
          this.set.delete(name);
          return false;
        }
        this.set.add(name);
        return true;
      }
      if (force) this.set.add(name);
      else this.set.delete(name);
      return force;
    }
    contains(name: string) {
      return this.set.has(name);
    }
  }

  class MockElement {
    tagName: string;
    className = "";
    id = "";
    value = "";
    checked = false;
    hidden = false;
    disabled = false;
    href = "";
    target = "";
    rel = "";
    title = "";
    type = "";
    style: Record<string, string> = {};
    children: MockElement[] = [];
    attributes = new Map<string, string>();
    listeners = new Map<string, Array<(ev?: unknown) => unknown>>();
    classList = new MockClassList();
    private _text = "";

    constructor(tagName: string) {
      this.tagName = tagName.toUpperCase();
    }

    get textContent(): string {
      if (this.children.length === 0) return this._text;
      return this.children.map((c) => c.textContent).join("");
    }
    set textContent(v: string) {
      this._text = String(v);
      this.children = [];
    }

    setAttribute(k: string, v: string) {
      this.attributes.set(k, String(v));
    }
    getAttribute(k: string) {
      return this.attributes.get(k) ?? null;
    }
    appendChild(child: MockElement) {
      this.children.push(child);
      return child;
    }
    append(...children: MockElement[]) {
      this.children.push(...children);
    }
    replaceChildren(...children: MockElement[]) {
      this._text = "";
      this.children = [...children];
    }
    addEventListener(type: string, fn: (ev?: unknown) => unknown) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    dispatchEvent(type: string, ev?: unknown) {
      const list = this.listeners.get(type) ?? [];
      for (const fn of list) fn(ev);
    }
    focus() {}
  }

  const getEl = (id: string) => {
    if (!elements.has(id)) {
      const el = new MockElement("div");
      el.id = id;
      elements.set(id, el);
    }
    return elements.get(id)!;
  };

  for (const id of [
    "tzToggle",
    "themeToggle",
    "kpiTotal",
    "kpiTotalSub",
    "kpiActive",
    "kpiActiveSub",
    "kpiMerged",
    "kpiUpdated",
    "kpiRevision",
    "searchInput",
    "searchClear",
    "providerSelect",
    "statusSelect",
    "basisSelect",
    "mergedOnlyCheck",
    "resetFilters",
    "yearPills",
    "categoryPills",
    "resultSummary",
    "timelineRoot",
    "updateBanner",
    "updateBannerText",
    "updateRefreshBtn",
    "loadMoreWrap",
    "loadMoreBtn",
    "toast",
    "baseUrlLabel"
  ]) {
    getEl(id);
  }
  getEl("updateBanner").hidden = true;
  getEl("loadMoreWrap").hidden = true;

  const docEl = new MockElement("html");
  const codePre = new MockElement("pre");
  codePre.textContent = "curl __BASE_URL__/api/health";

  const storageMap = new Map<string, string>(
    Object.entries(options.initialStorage ?? {})
  );
  const localStorage = {
    getItem(k: string) {
      if (options.storageThrows) throw new Error("SecurityError");
      return storageMap.get(k) ?? null;
    },
    setItem(k: string, v: string) {
      if (options.storageThrows) throw new Error("QuotaExceededError");
      storageMap.set(k, v);
    }
  };

  const fetchCalls: string[] = [];
  const origin = options.origin ?? "https://downtime.9ba.in";
  const location = {
    origin,
    pathname: "/",
    search: ""
  };

  const context = {
    URL,
    URLSearchParams,
    Date,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Math,
    JSON,
    Promise,
    Error,
    AbortController,
    console,
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout: (fn: () => void, ms: number) => {
      const id = nextTimerId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id: number) => {
      timers.delete(id);
    },
    fetch: async (url: string, init?: RequestInit) => {
      fetchCalls.push(url);
      if (options.fetchImpl) return options.fetchImpl(url, init);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          total: 0,
          revision: 1,
          next_cursor: null,
          incidents: [],
          meta: { revision: 1, last_updated_at: null, stats: {}, filters: {} }
        })
      };
    },
    document: {
      documentElement: docEl,
      activeElement: null,
      getElementById: (id: string) => getEl(id),
      createElement: (tag: string) => new MockElement(tag),
      createTextNode: (text: string) => {
        const node = new MockElement("#text");
        node.textContent = text;
        return node;
      },
      querySelectorAll: (sel: string) => {
        if (sel === ".code-pre") return [codePre];
        return [];
      },
      addEventListener: (type: string, fn: (ev: unknown) => void) => {
        const list = docListeners.get(type) ?? [];
        list.push(fn);
        docListeners.set(type, list);
      }
    },
    window: {
      localStorage,
      location,
      history: {
        replaceState: (_a: unknown, _b: unknown, target: string) => {
          const parsed = new URL(target, origin);
          location.pathname = parsed.pathname;
          location.search = parsed.search;
        }
      },
      matchMedia: () => ({ matches: false })
    },
    localStorage
  };

  vm.runInNewContext(readFileSync(scriptPath, "utf8"), context, {
    filename: scriptPath
  });

  const flushMicrotasks = async () => {
    for (let i = 0; i < 24; i += 1) {
      await Promise.resolve();
    }
  };

  const runTimers = async (minMs = 0) => {
    const due = Array.from(timers.entries()).filter(([, t]) => t.ms >= minMs);
    for (const [id, t] of due) {
      timers.delete(id);
      t.fn();
    }
    await flushMicrotasks();
  };

  return {
    getEl,
    docEl,
    codePre,
    fetchCalls,
    timers,
    flushMicrotasks,
    runTimers
  };
}

describe("frontend behavior", () => {
  it("keeps day-precision dates and month groups unchanged in America/Los_Angeles", () => {
    const script = `
      import { readFileSync } from "node:fs";
      import vm from "node:vm";
      const code = readFileSync(${JSON.stringify(APP_JS_PATH)}, "utf8");
      const els = new Map();
      const mk = (tag = "div") => {
        const node = {
          tagName: tag.toUpperCase(),
          className: "",
          value: "",
          checked: false,
          hidden: false,
          disabled: false,
          style: {},
          children: [],
          classList: { add() {}, remove() {}, toggle() {} },
          setAttribute() {},
          getAttribute() { return "light"; },
          appendChild(c) { this.children.push(c); return c; },
          append(...cs) { this.children.push(...cs); },
          replaceChildren(...cs) { this._t = ""; this.children = cs; },
          addEventListener() {},
          focus() {},
          _t: "",
          get textContent() { return this.children.length ? this.children.map(c => c.textContent).join("") : this._t; },
          set textContent(v) { this._t = String(v); this.children = []; }
        };
        return node;
      };
      const getEl = (id) => { if (!els.has(id)) els.set(id, mk()); return els.get(id); };
      const ctx = {
        URL, URLSearchParams, Date, Set, Map, Array, Object, String, Number, Boolean, Math, JSON, Promise, Error, AbortController, console,
        setTimeout: () => 1, clearTimeout() {},
        navigator: { clipboard: { writeText: async () => {} } },
        document: {
          documentElement: mk("html"),
          activeElement: null,
          getElementById: getEl,
          createElement: mk,
          createTextNode: (t) => { const n = mk("#text"); n.textContent = t; return n; },
          addEventListener() {}
        },
        window: {
          location: { origin: "https://downtime.9ba.in", pathname: "/", search: "" },
          history: { replaceState() {} },
          matchMedia: () => ({ matches: false }),
          localStorage: { getItem: (k) => k === "dt_tz" ? "local" : null, setItem() {} }
        },
        fetch: async () => ({
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            total: 1,
            revision: 1,
            next_cursor: null,
            incidents: [{
              id: "la-day-1",
              service: "Day Only Incident",
              provider: "AWS",
              category: "云与网络",
              started_at: "2026-03-01T00:00:00Z",
              started_at_precision: "day",
              started_at_label: null,
              ended_at: "2026-03-02T00:00:00Z",
              ended_at_precision: "day",
              recovery_status: "resolved",
              duration_basis: "unknown",
              affected_regions: [],
              affected_features: [],
              root_cause_status: "unknown",
              is_merged_upstream: false,
              downstream_impacts: [],
              sources: [],
              verified_at: "2026-03-05T00:00:00Z",
              verified_at_precision: "day"
            }],
            meta: { revision: 1, last_updated_at: null, stats: { total_incidents: 1 }, filters: {} }
          })
        })
      };
      vm.runInNewContext(code, ctx);
      for (let i = 0; i < 6; i++) await Promise.resolve();
      console.log(getEl("timelineRoot").textContent);
    `;
    const output = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      env: { ...process.env, TZ: "America/Los_Angeles" },
      encoding: "utf8"
    });
    expect(output).toContain("2026 年 03 月");
    expect(output).toContain("2026-03-01");
    expect(output).toContain("2026-03-02");
    expect(output).toContain("核实于 2026-03-05");
    expect(output).not.toContain("2026-02-28");
  });

  it("handles throwing localStorage gracefully in both app.js and docs.js", async () => {
    const app = runInMockBrowser(APP_JS_PATH, { storageThrows: true });
    await app.flushMicrotasks();
    expect(app.fetchCalls.length).toBe(1);
    expect(() => app.getEl("themeToggle").dispatchEvent("click")).not.toThrow();
    expect(() => app.getEl("tzToggle").dispatchEvent("click")).not.toThrow();

    const docs = runInMockBrowser(DOCS_JS_PATH, {
      storageThrows: true,
      origin: "http://evil.example"
    });
    await docs.flushMicrotasks();
    expect(docs.getEl("baseUrlLabel").textContent).toBe("https://downtime.9ba.in");
    expect(docs.codePre.textContent).toContain("https://downtime.9ba.in/api/health");
    expect(() => docs.getEl("themeToggle").dispatchEvent("click")).not.toThrow();
  });

  it("cancels pending search debounce when clearing search or resetting filters", async () => {
    const app = runInMockBrowser(APP_JS_PATH, {});
    await app.flushMicrotasks();
    expect(app.fetchCalls.length).toBe(1);

    // Type keyword (starts 220ms timer) then clear before 220ms
    app.getEl("searchInput").value = "cloudflare";
    app.getEl("searchInput").dispatchEvent("input");
    app.getEl("searchClear").dispatchEvent("click");
    await app.flushMicrotasks();
    await app.runTimers(220);

    // Initial load + clear refresh only; stale "cloudflare" timer must NOT fire
    expect(app.fetchCalls).toHaveLength(2);
    expect(app.fetchCalls[1]).not.toContain("q=cloudflare");

    // Repeat with resetFilters
    app.getEl("searchInput").value = "openai";
    app.getEl("searchInput").dispatchEvent("input");
    app.getEl("resetFilters").dispatchEvent("click");
    await app.flushMicrotasks();
    await app.runTimers(220);

    expect(app.fetchCalls).toHaveLength(3);
    expect(app.fetchCalls[2]).not.toContain("q=openai");
  });

  it("uses zero inline styles for loading skeleton", async () => {
    const deferred: { resolve: () => void } = { resolve: () => {} };
    const app = runInMockBrowser(APP_JS_PATH, {
      fetchImpl: () =>
        new Promise((resolve) => {
          deferred.resolve = () =>
            resolve({
              ok: true,
              status: 200,
              json: async () => ({
                ok: true,
                total: 0,
                revision: 1,
                next_cursor: null,
                incidents: [],
                meta: { revision: 1, last_updated_at: null, stats: {}, filters: {} }
              })
            });
        })
    });
    const skeletonWrap = app.getEl("timelineRoot").children[0];
    expect(skeletonWrap).toBeDefined();
    for (const card of skeletonWrap.children) {
      for (const line of card.children) {
        expect(Object.keys(line.style)).toHaveLength(0);
      }
    }
    deferred.resolve();
    await app.flushMicrotasks();
  });

  it("discards stale Load More page on revision drift and shows update banner without mixing versions", async () => {
    const baseItem = (id: string, started_at = "2026-03-01T00:00:00Z") => ({
      id,
      service: `Svc ${id}`,
      provider: "AWS",
      category: "云与网络",
      started_at,
      started_at_precision: "minute",
      recovery_status: "resolved",
      duration_basis: "unknown",
      affected_regions: [],
      affected_features: [],
      root_cause_status: "unknown",
      is_merged_upstream: false,
      downstream_impacts: [],
      sources: []
    });

    let call = 0;
    const app = runInMockBrowser(APP_JS_PATH, {
      fetchImpl: async () => {
        call += 1;
        if (call === 1) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              total: 2,
              revision: 1,
              next_cursor: "cursor-page-2",
              incidents: [baseItem("inc-1")],
              meta: {
                revision: 1,
                last_updated_at: "2026-03-01T00:00:00Z",
                stats: { total_incidents: 2 },
                filters: {}
              }
            })
          };
        }
        if (call === 2) {
          // Simulate revision drift during Load More
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              total: 3,
              revision: 2,
              next_cursor: null,
              incidents: [baseItem("inc-stale-2")]
            })
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            total: 3,
            revision: 2,
            next_cursor: null,
            incidents: [baseItem("inc-new"), baseItem("inc-1"), baseItem("inc-2")],
            meta: {
              revision: 2,
              last_updated_at: "2026-03-02T00:00:00Z",
              stats: { total_incidents: 3 },
              filters: {}
            }
          })
        };
      }
    });

    await app.flushMicrotasks();
    expect(app.getEl("timelineRoot").textContent).toContain("Svc inc-1");
    expect(app.getEl("loadMoreWrap").hidden).toBe(false);
    expect(app.getEl("updateBanner").hidden).toBe(true);

    // Click Load More -> gets rev 2 while displayed list is rev 1
    app.getEl("loadMoreBtn").dispatchEvent("click");
    await app.flushMicrotasks();

    expect(app.fetchCalls[1]).toContain("cursor=cursor-page-2");
    expect(app.fetchCalls[1]).toContain("include_meta=0");
    expect(app.getEl("timelineRoot").textContent).not.toContain("Svc inc-stale-2");
    expect(app.getEl("kpiRevision").textContent).toContain("rev #1");
    expect(app.getEl("loadMoreWrap").hidden).toBe(true);
    expect(app.getEl("updateBanner").hidden).toBe(false);

    // Clicking refresh fetches full meta for rev 2
    app.getEl("updateRefreshBtn").dispatchEvent("click");
    await app.flushMicrotasks();
    expect(app.fetchCalls[2]).not.toContain("include_meta=0");
    expect(app.getEl("timelineRoot").textContent).toContain("Svc inc-new");
    expect(app.getEl("kpiRevision").textContent).toContain("rev #2");
    expect(app.getEl("updateBanner").hidden).toBe(true);
  });

  it("refetches full meta on filter switch if include_meta=0 returns a new revision", async () => {
    let call = 0;
    const app = runInMockBrowser(APP_JS_PATH, {
      fetchImpl: async () => {
        call += 1;
        if (call === 1) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              total: 1,
              revision: 1,
              next_cursor: null,
              incidents: [],
              meta: { revision: 1, last_updated_at: null, stats: { total_incidents: 1 }, filters: {} }
            })
          };
        }
        if (call === 2) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              total: 2,
              revision: 2,
              next_cursor: null,
              incidents: []
            })
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            total: 2,
            revision: 2,
            next_cursor: null,
            incidents: [],
            meta: { revision: 2, last_updated_at: null, stats: { total_incidents: 2 }, filters: {} }
          })
        };
      }
    });

    await app.flushMicrotasks();
    app.getEl("statusSelect").value = "resolved";
    app.getEl("statusSelect").dispatchEvent("change");
    await app.flushMicrotasks();

    expect(app.fetchCalls[1]).toContain("include_meta=0");
    expect(app.fetchCalls[2]).not.toContain("include_meta=0");
    expect(app.getEl("kpiRevision").textContent).toContain("rev #2");
  });

  it("ensures .update-banner[hidden] explicitly overrides display:flex in styles.css", () => {
    const css = readFileSync(resolve(process.cwd(), "public/styles.css"), "utf8");
    expect(css).toMatch(/\.update-banner\[hidden\]\s*\{\s*display:\s*none;\s*\}/);
  });

  it("does not resurrect stale cards when toggling timezone after a failed filter switch", async () => {
    let call = 0;
    const app = runInMockBrowser(APP_JS_PATH, {
      fetchImpl: async () => {
        call += 1;
        if (call === 1) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              total: 1,
              revision: 1,
              next_cursor: null,
              incidents: [
                {
                  id: "res-1",
                  service: "Resolved Service",
                  provider: "AWS",
                  category: "云与网络",
                  started_at: "2026-03-01T12:00:00Z",
                  started_at_precision: "minute",
                  recovery_status: "resolved",
                  duration_basis: "unknown",
                  affected_regions: [],
                  affected_features: [],
                  root_cause_status: "unknown",
                  is_merged_upstream: false,
                  downstream_impacts: [],
                  sources: []
                }
              ],
              meta: {
                revision: 1,
                last_updated_at: "2026-03-01T12:00:00Z",
                stats: { total_incidents: 1, resolved_count: 1 },
                filters: {}
              }
            })
          };
        }
        return {
          ok: false,
          status: 500,
          json: async () => ({
            ok: false,
            error: { message: "Simulated server error" }
          })
        };
      }
    });

    await app.flushMicrotasks();
    expect(app.getEl("timelineRoot").textContent).toContain("Resolved Service");

    app.getEl("statusSelect").value = "ongoing";
    app.getEl("statusSelect").dispatchEvent("change");
    await app.flushMicrotasks();
    expect(app.getEl("timelineRoot").textContent).toContain("数据加载失败");
    expect(app.getEl("timelineRoot").textContent).not.toContain("Resolved Service");

    // Toggling timezone after failed filter must keep error panel and NOT show old resolved card
    app.getEl("tzToggle").dispatchEvent("click");
    await app.flushMicrotasks();
    expect(app.getEl("timelineRoot").textContent).toContain("数据加载失败");
    expect(app.getEl("timelineRoot").textContent).not.toContain("Resolved Service");
  });
});
