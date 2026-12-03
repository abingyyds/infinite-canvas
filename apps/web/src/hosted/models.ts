import type { VideoModelRequest } from "@infinite-canvas/shared/model-execution";
import { ModelExecutionError } from "@infinite-canvas/shared/model-http";
import { defaultCallScriptId, guessCapability } from "@infinite-canvas/workbench/lib/model-utils";
import { readImageBlob, blobToDataUrl } from "@infinite-canvas/workbench/services/image-storage";
import { setBrowserReferenceUpload } from "@infinite-canvas/workbench/services/object-storage";
import type { ModelAdapter } from "@infinite-canvas/workbench/services/api/models/types";
import { setManagedBrowserChannel } from "@infinite-canvas/workbench/stores/use-config-store";
import { getHostedAccount, goRequest, hostedGroupId, jsonRequest, loadHostedSettings, refreshHostedAccount } from "./api";
import { downloadHostedImage, hostedModelJson, hostedReference, modelBlob, queryHostedVideo, requireHostedLogin, uploadHostedReference } from "./media";
import { hostedImageTasks, imageSubmissionPayload, runHostedImageTask, submitHostedImageRequest } from "./image-tasks";
import { readVideoTaskId, type VideoResponse } from "./video-response";

let allowCustom = true;

export async function configureHostedModels() {
    setBrowserReferenceUpload((source, signal) => getHostedAccount().user ? uploadHostedReference(source, signal) : undefined);
    const settings = await loadHostedSettings();
    const catalog = settings.modelChannel;
    allowCustom = catalog.allowCustomChannel !== false;
    const available = catalog.availableModels || [];
    if (!getHostedAccount().user || !available.length) return;
    const preferred = [catalog.defaultImageModel, catalog.defaultVideoModel, catalog.defaultTextModel].filter((model) => available.includes(model));
    const models = [...new Set([...preferred, ...available])].map((name) => {
        const capability = name === catalog.defaultImageModel ? "image" : name === catalog.defaultVideoModel ? "video" : name === catalog.defaultTextModel ? "text" : guessCapability(name);
        return {
            name,
            capability,
            scriptId: capability === "text" ? "openai-chat-text" : defaultCallScriptId(name, capability),
        };
    });
    setManagedBrowserChannel({
        id: hostedGroupId,
        name: "内置网关",
        baseUrl: location.origin + "/api",
        groups: [{ id: hostedGroupId, name: "站点账号", apiKey: "", hasApiKey: true, models }],
    });
}

function customChannelAllowed() {
    if (!allowCustom) throw new ModelExecutionError("MODEL_CONFIG_MISSING", "站点当前未开放自定义渠道");
}

