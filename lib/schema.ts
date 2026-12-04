import * as parquet_codec from './codec';
import * as parquet_compression from './compression';
import * as parquet_types from './types';
import { SchemaDefinition, ParquetField, RepetitionType, FieldDefinition, PrimitiveType } from './declare';
import { LogicalType } from '../gen-nodejs/parquet_types';
import { JSONSchema4 } from 'json-schema';
import { fromJsonSchema } from './jsonSchema';

/**
 * A parquet file schema
 */
export class ParquetSchema {
  schema: SchemaDefinition;
  fields: Record<string, ParquetField>;
  fieldList: ParquetField[];

  /**
   * Create a new schema from JSON Schema (json-schema.org)
   */
  static fromJsonSchema(jsonSchema: JSONSchema4) {
    const schema: SchemaDefinition = fromJsonSchema(jsonSchema);
    return new ParquetSchema(schema);
  }

  /**
   * Create a new schema from a JSON schema definition
   */
  constructor(schema: SchemaDefinition) {
    this.schema = schema;
    this.fields = buildFields(schema);
    this.fieldList = listFields(this.fields);
  }

  /**
   * Retrieve a field definition
   */
  findField(path: string | string[]) {
    if (typeof path === 'string') {
      path = path.split(',');
    } else {
      path = path.slice(0); // clone array
    }

    let n = this.fields;
    for (; path.length > 1; path.shift()) {
      const fields = n[path[0]]?.fields;
      if (isDefined(fields)) {
        n = fields;
      }
    }

    return n[path[0]];
  }

  /**
   * Retrieve a field definition and all the field's ancestors
   */
  findFieldBranch(path: string | string[]) {
    if (typeof path === 'string') {
      path = path.split(',');
    }

    const branch = [];
    let n = this.fields;
    for (; path.length > 0; path.shift()) {
      branch.push(n[path[0]]);

      const fields = n[path[0]].fields;
      if (path.length > 1 && isDefined(fields)) {
        n = fields;
      }
    }

    return branch;
  }
}

function buildFields(schema: SchemaDefinition, rLevelParentMax?: number, dLevelParentMax?: number, path?: string[]) {
  if (!rLevelParentMax) {
    rLevelParentMax = 0;
  }

  if (!dLevelParentMax) {
    dLevelParentMax = 0;
  }

  if (!path) {
    path = [];
  }

  const fieldList: Record<string, ParquetField> = {};
  let fieldErrors: string[] = [];
  for (const name in schema) {
    const opts = schema[name];

    /* field repetition type */
    const required = !opts.optional;
    const repeated = !!opts.repeated;
    let rLevelMax = rLevelParentMax;
    let dLevelMax = dLevelParentMax;

    let repetitionType: RepetitionType = 'REQUIRED';
    if (!required) {
      repetitionType = 'OPTIONAL';
      ++dLevelMax;
    }

    if (repeated) {
      repetitionType = 'REPEATED';
      ++rLevelMax;

      if (required) {
        ++dLevelMax;
      }
    }

    let nameWithPath = `${name}` || 'missing name';
    if (path && path.length > 0) {
      nameWithPath = `${path}.${nameWithPath}`;
    }

    /* nested field */

    if (opts.fields) {
      fieldList[name] = {
        name: name,
        path: path.concat(name),
        repetitionType: repetitionType,
        rLevelMax: rLevelMax,
        dLevelMax: dLevelMax,
        isNested: true,
        statistics: opts.statistics,
        fieldCount: Object.keys(opts.fields).length,
        fields: buildFields(opts.fields, rLevelMax, dLevelMax, path.concat(name)),
        logicalType: opts.logicalType,
      };

      if (opts.type == 'LIST' || opts.type == 'MAP') fieldList[name].originalType = opts.type;

      if (opts.logicalType) {
        fieldErrors = fieldErrors.concat(errorsForLogicalType(opts.logicalType, fieldList[name], nameWithPath));
      }

      continue;
    }

    // A DECIMAL logical type gives the precision and scale the field leaves out
    if (opts.logicalType?.DECIMAL) {
      opts.precision ??= opts.logicalType.DECIMAL.precision;
      opts.scale ??= opts.logicalType.DECIMAL.scale;
    }

    const typeDef = opts.type ? parquet_types.getParquetTypeDataObject(opts.type, opts) : undefined;
    if (!typeDef) {
      fieldErrors.push(`Invalid parquet type: ${opts.type || 'missing type'}, for Column: ${nameWithPath}`);
      continue;
    }

    /* field encoding */
    if (!opts.encoding) {
      opts.encoding = 'PLAIN';
    }

    if (!(opts.encoding in parquet_codec)) {
      fieldErrors.push(`Unsupported parquet encoding: ${opts.encoding}, for Column: ${nameWithPath}`);
    }

    if (!opts.compression) {
      opts.compression = 'UNCOMPRESSED';
    }

    if (!(opts.compression in parquet_compression.PARQUET_COMPRESSION_METHODS)) {
      fieldErrors.push(`Unsupported compression method: ${opts.compression}, for Column: ${nameWithPath}`);
    }

    // A TIME logical type picks the primitive type itself, so the declared type has to agree with it
    // TODO(review): before this change a TIME logical type silently overrode the declared type
    // (e.g. `type: 'INT64'` + TIME(MILLIS) was written as a valid INT32 TIME_MILLIS column), so
    // this check can't prevent an invalid file, it only rejects schemas that used to work.
    // The spec requires INT32 for MILLIS and parquet-rs rejects INT64 + TIME(MILLIS), but it never
    // derives the physical type. Keep this check (breaking) or drop it and keep the override?
    if (opts.logicalType?.TIME && opts.type !== typeDef.primitiveType && opts.type !== typeDef.originalType) {
      fieldErrors.push(`invalid logical type TIME for Column: ${nameWithPath}, does not match type ${opts.type}`);
    }

    if (typeDef.originalType === 'DECIMAL' || opts.logicalType?.DECIMAL) {
      // Default scale to 0 per https://github.com/apache/parquet-format/blob/master/LogicalTypes.md#decimal
      if (typeof opts.scale === 'undefined') opts.scale = 0;
      fieldErrors = fieldErrors.concat(errorsForDecimalOpts('DECIMAL', typeDef.primitiveType, opts, nameWithPath));
    }

    /* add to schema */
    fieldList[name] = {
      name: name,
      primitiveType: typeDef.primitiveType,
      originalType: typeDef.originalType,
      logicalType: opts.logicalType,
      path: path.concat([name]),
      repetitionType: repetitionType,
      encoding: opts.encoding,
      statistics: opts.statistics,
      compression: opts.compression,
      precision: opts.precision,
      scale: opts.scale,
      typeLength: opts.typeLength || typeDef.typeLength,
      rLevelMax: rLevelMax,
      dLevelMax: dLevelMax,
    };

    if (opts.logicalType) {
      fieldErrors = fieldErrors.concat(errorsForLogicalType(opts.logicalType, fieldList[name], nameWithPath));
    }
  }

  if (fieldErrors.length > 0) {
    throw fieldErrors.reduce((accumulator, currentVal) => accumulator + '\n' + currentVal);
  }

  return fieldList;
}

