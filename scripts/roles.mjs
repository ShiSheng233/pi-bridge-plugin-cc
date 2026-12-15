import { execFile } from 'node:child_process';
import { lstat, mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { atomicWrite } from './state.mjs';

const exec = promisify(execFile);
const validName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const marker = /^---\n[\s\S]*?\n---\n\n<!-- pi-bridge role (.+) -->\n/u;

function agentPath(directory, name) {
  if (typeof name !== 'string' || name.length > 128 || !validName.test(name)) {
    throw new Error('Use a subagent name with lowercase letters, digits and single hyphens (up to 128 characters).');
  }
  return join(directory, `${name}.md`);
}

async function readWrapper(path) {
  try {
    if (!(await lstat(path)).isFile()) return { owned: false };
    const text = await readFile(path, 'utf8');
    const metadata = text.match(marker)?.[1];
    if (metadata) {
      const role = JSON.parse(metadata);
      if (['pi', 'omp'].includes(role.backend) && typeof role.role === 'string') return { owned: true, role, text };
    }
    return { owned: false };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error instanceof SyntaxError) return { owned: false };
    throw error;
  }
}

function render(name, backend, role) {
  const description = `Delegate to the local ${backend} specialist ${role.name}. Prefix the prompt with --write for authorized changes. ${role.description ?? ''}`.replace(/\s+/gu, ' ').trim();
  const metadata = JSON.stringify({ backend, role: role.name }).replaceAll('-', '\\u002d').replaceAll('>', '\\u003e');
  return `---
name: ${name}
description: ${JSON.stringify(description)}
tools: Bash
skills:
  - pi-bridge:delegate
---

<!-- pi-bridge role ${metadata} -->

Delegate to backend ${JSON.stringify(backend)} with exact role ${JSON.stringify(role.name)}. Apply the preloaded \`pi-bridge:delegate\` instructions to every request, including follow-ups. If the bridge skill is unavailable, report that the pi-bridge plugin must be enabled.
`;
}

async function projectDirectory(cwd) {
  try {
    const { stdout } = await exec('git', ['rev-parse', '--show-toplevel'], { cwd, timeout: 2000 });
    return join(stdout.trimEnd(), '.claude', 'agents');
  } catch {
    return join(cwd, '.claude', 'agents');
  }
}

export function splitRole(selector) {
  const match = /^(pi|omp):([^\r\n\0]+)$/u.exec(selector ?? '');
  if (!match || !match[2].trim() || match[2] !== match[2].trim()) throw new Error('Specify a role as pi:NAME or omp:NAME.');
  return { backend: match[1], role: match[2] };
}

function unavailable(role) {
  return role.disabled === true || role.executable === false;
}

function formatRole(backend, role) {
  const tags = [role.source, unavailable(role) ? 'unavailable' : role.readOnly === false ? 'write mode only' : null].filter(Boolean);
  if (role.models?.length) tags.push(`models: ${role.models.join(' → ')}`);
  return `  ${backend}:${role.name}${tags.length ? ` [${tags.join(', ')}]` : ''}${role.description ? ` — ${role.description.replace(/\s+/gu, ' ')}` : ''}`;
}

export async function manageRoles({ operation, value, alias, cwd, list }) {
  if (operation === 'list') {
    const catalogs = await Promise.all((value ? [value] : ['pi', 'omp']).map(list));
    return catalogs.map(({ backend, roles, detail }) => [
      `${backend}${detail ? `: ${detail}` : ''}`,
      ...roles.map(role => formatRole(backend, role)),
      ...(!detail && !roles.length ? ['  No named roles found.'] : []),
    ].join('\n')).join('\n\n');
  }

  const directory = await projectDirectory(cwd);
  if (operation === 'remove') {
    const path = agentPath(directory, value);
    if (!(await readWrapper(path))?.owned) throw new Error(`${path} is not a pi-bridge wrapper.`);
    await unlink(path);
    return `Removed ${value} from ${path}.`;
  }

  if (operation === 'import') {
    const { backend, role } = splitRole(value);
    const slug = role.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-|-$/gu, '');
    const name = alias ?? (slug && `${backend}-${slug}`);
    const path = agentPath(directory, name);
    const catalog = await list(backend);
    const definition = catalog.roles.find(item => item.name === role);
    if (!definition) throw new Error(`Could not import ${value}: ${catalog.detail ?? 'role not found in this workspace'}.`);
    if (unavailable(definition)) throw new Error(`Could not import ${value}: the role is unavailable in this workspace.`);
    const previous = await readWrapper(path);
    if (previous && (!previous.owned || previous.role.backend !== backend || previous.role.role !== role)) {
      throw new Error(`${path} already exists. Choose a different name with --as.`);
    }
    await mkdir(directory, { recursive: true });
    const content = render(name, backend, definition);
    if (!previous) await writeFile(path, content, { flag: 'wx' });
    else if (previous.text !== content) await atomicWrite(path, content);
    return `${previous ? 'Refreshed' : 'Imported'} ${value} as ${name} at ${path}. If Claude Code does not see it yet, reopen the session.`;
  }

  if (operation !== 'refresh') throw new Error(`Unknown role operation: ${operation}`);
  const names = await readdir(directory).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const catalogs = new Map();
  const results = [];
  for (const file of names.sort()) {
    if (!file.endsWith('.md') || !validName.test(file.slice(0, -3))) continue;
    const path = join(directory, file);
    const wrapper = await readWrapper(path);
    if (!wrapper?.owned) continue;
    const { backend, role } = wrapper.role;
    if (!catalogs.has(backend)) catalogs.set(backend, await list(backend));
    const catalog = catalogs.get(backend);
    const definition = catalog.roles.find(item => item.name === role);
    if (definition && !unavailable(definition)) {
      const content = render(file.slice(0, -3), backend, definition);
      if (wrapper.text !== content) await atomicWrite(path, content);
      results.push(`Refreshed ${file}.`);
    } else {
      results.push(`Skipped ${file}: ${backend}:${role} is unavailable in this workspace.`);
    }
  }
  return results.join('\n') || 'No pi-bridge wrappers in this project.';
}