async function submitVideo({ call, prompt, images, videos = [], audios = [], options }: VideoModelRequest, signal?: AbortSignal) {
    const model = call.model;
    const [imageUrls, videoUrls, audioUrls] = await Promise.all([
        Promise.all(images.map((media) => hostedReference(media, "image", signal))),
        Promise.all(videos.map((media) => hostedReference(media, "media", signal))),
        Promise.all(audios.map((media) => hostedReference(media, "media", signal))),
    ]);
    let endpoint = "/api/v1/videos";
    let payload: Record<string, unknown>;
    if (/grok.*(?:video|imagine)/i.test(model)) {
        if (videoUrls.length || audioUrls.length) throw new ModelExecutionError("MODEL_FAILED", "当前 Grok 视频接口仅支持参考图片");
        endpoint += "/generations";
        const preview = /(?:1[.-]5|preview)/i.test(model);
        if (preview && imageUrls.length !== 1) throw new ModelExecutionError("MODEL_FAILED", "当前 Grok 模型需要一张首帧图片");
        payload = {
            model, prompt, duration: Number(options.seconds), aspect_ratio: options.ratio,
            ...(preview ? { image: { url: imageUrls[0] } } : {
                resolution: options.resolution,
                ...(imageUrls.length && { reference_images: imageUrls }),
            }),
        };
    } else if (/doubao-seedance/i.test(model)) {
        payload = {
            model,
            content: [
                ...(prompt.trim() ? [{ type: "text", text: prompt }] : []),
                ...imageUrls.map((url, index) => ({
                    type: "image_url", image_url: { url },
                    role: options.mode === "frames" ? (index === 0 ? "first_frame" : "last_frame") : "reference_image",
                })),
                ...videoUrls.map((url) => ({ type: "video_url", video_url: { url }, role: "reference_video" })),
                ...audioUrls.map((url) => ({ type: "audio_url", audio_url: { url }, role: "reference_audio" })),
            ],
            ratio: options.ratio,
            resolution: options.resolution,
            duration: Number(options.seconds),
            generate_audio: options.generateAudio,
            watermark: options.watermark,
        };
    } else if (/seedance|veo-|omni-/i.test(model)) {
        if (videoUrls.length || audioUrls.length) throw new ModelExecutionError("MODEL_FAILED", "当前网关协议仅支持参考图片");
        payload = {
            model, prompt, duration: Number(options.seconds) || 6,
            metadata: { ratio: options.ratio, resolution: options.resolution, generate_audio: options.generateAudio, watermark: options.watermark },
            ...(imageUrls.length && { image: imageUrls[0] }),
            ...(imageUrls.length > 1 && { images: imageUrls }),
        };
    } else {
        payload = {
            model, prompt, seconds: options.seconds,
            ...(options.size && { size: options.size }),
            resolution_name: options.resolution,
            generate_audio: options.generateAudio,
            watermark: options.watermark,
            mode: options.mode,
            ...(options.mode === "frames" ? {
                ...(imageUrls[0] && { first_frame: imageUrls[0] }),
                ...(imageUrls[1] && { last_frame: imageUrls[1] }),
            } : imageUrls.length && { images: imageUrls }),
            ...(videoUrls.length && { videos: videoUrls }),
            ...(audioUrls.length && { audios: audioUrls }),
        };
    }
    const result = await hostedModelJson<VideoResponse>(endpoint, jsonRequest(payload, signal));
    const id = readVideoTaskId(result);
    if (!id) throw new ModelExecutionError("MODEL_RESULT_MISSING", "网关未返回视频任务编号，请在渠道记录中核对");
    return { id };
}

async function chatImageContent(request: Parameters<ModelAdapter["generateImages"]>[0], signal?: AbortSignal) {
    const references = await Promise.all(request.images.map(async (image) => {
        if (image.url && !image.storageKey && /^https?:\/\//i.test(image.url)) return image.url;
        return blobToDataUrl(await readImageBlob(image.storageKey, image.url, { signal }));
    }));
    return references.length ? [
        { type: "text", text: request.prompt },
        ...references.map((url) => ({ type: "image_url", image_url: { url } })),
    ] : request.prompt;
}

async function generateChatImages(request: Parameters<ModelAdapter["generateImages"]>[0], content: Awaited<ReturnType<typeof chatImageContent>>) {
    const results = await Promise.all(Array.from({ length: request.options.count }, async () => {
        const response = await goRequest(
            "/api/v1/chat/completions", jsonRequest({ model: request.call.model, messages: [{ role: "user", content }], stream: false }),
        );
        const payload = imageSubmissionPayload<{ choices?: { message?: { content?: string; images?: (string | { url?: string; image_url?: { url?: string } })[] } }[] }>(
            response, await response.json().catch(() => null),
        );
        if ("rejected" in payload) return payload;
        const message = payload.choices?.[0]?.message;
        const urls = [
            ...(message?.images ?? []).map((image) => typeof image === "string" ? image : image?.image_url?.url || image?.url),
            ...Array.from((message?.content || "").matchAll(/!\[[^\]]*\]\(\s*([^)\s]+)/g), (match) => match[1]),
        ].filter((url): url is string => Boolean(url && /^(https?:\/\/|data:image\/)/i.test(url)));
        if (!urls.length) throw new ModelExecutionError("MODEL_RESULT_MISSING", message?.content?.trim().slice(0, 300) || undefined);
        return [...new Set(urls)];
    }));
    const sources = results.flatMap((result) => Array.isArray(result) ? result : []);
    if (sources.length) return { sources };
    const rejected = results.find((result) => !Array.isArray(result));
    if (rejected && "rejected" in rejected) return rejected;
    throw new ModelExecutionError("MODEL_RESULT_MISSING");
}

