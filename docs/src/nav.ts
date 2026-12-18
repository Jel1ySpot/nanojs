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
  reference: { en: 'Reference', zh: 'API 参考' },
  examples: { en: 'Examples', zh: '示例' },
  benchmarks: { en: 'Benchmarks', zh: '基准测试' },
  roadmap: { en: 'Roadmap', zh: '路线图' },
} as const;

export type SectionId = keyof typeof sections;

export interface NavItem {
  path: string;
  en: string;
  zh: string;
  children?: NavItem[];
}

export interface NavGroup {
  en: string;
  zh: string;
  items: NavItem[];
}

export interface PageEntry {
  path: string;
  en: string;
  zh: string;
  section: SectionId | '';
  group?: { en: string; zh: string };
  parent?: { path: string; en: string; zh: string };
}

function nodeModules(...names: string[]): NavItem[] {
  return names.map(name => ({
    path: 'reference/node-' + name.replaceAll('_', '-'),
    en: 'node:' + name,
    zh: 'node:' + name,
  }));
}

export const sidebar: Record<SectionId, NavGroup[]> = {
  docs: [
    {
      en: 'Getting Started',
      zh: '开始使用',
      items: [
        { path: 'docs', en: 'Installation', zh: '安装' },
        { path: 'docs/quick-start', en: 'Quick Start', zh: '快速上手' },
      ],
    },
    {
      en: 'Workflows',
      zh: '工作流指南',
      items: [
        { path: 'docs/workflow', en: 'Project Workflow', zh: '项目工作流' },
        { path: 'docs/github-release', en: 'GitHub Release Workflow', zh: 'GitHub 发布工作流' },
        { path: 'docs/single-file', en: 'Single-File Projects', zh: '单文件项目' },
        { path: 'docs/http2', en: 'HTTP/2 Client and Server', zh: 'HTTP/2 客户端与服务器' },
        { path: 'docs/node-sqlite', en: 'Using SQLite', zh: '使用 SQLite' },
        { path: 'docs/njx', en: 'njx Reference', zh: 'njx 工具链参考' },
      ],
    },
    {
      en: 'Runtime',
      zh: '运行时',
      items: [
        {
          path: 'docs/runtime',
          en: 'Runtime',
          zh: '运行时',
          children: [
            { path: 'docs/runtime/nanojs', en: 'nanojs', zh: 'nanojs' },
          ],
        },
      ],
    },
    {
      en: 'Testing & Development',
      zh: '测试与开发',
      items: [
        { path: 'docs/test', en: 'Testing with node:test', zh: '使用 node:test 测试' },
        { path: 'docs/node-suite', en: 'Node.js Compatibility', zh: 'Node.js 兼容性' },
        { path: 'docs/verification', en: 'Verification', zh: '测试与验证' },
        { path: 'docs/development', en: 'Development Guide', zh: '开发指南' },
      ],
    },
  ],
  reference: [
    {
      en: 'Overview & System',
      zh: '概览与系统',
      items: [
        { path: 'reference', en: 'API Overview', zh: 'API 概览' },
        { path: 'reference/njs', en: 'njs', zh: 'njs 系统对象' },
      ],
    },
    {
      en: 'Web & Engine',
      zh: 'Web 与引擎',
      items: [
        { path: 'reference/web', en: 'Web Globals', zh: 'Web 全局 API' },
        { path: 'reference/intl', en: 'Intl', zh: 'Intl 国际化' },
        { path: 'reference/wasm', en: 'WebAssembly', zh: 'WebAssembly' },
      ],
    },
    {
      en: 'Node.js Core',
      zh: 'Node.js 核心',
      items: nodeModules('assert', 'buffer', 'console', 'constants', 'domain', 'events', 'os', 'path', 'process', 'punycode', 'querystring', 'string_decoder', 'url', 'util'),
    },
    {
      en: 'Files & Streams',
      zh: '文件与流',
      items: nodeModules('fs', 'stream', 'zlib'),
    },
    {
      en: 'Networking & HTTP',
      zh: '网络与 HTTP',
      items: nodeModules('dgram', 'dns', 'http', 'http2', 'https', 'net', 'tls'),
    },
    {
      en: 'Security & Storage',
      zh: '安全与存储',
      items: nodeModules('crypto', 'sqlite'),
    },
    {
      en: 'Runtime & Concurrency',
      zh: '运行时与并发',
      items: nodeModules('child_process', 'cluster', 'module', 'readline', 'repl', 'sea', 'timers', 'tty', 'vm', 'wasi', 'worker_threads'),
    },
    {
      en: 'Diagnostics & Testing',
      zh: '诊断与测试',
      items: nodeModules('async_hooks', 'diagnostics_channel', 'inspector', 'perf_hooks', 'test', 'v8'),
    },
  ],
  examples: [
    {
      en: 'Overview',
      zh: '概览',
      items: [
        { path: 'examples', en: 'All Examples', zh: '全部示例' },
      ],
    },
    {
      en: 'Frameworks & Libraries',
      zh: '框架与库项目',
      items: [
        { path: 'examples/zod', en: 'Zod Validation', zh: 'Zod 数据校验' },
        { path: 'examples/hono', en: 'Hono Web API', zh: 'Hono Web 服务' },
        { path: 'examples/express', en: 'Express REST API', zh: 'Express REST 服务' },
      ],
    },
    {
      en: 'Always-On Services',
      zh: '常驻后台服务',
      items: [
        { path: 'examples/status-panel', en: 'Status Panel (SQLite)', zh: '状态面板（SQLite）' },
        { path: 'examples/local-agent', en: 'File-Watching Agent', zh: '本地文件监听代理' },
      ],
    },
  ],
  benchmarks: [
    {
      en: 'Benchmarks',
      zh: '基准测试',
      items: [
        { path: 'benchmarks', en: 'Benchmarks', zh: '基准测试' },
      ],
    },
  ],
  roadmap: [
    {
      en: 'Roadmap',
      zh: '路线图',
      items: [
        { path: 'roadmap', en: 'Project Roadmap', zh: '项目路线图' },
      ],
    },
  ],
};

function flattenItems(
  section: SectionId,
  group: { en: string; zh: string },
  items: NavItem[],
  parent?: { path: string; en: string; zh: string },
): PageEntry[] {
  const result: PageEntry[] = [];
  for (const item of items) {
    result.push({
      path: item.path,
      en: item.en,
      zh: item.zh,
      section,
      group,
      parent,
    });
    if (item.children) {
      result.push(
        ...flattenItems(section, group, item.children, {
          path: item.path,
          en: item.en,
          zh: item.zh,
        }),
      );
    }
  }
  return result;
}

export const homePage: PageEntry = {
  path: '',
  en: 'nanojs — Compact JavaScript runtime for always-on services',
  zh: 'nanojs — 面向常驻服务的轻量 JavaScript 运行时',
  section: '',
};

export const pages: PageEntry[] = [
  homePage,
  ...(Object.entries(sidebar) as [SectionId, NavGroup[]][]).flatMap(([section, groups]) =>
    groups.flatMap(group => flattenItems(section, { en: group.en, zh: group.zh }, group.items)),
  ),
];

export function sectionPages(section: SectionId): PageEntry[] {
  return pages.filter(p => p.section === section);
}
