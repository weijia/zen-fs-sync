"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/index.ts
var index_exports = {};
__export(index_exports, {
  ChangeType: () => ChangeType,
  ConflictStrategy: () => ConflictStrategy,
  DefaultConflictResolver: () => DefaultConflictResolver,
  FullDetector: () => FullDetector,
  IncrementalDetector: () => IncrementalDetector,
  SyncDirection: () => SyncDirection,
  SyncPair: () => SyncPair,
  SyncPairState: () => SyncPairState,
  ZenFSSync: () => ZenFSSync,
  createLogger: () => createLogger,
  isDebugEnabled: () => isDebugEnabled,
  isDirectory: () => isDirectory,
  isFile: () => isFile,
  setDebug: () => setDebug
});
module.exports = __toCommonJS(index_exports);

// src/types.ts
function isDirectory(stat) {
  return stat.mode !== void 0 && (stat.mode & 16384) === 16384;
}
function isFile(stat) {
  return stat.mode !== void 0 && (stat.mode & 32768) === 32768;
}
var ChangeType = /* @__PURE__ */ ((ChangeType2) => {
  ChangeType2["Created"] = "created";
  ChangeType2["Modified"] = "modified";
  ChangeType2["Deleted"] = "deleted";
  return ChangeType2;
})(ChangeType || {});
var ConflictStrategy = /* @__PURE__ */ ((ConflictStrategy2) => {
  ConflictStrategy2["SourceWins"] = "source-wins";
  ConflictStrategy2["TargetWins"] = "target-wins";
  ConflictStrategy2["Merge"] = "merge";
  return ConflictStrategy2;
})(ConflictStrategy || {});
var SyncDirection = /* @__PURE__ */ ((SyncDirection2) => {
  SyncDirection2["OneWay"] = "one-way";
  SyncDirection2["BiDirectional"] = "bi-directional";
  return SyncDirection2;
})(SyncDirection || {});
var SyncPairState = /* @__PURE__ */ ((SyncPairState3) => {
  SyncPairState3["Idle"] = "idle";
  SyncPairState3["Syncing"] = "syncing";
  SyncPairState3["Watching"] = "watching";
  SyncPairState3["Paused"] = "paused";
  SyncPairState3["Disposed"] = "disposed";
  return SyncPairState3;
})(SyncPairState || {});

// src/logger.ts
var import_localstorage_logger = require("@richard432/localstorage-logger");
var MODULE_PREFIX = "zen-fs-sync";
function createLogger(tag) {
  const logger = (0, import_localstorage_logger.createLogger)(`${MODULE_PREFIX}:${tag}`);
  return (...args) => logger.log(...args);
}
function setDebug(value) {
  if (typeof value === "string") {
    const tags = value.split(",").map((s) => s.trim()).filter(Boolean);
    for (const tag of tags) {
      (0, import_localstorage_logger.setDebugEnabled)(`${MODULE_PREFIX}:${tag}`, true);
    }
  } else {
    (0, import_localstorage_logger.setDebugEnabled)(`${MODULE_PREFIX}:sync`, value);
    (0, import_localstorage_logger.setDebugEnabled)(`${MODULE_PREFIX}:detector`, value);
    (0, import_localstorage_logger.setDebugEnabled)(`${MODULE_PREFIX}:strategy`, value);
    (0, import_localstorage_logger.setDebugEnabled)(`${MODULE_PREFIX}:mtime`, value);
  }
}
function isDebugEnabled() {
  return (0, import_localstorage_logger.isDebugEnabled)(`${MODULE_PREFIX}:sync`);
}

