import { ModelExecutionError, type ModelMediaInput } from "@infinite-canvas/shared/model-http";
import { readImageBlob } from "@infinite-canvas/workbench/services/image-storage";
import { readMediaBlob } from "@infinite-canvas/workbench/services/file-storage";
import { isPublicMediaUrl } from "@infinite-canvas/workbench/services/object-storage";
import { getHostedAccount, goData, goRequest, jsonRequest } from "./api";
import { readVideoErrorMessage, readVideoStatus, readVideoUrl, type VideoResponse } from "./video-response";
import type { VideoGenerationTaskState } from "@infinite-canvas/workbench/services/api/models/types";

const failedStates = new Set(["failed", "failure", "error", "cancelled", "canceled", "expired", "fail"]);
const completeStates = new Set(["complete", "completed", "done", "success", "succeeded", "finished"]);

export function requireHostedLogin() {
    const { user, expired } = getHostedAccount();
    if (!user || expired) throw new ModelExecutionError("MODEL_AUTH", expired ? "登录已失效，请重新登录" : "请先登录站点");
}

export function upstreamPayload<T>(body: unknown, status = 200): T {
    if (status === 401 && getHostedAccount().expired) throw new ModelExecutionError("MODEL_AUTH", "登录已失效，请重新登录");
    const fallback = status >= 400 ? `AI 接口请求失败（${status}）` : undefined;
    if (!body || typeof body !== "object") throw new ModelExecutionError("MODEL_FAILED", fallback);
    const result = body as { code?: number | string; data?: unknown; message?: string; msg?: string; error?: string | { message?: string } };
    if (fallback || result.error || (result.code !== undefined && result.code !== 0 && result.code !== "0")) {
        throw new ModelExecutionError("MODEL_FAILED", typeof result.error === "string" ? result.error : result.error?.message || result.msg || result.message || fallback);
    }
    return (result.code !== undefined && result.data != null ? result.data : result) as T;
}

export async function readModelJson<T>(response: Response): Promise<T> {
    return upstreamPayload<T>(await response.json().catch(() => null), response.status);
}

export async function hostedModelJson<T>(path: string, init?: RequestInit) {
    requireHostedLogin();
    return readModelJson<T>(await goRequest(path, init));
}

export async function modelBlob(response: Response, expected: "video" | "audio") {
    const type = response.headers.get("Content-Type") || "";
    if (!response.ok || /json/i.test(type)) {
        await readModelJson(response);
        throw new ModelExecutionError("MODEL_RESULT_MISSING");
    }
    const blob = await response.blob();
    if (!blob.size || (type && !type.startsWith(expected + "/") && !type.startsWith("application/octet-stream"))) throw new ModelExecutionError("MODEL_RESULT_MISSING");
    return blob;
}

