import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { ModelDoc, type BbModel } from '../../src/index.js';
import { createModelStore, createPathGuard } from '../../src/node/index.js';
import { fixture } from '../helpers.js';
import { makeSandbox } from './sandbox.js';

export const lanternText = fixture('java_block_lantern.bbmodel');

/** Variant `n` of the lantern: same model, different project name (so a different revision). */
export const variant = (n: number): ModelDoc =>
  ModelDoc.fromModel({ ...ModelDoc.parse(lanternText).toJSON(), name: `lantern-${n}` } as BbModel);

/** Every regular file below `dir` (absolute paths). */
export const allFiles = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name));

/** A fresh sandbox with its own guard and store. */
export async function setup(
  storeOpts: Parameters<typeof createModelStore>[1] = {},
  guardOpts: Parameters<typeof createPathGuard>[1] = {},
) {
  const sb = makeSandbox();
  const guard = await createPathGuard(sb.root, guardOpts);
  return { sb, guard, store: createModelStore(guard, storeOpts) };
}
