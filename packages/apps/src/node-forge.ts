import { createRequire } from 'node:module';

import type * as Forge from 'node-forge';

export type NodeForge = typeof Forge;

export const NODE_FORGE_MISSING =
  'reading a .pfx or .p12 certificate needs the node-forge package. Install it with `npm install node-forge`, or use a PEM certificate.';

/**
 * Loads node-forge, an optional peer dependency that only PFX (PKCS#12)
 * certificates need. Called only when one is read, so bots with a PEM
 * certificate never load it or need it installed.
 */
export function loadNodeForge(): NodeForge {
  try {
    return createRequire(__filename)('node-forge') as NodeForge;
  } catch (err) {
    throw new Error(NODE_FORGE_MISSING, { cause: err });
  }
}
