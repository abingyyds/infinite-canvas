import { FileText, History, Images, Maximize2, MessageSquare } from "lucide-react";
import { CANVAS_HOSTED } from "@/constant/runtime-config";

export const navigationTools = [
    {
        slug: "canvas",
        label: "画布",
        icon: Maximize2,
    },
    {
        slug: "create",
        label: "创作",
        icon: MessageSquare,
    },
    {
        slug: "assets",
        label: "资产",
        icon: Images,
    },
    {
        slug: "prompts",
        label: "素材",
        icon: FileText,
    },
    ...(CANVAS_HOSTED ? [{ slug: "legacy-tasks", label: "旧版任务", icon: History }] : []),
] as const;
