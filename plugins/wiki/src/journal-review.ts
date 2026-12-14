/** Cheap scheduling only: no LLM review on ordinary journal appends. */
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_JOURNAL_REVIEW_BYTES = 16 * 1024;
export const DEFAULT_JOURNAL_REVIEW_COOLDOWN_MS = 60 * 60 * 1000;
export const JOURNAL_REVIEW_BYTES = DEFAULT_JOURNAL_REVIEW_BYTES;
export const JOURNAL_REVIEW_COOLDOWN_MS = DEFAULT_JOURNAL_REVIEW_COOLDOWN_MS;

export interface WikiRollingConfig {
  enabled: boolean;
  recentTurnsToKeep: number;
  journalReviewBytes: number;
  journalReviewCooldownMs: number;
}

export const DEFAULT_ROLLING_CONFIG: WikiRollingConfig = {
  enabled: true,
  recentTurnsToKeep: 5,
  journalReviewBytes: DEFAULT_JOURNAL_REVIEW_BYTES,
  journalReviewCooldownMs: DEFAULT_JOURNAL_REVIEW_COOLDOWN_MS,
};

export function journalReviewDue(
  bytes: number,
  lastRequestedAt: number,
  now: number,
  thresholdBytes: number = JOURNAL_REVIEW_BYTES,
  cooldownMs: number = JOURNAL_REVIEW_COOLDOWN_MS,
): boolean {
  return (
    bytes >= thresholdBytes &&
    (lastRequestedAt === 0 || now - lastRequestedAt >= cooldownMs)
  );
}

export function readRollingConfig(
  home: string,
  tenantConfigModels?: { rollingWikiHistory?: Partial<WikiRollingConfig> },
  pluginConfig?: Partial<WikiRollingConfig>,
): WikiRollingConfig {
  const configFile = path.join(home, '.wiki', 'rolling-config.json');
  let fileCfg: Partial<WikiRollingConfig> = {};
  try {
    if (fs.existsSync(configFile)) {
      fileCfg = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    }
  } catch {
    /* ignore */
  }

  const rollingCfg = tenantConfigModels?.rollingWikiHistory;
  const plugCfg = pluginConfig;

  const enabled =
    typeof fileCfg.enabled === 'boolean'
      ? fileCfg.enabled
      : typeof plugCfg?.enabled === 'boolean'
        ? plugCfg.enabled
        : typeof (plugCfg as { rollingHistoryEnabled?: boolean })?.rollingHistoryEnabled === 'boolean'
          ? (plugCfg as { rollingHistoryEnabled?: boolean }).rollingHistoryEnabled!
          : typeof rollingCfg?.enabled === 'boolean'
            ? rollingCfg.enabled
            : DEFAULT_ROLLING_CONFIG.enabled;

  const recentTurnsToKeep =
    typeof fileCfg.recentTurnsToKeep === 'number' && fileCfg.recentTurnsToKeep > 0
      ? fileCfg.recentTurnsToKeep
      : typeof plugCfg?.recentTurnsToKeep === 'number' && plugCfg.recentTurnsToKeep > 0
        ? plugCfg.recentTurnsToKeep
        : typeof rollingCfg?.recentTurnsToKeep === 'number' && rollingCfg.recentTurnsToKeep > 0
          ? rollingCfg.recentTurnsToKeep
          : DEFAULT_ROLLING_CONFIG.recentTurnsToKeep;

  const journalReviewBytes =
    typeof fileCfg.journalReviewBytes === 'number' && fileCfg.journalReviewBytes > 0
      ? fileCfg.journalReviewBytes
      : typeof plugCfg?.journalReviewBytes === 'number' && plugCfg.journalReviewBytes > 0
        ? plugCfg.journalReviewBytes
        : typeof rollingCfg?.journalReviewBytes === 'number' && rollingCfg.journalReviewBytes > 0
          ? rollingCfg.journalReviewBytes
          : DEFAULT_ROLLING_CONFIG.journalReviewBytes;

  const journalReviewCooldownMs =
    typeof fileCfg.journalReviewCooldownMs === 'number' && fileCfg.journalReviewCooldownMs > 0
      ? fileCfg.journalReviewCooldownMs
      : typeof plugCfg?.journalReviewCooldownMs === 'number' && plugCfg.journalReviewCooldownMs > 0
        ? plugCfg.journalReviewCooldownMs
        : typeof rollingCfg?.journalReviewCooldownMs === 'number' && rollingCfg.journalReviewCooldownMs > 0
          ? rollingCfg.journalReviewCooldownMs
          : DEFAULT_ROLLING_CONFIG.journalReviewCooldownMs;

  return {
    enabled,
    recentTurnsToKeep,
    journalReviewBytes,
    journalReviewCooldownMs,
  };
}

export function writeRollingConfig(
  home: string,
  cfg: Partial<WikiRollingConfig>,
  current?: WikiRollingConfig,
): WikiRollingConfig {
  const dotWiki = path.join(home, '.wiki');
  if (!fs.existsSync(dotWiki)) {
    fs.mkdirSync(dotWiki, { recursive: true });
  }
  const base = current ?? readRollingConfig(home);
  const next: WikiRollingConfig = {
    enabled: typeof cfg.enabled === 'boolean' ? cfg.enabled : base.enabled,
    recentTurnsToKeep:
      typeof cfg.recentTurnsToKeep === 'number' && cfg.recentTurnsToKeep > 0
        ? cfg.recentTurnsToKeep
        : base.recentTurnsToKeep,
    journalReviewBytes:
      typeof cfg.journalReviewBytes === 'number' && cfg.journalReviewBytes > 0
        ? cfg.journalReviewBytes
        : base.journalReviewBytes,
    journalReviewCooldownMs:
      typeof cfg.journalReviewCooldownMs === 'number' && cfg.journalReviewCooldownMs > 0
        ? cfg.journalReviewCooldownMs
        : base.journalReviewCooldownMs,
  };
  fs.writeFileSync(
    path.join(dotWiki, 'rolling-config.json'),
    JSON.stringify(next, null, 2),
    'utf8',
  );
  return next;
}
