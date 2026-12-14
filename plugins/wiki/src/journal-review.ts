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
  isUserCustom?: boolean;
}

export const DEFAULT_ROLLING_CONFIG: WikiRollingConfig = {
  enabled: true,
  recentTurnsToKeep: 5,
  journalReviewBytes: DEFAULT_JOURNAL_REVIEW_BYTES,
  journalReviewCooldownMs: DEFAULT_JOURNAL_REVIEW_COOLDOWN_MS,
  isUserCustom: false,
};

export function getRollingConfigPath(home: string): string {
  if (path.basename(home) === "wiki") {
    return path.join(home, ".wiki", "rolling-config.json");
  }
  const wikiDirConfig = path.join(home, "wiki", ".wiki", "rolling-config.json");
  if (fs.existsSync(wikiDirConfig)) return wikiDirConfig;
  const directConfig = path.join(home, ".wiki", "rolling-config.json");
  if (fs.existsSync(directConfig)) return directConfig;
  if (fs.existsSync(path.join(home, "wiki"))) {
    return wikiDirConfig;
  }
  return directConfig;
}

export function resetRollingConfig(home: string): void {
  const direct = path.join(home, ".wiki", "rolling-config.json");
  const wikiDir = path.join(home, "wiki", ".wiki", "rolling-config.json");
  if (fs.existsSync(direct)) {
    try { fs.unlinkSync(direct); } catch { /* ignore */ }
  }
  if (fs.existsSync(wikiDir)) {
    try { fs.unlinkSync(wikiDir); } catch { /* ignore */ }
  }
}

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
  const configFile = getRollingConfigPath(home);
  let fileCfg: Partial<WikiRollingConfig> = {};
  let isUserCustom = false;
  try {
    if (fs.existsSync(configFile)) {
      fileCfg = JSON.parse(fs.readFileSync(configFile, "utf8"));
      isUserCustom = true;
    }
  } catch {
    /* ignore */
  }

  const rollingCfg = tenantConfigModels?.rollingWikiHistory;
  const plugCfg = pluginConfig;

  // Precedence: User scope (rolling-config.json) > System default (config.json models.rollingWikiHistory) > Plugin config > Hardcoded default
  const enabled =
    typeof fileCfg.enabled === "boolean"
      ? fileCfg.enabled
      : typeof rollingCfg?.enabled === "boolean"
        ? rollingCfg.enabled
        : typeof plugCfg?.enabled === "boolean"
          ? plugCfg.enabled
          : typeof (plugCfg as { rollingHistoryEnabled?: boolean })?.rollingHistoryEnabled === "boolean"
            ? (plugCfg as { rollingHistoryEnabled?: boolean }).rollingHistoryEnabled!
            : DEFAULT_ROLLING_CONFIG.enabled;

  const recentTurnsToKeep =
    typeof fileCfg.recentTurnsToKeep === "number" && fileCfg.recentTurnsToKeep > 0
      ? fileCfg.recentTurnsToKeep
      : typeof rollingCfg?.recentTurnsToKeep === "number" && rollingCfg.recentTurnsToKeep > 0
        ? rollingCfg.recentTurnsToKeep
        : typeof plugCfg?.recentTurnsToKeep === "number" && plugCfg.recentTurnsToKeep > 0
          ? plugCfg.recentTurnsToKeep
          : DEFAULT_ROLLING_CONFIG.recentTurnsToKeep;

  const journalReviewBytes =
    typeof fileCfg.journalReviewBytes === "number" && fileCfg.journalReviewBytes > 0
      ? fileCfg.journalReviewBytes
      : typeof rollingCfg?.journalReviewBytes === "number" && rollingCfg.journalReviewBytes > 0
        ? rollingCfg.journalReviewBytes
        : typeof plugCfg?.journalReviewBytes === "number" && plugCfg.journalReviewBytes > 0
          ? plugCfg.journalReviewBytes
          : DEFAULT_ROLLING_CONFIG.journalReviewBytes;

  const journalReviewCooldownMs =
    typeof fileCfg.journalReviewCooldownMs === "number" && fileCfg.journalReviewCooldownMs > 0
      ? fileCfg.journalReviewCooldownMs
      : typeof rollingCfg?.journalReviewCooldownMs === "number" && rollingCfg.journalReviewCooldownMs > 0
        ? rollingCfg.journalReviewCooldownMs
        : typeof plugCfg?.journalReviewCooldownMs === "number" && plugCfg.journalReviewCooldownMs > 0
          ? plugCfg.journalReviewCooldownMs
          : DEFAULT_ROLLING_CONFIG.journalReviewCooldownMs;

  return {
    enabled,
    recentTurnsToKeep,
    journalReviewBytes,
    journalReviewCooldownMs,
    isUserCustom,
  };
}

export function writeRollingConfig(
  home: string,
  cfg: Partial<WikiRollingConfig>,
  current?: WikiRollingConfig,
): WikiRollingConfig {
  const targetFile = getRollingConfigPath(home);
  const targetDir = path.dirname(targetFile);
  if (!fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true });
  }
  const base = current ?? readRollingConfig(home);
  const next: WikiRollingConfig = {
    enabled: typeof cfg.enabled === "boolean" ? cfg.enabled : base.enabled,
    recentTurnsToKeep:
      typeof cfg.recentTurnsToKeep === "number" && cfg.recentTurnsToKeep > 0
        ? cfg.recentTurnsToKeep
        : base.recentTurnsToKeep,
    journalReviewBytes:
      typeof cfg.journalReviewBytes === "number" && cfg.journalReviewBytes > 0
        ? cfg.journalReviewBytes
        : base.journalReviewBytes,
    journalReviewCooldownMs:
      typeof cfg.journalReviewCooldownMs === "number" && cfg.journalReviewCooldownMs > 0
        ? cfg.journalReviewCooldownMs
        : base.journalReviewCooldownMs,
    isUserCustom: true,
  };
  fs.writeFileSync(
    targetFile,
    JSON.stringify(
      {
        enabled: next.enabled,
        recentTurnsToKeep: next.recentTurnsToKeep,
        journalReviewBytes: next.journalReviewBytes,
        journalReviewCooldownMs: next.journalReviewCooldownMs,
      },
      null,
      2,
    ),
    "utf8",
  );
  return next;
}
