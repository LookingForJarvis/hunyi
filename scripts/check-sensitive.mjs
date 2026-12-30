#!/usr/bin/env node
/**
 * 浑仪敏感信息检查脚本（零依赖，Node.js ESM）。
 *
 * 检查对象：
 *   - 常见密钥 / Token / 私钥 / 凭据赋值 / 带密码 URL
 *   - 非 noreply 邮箱、本地绝对路径、类似工作区块 ID、手机号
 *   - 日志 / 审计 / 数据库 / 环境变量 / 凭据类文件路径
 *   - 可选本地敏感词表：仓库根目录 .sensitive-words（已 gitignore）
 *
 * 用法：
 *   node scripts/check-sensitive.mjs                 检查当前分支历史（HEAD 可达提交）
 *   node scripts/check-sensitive.mjs --staged        检查暂存区（适合 pre-commit）
 *   node scripts/check-sensitive.mjs --range A..B    检查提交范围
 *   node scripts/check-sensitive.mjs --all           检查所有引用的历史
 *   node scripts/check-sensitive.mjs --tree          检查当前已跟踪工作区文件
 *   node scripts/check-sensitive.mjs --words <file>  指定额外的本地敏感词表
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const MAX_BUFFER = 128 * 1024 * 1024;
const ROOT = execFileSync('git', ['rev-parse', '--show-toplevel'], {
  encoding: 'utf8',
}).trim();

function git(args) {
  return execFileSync('git', args, {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function gitBuffer(args) {
  return execFileSync('git', args, {
    cwd: ROOT,
    encoding: null,
    maxBuffer: MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function shortSha(sha) {
  return sha.slice(0, 7);
}

function isAllowedEmail(email) {
  const normalized = String(email || '').trim().toLowerCase();
  if (!normalized) return true;
  return (
    normalized.endsWith('@users.noreply.github.com') ||
    normalized.endsWith('@noreply.github.com') ||
    normalized.startsWith('noreply@') ||
    normalized === 'git@github.com' ||
    normalized === 'actions@github.com'
  );
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

const LOCAL_PATH_RE = new RegExp(
  '(?:' +
    ['', 'Users', '[^/\\s]+'].join('/') +
    '|' +
    ['', 'home', '[^/\\s]+'].join('/') +
    '|' +
    '[A-Za-z]:\\\\Users\\\\[^\\\\\\s]+' +
    ')'
);

const CONTENT_RULES = [
  {
    label: 'private-key',
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  },
  {
    label: 'github-token',
    re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
  },
  {
    label: 'common-api-token',
    re: /\b(?:sk-[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/,
  },
  {
    label: 'auth-header',
    re: /\bAuthorization\s*:\s*(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/i,
  },
  {
    label: 'credential-assignment',
    re: /\b(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret)\b\s*[:=]\s*["']?[^\s"',;]{6,}/i,
  },
  {
    label: 'url-with-credentials',
    re: /https?:\/\/[^/\s:@]+:[^/\s@]+@[^\s]+/i,
  },
  {
    label: 'local-user-path',
    re: LOCAL_PATH_RE,
  },
  {
    label: 'workspace-block-id',
    re: /\b20\d{12}-[a-z0-9]{7}\b/,
  },
  {
    label: 'cn-mobile-number',
    re: /(?<!\d)1[3-9]\d{9}(?!\d)/,
  },
];

function forbiddenPathReason(filePath) {
  const normalized = String(filePath).replace(/\\/g, '/');
  const base = normalized.split('/').pop() || '';

  if (/(^|\/)(?:logs?|\.dsh|\.mempalace|palace|\.ssh|secrets?|credentials?|audit)(?:\/|$)/i.test(normalized)) {
    return '日志/私有数据/凭据目录';
  }
  if (base === '.sensitive-words') {
    return '本地敏感词表不可提交';
  }
  if (base === '.env' || (base.startsWith('.env.') && !/\.(?:example|sample|template)$/i.test(base))) {
    return '环境变量文件';
  }
  if (/\.(?:log|jsonl|ndjson|har|sqlite3?|db|sqlite-wal|sqlite-shm|pem|key|p12|pfx|npmrc|pypirc|netrc|cookie|cookies)$/i.test(base)) {
    return '日志/数据库/密钥类文件';
  }
  if (/^(?:credentials?|secrets?|cookies?)(?:\.[^/]*)?$/i.test(base)) {
    return '凭据/密钥类文件';
  }
  return null;
}

function parseArgs(argv) {
  const opts = {
    mode: 'default',
    range: null,
    wordsFile: null,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--staged') {
      opts.mode = 'staged';
    } else if (arg === '--tree') {
      opts.mode = 'tree';
    } else if (arg === '--all') {
      opts.mode = 'all';
    } else if (arg === '--range') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('--range 需要一个提交范围，例如 origin/main..HEAD');
      }
      opts.mode = 'range';
      opts.range = value;
      i += 1;
    } else if (arg === '--words') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('--words 需要敏感词表路径');
      }
      opts.wordsFile = value;
      i += 1;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }

  return opts;
}

function loadLocalWords(opts) {
  const explicit = Boolean(opts.wordsFile);
  const wordsPath = explicit
    ? path.resolve(process.cwd(), opts.wordsFile)
    : path.join(ROOT, '.sensitive-words');

  if (!existsSync(wordsPath)) {
    if (explicit) throw new Error(`敏感词表不存在：${wordsPath}`);
    return [];
  }

  const raw = readFileSync(wordsPath, 'utf8');
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
}

const findings = [];
const seenFindings = new Set();

function addFinding(finding) {
  const key = [
    finding.scope,
    finding.commit || '',
    finding.file,
    finding.line || 0,
    finding.label,
    finding.detail || '',
  ].join('|');
  if (seenFindings.has(key)) return;
  seenFindings.add(key);
  findings.push(finding);
}

function scanText(text, { scope, file, commit = null, localWords = [] }) {
  const lines = String(text).split(/\r?\n/);

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const lineNo = index + 1;

    for (const rule of CONTENT_RULES) {
      if (rule.re.test(line)) {
        addFinding({
          scope,
          commit,
          file,
          line: lineNo,
          label: rule.label,
          detail: '命中敏感信息规则',
        });
      }
    }

    for (const match of line.matchAll(EMAIL_RE)) {
      if (!isAllowedEmail(match[0])) {
        addFinding({
          scope,
          commit,
          file,
          line: lineNo,
          label: 'non-noreply-email',
          detail: '出现非 noreply 邮箱地址',
        });
        break;
      }
    }

    const lower = line.toLowerCase();
    for (let i = 0; i < localWords.length; i += 1) {
      if (lower.includes(localWords[i].toLowerCase())) {
        addFinding({
          scope,
          commit,
          file,
          line: lineNo,
          label: `local-sensitive-word#${i + 1}`,
          detail: '命中本地敏感词表',
        });
      }
    }
  }
}

function isBinaryBuffer(buffer) {
  const limit = Math.min(buffer.length, 8000);
  for (let i = 0; i < limit; i += 1) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

function scanBuffer(buffer, { scope, file, commit = null, localWords = [] }) {
  if (isBinaryBuffer(buffer)) return;
  scanText(buffer.toString('utf8'), { scope, file, commit, localWords });
}

function scanPath(filePath, { scope, commit = null }) {
  const reason = forbiddenPathReason(filePath);
  if (!reason) return false;
  addFinding({
    scope,
    commit,
    file: filePath,
    line: 0,
    label: 'forbidden-path',
    detail: reason,
  });
  return true;
}

function scanStaged(localWords) {
  const raw = git(['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z']);
  const files = raw.split('\0').filter(Boolean);
  let scanned = 0;

  for (const file of files) {
    scanPath(file, { scope: 'staged' });
    const buffer = gitBuffer(['show', `:${file}`]);
    scanBuffer(buffer, { scope: 'staged', file, localWords });
    scanned += 1;
  }

  return { summary: `暂存区 ${scanned} 个文件`, commits: 0, blobs: scanned };
}

function scanTree(localWords) {
  const raw = git(['ls-files', '-z']);
  const files = raw.split('\0').filter(Boolean);
  let scanned = 0;

  for (const file of files) {
    scanPath(file, { scope: 'working-tree' });
    const absolute = path.join(ROOT, file);
    if (!existsSync(absolute)) continue;
    const buffer = readFileSync(absolute);
    scanBuffer(buffer, { scope: 'working-tree', file, localWords });
    scanned += 1;
  }

  return { summary: `工作区 ${scanned} 个已跟踪文件`, commits: 0, blobs: scanned };
}

function scanHistory(mode, range, localWords) {
  const revArgs =
    mode === 'all'
      ? ['rev-list', '--all']
      : mode === 'range'
        ? ['rev-list', range]
        : ['rev-list', 'HEAD'];

  let rawCommits = '';
  try {
    rawCommits = git(revArgs);
  } catch (error) {
    const stderr = String(error?.stderr || '');
    if (/unknown revision|bad revision|ambiguous argument/i.test(stderr)) {
      throw new Error(`无法解析提交范围：${mode === 'range' ? range : mode}`);
    }
    throw error;
  }

  const commits = rawCommits.split(/\s+/).filter(Boolean);
  const scannedBlobs = new Set();
  const reportedPathKeys = new Set();

  for (const sha of commits) {
    const short = shortSha(sha);
    const scope = `commit ${short}`;

    const metaRaw = git([
      'show',
      '-s',
      '--format=%H%x00%an%x00%ae%x00%cn%x00%ce%x00%B',
      sha,
    ]);
    const meta = metaRaw.split('\0');
    const authorEmail = meta[2] || '';
    const committerEmail = meta[4] || '';
    const commitMessage = meta.slice(5).join('\0');

    if (!isAllowedEmail(authorEmail) || !isAllowedEmail(committerEmail)) {
      addFinding({
        scope,
        commit: short,
        file: '<commit-meta>',
        line: 0,
        label: 'non-noreply-email',
        detail: '提交作者或提交者邮箱不是 noreply 地址',
      });
    }

    scanText(`${meta[1] || ''}\n${meta[3] || ''}`, {
      scope,
      commit: short,
      file: '<commit-identity>',
      localWords,
    });

    scanText(commitMessage, {
      scope,
      commit: short,
      file: '<commit-message>',
      localWords,
    });

    const treeRaw = git(['ls-tree', '-r', '-z', '--full-tree', sha]);
    const entries = treeRaw.split('\0').filter(Boolean);

    for (const entry of entries) {
      const tabIndex = entry.indexOf('\t');
      if (tabIndex < 0) continue;
      const header = entry.slice(0, tabIndex).split(' ');
      const type = header[1];
      const oid = header[2];
      const file = entry.slice(tabIndex + 1);
      if (type !== 'blob') continue;

      const pathKey = `${file}|${forbiddenPathReason(file) || ''}`;
      if (forbiddenPathReason(file) && !reportedPathKeys.has(pathKey)) {
        reportedPathKeys.add(pathKey);
        scanPath(file, { scope, commit: short });
      }

      if (!scannedBlobs.has(oid)) {
        scannedBlobs.add(oid);
        const buffer = gitBuffer(['cat-file', 'blob', oid]);
        scanBuffer(buffer, {
          scope,
          commit: short,
          file,
          localWords,
        });
      }
    }
  }

  const rangeLabel =
    mode === 'all' ? '所有引用历史' : mode === 'range' ? `提交范围 ${range}` : 'HEAD 可达历史';
  return {
    summary: `${rangeLabel}：${commits.length} 个提交，${scannedBlobs.size} 个文件对象`,
    commits: commits.length,
    blobs: scannedBlobs.size,
  };
}

function printHelp() {
  console.log(`浑仪敏感信息检查脚本

用法：
  node scripts/check-sensitive.mjs                 检查当前分支历史（HEAD 可达提交）
  node scripts/check-sensitive.mjs --staged        检查暂存区（适合 pre-commit）
  node scripts/check-sensitive.mjs --range A..B    检查提交范围
  node scripts/check-sensitive.mjs --all           检查所有引用的历史
  node scripts/check-sensitive.mjs --tree          检查当前已跟踪工作区文件
  node scripts/check-sensitive.mjs --words <file>  指定额外的本地敏感词表

本地敏感词表：
  默认读取仓库根目录 .sensitive-words（已 gitignore），每行一个词，# 开头为注释。
  词表只用于本地检查，请勿提交。

退出码：
  0 = 未发现疑似敏感信息
  1 = 发现疑似敏感信息
  2 = 参数或 git 执行错误
`);
}

function main() {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      printHelp();
      process.exit(0);
    }

    const localWords = loadLocalWords(opts);
    let stats;

    if (opts.mode === 'staged') {
      stats = scanStaged(localWords);
    } else if (opts.mode === 'tree') {
      stats = scanTree(localWords);
    } else {
      stats = scanHistory(opts.mode, opts.range, localWords);
    }

    if (findings.length === 0) {
      console.log(`✓ 未发现疑似敏感信息（${stats.summary}）`);
      process.exit(0);
    }

    console.error(`✗ 发现 ${findings.length} 项疑似敏感信息（${stats.summary}）`);
    const limit = 100;
    for (const finding of findings.slice(0, limit)) {
      const location = finding.line ? `${finding.file}:${finding.line}` : finding.file;
      console.error(
        `  - [${finding.label}] ${finding.scope} ${location}${finding.detail ? ` — ${finding.detail}` : ''}`
      );
    }
    if (findings.length > limit) {
      console.error(`  ... 其余 ${findings.length - limit} 项已省略`);
    }
    console.error('请移除或脱敏后重试；如需额外检查个人敏感词，可写入 .sensitive-words。');
    process.exit(1);
  } catch (error) {
    console.error(`检查失败：${error?.message || String(error)}`);
    process.exit(2);
  }
}

main();
