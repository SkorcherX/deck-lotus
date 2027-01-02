import express from 'express';
import {
  scheduleSyncWithWarning, getSyncStatus, runPriceSync, runPreconSync,
} from '../services/syncService.js';
import {
  createBackup,
  restoreBackup,
  createScheduledBackup,
  listBackups,
  loadBackupFile,
  deleteBackupFile,
  configureScheduledBackups,
  getBackupConfig,
  backupDateStamp,
} from '../services/backupService.js';
import { getAllUsers, updateUser, deleteUser, resetUserPassword } from '../services/authService.js';
import { getSettings, updateSettings } from '../services/settingsService.js';
import { getInventory, getInventoryStats, parseCmcBound } from '../services/inventoryService.js';
import { authenticate } from '../middleware/auth.js';
import { RARITIES } from '../shared/rarities.js';
import { normalizeCondition } from '../shared/conditions.js';
import { requireAdmin } from '../middleware/adminAuth.js';
import { resolveNtfyConfig, sendTestNotification } from '../services/notificationService.js';


// 'all', 'unrecorded', or a condition code; anything else reads as 'all'
// rather than an error, the way an unknown sort does.
function normalizeConditionFilter(value) {
  if (!value || value === 'all') return 'all';
  if (value === 'unrecorded') return 'unrecorded';
  const code = normalizeCondition(value);
  return code || 'all';
}

const router = express.Router();

/**
 * GET /api/admin/settings
 * Read app settings (admin only)
 */
// The ntfy token is a secret: report whether one is stored, never its value.
function publicSettings(settings) {
  const { notifications = {}, ...rest } = settings;
  const { ntfyToken, ...visible } = notifications;
  return { ...rest, notifications: { ...visible, hasNtfyToken: !!ntfyToken } };
}

router.get('/settings', authenticate, requireAdmin, (req, res, next) => {
  try {
    res.json(publicSettings(getSettings()));
  } catch (error) {
    next(error);
  }
});

/**
 * PUT /api/admin/settings
 * Update app settings (admin only)
 */
