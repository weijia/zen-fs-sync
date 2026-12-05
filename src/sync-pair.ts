/**
 * zen-fs-sync — SyncPair 核心类
 *
 * 管理一对文件系统之间的同步逻辑，包括：
 * - 单次手动同步
 * - watch 模式（轮询 + 防抖）
 * - 事件通知
 * - 快照持久化（用于增量检测）
 */

import {
  ChangeType,
  ConflictStrategy,
  SyncDirection,
  SyncEventType,
  SyncPairState,
  type ChangeDetector,
  type ChangeEntry,
  type ConflictEntry,
  type ConflictResolver,
  type FileSnapshot,
  type SyncEvent,
  type SyncEventHandler,
  type SyncFilter,
  type SyncOptions,
  type ResolvedSyncOptions,
  type SyncPairStatus,
  type SyncResult,
  type SyncFileError,
  type SyncableFS,
} from './types';
import { IncrementalDetector } from './detector/incremental';
import { DefaultConflictResolver } from './strategy/default';
import {
  buildSnapshot,
  ensureDir,
  generatePairId,
  normalizePath,
  resolvePath,
} from './utils';
import { createLogger } from './logger';

const log = createLogger('sync');

/**
 * mtime 专用日志（开关：localStorage `debug:zen-fs-sync:mtime`）。
 * 只记录两类信息：① 比较时两侧的 mtime/size 与判定结果；② 真正写入时携带的 mtime。
 */
const logMtime = createLogger('mtime');

/** 渲染成 `1796298565123@2026-12-03T11:49:25.123Z`，可与 commit message 里的 mtime 逐位对齐。 */
function fmtMtime(ms: number): string {
  return Number.isFinite(ms) ? `${ms}@${new Date(ms).toISOString()}` : String(ms);
}

export class SyncPair {
  readonly pairId: string;
  readonly source: SyncableFS;
  readonly target: SyncableFS;
  readonly root: string;

  private readonly options: ResolvedSyncOptions;
  private readonly detector: ChangeDetector;
  private readonly resolver: ConflictResolver;

  private state: SyncPairState = SyncPairState.Idle;
  private lastResult?: SyncResult;
  private lastError?: { message: string; timestamp: number };
  private lastCheckTime?: number;
  private totalSyncs = 0;
  // 轮询定时器列表（远程 shouldSync 轮询，或两端都不支持变更检测时的兜底轮询）
  private pollTimers: NodeJS.Timer[] = [];
  private debounceTimer?: ReturnType<typeof setTimeout>;
  private listeners = new Map<SyncEventType, Set<SyncEventHandler>>();
  // Separate source/target snapshots for precise change detection.
  // Replaces the previous merged sourceSnapshots which lost file-location info.
  private prevSrcSnap?: Map<string, FileSnapshot>;
  private prevTgtSnap?: Map<string, FileSnapshot>;
  /**
   * Set to true while preSyncHook / postSyncHook are running.
   * Write operations inside hooks (e.g. updateTombstoneConfirmations)
   * would otherwise trigger onChange → scheduleSync → sync → postSyncHook,
   * creating an infinite loop.
   */
  private hookInProgress = false;

  constructor(
    source: SyncableFS,
    target: SyncableFS,
    options: SyncOptions = {},
    private readonly syncRoot: string = '/',
  ) {
    this.pairId = generatePairId();
    this.source = source;
    this.target = target;
    this.root = normalizePath(syncRoot);

    // 合并默认选项
    this.options = {
      direction: options.direction ?? SyncDirection.OneWay,
      conflictStrategy: options.conflictStrategy ?? ConflictStrategy.SourceWins,
      debounceMs: options.debounceMs ?? 300,
      pollIntervalMs: options.pollIntervalMs ?? 30 * 60 * 1000, // 30 min
      filter: options.filter,
      preSyncHook: options.preSyncHook,
      postSyncHook: options.postSyncHook,
    };

    // 检测器：watch 与手动 sync() 共用同一个增量检测器。
    // （历史上「手动模式用全量」的分支已移除；FullDetector 仍导出但包内无实例化。）
    this.detector = new IncrementalDetector();
    this.resolver = new DefaultConflictResolver();

    log(`pair ${this.pairId} created: root=${this.root} dir=${this.options.direction} source=${source.backendName || '?'} target=${target.backendName || '?'}`);
  }

  // -----------------------------------------------------------------------
  // 手动同步
  // -----------------------------------------------------------------------

