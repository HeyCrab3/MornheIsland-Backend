// @ts-nocheck

import { config } from './config'
import { log } from './util/log'
import express from 'express'
import process, { exit } from 'node:process';
import { expressjwt } from 'express-jwt'
import { client } from './util/db';
import { routerWhiteList } from './middleware/router_whitelist';
import * as fs from 'fs'
import path from 'node:path';
import { resolve } from 'path';
import { uuid } from './util/uuid'
import session from 'express-session';
import { startGrpcServer, stopGrpcServer } from './grpc/server';
import { backfillPluginIds } from './util/plugin_migrate';
import { tokenGuard } from './util/token_guard';
import { accountGuard } from './util/account_status';
//（2026-12-19 00:10）看板桌面端：启动时建索引
import { ensureBoardIndexes } from './util/board_identity';

const app = express()

// 放宽 body 限制：快速创建等接口会上传图片 base64（默认 100kb 会触发 PayloadTooLargeError）
app.use(express.json({ limit: '50mb' }))

// 设置路由目录
const routerDir = config.router_dir;

// 连接数据库
async function connectDB() {
    log('正在连接数据库');
    try {
        await client.connect();
        log('成功连接数据库');
        //（2026-12-19 00:10）看板设备/配对码/配置/素材索引（幂等，失败不影响启动）
        try {
            await ensureBoardIndexes(client.db(config.db_name));
            log('看板索引已就绪', 'info', 'board');
        } catch (e) {
            log(`看板索引创建失败：${e}`, 'error', 'board');
        }
    } catch (e) {
        log('无法连接数据库，程序将会退出：' + e, 'fatal');
        exit(1);
    }
}

// 初始化数据库连接
connectDB();

// 热重载交给 `tsx watch`（见 package.json 的 dev 脚本）：
// 文件变化时整进程重启，路由在启动时重新加载，避免旧路由残留。
async function loadRoutes(routerDir) {
    try {
        // 遍历每个子目录
        const subDirs = await fs.promises.readdir(routerDir);
        for (const subDir of subDirs) {
            const subDirPath = routerDir.includes(resolve('./')) ? path.join(routerDir, subDir) : path.join(resolve('./'), routerDir, subDir);
            const stat = await fs.promises.stat(subDirPath);
            // 如果是目录，则递归调用loadRoutes函数
            if (stat.isDirectory()) {
                await loadRoutes(subDirPath);
            } else if (stat.isFile() && (subDir.endsWith('.js') || subDir.endsWith('.ts'))) {
                // 如果是文件，则加载路由文件
                const routerPath = path.join(subDirPath);
                try {
                    // 动态导入模块
                    const { default: router } = await import("file:///" + routerPath);
                    if (router && router.stack) {
                        // 添加新的路由
                        app.use('/', router);
                        log("已注册路由 " + routerPath, 'info', 'routes')
                    }
                } catch (error) {
                    log(`无法加载路由 ${routerPath}：${error}`, "error", 'routes')
                }
            }
            else{
                log("正在跳过 " + path.join(subDirPath), 'info', 'routes')
            }
        }
    } catch (error) {
        log(`扫描路由目录 ${routerDir} 出错：${error}`, "error", 'routes');
    }
}

loadRoutes(routerDir)


// 异常处理中间件
app.use((error, _req, _res, next) => {
    log(`发生异常事件 ${error}`, 'error')
    next()
});

// 数据库连接中间件
app.use((req, _res, next) => {
    req.db = client.db(config.db_name); // Attach the database to the request object
    next();
});

// JWT 鉴权中间件
app.use(expressjwt(config.jwt).unless({path: routerWhiteList}))

// 令牌版本校验：账号一旦「下线所有设备 / 吊销 AK」，此前签发的 JWT 立即失效
app.use(tokenGuard)

