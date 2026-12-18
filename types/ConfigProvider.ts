// 配置类

import type { ClientOptions } from 'openai'

export interface ConfigProvider {
    /**
     * 配置类
     */
    /** 数据库Url */
    db_url: string,
    /** 数据库名 */
    db_name: string,
    /** 端口号 */
    port?: number | 7000,
    /** 日志文件导出位置 */
    log_path: string | './log',
    /** 路由位置 */
    router_dir: string | './router',
    /** JWT 相关配置 */
    jwt: {
        /** JWT 密钥 */
        secret: string,
        /** JWT 算法 */
        algorithms: string[]
    },
    /** Session 密钥 */
    session_secret: string,
    /** SSO 单点登录配置 */
    sso?: {
        /** OAuth client_id (CrabCity) */
        client_id: string,
        /** OAuth client_secret (CrabCity) */
        client_secret: string,
    },
    /** STCN 单点登录配置 */
    stcn?: {
        /** OAuth endpoint */
        endpoint: string,
        /** OAuth client_id */
        client_id: string,
        /** OAuth client_secret */
        client_secret: string,
        /** 应用标识 */
        application: string,
    }
    /** 腾讯云 SecretID / SecretKey（作息时间表、课程表OCR自动识别） */
    tcloud?: {
        /** SecretID */
        /**@see https://console.cloud.tencent.com/cam/capi */
        secretId: string,
        /** SecretKey */
        /**@see https://console.cloud.tencent.com/cam/capi */
        secretKey: string,
    },
    /** 引导插件（莫宁岛集控扩展）下载地址，仅由部署配置提供 */
    bootstrap_plugin_url?: string,
    /** 客户端访问本服务的对外地址（如 https://ci.example.com），用于拼接插件下载地址；留空则按请求推断 */
    public_base_url?: string,
    /** 集控 gRPC 服务器监听端口，默认 20722（h2c 明文，客户端直连该端口） */
    grpc_port?: number,
    /**
     * 下发给客户端的 gRPC 地址，写进 ManagementPreset 的 ManagementServerGrpc。
     * 留空时前端按「控制台域名 + grpc_port」推断，这在只开放 443 或走了 gRPC 反向代理的环境下是错的，需显式配置。
     * 例：直连端口填 http://ci.example.com:20722；经 nginx 走 TLS 填 https://ci.example.com
     */
    public_grpc_address?: string,
    /**
     * gRPC 的 TLS 证书链与私钥路径。两项都填 → 以 TLS(https) 提供服务；留空 → 明文 h2c。
     *
     * 上 TLS 的现实理由：明文 http:// 目标会被 .NET 客户端交给系统代理做普通转发，
     * 代理只懂 HTTP/1.1，客户端就报 "unable to establish HTTP/2 connection"。
     * 改用 https:// 后客户端走 CONNECT 隧道，代理环境下也能通。
     */
    grpc_tls_cert?: string,
    grpc_tls_key?: string,
    /**
     * 和风天气（QWeather）配置，供看板页显示天气用。
     * key 只在服务端使用，由 /v1/public/weather.json 代理，绝不下发到浏览器。
     * 也可以用环境变量覆盖：QWEATHER_KEY / QWEATHER_HOST / QWEATHER_LOCATION。
     */
    qweather_key?: string,
    /** API host。老 key 可用 devapi.qweather.com；新账号通常是 xxxxx.re.qweatherapi.com */
    qweather_host?: string,
    /** 城市 LocationID（如济南 101120101），作为默认城市；看板也可在设置里切换 */
    qweather_location?: string,
    /** GeoAPI 主机（城市名 → LocationID 用）。留空自动推断：新账号用同主机 /geo 路径，老 key 用 geoapi.qweather.com */
    qweather_geo_host?: string,
    /** 可选白名单：填了就只允许这些 LocationID 被看板请求，防止 key 被拿去查任意城市 */
    qweather_locations?: string[],
    /**
     * 极验行为验证（GeeTest v4）。用于「子账户密码登录」「代登录码」这类没有 SSO 兜底的入口，
     * 挡住撞库与刷码。两项都填才启用；留空则 /v1/public/geetest/config 返回 enabled:false，
     * 前端连脚本都不加载，登录流程行为与未接入时完全一致。
     * 也可用环境变量覆盖：GEETEST_ID / GEETEST_KEY。
     */
    geetest?: {
        /** 验证码 ID：公开标识，会随 /v1/public/geetest/config 下发到前端 */
        captcha_id: string,
        /** 验证码 KEY：只用于服务端 HMAC 签名做二次校验，绝不下发 */
        captcha_key: string,
    },
    /**
     * 看板桌面端素材（壁纸等）的对象存储：MinIO / S3 兼容（AWS SigV4）。
     * 桶保持私有，读取走 GET /v1/board/assets/:id → 302 到预签名 URL。
     * 也可用环境变量覆盖：MINIO_ENDPOINT / MINIO_ACCESS_KEY / MINIO_SECRET_KEY / MINIO_BUCKET / MINIO_PREFIX / MINIO_REGION。
     */
    minio?: {
        /** 带 scheme 的 endpoint，如 https://coss.crabapi.cn */
        endpoint: string,
        accessKey: string,
        secretKey: string,
        /** 桶名（path-style 访问：{endpoint}/{bucket}/{object}） */
        bucket: string,
        /** 对象 key 前缀，如 file/mornheisland_public/（末尾带斜杠） */
        prefix?: string,
        /** 签名 region，MinIO 默认 us-east-1 */
        region?: string,
    },
    /** 大模型服务（OCR后处理） */
    llm?: {
        /** 服务地址（API Endpoint） */
        endpoint: string,
        /** API Key（请联系你的服务商获取） */
        apiKey: string,
        /** 模型名称（请联系你的服务商获取） */
        model: string,
        /** 附加参数（会在OpenAI SDK初始化时候被添加到参数末尾） */
        extraParams?: ClientOptions
    }
}
