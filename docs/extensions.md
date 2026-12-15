# 扩展与数据接口

## 注册包

宿主从工作目录读取 `dashboard.toml`，也可将配置文件路径作为唯一参数传入。`extensions` 是相对工作目录的显式目录列表。每个目录提供 `extension.toml`，以下摘取 system 包的一项定义。

```toml
id = "system"
module = "widgets.js"
executable = "../../target/debug/system-collector"

[[widgets]]
id = "cpu"
element = "system-cpu"
query = "snapshot"
```

`module` 和可选的 `executable` 相对包目录解析。入口是独立 ESM 文件，包含样式和所需依赖。只有 process 需要可执行文件。扩展 ID、组件定义 ID、实例名、组件实例 ID 和查询名使用 ASCII 字母、数字、下划线和短横线。定义 ID 在包内唯一，组件实例 ID 在看板内唯一。元素名遵循自定义元素规范，小写、带短横线，跨包唯一。

加包时把已构建的文件放入本地目录，追加目录到 `extensions` 数组，配置实例和组件，重启宿主并刷新页面。无需修改或重新编译宿主。宿主没有沙箱，包内程序具有本地用户权限，模块具有页面权限。

## 同时使用两个实例

以下可替换根配置。`local` 启动随包进程，`office` 连接已有兼容服务。新增实例时先声明新的 `[instances.名字]`，再追加 `[[widgets]]` 并指向该名字。每个 HTTP 实例按查询名预设完整 URL。

```toml
extensions = ["extensions/system"]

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
