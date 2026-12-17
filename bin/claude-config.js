import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Where Claude Code keeps its config, for `subc sessions`. subc itself never
// moves Claude's config: a launch runs on the folder plain `claude` uses
// (~/.claude, or the user's own CLAUDE_CONFIG_DIR), and all Subconscious
// routing, credentials and model pinning ride the launch env and --settings,
// which persist nothing. Claude Code writes plan files, sessions, memories
// and skills where it always does.

/** Whether `folder` is one Claude Code has used: a typo or a code repo is not. */
function looksLikeClaudeConfig(folder) {
  return ['settings.json', '.claude.json', 'projects'].some((name) =>
    fs.existsSync(path.join(folder, name)),
  );
}

/**
 * The Claude config folder plain `claude` uses: the user's CLAUDE_CONFIG_DIR
 * when it names a Claude config folder, else ~/.claude. subc sessions run
 * there too, so `subc sessions` reads the same set of sessions.
 *
 * @param {{ env?: Record<string, string | undefined>, home?: string }} [options]
 * @returns {string}
 */
export function claudeSourceDir({
  env = process.env,
  home = os.homedir(),
} = {}) {
  const own = env.CLAUDE_CONFIG_DIR?.trim();
  if (own && path.isAbsolute(own) && looksLikeClaudeConfig(own)) return own;
  return path.join(home, '.claude');
}

/**
 * The user-scope Claude config file Claude Code reads: .claude.json inside an
 * absolute CLAUDE_CONFIG_DIR, otherwise ~/.claude.json.
 */
function claudeUserConfigFile({ env = process.env, home = os.homedir() } = {}) {
  const own = env.CLAUDE_CONFIG_DIR?.trim();
  if (own && path.isAbsolute(own)) return path.join(own, '.claude.json');
  return path.join(home, '.claude.json');
}

/**
 * Warn on stderr about user-scope Claude MCP entries Claude Code will skip
 * because they have no command. Read-only: never rewrites the config and
 * stays silent when the file is missing, unreadable or not valid JSON.
 *
 * @param {{ env?: Record<string, string | undefined>, home?: string, write?: (line: string) => void }} [options]
 * @returns {string[]} names of malformed entries that were reported
 */
export function warnMalformedUserMcpServers({
  env = process.env,
  home = os.homedir(),
  write = (line) => console.error(line),
} = {}) {
  const file = claudeUserConfigFile({ env, home });
  let config;
  try {
    config = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return [];
  }
  const servers = config?.mcpServers;
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
    return [];
  }
  const skipped = [];
  for (const [name, entry] of Object.entries(servers)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const type = entry.type;
    if (type !== undefined && type !== 'stdio') continue;
    if (typeof entry.command === 'string' && entry.command.trim()) continue;
    write(
      `Warning: MCP server "${name}" in ${file} is missing command and will be skipped by Claude Code.`,
    );
    skipped.push(name);
  }
  return skipped;
}
