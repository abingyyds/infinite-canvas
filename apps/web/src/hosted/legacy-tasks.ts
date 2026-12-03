import { assetSchema } from "@infinite-canvas/shared/sync-records";
import type { CanvasDocument, CanvasNodeData, CanvasNodeMetadata } from "@infinite-canvas/shared/canvas/schema/canvas";
import { serializeCanvasDocument } from "@infinite-canvas/shared/storage-data";
import { modelConnectionFingerprint } from "@infinite-canvas/shared/channels";
import { ModelExecutionError } from "@infinite-canvas/shared/model-http";
import { storage } from "@infinite-canvas/workbench/services/storage/runtime";
import { uploadImage } from "@infinite-canvas/workbench/services/image-storage";
import { uploadMediaFile, type UploadedFile } from "@infinite-canvas/workbench/services/file-storage";
import { network } from "@infinite-canvas/workbench/services/network/runtime";
import { decodeGroupModel, findModelGroup, useConfigStore } from "@infinite-canvas/workbench/stores/use-config-store";
import { useCanvasStore } from "@infinite-canvas/workbench/stores/canvas/use-canvas-store";
import { hostedGroupId } from "./api";
import { legacyTaskPrefix, type LegacyTask } from "./legacy-data";
import { downloadHostedImage, HostedImageLinkUnavailable, modelBlob, queryHostedImage, queryHostedVideo, readImageTask, upstreamPayload } from "./media";
import { readVideoErrorMessage, readVideoStatus, readVideoUrl, type VideoResponse } from "./video-response";

type LegacyResult = { state: "pending" } | { state: "failed"; message: string } | { state: "completed"; output: Blob | string };
const videoFailures = new Set(["failed", "failure", "fail", "error", "canceled", "cancelled", "expired"]);
const videoCompletions = new Set(["success", "succeeded", "complete", "completed", "done", "finished"]);

export async function listLegacyTasks() {
    const items: LegacyTask[] = [];
    await storage.state.iterate<LegacyTask, void>((task, key) => {
        if (key.startsWith(legacyTaskPrefix) && task?.key === key) items.push(task);
    });
    return items;
}