export async function uploadHostedReference(source: string | Blob, signal?: AbortSignal) {
    requireHostedLogin();
    const blob = source instanceof Blob ? source : await readMediaBlob(undefined, source, { signal });
    const body = new FormData();
    body.append("file", blob, blob instanceof File ? blob.name : "reference");
    const uploaded = await goData<{ url: string }>("/api/v1/media/references", { method: "POST", body, signal });
    if (!uploaded?.url || !/^https?:\/\//i.test(uploaded.url)) throw new ModelExecutionError("MODEL_REFERENCE_MISSING");
    return uploaded.url;
}

export async function hostedReference(media: ModelMediaInput, kind: "image" | "media", signal?: AbortSignal) {
    if (media.url && isPublicMediaUrl(media.url)) return media.url;
    const blob = await (kind === "image" ? readImageBlob : readMediaBlob)(media.storageKey, media.url, { signal });
    return uploadHostedReference(blob, signal);
}

export class HostedImageLinkUnavailable extends ModelExecutionError {
    constructor() { super("MODEL_RESULT_MISSING", "图片链接暂时无法读取，原链接已保留"); }
}

export async function downloadHostedImage(url: string, signal?: AbortSignal) {
    try {
        return await readImageBlob(undefined, url, { signal });
    } catch (error) {
        signal?.throwIfAborted();
        if (!isPublicMediaUrl(url) || !getHostedAccount().user) throw error;
        requireHostedLogin();
        const response = await goRequest("/api/media-content", jsonRequest({ url }, signal));
        if (response.ok && /^image\//i.test(response.headers.get("Content-Type") || "")) return response.blob();
        if ([401, 403, 404, 410].includes(response.status) && !getHostedAccount().expired) {
            throw new HostedImageLinkUnavailable();
        }
        await readModelJson(response);
        throw error;
    }
}

export type HostedVideoPath = "/videos" | "/video/generations";
export async function queryHostedVideo(id: string, model: string, signal?: AbortSignal, path: HostedVideoPath = "/videos"): Promise<VideoGenerationTaskState> {
    requireHostedLogin();
    if (!model) throw new ModelExecutionError("MODEL_VIDEO_CONNECTION_UNVERIFIED");
    const endpoint = `/api/v1${path}/${encodeURIComponent(id)}`;
    const search = new URLSearchParams({ model });
    const response = await goRequest(`${endpoint}?${search}`, { signal });
    const raw = await response.json().catch(() => null);
    if (!response.ok || !raw) upstreamPayload(raw, response.status);
    const result = (raw?.data && typeof raw.data === "object" ? raw.data : raw) as VideoResponse;
    const status = readVideoStatus(result);
    if (status && failedStates.has(status)) return { status: "failed", error: readVideoErrorMessage(result, true) || "视频生成失败" };
    upstreamPayload(raw);
    const url = readVideoUrl(result);
    if (status && !completeStates.has(status)) return { status: "pending" };
    if (url) {
        // The old gateway sometimes returns its own authenticated content path on a different host.
        const contentPath = /^https?:\/\//i.test(url) ? new URL(url).pathname : url;
        if (!/^\/(?:api\/)?v1\/(?:videos|video\/generations)\/[^/]+\/content\/?$/i.test(contentPath) && /^https?:\/\//i.test(url)) {
            return { status: "completed", result: { url } };
        }
    } else if (!status) return { status: "pending" };
    return { status: "completed", result: { blob: await modelBlob(await goRequest(`${endpoint}/content?${search}`, { signal }), "video") } };
}

export async function queryHostedImage(id: string, model: string, signal?: AbortSignal) {
    requireHostedLogin();
    if (!model) throw new ModelExecutionError("MODEL_CONFIG_MISSING", "旧任务缺少原模型，无法安全查询");
    return readImageTask(await goRequest(`/api/v1/tasks/${encodeURIComponent(id)}?${new URLSearchParams({ model })}`, { signal }));
}

type ImageItem = { url?: string; b64_json?: string };
type ImageTask = { status?: string; result?: { images?: ImageItem[] }; data?: ImageItem[]; error?: { message?: string } | string; failed_reason?: string; message?: string };

export async function readImageTask(response: Response, origin = location.origin) {
    const raw = await response.json().catch(() => null);
    if (!response.ok || !raw) upstreamPayload(raw, response.status);
    const task = ((raw?.code === 0 || raw?.code === "0") && raw.data ? raw.data : raw) as ImageTask;
    const status = String(task.status || "").toLowerCase();
    if (failedStates.has(status)) return {
        status: "failed" as const,
        error: (typeof task.error === "string" ? task.error : task.error?.message) || task.failed_reason || task.message || "图片生成失败",
    };
    upstreamPayload(raw);
    if (!completeStates.has(status)) return { status: "pending" as const };
    const images = readHostedImages({ data: task.result?.images || task.data }, origin);
    return { status: "completed" as const, images };
}

export function readHostedImages(result: { data?: ImageItem[] }, origin = location.origin) {
    const images = (Array.isArray(result.data) ? result.data : []).flatMap((item) => {
        if (item?.url) {
            try {
                const url = new URL(item.url, origin);
                if (url.protocol === "http:" || url.protocol === "https:") return [url.href];
            } catch { /* Some upstream responses also include an inline copy. */ }
        }
        return item?.b64_json ? [`data:image/png;base64,${item.b64_json}`] : [];
    });
    if (!images.length) throw new ModelExecutionError("MODEL_RESULT_MISSING");
    return images;
}
