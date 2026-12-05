/**
 * zen-fs-sync — 核心类型定义
 *
 * 所有公共类型集中在此文件，作为库的 API 契约。
 */
/**
 * 文件元信息的最小接口。
 * ZenFS 的 stat 返回 InodeLike（有 mode），Node.js 的 stat 返回 Stats（有 isFile/isDirectory），
 * 这里统一用 mode 判断类型，不再要求 isFile/isDirectory 方法。
 */
interface FileStat {
    /** Unix mode（e.g. 0o100644 = 文件, 0o040755 = 目录）。优先用 mode 判断类型 */
    mode?: number;
    size: number;
    mtimeMs: number;
}
/** 通过 mode 判断是否为目录 */
declare function isDirectory(stat: FileStat): boolean;
/** 通过 mode 判断是否为普通文件 */
declare function isFile(stat: FileStat): boolean;
/**
 * 可同步文件系统的最小接口。
 *
 * 只要求异步 API，因此对 InMemory / IndexedDB / S3 等任意 ZenFS 后端通用。
 * ZenFS VFS 的 `fs.promises` 或 `@zenfs/core/promises` 导出天然满足此接口；
 * Node.js 原生 `fs/promises` 也满足。
 */
interface SyncableFS {
    readdir(path: string): Promise<string[]>;
    readFile(path: string, encoding?: BufferEncoding): Promise<string>;
    readFile(path: string): Promise<Buffer>;
    writeFile(path: string, data: string | Uint8Array): Promise<void>;
    unlink(path: string): Promise<void>;
    stat(path: string): Promise<FileStat>;
    mkdir(path: string, options?: {
        recursive?: boolean;
    }): Promise<void>;
    exists(path: string): Promise<boolean>;
    /** Optional: human-readable backend name for logging (e.g. 'RemoteStorage@5apps') */
    backendName?: string;
    /**
     * Optional: write file with precise mtime.
     *
     * If implemented, the sync engine uses this method instead of `writeFile`
     * when copying files, passing the source file's mtime so the target can
     * preserve it. Backends that don't support precise mtime should not
     * implement this — the sync engine falls back to plain `writeFile`.
     */
    writeFileWithMtime?(path: string, data: string | Uint8Array, mtime: number): Promise<void>;
    /**
     * Optional: 注册本地变更回调。
     *
     * 当文件系统自身发生变更（writeFile/unlink）时，后端应调用此回调通知 sync 引擎。
     * sync 引擎会自行做防抖处理。
     *
     * 支持 push 的后端（如 IndexedDB、InMemory）应实现此方法。
     * 不支持的后端（如只读远端）不实现，sync 引擎将通过轮询 shouldSync 来检测。
     */
    onChange?(callback: () => void): void;
    /**
     * Optional: 检查远端是否有更新。
     *
     * 由远程后端实现。比较自身保存的基准状态与远端实际状态，
     * 返回 true 表示远端发生了外部变更，需要同步。
     *
     * 后端应在每次调用后更新内部基准状态。
     * 首次调用（无基准）时，应初始化基准并返回 true（需要全量同步）。
     *
     * 不实现此方法的后端视为无法检测远端变更，sync 引擎会回退到轮询。
     */
    shouldSync?(): Promise<boolean>;
    /**
     * Optional: 构建文件系统快照。
     *
     * 返回 root 下所有文件的快照映射（相对路径 → {size, mtimeMs}）。
     * 如果文件系统不可达，返回 null。
     *
     * 能提供比通用 walkFiles+stat 更高效快照方法的后端应实现此方法。
     * 例如：
     * - Gitee/GitHub 后端可使用 Git tree API 一次性获取所有文件元信息
     * - IndexedDB 后端可使用 getAll() 批量查询而非逐个 stat
     * - InMemory 后端可直接遍历内部 Map
     *
     * 未实现此方法的后端，sync 引擎回退到通用的 buildSnapshot()（walkFiles + stat）。
     */
    createSnapshot?(root: string, filter?: SyncFilter): Promise<Map<string, FileSnapshot> | null>;
    /**
     * Optional: 写入文件并保留指定的 mtime。
     *
     * 由不支持原生 mtime 的后端实现（如 Gitee/GitHub 的 Git commit 时间
     * 只有秒级精度且不等于源文件修改时间）。
     *
     * 实现方式通常是写入一个 .mtime sidecar 文件来记录精确的 mtimeMs。
     * sync 引擎的 copyFile() 会在目标端实现此方法时优先使用它，
     * 以保留源文件的真实 mtime 而非使用同步时间。
     *
     * 未实现此方法的后端，sync 引擎回退到普通 writeFile()，
     * mtime 由后端自行决定（如 IndexedDB/InMemory 使用 Date.now()）。
     */
    writeFileWithMtime?(path: string, data: string | Uint8Array, mtimeMs: number): Promise<void>;
    /** @deprecated Use shouldSync() instead */
    checkForUpdates?(): Promise<boolean>;
}
/** 某个文件在某一时刻的状态快照 */
interface FileSnapshot {
    path: string;
    size: number;
    mtimeMs: number;
}
/** 变更类型 */
declare enum ChangeType {
    Created = "created",
    Modified = "modified",
    Deleted = "deleted"
}
/** 单个文件的变更条目 */
interface ChangeEntry {
    /** 相对于同步根目录的路径 */
    path: string;
    type: ChangeType;
    /** 源端快照（Created/Modified 时存在） */
    sourceSnapshot?: FileSnapshot;
    /** 目标端快照（Modified/Deleted 时存在） */
    targetSnapshot?: FileSnapshot;
}
/**
 * 变更检测策略接口。
 *
 * 负责比较两个快照集（或做全量扫描），产出 ChangeEntry[]。
 */
