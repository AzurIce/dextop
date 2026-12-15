# dextop 扩展与数据接口

## 交付目录与 .dext

`dextop [配置.toml]` 默认读取工作目录中的 `dextop.toml`。配置的 `extensions` 数组逐项给出 .dext 文件或构建好的目录，路径相对**工作目录**解析。不扫描其他位置。清单、入口和程序必须全部包含在同一个包内。以下是仅有一个组件的清单。

```toml
id = "system"
module = "widgets.js"

[executables]
x86_64-unknown-linux-gnu = "bin/dextop-system"
aarch64-unknown-linux-gnu = "bin/dextop-system-arm"

[[widgets]]
id = "cpu"
element = "system-cpu"
query = "snapshot"
```

根目录的 `extension.toml` 使用 UTF-8。入口是独立 .js 或 .mjs ESM，须内联样式和依赖。不支持资源目录、安装钩子或包指定的 URL。宿主只为通过授权的入口注册 JS 路由，其他包文件不对 Web 开放。页面 CSP 限制脚本和连接为同源，并禁止 worker。宿主不会静态验证 JS 逻辑或原生程序行为。

`executables` 可省略，也可按 Rust target triple 声明一个或多个原生程序，每个声明的文件都必须存在。process 仅选择与编译宿主时的 TARGET 完全一致的条目，缺失就拒绝，无回退。当前试作只运行 Linux ELF。HTTP 实例只查宿主配置，不要求本机目标。构建脚本只打包本机目标。

扩展 ID、组件定义 ID、实例名、组件实例 ID 和查询名使用 ASCII 字母、数字、下划线和短横线。定义 ID 在包内唯一，组件实例 ID 在看板内唯一。元素名遵循自定义元素规范，小写、带短横线，跨包唯一。

使用 `./build.sh` 编译后，可用以下命令准备一个仅 HTTP 的开发目录。输出路径必须不存在。

```sh
mkdir -p target/demo
cp extensions/system/widgets.js target/demo/
sed '/^\[executables\]/,/^$/d' extensions/system/extension.toml > target/demo/extension.toml
target/debug/dextop ext inspect target/demo
target/debug/dextop ext pack target/demo target/demo.dext
target/debug/dextop ext inspect target/demo.dext
```

