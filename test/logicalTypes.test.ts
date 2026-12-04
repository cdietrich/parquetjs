import { assert, expect } from 'chai';
import { ParquetSchema, ParquetWriter, ParquetReader, ParquetFieldBuilder } from '../parquet';
import {
  ConvertedType,
  DateType,
  DecimalType,
  EnumType,
  Float16Type,
  IntType,
  JsonType,
  ListType,
  LogicalType,
  MapType,
  MicroSeconds,
  MilliSeconds,
  NanoSeconds,
  SchemaElement,
  StringType,
  TimestampType,
  TimeType,
  TimeUnit,
  UUIDType,
} from '../gen-nodejs/parquet_types';
import { FieldDefinition, ParquetRecord } from '../lib/declare';

const MILLIS = new TimeUnit({ MILLIS: new MilliSeconds() });
const MICROS = new TimeUnit({ MICROS: new MicroSeconds() });
const NANOS = new TimeUnit({ NANOS: new NanoSeconds() });

const timestamp = (isAdjustedToUTC: boolean, unit: TimeUnit) =>
  new LogicalType({ TIMESTAMP: new TimestampType({ isAdjustedToUTC, unit }) });

describe('Logical types in the file footer', function () {
  let footer: SchemaElement[];
  let row: ParquetRecord;

  const column = (name: string) => {
    const element = footer.find((e) => e.name === name);
    expect(element, `footer element ${name}`).to.exist;
    return element!;
  };

  before(async function () {
    const schema = new ParquetSchema({
      ts_millis_utc: { type: 'INT64', logicalType: timestamp(true, MILLIS) },
      ts_millis_local: { type: 'INT64', logicalType: timestamp(false, MILLIS) },
      ts_micros_utc: { type: 'INT64', logicalType: timestamp(true, MICROS) },
      ts_micros_local: { type: 'INT64', logicalType: timestamp(false, MICROS) },
      ts_nanos_utc: { type: 'INT64', logicalType: timestamp(true, NANOS) },
      time_micros: ParquetFieldBuilder.createTimeField(new TimeType({ isAdjustedToUTC: true, unit: MICROS }), false),
      date: { type: 'INT32', logicalType: new LogicalType({ DATE: new DateType() }) },
      string: { type: 'BYTE_ARRAY', logicalType: new LogicalType({ STRING: new StringType() }) },
      int8: { type: 'INT32', logicalType: new LogicalType({ INTEGER: new IntType({ bitWidth: 8, isSigned: true }) }) },
      uint64: {
        type: 'INT64',
        logicalType: new LogicalType({ INTEGER: new IntType({ bitWidth: 64, isSigned: false }) }),
      },
      decimal: {
        type: 'INT64',
        logicalType: new LogicalType({ DECIMAL: new DecimalType({ precision: 10, scale: 2 }) }),
      },
      enum: { type: 'BYTE_ARRAY', logicalType: new LogicalType({ ENUM: new EnumType() }) },
      uuid: { type: 'FIXED_LEN_BYTE_ARRAY', typeLength: 16, logicalType: new LogicalType({ UUID: new UUIDType() }) },
      float16: {
        type: 'FIXED_LEN_BYTE_ARRAY',
        typeLength: 2,
        logicalType: new LogicalType({ FLOAT16: new Float16Type() }),
      },
      ts_type_and_logical_type: { type: 'TIMESTAMP_MICROS', logicalType: timestamp(false, MICROS) },
      plain_object: {
        type: 'INT64',
        logicalType: { TIMESTAMP: { isAdjustedToUTC: true, unit: { MICROS: {} } } },
      },
      list: {
        optional: true,
        logicalType: new LogicalType({ LIST: new ListType() }),
        fields: {
          list: {
            repeated: true,
            fields: { element: { type: 'INT32' } },
          },
        },
      },
      map: {
        logicalType: new LogicalType({ MAP: new MapType() }),
        fields: {
          key_value: {
            repeated: true,
            fields: { key: { type: 'UTF8' }, value: { type: 'INT32', optional: true } },
          },
        },
      },
      utf8_without_logical_type: { type: 'UTF8' },
      int64_without_logical_type: { type: 'INT64' },
    });

    const filename = 'logical-types.parquet';
    const writer = await ParquetWriter.openFile(schema, filename);
    await writer.appendRow({
      ts_millis_utc: 1700000000000n,
      ts_millis_local: 1700000000000n,
      ts_micros_utc: 1700000000123456n,
      ts_micros_local: 1700000000000000n,
      ts_nanos_utc: 1700000000000000000n,
      time_micros: { value: 3723000000n, unit: 'MICROS', isAdjustedToUTC: true },
      date: 19675,
      string: 'hello',
      int8: -8,
      uint64: 64n,
      decimal: 12345n,
      enum: 'RED',
      uuid: Buffer.alloc(16, 0xab),
      float16: Buffer.from([0x00, 0x3c]),
      ts_type_and_logical_type: new Date('2023-11-14T22:13:20.123Z'),
      plain_object: 1700000000000000n,
      list: { list: [{ element: 1 }, { element: 2 }] },
      map: { key_value: [{ key: 'a', value: 1 }] },
      utf8_without_logical_type: 'plain',
      int64_without_logical_type: 1n,
    });
    await writer.close();

    const reader = await ParquetReader.openFile(filename);
    footer = reader.metadata!.schema;
    row = await reader.getCursor().next();
    await reader.close();
  });

  it('writes TIMESTAMP and derives TIMESTAMP_MILLIS / TIMESTAMP_MICROS for both UTC and local', function () {
    const cases = [
      ['ts_millis_utc', true, 'MILLIS', ConvertedType.TIMESTAMP_MILLIS],
      ['ts_millis_local', false, 'MILLIS', ConvertedType.TIMESTAMP_MILLIS],
      ['ts_micros_utc', true, 'MICROS', ConvertedType.TIMESTAMP_MICROS],
      ['ts_micros_local', false, 'MICROS', ConvertedType.TIMESTAMP_MICROS],
    ] as const;
    for (const [name, isAdjustedToUTC, unit, convertedType] of cases) {
      const element = column(name);
      expect(element.logicalType?.TIMESTAMP?.isAdjustedToUTC, name).to.equal(isAdjustedToUTC);
      expect(element.logicalType?.TIMESTAMP?.unit[unit], name).to.exist;
      expect(element.converted_type, name).to.equal(convertedType);
    }
  });

  it('writes TIMESTAMP NANOS without a converted type', function () {
    const element = column('ts_nanos_utc');
    expect(element.logicalType?.TIMESTAMP?.unit.NANOS).to.exist;
    expect(element.converted_type).to.equal(null);
  });

  it('writes TIME alongside the TIME_MICROS converted type', function () {
    const element = column('time_micros');
    expect(element.logicalType?.TIME?.isAdjustedToUTC).to.equal(true);
    expect(element.logicalType?.TIME?.unit.MICROS).to.exist;
    expect(element.converted_type).to.equal(ConvertedType.TIME_MICROS);
  });

  it('writes DATE, STRING and INTEGER with their converted types', function () {
    expect(column('date').logicalType?.DATE).to.exist;
    expect(column('date').converted_type).to.equal(ConvertedType.DATE);

    expect(column('string').logicalType?.STRING).to.exist;
    expect(column('string').converted_type).to.equal(ConvertedType.UTF8);

    expect(column('int8').logicalType?.INTEGER).to.deep.include({ bitWidth: 8, isSigned: true });
    expect(column('int8').converted_type).to.equal(ConvertedType.INT_8);

    expect(column('uint64').logicalType?.INTEGER).to.deep.include({ bitWidth: 64, isSigned: false });
    expect(column('uint64').converted_type).to.equal(ConvertedType.UINT_64);
  });

  it('writes DECIMAL with precision and scale taken from the logical type', function () {
    const element = column('decimal');
    expect(element.logicalType?.DECIMAL).to.deep.include({ precision: 10, scale: 2 });
    expect(element.converted_type).to.equal(ConvertedType.DECIMAL);
    expect(element.precision).to.equal(10);
    expect(element.scale).to.equal(2);
  });

  it('writes ENUM with the ENUM converted type', function () {
    expect(column('enum').logicalType?.ENUM).to.exist;
    expect(column('enum').converted_type).to.equal(ConvertedType.ENUM);
  });

  it('writes UUID and FLOAT16 without a converted type', function () {
    expect(column('uuid').logicalType?.UUID).to.exist;
    expect(column('uuid').converted_type).to.equal(null);

    expect(column('float16').logicalType?.FLOAT16).to.exist;
    expect(column('float16').converted_type).to.equal(null);
  });

  it('keeps the converted type of a field type that matches the logical type', function () {
    const element = column('ts_type_and_logical_type');
    expect(element.logicalType?.TIMESTAMP?.isAdjustedToUTC).to.equal(false);
    expect(element.converted_type).to.equal(ConvertedType.TIMESTAMP_MICROS);
  });

  it('accepts a logical type given as a plain object', function () {
    const element = column('plain_object');
    expect(element.logicalType?.TIMESTAMP?.isAdjustedToUTC).to.equal(true);
    expect(element.logicalType?.TIMESTAMP?.unit.MICROS).to.exist;
    expect(element.converted_type).to.equal(ConvertedType.TIMESTAMP_MICROS);
  });

  it('writes the logical type of nested LIST and MAP fields', function () {
    expect(column('list').num_children).to.equal(1);
    expect(column('list').logicalType?.LIST).to.exist;
    expect(column('list').converted_type).to.equal(ConvertedType.LIST);

    expect(column('map').num_children).to.equal(1);
    expect(column('map').logicalType?.MAP).to.exist;
    expect(column('map').converted_type).to.equal(ConvertedType.MAP);
  });

  it('leaves fields without a logical type unchanged', function () {
    expect(column('utf8_without_logical_type').logicalType).to.equal(null);
    expect(column('utf8_without_logical_type').converted_type).to.equal(ConvertedType.UTF8);

    expect(column('int64_without_logical_type').logicalType).to.equal(null);
    expect(column('int64_without_logical_type').converted_type).to.equal(null);
  });

  // ParquetReader picks its type from the converted type, so the derived converted types change how
  // parquetjs reads these columns back, the same way as declaring type: 'TIMESTAMP_MICROS', 'DATE' etc.
  it('reads derived converted types back like the matching field types', function () {
    expect(row.ts_micros_utc).to.deep.equal(new Date('2023-11-14T22:13:20.123Z')); // microseconds are dropped
    expect(row.ts_nanos_utc).to.equal(1700000000000000000n); // no converted type, stays raw
    expect(row.date).to.deep.equal(new Date('2023-11-14T00:00:00.000Z'));
    expect(row.string).to.equal('hello');
    expect(row.enum).to.equal('RED');
    expect(row.decimal).to.equal(123.45);
    expect(row.int8).to.equal(-8);
    expect(row.uint64).to.equal(64n);
  });
});