interface ChangeDetector {
    /**
     * 检测 source 与 target 之间的差异。
     * @param source         源文件系统
     * @param target         目标文件系统
     * @param root           同步根路径
     * @param prevSnapshots  上次同步后的快照记录（增量模式使用）
     * @param filter         路径过滤器
     */
    detect(source: SyncableFS, target: SyncableFS, root: string, prevSnapshots?: Map<string, FileSnapshot>, filter?: SyncFilter): Promise<ChangeEntry[]>;
}
/** 冲突解决策略 */
declare enum ConflictStrategy {
    /** 源端覆盖目标端 */
    SourceWins = "source-wins",
    /** 目标端覆盖源端（双向同步时保留目标） */
    TargetWins = "target-wins",
    /** JSON 深合并（仅对 .json 文件生效，其余回退到 SourceWins） */
    Merge = "merge"
}
/** 单个冲突条目 */
interface ConflictEntry {
    /** 冲突文件路径 */
    path: string;
    /** 源端内容 */
    sourceContent: string;
    /** 目标端内容 */
    targetContent: string;
    /** 最终采用的策略 */
    resolvedWith: ConflictStrategy;
    /** 合并后的内容（仅 Merge 策略时有值） */
    mergedContent?: string;
}
/**
 * 冲突解决器接口。
 *
 * 当双向同步中同一文件在两端都被修改时调用。
 */
