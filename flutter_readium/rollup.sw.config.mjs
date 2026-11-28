import { basePlugins } from './rollup.shared.mjs';

const isDev = process.env.BUILD === 'development';

// Second bundle entry: the zip-serving service worker, shipped next to
// readiumReader.js. Plain IIFE — service workers cannot import modules from
// the main bundle.
export default {
  input: 'web/src/sw.ts',
  output: {
    file: 'lib/helpers/readiumZipServiceWorker.js',
    format: 'iife',
    sourcemap: isDev ? 'inline' : false,
  },
  plugins: basePlugins({
    tsconfigPath: './web/src/tsconfig.rollup.json',
    sourcemap: isDev,
  }),
};
