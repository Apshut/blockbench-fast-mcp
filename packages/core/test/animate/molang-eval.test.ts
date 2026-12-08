import { describe, expect, it } from 'vitest';
import { checkMolang, evalMolang } from '../../src/animate/index.js';

const ctx = { anim_time: 0.25, life_time: 1.25 };
const ev = (s: string, notes?: Set<string>) => evalMolang(s, ctx, notes);

describe('evalMolang (preview subset of Molang)', () => {
  it('numbers, precedence, unary minus, parentheses', () => {
    expect(ev('42')).toBe(42);
    expect(ev(' -1.5 ')).toBe(-1.5);
    expect(ev('1 + 2 * 3')).toBe(7);
    expect(ev('(1 + 2) * 3')).toBe(9);
    expect(ev('-2 * -3')).toBe(6);
    expect(ev('10 / 4 - 1')).toBe(1.5);
    expect(ev('2.5f * 2')).toBe(5);
  });

  it('math functions take and return degrees; queries and their short forms', () => {
    expect(ev('math.sin(query.anim_time * 360) * 10')).toBeCloseTo(10);
    expect(ev('Math.Cos(q.anim_time * 360)')).toBeCloseTo(0);
    expect(ev('math.asin(1)')).toBeCloseTo(90);
    expect(ev('math.clamp(5, 0, 2) + math.lerp(0, 10, 0.5) + math.abs(-1)')).toBe(8);
    expect(ev('math.pi')).toBeCloseTo(Math.PI);
    expect(ev('q.life_time')).toBe(1.25);
  });

  it('comparisons, logic, ternary, null coalescing, variables and return', () => {
    expect(ev('q.anim_time > 0.2 ? 5 : -5')).toBe(5);
    expect(ev('q.anim_time > 0.5 ? 5')).toBe(0);
    expect(ev('1 && 0 || 1')).toBe(1);
    expect(ev('!0')).toBe(1);
    expect(ev('v.a ?? 3')).toBe(3);
    expect(ev('t.x = 2; v.y = t.x * 3; return v.y + 1;')).toBe(7);
    expect(ev('v.y = 2;')).toBe(0); // complex expressions without return give 0
  });

  it('unknown names and unparsable scripts evaluate as 0 and are reported', () => {
    const notes = new Set<string>();
    expect(ev('query.ground_speed * 2 + 1', notes)).toBe(1);
    expect(ev('math.noise(1)', notes)).toBe(0);
    expect(ev('math.sin(', notes)).toBe(0);
    expect([...notes]).toEqual(['query.ground_speed', 'math.noise()', 'unparsable "math.sin("']);
    expect(ev('1 / 0')).toBe(0);
    expect(checkMolang('math.sin(')).toMatch(/end|\)/);
    expect(checkMolang('math.sin(q.anim_time * 360) * 5')).toBeNull();
  });

  it('never throws on absurd scripts from files: too long or too deep evaluate as 0', () => {
    const notes = new Set<string>();
    expect(ev('1+'.repeat(2500) + '1', notes)).toBe(0); // 5001 chars
    // A deep unary chain within the length cap: evaluated (1) or, where the stack is smaller, 0 with a note; never a throw.
    expect([0, 1]).toContain(ev('-'.repeat(3900) + '1', notes));
    expect([...notes].some((n) => n.startsWith('too long'))).toBe(true);
    expect(() => ev('('.repeat(3990) + '1' + ')'.repeat(5), notes)).not.toThrow();
  });
});
