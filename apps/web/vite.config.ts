import { workbenchViteConfig } from "../../packages/workbench/vite";

const config = workbenchViteConfig(new URL("./", import.meta.url));
if (process.env.CANVAS_GO_API) {
    config.server = { ...config.server, proxy: { ...config.server?.proxy, "/api": { target: process.env.CANVAS_GO_API, changeOrigin: false } } };
}
export default config;