  /**
   * 执行一次同步。
   */
  async sync(): Promise<SyncResult> {
    if (this.state === SyncPairState.Disposed) {
      throw new Error(`SyncPair ${this.pairId} has been disposed`);
    }
    if (this.state === SyncPairState.Syncing) {
      return this.lastResult!;
    }

    const startTime = Date.now();
    this.state = SyncPairState.Syncing;
    this.lastCheckTime = Date.now();
    this.emit({ type: 'sync:start', pairId: this.pairId, timestamp: Date.now() });

    try {
      let result: SyncResult;

      // preSyncHook: e.g. ConfigRepo.processTombstones() — delete real files
      // on replicas BEFORE sync runs, so sync doesn't resurrect them.
      if (this.options.preSyncHook) {
        this.hookInProgress = true;
        try {
          await this.options.preSyncHook();
        } catch (err) {
          log(`[zen-fs-sync] preSyncHook error pairId=${this.pairId}`, err);
        } finally {
          this.hookInProgress = false;
        }
      }

      if (this.options.direction === SyncDirection.BiDirectional) {
        result = await this.syncBidirectional();
      } else {
        result = await this.syncOneWay(this.source, this.target, 'source→target');
      }

      // postSyncHook: e.g. ConfigRepo.updateTombstoneConfirmations() + gcTombstones()
      if (this.options.postSyncHook) {
        this.hookInProgress = true;
        try {
          await this.options.postSyncHook();
        } catch (err) {
          log(`[zen-fs-sync] postSyncHook error pairId=${this.pairId}`, err);
        } finally {
          this.hookInProgress = false;
        }
      }

      result.durationMs = Date.now() - startTime;
      this.lastResult = result;
      // 文件级失败记入 lastError（本轮干净时清除，见下面的 else 分支）。
      // 消息里带上失败文件路径：只报后端文案（如 “Gitee API 400: …”）无法定位是哪个文件。
      if (result.errors && result.errors.length > 0) {
        const first = result.errors[0];
        const where = first.path ? `${first.path}: ` : '';
        this.lastError = { message: where + first.message, timestamp: result.timestamp };
      } else if (this.lastError) {
        // 本轮干净同步：清掉上一轮的错误。否则历史错误会一直挂在 UI 上，
        // 看起来像“每次连接都报错”，而实际网络请求已经全部成功。
        this.lastError = undefined;
      }
      this.totalSyncs++;
      // 有轮询定时器则保持 Watching，否则回到 Idle
      this.state = this.pollTimers.length > 0 ? SyncPairState.Watching : SyncPairState.Idle;

      // Only log when there's actual activity (created/updated/deleted/conflicts)
      const hasActivity = result.filesCreated > 0 || result.filesUpdated > 0 || result.filesDeleted > 0 || result.conflicts.length > 0;
      if (hasActivity) {
        log(`[zen-fs-sync] sync pairId=${this.pairId} +${result.filesCreated}/~${result.filesUpdated}/-${result.filesDeleted} skip:${result.filesSkipped} conflicts:${result.conflicts.length} ${result.durationMs}ms`);
      }

      this.emit({
        type: 'sync:end',
        pairId: this.pairId,
        timestamp: Date.now(),
        result,
      });

      return result;
    } catch (error) {
      // 有轮询定时器则保持 Watching，否则回到 Idle
      this.state = this.pollTimers.length > 0 ? SyncPairState.Watching : SyncPairState.Idle;
      this.lastError = { message: error instanceof Error ? error.message : String(error), timestamp: Date.now() };
      log(`[zen-fs-sync] sync ERROR pairId=${this.pairId}`, error);
      this.emit({
        type: 'sync:error',
        pairId: this.pairId,
        timestamp: Date.now(),
        error: error instanceof Error ? error : new Error(String(error)),
      });
      throw error;
    }
  }

  // -----------------------------------------------------------------------
  // Watch 模式
  // -----------------------------------------------------------------------

  /**
   * 启动自动监听同步。
   *
   * 混合模式：
   * - 本地端通过 onChange 回调主动推送变更（防抖触发同步）
   * - 远程端通过定时轮询 shouldSync 检测外部变更
   * - 兜底：两端都不支持 onChange 也不支持 shouldSync 时，退化为传统轮询
   */
  watch(): void {
    if (this.state === SyncPairState.Disposed) {
      throw new Error(`SyncPair ${this.pairId} has been disposed`);
    }
    // 已经在 watch（处于 Watching 状态或已有轮询定时器），直接返回
    if (this.state === SyncPairState.Watching || this.pollTimers.length > 0) return;

    this.state = SyncPairState.Watching;
    log(`watch:start ${this.pairId}`);
    this.emit({ type: 'watch:start', pairId: this.pairId, timestamp: Date.now() });

    // 注册 onChange 回调（本地端通过回调主动推送变更）
    this.source.onChange?.(() => this.onLocalChange());
    this.target.onChange?.(() => this.onLocalChange());

    // 远程端轮询 shouldSync（只有实现了 shouldSync 的端才轮询）
    this.buildInitialSnapshots().then(() => {
      const intervalMs = this.options.pollIntervalMs;
      const timers: NodeJS.Timer[] = [];

      if (this.source.shouldSync) {
        timers.push(setInterval(() => this.onRemotePoll(), intervalMs) as unknown as NodeJS.Timer);
      }
      if (this.target.shouldSync) {
        timers.push(setInterval(() => this.onRemotePoll(), intervalMs) as unknown as NodeJS.Timer);
      }

      // 兜底：如果两端都不支持 shouldSync 也不支持 onChange，用传统轮询
      if (timers.length === 0 && !this.source.onChange && !this.target.onChange) {
        timers.push(setInterval(() => this.onLocalChange(), intervalMs) as unknown as NodeJS.Timer);
      }

      this.pollTimers = timers;

      log(
        `watch:start ${this.pairId} interval=${intervalMs}ms ` +
          `onChange=[src=${!!this.source.onChange}, tgt=${!!this.target.onChange}] ` +
          `shouldSync=[src=${!!this.source.shouldSync}, tgt=${!!this.target.shouldSync}]`,
      );
    }).catch((err) => {
      log(`watch:init-snapshots failed ${this.pairId}`, err);
    });
  }

