/**
 * 会话读取兼容层。
 *
 * OmO（senpi）运行时把 entry body 放在会话文件里，凡是可能返回 body 的读取
 * （getEntries / getBranch / getTree / buildSessionProjection / buildSessionContext …）
 * 都返回受保护的 Promise：结果对象原型上的每个数组/对象成员都是 throwing getter，
 * 不 await 直接访问会抛 SessionReadNotAwaitedError；会话在等待期间被
 * unload/切换/reload/关闭时则 reject SessionDisposedError；会话文件丢掉了索引里记录的
 * body 时 reject SessionTranscriptUnreadableError。旧版 SessionManager 仍然同步返回数组。
 *
 * 这里只做两件事：既能接受 Promise 也能接受旧版同步结果，并把会话级错误收敛成
 * “读失败”，让调用方保留原有状态（不渲染占位、不清空缓存）。
 */

/** 读取失败时需要上报的宿主信息（扩展拿到的 ctx 就是这种形状）。 */
export type SessionReadHost = {
	readonly hasUI?: boolean;
	readonly mode?: string;
	readonly ui?: { notify?: (message: string, level?: "info" | "warning" | "error") => void };
};

const DISPOSED_ERROR = "SessionDisposedError";
const UNREADABLE_ERROR = "SessionTranscriptUnreadableError";
const NOT_AWAITED_ERROR = "SessionReadNotAwaitedError";

function errorName(error: unknown): string | undefined {
	const name = (error as { name?: unknown } | null | undefined)?.name;
	return typeof name === "string" ? name : undefined;
}

/** 会话在读取等待期间被 dispose；不 await 的读取（定时器、watcher）会看到它。 */
export function isSessionDisposedError(error: unknown): boolean {
	return errorName(error) === DISPOSED_ERROR;
}

/** 会话文件不再持有索引记录的 body（被删除、截断或重写）。 */
export function isSessionTranscriptUnreadableError(error: unknown): boolean {
	return errorName(error) === UNREADABLE_ERROR;
}

/** 读取结果没被 await 就被当同步值用：宿主对旧同步 API 的检测错误。 */
export function isSessionReadNotAwaitedError(error: unknown): boolean {
	return errorName(error) === NOT_AWAITED_ERROR;
}

/**
 * 已 dispose 的会话在 TUI 里是 resume/reload 的正常路径，静默跳过即可；
 * RPC/print/json 的调用方看不到自动重建，必须显式告知。body 丢失则是真的数据问题。
 */
function reportSessionReadProblem(error: unknown, host?: SessionReadHost): void {
	const notify = host?.ui?.notify;
	if (typeof notify !== "function") return;
	if (isSessionTranscriptUnreadableError(error)) {
		notify(`session read failed: ${(error as Error).message}`, "warning");
		return;
	}
	if (!isSessionDisposedError(error)) return;
	if (host?.hasUI !== true) return;
	if (host?.mode === "tui") return;
	notify("session closed before the read finished", "warning");
}

/**
 * 等一个会话读取 settle：Promise 就 await，旧版同步结果原样返回。
 * 会话级错误（disposed / unreadable）收敛为 undefined，其余错误继续抛。
 */
export async function settleSessionRead<T>(
	read: T | Promise<T> | undefined,
	host?: SessionReadHost,
): Promise<T | undefined> {
	if (read === undefined || read === null) return undefined;
	try {
		return await read;
	} catch (error) {
		// not-awaited 是调用方的编程错误，别伪装成“没有数据”。
		if (isSessionReadNotAwaitedError(error)) throw error;
		if (!isSessionDisposedError(error) && !isSessionTranscriptUnreadableError(error)) throw error;
		reportSessionReadProblem(error, host);
		return undefined;
	}
}

/**
 * 读整段历史，保留“同步还是异步”的形状：旧宿主直接返回数组，OmO 返回 Promise。
 * 调用方可以先跑同步快路径，只在拿到 Promise 时才 await——session_start 的同步
 * 副作用顺序因此对旧宿主完全不变。
 */
export function readAllSessionEntries<Entry = unknown>(
	sessionManager: unknown,
	options: { signal?: AbortSignal } | undefined,
	host?: SessionReadHost,
): Entry[] | Promise<Entry[] | undefined> | undefined {
	const getEntries = (sessionManager as { getEntries?: (o?: unknown) => unknown } | undefined)
		?.getEntries;
	if (typeof getEntries !== "function") return undefined;
	let read: unknown;
	try {
		read = getEntries.call(sessionManager, options);
	} catch (error) {
		if (isSessionReadNotAwaitedError(error)) throw error;
		if (!isSessionDisposedError(error) && !isSessionTranscriptUnreadableError(error)) throw error;
		reportSessionReadProblem(error, host);
		return undefined;
	}
	// 旧版同步 SessionManager：直接给数组，保持同步路径。
	if (Array.isArray(read)) return read as Entry[];
	return settleSessionRead(read as Promise<Entry[]>, host);
}
