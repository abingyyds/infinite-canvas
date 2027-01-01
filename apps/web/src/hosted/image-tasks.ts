import { assertModelTaskTarget, ModelExecutionError, modelAssetUrl, type ModelAsset, type ModelTask } from "@infinite-canvas/shared/model-http";
import type { ModelAdapter, ModelRequestOptions, ModelTaskWaitOptions } from "@infinite-canvas/workbench/services/api/models/types";
import { storage } from "@infinite-canvas/workbench/services/storage/runtime";
import { saveImageBlob } from "@infinite-canvas/workbench/services/image-storage";
import { findGroupModel, useConfigStore } from "@infinite-canvas/workbench/stores/use-config-store";
import { goRequest, hostedGroupId } from "./api";
import { downloadHostedImage, HostedImageLinkUnavailable, queryHostedImage, readHostedImages, requireHostedLogin, upstreamPayload } from "./media";

type HostedImageTask = ModelTask & { remoteId?: string; sources?: string[]; downloaded?: (ModelAsset | null)[] };
type Rejected = { rejected: string };
type Submission = { remoteId: string } | { sources: string[] } | Rejected;
const prefix = "hosted:image-task:";
const unknownSubmission = "未能确认本次生图的任务号，请先到提交时的渠道核对生成记录。";
const retryDownload = "图片已生成，暂时无法下载。请重试取回原结果。";
// 沿用旧托管版的轮询间隔和等待时长。
const pollIntervalMs = 2500;
const pollBudgetMs = 15 * 60 * 1000;
const unsupported = new Set<string>();

function locked<T>(id: string, action: () => Promise<T>, signal?: AbortSignal) {
    return navigator.locks ? navigator.locks.request(prefix + id, { signal }, action) : action();
}

async function read(id: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const task = await storage.state.getItem<HostedImageTask>(prefix + id);
    signal?.throwIfAborted();
    if (!task) throw new ModelExecutionError("MODEL_TASK_MISSING");
    return task;
}

async function save(task: HostedImageTask, patch: Partial<HostedImageTask> = {}) {
    const updatedAt = Date.now();
    const next = { ...task, ...patch, updatedAt, revision: String(updatedAt) };
    await storage.state.setItem(prefix + task.taskId, next);
    return next;
}

function delay(signal?: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
        signal?.throwIfAborted();
        const abort = () => {
            window.clearTimeout(timer);
            reject(signal!.reason);
        };
        const timer = window.setTimeout(() => {
            signal?.removeEventListener("abort", abort);
            resolve();
        }, pollIntervalMs);
        signal?.addEventListener("abort", abort, { once: true });
    });
}

export async function submitHostedImageRequest(model: string, path: string, init: RequestInit): Promise<Submission> {
    const facade = model + path;
    const asynchronous = !unsupported.has(facade);
    let response = await goRequest(asynchronous ? path + "/async" : path, init);
    let body = await response.json().catch(() => null);
    const detail = body?.msg || body?.error?.message || "";
    if (asynchronous && (response.status === 404 || response.status === 400 && /async facade does not support|require media storage/i.test(detail))) {
        unsupported.add(facade);
        response = await goRequest(path, init);
        body = await response.json().catch(() => null);
    }
    const payload = imageSubmissionPayload<{ id?: string; data?: { url?: string; b64_json?: string }[] }>(response, body);
    if ("rejected" in payload) return { rejected: payload.rejected };
    if (typeof payload.id === "string" && payload.id.trim()) return { remoteId: payload.id.trim() };
    return { sources: readHostedImages(payload) };
}

export function imageSubmissionPayload<T extends object>(response: Response, body: unknown): T | Rejected {
    try { return upstreamPayload<T>(body, response.status); }
    catch (error) {
        const envelope = body as { code?: unknown; msg?: unknown } | null;
        const msg = typeof envelope?.msg === "string" ? envelope.msg : "";
        const rejectedByGo = (envelope?.code === 1 || envelope?.code === "1") && (
            msg === "算力点不足"
            || msg === "未登录或权限不足"
            // Go 代理把上游 401 转成 502 防止前端误登出，但这属于明确的鉴权拒绝，不是提交结果未知。
            || (response.status === 502 && msg.startsWith("AI 接口鉴权失败"))
        );
        // 网关也可能用 HTTP 200 返回一个泛化的请求失败。提交是否到达上游仍未确认。
        if ((response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 409) || rejectedByGo) {
            return { rejected: error instanceof Error ? error.message : "生图请求未受理" };
        }
        throw error;
    }
}

