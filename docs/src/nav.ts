export const base = import.meta.env.BASE_URL.replace(/\/?$/, '/');
export const repo = 'https://github.com/Jel1ySpot/nanojs';
export const languages = { en: 'English', zh: '中文' };
export type Language = keyof typeof languages;
export const locales = Object.keys(languages) as Language[];

export function slug(lang: Language, path: string) {
  return [lang === 'en' ? '' : lang, path].filter(Boolean).join('/');
}

export function url(lang: Language, path = '') {
  const route = slug(lang, path);
  return route ? base + route + '/' : base;
}

export const sections = {
  docs: { en: 'Docs', zh: '文档' },
  api: { en: 'API', zh: 'API' },
  examples: { en: 'Examples', zh: '示例' },
  benchmarks: { en: 'Benchmarks', zh: '基准测试' },
  roadmap: { en: 'Roadmap', zh: '路线图' },
};

export const pages = [
  { path: '', en: 'nanojs — Compact JavaScript runtime for always-on services', zh: 'nanojs — 面向常驻服务的轻量 JavaScript 运行时' },
  { path: 'docs', en: 'Get started', zh: '快速上手' },
  { path: 'docs/bundling', en: 'Bundling & deployment', zh: '打包与部署' },
  { path: 'docs/njx', en: 'njx (nanojs box)', zh: 'njx 包与工具链', source: 'njx.md' },
  { path: 'docs/runtime', en: 'Runtime & features', zh: '运行时与特性' },
  { path: 'docs/internals', en: 'Internals', zh: '内部原理' },
  { path: 'docs/verification', en: 'Verification', zh: '测试与验证' },
  { path: 'docs/node-suite', en: 'Node.js test results', zh: 'Node.js 测试结果' },
  { path: 'docs/development', en: 'Development', zh: '开发指南', source: 'development.md' },
  { path: 'api', en: 'System APIs', zh: '系统 API' },
  { path: 'api/web', en: 'Web APIs', zh: 'Web API' },
  { path: 'api/node', en: 'Node.js compatibility', zh: 'Node.js 兼容' },
  { path: 'api/modules', en: 'Module reference', zh: '模块参考' },
  { path: 'api/intl', en: 'Internationalization', zh: '国际化 (Intl)' },
  { path: 'api/http2', en: 'node:http2', zh: 'node:http2', source: 'http2.md' },
  { path: 'api/sqlite', en: 'node:sqlite', zh: 'node:sqlite', source: 'node-sqlite.md' },
  { path: 'api/test', en: 'node:test', zh: 'node:test', source: 'test.md' },
  { path: 'examples', ...sections.examples },
  { path: 'benchmarks', en: 'Memory benchmarks', zh: '内存基准测试' },
  { path: 'roadmap', ...sections.roadmap },
].map(page => ({ ...page, section: page.path.split('/')[0] as keyof typeof sections | '' }));
