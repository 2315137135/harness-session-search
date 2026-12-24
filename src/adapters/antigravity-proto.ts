import { readFileSync } from "node:fs";

type FieldSpec = [string, number, string, boolean];
type MessageDef = Record<number, FieldSpec>;
type CompactSchema = {
  t: Record<string, string>;
  m: Record<string, Record<string, (string | number)[]>>;
};

const PREFIXES: Record<string, string> = {
  "~": ".exa.cortex_pb.CortexStep",
  "@": ".exa.cortex_pb.",
  $: ".exa.codeium_common_pb.",
  "#": ".google.protobuf.",
};
const WELL_KNOWN: Record<string, MessageDef> = {
  ".google.protobuf.Timestamp": { 1: ["seconds", 3, "", false], 2: ["nanos", 5, "", false] },
  ".google.protobuf.Duration": { 1: ["seconds", 3, "", false], 2: ["nanos", 5, "", false] },
  ".google.protobuf.Struct": { 1: ["fields", 11, ".google.protobuf.Struct.FieldsEntry", true] },
  ".google.protobuf.Struct.FieldsEntry": {
    1: ["key", 9, "", false],
    2: ["value", 11, ".google.protobuf.Value", false],
  },
  ".google.protobuf.ListValue": { 1: ["values", 11, ".google.protobuf.Value", true] },
  ".google.protobuf.Value": {
    1: ["null_value", 14, "", false],
    2: ["number_value", 1, "", false],
    3: ["string_value", 9, "", false],
    4: ["bool_value", 8, "", false],
    5: ["struct_value", 11, ".google.protobuf.Struct", false],
    6: ["list_value", 11, ".google.protobuf.ListValue", false],
  },
};

const expand = (name: string): string =>
  PREFIXES[name[0]] ? PREFIXES[name[0]] + name.slice(1) : name;

let cached:
  | { types: Record<string, string>; definitions: Record<string, MessageDef>; payloadTypes: Map<string, string> }
  | undefined;

function loadSchema() {
  if (cached) return cached;
  const raw = JSON.parse(
    readFileSync(new URL("./antigravity-schema.json", import.meta.url), "utf8"),
  ) as CompactSchema;
  const definitions: Record<string, MessageDef> = { ...WELL_KNOWN };
  const payloadTypes = new Map<string, string>();
  for (const [shortName, fields] of Object.entries(raw.m)) {
    const fullName = expand(shortName);
    const def: MessageDef = {};
    for (const [num, [name, kind, third, fourth]] of Object.entries(fields)) {
      def[Number(num)] = [
        name as string,
        kind as number,
        typeof third === "string" ? expand(third) : "",
        third === 1 || fourth === 1,
      ];
    }
    definitions[fullName] = def;
    payloadTypes.set(fullName.toLowerCase(), fullName);
  }
  cached = { types: raw.t, definitions, payloadTypes };
  return cached;
}

export type Field = { number: number; wire: number; value: bigint | Buffer };
export function protobufFields(data: Buffer): Field[] {
  let offset = 0;
  const variable = () => {
    let value = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      if (offset >= data.length)
        throw new Error("Truncated Antigravity protobuf varint");
      const byte = data[offset++];
      value |= BigInt(byte & 127) << shift;
      if (!(byte & 128)) return value;
    }
    throw new Error("Invalid Antigravity protobuf varint");
  };
  const result: Field[] = [];
  while (offset < data.length) {
    const tag = Number(variable()), number = tag >>> 3, wire = tag & 7;
    if (!number) throw new Error("Invalid Antigravity protobuf field");
    if (wire === 0) result.push({ number, wire, value: variable() });
    else {
      const size = wire === 2 ? Number(variable()) : wire === 1 ? 8 : wire === 5 ? 4 : -1;
      if (size < 0 || !Number.isSafeInteger(size) || offset + size > data.length)
        throw new Error("Invalid or truncated Antigravity protobuf payload");
      result.push({ number, wire, value: data.subarray(offset, offset + size) });
      offset += size;
    }
  }
  return result;
}
export function bytes(fields: Field[], number: number): Buffer | undefined {
  return fields.find((f) => f.number === number && f.wire === 2)?.value as Buffer | undefined;
}
export function integer(fields: Field[], number: number): number {
  const field = fields.find((f) => f.number === number && f.wire === 0);
  return field ? Number(field.value) : 0;
}
export function decodeMessage(type: string, buffer: Buffer, depth = 0): Record<string, any> {
  if (depth > 32)
    throw new Error("Antigravity protobuf nesting exceeds 32 levels");
  const { definitions } = loadSchema();
  const definition = definitions[type];
  if (!definition) return {};
  const output: Record<string, any> = {};
  for (const field of protobufFields(buffer)) {
    const spec = definition[field.number];
    if (!spec) continue;
    const [name, kind, ref, repeated] = spec;
    let value: unknown;
    if (kind === 9 && field.wire === 2)
      value = (field.value as Buffer).toString("utf8");
    else if (kind === 11 && field.wire === 2 && definitions[ref])
      value = decodeMessage(ref, field.value as Buffer, depth + 1);
    else if (field.wire === 0) {
      let num = field.value as bigint;
      if (kind === 3 || kind === 5 || kind === 14)
        num = BigInt.asIntN(kind === 3 ? 64 : 32, num);
      if (kind === 17 || kind === 18) num = (num >> 1n) ^ -(num & 1n);
      value =
        kind === 8
          ? num !== 0n
          : num > BigInt(Number.MAX_SAFE_INTEGER) || num < BigInt(Number.MIN_SAFE_INTEGER)
            ? String(num)
            : Number(num);
    } else if (kind === 1 && field.wire === 1)
      value = (field.value as Buffer).readDoubleLE();
    else if (kind === 2 && field.wire === 5)
      value = (field.value as Buffer).readFloatLE();
    else continue;
    if (repeated) {
      const list = output[name];
      if (list) list.push(value);
      else output[name] = [value];
    } else output[name] = value;
  }
  return output;
}
export function stepPayload(type: number, data: Buffer): Record<string, any> {
  const { types, payloadTypes } = loadSchema();
  const name = types[type];
  if (!name) throw new Error(`Unsupported Antigravity step type ${type}`);
  const typeName = `.exa.cortex_pb.CortexStep${name
    .toLowerCase()
    .split("_")
    .map((x) => x[0].toUpperCase() + x.slice(1))
    .join("")}`;
  const resolved = payloadTypes.get(typeName.toLowerCase());
  if (!resolved) throw new Error(`Unsupported Antigravity payload ${name}`);
  return decodeMessage(resolved, data);
}