async function readCustomResult(task: LegacyTask, signal?: AbortSignal): Promise<LegacyResult> {
    const decoded = decodeGroupModel(task.model);
    const config = useConfigStore.getState().config;
    const origin = decoded && findModelGroup(config.channels, decoded.groupId);
    if (!origin?.group.apiKey || !task.fingerprint || task.fingerprint !== await modelConnectionFingerprint(task.key, origin.channel, origin.group)) {
        throw new ModelExecutionError("MODEL_VIDEO_CONNECTION_UNVERIFIED", "无法核实旧任务所用渠道。请用提交任务时的浏览器和渠道查询。");
    }
    if (task.provider === "plugin") throw new ModelExecutionError("MODEL_VIDEO_CONNECTION_UNVERIFIED", "旧版插件没有保存可复用的任务查询方式");
    const base = origin.channel.baseUrl.replace(/\/+$/, "");
    const id = encodeURIComponent(task.id);
    const versioned = (version: string) => /\/(?:v1|v1beta|api\/(?:plan\/)?v3)$/i.test(base) ? base : base + version;
    const get = (url: string) => fetch(network.url(url), {
        signal, redirect: "error", credentials: "omit",
        headers: task.provider === "gemini" ? { "x-goog-api-key": origin.group.apiKey } : { Authorization: `Bearer ${origin.group.apiKey}` },
    });
    if (task.kind === "image") {
        const result = await readImageTask(await get(`${versioned("/v1")}/tasks/${id}`), new URL(base).origin);
        return result.status === "completed" ? { state: "completed", output: result.images[0] }
            : result.status === "failed" ? { state: "failed", message: result.error } : { state: "pending" };
    }
    if (task.provider === "gemini") {
        const operation = task.id.split("/").map(encodeURIComponent).join("/");
        const response = await get(`${versioned("/v1beta")}/${operation}`);
        const result: { done?: boolean; error?: { message?: string }; response?: { generateVideoResponse?: { generatedSamples?: { video?: { uri?: string } }[] } } } = await response.json();
        if (!response.ok) upstreamPayload(result, response.status);
        if (!result.done) return { state: "pending" };
        if (result.error) return { state: "failed", message: result.error.message || "视频生成失败" };
        const uri = result.response?.generateVideoResponse?.generatedSamples?.[0]?.video?.uri;
        if (!uri || !/^https?:\/\//i.test(uri)) throw new ModelExecutionError("MODEL_RESULT_MISSING");
        // A channel credential is never forwarded to a different origin returned inside a task response.
        return { state: "completed", output: new URL(uri).origin === new URL(base).origin ? await modelBlob(await get(uri), "video") : uri };
    }
    const savedPath = task.path === "/video/generations" ? task.path : "/videos";
    const path = task.provider === "seedance" ? `${versioned("/api/v3")}/contents/generations/tasks/${id}` : `${versioned("/v1")}${savedPath}/${id}`;
    const response = await get(path);
    const raw = await response.json().catch(() => null);
    if (!response.ok || !raw) throw new ModelExecutionError(response.status === 401 ? "MODEL_AUTH" : "MODEL_FAILED");
    const payload = (raw.data && typeof raw.data === "object" ? raw.data : raw) as VideoResponse;
    const status = readVideoStatus(payload);
    if (status && videoFailures.has(status)) return { state: "failed", message: readVideoErrorMessage(payload) || "视频生成失败" };
    upstreamPayload(raw);
    const url = readVideoUrl(payload);
    if (status && !videoCompletions.has(status)) return { state: "pending" };
    if (url) {
        const result = new URL(url, path);
        if (!/^https?:$/i.test(result.protocol)) throw new ModelExecutionError("MODEL_RESULT_MISSING");
        if (result.origin === new URL(base).origin && result.pathname.endsWith("/content")) {
            return { state: "completed", output: await modelBlob(await get(result.href), "video") };
        }
        return { state: "completed", output: result.href };
    }
    return status && task.provider !== "seedance" ? { state: "completed", output: await modelBlob(await get(`${path}/content`), "video") } : { state: "pending" };
}

async function queryResult(task: LegacyTask, signal?: AbortSignal): Promise<LegacyResult> {
    if (task.resultUrl || task.resultKey) return { state: "completed", output: task.resultUrl || "" };
    if (decodeGroupModel(task.model)?.groupId !== hostedGroupId) return readCustomResult(task, signal);
    if (task.kind === "image") {
        const result = await queryHostedImage(task.id, task.requestModel, signal);
        return result.status === "completed" ? { state: "completed", output: result.images[0] }
            : result.status === "failed" ? { state: "failed", message: result.error } : { state: "pending" };
    }
    if (task.provider === "gemini" || task.provider === "plugin") throw new ModelExecutionError("MODEL_VIDEO_CONNECTION_UNVERIFIED");
    const result = await queryHostedVideo(task.id, task.requestModel, signal, task.path === "/video/generations" ? task.path : "/videos");
    if (result.status === "pending") return { state: "pending" };
    if (result.status === "failed") return { state: "failed", message: result.error };
    const output = result.result.blob || result.result.url;
    if (!output) throw new ModelExecutionError("MODEL_RESULT_MISSING");
    return { state: "completed", output };
}

async function attachCanvasResult(task: LegacyTask, patch?: CanvasNodeMetadata) {
    if (!task.projectId || !task.nodeId) return false;
    const projectId = task.projectId;
    const attach = async () => {
        const canvas = useCanvasStore.getState();
        await canvas.flush(projectId);
        const project = await storage.projects.getItem<CanvasDocument>(projectId);
        return writeCanvasResult(project, task, patch);
    };
    return navigator.locks ? navigator.locks.request(`hosted:legacy-canvas:${projectId}`, attach) : attach();
}

async function writeCanvasResult(project: CanvasDocument | null, task: LegacyTask, patch?: CanvasNodeMetadata) {
    const node = project?.nodes.find((entry) => entry.id === task.nodeId);
    if (!project || !node?.metadata?.legacyTaskKeys?.includes(task.key)) return false;
    const remaining = node.metadata.legacyTaskKeys.filter((key) => key !== task.key);
    const metadata: CanvasNodeMetadata = { ...node.metadata, legacyTaskKeys: remaining };
    if (task.slotId) {
        const images = node.metadata.images || [];
        metadata.images = images.map((slot) => slot.id === task.slotId ? {
            ...slot, ...(patch || {}), content: patch?.content || "",
            status: patch ? "success" : "error", errorDetails: patch ? undefined : task.message,
        } : slot);
        if (patch && (!metadata.content && !metadata.storageKey || metadata.primaryImageId === task.slotId)) {
            Object.assign(metadata, patch, { primaryImageId: task.slotId });
        }
    } else if (patch) Object.assign(metadata, patch);
    if (metadata.content || metadata.storageKey) {
        metadata.status = "success";
        metadata.errorDetails = undefined;
    } else {
        metadata.status = "error";
        metadata.errorDetails = task.message || "请在旧版任务中继续查询结果";
    }
    const next: CanvasNodeData = { ...node, metadata };
    await storage.projects.setItem(project.id, serializeCanvasDocument({ ...project, nodes: project.nodes.map((entry) => entry.id === node.id ? next : entry) }));
    await useCanvasStore.getState().reloadProject(project.id);
    return true;
}

async function saveResultToLibrary(task: LegacyTask, file: { url?: string; storageKey?: string; mimeType: string; bytes: number; width?: number; height?: number }) {
    const now = new Date().toISOString();
    const data = { storageKey: file.storageKey, width: file.width || 0, height: file.height || 0, bytes: file.bytes, mimeType: file.mimeType,
        ...(task.kind === "image" ? { dataUrl: file.storageKey ? undefined : file.url } : { url: file.storageKey ? undefined : file.url }),
    };
    const asset = assetSchema.parse({ id: `legacy-result-${task.key}`, kind: task.kind, title: task.title, coverUrl: "", data, createdAt: now, updatedAt: now });
    await storage.editAssetLibrary?.({ put: [asset], remove: [] });
}

async function saveResult(task: LegacyTask, output: Blob | string, signal?: AbortSignal) {
    let file: Omit<UploadedFile, "url" | "storageKey"> & { url?: string; storageKey?: string };
    if (task.resultKey) {
        const store = task.kind === "image" ? storage.images : storage.media;
        const blob = await store.getItem<Blob>(task.resultKey);
        if (!blob) throw new ModelExecutionError("MODEL_RESULT_MISSING");
        file = { storageKey: task.resultKey, bytes: blob.size, mimeType: blob.type || task.resultMime || "" };
    } else if (task.kind === "image") {
        file = await uploadImage(typeof output === "string" ? await downloadHostedImage(output, signal) : output, { signal });
    } else if (typeof output === "string" && /^https?:\/\//i.test(output)) {
        file = { url: output, mimeType: "video/mp4", bytes: 0 };
    } else {
        file = await uploadMediaFile(output, "video", signal);
    }
    const durableUrl = file.url && !file.url.startsWith("blob:") ? file.url : undefined;
    const patch: CanvasNodeMetadata = {
        content: durableUrl || "", storageKey: file.storageKey, status: "success", mimeType: file.mimeType,
        bytes: file.bytes, naturalWidth: file.width, naturalHeight: file.height, durationMs: file.durationMs,
    };
    const attached = await attachCanvasResult(task, patch);
    if (!attached) await saveResultToLibrary(task, { ...file, url: durableUrl });
    return { ...task, status: "completed" as const, message: attached ? "已写回原画布" : "已保存到资产",
        resultUrl: durableUrl, resultKey: file.storageKey, resultMime: file.mimeType,
    };
}

export async function recoverLegacyTask(key: string, signal?: AbortSignal) {
    const recover = async () => {
        const previous = await storage.state.getItem<LegacyTask>(key);
        if (!previous || previous.status !== "pending") return previous;
        let task = previous;
        try {
            const result = await queryResult(task, signal);
            if (result.state === "pending") return { ...task, message: "上游仍在处理这次提交" };
            if (result.state === "failed") {
                task = { ...task, status: "failed", message: result.message };
                await attachCanvasResult(task);
            } else {
                // Preserve URLs before downloading. Future retries reuse the accepted result URL.
                if (typeof result.output === "string" && result.output) {
                    task = { ...task, resultUrl: result.output };
                    await storage.state.setItem(key, task);
                } else if (result.output instanceof Blob) {
                    const resultKey = `legacy-video:${crypto.randomUUID()}`;
                    await storage.media.setItem(resultKey, result.output);
                    task = { ...task, resultKey, resultMime: result.output.type };
                    await storage.state.setItem(key, task);
                }
                try {
                    task = await saveResult(task, result.output, signal);
                } catch (error) {
                    if (!(error instanceof HostedImageLinkUnavailable) || task.kind !== "image" || !task.resultUrl
                        || task.id === `download-${task.slotId || task.nodeId}`) throw error;
                    const refreshed = await queryResult({ ...task, resultUrl: undefined }, signal);
                    if (refreshed.state !== "completed" || typeof refreshed.output !== "string" || refreshed.output === task.resultUrl) throw error;
                    task = { ...task, resultUrl: refreshed.output };
                    await storage.state.setItem(key, task);
                    task = await saveResult(task, refreshed.output, signal);
                }
            }
            await storage.state.setItem(key, task);
            return task;
        } catch (error) {
            signal?.throwIfAborted();
            return { ...task, message: error instanceof Error ? error.message : "查询失败，原任务已保留" };
        }
    };
    return navigator.locks ? navigator.locks.request(key, recover) : recover();
}