export function withHostedModels(base: ModelAdapter): ModelAdapter {
    return {
        ...base,
        imageTasks: hostedImageTasks,
        async generateImages(request, options) {
            if (request.call.groupId !== hostedGroupId) { customChannelAllowed(); return base.generateImages(request, options); }
            requireHostedLogin();
            const { size, count, quality, background } = request.options;
            const fields = {
                model: request.call.model, prompt: request.prompt, n: count,
                ...(size && size !== "auto" && { size }),
                ...(quality && quality !== "auto" && { quality }),
                ...(background && background !== "auto" && { background }),
            };
            const signal = options?.signal;
            const model = request.call.model;
            try {
                if (/nano-banana|gemini.*image/i.test(model)) {
                    const content = await chatImageContent(request, signal);
                    return await runHostedImageTask(model, options, () => generateChatImages(request, content));
                }
                if (!request.images.length) {
                    return await runHostedImageTask(model, options, () => submitHostedImageRequest(model, "/api/v1/images/generations", jsonRequest(fields)));
                }
                const form = new FormData();
                for (const [key, value] of Object.entries(fields)) form.set(key, String(value));
                for (const image of request.images) {
                    const blob = image.url && !image.storageKey ? await downloadHostedImage(image.url, signal) : await readImageBlob(image.storageKey, image.url, { signal });
                    form.append(request.images.length === 1 ? "image" : "image[]", blob, "reference");
                }
                return await runHostedImageTask(model, options, () => submitHostedImageRequest(model, "/api/v1/images/edits", { method: "POST", body: form }));
            } finally { void refreshHostedAccount(); }
        },
        async generateText(request, options) {
            if (request.call.groupId !== hostedGroupId) { customChannelAllowed(); return base.generateText(request, options); }
            requireHostedLogin();
            const messages = await Promise.all(request.messages.map(async (message) => ({
                ...message,
                content: typeof message.content === "string" ? message.content : await Promise.all(message.content.map(async (part) => {
                    if (part.type === "text") return part;
                    const media = part.image_url;
                    if (media.url && /^https?:\/\//i.test(media.url)) return part;
                    const blob = await readImageBlob(media.storageKey, media.url, { signal: options.signal });
                    return { type: "image_url", image_url: { url: await blobToDataUrl(blob) } };
                })),
            })));
            try {
                const result = await hostedModelJson<{ choices?: { message?: { content?: string } }[] }>("/api/v1/chat/completions", jsonRequest({
                    model: request.call.model, messages, stream: false,
                }, options.signal));
                const content = result.choices?.[0]?.message?.content;
                if (typeof content !== "string") throw new ModelExecutionError("MODEL_RESULT_MISSING");
                options.onEvent({ type: "text", text: content });
                return content;
            } finally { void refreshHostedAccount(); }
        },
        async generateAudio(request, options) {
            if (request.call.groupId !== hostedGroupId) { customChannelAllowed(); return base.generateAudio(request, options); }
            requireHostedLogin();
            try {
                return await modelBlob(await goRequest("/api/v1/audio/speech", jsonRequest({
                    model: request.call.model, input: request.prompt, voice: request.options.voice,
                    response_format: request.options.format, speed: Number(request.options.speed),
                    ...(request.options.instructions && { instructions: request.options.instructions }),
                }, options?.signal)), "audio");
            } finally { void refreshHostedAccount(); }
        },
        async createVideoTask(request, options) {
            if (request.call.groupId !== hostedGroupId) { customChannelAllowed(); return base.createVideoTask(request, options); }
            requireHostedLogin();
            try { return await submitVideo(request, options?.signal); }
            finally { void refreshHostedAccount(); }
        },
        queryVideoTask(request, options) {
            if (request.call.groupId !== hostedGroupId) { customChannelAllowed(); return base.queryVideoTask(request, options); }
            return queryHostedVideo(request.taskId, request.call.model, options?.signal);
        },
        async fetchText(config, protocol, url, init) {
            if (config.groupId !== hostedGroupId) { customChannelAllowed(); return base.fetchText(config, protocol, url, init); }
            requireHostedLogin();
            const target = new URL(url, location.origin);
            if (protocol !== "chat-completions" || target.origin !== location.origin || target.pathname !== "/api/v1/chat/completions") {
                throw new ModelExecutionError("MODEL_CONFIG_MISSING", "内置网关只支持站内 Chat Completions 接口");
            }
            const response = await goRequest("/api/v1/chat/completions" + target.search, init);
            void refreshHostedAccount();
            return response;
        },
    };
}
