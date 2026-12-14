import schema from "./antigravity-schema.js";

const payloadTypes = new Map(
  Object.keys(schema.messages).map((name) => [name.toLowerCase(), name]),
);
const definitions: typeof schema.messages = {
  ...schema.messages,
  ".google.protobuf.Timestamp": {
    1: ["seconds", 3, "", false],
    2: ["nanos", 5, "", false],
  },
  ".google.protobuf.Duration": {
    1: ["seconds", 3, "", false],
    2: ["nanos", 5, "", false],
  },
  ".google.protobuf.Struct": {
    1: ["fields", 11, ".google.protobuf.Struct.FieldsEntry", true],
  },
  ".google.protobuf.Struct.FieldsEntry": {
    1: ["key", 9, "", false],
    2: ["value", 11, ".google.protobuf.Value", false],
  },
  ".google.protobuf.ListValue": {
    1: ["values", 11, ".google.protobuf.Value", true],
  },
  ".google.protobuf.Value": {
    1: ["null_value", 14, "", false],
    2: ["number_value", 1, "", false],
    3: ["string_value", 9, "", false],
    4: ["bool_value", 8, "", false],
    5: ["struct_value", 11, ".google.protobuf.Struct", false],
    6: ["list_value", 11, ".google.protobuf.ListValue", false],
  },
};

type Field = { number: number; wire: number; value: bigint | Buffer };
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
    const tag = Number(variable()),
      number = tag >>> 3,
      wire = tag & 7;
    if (!number) throw new Error("Invalid Antigravity protobuf field");
    if (wire === 0) result.push({ number, wire, value: variable() });
    else {
      const size =
        wire === 2 ? Number(variable()) : wire === 1 ? 8 : wire === 5 ? 4 : -1;
      if (
        size < 0 ||
        !Number.isSafeInteger(size) ||
        offset + size > data.length
      )
        throw new Error("Invalid or truncated Antigravity protobuf payload");
      result.push({
        number,
        wire,
        value: data.subarray(offset, offset + size),
      });
      offset += size;
    }
  }
  return result;
}
export function bytes(fields: Field[], number: number): Buffer | undefined {
  const field = fields.find((f) => f.number === number && f.wire === 2);
  return field?.value as Buffer | undefined;
}
export function integer(fields: Field[], number: number): number {
  const field = fields.find((f) => f.number === number && f.wire === 0);
  return field ? Number(field.value) : 0;
}
export function decodeMessage(
  type: string,
  buffer: Buffer,
  depth = 0,
): Record<string, any> {
  if (depth > 32)
    throw new Error("Antigravity protobuf nesting exceeds 32 levels");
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
      let integer = field.value as bigint;
      if ([3, 5, 14].includes(kind))
        integer = BigInt.asIntN(kind === 3 ? 64 : 32, integer);
      if ([17, 18].includes(kind)) integer = (integer >> 1n) ^ -(integer & 1n);
      value =
        kind === 8
          ? integer !== 0n
          : integer > BigInt(Number.MAX_SAFE_INTEGER) ||
              integer < BigInt(Number.MIN_SAFE_INTEGER)
            ? String(integer)
            : Number(integer);
    } else if (kind === 1 && field.wire === 1)
      value = (field.value as Buffer).readDoubleLE();
    else if (kind === 2 && field.wire === 5)
      value = (field.value as Buffer).readFloatLE();
    else continue;
    if (repeated) (output[name] ??= []).push(value);
    else output[name] = value;
  }
  return output;
}
export function stepPayload(type: number, data: Buffer): Record<string, any> {
  const name = schema.types[type];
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
