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

以下仅展示布局，另需为对应摘要授予 frontend 和 process。`local` 启动随包进程，`office` 连接已有兼容服务。新增实例时先声明新的 `[instances.名字]`，再追加 `[[widgets]]` 并指向该名字。每个 HTTP 实例按查询名预设完整 URL。任一实例可设置 `full_width = true` 使其每个组件默认各占整行。

```toml
extensions = ["dist/system.dext"]

[access]
mode = "loopback" # 仅限可信单机开发

[instances.local]
extension = "system"
transport = "process"
config = {} # 可选，仅传给 local 的 initialize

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

`widget` 引用实例所属包的定义 ID。配置顺序决定显示顺序。每个实例可另加 `overview` 和 `memory`。`[[widgets]]` 中的 `config` 是公开的 JSON 兼容表，禁止放入凭据。上游返回的整个结果也会交付浏览器，只接入能直接公开快照的服务。

## 获取数据

浏览器使用 `GET /api/data/{instance}/{query}`。浏览器请求来自同源，脚本客户端请带 `X-Dextop: 1`，该标记用于防止跨站触发采样，认证仍由宿主统一执行。只允许组件实际绑定的组合，其他组合返回 404。客户端没有指定 URL、参数或程序的入口。每个实例串行执行，按查询名默认缓存成功或失败结果 900 ms，同一时间的同名请求共享采样。单次上游操作限时 3 秒（不含等待实例锁），响应上限 1 MiB。失败返回 502 和 `{"error":"采样超时"}` 或通用数据源错误。

### process 进程协议

宿主完成摘要、权限、目标平台和组件绑定校验后，直到第一次需要实际采样才启动该实例的程序。启动时没有命令行参数，不经过 shell。不同实例独立运行，同一实例的组件共用进程。协议为 stdio 上的 JSON-RPC 2.0 请求与响应子集。stdin 和 stdout 每行一个 UTF-8 JSON 对象，以 LF 结束，每次发送后立即 flush。stdout 只能写协议，日志写 stderr。宿主按进程从 1 递增分配无符号整数 id，每次只发一个请求，响应必须原样返回 id。无批处理、通知或订阅。

下例每两行依次是宿主请求和后端响应。

```jsonl
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"instance":"local","config":{}}}
{"jsonrpc":"2.0","id":1,"result":{"queries":["snapshot"]}}
{"jsonrpc":"2.0","id":2,"method":"query","params":{"name":"snapshot"}}
{"jsonrpc":"2.0","id":2,"result":{"sampled_at_ms":1797321763411,"host":"aorus-nixos","cpu_percent":26.382307052612305,"memory_used_bytes":16285229056,"memory_total_bytes":32155320320}}
{"jsonrpc":"2.0","id":3,"method":"shutdown","params":{}}
{"jsonrpc":"2.0","id":3,"result":null}
```

- **initialize** 必须是首条请求，每个进程只能成功一次。`instance` 是配置中的实例名，`config` 仅来自该实例的显式配置表，默认 `{}`。不附带组件配置、宿主授权、URL 或其他实例信息。system 校验可选的 [config.services](../deploy/services.toml) 后预热采集器。非法配置返回 -32602。返回的 `queries` 必须为合法查询名数组，覆盖此实例所有实际绑定的查询。多报的名称不会开放给浏览器。
- **query** 只在初始化成功且能力校验通过后发送。宿主按本地绑定传 `name`，不接受客户端自定义参数。system 只支持 `snapshot`。成功时宿主直接返回 `result` 的内容。首次采样的 3 秒限时包括启动和初始化。
- **shutdown** 在就绪状态接收，参数为空对象，system 也接受省略参数。回复 `null` 并 flush 后退出。stdin 正常 EOF 时也要释放资源并退出。最后一次实际采样完成约 30 秒后，宿主自动回收空闲进程，缓存命中不延长计时。收到 Ctrl+C 或 SIGTERM 时，宿主停止接受新采样，等待在途操作完成或超时，并行关闭各实例。每个进程回复和退出合计限时 1 秒，失败或超时则强制终止并 wait。宿主管理直接子进程，扩展不得自行派生后台服务。

失败响应示例为 `{"jsonrpc":"2.0","id":2,"error":{"code":-32602,"message":"Invalid params"}}`。system 对 JSON 解析错误、非法请求分别返回 -32700、-32600，id 为 null。未知方法返回 -32601，参数错误（含未知查询）返回 -32602，未初始化就查询或关闭、重复初始化返回 -32000。错误不会推进状态。

宿主收到 RPC 错误、缺失结果、非法 JSON、超长或不完整行、协议字段或 id 不匹配、能力校验失败，或遇到超时、进程崩溃时，放弃该会话并回收进程。失败响应只给浏览器通用错误，缓存失效后下一次实际查询重新启动并初始化。旧包中直接以查询名充当方法的程序需迁移并重打包。更新包或开发目录后，先用 `dextop ext inspect 路径` 核对新摘要，在可信配置中移除旧授权表，审核后按需为新摘要分别授权，再重启宿主和页面。

### HTTP 服务

HTTP 实例可设置 `refresh_ms = 30000`，取值 900 至 2147483647 毫秒，控制浏览器轮询和宿主每个查询的最短缓存时间，从上次完成时计起。隐藏页面不轮询。需要认证时设置 `bearer_token_env = "ANALYTICS_READ_TOKEN"` 等环境变量名，宿主启动时读取，缺失、空值或不合法时拒绝启动。令牌使用 ASCII 字母数字和 `-._~+/=`。该实例所有 URL 必须同源，使用 HTTPS 或明文回环字面地址 127.0.0.1、[::1]。URL 禁止内嵌账号密码或片段。宿主只给对应实例的固定 GET 请求添加 Authorization Bearer 头。上游必须可信，禁止记录或返回凭据。宿主拒绝 JSON 中直接回显令牌的响应，无法防止恶意上游变换编码后泄露数据。

独立常驻服务由外部管理，宿主不会向它发送生命周期请求，也不会启动或关闭它。宿主对配置的 HTTP(S) URL 发 GET，禁用自动重定向和环境代理。服务需返回 2xx 和 JSON 正文。正文与 process 的 `result` 及宿主成功响应一致。system 的 `snapshot` 示例如下。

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

`GET /api/widgets` 返回公开布局数组，每项如 `{"id":"local-cpu","instance":"local","query":"snapshot","element":"system-cpu","module":"/modules/system.js","refresh_ms":1000,"full_width":false,"config":{"title":"本机处理器"}}`。宿主动态 import 对应入口，创建元素，写入 `id`、`config` 和 `instance`，挂载后仅在页面可见时按 refresh_ms（默认 1000 毫秒）按实例与查询分组拉取一次，并设置各元素的 `data`。隐藏时暂停后续轮询，恢复可见时继续，已有请求可正常完成。组件无需自行联网。

### 卡片布局

每个配置的 widget 各占一张卡。挂载到 DOM 前，宿主还会设置元素的 `dataset.dextopInstance`（公开的实例名）和 `dataset.dextopWidget`（配置项的稳定 id）。同一模块中可用前者作为 Map 的键共享同实例的筛选状态，实例间应隔离。布局按二者组合标识，改名视为新卡。拖动、缩放和切换断点只更新布局，元素保持挂载。

组件类可声明静态属性 `dextopCard`，各字段可省略。宿主用 `title` 作为编辑短标题，缺省显示 id。桌面使用 12 列，`width` 和 `minWidth` 是 1–12 的整数，默认分别为 6 和 2。视口不超过 760px 时使用独立的 2 列布局，`mobileWidth` 和 `mobileMinWidth` 是 1–2 的整数，默认分别为 2 和 1。非法值回退到默认值，初始宽度至少为对应最小宽度。实例的 `full_width = true` 让默认宽度为整行，用户可继续调整。小于 296px 的视口按手机布局顺序单列展示。

宿主提供外边框、背景、圆角，不给内容加 padding。组件自行留紧凑内边距，避免重复外框。按实际可用宽度用容器查询或 ResizeObserver 重排，避免按整页宽度假设卡片尺寸。自然高度随内容决定。用户设置高度时，宿主在组件上设置 `--dx-card-height`（内容可用高度，单位 px，不含宿主外框和编辑条），恢复自动高度时移除。建议用 `min-height: var(--dx-card-height, 0px)`，并在图表容器用 flex 分配剩余高度。保留可读最小高度，允许内容撑高。避免在观察回调中按测得的自身高度继续增高。

以下为说明属性的最小模块示意，实际实现见 [widgets.ts](../extensions/system/widgets.ts)。

```js
customElements.define("system-cpu", class extends HTMLElement {
  static dextopCard = {title: "处理器", width: 3, minWidth: 2, mobileWidth: 1, mobileMinWidth: 1}
  set data(snapshot) {
    if (!Number.isFinite(snapshot?.cpu_percent)) throw Error("快照格式异常")
    this.textContent = (this.config.title ?? this.instance) + " " +
      snapshot.cpu_percent.toFixed(1) + "%"
  }
})
```

system 组件校验字段，并在浏览器时间与采样时间相差超过 5 秒时抛出过期提示。需保持两端时钟同步。断线或异常时保留最后有效值，宿主继续重试并在成功后显示恢复状态。点击 CPU 或内存读数可查看当前页面最近 60 秒的均值、峰值与趋势。至少两个样本后才画曲线，横轴覆盖保留样本的实际时间范围，纵轴默认 0–100%，服务分析视图按当前范围缩放并标明上下界，超过 2.5 秒的缺口留空，不补造历史。


### system 可选服务数据

仅配置服务的实例在 `snapshot` 结果中附加 `profile`。自有 HTTP 上游也可以提供这一对象。随包的 `--http PORT` 仍只提供整机数据。以下是两核合成样本中占整机 25% 的服务。

```json
{
  "cores": 2,
  "elapsed_us": 1000000,
  "services": [
    {"group":"示例","name":"Worker","cpu_us":500000,"bytes":10485760,"file":2097152}
  ]
}
```

`cores` 是逻辑核数，`elapsed_us` 是本次与上次采样之间的单调时间差，`cpu_us` 是同一区间消耗的 CPU 微秒数。首次或间隔超出 0.2 至 5 秒时，两项时间均为 null。单项服务也可能独立丢失 CPU 差分。`bytes` 与 `file` 为当前内存和其中的文件缓存字节数。读取失败时相应字段为 null，服务条目保留。不要输出配置中的 unit、路径和错误详情。按配置顺序发送，组名、服务名、顺序、主机或核数变化会开始新的历史窗口。
