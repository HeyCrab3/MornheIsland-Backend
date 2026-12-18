import fs from 'fs';
import path from 'path';
import { log } from '../util/log.ts';
import { fileURLToPath } from 'url';
import { pathToRegexp } from 'path-to-regexp';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const routerWhiteList = [
  '/',
  /^\/assets\/.*/,
  /^\/v1\/ci\/.*/,              // ClassIsland 集控公开端点（客户端无需 JWT）
  /^\/v1\/client\/.*/,          // gRPC 集控模式的清单端点（客户端无需 JWT）
  /^\/api\/v1\/device\/.*/,     // Class Widgets 2 集控设备端：设备用 Bearer device_token，不走 JWT
  /^\/v1\/device\/.*/,          // 同上，无 /api 前缀的别名
  /^\/v1\/public\/.*/,          // 看板等公开只读端点（天气代理等），无需 JWT
  // 二步验证的第二步：这一刻用户手上还没有令牌，票据本身就是凭证。
  // 曾经漏了这条 —— SSO 返回 needMfa 之后，前端带着票据去验码，
  // 结果被 expressjwt 挡在门外回「请先登录」，开了 2FA 的账号从此登不进来。
  /^\/v1\/user\/security\/mfa\/login$/,
  // MCP 端点用 Authorization: Bearer mi_…（个人访问令牌），不是登录 JWT。
  // 走 express-jwt 只会被当成无效令牌挡掉，所以整段放开，由路由自己校验 PAT。
  /^\/v1\/mcp(\/.*)?$/,
  //（2026-12-19 00:12）看板桌面端设备端点：/v1/board/* 用设备令牌（Bearer board token），由路由内 requireBoardDevice 校验，不走 JWT。
  //  注意：/v1/console/board/*（控制台）故意不在这里 —— 那些走 JWT。
  /^\/api\/v1\/board\/.*/,
  /^\/v1\/board\/.*/,
];

// 递归扫描路由目录并添加到白名单列表中
async function scanRoutes(routerDir: string) {
    try {
        const files = await fs.promises.readdir(routerDir);
        for (const file of files) {
            const filePath = path.join(routerDir, file);
            const stat = await fs.promises.stat(filePath);
            if (stat.isFile() && (file.endsWith('.js') || file.endsWith('.ts'))) {
                const routes = await import("file:///" + filePath);
                if (routes && routes.default && routes.default.stack && routes.default.stack.length > 0) {
                    const routePath = pathToRegexp(routes.default.stack[0].regexp, []).source.replace(/^\^|\$$/g, '');
                    const normalizedPath = routePath.split('\\').join(''); // 将反斜杠转换为斜杠
                    routerWhiteList.push(normalizedPath.replace('/?', ''));
                    log(`路由添加到白名单: ${normalizedPath.replace('/?', '')}`, 'info', 'whitelist');
                }
            } else if (stat.isDirectory()) {
                // 如果是子文件夹，则递归调用scanRoutes
                await scanRoutes(filePath);
            }
        }
        log("获取到路由白名单：" + routerWhiteList.join(', '), 'info', 'whitelist');
    } catch (error: any) {
        log(error, 'error')
        log("扫描路由出错：" + error, 'error', 'whitelist');
    }
    if (routerWhiteList[2] == '/v1/user/auth') delete routerWhiteList[2]
}

// 调用函数来扫描路由并添加到白名单列表中
(async () => {
    const routerAuthDir = path.join(__dirname, '../', 'router', 'user', 'login');
    await scanRoutes(routerAuthDir);
})();

export { routerWhiteList };