// src/utils.ts
var log = createLogger("detector");
function normalizePath(p) {
  let s = p.replace(/\\/g, "/");
  if (s.length > 1 && s.endsWith("/")) {
    s = s.slice(0, -1);
  }
  return s;
}
function resolvePath(root, relative) {
  const r = normalizePath(root);
  const rel = relative.startsWith("/") ? relative.slice(1) : relative;
  if (!rel) return r;
  const joined = r === "/" ? `/${rel}` : `${r}/${rel}`;
  return normalizePath(joined);
}
function isPathAllowed(path, filter) {
  if (!filter) return true;
  const normalized = normalizePath(path);
  if (filter.excludePrefixes?.length) {
    for (const prefix of filter.excludePrefixes) {
      if (normalized.startsWith(normalizePath(prefix))) return false;
    }
  }
  if (filter.includePrefixes?.length) {
    let matched = false;
    for (const prefix of filter.includePrefixes) {
      if (normalized.startsWith(normalizePath(prefix))) {
        matched = true;
        break;
      }
    }
    if (!matched) return false;
  }
  if (filter.includeGlobs?.length) {
    const fileName = normalized.split("/").pop();
    const globMatched = filter.includeGlobs.some(
      (g) => simpleGlobMatch(fileName, g)
    );
    if (!globMatched) return false;
  }
  return true;
}
function simpleGlobMatch(str, pattern) {
  const regex = new RegExp(
    "^" + pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$"
  );
  return regex.test(str);
}
function describeFs(fs) {
  if (fs.backendName) return fs.backendName;
  const ctorName = fs.constructor?.name;
  return ctorName && ctorName !== "Object" ? ctorName : "unknown";
}
async function walkFiles(fs, root, filter) {
  const results = [];
  const normalizedRoot = normalizePath(root);
  async function visit(dir) {
    let entries;
    try {
      entries = await fs.readdir(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry === ".zenfs-sync") continue;
      const fullPath = resolvePath(dir, entry);
      let relPath = fullPath.slice(normalizedRoot.length) || "/";
      if (!relPath.startsWith("/")) relPath = "/" + relPath;
      let stat;
      try {
        stat = await fs.stat(fullPath);
      } catch {
        continue;
      }
      if (isDirectory(stat)) {
        await visit(fullPath);
      } else if (isFile(stat)) {
        if (!isPathAllowed(relPath, filter)) continue;
        if (relPath.endsWith(".mtime")) {
          console.warn(
            `[zen-fs-sync] mtime sidecar leaked from backend "${describeFs(fs)}" - its readdir()/createSnapshot() must filter sidecars; skipping ${fullPath} (rel ${relPath})`
          );
          continue;
        }
        if (relPath === "/.keep" || relPath.endsWith("/.keep")) {
          console.warn(
            `[zen-fs-sync] '.keep' placeholder leaked from backend "${describeFs(fs)}" - its readdir() must filter the internal placeholder; skipping ${fullPath} (rel ${relPath})`
          );
          continue;
        }
        results.push(relPath);
      }
    }
  }
  await visit(normalizedRoot);
  return results;
}
async function buildSnapshot(fs, root, filter) {
  const normalizedRoot = normalizePath(root);
  const fsName = fs.backendName || "unknown";
  try {
    await fs.readdir(normalizedRoot);
  } catch (err) {
    const e = err;
    if (e && (e.name === "DirectoryNotFoundError" || e.code === "ENOENT")) {
      log(`buildSnapshot(${fsName}): root missing, treating as empty`);
      return /* @__PURE__ */ new Map();
    }
    log(`buildSnapshot(${fsName}): unreachable, returning null`);
    return null;
  }
  const files = await walkFiles(fs, root, filter);
  const snapshot = /* @__PURE__ */ new Map();
  for (const relPath of files) {
    const fullPath = resolvePath(normalizedRoot, relPath);
    try {
      const stat = await fs.stat(fullPath);
      snapshot.set(relPath, {
        path: relPath,
        size: stat.size,
        mtimeMs: stat.mtimeMs
      });
    } catch {
    }
  }
  return snapshot;
}
async function ensureDir(fs, dirPath) {
  const normalized = normalizePath(dirPath);
  const parts = normalized.split("/").filter(Boolean);
  let current = "";
  for (const part of parts) {
    current += `/${part}`;
    const exists = await fs.exists(current);
    if (!exists) {
      await fs.mkdir(current, { recursive: true });
    }
  }
}
var counter = 0;
function generatePairId() {
  counter++;
  return `sync-${Date.now().toString(36)}-${counter.toString(36)}`;
}
function deepMergeJSON(target, source) {
  if (source === void 0 || source === null) return target;
  if (target === void 0 || target === null) return source;
  if (typeof source !== "object" || typeof target !== "object") return source;
  if (Array.isArray(source) || Array.isArray(target)) return source;
  const result = { ...target };
  for (const key of Object.keys(source)) {
    const sv = source[key];
    const tv = target[key];
    result[key] = deepMergeJSON(tv, sv);
  }
  return result;
}
function tryParseJSON(text) {
  try {
    return JSON.parse(text);
  } catch {
    return void 0;
  }
}
function isJsonPath(path) {
  return path.endsWith(".json");
}
function diffSnapshots(source, target) {
  if (source === null || target === null) {
    log(`diffSnapshots: one side is null (unreachable) \u2014 skipping to prevent false deletions`);
    return [];
  }
  const changes = [];
  for (const [path, snap] of source) {
    if (!target.has(path)) {
      changes.push({ path, type: "created" /* Created */, sourceSnapshot: snap });
    } else {
      const targetSnap = target.get(path);
      if (snap.mtimeMs !== targetSnap.mtimeMs || snap.size !== targetSnap.size) {
        changes.push({
          path,
          type: "modified" /* Modified */,
          sourceSnapshot: snap,
          targetSnapshot: targetSnap
        });
      }
    }
  }
  for (const [path, snap] of target) {
    if (!source.has(path)) {
      changes.push({ path, type: "deleted" /* Deleted */, targetSnapshot: snap });
    }
  }
  return changes;
}

// src/detector/incremental.ts
var log2 = createLogger("detector");
var IncrementalDetector = class {
  async detect(source, target, root, prevSnapshots, filter) {
    if (!prevSnapshots || prevSnapshots.size === 0) {
      log2(`[FULL] no prevSnapshots, scanning source + target (root=${root})`);
      const currentSnap = await buildSnapshot(source, root, filter);
      const targetSnap = await buildSnapshot(target, root, filter);
      if (currentSnap === null || targetSnap === null) {
        log2(`[FULL] one side unreachable (null) \u2014 skipping sync cycle`);
        return [];
      }
      log2(`[FULL] source files: ${currentSnap.size}, target files: ${targetSnap.size}`);
      const changes2 = diffSnapshots(currentSnap, targetSnap);
      log2(`[FULL] detected ${changes2.length} changes:`, changes2.map((c) => `${c.type}:${c.path}`));
      return changes2;
    }
    log2(`[INCREMENTAL] scanning source vs prevSnapshots (${prevSnapshots.size} entries, root=${root})`);
    const currentSourceSnap = await buildSnapshot(source, root, filter);
    if (currentSourceSnap === null) {
      log2(`[INCREMENTAL] source unreachable (null) \u2014 skipping sync cycle`);
      return [];
    }
    log2(`[INCREMENTAL] current source files: ${currentSourceSnap.size}`);
    const changes = diffSnapshots(currentSourceSnap, prevSnapshots);
    log2(`[INCREMENTAL] detected ${changes.length} changes:`, changes.map((c) => `${c.type}:${c.path}`));
    return changes;
  }
};

// src/strategy/default.ts
var DefaultConflictResolver = class {
  async resolve(path, sourceContent, targetContent, strategy) {
    switch (strategy) {
      case "source-wins" /* SourceWins */:
        return { content: sourceContent, strategy };
      case "target-wins" /* TargetWins */:
        return { content: targetContent, strategy };
      case "merge" /* Merge */: {
        if (!isJsonPath(path)) {
          return { content: sourceContent, strategy: "source-wins" /* SourceWins */ };
        }
        const sourceJSON = tryParseJSON(sourceContent);
        const targetJSON = tryParseJSON(targetContent);
        if (sourceJSON === void 0 || targetJSON === void 0) {
          return { content: sourceContent, strategy: "source-wins" /* SourceWins */ };
        }
        const merged = deepMergeJSON(targetJSON, sourceJSON);
        return {
          content: JSON.stringify(merged, null, 2),
          strategy
        };
      }
      default:
        return { content: sourceContent, strategy: "source-wins" /* SourceWins */ };
    }
  }
};

