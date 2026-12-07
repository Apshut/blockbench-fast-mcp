import { describe, expect, it } from 'vitest';
import { compileGlob } from '../../src/node/glob.js';

describe('compileGlob', () => {
  const m = (glob: string, rel: string, ci = false): boolean => compileGlob(glob, ci).test(rel);
  it('matches * within a segment only', () => {
    expect(m('*.bbmodel', 'a.bbmodel')).toBe(true);
    expect(m('*.bbmodel', 'sub/a.bbmodel')).toBe(false);
    expect(m('a*c', 'abbbc')).toBe(true);
    expect(m('a*c', 'abbbd')).toBe(false);
  });
  it('matches ** across segments, including zero', () => {
    expect(m('**/*.bbmodel', 'a.bbmodel')).toBe(true);
    expect(m('**/*.bbmodel', 'a/b/c.bbmodel')).toBe(true);
    expect(m('a/**/z', 'a/z')).toBe(true);
    expect(m('a/**/z', 'a/b/c/z')).toBe(true);
    expect(m('a/**', 'a/b/c')).toBe(true);
    expect(m('a/**', 'b/c')).toBe(false);
  });
  it('matches ? and braces, case-insensitively when asked', () => {
    expect(m('a?c', 'abc')).toBe(true);
    expect(m('a?c', 'ac')).toBe(false);
    expect(m('*.{png,json}', 'x.json')).toBe(true);
    expect(m('*.{png,json}', 'x.gif')).toBe(false);
    expect(m('*.BBMODEL', 'a.bbmodel')).toBe(false);
    expect(m('*.BBMODEL', 'a.bbmodel', true)).toBe(true);
  });
  it('computes the literal folder prefix', () => {
    expect(compileGlob('models/sub/**/*.bbmodel', false).prefix).toEqual(['models', 'sub']);
    expect(compileGlob('models/*/x', false).prefix).toEqual(['models']);
    expect(compileGlob('**/*.bbmodel', false).prefix).toEqual([]);
    expect(compileGlob('a.bbmodel', false).prefix).toEqual([]);
    expect(compileGlob('{a,b}/x', false).prefix).toEqual([]);
  });
  it('rejects hostile globs', () => {
    const tooManyAlternatives = '{a,b}{c,d}{e,f}{g,h}{i,j}{k,l}{m,n}';
    for (const g of ['../x', 'a/../b', '/abs', 'C:\\x', 'a\0', 'x'.repeat(600), tooManyAlternatives]) {
      expect(() => compileGlob(g, false)).toThrow();
    }
  });
});
