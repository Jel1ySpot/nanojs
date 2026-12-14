export const base = import.meta.env.BASE_URL.replace(/\/?$/, '/');
export const repo = 'https://github.com/Jel1ySpot/nanojs';
export const sections = {
  Docs: {
    docs: ['Get started', 'content/start'],
    'docs/bundling': ['Bundle an app', 'content/bundle'],
    'docs/runtime': ['Runtime & features', 'content/runtime'],
    'docs/internals': ['Runtime internals', 'content/internals'],
    'docs/verification': ['Verification', 'content/verification'],
    'docs/development': ['Development', 'development'],
  },
  API: {
    api: ['System APIs', 'content/system'],
    'api/web': ['Web APIs', 'content/web'],
    'api/node': ['Node.js compatibility', 'content/node'],
    'api/modules': ['Module reference', 'content/modules'],
    'api/intl': ['Internationalization', 'content/intl'],
    'api/http2': ['node:http2', 'http2'],
    'api/sqlite': ['node:sqlite', 'node-sqlite'],
    'api/test': ['node:test', 'test'],
  },
  Examples: { examples: ['Examples', 'content/examples'] },
  Benchmarks: { benchmarks: ['Memory benchmarks', 'content/benchmarks'] },
};
export const pages = Object.entries(sections).flatMap(([section, entries]) =>
  Object.entries(entries).map(([path, [title, file]]) => ({ section, path, title, file }))
);
