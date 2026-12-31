/**
 * Compile src/ to dist/, one .js and one .d.ts per module, for Node and Bun.
 * Run with: bun run build
 */

import { rm } from 'node:fs/promises';

const OUT_DIR = 'dist';

await rm(OUT_DIR, { recursive: true, force: true });

const result = await Bun.build({
  entrypoints: await Array.fromAsync(new Bun.Glob('src/**/*.ts').scan()),
  root: 'src',
  outdir: OUT_DIR,
  format: 'esm',
  target: 'node',
  packages: 'external',
  sourcemap: 'linked',
  dts: true,
  plugins: [{
    name: 'external-relative-imports',
    setup(build) {
      // Modules stay separate files, so imports must name the emitted .js file.
      build.onResolve({ filter: /^\.{1,2}\// }, ({ path, kind }) => (
        kind.startsWith('entry-point') ? undefined : { path: path.replace(/\.ts$/, '.js'), external: true }
      ));
    },
  }],
});

for (const log of result.logs) console.warn(log);

// The package ships src/, so the source maps only need to point at it.
for (const { kind, path } of result.outputs) {
  if (kind !== 'sourcemap') continue;
  const { sourcesContent, ...map } = await Bun.file(path).json();
  await Bun.write(path, JSON.stringify(map));
}
