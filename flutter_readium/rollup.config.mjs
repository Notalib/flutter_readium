import terser from '@rollup/plugin-terser';
import postcss from 'rollup-plugin-postcss';
import { basePlugins, statsPlugins } from './rollup.shared.mjs';

const isDev = process.env.BUILD === 'development';
const isProd = process.env.BUILD === 'production';

const terserPlugin = () =>
  isProd ? terser({
    compress: {
      pure_funcs: ['console.log'],
    },
  }) : null;

const mainConfig = {
  input: 'web/src/index.ts',
  // @readium/speech imports i18next for a function the plugin never calls.
  // i18next does not declare itself side-effect free, so without this its
  // whole module (about 50 KB minified) lands in the bundle unused.
  treeshake: { moduleSideEffects: (id) => !id.includes('/node_modules/i18next/') },
  output: {
    file: 'lib/helpers/readiumReader.js',
    format: 'iife',
    name: 'flutterReadiumBundle',
    sourcemap: isDev ? 'inline' : false,
    // Inline all dynamic imports (e.g. ReadiumCSS variants in @readium/navigator)
    // into the single bundle rather than emitting separate chunk files.
    inlineDynamicImports: true,
  },
  plugins: [
    ...basePlugins({
      replacements: {
        'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV ?? 'production'),
      },
      tsconfigPath: './web/src/tsconfig.rollup.json',
      sourcemap: isDev,
    }),
    // Inject CSS into the bundle at runtime (equivalent to webpack's style-loader).
    // The webview loads only readiumReader.js, so CSS must not be extracted to a
    // separate file.
    postcss({ inject: true, minimize: !isDev }),
    terserPlugin(),
    ...statsPlugins('build', 'rollup-stats'),
  ],
};

// The zip-serving service worker, shipped next to readiumReader.js. Plain IIFE:
// service workers cannot import modules from the main bundle.
const swConfig = {
  input: 'web/src/sw.ts',
  output: {
    file: 'lib/helpers/readiumZipServiceWorker.js',
    format: 'iife',
    sourcemap: isDev ? 'inline' : false,
  },
  plugins: [
    ...basePlugins({
      tsconfigPath: './web/src/tsconfig.rollup.json',
      sourcemap: isDev,
    }),
    terserPlugin(),
  ],
};

export default [mainConfig, swConfig];