  /**
   * 停止自动监听。
   *
   * Always clears all state (timers, debounce, snapshots) even if no poll
   * timers were set yet. This is critical: buildInitialSnapshots() runs
   * asynchronously inside watch(), and if unwatch() is called before that
   * async work completes, we must still clear cached snapshots so that the
   * next syncAll() performs a full comparison instead of skipping due to
   * stale cached snapshots.
   */
  unwatch(): void {
    // 清理所有轮询定时器
    for (const timer of this.pollTimers) {
      clearInterval(timer as unknown as number);
    }
    this.pollTimers = [];

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }

    // Clear cached snapshots so the next sync() does a full comparison.
    // Without this, buildInitialSnapshots() may have already cached
    // snapshots WITHOUT actually syncing files, causing syncBidirectional()
    // to see "unchanged" and skip.
    this.prevSrcSnap = undefined;
    this.prevTgtSnap = undefined;

    // Only log/emit if we were actually watching (state was Watching or had timers)
    if (this.state === SyncPairState.Watching) {
      this.state = SyncPairState.Idle;
      log(`watch:stop ${this.pairId}`);
      this.emit({ type: 'watch:stop', pairId: this.pairId, timestamp: Date.now() });
    } else {
      // Still set state to Idle in case it was left in an intermediate state
      this.state = SyncPairState.Idle;
    }
  }

  // -----------------------------------------------------------------------
  // 状态查询
  // -----------------------------------------------------------------------

  getStatus(): SyncPairStatus {
    return {
      pairId: this.pairId,
      sourceName: (this.source as any).backendName,
      targetName: (this.target as any).backendName,
      state: this.state,
      lastResult: this.lastResult,
      lastCheckTime: this.lastCheckTime,
      lastError: this.lastError,
      // 是否正在 watch：有轮询定时器或处于 Watching 状态
      watching: this.pollTimers.length > 0 || this.state === SyncPairState.Watching,
      totalSyncs: this.totalSyncs,
    };
  }

  // -----------------------------------------------------------------------
  // 生命周期
  // -----------------------------------------------------------------------

  /**
   * 销毁同步对，停止 watch 并释放资源。
   */
  dispose(): void {
    this.unwatch();
    this.state = SyncPairState.Disposed;
    this.listeners.clear();
    this.prevSrcSnap = undefined;
    this.prevTgtSnap = undefined;
    log(`disposed ${this.pairId}`);
  }

  // -----------------------------------------------------------------------
  // 事件
  // -----------------------------------------------------------------------

  on(event: SyncEventType, handler: SyncEventHandler): void {
    if (!this.listeners.has(event)) {
      this.listeners.set(event, new Set());
    }
    this.listeners.get(event)!.add(handler);
  }

  off(event: SyncEventType, handler: SyncEventHandler): void {
    this.listeners.get(event)?.delete(handler);
  }

  private emit(event: SyncEvent): void {
    const handlers = this.listeners.get(event.type);
    if (handlers) {
      for (const h of handlers) {
        try {
          h(event);
        } catch {
          // listener 错误不影响同步流程
        }
      }
    }
  }

  // -----------------------------------------------------------------------
  // 内部实现
  // -----------------------------------------------------------------------

  private async syncOneWay(
    src: SyncableFS,
    tgt: SyncableFS,
    directionLabel: string,
  ): Promise<SyncResult> {
    const changes = await this.detector.detect(
      src,
      tgt,
      this.root,
      this.prevSrcSnap,
      this.options.filter,
    );

    if (changes.length > 0) {
      log(`[zen-fs-sync] syncOneWay START direction=${directionLabel} changes=${changes.length}`);
    }

    // 更新快照 — only if the source is reachable (not null).
    // If snapshot is null, keep the previous snapshot to avoid
    // treating an unreachable FS as "all files deleted" on the next cycle.
    const newSnap = await this.getSnapshot(src);
    if (newSnap !== null) {
      this.prevSrcSnap = newSnap;
    }

    let filesCreated = 0;
    let filesUpdated = 0;
    let filesDeleted = 0;
    let filesSkipped = 0;
    const conflicts: ConflictEntry[] = [];
    const errors: SyncFileError[] = [];

    for (const change of changes) {
      const srcPath = resolvePath(this.root, change.path);
      const tgtPath = resolvePath(this.root, change.path);

      switch (change.type) {
        case ChangeType.Created:
        case ChangeType.Modified: {
          const isCreated = change.type === ChangeType.Created;
          // 检查双向冲突：Modified 时目标端也有不同版本
          if (change.type === ChangeType.Modified) {
            const srcContent = await src.readFile(srcPath, 'utf-8');
            const tgtContent = await tgt.readFile(tgtPath, 'utf-8');
            if (srcContent !== tgtContent) {
              const resolved = await this.resolver.resolve(
                change.path,
                srcContent,
                tgtContent,
                this.options.conflictStrategy,
              );
              const conflict: ConflictEntry = {
                path: change.path,
                sourceContent: srcContent,
                targetContent: tgtContent,
                resolvedWith: resolved.strategy,
                mergedContent:
                  resolved.strategy === ConflictStrategy.Merge
                    ? resolved.content
                    : undefined,
              };
              conflicts.push(conflict);
              this.emit({
                type: 'conflict',
                pairId: this.pairId,
                timestamp: Date.now(),
                conflict,
              });

              if (isCreated) filesCreated++;
              else filesUpdated++;

              await ensureDir(tgt, tgtPath.substring(0, tgtPath.lastIndexOf('/')));
              await tgt.writeFile(tgtPath, resolved.content);
              continue;
            }
          }

          try {
            const srcContent = await src.readFile(srcPath, 'utf-8');
            // Content comparison: skip write if target already has identical content
            try {
              const tgtContent = await tgt.readFile(tgtPath, 'utf-8');
              if (srcContent === tgtContent) {
                log(`[zen-fs-sync] WRITE SKIP (content identical) ${change.path}`);
                filesSkipped++;
                break;
              }
            } catch {
              // target doesn't exist — proceed
            }
            log(`[zen-fs-sync] WRITE ${change.type} [${directionLabel}] ${srcPath} → ${tgtPath} (${srcContent.length} chars)`);
            await ensureDir(tgt, tgtPath.substring(0, tgtPath.lastIndexOf('/')));
            await tgt.writeFile(tgtPath, srcContent);
            if (isCreated) filesCreated++;
            else filesUpdated++;
          } catch (err) {
            log(`[zen-fs-sync] WRITE FAIL ${change.type} [${directionLabel}] ${srcPath} → ${tgtPath}:`, err);
            errors.push({ path: change.path, message: err instanceof Error ? err.message : String(err) });
            filesSkipped++;
          }
          break;
        }

        case ChangeType.Deleted: {
          try {
            log(`[zen-fs-sync] DELETE [${directionLabel}] ${tgtPath}`);
            log(`[SYNC-TRACE] oneway DELETE → tgt.unlink(${tgtPath}) — NO exists() check before unlink`);
            await tgt.unlink(tgtPath);
            filesDeleted++;
          } catch (err) {
            log(`[zen-fs-sync] DELETE SKIP [${directionLabel}] ${tgtPath}:`, err);
            errors.push({ path: change.path, message: err instanceof Error ? err.message : String(err) });
            filesSkipped++;
          }
          break;
        }
      }
    }

    return {
      pairId: this.pairId,
      direction: this.options.direction,
      timestamp: Date.now(),
      filesCreated,
      filesUpdated,
      filesDeleted,
      filesSkipped,
      conflicts,
      errors,
      changes,
      durationMs: 0, // 由 sync() 方法填充
    };
  }

  private async syncBidirectional(): Promise<SyncResult> {
    const startTime = Date.now();

    const [srcSnap, tgtSnap] = await Promise.all([
      this.getSnapshot(this.source),
      this.getSnapshot(this.target),
    ]);

    if (srcSnap === null || tgtSnap === null) {
      log(`[zen-fs-sync] syncBidirectional SKIP (one side unreachable)`);
      return {
        pairId: this.pairId,
        direction: SyncDirection.BiDirectional,
        timestamp: Date.now(),
        filesCreated: 0, filesUpdated: 0, filesDeleted: 0, filesSkipped: 0,
        conflicts: [], changes: [], durationMs: Date.now() - startTime,
      };
    }

    // Separate snapshot comparison: check each side independently against
    // its own previous snapshot. This preserves which FS a file belongs to,
    // unlike the old merged-snapshot approach.
    const srcChanged = !this.snapshotsEqual(this.prevSrcSnap, srcSnap);
    const tgtChanged = !this.snapshotsEqual(this.prevTgtSnap, tgtSnap);

    // If neither side changed and we have previous snapshots, skip sync entirely.
    if (!srcChanged && !tgtChanged && this.prevSrcSnap && this.prevTgtSnap) {
      const durationMs = Date.now() - startTime;
      return {
        pairId: this.pairId,
        direction: SyncDirection.BiDirectional,
        timestamp: Date.now(),
        filesCreated: 0, filesUpdated: 0, filesDeleted: 0, filesSkipped: 0,
        conflicts: [], changes: [], durationMs,
      };
    }

    // Save references to old snapshots before overwriting — needed for
    // deletion detection (distinguish "created on one side" from "deleted
    // from the other side").
    const oldPrevSrcSnap = this.prevSrcSnap;
    const oldPrevTgtSnap = this.prevTgtSnap;

    // Save current snapshots for next comparison
    this.prevSrcSnap = srcSnap;
    this.prevTgtSnap = tgtSnap;

    const srcPaths = Array.from(srcSnap.keys()).sort();
    const tgtPaths = Array.from(tgtSnap.keys()).sort();
    log(`[zen-fs-sync] syncBidirectional comparing source=${srcPaths.length} target=${tgtPaths.length}`);

    let filesCreated = 0;
    let filesUpdated = 0;
    let filesDeleted = 0;
    let filesSkipped = 0;
    let comparedSame = 0;
    let comparedDiff = 0;
    const conflicts: ConflictEntry[] = [];
    const changes: ChangeEntry[] = [];
    const errors: SyncFileError[] = [];

    const allPaths = new Set([...srcSnap.keys(), ...tgtSnap.keys()]);

    for (const path of allPaths) {
      const srcEntry = srcSnap.get(path);
      const tgtEntry = tgtSnap.get(path);

      if (!srcEntry && tgtEntry) {
        // File exists on target but not source.
        // Use previous snapshots to distinguish created vs deleted:
        // - If it was on source before → deleted from source → delete from target too
        // - If it was NOT on source before → created on target → copy to source
        if (oldPrevSrcSnap?.has(path)) {
          // Deleted from source → propagate deletion to target
          try {
            const fullPath = resolvePath(this.root, path);
            log(`[zen-fs-sync] DELETE (src deleted) target ${path}`);
            log(`[SYNC-TRACE] bidirectional DELETE (src deleted) → target.unlink(${fullPath}) — NO exists() check before unlink`);
            await this.target.unlink(fullPath);
            this.baseHashes.delete(path);
            filesDeleted++;
            changes.push({ path, type: ChangeType.Deleted, targetSnapshot: tgtEntry });
          } catch (err) {
            log(`[zen-fs-sync] DELETE SKIP (src deleted) target ${path}:`, err);
            errors.push({ path, message: err instanceof Error ? err.message : String(err) });
            filesSkipped++;
          }
        } else {
          // Created on target → copy to source
          try {
            const wrote = await this.copyFile(this.target, this.source, path);
            if (wrote) {
              filesCreated++;
              changes.push({ path, type: ChangeType.Created, sourceSnapshot: tgtEntry });
              log(`[zen-fs-sync] COPY target→source ${path}`);
            } else {
              filesSkipped++;
            }
          } catch (err) {
            log(`[zen-fs-sync] COPY FAIL target→source ${path}:`, err);
            errors.push({ path, message: err instanceof Error ? err.message : String(err) });
            filesSkipped++;
          }
        }
      } else if (srcEntry && !tgtEntry) {
        // File exists on source but not target.
        // Use previous snapshots to distinguish created vs deleted:
        // - If it was on target before → deleted from target → delete from source too
        // - If it was NOT on target before → created on source → copy to target
        if (oldPrevTgtSnap?.has(path)) {
          // Deleted from target → propagate deletion to source
          try {
            const fullPath = resolvePath(this.root, path);
            log(`[zen-fs-sync] DELETE (tgt deleted) source ${path}`);
            log(`[SYNC-TRACE] bidirectional DELETE (tgt deleted) → source.unlink(${fullPath}) — NO exists() check before unlink`);
            await this.source.unlink(fullPath);
            this.baseHashes.delete(path);
            filesDeleted++;
            changes.push({ path, type: ChangeType.Deleted, sourceSnapshot: srcEntry });
          } catch (err) {
            log(`[zen-fs-sync] DELETE SKIP (tgt deleted) source ${path}:`, err);
            errors.push({ path, message: err instanceof Error ? err.message : String(err) });
            filesSkipped++;
          }
        } else {
          // Created on source → copy to target
          try {
            const wrote = await this.copyFile(this.source, this.target, path);
            if (wrote) {
              filesCreated++;
              changes.push({ path, type: ChangeType.Created, sourceSnapshot: srcEntry });
              log(`[zen-fs-sync] COPY source→target ${path}`);
            } else {
              filesSkipped++;
            }
          } catch (err) {
            log(`[zen-fs-sync] COPY FAIL source→target ${path}:`, err);
            errors.push({ path, message: err instanceof Error ? err.message : String(err) });
            filesSkipped++;
          }
        }
      } else if (srcEntry && tgtEntry) {
        // Both have it — compare mtime
        if (srcEntry.mtimeMs === tgtEntry.mtimeMs && srcEntry.size === tgtEntry.size) {
          comparedSame++;
          continue; // Identical
        }
        comparedDiff++;
        logMtime(`[compare] ${path} src=${fmtMtime(srcEntry.mtimeMs)} tgt=${fmtMtime(tgtEntry.mtimeMs)} `
          + `dMtime=${srcEntry.mtimeMs - tgtEntry.mtimeMs}ms srcSize=${srcEntry.size} tgtSize=${tgtEntry.size} `
          + `sameMtime=${srcEntry.mtimeMs === tgtEntry.mtimeMs} sameSize=${srcEntry.size === tgtEntry.size}`);

        // 两端都存在但快照不一致。无论 mtime 是否相等，都先比内容再定方向
        // —— mtime 相等只说明两个后端给了同一个时间戳（MockFS、按提交时间取
        // mtime 的后端都会这样），不代表没人在写。
        const fullPath = resolvePath(this.root, path);
        let srcContent: string;
        let tgtContent: string;
        try {
          srcContent = await this.source.readFile(fullPath, 'utf-8');
          tgtContent = await this.target.readFile(fullPath, 'utf-8');
        } catch (err) {
          log(`[zen-fs-sync] CONTENT READ FAIL ${path}:`, err);
          errors.push({ path, message: err instanceof Error ? err.message : String(err) });
          filesSkipped++;
          continue;
        }

        if (srcContent === tgtContent) {
          if (srcEntry.mtimeMs === tgtEntry.mtimeMs) {
            // 内容一致、mtime 也一致：快照里 size 不同只是编码/换行差异，无需动作。
            filesSkipped++;
            continue;
          }
          // Content identical but mtime differs — normalize mtime to oldest.
          // NOTE: the Gitee Contents API writes a commit at server "now", so the
          // data file's git lastModified will be ~now, NOT oldestMtime. The real
          // mtime is preserved in the sidecar `.${path}.mtime` (content=oldestMtime)
          // and in the in-memory mtimeCache (fromSidecar:true). The next snapshot
          // reads mtime from that sidecar, so the value seen by sync IS oldestMtime.
          const oldestMtime = Math.min(srcEntry.mtimeMs, tgtEntry.mtimeMs);
          const keptOn = srcEntry.mtimeMs <= tgtEntry.mtimeMs ? 'src' : 'tgt';
          logMtime(`[decision] NORMALIZE ${path} sameContent=true src=${fmtMtime(srcEntry.mtimeMs)} `
            + `tgt=${fmtMtime(tgtEntry.mtimeMs)} → ${fmtMtime(oldestMtime)} kept=${keptOn} bytes=${srcContent.length}`);
          await this.normalizeMtimeBoth(path, srcContent, oldestMtime);
          filesSkipped++;
          log(`[zen-fs-sync] MTIME NORMALIZE ${path} → mtime=${oldestMtime} ` +
            `(content identical; src=${srcEntry.mtimeMs} tgt=${tgtEntry.mtimeMs}; ` +
            `kept=oldest(${keptOn}); real mtime stored in sidecar .${path}.mtime)`);
          continue;
        }

        // 内容不同 → 三路判定。基线是「上一轮两端一致时的内容指纹」：
        //   · 两侧都偏离基线 → 真分叉，必须归档（DESIGN §2.4），不能靠 mtime 覆盖；
        //   · 只有一侧偏离 → 另一侧只是落后，用改过的一侧覆盖；
        //   · 没有基线（首轮就不同）→ 保持旧行为：按 mtime 较新者覆盖，
        //     mtime 也相同才判冲突。
        const baseHash = this.baseHashes.get(path);
        const srcSideChanged = baseHash !== undefined && this.hashContent(srcContent) !== baseHash;
        const tgtSideChanged = baseHash !== undefined && this.hashContent(tgtContent) !== baseHash;

        if (srcSideChanged && tgtSideChanged) {
          logMtime(`[decision] DIVERGED ${path} bothSidesChanged=true `
            + `src=${fmtMtime(srcEntry.mtimeMs)} tgt=${fmtMtime(tgtEntry.mtimeMs)} `
            + `srcSize=${srcEntry.size} tgtSize=${tgtEntry.size}`);
          const strategy = await this.recordConflict(path, srcContent, tgtContent, srcEntry, tgtEntry, conflicts);
          filesUpdated++;
          changes.push({
            path,
            type: ChangeType.Modified,
            sourceSnapshot: { ...srcEntry, mtimeMs: Date.now() },
            targetSnapshot: tgtEntry,
          });
          log(`[zen-fs-sync] CONFLICT ${path} resolved=${strategy}`);
          continue;
        }

        const onlyOneSideChanged = baseHash !== undefined && srcSideChanged !== tgtSideChanged;
        if (!onlyOneSideChanged && srcEntry.mtimeMs === tgtEntry.mtimeMs) {
          // mtime 相同、又无法归因到某一侧 → 只能按冲突处理（保守，双方内容都留存）。
          const strategy = await this.recordConflict(path, srcContent, tgtContent, srcEntry, tgtEntry, conflicts);
          filesUpdated++;
          changes.push({ path, type: ChangeType.Modified, sourceSnapshot: { ...srcEntry, mtimeMs: Date.now() }, targetSnapshot: srcEntry });
          log(`[zen-fs-sync] CONFLICT ${path} resolved=${strategy}`);
          continue;
        }

        const newerIsSource = onlyOneSideChanged ? srcSideChanged : srcEntry.mtimeMs > tgtEntry.mtimeMs;
        const fromFs = newerIsSource ? this.source : this.target;
        const toFs = newerIsSource ? this.target : this.source;
        const fromLabel = newerIsSource ? 'source→target' : 'target→source';
        logMtime(`[decision] NEWER_WINS ${path} winner=${newerIsSource ? 'src' : 'tgt'} `
          + `src=${fmtMtime(srcEntry.mtimeMs)} tgt=${fmtMtime(tgtEntry.mtimeMs)} `
          + `dMtime=${srcEntry.mtimeMs - tgtEntry.mtimeMs}ms srcSize=${srcEntry.size} tgtSize=${tgtEntry.size}`);
        try {
          const wrote = await this.copyFile(fromFs, toFs, path);
          if (wrote) {
            filesUpdated++;
            changes.push({ path, type: ChangeType.Modified, sourceSnapshot: newerIsSource ? srcEntry : tgtEntry, targetSnapshot: newerIsSource ? tgtEntry : srcEntry });
            log(`[zen-fs-sync] UPDATE ${fromLabel} ${path} (mtime=${newerIsSource ? srcEntry.mtimeMs : tgtEntry.mtimeMs} > ${newerIsSource ? tgtEntry.mtimeMs : srcEntry.mtimeMs})`);
          } else {
            filesSkipped++;
          }
        } catch (err) {
          log(`[zen-fs-sync] UPDATE FAIL ${fromLabel} ${path}:`, err);
          errors.push({ path, message: err instanceof Error ? err.message : String(err) });
          filesSkipped++;
        }
      }
    }

    const durationMs = Date.now() - startTime;
    log(`[zen-fs-sync] syncBidirectional END pairId=${this.pairId} +${filesCreated}/~${filesUpdated}/-${filesDeleted} ${durationMs}ms`);
    logMtime(`[cycle] END pairId=${this.pairId} compared=${comparedSame + comparedDiff} identical=${comparedSame} `
      + `differing=${comparedDiff} created=${filesCreated} updated=${filesUpdated} deleted=${filesDeleted} skipped=${filesSkipped} ${durationMs}ms`);

    return {
      pairId: this.pairId,
      direction: SyncDirection.BiDirectional,
      timestamp: Date.now(),
      filesCreated,
      filesUpdated,
      filesDeleted,
      filesSkipped,
      conflicts,
      errors,
      changes,
      durationMs,
    };
  }

  // -----------------------------------------------------------------------
  // Helpers
  // -----------------------------------------------------------------------

  /**
   * Build a snapshot for the given FS, using its own createSnapshot() if
   * available, falling back to the generic buildSnapshot() (walkFiles + stat).
   */
  private async getSnapshot(fs: SyncableFS): Promise<Map<string, FileSnapshot> | null> {
    if (fs.createSnapshot) {
      return fs.createSnapshot(this.root, this.options.filter);
    }
    return buildSnapshot(fs, this.root, this.options.filter);
  }

  /**
   * Compare two snapshots for equality (same paths, same size, same mtime).
   * Returns true if they are identical, false otherwise.
   * Undefined prev means "no previous snapshot" → always returns false
   * (i.e., always treat as changed on first comparison).
   */
  private snapshotsEqual(
    prev: Map<string, FileSnapshot> | undefined,
    current: Map<string, FileSnapshot>,
  ): boolean {
    if (!prev) return false;
    if (prev.size !== current.size) return false;
    for (const [path, entry] of current) {
      const prevEntry = prev.get(path);
      if (!prevEntry || prevEntry.mtimeMs !== entry.mtimeMs || prevEntry.size !== entry.size) {
        return false;
      }
    }
    return true;
  }

  /**
   * 上一次「两端内容一致」时内容指纹（相对路径 → hash）。
   *
   * 三路判定的基线：两端内容不同时，只有基线存在、且两侧内容都偏离基线，
   * 才说明两端各自改过（真分叉，DESIGN §2.4 要归档）。
   * 只用 mtime/size 判断不可靠：mtime 会被后端提交时间污染，size 相同而内容
   * 不同的修改会漏判 —— 而漏判的后果是静默覆盖，属于数据丢失。
   */
  private baseHashes = new Map<string, string>();

  /** 内容指纹。128 位 FNV-1a（按字符码），只用于「和基线比是否变过」。 */
  private hashContent(content: string): string {
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    let h3 = 0x9e3779b9;
    let h4 = 0x85ebca6b;
    for (let i = 0; i < content.length; i += 1) {
      const c = content.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193);
      h2 = Math.imul(h2 ^ c, 0x85ebca6b);
      h3 = Math.imul(h3 ^ c, 0xc2b2ae35);
      h4 = Math.imul(h4 ^ c, 0x27d4eb2f);
    }
    const hex = (n: number) => (n >>> 0).toString(16).padStart(8, '0');
    return `${content.length}:${hex(h1)}${hex(h2)}${hex(h3)}${hex(h4)}`;
  }

  /**
   * 登记一次冲突并按策略落盘（两侧写同一个结果）。返回实际使用的策略，
   * 供调用方打日志。冲突内容会随 `ConflictEntry` 交给上层归档。
   */
  private async recordConflict(
    path: string,
    srcContent: string,
    tgtContent: string,
    _srcEntry: FileSnapshot,
    _tgtEntry: FileSnapshot,
    conflicts: ConflictEntry[],
  ): Promise<ConflictStrategy> {
    const resolved = await this.resolver.resolve(
      path, srcContent, tgtContent, this.options.conflictStrategy,
    );
    const conflict: ConflictEntry = {
      path,
      sourceContent: srcContent,
      targetContent: tgtContent,
      resolvedWith: resolved.strategy,
      mergedContent: resolved.strategy === ConflictStrategy.Merge ? resolved.content : undefined,
    };
    conflicts.push(conflict);
    await this.writeFileBoth(path, resolved.content);
    // 冲突必须作为事件抛出去：上层（config）就是靠 `conflict` 事件归档两份内容，
    // 只把条目放进 SyncResult 而不 emit，归档永远不会发生 —— 双方内容就此丢一份。
    this.emit({ type: 'conflict', pairId: this.pairId, timestamp: Date.now(), conflict });
    return resolved.strategy;
  }

  private async copyFile(from: SyncableFS, to: SyncableFS, relPath: string): Promise<boolean> {
    const fullPath = resolvePath(this.root, relPath);
    const dirLabel = to === this.target ? 'source→target' : 'target→source';
    const fromLabel = from === this.source ? 'source' : 'target';
    const srcContent = await from.readFile(fullPath, 'utf-8');
    // Content comparison: skip write if target already has identical content
    try {
      const tgtContent = await to.readFile(fullPath, 'utf-8');
      if (srcContent === tgtContent) {
        logMtime(`[write] SKIP content-identical ${dirLabel} ${relPath} bytes=${srcContent.length}`);
        // 两端已经一致 → 这就是下一轮判「谁改过」的基线。
        this.baseHashes.set(relPath, this.hashContent(srcContent));
        return false; // no write needed
      }
    } catch {
      // target file doesn't exist — proceed with write
    }
    await ensureDir(to, fullPath.substring(0, fullPath.lastIndexOf('/')));
    // Prefer writeFileWithMtime to preserve source file's real mtime.
    // This matters for backends like Gitee/GitHub where the native mtime
    // (commit time) differs from the actual file modification time.
    if (to.writeFileWithMtime) {
      let srcMtimeMs = Date.now();
      let mtimeOrigin = 'now(stat-failed)';
      try {
        const srcStat = await from.stat(fullPath);
        srcMtimeMs = srcStat.mtimeMs;
        mtimeOrigin = `${fromLabel}.stat`;
      } catch {
        // stat failed — fall back to current time
      }
      logMtime(`[write] ${dirLabel} ${relPath} bytes=${srcContent.length} mtime=${fmtMtime(srcMtimeMs)} origin=${mtimeOrigin}`);
      await to.writeFileWithMtime(fullPath, srcContent, srcMtimeMs);
    } else {
      logMtime(`[write] ${dirLabel} ${relPath} bytes=${srcContent.length} mtime=implicit(Date.now) via=writeFile`);
      await to.writeFile(fullPath, srcContent);
    }
    // 写完两端一致 → 登记基线，下一轮才能判出「两端各自改过」。
    this.baseHashes.set(relPath, this.hashContent(srcContent));
    return true; // wrote
  }

  private async writeFileBoth(relPath: string, content: string): Promise<void> {
    const fullPath = resolvePath(this.root, relPath);
    await ensureDir(this.source, fullPath.substring(0, fullPath.lastIndexOf('/')));
    await ensureDir(this.target, fullPath.substring(0, fullPath.lastIndexOf('/')));
    const resolvedMtime = Date.now();
    if (this.source.writeFileWithMtime) {
      await this.source.writeFileWithMtime(fullPath, content, resolvedMtime);
    } else {
      await this.source.writeFile(fullPath, content);
    }
    if (this.target.writeFileWithMtime) {
      await this.target.writeFileWithMtime(fullPath, content, resolvedMtime);
    } else {
      await this.target.writeFile(fullPath, content);
    }
    this.baseHashes.set(relPath, this.hashContent(content));
  }

  /**
   * Write identical content to both sides with the specified mtime.
   *
   * Used when content is identical but mtime differs between source and
   * target — normalizes both sides to the oldest mtime so subsequent sync
   * cycles don't waste I/O re-reading and re-comparing the same files.
   *
   * Only writes to sides that implement writeFileWithMtime. Sides without
   * it cannot have their mtime set externally, so they are left unchanged
   * (writing the same content via plain writeFile would set mtime to
   * Date.now(), making things worse).
   */
  private async normalizeMtimeBoth(relPath: string, content: string, mtimeMs: number): Promise<void> {
    const fullPath = resolvePath(this.root, relPath);
    const sides: string[] = [];
    if (this.source.writeFileWithMtime) {
      await this.source.writeFileWithMtime(fullPath, content, mtimeMs);
      sides.push('source');
    } else {
      sides.push('source:skip(no writeFileWithMtime)');
    }
    if (this.target.writeFileWithMtime) {
      await this.target.writeFileWithMtime(fullPath, content, mtimeMs);
      sides.push('target');
    } else {
      sides.push('target:skip(no writeFileWithMtime)');
    }
    logMtime(`[write] NORMALIZE ${relPath} mtime=${fmtMtime(mtimeMs)} bytes=${content.length} wrote=${sides.join('+')}`);
    this.baseHashes.set(relPath, this.hashContent(content));
  }

  /**
   * 本地变更回调（由实现了 onChange 的后端在 writeFile/unlink 后触发）。
   * 仅做防抖调度，不直接同步。
   */
  private onLocalChange(): void {
    if (this.hookInProgress) return;
    this.scheduleSync();
  }

  /**
   * 远程轮询：检查所有实现了 shouldSync 的端是否有外部变更。
   * 只要任一端返回 true 就触发同步；shouldSync 调用失败则兜底触发同步。
   */
  private async onRemotePoll(): Promise<void> {
    if (this.state === SyncPairState.Syncing) return;

    // 检查所有实现了 shouldSync 的端
    const checks: Promise<boolean>[] = [];
    if (this.source.shouldSync) checks.push(this.source.shouldSync());
    if (this.target.shouldSync) checks.push(this.target.shouldSync());

    if (checks.length === 0) return;

    try {
      const results = await Promise.all(checks);
      // 只要任一端返回 true 就需要同步
      if (!results.some(r => r)) {
        this.lastCheckTime = Date.now();
        return;
      }
    } catch {
      // shouldSync 失败 → 执行同步作为兜底
    }

    this.scheduleSync();
  }

  /**
   * 防抖调度同步：在 debounceMs 内的多次触发只执行一次 sync。
   */
  private scheduleSync(): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      this.sync().catch(() => {});
    }, this.options.debounceMs);
  }

  private async buildInitialSnapshots(): Promise<void> {
    if (this.options.direction === SyncDirection.BiDirectional) {
      const [srcSnap, tgtSnap] = await Promise.all([
        this.getSnapshot(this.source),
        this.getSnapshot(this.target),
      ]);
      // If either side is unreachable, skip initialization (leave undefined).
      // The next sync cycle will try again.
      if (srcSnap === null || tgtSnap === null) {
        log(`buildInitialSnapshots: one side unreachable (null) — skipping init`);
        return;
      }
      // Guard: if unwatch() was called while we were building snapshots,
      // don't cache them. The caller intends to do a fresh sync next.
      if (this.state !== SyncPairState.Watching) {
        log(`buildInitialSnapshots: state changed to ${this.state} during build — discarding snapshots`);
        return;
      }
      // Store separate snapshots for precise change detection
      this.prevSrcSnap = srcSnap;
      this.prevTgtSnap = tgtSnap;
    } else {
      const snap = await this.getSnapshot(this.source);
      // Guard: same as above
      if (this.state !== SyncPairState.Watching) {
        log(`buildInitialSnapshots: state changed to ${this.state} during build — discarding snapshots`);
        return;
      }
      if (snap !== null) {
        this.prevSrcSnap = snap;
      } else {
        log(`buildInitialSnapshots: source unreachable (null) — skipping init`);
      }
    }
  }
}