function listFields(fields: Record<string, ParquetField>) {
  let list: ParquetField[] = [];

  for (const k in fields) {
    list.push(fields[k]);

    const nestedFields = fields[k].fields;
    if (fields[k].isNested && isDefined(nestedFields)) {
      list = list.concat(listFields(nestedFields));
    }
  }

  return list;
}

function isDefined<T>(val: T | undefined): val is T {
  return val !== undefined;
}

function errorsForDecimalOpts(
  type: string,
  primitiveType: string | undefined,
  opts: FieldDefinition,
  columnName: string
): string[] {
  const fieldErrors = [];
  if (opts.precision === undefined || opts.precision < 1) {
    fieldErrors.push(
      `invalid schema for type: ${type}, for Column: ${columnName}, precision is required and must be be greater than 0`
    );
  } else if (!Number.isInteger(opts.precision)) {
    fieldErrors.push(`invalid schema for type: ${type}, for Column: ${columnName}, precision must be an integer`);
  } else if (primitiveType === 'INT64' && opts.precision > 18) {
    fieldErrors.push(
      `invalid schema for type: ${type} and primitive type: ${primitiveType} for Column: ${columnName}, can not handle precision over 18`
    );
  }
  if (typeof opts.scale === 'undefined' || opts.scale < 0) {
    fieldErrors.push(
      `invalid schema for type: ${type}, for Column: ${columnName}, scale is required to be 0 or greater`
    );
  } else if (!Number.isInteger(opts.scale)) {
    fieldErrors.push(`invalid schema for type: ${type}, for Column: ${columnName}, scale must be an integer`);
  } else if (opts.precision !== undefined && opts.scale > opts.precision) {
    fieldErrors.push(
      `invalid schema or precision for type: ${type}, for Column: ${columnName}, precision must be greater than or equal to scale`
    );
  }
  return fieldErrors;
}

const ALL_PRIMITIVE_TYPES: PrimitiveType[] = [
  'BOOLEAN',
  'INT32',
  'INT64',
  'INT96',
  'FLOAT',
  'DOUBLE',
  'BYTE_ARRAY',
  'FIXED_LEN_BYTE_ARRAY',
];

/**
 * Primitive types each logical type can annotate, following parquet-rs (schema/types.rs).
 * See https://github.com/apache/parquet-format/blob/master/LogicalTypes.md
 */
