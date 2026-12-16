# dextop

支持私网管理员访问的实时看板。Rust 宿主内置页面，通过 Web Components 扩展。随附的 system 展示主机、采样时间、CPU 和物理内存。点击 CPU 或内存读数（键盘聚焦后按 Enter 或空格）可展开趋势、均值和峰值。历史只计入当前页面最近 60 秒的实际采样，自动更新保留展开状态，重新加载页面会清空历史。数据可由包内原生进程或已有 HTTP 服务提供。

宿主负责将卡片绑定到数据源。process 模式首次查询才启动包内程序，先调用 `initialize`，再以 `query` 获取快照。同一实例的三张卡片共享一次采样。页面隐藏时暂停轮询，约 30 秒没有实际采样就发送 `shutdown` 并回收进程，再次查询自动重新初始化。Ctrl+C 和 SIGTERM 也会关闭本地子进程。需要独立常驻的服务请使用下方 HTTP 模式。

## 编辑布局

点击顶栏「编辑布局」，拖动卡片标题栏换位，拖右下角改变宽高，靠近视口上下边缘可滚动。按行吸附，同排卡片各自随内容增高，下一排从本排最高卡片下方开始。位置冲突时优先交换或向空位让开。点击卡名可用按钮微调或恢复自动高度。也可以用 Tab 聚焦移动或缩放手柄，再用方向键调整。

「恢复默认」只作用于当前宽度的草稿，可以撤销。选择「取消」或在编辑页按 Esc 放弃本次修改。「保存布局」将本次编辑的布局写入本设备当前浏览器的 localStorage，存储失败会留在编辑页提示。桌面 12 列和手机 2 列（视口 ≤ 760px）分开记忆，编辑时切换宽度保留两份草稿。仅保存公开实例名、组件 id、位置与尺寸。清除站点数据后恢复默认，同浏览器同源下共用布局。配置中保留原有 id 以沿用位置，新增卡追加到已有布局下方。

## 单机开发

仓库样例显式选择无认证的回环模式，仅适合可信单机。原有配置需自行补充 `[access]` 和 `mode = "loopback"` 两行，或按下方私网说明配置。开发模式只监听 127.0.0.1:8080，校验 Host，启动时会警告。不要转发该端口。

本次试作面向 Linux，需可执行的密封 memfd 和 /proc。构建使用近期稳定版 Rust（edition 2024）、Node.js 24、npm、POSIX shell、C 工具链和 strip。构建机需要锁文件中的依赖或本地缓存。先在可信的仓库根目录运行以下命令。

```sh
./build.sh
test ! -e local.toml && cp dextop.toml local.toml
target/debug/dextop ext inspect dist/system.dext >> local.toml
```

