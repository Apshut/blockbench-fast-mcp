import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { expect } from 'vitest';
import type { ExportResult } from '../../src/convert/index.js';
import type { ModelDoc } from '../../src/doc/model-doc.js';
import { decodePng } from '../../src/image/png.js';
import { FIXTURES_DIR } from '../helpers.js';

const GOLDEN_DIR = FIXTURES_DIR + 'convert/';

/**
 * Compares `value` with the golden file `fixtures/convert/<name>.json`. Run with UPDATE_GOLDEN=1 to
 * (re)write the files, then review the diff by hand.
 */
export function expectGolden(name: string, value: unknown): void {
  const file = `${GOLDEN_DIR}${name}.json`;
  const text = JSON.stringify(value, null, '\t') + '\n';
  if (process.env['UPDATE_GOLDEN'] === '1') {
    mkdirSync(GOLDEN_DIR, { recursive: true });
    writeFileSync(file, text);
    return;
  }
  if (!existsSync(file)) throw new Error(`Missing golden file ${file}; run with UPDATE_GOLDEN=1`);
  expect(JSON.parse(text)).toEqual(JSON.parse(readFileSync(file, 'utf8')));
}

/** Golden view of an export: JSON, lossy steps and the texture files (name, ref, decoded size). */
export function goldenOf(result: ExportResult): unknown {
  return {
    json: result.json,
    lossy: result.lossy,
    textures: result.textures.map((t) => {
      const img = decodePng(t.png);
      return { fileName: t.fileName, ref: t.ref, width: img.width, height: img.height };
    }),
  };
}

type Pt = [number, number, number];

/** World-space corner points of every cube, in outliner order, rounded and sorted. */
export function cubeGeometry(doc: ModelDoc): Pt[][] {
  const out: Pt[][] = [];
  for (const n of doc.elements()) {
    if (n.kind !== 'cube') continue;
    const pts = doc
      .worldPoints(n.uuid)
      .map((p) => p.map((v) => Math.round(v * 1000) / 1000 + 0) as Pt)
      .sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
    out.push(pts);
  }
  return out;
}

export function expectSameGeometry(a: ModelDoc, b: ModelDoc, tolerance = 2e-3): void {
  const ga = cubeGeometry(a);
  const gb = cubeGeometry(b);
  expect(gb).toHaveLength(ga.length);
  ga.forEach((pts, k) => pts.forEach((p, i) => p.forEach((v, j) => expect(Math.abs(v - gb[k]![i]![j]!), `cube ${k} point ${i}`).toBeLessThan(tolerance))));
}