const PRIMITIVE_TYPES_BY_LOGICAL_TYPE: Record<string, (logicalType: LogicalType) => PrimitiveType[]> = {
  STRING: () => ['BYTE_ARRAY'],
  ENUM: () => ['BYTE_ARRAY'],
  JSON: () => ['BYTE_ARRAY'],
  BSON: () => ['BYTE_ARRAY'],
  GEOMETRY: () => ['BYTE_ARRAY'],
  GEOGRAPHY: () => ['BYTE_ARRAY'],
  UUID: () => ['FIXED_LEN_BYTE_ARRAY'],
  FLOAT16: () => ['FIXED_LEN_BYTE_ARRAY'],
  DATE: () => ['INT32'],
  TIME: (logicalType) => (logicalType.TIME?.unit.MILLIS ? ['INT32'] : ['INT64']),
  TIMESTAMP: () => ['INT64'],
  INTEGER: (logicalType) => (logicalType.INTEGER?.bitWidth === 64 ? ['INT64'] : ['INT32']),
  DECIMAL: () => ['INT32', 'INT64', 'FIXED_LEN_BYTE_ARRAY', 'BYTE_ARRAY'],
  UNKNOWN: () => ALL_PRIMITIVE_TYPES,
};

/** Logical types that annotate a group rather than a primitive field */
const GROUP_LOGICAL_TYPES = ['LIST', 'MAP', 'VARIANT'];

/** Logical types that need a FIXED_LEN_BYTE_ARRAY of a given length */
const TYPE_LENGTH_BY_LOGICAL_TYPE: Record<string, number> = { UUID: 16, FLOAT16: 2 };

function errorsForLogicalType(logicalType: LogicalType, field: ParquetField, columnName: string): string[] {
  let normalized: LogicalType;
  try {
    normalized = new LogicalType(logicalType);
  } catch (e) {
    return [`invalid logical type for Column: ${columnName}, ${(e as Error).message}`];
  }
  const names = Object.entries(normalized)
    .filter(([, value]) => value !== null)
    .map(([key]) => key);
  if (names.length !== 1) {
    return [`invalid logical type for Column: ${columnName}, exactly one logical type must be set`];
  }

  const name = names[0];
  const prefix = `invalid logical type ${name} for Column: ${columnName}`;
  const errors: string[] = [];

  // Readers reject a converted type that differs from the one the logical type implies
  if (field.originalType && field.originalType !== parquet_types.originalTypeFromLogicalType(normalized)) {
    errors.push(`${prefix}, does not match type ${field.originalType}`);
  }

  if (field.isNested) {
    if (!GROUP_LOGICAL_TYPES.includes(name)) {
      errors.push(`${prefix}, can not annotate a group`);
    }
    return errors;
  }

  const primitiveTypes = PRIMITIVE_TYPES_BY_LOGICAL_TYPE[name]?.(normalized) ?? [];
  if (!field.primitiveType || !primitiveTypes.includes(field.primitiveType)) {
    errors.push(`${prefix}, can not annotate primitive type ${field.primitiveType}`);
  }

  const typeLength = TYPE_LENGTH_BY_LOGICAL_TYPE[name];
  if (typeLength && field.typeLength !== typeLength) {
    errors.push(`${prefix}, requires typeLength ${typeLength}`);
  }

  const unit = (normalized.TIME ?? normalized.TIMESTAMP)?.unit;
  if (unit && !unit.MILLIS && !unit.MICROS && !unit.NANOS) {
    errors.push(`${prefix}, unit must be MILLIS, MICROS or NANOS`);
  }

  if (normalized.INTEGER && ![8, 16, 32, 64].includes(normalized.INTEGER.bitWidth)) {
    errors.push(`${prefix}, bitWidth must be 8, 16, 32 or 64`);
  }

  const decimal = normalized.DECIMAL;
  if (decimal && (decimal.precision !== field.precision || decimal.scale !== field.scale)) {
    errors.push(
      `${prefix}, precision ${decimal.precision} and scale ${decimal.scale} must match the field's precision ${field.precision} and scale ${field.scale}`
    );
  }
  if (decimal && decimal.precision > maxDecimalPrecision(field)) {
    errors.push(`${prefix}, precision ${decimal.precision} is too large for primitive type ${field.primitiveType}`);
  }

  return errors;
}

/** Largest DECIMAL precision a primitive type can hold, following parquet-rs */
function maxDecimalPrecision(field: ParquetField): number {
  switch (field.primitiveType) {
    case 'INT32':
      return 9;
    case 'INT64':
      return 18;
    case 'FIXED_LEN_BYTE_ARRAY':
      return Math.floor(Math.log10(2 ** (8 * (field.typeLength ?? 0) - 1) - 1));
    default:
      return Infinity;
  }
}