脚本安装锁定的 npm 依赖、编译 TS、构建工作区、打包 system 并运行测试。inspect 仅追加摘要与默认关闭的授权项。打开 `local.toml`，核对包来源、入口和 SHA-256（可用 `sha256sum dist/system.dext` 复核）。确认信任本次构建的脚本和原生程序后，在该摘要的表下手动把 `frontend` 和 `process` 分别改为 `true`。只用 HTTP 时按 [HTTP 模式](#http-模式)修改配置，保留 `process = false`。

```sh
target/debug/dextop local.toml
```

打开 [dextop](http://127.0.0.1:8080)，按 Ctrl+C 停止。无参命令读取工作目录中的 `dextop.toml`，仓库样例未授权，直接启动会拒绝。不要提交本地授权。使用旧 stdio 接口的后端需要按[进程协议](docs/extensions.md#process-进程协议)迁移，再与宿主一起重建。换包时删除旧授权表，重新 inspect、核对新 SHA-256，按需打开新表中的权限并重启，关闭旧页面后重新打开。

离线使用只需将 `target/debug/dextop`、`dist/system.dext`（保留 dist 子目录）和你自己维护的配置复制到可信目录，从那里运行 `./dextop local.toml`。不需要源码、Node、单独的 web 目录或 target 目录。宿主与 process 后端要求兼容的 CPU、系统动态加载器和动态库，Nix 构建可能依赖本机 store 路径。

### Debian 13 x86_64 GNU 交付

在已编译前端的工作区，使用 x86_64-unknown-linux-gnu 工具链、binutils 和 patchelf。优先直接在目标发行版构建。Nix 工具链构建时，在同一 shell 中沿用 `build.sh` 的 RUSTFLAGS 设置。

```sh
cargo build --release --workspace --locked
./pack-system.sh debian13
sha256sum dist/debian13/dextop dist/debian13/dist/system.dext
```

脚本对宿主和包内进程的副本设置标准 GNU 加载器、去掉 RPATH，检查动态库清单和 GLIBC 版本上限（2.41），再打包。交付 `dist/debian13/`，配置独立管理。在可信目录内可复制仓库的 `dextop.toml` 为 `local.toml`，进入交付目录执行 `./dextop ext inspect dist/system.dext >> local.toml`，按上文核对授权后执行 `./dextop local.toml`。升级网格时同步替换宿主及扩展并重新核对摘要。

## 私网管理员访问

部署使用 [admin.toml 示例](deploy/admin.toml) 和 [systemd 服务示例](deploy/dextop.service)。缺少 `[access]`、模式错误、私网名单为空或配置无效时拒绝启动，绝不回退到 TCP。每次请求都检查代理身份，包含页面、JS、样式、扩展模块和 API。无需应用密码、Cookie 或首次注册。

1. 在 Debian 13 x86_64 上用近期稳定 Rust、Node.js 24、npm、build-essential 和 binutils 构建。先运行 `./build.sh`，再运行 `cargo build --workspace --release --locked` 和 `./pack-system.sh release`。后者用 release 后端重新生成 `dist/system.dext`。在相同目标平台构建，避免复制依赖 Nix store 的 ELF。运行需要 /proc、可执行 memfd、glibc 和 libgcc。
2. 使用独立的非登录服务账号，示例为 dextop。将 `target/release/dextop` 放入 `/opt/dextop/`，将最终审核的包放入 `/opt/dextop/dist/`。程序、包和配置由 root 管理，服务用户只读。从 `/opt/dextop` 执行 `./dextop ext inspect dist/system.dext` 和 `./dextop ext inspect dist/analytics.dext`，核对交付摘要、扩展和组件 ID。将输出追加到本机 `/etc/dextop/admin.toml` 示例副本并逐包审批。示例中的 12 个 analytics 组件共用 overview 查询，请按实际包的声明核对。system 需要 frontend 与 process，HTTP 扩展只开 frontend。不要直接复用其他构建的信任表。
3. 写入实际的 `origin`，例如 `https://host.tailnet.ts.net:8443`，不带尾斜线。将 `admins` 填为明确的完整登录名数组，例如 `["admin@example.invalid"]`。只允许 ASCII 字母数字及 `@._+-`，区分大小写，不做别名、通配或编码转换。禁止空项与重复项。配置文件建议 root 所有、服务组可读、0640。
4. 在 root 独占的 `/etc/dextop/analytics.env`（0600）设置 `ANALYTICS_READ_TOKEN`，格式为变量名、等号与专用只读令牌。不要把值放入 TOML、组件配置、URL 或命令行。独立上游需已监听 `127.0.0.1:8788`，提供只读 `GET /overview`。轮换时同步更新两端并重启。仅部署 system 时移除示例中的 HTTP 包、实例、组件和服务的 EnvironmentFile。
5. 安装服务示例至 `/etc/systemd/system/dextop.service`，重新加载 systemd 后启动。systemd 创建服务用户所有的 `/run/dextop`（0700），宿主只监听 `admin.sock`（0600）。只用可信父路径。拒绝不安全目录或已有 socket，异常退出后由 systemd 清理运行目录。Linux 对端 UID 必须等于 `proxy_uid`，默认 0，适用于 root 运行的 tailscaled。仅在隔离测试或同服务账号代理时可显式填写服务 UID，此时该账号下任意程序都能声明身份。
6. 按 [Tailscale Serve 文档](https://tailscale.com/docs/features/tailscale-serve) 启用私网 HTTPS 并限制 tailnet 访问策略。先检查现有映射，确认端口可用，再用支持 Unix socket 的版本执行 `tailscale serve --bg --https=8443 unix:/run/dextop/admin.sock`，用 `tailscale serve status` 核对地址。只用 Serve，禁止 Funnel、额外转发和同源托管其他网页。代理必须删除客户提供的身份头，并根据已验证身份写入唯一的 `Tailscale-User-Login`。宿主不接受其他身份来源。root 和代理属于信任边界。
7. 首登时在未打标签的设备上登录获准的 Tailscale 账号，直接在地址栏打开配置的 HTTPS 地址。该账号的多台设备共用授权。缺少登录名、重复或不匹配时返回空 403，不触发采样。带标签设备没有用户身份。跨站链接可能被拦截，请直接打开或使用书签。部署后用其他身份验证拒绝路径，并确认该宿主没有 TCP 监听。

撤销或更换管理员时，先停止服务，在本机移除旧登录名、写入新名单并重启。撤销全部时保持停服并移除对应 Serve 映射。设备遗失还需在 Tailscale 撤销设备。已交付的数据无法收回，关闭旧页面。重启也会清空宿主采样缓存。

## HTTP 模式

在另一终端运行 `target/debug/dextop-system --http 9108` 并等待采集器开始监听。在 `local.toml` 中把本机实例改成以下内容，保留三个 widgets，只授予 frontend。

```toml
[instances.local]
extension = "system"
transport = "http"
urls.snapshot = "http://127.0.0.1:9108/snapshot"
```

启动宿主后可用 `curl -H 'X-Dextop: 1' http://127.0.0.1:8080/api/data/local/snapshot` 核对快照。停止采集器时页面保留读数并提示断线，重启后自动恢复。HTTP 服务由使用者管理。

## 信任边界

**授权不提供沙箱。** SHA-256 只标识内容，无法证明作者或代码安全。原生程序拥有服务账号的权限，可访问文件和网络。同源 JS 拥有页面权限，包括其他组件和已绑定的数据接口。即使只用 HTTP，也必须信任前端。来源或内容不可信时不要启用。不要执行包附带的脚本，也不要使用第三方给的宿主配置或在不可信目录无参启动。

示例采集器的独立 HTTP 模式无用户认证，仅监听回环，请勿转发端口。原生扩展清空继承环境，但同 UID 代码仍可能读取宿主资源，仅运行完全信任的代码。仅本地可信配置可授权，没有 Web 安装、上传、授权或任意命令接口。放入文件、打包、检查和列出路径均不会自动授信或执行。详见[扩展格式、目录开发、授权与接口](docs/extensions.md)。

## Linux 服务分析

在 cgroup v2 主机上，用 [八个服务的配置示例](deploy/services.toml) 替换已有的 `[instances.local]` 表，保留原有组件、访问控制和其余实例。自定义实例名时同步调整表名和组件引用。核对 `ext inspect` 和 SHA-256 后再授权新包的 frontend、process，重启宿主并刷新页面。省略服务列表时保留原整机视图。

- 只接受 process 实例的本地 `config.services` 数组，最多 64 项。每项提供 `group`、`name`、`unit`。显示名和组名各 1–48 字符，不含控制字符或首尾空白。显示名和 unit 在同一实例中各自唯一。组名和显示名会发给浏览器。
- unit 必须以 `.service` 结尾，前缀只接受 ASCII 字母、数字及 `_-@.:`，拒绝点开头、连续点、路径分隔符、空前缀和超过 255 字节的名称。非法配置在首次初始化时被拒绝。使用标准 cgroup v2 挂载，运行账号只需读取 `/sys/fs/cgroup/system.slice/<unit>/` 下的 `cpu.stat`、`memory.current`、`memory.stat`。无需额外权限。只统计选定 cgroup，Caddy 为共享服务，Docker 项表示守护进程，不能据此推断容器或整机合计。
- 点击 CPU 或内存打开宽幅明细弹窗，按 Esc 或「关闭」返回原位置。可切换资源、实时、近 60 秒平均或峰值。取消「按用途分组」可将全部配置服务一起排序。条长以当前最大读数为基准，组内外共用刻度。整机折线及其均值、峰值独立于排行时间选择。
- CPU 以 `usage_usec` 差分除以单调时间差与逻辑核数，全部逻辑核为 100%。首次、目录重建、计数回退、超过物理上限、读取失败或间隔超出 0.2 至 5 秒时显示缺样。平均按有效区间时长加权，累计 ms 为所选范围内有效区间 CPU 时间之和，实时取最近一个区间。窗口只纳入完全落在最近 60 秒内的 CPU 区间。
- 内存按实际样本算术平均，1 MiB = 1,048,576 字节。浅色为已计入总量的 `file`，其余部分还含内核等用量。文件缓存读数缺失或超过总量时显示 —，平均值要求对应时点的缓存均有效。内存峰值取峰值时点的缓存。
- 每个时点先加总该组所有成员，再求均值或峰值。成员缺失则该组跳过此时点，单项仍可用。缺样时行内标注有效次数与总次数。历史以最新采样时间为准，重复时间戳只算一次，页面隐藏暂停轮询，恢复后按时间淘汰。断线时保留最后结果，超过 5 秒标为过期。无持久化，空闲进程回收后重新建立 CPU 基线。HTTP 快照格式见[扩展协议](docs/extensions.md)。

### 浏览器回归

`npm test` 编译 TS 并运行布局及 Rust 回归。在隔离回环环境中，用默认三组件布局及核验过的包启动宿主。使用本机 Playwright 和 Chromium 依次执行以下命令。

```sh
env -u DISPLAY -u WAYLAND_DISPLAY CHROMIUM=/path/to/chromium node tests/services.cjs
env -u DISPLAY -u WAYLAND_DISPLAY CHROMIUM=/path/to/chromium node tests/grid.cjs
```

测试替换浏览器内的采样为合成数据，不需要真实服务。可设置 `SHOTS` 指向已有的截图目录。