// 账号状态闸门：封禁返回 95000001（前端强制跳 /suspended），冻结只拦写操作（95000002）
// 注意：必须在这里同步注册。路由是 loadRoutes() 里异步 import 之后才 app.use 上去的，
// 晚于此处的中间件对它们一律生效。
app.use(accountGuard)

// 请求日志中间件
app.use((req, res, next) => {
    //（2026-12-19 00:10）看板设备高频端点（sync/acks/events）与公开素材不写 request_log，避免 10s 轮询把日志表打爆
    const boardPath = String(req.path || '').replace(/^\/api(?=\/v1\/)/, '');
    if (/^\/v1\/board\/(sync|acks|events)(\/|$)/.test(boardPath) || (req.method === 'GET' && /^\/v1\/board\/assets\//.test(boardPath))) {
        return next();
    }
    const db = client.db(config.db_name)
    const req_uuid = uuid()
    const collection = db.collection("request_log")
    // 获取用户真实IP地址以避免Docker中错误取到虚拟子网IP
    const client_real_ip = req.headers['x-real-ip'] || req.headers['x-forwarded-for'] || req.connection.remoteAddress || req.ip;
    collection.insertOne({
        ip: client_real_ip,
        url: req.originalUrl,
        path: req.path,
        method: req.method,
        uuid: req_uuid,
        // 归属到具体账号，事后能回答「谁在什么时候动了什么」
        user_id: req.auth?.userId ? String(req.auth.userId) : null,
        user_name: req.auth?.userName || null,
        // 增加一个取UA
        user_agent: req.headers['user-agent'] || '',
        time: new Date().toLocaleString(),
        ts: new Date().getTime()
    })
    res.header('X-CrabCity-Request-ID', req_uuid)
    log(`${client_real_ip} => (${req.protocol}) ${req.originalUrl} (干净路径 ${req.path}) (${req.method}) 请求ID ${req_uuid}`, 'info', 'access');
    next();
});

// 根路由
app.get('/', (_req, res) => {
  res.json({'code': 0, 'msg': 'ok'});
});

app.use('/assets', express.static('assets'))

app.get("/v1/user/auth",async  (req, res) => {
    try{
        // account 是账号状态（active / frozen / banned），供前端显示与判断；
        // banned 的用户根本走不到这里 —— accountGuard 已经用 95000001 拦在前面了
        res.json({ code: 0, 'msg': 'ok', data: { ...req.auth, account: req.accountState } })
    }
    catch{
        res.status(401).json({ code: 401, 'msg': 'unauthorized' })
    }
});

// 错误处理中间件
app.use((err,req,res,_next)=>{
    if(err.name==='UnauthorizedError'){
        return res.json({
            code: 401,
            msg: '请先登录'
        });
    }
    else{
        return res.json({code: 500, msg: '服务器内部错误 ' + err}).status(500);
    }
});

app.use(session({
    secret: config.session_secret,
    resave: false,
    saveUninitialized: true,
    cookie: { secure: false }
}));

// 启动服务器
const server = app.listen(config.port, () => {
    if (process.env.DOCKER_ENV){
        log("正在 Docker 中运行，请注意添加容器端口映射（7000->any）。");
    }
    else{
        log("以普通方式运行");
    }
    log('日志系统已初始化');
    log('服务器正在运行在端口 ' + config.port);
});

// 启动 gRPC 集控服务器（ClassIsland 客户端实时指令通道）
startGrpcServer().catch((e) => {
    log('无法启动 gRPC 集控服务器：' + e, 'error');
});

// 补齐历史插件缺失的 pluginId（插件对账依赖它）
backfillPluginIds();

// 退出处理
process.on('exit', (code) => {
    log(`程序以错误码 ${code} 退出`);
});

// 优雅关闭（Ctrl+C 或 tsx watch 重启发送的 SIGTERM）
function shutdown() {
    server.close();
    stopGrpcServer();
    log('服务器已关闭');
    process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

export { server }