async function resumeDownload(task: HostedImageTask, signal?: AbortSignal) {
    let current = task;
    let renewed = false;
    for (let index = 0; index < current.sources!.length; index++) {
        if (current.downloaded?.[index]) continue;
        let blob: Blob;
        try {
            blob = await downloadHostedImage(current.sources![index], signal);
        } catch (error) {
            if (!(error instanceof HostedImageLinkUnavailable) || !current.remoteId || renewed) throw error;
            renewed = true;
            const status = await queryHostedImage(current.remoteId, current.model, signal);
            if (status.status !== "completed" || status.images.length !== current.sources!.length || status.images[index] === current.sources![index]) throw error;
            current = await save(current, { sources: status.images });
            blob = await downloadHostedImage(status.images[index], signal);
        }
        const key = await saveImageBlob(blob);
        const downloaded = current.downloaded?.slice() ?? current.sources!.map(() => null);
        downloaded[index] = { collection: "images", key, mimeType: blob.type };
        current = await save(current, { downloaded });
    }
    return save(current, { status: "completed", result: current.downloaded!.filter((asset) => asset !== null), code: undefined, message: undefined });
}

async function wait(id: string, options: ModelTaskWaitOptions = {}) {
    const { signal, target, onTerminalFailure } = options;
    const started = Date.now();
    while (true) {
        const task = await locked(id, async () => {
            let current = await read(id, signal);
            assertModelTaskTarget(current, id, target);
            if (current.status === "paused" && options.resume) current = await save(current, { status: "running", code: undefined, message: undefined });
            if (current.status !== "running") return current;
            if (!current.remoteId && !current.sources) throw new ModelExecutionError("MODEL_UNAVAILABLE", unknownSubmission);
            if (!current.sources) {
                try {
                    const status = await queryHostedImage(current.remoteId!, current.model, signal);
                    if (status.status === "pending") return current;
                    if (status.status === "failed") return await save(current, { status: "failed", code: "MODEL_TASK_FAILED", message: status.error });
                    current = await save(current, { sources: status.images });
                } catch (error) {
                    signal?.throwIfAborted();
                    throw new ModelExecutionError("MODEL_UNAVAILABLE", error instanceof Error ? error.message : "暂时无法查询原生图任务");
                }
            }
            try { return await resumeDownload(current, signal); }
            catch (error) {
                signal?.throwIfAborted();
                const message = error instanceof ModelExecutionError && error.code === "MODEL_AUTH" ? error.message : retryDownload;
                throw new ModelExecutionError("MODEL_UNAVAILABLE", message);
            }
        }, signal);
        if (task.status === "completed") return task;
        if (task.status !== "running") {
            if (task.status === "failed" || task.status === "cancelled") onTerminalFailure?.(task);
            throw new ModelExecutionError(task.code || "MODEL_UNAVAILABLE", task.message);
        }
        if (Date.now() - started >= pollBudgetMs) throw new ModelExecutionError("MODEL_UNAVAILABLE", "图片还在生成，请稍后查询原任务。");
        await delay(signal);
    }
}

export const hostedImageTasks: NonNullable<ModelAdapter["imageTasks"]> = {
    supports: (model) => findGroupModel(useConfigStore.getState().config, model)?.group.id === hostedGroupId,
    read,
    wait,
    cancel: (id, target, signal) => locked(id, async () => {
        const task = await read(id, signal);
        assertModelTaskTarget(task, id, target);
        return task.status === "running" ? save(task, { status: "paused", code: "MODEL_UNAVAILABLE", message: "已停止等待，仍可查询原生图任务。" }) : task;
    }, signal),
};

export async function runHostedImageTask(model: string, options: ModelRequestOptions | undefined, submit: () => Promise<Submission>) {
    const id = options?.taskId || crypto.randomUUID();
    const signal = options?.signal;
    await options?.beforeSubmit?.();
    signal?.throwIfAborted();
    const submission = locked(id, async () => {
        const previous = await storage.state.getItem<HostedImageTask>(prefix + id);
        if (previous) {
            assertModelTaskTarget(previous, id, options?.target);
            if (previous.model !== model) throw new ModelExecutionError("MODEL_TASK_CONFLICT");
            return previous;
        }
        signal?.throwIfAborted();
        requireHostedLogin();
        const createdAt = Date.now();
        const task = await save({ taskId: id, action: "image", model, target: options?.target, status: "running", revision: String(createdAt), createdAt, updatedAt: createdAt });
        // 接收并保存已发出的请求回执。页面停止只取消查询，不取消回执读取。
        let result: Submission;
        try { result = await submit(); }
        catch (error) {
            const detail = error instanceof ModelExecutionError && error.detail ? `${error.message}。` : "";
            throw new ModelExecutionError("MODEL_UNAVAILABLE", detail + unknownSubmission);
        }
        return "rejected" in result ? save(task, { status: "failed", code: "MODEL_TASK_FAILED", message: result.rejected }) : save(task, result);
    });
    options?.onTaskSubmission?.(submission);
    await submission;
    const task = await wait(id, { signal, target: options?.target, onTerminalFailure: options?.onTerminal });
    return (task.result as ModelAsset[]).map(modelAssetUrl);
}
