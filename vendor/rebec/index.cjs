// 延迟加载，使只用其他工具的宿主不必先加载原生扩展。
'use strict';

const { platformPath } = require('./platform.cjs');
let native;
function binding() {
    return native ??= require(platformPath('rebec.node'));
}

exports.version = () => binding().version();
exports.parseMarkdownToJson = (markdown, config) => binding().parseMarkdownToJson(markdown, config);
exports.parseMarkdown = (markdown, config) => binding().parseMarkdown(markdown, config);
exports.inspectBlockFragment = (data, dataType) => binding().inspectBlockFragment(data, dataType);
exports.sessionFromLog = (bytes) => binding().sessionFromLog(
    Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
);
exports.sessionFromJsonl = (text) => binding().sessionFromJsonl(text);
exports.sessionScanLog = (path, fromOffset, limit) => binding().sessionScanLog(path, fromOffset, limit);
exports.sessionToSy = (sessionJson, spin, assets) => binding().sessionToSy(sessionJson, spin, assets);
exports.syToSession = (sy) => binding().syToSession(sy);
