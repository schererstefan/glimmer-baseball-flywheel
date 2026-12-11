import { afterEach, describe, expect, it, vi } from "vitest";
import {
  extractEvidence,
  fetchAndExtract,
  MAX_FETCH_BYTES,
} from "@/src/judge/extractor.ts";
import type { Evidence } from "@/src/judge/types.ts";

function htmlResponse(html: string): Response {
  return new Response(html, {
    status: 200,
    headers: { "Content-Type": "text/html" },
  });
}

function redirectResponse(location: string): Response {
  return new Response(null, {
    status: 302,
    headers: { Location: location },
  });
}

describe("extractor SSRF guard + bounded fetch", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([
    "http://127.0.0.1/admin",
    "http://127.5.0.1/admin",
    "http://10.0.0.5/secret",
    "http://172.16.3.4/",
    "http://192.168.1.1/router",
    "http://169.254.169.254/latest/meta-data/",
    "http://100.100.100.200/latest/meta-data/",
    "http://0.0.0.0/",
    "http://[::1]/admin",
    "http://[::]/",
    "http://[fe80::1]/",
    "http://[fd00::1]/",
    "http://[::ffff:127.0.0.1]/admin",
    "http://[::ffff:7f00:1]/admin",
    "http://localhost:8080/admin",
    "http://api.localhost/admin",
    "http://printer.local/status",
    "http://metadata.google.internal/",
    "http://2130706433/admin",
  ])("refuses non-public URL %s without calling fetch", async (url) => {
    const fetchMock = vi.fn(async () => htmlResponse("<p>hi</p>"));
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    const res = await fetchAndExtract(url);

    expect(res.ok).toBe(false);
    expect(res.extracted).toBe("");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    "file:///etc/passwd",
    "ftp://example.com/file",
    "gopher://example.com/",
    "not a url",
    "http://user:pass@example.com/",
  ])("refuses bad scheme/credentials %s without calling fetch", async (url) => {
    const fetchMock = vi.fn(async () => htmlResponse("<p>hi</p>"));
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    const res = await fetchAndExtract(url);

    expect(res.ok).toBe(false);
    expect(res.extracted).toBe("");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    "https://8.8.8.8/dns",
    "https://172.15.0.1/",
    "https://100.63.0.1/",
    "https://example.com./news",
    "https://[2606:4700:4700::1111]/",
    "https://[::ffff:8.8.8.8]/",
  ])("allows public URL %s", async (url) => {
    const fetchMock = vi.fn(async () => htmlResponse("<p>public</p>"));
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    const res = await fetchAndExtract(url);

    expect(res.ok).toBe(true);
    expect(res.extracted).toContain("public");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("refuses a redirect to a private address and never fetches it", async () => {
    const fetchMock = vi.fn(async () =>
      redirectResponse("http://127.0.0.1/admin"),
    );
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    const res = await fetchAndExtract("https://example.com/start");

    expect(res.ok).toBe(false);
    expect(res.extracted).toBe("");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("refuses when redirect hops exceed the bound", async () => {
    const fetchMock = vi.fn(async () =>
      redirectResponse("https://example.com/loop"),
    );
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    const res = await fetchAndExtract("https://example.com/start");

    expect(res.ok).toBe(false);
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(4);
  });

  it("fetches a normal public page and extracts text", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      htmlResponse(
        "<html><body><h1>Yankees win</h1><script>x()</script></body></html>",
      ),
    );
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    const res = await fetchAndExtract("https://example.com/news");

    expect(res.ok).toBe(true);
    expect(res.extracted).toContain("Yankees win");
    expect(res.extracted).not.toContain("x()");
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
    expect(init?.redirect).toBe("manual");
  });

  it("follows a redirect to another public URL", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(redirectResponse("/final"))
      .mockResolvedValueOnce(htmlResponse("<p>Final page</p>"));
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    const res = await fetchAndExtract("https://example.com/start");

    expect(res.ok).toBe(true);
    expect(res.extracted).toContain("Final page");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe(
      "https://example.com/final",
    );
  });

  it("cuts an oversized body at MAX_FETCH_BYTES and cancels the reader", async () => {
    let pulls = 0;
    let cancelled = false;
    const chunk = new Uint8Array(64 * 1024).fill(97);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        if (pulls <= 32) controller.enqueue(chunk);
        else controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetchMock = vi.fn(async () => new Response(stream, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    const res = await fetchAndExtract("https://example.com/huge");

    expect(MAX_FETCH_BYTES).toBe(512 * 1024);
    expect(res.ok).toBe(true);
    expect(res.extracted.length).toBeLessThanOrEqual(8000);
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(32);
  });

  it("aborts a stalled body at the timeout instead of hanging", async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull() {},
      cancel() {
        cancelled = true;
      },
    });
    const fetchMock = vi.fn(async () => new Response(stream, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    const start = Date.now();
    const res = await fetchAndExtract("https://example.com/slow", {
      timeoutMs: 50,
    });
    const elapsed = Date.now() - start;

    expect(res.ok).toBe(false);
    expect(res.extracted).toBe("");
    expect(elapsed).toBeLessThan(2000);
    expect(cancelled).toBe(true);
  });

  it("extractEvidence returns the original evidence unchanged on refusal", async () => {
    const fetchMock = vi.fn(async () => htmlResponse("<p>hi</p>"));
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);
    const ev: Evidence = {
      url: "http://169.254.169.254/latest/meta-data/",
      title: "metadata",
      snippet: "original",
      fetchedAt: "2026-01-01T00:00:00.000Z",
      source: "tavily",
    };

    const out = await extractEvidence(ev);

    expect(out).toBe(ev);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("extractEvidence still extracts a normal public page", async () => {
    const fetchMock = vi.fn(async () => htmlResponse("<p>Dodgers roster</p>"));
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);
    const ev: Evidence = {
      url: "https://example.com/roster",
      title: "roster",
      snippet: "",
      fetchedAt: "2026-01-01T00:00:00.000Z",
      source: "tavily",
    };

    const out = await extractEvidence(ev);

    expect(out.extracted).toContain("Dodgers roster");
    expect(out.snippet).toContain("Dodgers roster");
  });
});