// src/sync-pair.ts
var log3 = createLogger("sync");
var logMtime = createLogger("mtime");
function fmtMtime(ms) {
  return Number.isFinite(ms) ? `${ms}@${new Date(ms).toISOString()}` : String(ms);
}
var SyncPair = class {
  constructor(source, target, options = {}, syncRoot = "/") {
    this.syncRoot = syncRoot;
    this.pairId = generatePairId();
    this.source = source;
    this.target = target;
    this.root = normalizePath(syncRoot);
    this.options = {
      direction: options.direction ?? "one-way" /* OneWay */,
      conflictStrategy: options.conflictStrategy ?? "source-wins" /* SourceWins */,
      debounceMs: options.debounceMs ?? 300,
      pollIntervalMs: options.pollIntervalMs ?? 30 * 60 * 1e3,
      // 30 min
      filter: options.filter,
      preSyncHook: options.preSyncHook,
      postSyncHook: options.postSyncHook
    };
    this.detector = new IncrementalDetector();
    this.resolver = new DefaultConflictResolver();
    log3(`pair ${this.pairId} created: root=${this.root} dir=${this.options.direction} source=${source.backendName || "?"} target=${target.backendName || "?"}`);
  }
  syncRoot;
  pairId;
  source;
  target;
  root;
  options;
  detector;
  resolver;
  state = "idle" /* Idle */;
  lastResult;
  lastError;
  lastCheckTime;
  totalSyncs = 0;
  // 轮询定时器列表（远程 shouldSync 轮询，或两端都不支持变更检测时的兜底轮询）
  pollTimers = [];
  debounceTimer;
  listeners = /* @__PURE__ */ new Map();
  // Separate source/target snapshots for precise change detection.
  // Replaces the previous merged sourceSnapshots which lost file-location info.
  prevSrcSnap;
  prevTgtSnap;
  /**
   * Set to true while preSyncHook / postSyncHook are running.
   * Write operations inside hooks (e.g. updateTombstoneConfirmations)
   * would otherwise trigger onChange → scheduleSync → sync → postSyncHook,
   * creating an infinite loop.
   */
  hookInProgress = false;
  // -----------------------------------------------------------------------
  // 手动同步
  // -----------------------------------------------------------------------
  /**
   * 执行一次同步。
   */
  async sync() {
    if (this.state === "disposed" /* Disposed */) {
      throw new Error(`SyncPair ${this.pairId} has been disposed`);
    }
    if (this.state === "syncing" /* Syncing */) {
      return this.lastResult;
    }
    const startTime = Date.now();
    this.state = "syncing" /* Syncing */;
    this.lastCheckTime = Date.now();
    this.emit({ type: "sync:start", pairId: this.pairId, timestamp: Date.now() });
    try {
      let result;
      if (this.options.preSyncHook) {
        this.hookInProgress = true;
        try {
          await this.options.preSyncHook();
        } catch (err) {
          log3(`[zen-fs-sync] preSyncHook error pairId=${this.pairId}`, err);
        } finally {
          this.hookInProgress = false;
        }
      }
      if (this.options.direction === "bi-directional" /* BiDirectional */) {
        result = await this.syncBidirectional();
      } else {
        result = await this.syncOneWay(this.source, this.target, "source\u2192target");
      }
      if (this.options.postSyncHook) {
        this.hookInProgress = true;
        try {
          await this.options.postSyncHook();
        } catch (err) {
          log3(`[zen-fs-sync] postSyncHook error pairId=${this.pairId}`, err);
        } finally {
          this.hookInProgress = false;
        }
      }
      result.durationMs = Date.now() - startTime;
      this.lastResult = result;
      if (result.errors && result.errors.length > 0) {
        const first = result.errors[0];
        const where = first.path ? `${first.path}: ` : "";
        this.lastError = { message: where + first.message, timestamp: result.timestamp };
      } else if (this.lastError) {
        this.lastError = void 0;
      }
      this.totalSyncs++;
      this.state = this.pollTimers.length > 0 ? "watching" /* Watching */ : "idle" /* Idle */;
      const hasActivity = result.filesCreated > 0 || result.filesUpdated > 0 || result.filesDeleted > 0 || result.conflicts.length > 0;
      if (hasActivity) {
        log3(`[zen-fs-sync] sync pairId=${this.pairId} +${result.filesCreated}/~${result.filesUpdated}/-${result.filesDeleted} skip:${result.filesSkipped} conflicts:${result.conflicts.length} ${result.durationMs}ms`);
      }
      this.emit({
        type: "sync:end",
        pairId: this.pairId,
        timestamp: Date.now(),
        result
      });
      return result;
    } catch (error) {
      this.state = this.pollTimers.length > 0 ? "watching" /* Watching */ : "idle" /* Idle */;
      this.lastError = { message: error instanceof Error ? error.message : String(error), timestamp: Date.now() };
      log3(`[zen-fs-sync] sync ERROR pairId=${this.pairId}`, error);
      this.emit({
        type: "sync:error",
        pairId: this.pairId,
        timestamp: Date.now(),
        error: error instanceof Error ? error : new Error(String(error))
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
  watch() {
    if (this.state === "disposed" /* Disposed */) {
      throw new Error(`SyncPair ${this.pairId} has been disposed`);
    }
    if (this.state === "watching" /* Watching */ || this.pollTimers.length > 0) return;
    this.state = "watching" /* Watching */;
    log3(`watch:start ${this.pairId}`);
    this.emit({ type: "watch:start", pairId: this.pairId, timestamp: Date.now() });
    this.source.onChange?.(() => this.onLocalChange());
    this.target.onChange?.(() => this.onLocalChange());
    this.buildInitialSnapshots().then(() => {
      const intervalMs = this.options.pollIntervalMs;
      const timers = [];
      if (this.source.shouldSync) {
        timers.push(setInterval(() => this.onRemotePoll(), intervalMs));
      }
      if (this.target.shouldSync) {
        timers.push(setInterval(() => this.onRemotePoll(), intervalMs));
      }
      if (timers.length === 0 && !this.source.onChange && !this.target.onChange) {
        timers.push(setInterval(() => this.onLocalChange(), intervalMs));
      }
      this.pollTimers = timers;
      log3(
        `watch:start ${this.pairId} interval=${intervalMs}ms onChange=[src=${!!this.source.onChange}, tgt=${!!this.target.onChange}] shouldSync=[src=${!!this.source.shouldSync}, tgt=${!!this.target.shouldSync}]`
      );
    }).catch((err) => {
      log3(`watch:init-snapshots failed ${this.pairId}`, err);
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
  unwatch() {
    for (const timer of this.pollTimers) {
      clearInterval(timer);
    }
    this.pollTimers = [];
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = void 0;
    }
    this.prevSrcSnap = void 0;
    this.prevTgtSnap = void 0;
    if (this.state === "watching" /* Watching */) {
      this.state = "idle" /* Idle */;
      log3(`watch:stop ${this.pairId}`);
      this.emit({ type: "watch:stop", pairId: this.pairId, timestamp: Date.now() });
    } else {
      this.state = "idle" /* Idle */;
    }
  }
  // -----------------------------------------------------------------------
  // 状态查询
  // -----------------------------------------------------------------------
  getStatus() {
    return {
      pairId: this.pairId,
      sourceName: this.source.backendName,
      targetName: this.target.backendName,
      state: this.state,
      lastResult: this.lastResult,
      lastCheckTime: this.lastCheckTime,
      lastError: this.lastError,
      // 是否正在 watch：有轮询定时器或处于 Watching 状态
      watching: this.pollTimers.length > 0 || this.state === "watching" /* Watching */,
      totalSyncs: this.totalSyncs
    };
  }
  // -----------------------------------------------------------------------
  // 生命周期
  // -----------------------------------------------------------------------
  /**
   * 销毁同步对，停止 watch 并释放资源。
   */
  dispose() {
    this.unwatch();
    this.state = "disposed" /* Disposed */;
    this.listeners.clear();
    this.prevSrcSnap = void 0;
    this.prevTgtSnap = void 0;
    log3(`disposed ${this.pairId}`);
  }
  // -----------------------------------------------------------------------
  // 事件
  // -----------------------------------------------------------------------
  on(event, handler) {
    if (!this.listeners.has(event)) {
      this.listeners.set(event, /* @__PURE__ */ new Set());
    }
    this.listeners.get(event).add(handler);
  }
  off(event, handler) {
    this.listeners.get(event)?.delete(handler);
  }
  emit(event) {
    const handlers = this.listeners.get(event.type);
    if (handlers) {
      for (const h of handlers) {
        try {
          h(event);
        } catch {
        }
      }
    }
  }
  // -----------------------------------------------------------------------
  // 内部实现
  // -----------------------------------------------------------------------
  async syncOneWay(src, tgt, directionLabel) {
    const changes = await this.detector.detect(
      src,
      tgt,
      this.root,
      this.prevSrcSnap,
      this.options.filter
    );
    if (changes.length > 0) {
      log3(`[zen-fs-sync] syncOneWay START direction=${directionLabel} changes=${changes.length}`);
    }
    const newSnap = await this.getSnapshot(src);
    if (newSnap !== null) {
      this.prevSrcSnap = newSnap;
    }
    let filesCreated = 0;
    let filesUpdated = 0;
    let filesDeleted = 0;
    let filesSkipped = 0;
    const conflicts = [];
    const errors = [];
    for (const change of changes) {
      const srcPath = resolvePath(this.root, change.path);
      const tgtPath = resolvePath(this.root, change.path);
      switch (change.type) {
        case "created" /* Created */:
        case "modified" /* Modified */: {
          const isCreated = change.type === "created" /* Created */;
          if (change.type === "modified" /* Modified */) {
            const srcContent = await src.readFile(srcPath, "utf-8");
            const tgtContent = await tgt.readFile(tgtPath, "utf-8");
            if (srcContent !== tgtContent) {
              const resolved = await this.resolver.resolve(
                change.path,
                srcContent,
                tgtContent,
                this.options.conflictStrategy
              );
              const conflict = {
                path: change.path,
                sourceContent: srcContent,
                targetContent: tgtContent,
                resolvedWith: resolved.strategy,
                mergedContent: resolved.strategy === "merge" /* Merge */ ? resolved.content : void 0
              };
              conflicts.push(conflict);
              this.emit({
                type: "conflict",
                pairId: this.pairId,
                timestamp: Date.now(),
                conflict
              });
              if (isCreated) filesCreated++;
              else filesUpdated++;
              await ensureDir(tgt, tgtPath.substring(0, tgtPath.lastIndexOf("/")));
              await tgt.writeFile(tgtPath, resolved.content);
              continue;
            }
          }
          try {
            const srcContent = await src.readFile(srcPath, "utf-8");
            try {
              const tgtContent = await tgt.readFile(tgtPath, "utf-8");
              if (srcContent === tgtContent) {
                log3(`[zen-fs-sync] WRITE SKIP (content identical) ${change.path}`);
                filesSkipped++;
                break;
              }
            } catch {
            }
            log3(`[zen-fs-sync] WRITE ${change.type} [${directionLabel}] ${srcPath} \u2192 ${tgtPath} (${srcContent.length} chars)`);
            await ensureDir(tgt, tgtPath.substring(0, tgtPath.lastIndexOf("/")));
            await tgt.writeFile(tgtPath, srcContent);
            if (isCreated) filesCreated++;
            else filesUpdated++;
          } catch (err) {
            log3(`[zen-fs-sync] WRITE FAIL ${change.type} [${directionLabel}] ${srcPath} \u2192 ${tgtPath}:`, err);
            errors.push({ path: change.path, message: err instanceof Error ? err.message : String(err) });
            filesSkipped++;
          }
          break;
        }
        case "deleted" /* Deleted */: {
          try {
            log3(`[zen-fs-sync] DELETE [${directionLabel}] ${tgtPath}`);
            log3(`[SYNC-TRACE] oneway DELETE \u2192 tgt.unlink(${tgtPath}) \u2014 NO exists() check before unlink`);
            await tgt.unlink(tgtPath);
            filesDeleted++;
          } catch (err) {
            log3(`[zen-fs-sync] DELETE SKIP [${directionLabel}] ${tgtPath}:`, err);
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
      durationMs: 0
      // 由 sync() 方法填充
    };
  }
  async syncBidirectional() {
    const startTime = Date.now();
    const [srcSnap, tgtSnap] = await Promise.all([
      this.getSnapshot(this.source),
      this.getSnapshot(this.target)
    ]);
    if (srcSnap === null || tgtSnap === null) {
      log3(`[zen-fs-sync] syncBidirectional SKIP (one side unreachable)`);
      return {
        pairId: this.pairId,
        direction: "bi-directional" /* BiDirectional */,
        timestamp: Date.now(),
        filesCreated: 0,
        filesUpdated: 0,
        filesDeleted: 0,
        filesSkipped: 0,
        conflicts: [],
        changes: [],
        durationMs: Date.now() - startTime
      };
    }
    const srcChanged = !this.snapshotsEqual(this.prevSrcSnap, srcSnap);
    const tgtChanged = !this.snapshotsEqual(this.prevTgtSnap, tgtSnap);
    if (!srcChanged && !tgtChanged && this.prevSrcSnap && this.prevTgtSnap) {
      const durationMs2 = Date.now() - startTime;
      return {
        pairId: this.pairId,
        direction: "bi-directional" /* BiDirectional */,
        timestamp: Date.now(),
        filesCreated: 0,
        filesUpdated: 0,
        filesDeleted: 0,
        filesSkipped: 0,
        conflicts: [],
        changes: [],
        durationMs: durationMs2
      };
    }
    const oldPrevSrcSnap = this.prevSrcSnap;
    const oldPrevTgtSnap = this.prevTgtSnap;
    this.prevSrcSnap = srcSnap;
    this.prevTgtSnap = tgtSnap;
    const srcPaths = Array.from(srcSnap.keys()).sort();
    const tgtPaths = Array.from(tgtSnap.keys()).sort();
    log3(`[zen-fs-sync] syncBidirectional comparing source=${srcPaths.length} target=${tgtPaths.length}`);
    let filesCreated = 0;
    let filesUpdated = 0;
    let filesDeleted = 0;
    let filesSkipped = 0;
    let comparedSame = 0;
    let comparedDiff = 0;
    const conflicts = [];
    const changes = [];
    const errors = [];
    const allPaths = /* @__PURE__ */ new Set([...srcSnap.keys(), ...tgtSnap.keys()]);
    for (const path of allPaths) {
      const srcEntry = srcSnap.get(path);
      const tgtEntry = tgtSnap.get(path);
      if (!srcEntry && tgtEntry) {
        if (oldPrevSrcSnap?.has(path)) {
          try {
            const fullPath = resolvePath(this.root, path);
            log3(`[zen-fs-sync] DELETE (src deleted) target ${path}`);
            log3(`[SYNC-TRACE] bidirectional DELETE (src deleted) \u2192 target.unlink(${fullPath}) \u2014 NO exists() check before unlink`);
            await this.target.unlink(fullPath);
            this.baseHashes.delete(path);
            filesDeleted++;
            changes.push({ path, type: "deleted" /* Deleted */, targetSnapshot: tgtEntry });
          } catch (err) {
            log3(`[zen-fs-sync] DELETE SKIP (src deleted) target ${path}:`, err);
            errors.push({ path, message: err instanceof Error ? err.message : String(err) });
            filesSkipped++;
          }
        } else {
          try {
            const wrote = await this.copyFile(this.target, this.source, path);
            if (wrote) {
              filesCreated++;
              changes.push({ path, type: "created" /* Created */, sourceSnapshot: tgtEntry });
              log3(`[zen-fs-sync] COPY target\u2192source ${path}`);
            } else {
              filesSkipped++;
            }
          } catch (err) {
            log3(`[zen-fs-sync] COPY FAIL target\u2192source ${path}:`, err);
            errors.push({ path, message: err instanceof Error ? err.message : String(err) });
            filesSkipped++;
          }
        }
      } else if (srcEntry && !tgtEntry) {
        if (oldPrevTgtSnap?.has(path)) {
          try {
            const fullPath = resolvePath(this.root, path);
            log3(`[zen-fs-sync] DELETE (tgt deleted) source ${path}`);
            log3(`[SYNC-TRACE] bidirectional DELETE (tgt deleted) \u2192 source.unlink(${fullPath}) \u2014 NO exists() check before unlink`);
            await this.source.unlink(fullPath);
            this.baseHashes.delete(path);
            filesDeleted++;
            changes.push({ path, type: "deleted" /* Deleted */, sourceSnapshot: srcEntry });
          } catch (err) {
            log3(`[zen-fs-sync] DELETE SKIP (tgt deleted) source ${path}:`, err);
            errors.push({ path, message: err instanceof Error ? err.message : String(err) });
            filesSkipped++;
          }
        } else {
          try {
            const wrote = await this.copyFile(this.source, this.target, path);
            if (wrote) {
              filesCreated++;
              changes.push({ path, type: "created" /* Created */, sourceSnapshot: srcEntry });
              log3(`[zen-fs-sync] COPY source\u2192target ${path}`);
            } else {
              filesSkipped++;
            }
          } catch (err) {
            log3(`[zen-fs-sync] COPY FAIL source\u2192target ${path}:`, err);
            errors.push({ path, message: err instanceof Error ? err.message : String(err) });
            filesSkipped++;
          }
        }
      } else if (srcEntry && tgtEntry) {
        if (srcEntry.mtimeMs === tgtEntry.mtimeMs && srcEntry.size === tgtEntry.size) {
          comparedSame++;
          continue;
        }
        comparedDiff++;
        logMtime(`[compare] ${path} src=${fmtMtime(srcEntry.mtimeMs)} tgt=${fmtMtime(tgtEntry.mtimeMs)} dMtime=${srcEntry.mtimeMs - tgtEntry.mtimeMs}ms srcSize=${srcEntry.size} tgtSize=${tgtEntry.size} sameMtime=${srcEntry.mtimeMs === tgtEntry.mtimeMs} sameSize=${srcEntry.size === tgtEntry.size}`);
        const fullPath = resolvePath(this.root, path);
        let srcContent;
        let tgtContent;
        try {
          srcContent = await this.source.readFile(fullPath, "utf-8");
          tgtContent = await this.target.readFile(fullPath, "utf-8");
        } catch (err) {
          log3(`[zen-fs-sync] CONTENT READ FAIL ${path}:`, err);
          errors.push({ path, message: err instanceof Error ? err.message : String(err) });
          filesSkipped++;
          continue;
        }
        if (srcContent === tgtContent) {
          if (srcEntry.mtimeMs === tgtEntry.mtimeMs) {
            filesSkipped++;
            continue;
          }
          const oldestMtime = Math.min(srcEntry.mtimeMs, tgtEntry.mtimeMs);
          const keptOn = srcEntry.mtimeMs <= tgtEntry.mtimeMs ? "src" : "tgt";
          logMtime(`[decision] NORMALIZE ${path} sameContent=true src=${fmtMtime(srcEntry.mtimeMs)} tgt=${fmtMtime(tgtEntry.mtimeMs)} \u2192 ${fmtMtime(oldestMtime)} kept=${keptOn} bytes=${srcContent.length}`);
          await this.normalizeMtimeBoth(path, srcContent, oldestMtime);
          filesSkipped++;
          log3(`[zen-fs-sync] MTIME NORMALIZE ${path} \u2192 mtime=${oldestMtime} (content identical; src=${srcEntry.mtimeMs} tgt=${tgtEntry.mtimeMs}; kept=oldest(${keptOn}); real mtime stored in sidecar .${path}.mtime)`);
          continue;
        }
        const baseHash = this.baseHashes.get(path);
        const srcSideChanged = baseHash !== void 0 && this.hashContent(srcContent) !== baseHash;
        const tgtSideChanged = baseHash !== void 0 && this.hashContent(tgtContent) !== baseHash;
        if (srcSideChanged && tgtSideChanged) {
          logMtime(`[decision] DIVERGED ${path} bothSidesChanged=true src=${fmtMtime(srcEntry.mtimeMs)} tgt=${fmtMtime(tgtEntry.mtimeMs)} srcSize=${srcEntry.size} tgtSize=${tgtEntry.size}`);
          const strategy = await this.recordConflict(path, srcContent, tgtContent, srcEntry, tgtEntry, conflicts);
          filesUpdated++;
          changes.push({
            path,
            type: "modified" /* Modified */,
            sourceSnapshot: { ...srcEntry, mtimeMs: Date.now() },
            targetSnapshot: tgtEntry
          });
          log3(`[zen-fs-sync] CONFLICT ${path} resolved=${strategy}`);
          continue;
        }
        const onlyOneSideChanged = baseHash !== void 0 && srcSideChanged !== tgtSideChanged;
        if (!onlyOneSideChanged && srcEntry.mtimeMs === tgtEntry.mtimeMs) {
          const strategy = await this.recordConflict(path, srcContent, tgtContent, srcEntry, tgtEntry, conflicts);
          filesUpdated++;
          changes.push({ path, type: "modified" /* Modified */, sourceSnapshot: { ...srcEntry, mtimeMs: Date.now() }, targetSnapshot: srcEntry });
          log3(`[zen-fs-sync] CONFLICT ${path} resolved=${strategy}`);
          continue;
        }
        const newerIsSource = onlyOneSideChanged ? srcSideChanged : srcEntry.mtimeMs > tgtEntry.mtimeMs;
        const fromFs = newerIsSource ? this.source : this.target;
        const toFs = newerIsSource ? this.target : this.source;
        const fromLabel = newerIsSource ? "source\u2192target" : "target\u2192source";
        logMtime(`[decision] NEWER_WINS ${path} winner=${newerIsSource ? "src" : "tgt"} src=${fmtMtime(srcEntry.mtimeMs)} tgt=${fmtMtime(tgtEntry.mtimeMs)} dMtime=${srcEntry.mtimeMs - tgtEntry.mtimeMs}ms srcSize=${srcEntry.size} tgtSize=${tgtEntry.size}`);
        try {
          const wrote = await this.copyFile(fromFs, toFs, path);
          if (wrote) {
            filesUpdated++;
            changes.push({ path, type: "modified" /* Modified */, sourceSnapshot: newerIsSource ? srcEntry : tgtEntry, targetSnapshot: newerIsSource ? tgtEntry : srcEntry });
            log3(`[zen-fs-sync] UPDATE ${fromLabel} ${path} (mtime=${newerIsSource ? srcEntry.mtimeMs : tgtEntry.mtimeMs} > ${newerIsSource ? tgtEntry.mtimeMs : srcEntry.mtimeMs})`);
          } else {
            filesSkipped++;
          }
        } catch (err) {
          log3(`[zen-fs-sync] UPDATE FAIL ${fromLabel} ${path}:`, err);
          errors.push({ path, message: err instanceof Error ? err.message : String(err) });
          filesSkipped++;
        }
      }
    }
    const durationMs = Date.now() - startTime;
    log3(`[zen-fs-sync] syncBidirectional END pairId=${this.pairId} +${filesCreated}/~${filesUpdated}/-${filesDeleted} ${durationMs}ms`);
    logMtime(`[cycle] END pairId=${this.pairId} compared=${comparedSame + comparedDiff} identical=${comparedSame} differing=${comparedDiff} created=${filesCreated} updated=${filesUpdated} deleted=${filesDeleted} skipped=${filesSkipped} ${durationMs}ms`);
    return {
      pairId: this.pairId,
      direction: "bi-directional" /* BiDirectional */,
      timestamp: Date.now(),
      filesCreated,
      filesUpdated,
      filesDeleted,
      filesSkipped,
      conflicts,
      errors,
      changes,
      durationMs
    };
  }
  // -----------------------------------------------------------------------
  // Helpers
  // -----------------------------------------------------------------------
  /**
   * Build a snapshot for the given FS, using its own createSnapshot() if
   * available, falling back to the generic buildSnapshot() (walkFiles + stat).
   */
  async getSnapshot(fs) {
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
  snapshotsEqual(prev, current) {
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
  baseHashes = /* @__PURE__ */ new Map();
  /** 内容指纹。128 位 FNV-1a（按字符码），只用于「和基线比是否变过」。 */
  hashContent(content) {
    let h1 = 2166136261;
    let h2 = 16777619;
    let h3 = 2654435769;
    let h4 = 2246822507;
    for (let i = 0; i < content.length; i += 1) {
      const c = content.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 16777619);
      h2 = Math.imul(h2 ^ c, 2246822507);
      h3 = Math.imul(h3 ^ c, 3266489909);
      h4 = Math.imul(h4 ^ c, 668265263);
    }
    const hex = (n) => (n >>> 0).toString(16).padStart(8, "0");
    return `${content.length}:${hex(h1)}${hex(h2)}${hex(h3)}${hex(h4)}`;
  }
  /**
   * 登记一次冲突并按策略落盘（两侧写同一个结果）。返回实际使用的策略，
   * 供调用方打日志。冲突内容会随 `ConflictEntry` 交给上层归档。
   */
  async recordConflict(path, srcContent, tgtContent, _srcEntry, _tgtEntry, conflicts) {
    const resolved = await this.resolver.resolve(
      path,
      srcContent,
      tgtContent,
      this.options.conflictStrategy
    );
    const conflict = {
      path,
      sourceContent: srcContent,
      targetContent: tgtContent,
      resolvedWith: resolved.strategy,
      mergedContent: resolved.strategy === "merge" /* Merge */ ? resolved.content : void 0
    };
    conflicts.push(conflict);
    await this.writeFileBoth(path, resolved.content);
    this.emit({ type: "conflict", pairId: this.pairId, timestamp: Date.now(), conflict });
    return resolved.strategy;
  }
  async copyFile(from, to, relPath) {
    const fullPath = resolvePath(this.root, relPath);
    const dirLabel = to === this.target ? "source\u2192target" : "target\u2192source";
    const fromLabel = from === this.source ? "source" : "target";
    const srcContent = await from.readFile(fullPath, "utf-8");
    try {
      const tgtContent = await to.readFile(fullPath, "utf-8");
      if (srcContent === tgtContent) {
        logMtime(`[write] SKIP content-identical ${dirLabel} ${relPath} bytes=${srcContent.length}`);
        this.baseHashes.set(relPath, this.hashContent(srcContent));
        return false;
      }
    } catch {
    }
    await ensureDir(to, fullPath.substring(0, fullPath.lastIndexOf("/")));
    if (to.writeFileWithMtime) {
      let srcMtimeMs = Date.now();
      let mtimeOrigin = "now(stat-failed)";
      try {
        const srcStat = await from.stat(fullPath);
        srcMtimeMs = srcStat.mtimeMs;
        mtimeOrigin = `${fromLabel}.stat`;
      } catch {
      }
      logMtime(`[write] ${dirLabel} ${relPath} bytes=${srcContent.length} mtime=${fmtMtime(srcMtimeMs)} origin=${mtimeOrigin}`);
      await to.writeFileWithMtime(fullPath, srcContent, srcMtimeMs);
    } else {
      logMtime(`[write] ${dirLabel} ${relPath} bytes=${srcContent.length} mtime=implicit(Date.now) via=writeFile`);
      await to.writeFile(fullPath, srcContent);
    }
    this.baseHashes.set(relPath, this.hashContent(srcContent));
    return true;
  }
  async writeFileBoth(relPath, content) {
    const fullPath = resolvePath(this.root, relPath);
    await ensureDir(this.source, fullPath.substring(0, fullPath.lastIndexOf("/")));
    await ensureDir(this.target, fullPath.substring(0, fullPath.lastIndexOf("/")));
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
  async normalizeMtimeBoth(relPath, content, mtimeMs) {
    const fullPath = resolvePath(this.root, relPath);
    const sides = [];
    if (this.source.writeFileWithMtime) {
      await this.source.writeFileWithMtime(fullPath, content, mtimeMs);
      sides.push("source");
    } else {
      sides.push("source:skip(no writeFileWithMtime)");
    }
    if (this.target.writeFileWithMtime) {
      await this.target.writeFileWithMtime(fullPath, content, mtimeMs);
      sides.push("target");
    } else {
      sides.push("target:skip(no writeFileWithMtime)");
    }
    logMtime(`[write] NORMALIZE ${relPath} mtime=${fmtMtime(mtimeMs)} bytes=${content.length} wrote=${sides.join("+")}`);
    this.baseHashes.set(relPath, this.hashContent(content));
  }
  /**
   * 本地变更回调（由实现了 onChange 的后端在 writeFile/unlink 后触发）。
   * 仅做防抖调度，不直接同步。
   */
  onLocalChange() {
    if (this.hookInProgress) return;
    this.scheduleSync();
  }
  /**
   * 远程轮询：检查所有实现了 shouldSync 的端是否有外部变更。
   * 只要任一端返回 true 就触发同步；shouldSync 调用失败则兜底触发同步。
   */
  async onRemotePoll() {
    if (this.state === "syncing" /* Syncing */) return;
    const checks = [];
    if (this.source.shouldSync) checks.push(this.source.shouldSync());
    if (this.target.shouldSync) checks.push(this.target.shouldSync());
    if (checks.length === 0) return;
    try {
      const results = await Promise.all(checks);
      if (!results.some((r) => r)) {
        this.lastCheckTime = Date.now();
        return;
      }
    } catch {
    }
    this.scheduleSync();
  }
  /**
   * 防抖调度同步：在 debounceMs 内的多次触发只执行一次 sync。
   */
  scheduleSync() {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = void 0;
      this.sync().catch(() => {
      });
    }, this.options.debounceMs);
  }
  async buildInitialSnapshots() {
    if (this.options.direction === "bi-directional" /* BiDirectional */) {
      const [srcSnap, tgtSnap] = await Promise.all([
        this.getSnapshot(this.source),
        this.getSnapshot(this.target)
      ]);
      if (srcSnap === null || tgtSnap === null) {
        log3(`buildInitialSnapshots: one side unreachable (null) \u2014 skipping init`);
        return;
      }
      if (this.state !== "watching" /* Watching */) {
        log3(`buildInitialSnapshots: state changed to ${this.state} during build \u2014 discarding snapshots`);
        return;
      }
      this.prevSrcSnap = srcSnap;
      this.prevTgtSnap = tgtSnap;
    } else {
      const snap = await this.getSnapshot(this.source);
      if (this.state !== "watching" /* Watching */) {
        log3(`buildInitialSnapshots: state changed to ${this.state} during build \u2014 discarding snapshots`);
        return;
      }
      if (snap !== null) {
        this.prevSrcSnap = snap;
      } else {
        log3(`buildInitialSnapshots: source unreachable (null) \u2014 skipping init`);
      }
    }
  }
};

// src/zen-fs-sync.ts
var ZenFSSync = class {
  pairs = /* @__PURE__ */ new Map();
  // -----------------------------------------------------------------------
  // 创建同步对
  // -----------------------------------------------------------------------
  /**
   * 创建一个同步对并注册到管理器。
   *
   * @param source  源文件系统（满足 SyncableFS 接口）
   * @param target  目标文件系统
   * @param options 同步选项
   * @param root    同步根路径，默认 '/'
   * @returns SyncPair 实例
   */
  addPair(source, target, options, root) {
    const pair = new SyncPair(source, target, options, root);
    this.pairs.set(pair.pairId, pair);
    return pair;
  }
  // -----------------------------------------------------------------------
  // 同步操作
  // -----------------------------------------------------------------------
  /**
   * 手动触发指定同步对的一次同步。
   */
  async sync(pairId) {
    const pair = this.getPair(pairId);
    return pair.sync();
  }
  /**
   * 同步所有已注册的对。
   * 并行执行，返回所有结果。
   */
  async syncAll() {
    const results = /* @__PURE__ */ new Map();
    const entries = Array.from(this.pairs.entries());
    await Promise.all(
      entries.map(async ([id, pair]) => {
        try {
          results.set(id, await pair.sync());
        } catch (error) {
          results.set(id, {
            pairId: id,
            direction: pair.getStatus().lastResult?.direction ?? "one-way" /* OneWay */,
            timestamp: Date.now(),
            filesCreated: 0,
            filesUpdated: 0,
            filesDeleted: 0,
            filesSkipped: 0,
            conflicts: [],
            changes: [],
            durationMs: 0
          });
        }
      })
    );
    return results;
  }
  // -----------------------------------------------------------------------
  // Watch 操作
  // -----------------------------------------------------------------------
  /**
   * 启动指定同步对的自动监听。
   */
  watch(pairId) {
    this.getPair(pairId).watch();
  }
  /**
   * 停止指定同步对的自动监听。
   */
  unwatch(pairId) {
    this.getPair(pairId).unwatch();
  }
  /**
   * 启动所有同步对的自动监听。
   */
  watchAll() {
    for (const pair of this.pairs.values()) {
      pair.watch();
    }
  }
  /**
   * 停止所有同步对的自动监听。
   */
  unwatchAll() {
    for (const pair of this.pairs.values()) {
      pair.unwatch();
    }
  }
  // -----------------------------------------------------------------------
  // 查询
  // -----------------------------------------------------------------------
  /**
   * 获取指定同步对的状态。
   */
  getStatus(pairId) {
    return this.getPair(pairId).getStatus();
  }
  /**
   * 获取所有同步对的状态。
   */
  getStatusAll() {
    const statuses = /* @__PURE__ */ new Map();
    for (const [id, pair] of this.pairs) {
      statuses.set(id, pair.getStatus());
    }
    return statuses;
  }
  /**
   * 列出所有已注册的 pairId。
   */
  listPairs() {
    return Array.from(this.pairs.keys());
  }
  // -----------------------------------------------------------------------
  // 事件
  // -----------------------------------------------------------------------
  /**
   * 为指定同步对注册事件监听。
   */
  on(pairId, event, handler) {
    this.getPair(pairId).on(event, handler);
  }
  /**
   * 移除指定同步对的事件监听。
   */
  off(pairId, event, handler) {
    this.getPair(pairId).off(event, handler);
  }
  // -----------------------------------------------------------------------
  // 生命周期
  // -----------------------------------------------------------------------
  /**
   * 移除并销毁指定同步对。
   */
  removePair(pairId) {
    const pair = this.pairs.get(pairId);
    if (pair) {
      pair.dispose();
      this.pairs.delete(pairId);
    }
  }
  /**
   * 销毁管理器及所有同步对。
   */
  dispose() {
    for (const pair of this.pairs.values()) {
      pair.dispose();
    }
    this.pairs.clear();
  }
  // -----------------------------------------------------------------------
  // 内部
  // -----------------------------------------------------------------------
  getPair(pairId) {
    const pair = this.pairs.get(pairId);
    if (!pair) {
      throw new Error(`SyncPair not found: ${pairId}`);
    }
    return pair;
  }
};

// src/detector/full.ts
var FullDetector = class {
  async detect(source, target, root, prevSnapshots, filter) {
    const [sourceSnap, targetSnap] = await Promise.all([
      buildSnapshot(source, root, filter),
      buildSnapshot(target, root, filter)
    ]);
    if (sourceSnap === null || targetSnap === null) {
      return [];
    }
    return diffSnapshots(sourceSnap, targetSnap);
  }
};
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  ChangeType,
  ConflictStrategy,
  DefaultConflictResolver,
  FullDetector,
  IncrementalDetector,
  SyncDirection,
  SyncPair,
  SyncPairState,
  ZenFSSync,
  createLogger,
  isDebugEnabled,
  isDirectory,
  isFile,
  setDebug
});
