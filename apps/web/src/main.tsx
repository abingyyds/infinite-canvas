import { startBrowser } from "@infinite-canvas/workbench/startup/browser";
import { CANVAS_HOSTED } from "@/constant/runtime-config";
import { loadHostedAccount } from "@/hosted/api";

async function start() {
    if (CANVAS_HOSTED) {
        const account = await loadHostedAccount();
        await startBrowser({
            accountId: account ? `user:${account.id}` : "guest",
            hosted: true,
            withModels: async (base) => (await import("./hosted/models")).withHostedModels(base),
        });
        const { configureHostedModels } = await import("./hosted/models");
        const { restoreHostedLegacyData } = await import("./hosted/legacy-data");
        const results = await Promise.allSettled([configureHostedModels(), restoreHostedLegacyData()]);
        const messages = results.flatMap((result, index) => result.status === "rejected" ? [index === 0
            ? "内置网关配置加载失败，请刷新后重试。"
            : result.reason instanceof Error ? `旧版数据尚未全部导入：${result.reason.message}` : "旧版数据导入失败，请刷新后重试。"] : []);
        const app = await import("./bootstrap");
        app.showStartupMessages(messages);
        return;
    }
    await startBrowser();
    await import("./bootstrap");
}

void start().catch((error) => {
    console.error("[web] startup failed", error);
    const root = document.getElementById("root")!;
    root.textContent = "暂时无法打开画布。请确认浏览器允许保存网站数据，然后重试。";
    const button = document.createElement("button");
    button.textContent = "重试";
    button.onclick = () => location.reload();
    root.append(button);
});
