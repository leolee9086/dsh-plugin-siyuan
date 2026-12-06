'use strict';

const { join } = require('node:path');

const id = process.platform + '-' + process.arch;
const builds = {
    'win32-x64': { library: 'rebec_node.dll', executable: 'rebec.exe' },
    'linux-x64': { library: 'librebec_node.so', executable: 'rebec' },
    'darwin-arm64': { library: 'librebec_node.dylib', executable: 'rebec' },
};

function platformBuild() {
    if (!Object.hasOwn(builds, id)) throw new Error('rebec 未为当前平台提供原生构建：' + id);
    return builds[id];
}

function platformPath(name) {
    platformBuild();
    return join(__dirname, 'native', id, name);
}

module.exports = { platformBuild, platformPath };
