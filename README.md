# dextop

本机实时看板。Rust 宿主内置页面，通过 Web Components 扩展。随附的 system 展示主机、采样时间、CPU 和物理内存。CPU 平均值和峰值来自当前页面最近 60 秒的实际采样，刷新会清空历史。数据可由包内原生进程或已有 HTTP 服务提供。

宿主负责将卡片绑定到数据源。process 模式首次查询才启动包内程序，先调用 `initialize`，再以 `query` 获取快照。同一实例的三张卡片共享一次采样。页面隐藏时暂停轮询，约 30 秒没有实际采样就发送 `shutdown` 并回收进程，再次查询自动重新初始化。Ctrl+C 和 SIGTERM 也会关闭本地子进程。需要独立常驻的服务请使用下方 HTTP 模式。

## 首次使用

本次试作面向 Linux，需可执行的密封 memfd 和 /proc。构建使用近期稳定版 Rust（edition 2024）、Node.js 24、npm、POSIX shell、C 工具链和 strip。构建机需要锁文件中的依赖或本地缓存。先在可信的仓库根目录运行以下命令。

```sh
./build.sh
cp dextop.toml local.toml
target/debug/dextop ext inspect dist/system.dext >> local.toml
```

脚本安装锁定的 npm 依赖、编译 TS、构建工作区、打包 system 并运行测试。inspect 仅追加摘要与默认关闭的授权项。打开 `local.toml`，核对包来源、入口和 SHA-256（可用 `sha256sum dist/system.dext` 复核）。确认信任本次构建的脚本和原生程序后，在该摘要的表下手动把 `frontend` 和 `process` 分别改为 `true`。只用 HTTP 时按下节修改配置，保留 `process = false`。

```sh
target/debug/dextop local.toml
```

打开 [dextop](http://127.0.0.1:8080)，按 Ctrl+C 停止。无参命令读取工作目录中的 `dextop.toml`，仓库样例未授权，直接启动会拒绝。不要提交本地授权。使用旧 stdio 接口的后端需要按[进程协议](docs/extensions.md#process-进程协议)迁移，再与宿主一起重建。换包时删除旧授权表，重新 inspect、核对新 SHA-256，按需打开新表中的权限并重启，关闭旧页面后重新打开。

离线使用只需将 `target/debug/dextop`、`dist/system.dext`（保留 dist 子目录）和你自己维护的配置复制到可信目录，从那里运行 `./dextop local.toml`。不需要源码、Node、单独的 web 目录或 target 目录。宿主与 process 后端要求兼容的 CPU、系统动态加载器和动态库，Nix 构建可能依赖本机 store 路径。

## HTTP 模式

在另一终端运行 `target/debug/dextop-system --http 9108` 并等待采集器开始监听。在 `local.toml` 中把本机实例改成以下内容，保留三个 widgets，只授予 frontend。

```toml
[instances.local]
extension = "system"
transport = "http"
urls.snapshot = "http://127.0.0.1:9108/snapshot"
```

启动宿主后可用 `curl http://127.0.0.1:8080/api/data/local/snapshot` 核对快照。停止采集器时页面保留读数并提示断线，重启后自动恢复。HTTP 服务由使用者管理。

## 信任边界

**授权不提供沙箱。** SHA-256 只标识内容，无法证明作者或代码安全。原生程序拥有服务账号的权限，可访问文件和网络。同源 JS 拥有页面权限，包括其他组件和已绑定的数据接口。即使只用 HTTP，也必须信任前端。来源或内容不可信时不要启用。不要执行包附带的脚本，也不要使用第三方给的宿主配置或在不可信目录无参启动。

宿主和示例采集器仅监听 IPv4 回环，无用户认证，请勿转发端口。仅本地可信配置可授权，没有 Web 安装、上传、授权或任意命令接口。放入文件、打包、检查和列出路径均不会自动授信或执行。详见[扩展格式、目录开发、授权与接口](docs/extensions.md)。