interface ConflictResolver {
    resolve(path: string, sourceContent: string, targetContent: string, strategy: ConflictStrategy): Promise<{
        content: string;
        strategy: ConflictStrategy;
    }>;
}
/** 同步方向 */
declare enum SyncDirection {
    /** 仅 source → target */
    OneWay = "one-way",
    /** source ↔ target（双向） */
    BiDirectional = "bi-directional"
}
/** 路径过滤规则 */
interface SyncFilter {
    /** 只同步这些路径前缀（空数组 = 不过滤） */
    includePrefixes?: string[];
    /** 排除这些路径前缀 */
    excludePrefixes?: string[];
    /** glob 模式匹配（仅匹配文件名） */
    includeGlobs?: string[];
}
/** 同步对配置 */
interface SyncOptions {
    /** 同步方向，默认 OneWay */
    direction?: SyncDirection;
    /** 冲突解决策略，默认 SourceWins */
    conflictStrategy?: ConflictStrategy;
    /** 路径过滤器 */
    filter?: SyncFilter;
    /** watch 模式下的防抖间隔（ms），默认 300 */
    debounceMs?: number;
    /** watch 模式下的轮询间隔（ms），默认 1800000（30 分钟） */
    pollIntervalMs?: number;
    /**
     * 同步前钩子。在 sync() 执行快照对比之前调用。
     * 用于在同步传播之前执行预处理（如删除墓碑标记的文件）。
     * 如果抛出异常，同步仍会继续。
     */
    preSyncHook?: () => Promise<void>;
    /**
     * 同步后钩子。在 sync() 完成快照对比之后调用。
     * 用于在同步完成后执行后处理（如更新墓碑确认、GC）。
     * 如果抛出异常，同步结果仍会返回。
     */
    postSyncHook?: () => Promise<void>;
}
/** 同步对的内部配置（所有字段已填充默认值） */
interface ResolvedSyncOptions {
    direction: SyncDirection;
    conflictStrategy: ConflictStrategy;
    filter?: SyncFilter;
    debounceMs: number;
    pollIntervalMs: number;
    preSyncHook?: () => Promise<void>;
    postSyncHook?: () => Promise<void>;
}
/** 单次同步操作的结果 */
interface SyncResult {
    pairId: string;
    direction: SyncDirection;
    timestamp: number;
    /** 新创建的文件数 */
    filesCreated: number;
    /** 更新的文件数 */
    filesUpdated: number;
    /** 删除的文件数 */
    filesDeleted: number;
    /** 跳过的文件数（被 filter 排除） */
    filesSkipped: number;
    /** 冲突列表 */
    conflicts: ConflictEntry[];
    /** 文件级失败明细（写入/复制/删除失败被跳过的文件） */
    errors?: SyncFileError[];
    /** 变更明细 */
    changes: ChangeEntry[];
    /** 耗时（ms） */
    durationMs: number;
}
/** 单个文件的同步失败信息 */
interface SyncFileError {
    /** 相对于同步根目录的路径 */
    path: string;
    /** 失败原因 */
    message: string;
}
/** 同步对的运行时状态 */
declare enum SyncPairState {
    /** 空闲 */
    Idle = "idle",
    /** 正在同步 */
    Syncing = "syncing",
    /** watch 监听中 */
    Watching = "watching",
    /** 已暂停 */
    Paused = "paused",
    /** 已销毁 */
    Disposed = "disposed"
}
/** 同步对状态快照 */
interface SyncPairStatus {
    pairId: string;
    /** Source backend name (e.g. 'local-idb') */
    sourceName?: string;
    /** Target backend name (e.g. 'GitHub(my-repo)') */
    targetName?: string;
    state: SyncPairState;
    /** 最近一次同步结果 */
    lastResult?: SyncResult;
    /** 最近一次检查同步的时间（即使无变更） */
    lastCheckTime?: number;
    /** 最近一次同步失败（pair 级异常或文件级失败）的时间与原因；干净同步不清除 */
    lastError?: {
        message: string;
        timestamp: number;
    };
    /** 是否正在 watch */
    watching: boolean;
    /** 同步次数累计 */
    totalSyncs: number;
}
type SyncEventType = 'sync:start' | 'sync:end' | 'sync:error' | 'conflict' | 'watch:start' | 'watch:stop';
interface SyncEvent {
    type: SyncEventType;
    pairId: string;
    /** sync:end 时附带结果 */
    result?: SyncResult;
    /** sync:error 时附带错误 */
    error?: Error;
    /** conflict 时附带冲突条目 */
    conflict?: ConflictEntry;
    timestamp: number;
}
type SyncEventHandler = (event: SyncEvent) => void;

/**
 * zen-fs-sync — SyncPair 核心类
 *
 * 管理一对文件系统之间的同步逻辑，包括：
 * - 单次手动同步
 * - watch 模式（轮询 + 防抖）
 * - 事件通知
 * - 快照持久化（用于增量检测）
 */

