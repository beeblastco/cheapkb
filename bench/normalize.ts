import { createHash } from "node:crypto";

export type Step = { name: string; value: unknown };

const HEX_64 = /\b[0-9a-f]{64}\b/g;
const ISO_TIME = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g;
const TOKEN = /ck[sb]_([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]{43}/g;
const UUID =
  /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/g;
// Values that depend on the clock or on random bytes, and are replaced whatever they hold.
const CLOCK_FIELDS = new Set([
  "claimedAt",
  "dispatchEventId",
  "embedClaimedAt",
  "expiresAt",
  "lastRefill",
  "signature",
  "storageCostNano",
  "storageUsd",
  "ttl",
  "versionId",
  "x-amz-signature",
]);

/** Replaces what differs between any two runs, so what is left must match exactly: random ids
 * become numbers in order of appearance, times and signatures become markers. */
export function normalize(steps: Step[]): Step[] {
  const raw = JSON.stringify(steps);
  const secrets = new Map<string, string>();
  for (const [token] of raw.matchAll(TOKEN)) {
    const label = `secret-${secrets.size}`;
    if (secrets.has(token)) continue;
    secrets.set(token, label);
    secrets.set(sha256(token), `${label}-hash`);
  }
  const ids = new Map<string, string>();

  return steps.map(({ name, value }) => ({
    name: scrub(name, ids, secrets),
    value: clean(value, "", ids, secrets),
  }));
}

/** Walks a value; text that is itself JSON or an encoded policy is opened and walked too, but
 * keeps its key order, since clients see it. */
function clean(
  value: unknown,
  field: string,
  ids: Map<string, string>,
  secrets: Map<string, string>,
): unknown {
  if (value === null || value === undefined) return value;
  if (CLOCK_FIELDS.has(field.toLowerCase()) || CLOCK_FIELDS.has(field)) {
    return `<${field}>`;
  }
  if (field === "tokens") return "<tokens>";
  if (typeof value === "string") {
    if (field === "Policy" || field === "cursor") {
      return clean(decodeJson(value), "decoded", ids, secrets);
    }
    if (/^[[{]/.test(value)) {
      try {
        // The original text is checked too, so spacing and escapes must match.
        const parsed: unknown = JSON.parse(value);
        return {
          json: clean(parsed, "", ids, secrets),
          canonical: JSON.stringify(parsed) === value,
        };
      } catch {
        return scrub(value, ids, secrets);
      }
    }
    return scrub(value, ids, secrets);
  }
  if (typeof value === "number") {
    return value > 1.7e12 && value < 2e12 ? "<ms>" : value;
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => clean(item, "", ids, secrets));
    return isUnordered(field) ? sorted(items) : items;
  }
  if (typeof value !== "object") return value;
  const entries = Object.entries(value).map(([key, item]) => [
    scrub(key, ids, secrets),
    clean(item, key, ids, secrets),
  ]) as Array<[string, unknown]>;

  // A DynamoDB row or map and vector metadata have no key order, but a JSON response does.
  return isTableRow(value) ||
    ["M", "headers", "metadata", "objects"].includes(field)
    ? Object.fromEntries(entries.sort(([a], [b]) => (a < b ? -1 : 1)))
    : Object.fromEntries(entries);
}

function decodeJson(value: string): unknown {
  try {
    return JSON.parse(Buffer.from(value, "base64").toString());
  } catch {
    return value;
  }
}

function isTableRow(value: object): boolean {
  return "pk" in value;
}

/** Lists whose order carries no meaning: table scans, stored vectors and queue contents. */
function isUnordered(field: string): boolean {
  return (
    field.startsWith("cheapkb-") ||
    ["accounts", "meta", "plans", "rateLimits", "tags", "vectors"].includes(
      field,
    )
  );
}

// JavaScript names half of an emoji in a JSON error, which no UTF-8 program can repeat.
function scrub(
  value: string,
  ids: Map<string, string>,
  secrets: Map<string, string>,
): string {
  return (
    value
      .replace("Unexpected token '\ud83d'", "Unexpected token '\u{1F600}'")
      .replace(TOKEN, (token) => `<${secrets.get(token) ?? "secret"}>`)
      .replace(HEX_64, (hash) => {
        const label = secrets.get(hash);
        return label ? `<${label}>` : hash;
      })
      .replace(UUID, (id) => {
        if (!ids.has(id)) ids.set(id, `id-${ids.size}`);
        return `<${ids.get(id)}>`;
      })
      .replace(/https:\/\/127\.0\.0\.1:\d+/g, "<aws>")
      .replace(ISO_TIME, "<time>")
      .replace(/\b1[789]\d{11}\b/g, "<ms>")
      .replace(/\b\d{8}T\d{6}Z\b/g, "<amz-date>")
      // Optional signed parameters that change no bytes the link serves.
      .replace(
        /X-Amz-Content-Sha256=UNSIGNED-PAYLOAD&|&x-amz-checksum-mode=ENABLED/g,
        "",
      )
      .replace(/X-Amz-Signature=[0-9a-f]+/g, "X-Amz-Signature=<signature>")
      .replace(
        /\?[^\s"]*X-Amz-[^\s"]*/g,
        (query) => `?${query.slice(1).split("&").sort().join("&")}`,
      )
      .replace(/message-\d+/g, "<message>")
      .replace(/request-\d+/g, "<request>")
  );
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function sorted(items: unknown[]): unknown[] {
  return items
    .map((item) => JSON.stringify(item))
    .sort()
    .map((item) => JSON.parse(item) as unknown);
}