将 `extensions` 改为 `["target/demo"]` 或 `["target/demo.dext"]`，配置 [HTTP 实例](../README.md#http-模式)，按实际加载对象的 inspect 输出单独审批。源码树中有 TS、Cargo 等额外文件，不能直接充当交付目录。

## 校验与授权

- 仅支持经典 ZIP Stored 普通文件，无归档注释、独立目录条目、加密、ZIP64 或压缩。文件上限 64 个，目录遍历也计入子目录。归档至多 64 MiB 加 128 KiB，中央目录和清单各至多 64 KiB。实际读取的条目内容总计至多 64 MiB。
- 路径最长 240 字节、12 段，以 / 分隔，仅允许 ASCII 字母、数字、下划线、短横线和点。段不能空、以点开头或结尾。拒绝链接、重复文件、大小写冲突、文件与子路径冲突、未声明文件和未知清单字段。
- .dext 摘要为原始文件 SHA-256。目录摘要为固定前缀 `dextop directory` 加一个 NUL 字节，再接按文件名排序打包的 Stored ZIP，一起计算 SHA-256。目录和归档授权互不通用。目录空文件夹和文件时间等元数据不影响执行内容。
- 在本机可信配置末尾追加 inspect 输出的 `[trust.<64 位小写十六进制摘要>]` 表。两个权限默认 false。frontend 允许下发同源脚本和使用已配置的 HTTP 查询，process 额外允许按需启动本机程序。任何一项必要权限缺失时，整个配置在监听前失败。包 ID、位置和包内声明均不能授权。不要把带授权的本机配置作为包的一部分分发。
- 宿主只使用启动时读取并核验的快照。ESM 保存在内存中，程序写入密封的 memfd，清空环境、工作目录设为 /，通过 /proc/self/fd 执行。禁止 memfd 执行的系统会失败，无落盘回退。更换文件或修改配置后要重启，撤销授权还需关闭已打开的页面。授权无法限制已运行的代码，详见[信任边界](../README.md#信任边界)。

## 同时使用两个实例

以下仅展示布局，另需为对应摘要授予 frontend 和 process。`local` 启动随包进程，`office` 连接已有兼容服务。新增实例时先声明新的 `[instances.名字]`，再追加 `[[widgets]]` 并指向该名字。每个 HTTP 实例按查询名预设完整 URL。

```toml
extensions = ["dist/system.dext"]

[instances.local]
extension = "system"
transport = "process"

[instances.office]
extension = "system"
transport = "http"
urls.snapshot = "http://127.0.0.1:9108/snapshot"

[[widgets]]
id = "local-cpu"
instance = "local"
widget = "cpu"
config = { title = "本机处理器" }

[[widgets]]
id = "office-cpu"
instance = "office"
widget = "cpu"
config = { title = "服务端处理器" }
```

`widget` 引用实例所属包的定义 ID。配置顺序决定显示顺序。每个实例可另加 `overview` 和 `memory`。`config` 是公开的 JSON 兼容表，禁止放入凭据。上游返回的整个结果也会交付浏览器，只接入能直接公开快照的服务。

## 获取数据

浏览器使用 `GET /api/data/{instance}/{query}`。只允许组件实际绑定的组合，其他组合返回 404。客户端没有指定 URL、参数或程序的入口。每个实例串行执行，按查询名缓存成功或失败结果 900 ms，同一时间的同名请求共享采样。单次上游操作限时 3 秒（不含等待实例锁），响应上限 1 MiB。失败返回 502 和 `{"error":"采样超时"}` 或通用数据源错误。

**process** 首次查询时直接启动程序，无参数、不经过 shell。每个实例独占一个常驻子进程。使用 JSON-RPC 2.0 请求和响应子集，UTF-8，每行一个对象，换行后立即 flush。只支持带递增整数 id、无参数的请求，不使用批处理或通知。stdout 仅供协议使用，日志写 stderr。

```json
{"jsonrpc":"2.0","id":1,"method":"snapshot"}
```

```json
{"jsonrpc":"2.0","id":1,"result":{"sampled_at_ms":1797321763411,"host":"aorus-nixos","cpu_percent":26.382307052612305,"memory_used_bytes":16285229056,"memory_total_bytes":32155320320}}
```

错误示例为 `{"jsonrpc":"2.0","id":1,"error":{"code":-32601,"message":"Method not found"}}`。超时、进程退出、协议错误或 RPC 错误都会使宿主清理子进程，下次缓存失效后按需重启。宿主收到 Ctrl+C 或 Unix SIGTERM 时等待请求结束，终止并回收直接子进程。程序应在 stdin 关闭时退出，不应自行派生后台服务。

**http** 宿主对配置的 HTTP(S) URL 发 GET，禁用自动重定向和环境代理。服务需返回 2xx 和 JSON 正文。正文与 process 的 `result` 及宿主成功响应一致。system 的 `snapshot` 示例如下。

```json
{
  "sampled_at_ms": 1797321763411,
  "host": "aorus-nixos",
  "cpu_percent": 26.382307052612305,
  "memory_used_bytes": 16285229056,
  "memory_total_bytes": 32155320320
}
```

采样时间是 Unix 毫秒，host 是非空主机名。CPU 是所有逻辑 CPU 的整体使用率（0 到 100），采集器启动时先读基线，等待 sysinfo 最小更新间隔再取差值。物理内存为已用与总字节数，总量必须为正，页面以 GiB（2³⁰ 字节）显示。宿主不解释扩展的业务字段。

## 前端消费

`GET /api/widgets` 返回公开布局数组，每项如 `{"id":"local-cpu","instance":"local","query":"snapshot","element":"system-cpu","module":"/modules/system.js","config":{"title":"本机处理器"}}`。宿主动态 import 对应入口，创建元素，写入 `id`、`config` 和 `instance`，挂载后约每秒按实例与查询分组拉取一次，并设置各元素的 `data`。组件无需自行联网。以下为说明属性的最小模块示意，实际实现见 [widgets.ts](../extensions/system/widgets.ts)。

```js
customElements.define("system-cpu", class extends HTMLElement {
  set data(snapshot) {
    if (!Number.isFinite(snapshot?.cpu_percent)) throw Error("快照格式异常")
    this.textContent = (this.config.title ?? this.instance) + " " +
      snapshot.cpu_percent.toFixed(1) + "%"
  }
})
```

system 组件校验字段，并在浏览器时间与采样时间相差超过 5 秒时抛出过期提示。需保持两端时钟同步。断线或异常时保留最后有效值，宿主继续重试并在成功后显示恢复状态。曲线按采样时间绘制，超过 2.5 秒的缺口留空，不补造历史。