declare class SyncPair {
    private readonly syncRoot;
    readonly pairId: string;
    readonly source: SyncableFS;
    readonly target: SyncableFS;
    readonly root: string;
    private readonly options;
    private readonly detector;
    private readonly resolver;
    private state;
    private lastResult?;
    private lastError?;
    private lastCheckTime?;
    private totalSyncs;
    private pollTimers;
    private debounceTimer?;
    private listeners;
    private prevSrcSnap?;
    private prevTgtSnap?;
    /**
     * Set to true while preSyncHook / postSyncHook are running.
     * Write operations inside hooks (e.g. updateTombstoneConfirmations)
     * would otherwise trigger onChange → scheduleSync → sync → postSyncHook,
     * creating an infinite loop.
     */
    private hookInProgress;
    constructor(source: SyncableFS, target: SyncableFS, options?: SyncOptions, syncRoot?: string);
    /**
     * 执行一次同步。
     */
    sync(): Promise<SyncResult>;
    /**
     * 启动自动监听同步。
     *
     * 混合模式：
     * - 本地端通过 onChange 回调主动推送变更（防抖触发同步）
     * - 远程端通过定时轮询 shouldSync 检测外部变更
     * - 兜底：两端都不支持 onChange 也不支持 shouldSync 时，退化为传统轮询
     */
    watch(): void;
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
    unwatch(): void;
    getStatus(): SyncPairStatus;
    /**
     * 销毁同步对，停止 watch 并释放资源。
     */
    dispose(): void;
    on(event: SyncEventType, handler: SyncEventHandler): void;
    off(event: SyncEventType, handler: SyncEventHandler): void;
    private emit;
    private syncOneWay;
    private syncBidirectional;
    /**
     * Build a snapshot for the given FS, using its own createSnapshot() if
     * available, falling back to the generic buildSnapshot() (walkFiles + stat).
     */
    private getSnapshot;
    /**
     * Compare two snapshots for equality (same paths, same size, same mtime).
     * Returns true if they are identical, false otherwise.
     * Undefined prev means "no previous snapshot" → always returns false
     * (i.e., always treat as changed on first comparison).
     */
    private snapshotsEqual;
    /**
     * 上一次「两端内容一致」时内容指纹（相对路径 → hash）。
     *
     * 三路判定的基线：两端内容不同时，只有基线存在、且两侧内容都偏离基线，
     * 才说明两端各自改过（真分叉，DESIGN §2.4 要归档）。
     * 只用 mtime/size 判断不可靠：mtime 会被后端提交时间污染，size 相同而内容
     * 不同的修改会漏判 —— 而漏判的后果是静默覆盖，属于数据丢失。
     */
    private baseHashes;
    /** 内容指纹。128 位 FNV-1a（按字符码），只用于「和基线比是否变过」。 */
    private hashContent;
    /**
     * 登记一次冲突并按策略落盘（两侧写同一个结果）。返回实际使用的策略，
     * 供调用方打日志。冲突内容会随 `ConflictEntry` 交给上层归档。
     */
    private recordConflict;
    private copyFile;
    private writeFileBoth;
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
    private normalizeMtimeBoth;
    /**
     * 本地变更回调（由实现了 onChange 的后端在 writeFile/unlink 后触发）。
     * 仅做防抖调度，不直接同步。
     */
    private onLocalChange;
    /**
     * 远程轮询：检查所有实现了 shouldSync 的端是否有外部变更。
     * 只要任一端返回 true 就触发同步；shouldSync 调用失败则兜底触发同步。
     */
    private onRemotePoll;
    /**
     * 防抖调度同步：在 debounceMs 内的多次触发只执行一次 sync。
     */
    private scheduleSync;
    private buildInitialSnapshots;
}

/**
 * zen-fs-sync — ZenFSSync 管理器
 *
 * 顶层入口，管理多个 SyncPair 的生命周期。
 * 提供创建、查询、批量操作的便捷方法。
 */

