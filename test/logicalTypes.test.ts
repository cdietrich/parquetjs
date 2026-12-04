import { expect } from 'chai';
import { ParquetSchema, ParquetWriter, ParquetReader, ParquetFieldBuilder } from '../parquet';
import {
  ConvertedType,
  DateType,
  DecimalType,
  EnumType,
  IntType,
  ListType,
  LogicalType,
  MicroSeconds,
  MilliSeconds,
  NanoSeconds,
  SchemaElement,
  StringType,
  TimestampType,
  TimeType,
  TimeUnit,
} from '../gen-nodejs/parquet_types';

const MILLIS = new TimeUnit({ MILLIS: new MilliSeconds() });
const MICROS = new TimeUnit({ MICROS: new MicroSeconds() });
const NANOS = new TimeUnit({ NANOS: new NanoSeconds() });

const timestamp = (isAdjustedToUTC: boolean, unit: TimeUnit) =>
  new LogicalType({ TIMESTAMP: new TimestampType({ isAdjustedToUTC, unit }) });

describe('Logical types in the file footer', function () {
  let footer: SchemaElement[];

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
      enum_as_utf8: { type: 'UTF8', logicalType: new LogicalType({ ENUM: new EnumType() }) },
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
      utf8_without_logical_type: { type: 'UTF8' },
      int64_without_logical_type: { type: 'INT64' },
    });

    const filename = 'logical-types.parquet';
    const writer = await ParquetWriter.openFile(schema, filename);
    await writer.appendRow({
      ts_millis_utc: 1700000000000n,
      ts_millis_local: 1700000000000n,
      ts_micros_utc: 1700000000000000n,
      ts_micros_local: 1700000000000000n,
      ts_nanos_utc: 1700000000000000000n,
      time_micros: { value: 3723000000n, unit: 'MICROS', isAdjustedToUTC: true },
      date: 19675,
      string: 'hello',
      int8: -8,
      uint64: 64n,
      decimal: 12345n,
      enum_as_utf8: 'RED',
      plain_object: 1700000000000000n,
      list: { list: [{ element: 1 }, { element: 2 }] },
      utf8_without_logical_type: 'plain',
      int64_without_logical_type: 1n,
    });
    await writer.close();

    const reader = await ParquetReader.openFile(filename);
    footer = reader.metadata!.schema;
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

  it('keeps a converted type set through the field type', function () {
    const element = column('enum_as_utf8');
    expect(element.logicalType?.ENUM).to.exist;
    expect(element.converted_type).to.equal(ConvertedType.UTF8);
  });

  it('accepts a logical type given as a plain object', function () {
    const element = column('plain_object');
    expect(element.logicalType?.TIMESTAMP?.isAdjustedToUTC).to.equal(true);
    expect(element.logicalType?.TIMESTAMP?.unit.MICROS).to.exist;
    expect(element.converted_type).to.equal(ConvertedType.TIMESTAMP_MICROS);
  });

  it('writes the logical type of a nested field', function () {
    const element = column('list');
    expect(element.num_children).to.equal(1);
    expect(element.logicalType?.LIST).to.exist;
    expect(element.converted_type).to.equal(ConvertedType.LIST);
  });

  it('leaves fields without a logical type unchanged', function () {
    expect(column('utf8_without_logical_type').logicalType).to.equal(null);
    expect(column('utf8_without_logical_type').converted_type).to.equal(ConvertedType.UTF8);

    expect(column('int64_without_logical_type').logicalType).to.equal(null);
    expect(column('int64_without_logical_type').converted_type).to.equal(null);
  });
});
