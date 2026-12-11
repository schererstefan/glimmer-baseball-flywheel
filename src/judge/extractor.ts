import type { Evidence } from "./types.ts";

export const FETCH_TIMEOUT_MS = 8000;
export const MAX_CHARS = 8000;
export const MAX_FETCH_BYTES = 512 * 1024;
export const DEFAULT_FETCH_TIMEOUT_MS = FETCH_TIMEOUT_MS;
export const DEFAULT_MAX_CHARS = MAX_CHARS;
export const DEFAULT_BATCH_CONCURRENCY = 3;

const MAX_REDIRECT_HOPS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export function htmlToText(html: string): string {
  let s = html;
  s = s.replace(/<script[\s\S]*?<\/script>/gi, " ");
  s = s.replace(/<style[\s\S]*?<\/style>/gi, " ");
  s = s.replace(/<noscript[\s\S]*?<\/noscript>/gi, " ");
  s = s.replace(/<!--[\s\S]*?-->/g, " ");
  s = s.replace(/<[^>]+>/g, " ");
  // decode entities
  s = s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ");
  s = s.replace(/\s+/g, " ").trim();
  return s.slice(0, MAX_CHARS);
}

export function truncateText(text: string, maxChars = MAX_CHARS): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars).trimEnd()}… [truncated]`;
}

// ---------------------------------------------------------------------------
// SSRF guard + bounded fetch (shared by fetchAndExtract and extractEvidence)
// ---------------------------------------------------------------------------
//
// Residual risk: hostnames are NOT DNS-resolved here, so a public name that
// resolves to a private address (DNS rebinding) is not blocked by this
// change. Only the URL text itself — scheme, credentials, hostname
// suffixes, and IP literals — is validated, on the initial URL and on
// every redirect hop.

function parseIPv4(host: string): [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length > 4) return null;
  const nums: number[] = [];
  for (const p of parts) {
    if (p === "") return null;
    let n: number;
    if (/^0x[0-9a-f]+$/i.test(p)) n = parseInt(p, 16);
    else if (p.length > 1 && /^0[0-7]+$/.test(p)) n = parseInt(p, 8);
    else if (/^\d+$/.test(p)) n = parseInt(p, 10);
    else return null;
    nums.push(n);
  }
  for (let i = 0; i < nums.length - 1; i++) {
    if ((nums[i] ?? 0) > 255) return null;
  }
  const last = nums[nums.length - 1] ?? 0;
  if (last >= 256 ** (5 - nums.length)) return null;
  const head = nums.slice(0, -1);
  const tailCount = 4 - head.length;
  const tail: number[] = [];
  for (let i = 0; i < tailCount; i++) {
    tail.push(Math.floor(last / 256 ** (tailCount - 1 - i)) % 256);
  }
  const octets = [...head, ...tail];
  const [o0 = 0, o1 = 0, o2 = 0, o3 = 0] = octets;
  return [o0, o1, o2, o3];
}

function isNonPublicIPv4(o: [number, number, number, number]): boolean {
  const [a, b, c] = o;
  if (a === 0) return true; // 0.0.0.0/8 "this host"
  if (a === 10) return true; // 10.0.0.0/8 private
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local (metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 reserved
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224 && a <= 239) return true; // 224.0.0.0/4 multicast
  if (a >= 240) return true; // 240.0.0.0/4 reserved, incl. 255.255.255.255
  return false;
}

function parseIPv6(host: string): number[] | null {
  let s = host;
  const pct = s.indexOf("%");
  if (pct !== -1) s = s.slice(0, pct); // strip zone id
  if (!s.includes(":")) return null;

  let v4Groups: number[] | null = null;
  if (s.includes(".")) {
    const lastColon = s.lastIndexOf(":");
    const v4 = parseIPv4(s.slice(lastColon + 1));
    if (!v4) return null;
    v4Groups = [
      ((v4[0] << 8) | v4[1]) & 0xffff,
      ((v4[2] << 8) | v4[3]) & 0xffff,
    ];
    s = s.slice(0, lastColon);
    if (s.endsWith(":") && !s.endsWith("::")) s += ":";
    if (s === "") return null;
  }

  const expected = v4Groups ? 6 : 8;
  const parseGroup = (g: string): number | null =>
    /^[0-9a-f]{1,4}$/i.test(g) ? parseInt(g, 16) : null;

  let groups: number[];
  if (s.includes("::")) {
    const halves = s.split("::");
    if (halves.length !== 2) return null;
    const leftRaw = halves[0] ? halves[0].split(":") : [];
    const rightRaw = halves[1] ? halves[1].split(":") : [];
    const left: number[] = [];
    const right: number[] = [];
    for (const g of leftRaw) {
      const n = parseGroup(g);
      if (n === null) return null;
      left.push(n);
    }
    for (const g of rightRaw) {
      const n = parseGroup(g);
      if (n === null) return null;
      right.push(n);
    }
    const missing = expected - left.length - right.length;
    if (missing < 0) return null;
    groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    const raw = s.split(":");
    if (raw.length !== expected) return null;
    groups = [];
    for (const g of raw) {
      const n = parseGroup(g);
      if (n === null) return null;
      groups.push(n);
    }
  }
  if (v4Groups) groups.push(...v4Groups);
  return groups.length === 8 ? groups : null;
}

function embeddedIPv4(
  hi: number,
  lo: number,
): [number, number, number, number] {
  return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
}

function isNonPublicIPv6(g: number[]): boolean {
  if (g.every((x) => x === 0)) return true; // :: unspecified
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1 loopback
  // IPv4-mapped ::ffff:a.b.c.d and IPv4-compatible ::a.b.c.d
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0) {
    if (g[5] === 0xffff || g[5] === 0) {
      return isNonPublicIPv4(embeddedIPv4(g[6] ?? 0, g[7] ?? 0));
    }
  }
  // NAT64 well-known prefix 64:ff9b::/96 embeds an IPv4 address
  if (
    g[0] === 0x0064 &&
    g[1] === 0xff9b &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0
  ) {
    return isNonPublicIPv4(embeddedIPv4(g[6] ?? 0, g[7] ?? 0));
  }
  // 6to4 2002::/16 embeds an IPv4 address in the next two groups
  if (g[0] === 0x2002) {
    return isNonPublicIPv4(embeddedIPv4(g[1] ?? 0, g[2] ?? 0));
  }
  if (((g[0] ?? 0) & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if (((g[0] ?? 0) & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if (((g[0] ?? 0) & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // 2001:db8::/32 documentation
  return false;
}

function validateFetchUrl(raw: string | URL): URL | null {
  let url: URL;
  try {
    url = typeof raw === "string" ? new URL(raw) : raw;
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  let host = url.hostname.toLowerCase();
  while (host.endsWith(".")) host = host.slice(0, -1);
  if (!host) return null;

  if (host.startsWith("[") && host.endsWith("]")) {
    const groups = parseIPv6(host.slice(1, -1));
    if (!groups) return null;
    return isNonPublicIPv6(groups) ? null : url;
  }

  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return null;
  }

  const v4 = parseIPv4(host);
  if (v4) return isNonPublicIPv4(v4) ? null : url;
  // Fail closed on IP-looking hosts that did not parse as a valid IPv4.
  // (The URL parser already normalizes decimal/octal/hex IPv4 forms to a
  // dotted quad, so this is belt-and-braces.)
  if (/^[0-9.]+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) return null;
  return url;
}

async function readBodyCapped(
  res: Response,
  abortPromise: Promise<never>,
): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), abortPromise]);
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > MAX_FETCH_BYTES) {
        const keep = MAX_FETCH_BYTES - total;
        if (keep > 0) chunks.push(value.subarray(0, keep));
        total = MAX_FETCH_BYTES;
        try {
          await reader.cancel();
        } catch {}
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch (err) {
    try {
      await reader.cancel();
    } catch {}
    throw err;
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    buf.set(c, off);
    off += c.byteLength;
  }
  return new TextDecoder("utf-8").decode(buf);
}

async function safeFetchToText(
  startUrl: string,
  opts: { timeoutMs: number; headers: Record<string, string> },
): Promise<string | null> {
  const initial = validateFetchUrl(startUrl);
  if (!initial) return null;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs);
  let rejectAbort: (err: Error) => void = () => {};
  const abortPromise = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });
  abortPromise.catch(() => {});
  const onAbort = () => {
    const err = new Error("The operation was aborted");
    err.name = "AbortError";
    rejectAbort(err);
  };
  if (ctrl.signal.aborted) onAbort();
  else ctrl.signal.addEventListener("abort", onAbort, { once: true });

  try {
    let current = initial;
    let target = startUrl;
    for (let hop = 0; ; hop++) {
      const res = await Promise.race([
        fetch(target, {
          signal: ctrl.signal,
          redirect: "manual",
          headers: opts.headers,
        }),
        abortPromise,
      ]);
      if (REDIRECT_STATUSES.has(res.status)) {
        try {
          await res.body?.cancel();
        } catch {}
        if (hop >= MAX_REDIRECT_HOPS) return null;
        const location = res.headers.get("location");
        if (!location) return null;
        let next: URL | null;
        try {
          next = validateFetchUrl(new URL(location, current));
        } catch {
          return null;
        }
        if (!next) return null;
        current = next;
        target = next.href;
        continue;
      }
      if (!res.ok) {
        try {
          await res.body?.cancel();
        } catch {}
        return null;
      }
      return await readBodyCapped(res, abortPromise);
    }
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    ctrl.signal.removeEventListener("abort", onAbort);
  }
}

export async function fetchAndExtract(
  url: string,
  opts: { timeoutMs?: number; maxChars?: number } = {},
): Promise<{ extracted: string; fetchedAt: string; ok: boolean }> {
  const timeoutMs = opts.timeoutMs ?? FETCH_TIMEOUT_MS;
  const maxChars = opts.maxChars ?? MAX_CHARS;
  const fetchedAt = new Date().toISOString();
  const html = await safeFetchToText(url, {
    timeoutMs,
    headers: {
      "User-Agent": "glimmer-bb-judge/1.0",
      Accept: "text/html,*/*",
    },
  });
  if (html === null) return { ok: false, fetchedAt, extracted: "" };
  return {
    ok: true,
    fetchedAt,
    extracted: truncateText(htmlToText(html), maxChars),
  };
}

export function evidenceFromHtml(
  url: string,
  title: string,
  html: string,
  source = "html",
): Evidence {
  const text = htmlToText(html);
  return {
    url,
    title,
    snippet: text.slice(0, 600),
    extracted: text,
    fetchedAt: new Date().toISOString(),
    source,
  };
}

export async function extractEvidence(ev: Evidence): Promise<Evidence> {
  if (ev.source === "mock" || ev.extracted) return ev;
  const html = await safeFetchToText(ev.url, {
    timeoutMs: FETCH_TIMEOUT_MS,
    headers: {
      "User-Agent":
        "glimmer-bb-judge/1.0 (+https://github.com/schererstefan/glimmer-baseball-flywheel)",
    },
  });
  if (html === null) return ev;
  const text = htmlToText(html);
  return {
    ...ev,
    extracted: text,
    snippet: text.slice(0, 500),
    fetchedAt: new Date().toISOString(),
  };
}

export async function extractAll(
  evs: Evidence[],
  concurrency = 3,
): Promise<Evidence[]> {
  const out: Evidence[] = [];
  for (let i = 0; i < evs.length; i += concurrency) {
    const chunk = evs.slice(i, i + concurrency);
    const res = await Promise.all(chunk.map(extractEvidence));
    out.push(...res);
  }
  return out;
}

export const extractBatch = extractAll;