declare class ZenFSSync {
    private pairs;
    /**
     * 创建一个同步对并注册到管理器。
     *
     * @param source  源文件系统（满足 SyncableFS 接口）
     * @param target  目标文件系统
     * @param options 同步选项
     * @param root    同步根路径，默认 '/'
     * @returns SyncPair 实例
     */
    addPair(source: SyncableFS, target: SyncableFS, options?: SyncOptions, root?: string): SyncPair;
    /**
     * 手动触发指定同步对的一次同步。
     */
    sync(pairId: string): Promise<SyncResult>;
    /**
     * 同步所有已注册的对。
     * 并行执行，返回所有结果。
     */
    syncAll(): Promise<Map<string, SyncResult>>;
    /**
     * 启动指定同步对的自动监听。
     */
    watch(pairId: string): void;
    /**
     * 停止指定同步对的自动监听。
     */
    unwatch(pairId: string): void;
    /**
     * 启动所有同步对的自动监听。
     */
    watchAll(): void;
    /**
     * 停止所有同步对的自动监听。
     */
    unwatchAll(): void;
    /**
     * 获取指定同步对的状态。
     */
    getStatus(pairId: string): SyncPairStatus;
    /**
     * 获取所有同步对的状态。
     */
    getStatusAll(): Map<string, SyncPairStatus>;
    /**
     * 列出所有已注册的 pairId。
     */
    listPairs(): string[];
    /**
     * 为指定同步对注册事件监听。
     */
    on(pairId: string, event: string, handler: SyncEventHandler): void;
    /**
     * 移除指定同步对的事件监听。
     */
    off(pairId: string, event: string, handler: SyncEventHandler): void;
    /**
     * 移除并销毁指定同步对。
     */
    removePair(pairId: string): void;
    /**
     * 销毁管理器及所有同步对。
     */
    dispose(): void;
    private getPair;
}

/**
 * zen-fs-sync — Debug Logger (powered by @richard432/localstorage-logger)
 *
 * 每个模块对应一个 localStorage key `debug:zen-fs-sync:<tag>`。
 * key 不存在时自动创建并设为 '1'（默认开启）。
 * 在浏览器控制台中控制：
 *   localStorage.setItem('debug:zen-fs-sync:sync', '0')  // 关闭
 *   localStorage.setItem('debug:zen-fs-sync:sync', '1')  // 开启
 */
/**
 * Create a logger for the given tag.
 * Returns a single-argument function (backward compatible with existing callers).
 */
declare function createLogger(tag: string): (...args: unknown[]) => void;
/**
 * Enable/disable debug logging.
 * @param value - `true` to enable all, `false` to disable all,
 *                or a comma-separated string of tag names to enable.
 */
declare function setDebug(value: boolean | string): void;
/**
 * Check if debug logging is enabled for the sync module.
 */
declare function isDebugEnabled(): boolean;

/**
 * zen-fs-sync — 全量变更检测器
 *
 * 每次同步都重新扫描两端文件系统，构建完整快照再比较。
 * 适合文件数量较少或无状态记录的场景。
 */

declare class FullDetector implements ChangeDetector {
    detect(source: SyncableFS, target: SyncableFS, root: string, prevSnapshots?: Map<string, FileSnapshot>, filter?: SyncFilter): Promise<ChangeEntry[]>;
}

/**
 * zen-fs-sync — 增量变更检测器
 *
 * 利用上次同步后的快照记录（sourceSnapshotMap），
 * 只对比当前源端快照与上次源端快照的差异，避免每次扫描目标端。
 * 适用于 watch 模式下高频同步。
 */

declare class IncrementalDetector implements ChangeDetector {
    detect(source: SyncableFS, target: SyncableFS, root: string, prevSnapshots?: Map<string, FileSnapshot>, filter?: SyncFilter): Promise<ChangeEntry[]>;
}

/**
 * zen-fs-sync — 默认冲突解决器
 *
 * 支持 source-wins / target-wins / merge 三种策略。
 * merge 仅对 JSON 文件执行深合并，其余类型回退到 source-wins。
 */

declare class DefaultConflictResolver implements ConflictResolver {
    resolve(path: string, sourceContent: string, targetContent: string, strategy: ConflictStrategy): Promise<{
        content: string;
        strategy: ConflictStrategy;
    }>;
}

export { type ChangeDetector, type ChangeEntry, ChangeType, type ConflictEntry, type ConflictResolver, ConflictStrategy, DefaultConflictResolver, type FileSnapshot, type FileStat, FullDetector, IncrementalDetector, type ResolvedSyncOptions, SyncDirection, type SyncEvent, type SyncEventHandler, type SyncEventType, type SyncFilter, type SyncOptions, SyncPair, SyncPairState, type SyncPairStatus, type SyncResult, type SyncableFS, ZenFSSync, createLogger, isDebugEnabled, isDirectory, isFile, setDebug };