router.put('/settings', authenticate, requireAdmin, (req, res, next) => {
  try {
    res.json(publicSettings(updateSettings(req.body || {})));
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/admin/notifications
 * The ntfy config in force and where each part comes from (settings or env),
 * so the page can say "using NTFY_TOPIC from the container" when the field is blank.
 */
router.get('/notifications', authenticate, requireAdmin, (req, res, next) => {
  try {
    const stored = getSettings().notifications || {};
    const resolved = resolveNtfyConfig();
    res.json({
      ntfyUrl: stored.ntfyUrl || '',
      ntfyTopic: stored.ntfyTopic || '',
      hasNtfyToken: !!stored.ntfyToken,
      effective: {
        url: resolved.url,
        urlSource: resolved.urlSource,
        topic: resolved.topic,
        topicSource: resolved.topicSource,
        hasToken: !!resolved.token,
        tokenSource: resolved.tokenSource,
      },
    });
  } catch (error) {
    next(error);
  }
});

/**
 * PUT /api/admin/notifications
 * Body: { ntfyUrl, ntfyTopic, ntfyToken?, clearToken? }. Blank fields fall back
 * to the env vars. The token is left alone unless sent or cleared explicitly,
 * since the page never has it to send back.
 */
router.put('/notifications', authenticate, requireAdmin, (req, res, next) => {
  try {
    const body = req.body || {};
    const patch = {};
    if (typeof body.ntfyUrl === 'string') patch.ntfyUrl = body.ntfyUrl;
    if (typeof body.ntfyTopic === 'string') patch.ntfyTopic = body.ntfyTopic;
    if (typeof body.ntfyToken === 'string' && body.ntfyToken.trim()) patch.ntfyToken = body.ntfyToken;
    if (body.clearToken) patch.ntfyToken = '';
    if (patch.ntfyUrl && !/^https?:\/\//i.test(patch.ntfyUrl.trim())) {
      return res.status(400).json({ error: 'ntfy server must start with http:// or https://' });
    }
    updateSettings({ notifications: patch });
    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/admin/notifications/test
 * Sends a test push. Unsaved values in the body are tried first, so a topic
 * can be checked before it is saved.
 */
router.post('/notifications/test', authenticate, requireAdmin, async (req, res, next) => {
  try {
    const body = req.body || {};
    if (body.ntfyUrl && !/^https?:\/\//i.test(String(body.ntfyUrl).trim())) {
      return res.status(400).json({ error: 'ntfy server must start with http:// or https://' });
    }
    const result = await sendTestNotification(
      { ntfyUrl: body.ntfyUrl, ntfyTopic: body.ntfyTopic, ntfyToken: body.ntfyToken },
      req.user.username || 'an admin'
    );
    res.json(result);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

/**
 * POST /api/admin/sync
 * Trigger manual database sync (admin only)
 */
router.post('/sync', authenticate, requireAdmin, async (req, res, next) => {
  try {
    // Announced and answered straight away rather than held open for the
    // length of the import. The request used to await the whole multi-minute
    // run, which told the admin nothing while it worked and gave everyone
    // else no warning at all; both now follow the same countdown and progress
    // that the scheduled sync uses.
    const warnSeconds = Number.isFinite(Number(req.body?.warnSeconds))
      ? Math.max(0, Math.min(Number(req.body.warnSeconds), 900))
      : 60;

    const result = scheduleSyncWithWarning({
      leadMs: warnSeconds * 1000,
      trigger: 'manual'
    });

    if (!result.scheduled) {
      return res.status(409).json({ error: result.reason });
    }

    res.json({ scheduled: true, startsAt: result.startsAt, warnSeconds });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/admin/refresh-prices
 * Refresh prices without rebuilding anything else (admin only)
 */
router.post('/refresh-prices', authenticate, requireAdmin, async (req, res, next) => {
  try {
    // Awaited, unlike /sync: this is a download and a few hundred thousand
    // replaced rows rather than a multi-minute rebuild, and there is no
    // countdown to watch because nothing goes away while it runs.
    const result = await runPriceSync({ trigger: 'manual' });
    if (result.skipped) return res.status(409).json({ error: result.skipped });
    res.json(result);
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/admin/refresh-precons
 * Fetch preconstructed decklists MTGJSON has published since last time.
 *
 * The weekly sync does this by itself; this is here so the first run — the
 * only expensive one, at around 124MB — can be started deliberately rather
 * than arriving unannounced on a Sunday morning, and so a run that failed
 * because MTGJSON was down can be retried without waiting a week.
 *
 * Not awaited. The first run takes minutes, and an admin request that hangs
 * for the duration of a 190-file download will be timed out by every proxy in
 * front of it; the log is where the progress is.
 */
router.post('/refresh-precons', authenticate, requireAdmin, (req, res, next) => {
  try {
    // Checked here rather than relying on the service's own guard, because
    // this route answers before the run finishes and so never sees what that
    // guard returned. Without this an impatient second click is told the
    // import started when it was skipped.
    if (getSyncStatus().isPreconSyncRunning) {
      return res.status(409).json({ error: 'a precon refresh is already running' });
    }

    runPreconSync({ trigger: 'manual' }).catch((error) => {
      console.error('Manual precon refresh failed:', error.message);
    });
    res.status(202).json({ started: true });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/admin/sync-status
 * Get sync status (admin only)
 */
router.get('/sync-status', authenticate, requireAdmin, (req, res, next) => {
  try {
    const status = getSyncStatus();
    res.json(status);
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/admin/backup
 * Create a backup of user data (admin only)
 * Optional query param: userId (if not provided, backs up all users)
 */
router.post('/backup', authenticate, (req, res, next) => {
  try {
    // Admins can backup all users or specific user, regular users only their own data
    const backupUserId = req.user.is_admin && req.query.userId
      ? parseInt(req.query.userId)
      : req.user.is_admin ? null : req.user.id;

    const backup = createBackup(backupUserId);

    // Set headers for file download
    res.setHeader('Content-Type', 'application/json');
    // Same timezone as the scheduled filenames, so a manual download and a
    // scheduled file taken minutes apart cannot claim different days.
    res.setHeader('Content-Disposition', `attachment; filename="deck-lotus-backup-${backupDateStamp()}.json"`);

    res.json(backup);
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/admin/restore
 * Restore user data from a backup (admin only)
 * Body: { backup: {...}, overwrite: boolean }
 */
router.post('/restore', authenticate, (req, res, next) => {
  try {
    const { backup, overwrite = false } = req.body;

    if (!backup || !backup.data) {
      return res.status(400).json({ error: 'Invalid backup data' });
    }

    // Admins can restore all users, regular users only their own data
    const restoreUserId = req.user.is_admin ? null : req.user.id;

    const results = restoreBackup(backup, {
      overwrite,
      userId: restoreUserId
    });

    res.json({
      success: true,
      message: 'Backup restored successfully',
      results
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/admin/backups
 * List all available backup files
 */
router.get('/backups', authenticate, requireAdmin, (req, res, next) => {
  try {
    const backups = listBackups();
    res.json({ backups });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/admin/backups/:filename
 * Download a specific backup file
 */
router.get('/backups/:filename', authenticate, requireAdmin, (req, res, next) => {
  try {
    const { filename } = req.params;
    const backup = loadBackupFile(filename);

    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.json(backup);
  } catch (error) {
    next(error);
  }
});

/**
 * DELETE /api/admin/backups/:filename
 * Delete a backup file
 */
router.delete('/backups/:filename', authenticate, requireAdmin, (req, res, next) => {
  try {
    const { filename } = req.params;
    deleteBackupFile(filename);
    res.json({ success: true, message: 'Backup deleted successfully' });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/admin/backup/create
 * Manually create a scheduled backup
 */
router.post('/backup/create', authenticate, requireAdmin, (req, res, next) => {
  try {
    const result = createScheduledBackup();
    res.json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/admin/restore-from-file
 * Restore from a backup file in the backups directory
 * Body: { filename: string, overwrite: boolean }
 */
router.post('/restore-from-file', authenticate, requireAdmin, (req, res, next) => {
  try {
    const { filename, overwrite = false } = req.body;

    if (!filename) {
      return res.status(400).json({ error: 'Filename is required' });
    }

    const backup = loadBackupFile(filename);

    const results = restoreBackup(backup, { overwrite });

    res.json({
      success: true,
      message: `Restored from ${filename}`,
      results
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/admin/backup-config
 * Get backup schedule configuration
 */
router.get('/backup-config', authenticate, requireAdmin, (req, res, next) => {
  try {
    const config = getBackupConfig();
    res.json(config);
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/admin/backup-config
 * Configure backup schedule
 * Body: { enabled: boolean, frequency: string, retainCount: number }
 */
router.post('/backup-config', authenticate, requireAdmin, (req, res, next) => {
  try {
    const config = configureScheduledBackups(req.body);
    res.json({
      success: true,
      message: 'Backup configuration updated',
      config
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/admin/users
 * Get all users (admin only)
 */
router.get('/users', authenticate, requireAdmin, (req, res, next) => {
  try {
    const users = getAllUsers();
    res.json({ users });
  } catch (error) {
    next(error);
  }
});

/**
 * PUT /api/admin/users/:id
 * Update user (admin only)
 * Body: { username?, email?, is_admin? }
 */
router.put('/users/:id', authenticate, requireAdmin, (req, res, next) => {
  try {
    const userId = parseInt(req.params.id);
    const updates = req.body;

    // Prevent admin from removing their own admin status
    if (userId === req.user.id && updates.is_admin === 0) {
      return res.status(400).json({ error: 'Cannot remove your own admin status' });
    }

    const success = updateUser(userId, updates);

    if (!success) {
      return res.status(404).json({ error: 'User not found' });
    }

    res.json({ message: 'User updated successfully' });
  } catch (error) {
    next(error);
  }
});

/**
 * DELETE /api/admin/users/:id
 * Delete user (admin only)
 */
router.delete('/users/:id', authenticate, requireAdmin, (req, res, next) => {
  try {
    const userId = parseInt(req.params.id);

    // Prevent admin from deleting themselves
    if (userId === req.user.id) {
      return res.status(400).json({ error: 'Cannot delete your own account' });
    }

    const success = deleteUser(userId);

    if (!success) {
      return res.status(404).json({ error: 'User not found' });
    }

    res.json({ message: 'User deleted successfully' });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/admin/users/:id/reset-password
 * Reset user password (admin only)
 * Body: { password: string }
 */
router.post('/users/:id/reset-password', authenticate, requireAdmin, async (req, res, next) => {
  try {
    const userId = parseInt(req.params.id);
    const { password } = req.body;

    if (!password) {
      return res.status(400).json({ error: 'Password is required' });
    }

    const success = await resetUserPassword(userId, password);

    if (!success) {
      return res.status(404).json({ error: 'User not found' });
    }

    res.json({ message: 'Password reset successfully' });
  } catch (error) {
    if (error.message.includes('Password must be')) {
      return res.status(400).json({ error: error.message });
    }
    next(error);
  }
});

/**
 * Parses a comma-separated `userIds` query param into an array of ints.
 * "All users" is an explicit client-side selection, not an implicit default,
 * so a missing/empty param is a 400 rather than silently meaning "everyone".
 */
function parseUserIds(req, res) {
  const raw = req.query.userIds;
  if (!raw) {
    res.status(400).json({ error: 'userIds is required (comma-separated list of user ids)' });
    return null;
  }

  const userIds = raw.split(',').map(id => parseInt(id, 10)).filter(id => !Number.isNaN(id));
  if (userIds.length === 0) {
    res.status(400).json({ error: 'userIds must contain at least one valid user id' });
    return null;
  }

  return userIds;
}

/**
 * GET /api/admin/inventory
 * Cross-user inventory view (admin only)
 * Query: userIds (required, comma-separated), plus the same filters as GET /api/inventory
 */
router.get('/inventory', authenticate, requireAdmin, (req, res, next) => {
  try {
    const userIds = parseUserIds(req, res);
    if (!userIds) return;

    const {
      name,
      colors,
      type,
      subtypes,
      text,
      abilities,
      sets,
      sort,
      availability,
      commander,
      condition,
      rarity,
      page = 1,
      limit = 50
    } = req.query;

    const filters = {
      // The inventory filter bar sends one `name` param per chip, so express
      // hands us either a string or an array. Both collapse to a list here.
      names: name ? [].concat(name) : [],
      colors: colors ? colors.split(',') : [],
      colorMode: req.query.colorMode || 'includes',
      type,
      subtypes: subtypes ? String(subtypes).split(',') : [],
      text: text ? String(text) : '',
      abilities: abilities ? String(abilities).split(',') : [],
      sets: sets ? sets.split(',') : [],
      sort: sort || 'name',
      availability: availability || 'all',
      commander: commander || 'all',
      condition: normalizeConditionFilter(condition),
      language: String(req.query.language || 'all'),
      // A comma list, like the Browse page's rarity boxes; any of them matches.
      rarities: String(rarity || '').split(',').filter((r) => RARITIES.includes(r)),
      cmcMin: parseCmcBound(req.query.cmcMin),
      cmcMax: parseCmcBound(req.query.cmcMax),
      minCopies: Math.max(0, parseInt(req.query.minCopies, 10) || 0),
      page: parseInt(page),
      limit: parseInt(limit)
    };

    const result = getInventory(userIds, filters);
    res.json(result);
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/admin/inventory/stats
 * Combined inventory statistics for a set of users (admin only)
 * Query: userIds (required, comma-separated)
 */
router.get('/inventory/stats', authenticate, requireAdmin, (req, res, next) => {
  try {
    const userIds = parseUserIds(req, res);
    if (!userIds) return;

    const stats = getInventoryStats(userIds);
    res.json(stats);
  } catch (error) {
    next(error);
  }
});

export default router;
