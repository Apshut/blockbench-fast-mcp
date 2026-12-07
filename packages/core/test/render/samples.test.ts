/**
 * Writes sample renders of every fixture into test/render/__out__ (sheet, iso thumb, silhouette)
 * for visual review. Asserts only that the renders have the expected sizes.
 */
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { BbmcpError } from '../../src/contract/errors.js';
import { ModelDoc } from '../../src/doc/model-doc.js';
import { encodePng } from '../../src/image/png.js';
import { renderModel, renderThumb } from '../../src/render/index.js';
import { buildLargeModel } from '../fixtures/large.js';
import { fixture, FIXTURES_DIR } from '../helpers.js';

const OUT = fileURLToPath(new URL('./__out__/', import.meta.url));

const fixtures = readdirSync(FIXTURES_DIR).filter((f) => f.endsWith('.bbmodel'));
const docs: Array<[string, ModelDoc]> = [
  ...fixtures.map((f): [string, ModelDoc] => [f.replace(/\.bbmodel$/, ''), ModelDoc.parse(fixture(f))]),
  ['large', ModelDoc.fromModel(buildLargeModel())],
];

describe('sample renders (written to test/render/__out__)', () => {
  mkdirSync(OUT, { recursive: true });
  for (const [name, doc] of docs) {
    it(name, () => {
      const sheet = renderModel(doc);
      expect([sheet.width, sheet.height]).toEqual([1024, 1024]);
      writeFileSync(OUT + `${name}.sheet.png`, encodePng(sheet.image));

      const thumb = renderThumb(doc);
      expect([thumb.width, thumb.height]).toEqual([256, 256]);
      writeFileSync(OUT + `${name}.thumb.png`, encodePng(thumb.image));

      const sil = renderModel(doc, { silhouette: true });
      writeFileSync(OUT + `${name}.silhouette.png`, encodePng(sil.image));
    });
  }

  it('lantern iso + uv tile (texture/ renderUvOverlay)', (ctx) => {
    const doc = ModelDoc.parse(fixture('java_block_lantern.bbmodel'));
    try {
      const r = renderModel(doc, { views: ['iso'], uvTexture: doc.textures()[0]!.uuid, labels: true });
      writeFileSync(OUT + 'java_block_lantern.uv.png', encodePng(r.image));
    } catch (e) {
      if (e instanceof BbmcpError && e.code === 'NOT_IMPLEMENTED') ctx.skip();
      throw e;
    }
  });
});
