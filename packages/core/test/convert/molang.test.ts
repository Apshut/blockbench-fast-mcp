import { describe, expect, it } from 'vitest';
import { exportMolang, invertMolang, mergeMolang, processMolangReturn, snapTime, timecodeString, trimFloatNumber, versionLess } from '../../src/convert/molang.js';

describe('Blockbench Molang helpers', () => {
  it('invertMolang negates numbers, numeric strings and expressions', () => {
    expect(invertMolang(5)).toBe(-5);
    expect(invertMolang('5')).toBe('-5');
    expect(invertMolang('-2.5')).toBe('2.5');
    expect(invertMolang('0')).toBe('0');
    expect(invertMolang('')).toBe('');
    expect(invertMolang('math.sin(q.anim_time * 360) * 5')).toBe('-math.sin(q.anim_time * 360) * 5');
    expect(invertMolang('-math.sin(q.anim_time * 360) * 5')).toBe('math.sin(q.anim_time * 360) * 5');
    expect(invertMolang('q.a + q.b - 2')).toBe('-q.a - q.b + 2');
    expect(invertMolang('q.a * -2')).toBe('-q.a * -2');
    expect(invertMolang('q.c ? 1 : 2')).toBe('-q.c ? -1 : -2');
    expect(invertMolang('v.x = 1; v.x * 2')).toBe('v.x = 1; -v.x * 2');
    expect(invertMolang('v.x = 1; return v.x;')).toBe('v.x = 1; return -v.x;');
    expect(invertMolang('v.x = 1;')).toBe('v.x = 1;');
  });
  it('processMolangReturn targets the returned expression', () => {
    expect(processMolangReturn('a; b', (e) => `[${e}]`)).toBe('a;[ b]');
    expect(processMolangReturn('return a;', (e) => `[${e}]`)).toBe('return [a];');
  });
  it('exportMolang turns numeric strings into numbers and strips newlines', () => {
    expect(exportMolang('1.5')).toBe(1.5);
    expect(exportMolang(' 2 ')).toBe(2);
    expect(exportMolang('')).toBe(0);
    expect(exportMolang(undefined)).toBe(0);
    expect(exportMolang('q.a;\nq.b')).toBe('q.a;q.b');
    expect(exportMolang(3)).toBe(3);
    expect(exportMolang(true)).toBe(0);
  });
  it('mergeMolang stores numbers as strings rounded to 9 digits and zeroes tiny exponents', () => {
    expect(mergeMolang(0.1 + 0.2)).toBe('0.3');
    expect(mergeMolang(-0)).toBe('0');
    expect(mergeMolang('1.2e-17')).toBe('0');
    expect(mergeMolang('query.life_time')).toBe('query.life_time');
    expect(mergeMolang(null)).toBeUndefined();
  });
  it('time codes are snapped, 4 decimals and always contain a dot', () => {
    expect(trimFloatNumber(0.5)).toBe('0.5');
    expect(trimFloatNumber(-0.00001)).toBe('0');
    expect(snapTime(0.3, 24)).toBeCloseTo(7 / 24, 12);
    expect(snapTime(-1, 24)).toBe(0);
    expect(snapTime(0.123, 500)).toBeCloseTo(15 / 120, 12);
    expect(timecodeString(0, 24)).toBe('0.0');
    expect(timecodeString(2, 24)).toBe('2.0');
    expect(timecodeString(0.3, 24)).toBe('0.2917');
  });
  it('versionLess compares dotted versions numerically', () => {
    expect(versionLess('4.10', '5.0')).toBe(true);
    expect(versionLess('5.0', '5.0')).toBe(false);
    expect(versionLess('5.1', '5.0')).toBe(false);
    expect(versionLess('4.9', '4.10')).toBe(true);
  });
});
