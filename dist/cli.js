#!/usr/bin/env node
"use strict";
// wb-signer 命令行入口（纯编译后 JS 运行，无需 ts-node）。
Object.defineProperty(exports, "__esModule", { value: true });
const core_1 = require("./core");
async function main() {
    const argv = process.argv.slice(2);
    const flags = new Set(argv.filter((a) => a.startsWith('--')));
    const positional = argv.filter((a) => !a.startsWith('--'));
    const cmd = positional[0] || '';
    switch (cmd) {
        case 'setup':
            await (0, core_1.setupRuntime)(flags.has('--force'));
            break;
        case 'start':
            await (0, core_1.startService)(true);
            break;
        case 'token': {
            const { signature, meta } = await (0, core_1.getToken)(flags.has('--fresh'));
            if (flags.has('--json'))
                console.log(JSON.stringify(meta, null, 2));
            else
                console.log(signature);
            break;
        }
        case 'status':
            await (0, core_1.status)();
            break;
        case 'stop':
            await (0, core_1.stopService)();
            break;
        default:
            console.log(`用法: wb-signer <命令> [选项]

命令:
  setup [--force]   自动查询官方最新版并下载 zip，用 7z 解包（--force 强制重装）
  start             启动常驻签名导出服务（自动完成 setup）
  token [--fresh]   输出一个有效签名（--fresh 强制新出一张，--json 输出完整元信息）
  status            查看运行环境与服务状态
  stop              停止导出服务

作为库调用 (CommonJS):
  const { getToken, startService, stopService } = require('wb-signer');
  const { signature } = await getToken();`);
    }
}
main().catch((e) => {
    console.error(`ERROR: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
});
