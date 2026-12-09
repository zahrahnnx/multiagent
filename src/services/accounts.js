/**
 * Which account each CLI tool is signed in as.
 *
 * Claude Code stores its signed-in profile in ~/.claude.json. This module
 * reads the harmless part of that file - the email address, organisation and
 * plan - so the dashboard can tell you whose subscription your employees are
 * spending, without you having to go digging.
 *
 * SAFETY: the OAuth tokens live in a different file (~/.claude/.credentials.json)
 * and this module never opens it. Nothing here can read, log or return a token.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const CLAUDE_CONFIG = path.join(os.homedir(), '.claude.json');

// That file is large (megabytes of per-project history), so we parse it once
// and re-use the result until it changes on disk.
let cache = { mtimeMs: null, value: null };

/**
 * The Claude Code account this computer is signed in as, or a reason why we
 * could not tell. Never includes a token.
 */
export async function getClaudeAccount() {
  let stat;
  try {
    stat = await fs.stat(CLAUDE_CONFIG);
  } catch {
    return {
      signedIn: false,
      reason: 'Claude Code has not been signed in on this computer yet. Run  claude  in a terminal.',
    };
  }

  if (cache.mtimeMs === stat.mtimeMs && cache.value) return cache.value;

  let account;
  try {
    const parsed = JSON.parse(await fs.readFile(CLAUDE_CONFIG, 'utf8'));
    account = parsed.oauthAccount ?? null;
  } catch (err) {
    return { signedIn: false, reason: `Could not read ~/.claude.json (${err.message}).` };
  }

  if (!account?.emailAddress) {
    return {
      signedIn: false,
      reason: 'Claude Code is installed but no account is recorded. Run  claude  and sign in.',
    };
  }

  const value = {
    signedIn: true,
    email: account.emailAddress,
    displayName: account.displayName ?? null,
    organisation: account.organizationName ?? null,
    organisationType: account.organizationType ?? null,
    // "team_tier_1", "max_tier_2" and so on - the seat, not the billing detail.
    seatTier: account.seatTier ?? null,
    role: account.organizationRole ?? null,
    configPath: CLAUDE_CONFIG,
  };

  cache = { mtimeMs: stat.mtimeMs, value };
  return value;
}