const INVALID_FIELDS: [string, FieldDefinition, string][] = [
  [
    'a logical type that conflicts with the field type',
    { type: 'UTF8', logicalType: new LogicalType({ ENUM: new EnumType() }) },
    'invalid logical type ENUM for Column: col, does not match type UTF8',
  ],
  [
    'JSON on a UTF8 field',
    { type: 'UTF8', logicalType: new LogicalType({ JSON: new JsonType() }) },
    'invalid logical type JSON for Column: col, does not match type UTF8',
  ],
  [
    'a timestamp unit that differs from the field type',
    { type: 'TIMESTAMP_MILLIS', logicalType: timestamp(true, MICROS) },
    'invalid logical type TIMESTAMP for Column: col, does not match type TIMESTAMP_MILLIS',
  ],
  [
    'a logical type without a converted type on a field type that has one',
    { type: 'TIMESTAMP_MICROS', logicalType: timestamp(true, NANOS) },
    'invalid logical type TIMESTAMP for Column: col, does not match type TIMESTAMP_MICROS',
  ],
  [
    'DECIMAL precision and scale that differ from the field',
    {
      type: 'DECIMAL',
      precision: 10,
      scale: 2,
      logicalType: new LogicalType({ DECIMAL: new DecimalType({ precision: 12, scale: 3 }) }),
    },
    "invalid logical type DECIMAL for Column: col, precision 12 and scale 3 must match the field's precision 10 and scale 2",
  ],
  [
    'DECIMAL precision too large for INT32',
    { type: 'INT32', logicalType: new LogicalType({ DECIMAL: new DecimalType({ precision: 10, scale: 2 }) }) },
    'invalid logical type DECIMAL for Column: col, precision 10 is too large for primitive type INT32',
  ],
  [
    'DECIMAL precision too large for a FIXED_LEN_BYTE_ARRAY length',
    {
      type: 'FIXED_LEN_BYTE_ARRAY',
      typeLength: 4,
      logicalType: new LogicalType({ DECIMAL: new DecimalType({ precision: 10, scale: 2 }) }),
    },
    'invalid logical type DECIMAL for Column: col, precision 10 is too large for primitive type FIXED_LEN_BYTE_ARRAY',
  ],
  [
    'TIME(MILLIS) on INT64',
    { type: 'INT64', logicalType: new LogicalType({ TIME: new TimeType({ isAdjustedToUTC: true, unit: MILLIS }) }) },
    'invalid logical type TIME for Column: col, does not match type INT64',
  ],
  [
    'TIME on a UTF8 field',
    { type: 'UTF8', logicalType: new LogicalType({ TIME: new TimeType({ isAdjustedToUTC: true, unit: MICROS }) }) },
    'invalid logical type TIME for Column: col, does not match type UTF8',
  ],
  [
    'TIMESTAMP on INT32',
    { type: 'INT32', logicalType: timestamp(true, MILLIS) },
    'invalid logical type TIMESTAMP for Column: col, can not annotate primitive type INT32',
  ],
  [
    'STRING on INT64',
    { type: 'INT64', logicalType: new LogicalType({ STRING: new StringType() }) },
    'invalid logical type STRING for Column: col, can not annotate primitive type INT64',
  ],
  [
    'INTEGER(32) on INT64',
    { type: 'INT64', logicalType: new LogicalType({ INTEGER: new IntType({ bitWidth: 32, isSigned: true }) }) },
    'invalid logical type INTEGER for Column: col, can not annotate primitive type INT64',
  ],
  [
    'an INTEGER bit width that does not exist',
    { type: 'INT32', logicalType: new LogicalType({ INTEGER: new IntType({ bitWidth: 12, isSigned: true }) }) },
    'invalid logical type INTEGER for Column: col, bitWidth must be 8, 16, 32 or 64',
  ],
  [
    'UUID with the wrong length',
    { type: 'FIXED_LEN_BYTE_ARRAY', typeLength: 8, logicalType: new LogicalType({ UUID: new UUIDType() }) },
    'invalid logical type UUID for Column: col, requires typeLength 16',
  ],
  [
    'LIST on a primitive field',
    { type: 'INT32', logicalType: new LogicalType({ LIST: new ListType() }) },
    'invalid logical type LIST for Column: col, can not annotate primitive type INT32',
  ],
  [
    'STRING on a group',
    { logicalType: new LogicalType({ STRING: new StringType() }), fields: { a: { type: 'INT32' } } },
    'invalid logical type STRING for Column: col, can not annotate a group',
  ],
  [
    'a logical type with no member set',
    { type: 'INT64', logicalType: {} },
    'invalid logical type for Column: col, exactly one logical type must be set',
  ],
  [
    'a logical type that is missing a required field',
    { type: 'INT64', logicalType: { TIMESTAMP: { unit: MICROS } } as LogicalType },
    'invalid logical type for Column: col, Required field isAdjustedToUTC is unset!',
  ],
];

describe('Logical type validation', function () {
  for (const [description, field, message] of INVALID_FIELDS) {
    it(`rejects ${description}`, function () {
      assert.throws(() => new ParquetSchema({ col: field }), message);
    });
  }
});
