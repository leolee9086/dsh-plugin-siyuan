import { inspectBlockFragment } from "../vendor/rebec/index.cjs";
import { contentType, requiredId, requiredText } from "./tool.js";
const targetInfoPath = "/api/block/getBlockTreeInfos";
const updatePath = "/api/block/updateBlock";
/** 已在发送更新前结束，不把拒绝误记成一次结果不明的写入。 */
class BlockUpdateRejected extends Error {
}
function plan(args) {
    const id = requiredId(args, "id");
    const dataType = contentType(args);
    const data = requiredText(args, "data", true);
    const shape = inspectBlockFragment(data, dataType);
    if (!shape.rootBlocks && (dataType === "dom" || data.trim())) {
        throw new BlockUpdateRejected("无法从输入确认可更新的块；请提供一段 Markdown 或有效的思源 BlockDOM");
    }
    const needsTarget = shape.rootBlocks > 1 || shape.wrappedBlocks > 1;
    return { id, shape, needsTarget, payload: { id, dataType, data,
            ...(args.lockType === undefined ? {} : { lockType: args.lockType }) } };
}
function targetType(response, id) {
    if (typeof response !== "object" || response === null || !(id in response))
        return;
    const info = response[id];
    if (typeof info === "object" && info !== null && "id" in info && info.id === id
        && "type" in info && typeof info.type === "string" && info.type)
        return info.type;
}
/** Markdown/DOM 原文照转，内核负责 ID、属性和容器子块；这里只检查它会不会取走首块丢掉其余。 */
async function execute(args, request) {
    const { id, shape, needsTarget, payload } = plan(args);
    if (needsTarget) {
        let type;
        try {
            type = targetType(await request(targetInfoPath, { ids: [id] }), id);
        }
        catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            throw new BlockUpdateRejected("更新前未能读取目标块类型：" + detail, { cause: error });
        }
        if (!type)
            throw new BlockUpdateRejected("无法确认目标块类型，未执行更新；请核对块 ID 和所选思源核心");
        // 内核对文档根的更新是替换全文，原本就保留多个顶层块。
        if (type !== "NodeDocument") {
            if (shape.rootBlocks > 1) {
                throw new BlockUpdateRejected("输入包含多个并列块，未执行更新；请按块 ID 分别更新，或用 siyuan_create 的 block / append 插入新块");
            }
            if (shape.wrappedBlocks > 1 &&
                ((type === "NodeListItem" && shape.outerType === "NodeList")
                    || (type === "NodeMindmapItem" && shape.outerType === "NodeMindmap"))) {
                throw new BlockUpdateRejected("输入包含多个并列项，未执行更新；请用各项 ID 分别更新，或改用整个列表／思维导图的 ID");
            }
        }
    }
    return request(updatePath, payload);
}
export const BlockUpdate = Object.freeze({ plan, execute, targetInfoPath, updatePath, Rejected: BlockUpdateRejected });
