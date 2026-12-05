// Line-based helpers over the compose files, shared by the infra tests. They
// read the committed YAML as text (the test container has no docker CLI)
// and model only what these files use: 2-space indents, one service per
// top-level `  name:` line under `services:`.
import { readFileSync } from "node:fs";

export function readAppFile(file: string): string {
  return readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");
}

// Names of the top-level entries of one root section (`services`,
// `networks`, ...), in file order.
export function sectionKeys(text: string, section: string): string[] {
  const lines = text.split("\n");
  const start = lines.indexOf(`${section}:`);
  if (start === -1) return [];
  const keys: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break;
    const key = /^ {2}([a-z][a-z0-9-]*):/.exec(line);
    if (key?.[1]) keys.push(key[1]);
  }
  return keys;
}

// Text of one entry of a root section, from its `  name:` line up to the
// next entry or root key. Comment lines are dropped: they are not
// configuration.
export function entryBlock(
  text: string,
  section: string,
  name: string,
): string | undefined {
  const lines = text.split("\n");
  const sectionStart = lines.indexOf(`${section}:`);
  if (sectionStart === -1) return undefined;
  const start = lines.findIndex(
    (line, index) =>
      index > sectionStart && new RegExp(`^ {2}${name}:`).test(line),
  );
  if (start === -1) return undefined;
  const end = lines.findIndex(
    (line, index) =>
      index > start && (/^ {2}[a-z][a-z0-9-]*:/.test(line) || /^\S/.test(line)),
  );
  return lines
    .slice(start, end === -1 ? undefined : end)
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
}

export function serviceBlock(text: string, name: string): string | undefined {
  return entryBlock(text, "services", name);
}

// Items of a block-style list key of a service (`    networks:` followed by
// `      - item` lines), or the keys of a map-style one.
export function serviceList(block: string, key: string): string[] {
  const lines = block.split("\n");
  const start = lines.indexOf(`    ${key}:`);
  if (start === -1) return [];
  const items: string[] = [];
  for (const line of lines.slice(start + 1)) {
    // Deeper lines are details of the previous item.
    if (/^ {7}/.test(line)) continue;
    const item = /^ {6}(?:- )?"?([A-Za-z0-9_.-]+)/.exec(line);
    if (!item) break;
    items.push(item[1] ?? "");
  }
  return items;
}

// Minimal model of compose variable interpolation, enough for these files:
// `${VAR}`, `${VAR:-default}`, `${VAR-default}`, `${VAR:?message}` and
// `${VAR?message}`, with nested `${...}` inside a default. Like compose, `:-`
// falls back when the variable is unset or empty, `-` only when unset; a
// missing required variable throws naming the variable, never a value.
export function interpolate(
  text: string,
  vars: Record<string, string>,
): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const start = text.indexOf("${", i);
    if (start === -1) return out + text.slice(i);
    const end = closingBrace(text, start + 2);
    out += text.slice(i, start) + resolve(text.slice(start + 2, end), vars);
    i = end + 1;
  }
  return out;
}

function closingBrace(text: string, from: number): number {
  let depth = 1;
  for (let j = from; j < text.length; j++) {
    if (text.startsWith("${", j)) depth++;
    else if (text[j] === "}" && --depth === 0) return j;
  }
  throw new Error(`unterminated interpolation in: ${text}`);
}

function resolve(inner: string, vars: Record<string, string>): string {
  const match = /^([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-?])(.*))?$/.exec(inner);
  if (!match) throw new Error(`unsupported interpolation: ${inner}`);
  const name = match[1] ?? "";
  const op = match[2] ?? "";
  const value = vars[name];
  const missing = value === undefined || (op.startsWith(":") && value === "");
  if (!missing) return value;
  if (op.endsWith("?")) throw new Error(`required: ${name}`);
  return op.endsWith("-") ? interpolate(match[3] ?? "", vars) : "";
}

// The raw (uninterpolated) `environment:` map of one service block.
export function rawEnv(block: string): Record<string, string> {
  const env: Record<string, string> = {};
  const lines = block.split("\n");
  const start = lines.indexOf("    environment:");
  if (start === -1) return env;
  for (const line of lines.slice(start + 1)) {
    const entry = /^ {6}([A-Z0-9_]+): (.*)$/.exec(line);
    if (!entry) break;
    const [, key = "", raw = ""] = entry;
    env[key] = raw.replace(/^"(.*)"$/, "$1");
  }
  return env;
}
