# 本地实时看板

一个 Axum 宿主按本地 TOML 装载可信扩展。随仓库提供的 system 扩展展示主机、采样时间、CPU 和物理内存，支持随包进程和已有 HTTP 服务。CPU 平均值和峰值取自当前页面最近 60 秒的实际采样，刷新页面会清空历史。

## 运行

在仓库根目录使用近期稳定版 Rust（edition 2024，建议 1.97）、Node.js 24、npm、POSIX shell 和 C 工具链。首次构建需能获取锁文件指定的依赖。

```sh
./build.sh
npm start
```

打开 [本地看板](http://127.0.0.1:8080)。按 Ctrl+C 停止。脚本执行 `npm ci`、TypeScript 编译、Rust 工作区构建和测试，并在 Nix 环境按 cc 的 libc 路径设置本次构建的 rpath。默认使用 `target/debug`，无需另起前端服务。只改 TS 时运行 `npx tsc` 后刷新页面。测试用到已编译的扩展入口，单独跑 Rust 测试前也要先编译 TS。

## 用同一个采集器实测 HTTP

停掉默认宿主，在第一个终端运行以下命令。

```sh
target/debug/system-collector --http 9108
```

在第二个终端运行以下命令。生成的配置只改变接入方式，三个组件无需改动。

```sh
sed 's|transport = "process"|transport = "http"\nurls.snapshot = "http://127.0.0.1:9108/snapshot"|' dashboard.toml > target/http.toml
target/debug/dashboard target/http.toml
```

可用 `curl http://127.0.0.1:8080/api/data/local/snapshot` 核对快照。停止 HTTP 采集器，页面会提示断线并保留最后读数。重启后自动恢复。两种服务都只监听 IPv4 回环地址，HTTP 模式的服务由使用者自行管理。

[扩展契约和实例示例](docs/extensions.md) 包含接入已有服务、新增实例、前端属性和错误处理。宿主没有用户认证，仅适合可信本机使用。不要向公网转发端口或加载不可信包。
